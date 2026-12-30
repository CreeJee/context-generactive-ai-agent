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
import {
  SubagentApprovalRequests,
  type SubagentApprovalRequest,
} from "../src/approvals/subagent-requests.ts";
import { ApprovalRequester } from "../src/approvals/subagent-request-state.ts";
import { Database } from "../src/db/database.ts";
import { migrations } from "../src/db/migrations.ts";
import { runCancellation } from "./support/run-cancellation.ts";
import { sqlGet, sqlRun } from "./support/sql.ts";

const request: SubagentApprovalRequest = {
  requester: ApprovalRequester.make({ subagentId: "child", name: null }),
  toolName: "write_file",
  argumentsJson: "{}",
  reason: "Approve this write",
  askedBy: "every_call",
};

const withApprovalRequests = <A, E, R>(
  use: (
    approvalRequests: SubagentApprovalRequests["Service"],
  ) => Effect.Effect<A, E, R | SqlClient.SqlClient>,
  timeoutMs = 60_000,
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const databaseContext = yield* Layer.build(Database.layer(":memory:"));
      const approvalContext = yield* Layer.build(
        SubagentApprovalRequests.layerWith({ timeoutMs }).pipe(
          Layer.provide(Layer.succeedContext(databaseContext)),
        ),
      );
      const approvalRequests = yield* Effect.provideContext(
        SubagentApprovalRequests,
        approvalContext,
      );
      return yield* use(approvalRequests).pipe(
        Effect.provideService(
          SqlClient.SqlClient,
          Context.get(databaseContext, SqlClient.SqlClient),
        ),
      );
    }),
  );

const openApprovalRequests = Effect.fnUntraced(function* (file: string) {
  const scope = yield* Scope.make();
  const databaseContext = yield* Layer.build(Database.layer(file)).pipe(
    Effect.provideService(Scope.Scope, scope),
  );
  const sql = Context.get(databaseContext, SqlClient.SqlClient);
  const approvalContext = yield* Layer.build(
    SubagentApprovalRequests.layerWith({ timeoutMs: 60_000 }).pipe(
      Layer.provide(Layer.succeedContext(databaseContext)),
    ),
  ).pipe(Effect.provideService(Scope.Scope, scope));
  const approvalRequests = yield* Effect.provideContext(SubagentApprovalRequests, approvalContext);
  return { sql, approvalRequests, scope };
});

// Waits up to 2 s for the session to hold `count` approvals: the asking workflow registers its
// approval on its own fiber, which a busy CI runner reaches later than back-to-back retries do.
const pending = (
  approvalRequests: SubagentApprovalRequests["Service"],
  sessionId: string,
  count: number,
) =>
  approvalRequests.pending(sessionId).pipe(
    Effect.filterOrFail(
      (approvals) => approvals.length === count,
      (approvals) => `expected ${count} pending approvals, found ${approvals.length}`,
    ),
    Effect.retry({ schedule: Schedule.spaced("10 millis"), times: 200 }),
  );

// Looks for the completed Goal 100 times, yielding to it between looks.
const completed = () =>
  sqlGet(
    "SELECT status FROM durable_workflow_executions WHERE workflow_name = 'SubagentApprovalRequestExecution'",
  ).pipe(
    Effect.map(Schema.is(Schema.Struct({ status: Schema.Literal("completed") }))),
    Effect.tap((done) => Effect.when(Effect.yieldNow, Effect.succeed(!done))),
    Effect.repeat({ until: (done) => done, times: 99 }),
    Effect.flatMap((done) =>
      done ? Effect.void : Effect.fail("approval workflow did not complete"),
    ),
  );

