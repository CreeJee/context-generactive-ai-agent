import { NodeFileSystem, NodePath } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { SqlClient } from "effect/sql";
import {
  Context,
  Effect,
  Exit,
  Fiber,
  FileSystem,
  Layer,
  Path,
  Schedule,
  Schema,
  Scope,
} from "effect";
import { DatabaseSync } from "node:sqlite";
import { describe, expect } from "vite-plus/test";
import { RelayedApprovals, type RelayedRequest } from "../src/approvals/relayed.ts";
import { ApprovalRequester } from "../src/approvals/relayed-state.ts";
import { Database } from "../src/db/database.ts";
import { migrationClient } from "../src/db/migration-client.ts";
import { migrations } from "../src/db/migrations.ts";
import { migrateTypeKeys } from "../src/db/type-key-migration.ts";
import { runCancellation } from "./support/run-cancellation.ts";
import { sqlGet, sqlRun } from "./support/sql.ts";

const request: RelayedRequest = {
  requester: ApprovalRequester.make({ subagentId: "child", name: null }),
  toolName: "write_file",
  argumentsJson: "{}",
  reason: "Approve this write",
  askedBy: "every_call",
};

const withRelay = <A, E, R>(
  use: (relay: RelayedApprovals["Service"]) => Effect.Effect<A, E, R | SqlClient.SqlClient>,
  timeoutMs = 60_000,
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const databaseContext = yield* Layer.build(Database.layer(":memory:"));
      const relayContext = yield* Layer.build(
        RelayedApprovals.layerWith({ timeoutMs }).pipe(
          Layer.provide(Layer.succeedContext(databaseContext)),
        ),
      );
      const relay = yield* Effect.provideContext(RelayedApprovals, relayContext);
      return yield* use(relay).pipe(
        Effect.provideService(
          SqlClient.SqlClient,
          Context.get(databaseContext, SqlClient.SqlClient),
        ),
      );
    }),
  );

const openRelay = Effect.fnUntraced(function* (file: string) {
  const scope = yield* Scope.make();
  const databaseContext = yield* Layer.build(Database.layer(file)).pipe(
    Effect.provideService(Scope.Scope, scope),
  );
  const sql = Context.get(databaseContext, SqlClient.SqlClient);
  const relayContext = yield* Layer.build(
    RelayedApprovals.layerWith({ timeoutMs: 60_000 }).pipe(
      Layer.provide(Layer.succeedContext(databaseContext)),
    ),
  ).pipe(Effect.provideService(Scope.Scope, scope));
  const relay = yield* Effect.provideContext(RelayedApprovals, relayContext);
  return { sql, relay, scope };
});

// Waits up to 2 s for the session to hold `count` approvals: the asking workflow registers its
// approval on its own fiber, which a busy CI runner reaches later than back-to-back retries do.
const pending = (relay: RelayedApprovals["Service"], sessionId: string, count: number) =>
  relay.pending(sessionId).pipe(
    Effect.filterOrFail(
      (approvals) => approvals.length === count,
      (approvals) => `expected ${count} pending approvals, found ${approvals.length}`,
    ),
    Effect.retry({ schedule: Schedule.spaced("10 millis"), times: 200 }),
  );

// Looks for the completed workflow 100 times, yielding to it between looks.
const completed = () =>
  sqlGet(
    "SELECT status FROM owner_workflow_executions WHERE workflow_name = 'RelayedApprovalExecution'",
  ).pipe(
    Effect.map(Schema.is(Schema.Struct({ status: Schema.Literal("completed") }))),
    Effect.tap((done) => Effect.when(Effect.yieldNow, Effect.succeed(!done))),
    Effect.repeat({ until: (done) => done, times: 99 }),
    Effect.flatMap((done) =>
      done ? Effect.void : Effect.fail("approval workflow did not complete"),
    ),
  );

