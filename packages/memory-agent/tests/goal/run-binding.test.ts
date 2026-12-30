import { DateTime, Effect, Fiber, Match, Schema, Stream } from "effect";
import { expect } from "vite-plus/test";
import { MemoryEntries } from "../../src/memory/entries.ts";
import { goalRunBindings } from "../../src/goals/run-bindings.ts";
import { GoalStates } from "../../src/goals/goal-state.ts";
import { chatApi } from "../support/chat-api.ts";
import { eventsOf, streamedText } from "../support/chat-client.ts";
import { responseGate, selectTestModel } from "../support/provider.ts";
import { TestEnv, freshSession, testAgent } from "../support/test-env.ts";
import { sqlGet, sqlRun } from "../support/sql.ts";

const goal = {
  statement: "Run safely",
  expectedResults: [{ id: "O1", text: "One durable run" }],
  constraints: [],
  nonGoals: [],
  assumptions: [],
  openQuestions: [],
  status: "active" as const,
};

/** A fresh session with an active Goal and the test model selected. Run IDs carry the session. */
const withGoal = Effect.gen(function* () {
  yield* selectTestModel();
  const session = yield* freshSession;
  yield* (yield* GoalStates).writeGoal(session, goal);
  return session;
});

/** Starts a run on the chat API: its stream of events, or the server's refusal. */
const post = Effect.fnUntraced(function* (
  session: string,
  runId: string,
  content = "hello",
  messageId = runId,
) {
  const api = yield* chatApi;
  return yield* api.run({
    params: { session },
    payload: { runId, messages: [{ id: messageId, role: "user", content }] },
  });
});

/** Follows a run's events after `after`, or from the start, as a reload does. */
const join = Effect.fnUntraced(function* (session: string, run: string, after?: string) {
  const api = yield* chatApi;
  return yield* api.join({ params: { session, run }, query: { after } });
});

const count = (sql: string, ...params: string[]) =>
  sqlGet(`SELECT count(*) AS n FROM ${sql}`, ...params);

const latestRevision = (session: string) =>
  Effect.gen(function* () {
    return yield* Schema.decodeUnknownEffect(
      Schema.Struct({ id: Schema.Finite, goal_instance_id: Schema.String }),
    )(
      yield* sqlGet(
        "SELECT id, goal_instance_id FROM goal_state_revisions WHERE session_id = ? ORDER BY id DESC LIMIT 1",
        session,
      ),
    );
  });

type Refusal = "approval-pending" | "starting" | "foreign-session" | "changed-goal";

/**
 * Pre-bind a run directly through the owner, then name the chat request that admission must
 * refuse before persisting anything.
 */
const refusedRequest = Effect.fnUntraced(function* (refusal: Refusal, session: string) {
  const reserved = `${session}:reserved`;
  const { id } = yield* latestRevision(session);
  yield* (yield* goalRunBindings).bind(session, reserved, id);
  return yield* Match.value(refusal).pipe(
    Match.when("approval-pending", () =>
      Effect.gen(function* () {
        // The reserved run stopped on an approval nobody has answered yet.
        yield* sqlRun(
          "INSERT INTO chat_runs (run_id, thread_id, status, started_at) VALUES (?, ?, 'interrupted', 0)",
          reserved,
          session,
        );
        yield* sqlRun(
          `INSERT INTO chat_interrupts (interrupt_id, run_id, thread_id, status, requested_at, payload)
            VALUES (?, ?, ?, 'pending', 0, '{}')`,
          `${reserved}:approval`,
          reserved,
          session,
        );
        return { session, runId: `${session}:bypass` };
      }),
    ),
    // The reserved run is bound in this process and its run has not begun yet.
    Match.when("starting", () => Effect.succeed({ session, runId: `${session}:bypass` })),
    Match.when("foreign-session", () =>
      Effect.map(freshSession, (other) => ({ session: other, runId: reserved })),
    ),
    Match.when("changed-goal", () =>
      Effect.gen(function* () {
        yield* (yield* GoalStates).writeGoal(session, {
          ...goal,
          expectedResults: [{ id: "O1", text: "New criterion" }],
        });
        return { session, runId: reserved };
      }),
    ),
    Match.exhaustive,
  );
});

// Only answers to "slow" user statements wait for this gate, so it holds exactly the in-progress baseline run.
const slowResponse = responseGate();