describe("durable a subagent approval request", () => {
  it.live(
    "isolates session/run approvals and treats same-value duplicate answers idempotently",
    () =>
      withApprovalRequests((approvalRequests) =>
        Effect.gen(function* () {
          const { controller } = yield* runCancellation;
          const first = yield* approvalRequests.ask("s", "run-1", request, controller.signal);
          const second = yield* approvalRequests.ask(
            "s",
            "run-2",
            { ...request, reason: "Approve the second write" },
            controller.signal,
          );
          // Both can share a millisecond, so createdAt does not order them.
          const approvals = yield* pending(approvalRequests, "s", 2);
          const a = approvals.find((approval) => approval.reason === request.reason);
          const b = approvals.find((approval) => approval.reason !== request.reason);
          expect(yield* approvalRequests.answer("other", b!.id, true)).toBe(false);
          expect(yield* approvalRequests.answer("s", b!.id, true)).toBe(true);
          expect(yield* approvalRequests.answer("s", b!.id, true)).toBe(true);
          expect(yield* approvalRequests.answer("s", b!.id, false)).toBe(false);
          expect(yield* approvalRequests.answer("s", a!.id, false)).toBe(true);
          expect(yield* Effect.forEach([first, second], Fiber.join, { concurrency: 2 })).toEqual([
            false,
            true,
          ]);
          expect(yield* approvalRequests.pending("s")).toEqual([]);
        }),
      ),
  );

  it.live("interrupts a cancelled owner's durable wait and rejects a late answer", () =>
    withApprovalRequests((approvalRequests) =>
      Effect.gen(function* () {
        const { controller } = yield* runCancellation;
        const waiting = yield* approvalRequests.ask("s", "run-1", request, controller.signal);
        const [approval] = yield* pending(approvalRequests, "s", 1);
        controller.abort();
        expect(yield* Fiber.join(waiting)).toBe(false);
        expect(yield* pending(approvalRequests, "s", 0)).toEqual([]);
        expect(yield* approvalRequests.answer("s", approval.id, true)).toBe(false);
        expect(
          yield* sqlGet(
            "SELECT status FROM durable_workflow_executions WHERE workflow_name = 'SubagentApprovalRequestExecution'",
          ),
        ).toEqual({ status: "interrupted" });
        expect(
          yield* sqlGet(
            "SELECT COUNT(*) AS count FROM durable_workflow_clocks WHERE status = 'scheduled'",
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
        const directory = yield* fs.makeTempDirectoryScoped({
          prefix: "approvalRequests-approval-",
        });
        const file = path.join(directory, "owner.db");
        const first = yield* openApprovalRequests(file);
        const { controller } = yield* runCancellation;
        yield* first.approvalRequests.ask("s", "run-1", request, controller.signal);
        const [approval] = yield* pending(first.approvalRequests, "s", 1);
        yield* Scope.close(first.scope, Exit.void);

        const reopened = yield* openApprovalRequests(file);
        expect((yield* reopened.approvalRequests.pending("s")).map((entry) => entry.id)).toEqual([
          approval.id,
        ]);
        const scheduled = sqlGet(
          "SELECT COUNT(*) AS count FROM durable_workflow_clocks WHERE status = 'scheduled'",
        ).pipe(Effect.provideService(SqlClient.SqlClient, reopened.sql));
        expect(yield* scheduled).toEqual({ count: 1 });
        expect(yield* reopened.approvalRequests.answer("s", approval.id, true)).toBe(true);
        expect(yield* reopened.approvalRequests.pending("s")).toEqual([]);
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
        const directory = yield* fs.makeTempDirectoryScoped({
          prefix: "approvalRequests-requester-",
        });
        const file = path.join(directory, "owner.db");
        const first = yield* openApprovalRequests(file);
        const { controller } = yield* runCancellation;
        yield* first.approvalRequests.ask("s", "run-1", request, controller.signal);
        const [approval] = yield* pending(first.approvalRequests, "s", 1);
        yield* Scope.close(first.scope, Exit.void);

        const requesterMigration = migrations.findIndex((step) =>
          step.includes("A relayed approval's requester names its case"),
        );
        expect(requesterMigration).toBeGreaterThanOrEqual(0);
        const older = path.join(directory, "0.0.17.db");
        yield* Effect.acquireUseRelease(
          Effect.sync(() => new DatabaseSync(older)),
          (sqlite) =>
            Effect.sync(() => {
              migrations.slice(0, requesterMigration).forEach((step) => sqlite.exec(step));
              // The wait as 0.0.17 stored it, with the requester's case under kind.
              sqlite.exec(`PRAGMA user_version = ${requesterMigration};
                ATTACH '${file}' AS written;
                INSERT INTO owner_workflow_executions
                    (execution_id, workflow_name, payload_json, status)
                  SELECT execution_id, 'RelayedApprovalExecution', json_set(payload_json, '$.requester',
                    json_object('kind', 'subagent', 'subagentId', 'child', 'name', NULL)), status
                  FROM written.durable_workflow_executions;
                INSERT INTO owner_workflow_clocks
                    (execution_id, clock_name, workflow_name, deferred_name, due_at, status)
                  SELECT execution_id,
                    replace(clock_name, 'SubagentApprovalRequest/', 'RelayedApproval/'),
                    'RelayedApprovalExecution',
                    replace(deferred_name, 'SubagentApprovalRequest/', 'RelayedApproval/'),
                    due_at, status
                  FROM written.durable_workflow_clocks;`);
            }),
          (sqlite) => Effect.sync(() => sqlite.close()),
        );

        const reopened = yield* openApprovalRequests(older);
        expect(yield* reopened.approvalRequests.pending("s")).toMatchObject([
          {
            id: approval.id,
            requester: ApprovalRequester.make({ subagentId: "child", name: null }),
          },
        ]);
        expect(yield* reopened.approvalRequests.answer("s", approval.id, true)).toBe(true);
        expect(yield* reopened.approvalRequests.pending("s")).toEqual([]);
        yield* Scope.close(reopened.scope, Exit.void);
      }),
    ).pipe(Effect.provide([NodeFileSystem.layer, NodePath.layer])),
  );

  it.live("recovers an overdue durable timeout and rejects the losing approval", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const directory = yield* fs.makeTempDirectoryScoped({
          prefix: "approvalRequests-timeout-",
        });
        const file = path.join(directory, "owner.db");
        const first = yield* openApprovalRequests(file);
        const { controller } = yield* runCancellation;
        yield* first.approvalRequests.ask("s", "run-1", request, controller.signal);
        const [approval] = yield* pending(first.approvalRequests, "s", 1);
        yield* Scope.close(first.scope, Exit.void);

        yield* Effect.scoped(
          Effect.gen(function* () {
            const closed = yield* Layer.build(Database.layer(file));
            yield* sqlRun(
              "UPDATE durable_workflow_clocks SET due_at = 0 WHERE status = 'scheduled'",
            ).pipe(
              Effect.provideService(SqlClient.SqlClient, Context.get(closed, SqlClient.SqlClient)),
            );
          }),
        );

        const reopened = yield* openApprovalRequests(file);
        yield* completed().pipe(Effect.provideService(SqlClient.SqlClient, reopened.sql));
        expect(yield* reopened.approvalRequests.pending("s")).toEqual([]);
        expect(yield* reopened.approvalRequests.answer("s", approval.id, true)).toBe(false);
        yield* Scope.close(reopened.scope, Exit.void);
      }),
    ).pipe(Effect.provide([NodeFileSystem.layer, NodePath.layer])),
  );
});
