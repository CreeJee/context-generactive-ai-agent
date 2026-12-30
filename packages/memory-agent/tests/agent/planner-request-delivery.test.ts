import { Effect, Option, Schedule, Schema } from "effect";
import { expect } from "vite-plus/test";
import { Sessions } from "memory-agent";
import { messageText } from "../../src/agent/compaction.ts";
import { GoalTaskAttempts } from "../../src/goal-board/goal-task-attempts.ts";
import { RunStore } from "../../src/run-loop/store.ts";
import { goalInput } from "../../src/testing/goal-board.ts";
import { GoalStates } from "../../src/goals/goal-state.ts";
import { send } from "../agents/agent-env.ts";
import { selectTestModel } from "../support/provider.ts";
import { sqlAll, sqlGet } from "../support/sql.ts";
import { TestEnv, testAgent } from "../support/test-env.ts";

/**
 * A new conversation whose Goal runs as a Goal board. Goal orchestration is not started, so a call
 * a test stores for it stays as the test stored it.
 */
const boardSession = Effect.gen(function* () {
  const { project } = yield* TestEnv;
  const session = yield* (yield* Sessions).create(project.id);
  yield* selectTestModel();
  const goalStates = yield* GoalStates;
  yield* goalStates.move(session.id, "goal");
  yield* goalStates.writeGoal(session.id, goalInput);
  const goalInstanceId = Option.getOrThrow(
    Option.fromNullishOr(yield* goalStates.goalInstanceId(session.id)),
  );
  const attempts = yield* GoalTaskAttempts;
  yield* attempts.registerGoal({
    goalInstanceId,
    projectRoot: project.root,
    mode: "sequential",
    goalVersion: 1,
  });
  return { session, goalInstanceId, attempts };
});

const CallRows = Schema.Array(
  Schema.Struct({
    id: Schema.String,
    state: Schema.Literals(["waiting", "delivered"]),
    delivered_run_id: Schema.NullOr(Schema.String),
  }),
);
/** The board's planner requests of a conversation, as fixture SQL reads them. */
const plannerRequests = (sessionId: string) =>
  Effect.flatMap(
    sqlAll(
      `SELECT id, state, delivered_run_id FROM model_notices
       WHERE session_id = ? AND sender = 'board' ORDER BY created_at, id`,
      sessionId,
    ),
    Schema.decodeUnknownEffect(CallRows),
  );

const RunIds = Schema.Array(Schema.Struct({ run_id: Schema.String }));
/** The conversation's runs, oldest first. */
const runIds = (sessionId: string) =>
  Effect.map(
    Effect.flatMap(
      sqlAll(
        "SELECT run_id FROM chat_runs WHERE thread_id = ? ORDER BY started_at, rowid",
        sessionId,
      ),
      Schema.decodeUnknownEffect(RunIds),
    ),
    (rows) => rows.map((row) => row.run_id),
  );

testAgent({ testProvider: {} })("the board's planner request in chat", (it) => {
  it.effect("a board's planner request starts a run that tells it and delivers it", () =>
    Effect.gen(function* () {
      const { session, goalInstanceId, attempts } = yield* boardSession;
      // The call is stored the way Goal orchestration stores one.
      yield* attempts.recordPlanner(
        { goalInstanceId, sessionId: session.id },
        { rounds: 0, met: 0, situation: "s-1" },
        Option.some(["expected_results_open"]),
      );
      const [waiting] = yield* plannerRequests(session.id);
      expect(waiting).toMatchObject({ state: "waiting" });
      const callId = waiting.id;

      // The user's run ends; the conversation wakes and the board's run takes the call.
      yield* send(session.id, "hello");
      const [delivered] = yield* plannerRequests(session.id).pipe(
        Effect.repeat({
          until: (calls) => calls.every((call) => call.state === "delivered"),
          schedule: Schedule.spaced("20 millis"),
        }),
        Effect.timeout("10 seconds"),
      );

      const messages = yield* (yield* RunStore).thread(session.id);
      const boardMessages = messages.flatMap((message, index) =>
        message.role === "user" && message.modelNotice?.next === "board"
          ? [{ message, index }]
          : [],
      );
      expect(boardMessages).toHaveLength(1);
      const { message: told, index } = boardMessages[0];
      expect(messageText(told)).toContain("automatic Goal board follow-up");
      expect(messageText(told)).toContain("An expected result of the Goal is unplanned or not_met");
      expect(told.toldNotices).toEqual([callId]);
      // The run the user started carries no call.
      expect(
        messages
          .slice(0, index)
          .some(
            (message) => message.role === "user" && (message.toldNotices ?? []).includes(callId),
          ),
      ).toBe(false);
      const [userRunId] = yield* runIds(session.id);
      expect(delivered?.delivered_run_id).not.toBeNull();
      expect(delivered?.delivered_run_id).not.toBe(userRunId);
      // The answered call starts no further run.
      yield* Effect.sleep("300 millis");
      expect(yield* runIds(session.id)).toHaveLength(2);
    }),
  );

  it.effect("a user statement makes a stalled board request its planner again", () =>
    Effect.gen(function* () {
      const { session, goalInstanceId, attempts } = yield* boardSession;
      // Past the limit of rounds the board waits for the user.
      yield* attempts.recordPlanner(
        { goalInstanceId, sessionId: session.id },
        { rounds: 4, met: 0, situation: "s-1" },
        Option.none(),
      );
      yield* send(session.id, "계속해 줘");
      expect(
        yield* sqlGet(
          "SELECT planner_rounds, planner_situation FROM goal_boards WHERE goal_instance_id = ?",
          goalInstanceId,
        ),
      ).toEqual({ planner_rounds: 0, planner_situation: null });
    }),
  );
});