testAgent({ testProvider: { delayedResponseGate: slowResponse.waitFor } })(
  "Goal chat run admission",
  (it) => {
    it.effect("new Goal runs automatically acquire a durable binding", () =>
      Effect.gen(function* () {
        const session = yield* withGoal;
        yield* Effect.forEach(
          [`${session}:automatic`, `${session}:another-automatic`],
          Effect.fnUntraced(function* (runId) {
            const events = yield* eventsOf(yield* post(session, runId));
            expect(streamedText(events)).toContain("Hello from fast-1");
            expect(yield* sqlGet("SELECT status FROM chat_runs WHERE run_id = ?", runId)).toEqual({
              status: "completed",
            });
          }),
          { discard: true, concurrency: 1 },
        );
        expect(
          yield* count("memory_entries WHERE session_id = ? AND kind = 'user'", session),
        ).toEqual({
          n: 2,
        });
        expect(yield* count("goal_run_bindings WHERE session_id = ?", session)).toEqual({
          n: 2,
        });
        expect(yield* count("chat_runs WHERE thread_id = ?", session)).toEqual({ n: 2 });
        expect(
          yield* count(
            "durable_workflow_executions WHERE json_extract(payload_json, '$.identity.runId') = ?",
            `${session}:automatic`,
          ),
        ).toEqual({ n: 1 });
      }),
    );

    it.effect.each([
      { refusal: "approval-pending", error: "approval_pending" },
      { refusal: "starting", error: "run_in_progress" },
      { refusal: "foreign-session", error: "run_id_conflict" },
      { refusal: "changed-goal", error: "goal_state_changed" },
    ] as const)(
      "admission refuses $refusal before persisting a user statement",
      ({ refusal, error }) =>
        Effect.gen(function* () {
          const session = yield* withGoal;
          const target = yield* refusedRequest(refusal, session);
          expect(yield* Effect.flip(post(target.session, target.runId))).toEqual({ error });
          expect(yield* count("memory_entries WHERE session_id = ?", target.session)).toEqual({
            n: 0,
          });
          expect(yield* count("chat_runs WHERE run_id = ?", target.runId)).toEqual({ n: 0 });
          // Only the reserved run, bound beforehand, has a binding.
          expect(yield* count("goal_run_bindings WHERE run_id = ?", target.runId)).toEqual({
            n: refusal === "approval-pending" || refusal === "starting" ? 0 : 1,
          });
          expect(
            yield* count(
              "durable_workflow_executions WHERE json_extract(payload_json, '$.identity.runId') = ?",
              target.runId,
            ),
          ).toEqual({ n: 0 });
          // A request from another session with the reserved id does not end the reserved start.
          if (refusal === "foreign-session")
            expect(yield* Effect.flip(post(session, `${session}:next`))).toEqual({
              error: "run_in_progress",
            });
        }),
    );

    it.effect("a binding left without a run in this process does not refuse the next start", () =>
      Effect.gen(function* () {
        const session = yield* withGoal;
        const { id } = yield* latestRevision(session);
        // A start of this process was admitted and ended before its run began.
        yield* sqlRun(
          `INSERT INTO goal_run_bindings
            (run_id, session_id, goal_instance_id, goal_version, plan_version, goal_state_revision_id, created_at)
            SELECT ?, session_id, goal_instance_id, goal_version, plan_version, id, ?
            FROM goal_state_revisions WHERE id = ?`,
          `${session}:ended`,
          DateTime.formatIso(DateTime.nowUnsafe()),
          id,
        );
        const next = `${session}:next`;
        expect(streamedText(yield* eventsOf(yield* post(session, next)))).toContain(
          "Hello from fast-1",
        );
        expect(yield* sqlGet("SELECT status FROM chat_runs WHERE run_id = ?", next)).toEqual({
          status: "completed",
        });
      }),
    );

    it.effect("a refused request with a started run's id does not free that start", () =>
      Effect.gen(function* () {
        const session = yield* withGoal;
        const reserved = `${session}:reserved`;
        const { id } = yield* latestRevision(session);
        // Bound in this process and its run has not begun: the start is still going.
        yield* (yield* goalRunBindings).bind(session, reserved, id);
        // A request with a bound run's id is refused before admission; its end must not leave.
        expect(yield* Effect.flip(post(session, reserved))).toEqual({
          error: "automatic_goal_admission_unavailable",
        });
        expect(yield* Effect.flip(post(session, `${session}:next`))).toEqual({
          error: "run_in_progress",
        });
      }),
    );

    it.effect("a live run has one admission and replays only to its own session and run", () =>
      Effect.gen(function* () {
        const memoryEntries = yield* MemoryEntries;
        yield* selectTestModel();
        const session = yield* freshSession;
        const runId = `${session}:baseline`;
        yield* Effect.addFinalizer(() => Effect.sync(slowResponse.release));
        const reading = yield* Effect.forkScoped(eventsOf(yield* post(session, runId, "slow")), {
          startImmediately: true,
        });
        expect(yield* Effect.flip(post(session, runId, "slow", `${runId}:again`))).toEqual({
          error: "run_in_progress",
          runId,
        });
        slowResponse.release();
        expect(streamedText(yield* Fiber.join(reading))).toContain("done");
        const kinds = (id: string) =>
          Effect.map(memoryEntries.session(id), (session) =>
            session.map((memoryEntry) => memoryEntry.kind),
          );
        expect((yield* kinds(session)).filter((kind) => kind === "user")).toHaveLength(1);
        expect((yield* kinds(session)).filter((kind) => kind === "assistant")).toHaveLength(1);
        expect(yield* count("chat_runs WHERE run_id = ?", runId)).toEqual({ n: 1 });
        expect(streamedText(yield* eventsOf(yield* join(session, runId)))).toContain("done");

        const other = yield* freshSession;
        expect(yield* Effect.flip(post(other, runId, "must not persist", "other-m1"))).toEqual({
          error: "run_id_conflict",
        });
        expect(yield* memoryEntries.session(other)).toHaveLength(0);
        expect(yield* Effect.flip(join(other, runId))).toEqual({ error: "run_not_found" });
        // The place a join continues after must belong to the run it names. Otherwise an
        // authorized local run can be used to replay another session's memory log.
        const otherRunId = `${other}:owned`;
        yield* eventsOf(yield* post(other, otherRunId, "private", "other-m2"));
        const memoryOffset = (id: string) => `memory:v1:${encodeURIComponent(id)}:1`;
        expect(yield* Effect.flip(join(other, otherRunId, memoryOffset(runId)))).toEqual({
          error: "invalid_stream_offset",
        });
        const ownOffset = yield* eventsOf(yield* join(other, otherRunId, memoryOffset(otherRunId)));
        expect(streamedText(ownOffset)).toContain("Hello from fast-1");
      }),
    );
  },
);

