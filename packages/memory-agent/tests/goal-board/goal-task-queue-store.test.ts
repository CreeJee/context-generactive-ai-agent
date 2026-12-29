import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import {
  Deferred,
  Duration,
  Effect,
  Fiber,
  FileSystem,
  Layer,
  Option,
  Schedule,
  Schema,
} from "effect";
import { Exit, Scope } from "effect";
import { PersistedQueue } from "effect/persistence";
import { expect } from "vite-plus/test";
import { it } from "@effect/vitest";
import { Database } from "../../src/db/database.ts";
import {
  PersistedQueueItems,
  PersistedQueueItemsReason,
  persistedQueueStoreLayer,
} from "../../src/goal-board/goal-task-queue-store.ts";

class GoalTaskRunFailed extends Schema.TaggedError<
  GoalTaskRunFailed,
  { readonly brand: unique symbol }
>()("GoalTaskRunFailed", {}) {}

const GoalTask = Schema.Struct({ goalTaskId: Schema.String });
const queueOptions = {
  name: "goalTasks",
  schema: GoalTask,
  maxAttempts: 2,
  retrySchedule: Schedule.spaced(Duration.zero),
};

/** One owner process: its own connection to the shared file, store and factory. */
const openOwner = (file: string, scope: Scope.Scope) =>
  Layer.buildWithScope(
    PersistedQueue.layer.pipe(
      Layer.provideMerge(persistedQueueStoreLayer()),
      Layer.provideMerge(Layer.merge(Database.layer(file), NodeCrypto.layer)),
    ),
    scope,
  ).pipe(
    Effect.map((context) => ({
      run: <A, E>(
        effect: Effect.Effect<A, E, PersistedQueue.PersistedQueueFactory | PersistedQueueItems>,
      ) => Effect.provideContext(effect, context),
    })),
  );

const databaseFile = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  return `${yield* fs.makeTempDirectoryScoped()}/agent.db`;
}).pipe((program) =>
  Effect.flatMap(Layer.build(NodeFileSystem.layer), (context) =>
    Effect.provideContext(program, context),
  ),
);

const goalTasks = PersistedQueue.make(queueOptions);

it.live("redelivers a Goal task whose owner crashed before acknowledging it", () =>
  Effect.gen(function* () {
    const file = yield* databaseFile;
    const crashedScope = yield* Scope.make();
    const crashed = yield* openOwner(file, crashedScope);
    const started = yield* Deferred.make<number>();
    yield* crashed.run(
      Effect.flatMap(goalTasks, (queue) => queue.offer({ goalTaskId: "a" }, { id: "g:a:1" })),
    );
    // The first owner claims the Goal task and stops inside the handler; no finalizer runs before restart.
    const stuck = yield* crashed
      .run(
        Effect.flatMap(goalTasks, (queue) =>
          queue.take((_, { attempts }) =>
            Deferred.succeed(started, attempts).pipe(Effect.andThen(Effect.never)),
          ),
        ),
      )
      .pipe(Effect.forkDetach);
    expect(yield* Deferred.await(started)).toBe(1);

    const restarted = yield* openOwner(file, yield* Effect.scope);
    const delivered = yield* restarted.run(
      Effect.flatMap(goalTasks, (queue) =>
        queue.take((goalTask, meta) => Effect.succeed({ goalTask, meta })),
      ),
    );
    expect(delivered).toEqual({
      goalTask: { goalTaskId: "a" },
      meta: { id: "g:a:1", attempts: 2 },
    });

    // The old owner's late finalizer must not overwrite what the new owner recorded.
    yield* Fiber.interrupt(stuck);
    yield* Scope.close(crashedScope, Exit.void);
    const status = yield* restarted.run(
      PersistedQueueItems.use((queue) => queue.status("goalTasks", "g:a:1")),
    );
    expect(
      Option.map(status, ({ state, attempts, claimed }) => ({ state, attempts, claimed })),
    ).toEqual(Option.some({ state: "completed", attempts: 2, claimed: false }));
  }).pipe(Effect.scoped),
);