describe("durable relayed approvals", () => {
  it.live(
    "isolates session/run approvals and treats same-value duplicate answers idempotently",
    () =>
      withRelay((relay) =>
        Effect.gen(function* () {
          const { controller } = yield* runCancellation;
          const first = yield* relay.ask("s", "run-1", request, controller.signal);
          const second = yield* relay.ask(
            "s",
            "run-2",
            { ...request, reason: "Approve the second write" },
            controller.signal,
          );
          // Both can share a millisecond, so createdAt does not order them.
          const approvals = yield* pending(relay, "s", 2);
          const a = approvals.find((approval) => approval.reason === request.reason);
          const b = approvals.find((approval) => approval.reason !== request.reason);
          expect(yield* relay.answer("other", b!.id, true)).toBe(false);
          expect(yield* relay.answer("s", b!.id, true)).toBe(true);
          expect(yield* relay.answer("s", b!.id, true)).toBe(true);
          expect(yield* relay.answer("s", b!.id, false)).toBe(false);
          expect(yield* relay.answer("s", a!.id, false)).toBe(true);
          expect(yield* Effect.forEach([first, second], Fiber.join, { concurrency: 2 })).toEqual([
            false,
            true,
          ]);
          expect(yield* relay.pending("s")).toEqual([]);
        }),
      ),
  );

  it.live("interrupts a cancelled owner's durable wait and rejects a late answer", () =>
    withRelay((relay) =>
      Effect.gen(function* () {
        const { controller } = yield* runCancellation;
        const waiting = yield* relay.ask("s", "run-1", request, controller.signal);
        const [approval] = yield* pending(relay, "s", 1);
        controller.abort();
        expect(yield* Fiber.join(waiting)).toBe(false);
        expect(yield* pending(relay, "s", 0)).toEqual([]);
        expect(yield* relay.answer("s", approval.id, true)).toBe(false);
        expect(
          yield* sqlGet(
            "SELECT status FROM owner_workflow_executions WHERE workflow_name = 'RelayedApprovalExecution'",
          ),
        ).toEqual({ status: "interrupted" });
        expect(
          yield* sqlGet(
            "SELECT COUNT(*) AS count FROM owner_workflow_clocks WHERE status = 'scheduled'",
          ),
        ).toEqual({ count: 0 });
      }),
    ),
  );

  it.live("re-registers and resumes a pending approval after process-layer restart", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const directory = yield* fs.makeTempDirectoryScoped({ prefix: "relayed-approval-" });
        const file = path.join(directory, "owner.db");
        const first = yield* openRelay(file);
        const { controller } = yield* runCancellation;
        yield* first.relay.ask("s", "run-1", request, controller.signal);
        const [approval] = yield* pending(first.relay, "s", 1);
        yield* Scope.close(first.scope, Exit.void);

        const reopened = yield* openRelay(file);
        expect((yield* reopened.relay.pending("s")).map((entry) => entry.id)).toEqual([
          approval.id,
        ]);
        const scheduled = sqlGet(
          "SELECT COUNT(*) AS count FROM owner_workflow_clocks WHERE status = 'scheduled'",
        ).pipe(Effect.provideService(SqlClient.SqlClient, reopened.sql));
        expect(yield* scheduled).toEqual({ count: 1 });
        expect(yield* reopened.relay.answer("s", approval.id, true)).toBe(true);
        expect(yield* reopened.relay.pending("s")).toEqual([]);
        expect(yield* scheduled).toEqual({ count: 0 });
        yield* Scope.close(reopened.scope, Exit.void);
      }),
    ).pipe(Effect.provide([NodeFileSystem.layer, NodePath.layer])),
  );

  it.live("resumes an approval whose requester 0.0.17 stored under kind", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const directory = yield* fs.makeTempDirectoryScoped({ prefix: "relayed-requester-" });
        const file = path.join(directory, "owner.db");
        const first = yield* openRelay(file);
        const { controller } = yield* runCancellation;
        yield* first.relay.ask("s", "run-1", request, controller.signal);
        const [approval] = yield* pending(first.relay, "s", 1);
        yield* Scope.close(first.scope, Exit.void);

        const requesterMigration = migrations.findIndex((step) =>
          step.includes("relayed approval's requester names its case"),
        );
        expect(requesterMigration).toBeGreaterThanOrEqual(0);
        yield* Effect.acquireUseRelease(
          Effect.sync(() => new DatabaseSync(file)),
          (sqlite) =>
            Effect.gen(function* () {
              // The payload as 0.0.17 wrote it, with the requester's case under kind.
              sqlite.exec(`UPDATE owner_workflow_executions
                SET payload_json = json_set(payload_json, '$.requester',
                  json_object('kind', 'subagent', 'subagentId', 'child', 'name', NULL))
                WHERE workflow_name = 'RelayedApprovalExecution'`);
              // Only the steps that move the requester's key run again: replaying every later
              // step would recreate their tables.
              sqlite.exec(migrations[requesterMigration]);
              yield* migrateTypeKeys().pipe(
                Effect.provideServiceEffect(SqlClient.SqlClient, migrationClient(sqlite)),
              );
            }),
          (sqlite) => Effect.sync(() => sqlite.close()),
        );

        const reopened = yield* openRelay(file);
        expect(yield* reopened.relay.pending("s")).toMatchObject([
          {
            id: approval.id,
            requester: ApprovalRequester.make({ subagentId: "child", name: null }),
          },
        ]);
        expect(yield* reopened.relay.answer("s", approval.id, true)).toBe(true);
        expect(yield* reopened.relay.pending("s")).toEqual([]);
        yield* Scope.close(reopened.scope, Exit.void);
      }),
    ).pipe(Effect.provide([NodeFileSystem.layer, NodePath.layer])),
  );

  it.live("expires a retired request after restart without offering it for approval", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const directory = yield* fs.makeTempDirectoryScoped({ prefix: "relayed-timeout-" });
        const file = path.join(directory, "owner.db");
        const first = yield* openRelay(file);
        const { controller } = yield* runCancellation;
        yield* first.relay.ask("s", "run-1", request, controller.signal);
        const [approval] = yield* pending(first.relay, "s", 1);
        yield* Scope.close(first.scope, Exit.void);

        yield* Effect.scoped(
          Effect.gen(function* () {
            const closed = yield* Layer.build(Database.layer(file));
            const sql = Context.get(closed, SqlClient.SqlClient);
            yield* sqlRun(
              `UPDATE owner_workflow_executions SET payload_json = json_set(payload_json,
                '$.requester', json_object('type', 'external_agent', 'agent', 'codex'),
                '$.askedBy', 'agent') WHERE workflow_name = 'RelayedApprovalExecution'`,
            ).pipe(Effect.provideService(SqlClient.SqlClient, sql));
            yield* sqlRun(
              "UPDATE owner_workflow_clocks SET due_at = 0 WHERE status = 'scheduled'",
            ).pipe(Effect.provideService(SqlClient.SqlClient, sql));
          }),
        );

        const reopened = yield* openRelay(file);
        yield* completed().pipe(Effect.provideService(SqlClient.SqlClient, reopened.sql));
        expect(yield* reopened.relay.pending("s")).toEqual([]);
        expect(yield* reopened.relay.answer("s", approval.id, true)).toBe(false);
        yield* Scope.close(reopened.scope, Exit.void);
      }),
    ).pipe(Effect.provide([NodeFileSystem.layer, NodePath.layer])),
  );
});