// Reopening replaces the agent, so this block reads services through `env.use` only.
testAgent({ testProvider: {} })("Goal chat run binding across reopen", (it) => {
  it.effect(
    "a real AgentChat run keeps its automatically bound Goal version after the owner reopens",
    () =>
      Effect.gen(function* () {
        const env = yield* TestEnv;
        const session = yield* env.use(withGoal);
        const revision = yield* latestRevision(session);
        const runId = `${session}:bound`;
        const delivered = yield* Stream.runCollect(yield* post(session, runId));
        expect(streamedText(delivered.map(({ data }) => data))).toContain("Hello from fast-1");
        expect(delivered.length).toBeGreaterThan(1);
        expect(delivered.every(({ id }) => id.startsWith("sdk-stream:v1:"))).toBe(true);
        const firstOffset = delivered[0].id;

        // Recreate the whole agent over the same storage: persisted evidence survives an owner
        // restart. This does not cover SSE replay from a different OS process. The chat API reads
        // the agent open now, so it follows the reopen.
        yield* env.reopen;
        expect(yield* Stream.runCollect(yield* join(session, runId, firstOffset))).toEqual(
          delivered.slice(1),
        );
        yield* Effect.forEach(
          ["memory:v1:wrong:1", "sdk-stream:v1:wrong:1", `sdk-stream:v1:${runId}:99999999`, "now"],
          Effect.fnUntraced(function* (badOffset) {
            expect(yield* Effect.flip(join(session, runId, badOffset))).toEqual({
              error: "invalid_stream_offset",
            });
          }),
          { discard: true, concurrency: 1 },
        );
        const other = yield* env.use(freshSession);
        expect(yield* Effect.flip(join(other, runId, firstOffset))).toEqual({
          error: "run_not_found",
        });

        const memoryEntries = yield* env.use(MemoryEntries);
        expect(
          yield* sqlGet("SELECT thread_id, status FROM chat_runs WHERE run_id = ?", runId),
        ).toEqual({ thread_id: session, status: "completed" });
        const kinds = (yield* memoryEntries.session(session)).map(
          (memoryEntry) => memoryEntry.kind,
        );
        expect(kinds.filter((kind) => kind === "user")).toHaveLength(1);
        expect(kinds.filter((kind) => kind === "assistant")).toHaveLength(1);
        expect(
          yield* sqlGet(
            "SELECT session_id, goal_instance_id, goal_version, goal_state_revision_id FROM goal_run_bindings WHERE run_id = ?",
            runId,
          ),
        ).toEqual({
          session_id: session,
          goal_instance_id: revision.goal_instance_id,
          goal_version: 1,
          goal_state_revision_id: revision.id,
        });

        const before = yield* count("memory_entries WHERE session_id = ?", session);
        expect(yield* Effect.flip(post(session, runId, "do it again", "again"))).toEqual({
          error: "run_already_completed",
        });
        expect(yield* count("memory_entries WHERE session_id = ?", session)).toEqual(before);
        // The refused statement leaves the run's log as it was.
        expect(yield* Stream.runCollect(yield* join(session, runId, firstOffset))).toEqual(
          delivered.slice(1),
        );
        // A failed run's ID is spent: a later run comes under a new ID, never the same one again.
        yield* sqlRun("UPDATE chat_runs SET status = 'failed' WHERE run_id = ?", runId);
        expect(yield* Effect.flip(post(session, runId, "repeat the failed run", "retry"))).toEqual({
          error: "run_id_conflict",
        });
        expect(yield* count("memory_entries WHERE session_id = ?", session)).toEqual(before);
      }),
  );
});