it.live("dead-letters a payload of another shape and delivers the next Goal task as itself", () =>
  Effect.gen(function* () {
    const owner = yield* openOwner(yield* databaseFile, yield* Effect.scope);
    // An earlier release stored its Goal tasks in another shape under the same queue name.
    const earlier = PersistedQueue.make({
      ...queueOptions,
      schema: Schema.Struct({ goalTaskId: Schema.Finite }),
    });
    yield* owner.run(
      Effect.gen(function* () {
        yield* (yield* earlier).offer({ goalTaskId: 1 }, { id: "g:x:1" });
        yield* (yield* goalTasks).offer({ goalTaskId: "y" }, { id: "g:y:1" });
      }),
    );
    const delivered = yield* owner.run(
      Effect.flatMap(goalTasks, (queue) =>
        queue.take((goalTask, meta) => Effect.succeed({ goalTask, meta })),
      ),
    );
    expect(delivered).toEqual({
      goalTask: { goalTaskId: "y" },
      meta: { id: "g:y:1", attempts: 1 },
    });
    const status = yield* owner.run(
      PersistedQueueItems.use((queue) => queue.status("goalTasks", "g:x:1")),
    );
    expect(Option.map(status, ({ state }) => state)).toEqual(Option.some("failed"));
  }).pipe(Effect.scoped),
);

it.live(
  "dead-letters a Goal task after its attempts, keeps it across restart and requeues it",
  () =>
    Effect.gen(function* () {
      const file = yield* databaseFile;
      const firstScope = yield* Scope.make();
      const first = yield* openOwner(file, firstScope);
      const fail = Effect.flatMap(goalTasks, (queue) =>
        queue.take(() => Effect.fail(GoalTaskRunFailed.make({}))).pipe(Effect.flip),
      );
      yield* first.run(
        Effect.gen(function* () {
          const queue = yield* goalTasks;
          yield* queue.offer({ goalTaskId: "b" }, { id: "g:b:1" });
          yield* queue.offer({ goalTaskId: "c" }, { id: "g:c:1" });
        }),
      );
      // Two attempts each, oldest first; retries become visible at once with a zero delay.
      expect(
        yield* first.run(Effect.all([fail, fail, fail, fail], { concurrency: 1 })),
      ).toHaveLength(4);
      yield* Scope.close(firstScope, Exit.void);

      const second = yield* openOwner(file, yield* Effect.scope);
      const failed = Option.some({
        state: "failed",
        attempts: 2,
        lastFailure: "GoalTaskRunFailed",
      });
      const statuses = yield* second.run(
        PersistedQueueItems.use((queue) =>
          Effect.forEach(["g:b:1", "g:c:1"], (id) => queue.status("goalTasks", id), {
            concurrency: 1,
          }),
        ),
      );
      expect(
        statuses.map(
          Option.map(({ state, attempts, lastFailure }) => ({ state, attempts, lastFailure })),
        ),
      ).toEqual([failed, failed]);

      yield* second.run(PersistedQueueItems.use((queue) => queue.requeue("goalTasks", "g:c:1")));
      const requeued = yield* second.run(
        Effect.flatMap(goalTasks, (queue) =>
          queue.take((goalTask, { attempts }) => Effect.succeed({ goalTask, attempts })),
        ),
      );
      expect(requeued).toEqual({ goalTask: { goalTaskId: "c" }, attempts: 1 });

      const refused = yield* second.run(
        PersistedQueueItems.use((queue) =>
          Effect.all(
            [
              Effect.flip(queue.requeue("goalTasks", "g:c:1")),
              Effect.flip(queue.requeue("goalTasks", "missing")),
            ],
            { concurrency: 1 },
          ),
        ),
      );
      expect(refused.map(({ reason }) => reason)).toEqual([
        PersistedQueueItemsReason.cases.NotDeadLettered.make({ state: "completed" }),
        PersistedQueueItemsReason.cases.NotFound.make({}),
      ]);
    }).pipe(Effect.scoped),
);
