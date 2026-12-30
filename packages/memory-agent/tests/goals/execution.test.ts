import { Cause, Deferred, Effect, Fiber, MutableHashMap, Option, Schedule, Schema } from "effect";
import { expect } from "vite-plus/test";
import { AgentChat } from "../../src/agent/chat.ts";
import { messageText } from "../../src/agent/compaction.ts";
import { GoalTaskAttempts } from "../../src/goal-board/goal-task-attempts.ts";
import type { JsonValue as Json } from "../../src/json.ts";
import { Projects } from "../../src/projects/projects.ts";
import { QueuedMessages } from "../../src/queued-messages/queue.ts";
import { QueuedMessageEdit } from "../../src/queued-messages/queue-state.ts";
import { Sessions } from "../../src/sessions/sessions.ts";
import type { ScriptedResponder, ScriptedResponse } from "../../src/testing/scripted-model.ts";
import { BoardAuthor } from "../../src/goals/goal-task.ts";
import { GoalExecutionStates } from "../../src/goals/execution.ts";
import { AgentDelegations } from "../../src/agent-delegations/store.ts";
import { GoalStates, type WriteGoal, type WritePlan } from "../../src/goals/goal-state.ts";
import { sendStatement } from "../support/chat-client.ts";
import { selectTestModel } from "../support/provider.ts";
import { sqlAll, sqlGet, sqlRun } from "../support/sql.ts";
import { TestEnv, testAgent } from "../support/test-env.ts";

/**
 * An approved Plan runs on a Goal board: Goal task agents execute it and the session's chat plans.
 * The chat never executes or continues the Plan itself.
 */

const goal = {
  statement: "Finish the approved work",
  expectedResults: [{ id: "O1", text: "Implemented and verified" }],
  constraints: [],
  nonGoals: [],
  assumptions: [],
  openQuestions: [],
  status: "active" as const,
};
const plan = {
  summary: "Implement",
  status: "ready" as const,
  risks: [],
  openQuestions: [],
  goalTasks: [
    {
      id: "p1",
      title: "Implement",
      description: "Perform the work",
      dependsOn: [],
      acceptanceCriteria: ["Check passes"],
      ruleRefs: [],
      expectedResults: ["O1"],
    },
  ],
};

const call = (id: string, name: string, input: Json): ScriptedResponse => ({
  toolCalls: [{ id, name, arguments: JSON.stringify(input) }],
});

/** The shared model answers each session from that session's own responses. */
const scripts = MutableHashMap.empty<string, readonly ScriptedResponse[]>();
/**
 * Requests of threads without responses of their own, such as a Goal task's agent, whose history carries
 * one of these texts: each waits until the test lets its gate go, then answers.
 */
const heldRequests = MutableHashMap.empty<string, Deferred.Deferred<void>>();

const responder: ScriptedResponder = (invocation) =>
  Effect.gen(function* () {
    const threadId = invocation.run.threadId;
    const held = MutableHashMap.has(scripts, threadId)
      ? undefined
      : [...heldRequests].find(([text]) =>
          invocation.history.some((message) => messageText(message).includes(text)),
        );
    if (held !== undefined)
      return { text: "Goal task work done.", waitFor: Deferred.await(held[1]) };
    const [response, ...rest] = Option.getOrElse(MutableHashMap.get(scripts, threadId), () => []);
    if (response === undefined)
      return yield* new Cause.UnknownError(undefined, `Unexpected model iteration in ${threadId}`);
    MutableHashMap.set(scripts, threadId, rest);
    return response;
  });

/** A fresh session answered by `responses`, with the Goal and Plan `saved` before any run. */
const started = Effect.fnUntraced(function* (
  responses: readonly ScriptedResponse[],
  saved: { readonly goal: WriteGoal | null; readonly plan: WritePlan | null },
) {
  const env = yield* TestEnv;
  const id = (yield* env.use(
    Effect.flatMap(Sessions, (sessions) => sessions.create(env.project.id)),
  )).id;
  MutableHashMap.set(scripts, id, responses);
  yield* Effect.addFinalizer(() => Effect.sync(() => MutableHashMap.remove(scripts, id)));
  yield* env.use(
    Effect.gen(function* () {
      yield* selectTestModel();
      const goalStates = yield* GoalStates;
      yield* Effect.when(
        Effect.suspend(() => goalStates.writeGoal(id, saved.goal ?? goal)),
        Effect.succeed(saved.goal !== null),
      );
      yield* Effect.when(
        Effect.suspend(() => goalStates.writePlan(id, saved.plan ?? plan)),
        Effect.succeed(saved.plan !== null),
      );
    }),
  );
  const boardGoal = env.use(
    Effect.gen(function* () {
      const goalInstanceId = yield* (yield* GoalStates).goalInstanceId(id);
      return goalInstanceId === null
        ? Option.none()
        : Option.filter(
            yield* (yield* GoalTaskAttempts).goal(goalInstanceId),
            (found) => found.active,
          );
    }),
  );
  return {
    id,
    invocations: () => env.provider!.invocations.filter(({ run }) => run.threadId === id),
    board: Effect.map(boardGoal, Option.isSome),
  };
});

/** A fresh session whose Goal has a ready Plan, answered by `responses`. */
const planned = (responses: readonly ScriptedResponse[]) => started(responses, { goal, plan });

/** For the rest of the test the owner approves a ready Plan; afterwards the user does again. */
const ownerApproves = Effect.gen(function* () {
  const env = yield* TestEnv;
  const permit = (mode: "ask" | "full") =>
    env.use(
      Effect.flatMap(Projects, (projects) => projects.setPermissionMode(env.project.id, mode)),
    );
  yield* permit("full");
  yield* Effect.addFinalizer(() => Effect.orDie(permit("ask")));
});

/** Long enough for the follow-up after a run's end to have started a board, had it meant to. */
const afterFollowup = Effect.sleep("300 millis");

/** Wakes the conversation as a page does when it removes a queued message. */
const wake = (sessionId: string) =>
  Effect.flatMap(TestEnv, (env) =>
    env.use(
      Effect.gen(function* () {
        const item = yield* (yield* QueuedMessages).add(sessionId, "poke", [], "wake");
        yield* (yield* AgentChat).editQueuedMessage(sessionId, item.id, QueuedMessageEdit.remove());
      }),
    ),
  );

const waitForBoard = <E>(board: Effect.Effect<boolean, E>) =>
  board.pipe(
    Effect.repeat({ until: (running) => running, schedule: Schedule.spaced(10) }),
    Effect.timeout("5 seconds"),
  );

const Count = Schema.Struct({ count: Schema.Finite });
/** How many attempts the Goal task of the Goal instance got. */
const attemptsOf = (goalInstanceId: string, goalTaskId: string) =>
  Effect.map(
    Effect.flatMap(
      sqlGet(
        "SELECT count(*) AS count FROM goal_task_attempts WHERE goal_instance_id = ? AND goal_task_id = ?",
        goalInstanceId,
        goalTaskId,
      ),
      Schema.decodeUnknownEffect(Count),
    ),
    (row) => row.count,
  );

/** The Goal task's status in the session's Plan. */
const goalTaskStatus = (sessionId: string, goalTaskId: string) =>
  Effect.flatMap(TestEnv, (env) =>
    env.use(
      Effect.map(
        Effect.flatMap(GoalStates, (goalStates) => goalStates.get(sessionId)),
        (state) => state.plan?.goalTasks.find((goalTask) => goalTask.id === goalTaskId)?.status,
      ),
    ),
  );

/** Repeats `check` until `done`. */
const eventually = <A, E, R>(check: Effect.Effect<A, E, R>, done: (value: A) => boolean) =>
  check.pipe(
    Effect.repeat({ until: done, schedule: Schedule.spaced(20) }),
    Effect.timeout("15 seconds"),
  );

/**
 * A running board whose Goal task p1 has the title `marker`, stopped by the user's stop of the chat
 * while p1's agent waits for its model. Letting `gate` go answers that agent.
 */
const stoppedWhileGoalTaskRuns = Effect.fnUntraced(function* (marker: string) {
  const env = yield* TestEnv;
  const gate = yield* Deferred.make<void>();
  MutableHashMap.set(heldRequests, marker, gate);
  yield* Effect.addFinalizer(() =>
    Effect.andThen(
      Deferred.succeed(gate, undefined),
      Effect.sync(() => MutableHashMap.remove(heldRequests, marker)),
    ),
  );
  const session = yield* started([], {
    goal,
    plan: {
      ...plan,
      goalTasks: plan.goalTasks.map((goalTask) => ({ ...goalTask, title: marker })),
    },
  });
  yield* env.use(Effect.flatMap(AgentChat, (chat) => chat.moveGoalPhase(session.id, "run")));
  yield* waitForBoard(session.board);
  yield* eventually(
    Effect.sync(() =>
      env.provider!.invocations.some(
        (invocation) =>
          invocation.run.threadId !== session.id &&
          invocation.history.some((message) => messageText(message).includes(marker)),
      ),
    ),
    Boolean,
  );
  const goalInstanceId = (yield* env.use(
    Effect.flatMap(GoalStates, (goalStates) => goalStates.goalInstanceId(session.id)),
  ))!;
  yield* env.use(Effect.flatMap(AgentChat, (chat) => chat.cancel(session.id)));
  return { session, gate, goalInstanceId };
});

testAgent({ testProvider: { responder } })("approved Plan execution", (it) => {
  it.effect("approving the Plan runs it on a Goal board", () =>
    Effect.gen(function* () {
      const env = yield* TestEnv;
      const session = yield* planned([]);
      expect(yield* session.board).toBe(false);
      yield* env.use(Effect.flatMap(AgentChat, (chat) => chat.moveGoalPhase(session.id, "run")));
      yield* waitForBoard(session.board);
      // The board executes it; no model call ran for the approval.
      expect(session.invocations()).toHaveLength(0);
    }),
  );

  it.effect("the board takes over an approved Plan left without one after the next run", () =>
    Effect.gen(function* () {
      const env = yield* TestEnv;
      const session = yield* planned([{ text: "Noted." }]);
      // Approved before boards ran approved Plans: the phase moved without one.
      yield* env.use(
        Effect.flatMap(GoalStates, (goalStates) => goalStates.move(session.id, "run")),
      );
      expect(yield* session.board).toBe(false);
      yield* sendStatement(session.id, `${session.id}-run`, "How is the Plan going?");
      yield* waitForBoard(session.board);
      // The chat did not continue the Plan after its run.
      expect(session.invocations()).toHaveLength(1);
    }),
  );

  it.effect("a notice run after a failed Goal run does not start its board", () =>
    Effect.gen(function* () {
      const env = yield* TestEnv;
      const session = yield* planned([]);
      yield* env.use(
        Effect.flatMap(GoalStates, (goalStates) => goalStates.move(session.id, "run")),
      );
      expect(yield* session.board).toBe(false);
      // A failed Goal run stopped the execution, and a notice run ended after it.
      yield* env.use(
        Effect.flatMap(GoalExecutionStates, (execution) =>
          execution.stop(session.id, "run_failed"),
        ),
      );
      yield* sqlRun(
        `INSERT INTO chat_runs (run_id, thread_id, status, started_at, finished_at, saved_steps)
         VALUES (?, ?, 'completed', 1000, 2000, 1)`,
        `${session.id}:notice-run`,
        session.id,
      );
      yield* wake(session.id);
      yield* afterFollowup;
      expect(yield* session.board).toBe(false);
      expect(session.invocations()).toHaveLength(0);
    }),
  );

  it.effect(
    "the owner approves a ready Plan once the run ends when the permission mode asks nobody",
    () =>
      Effect.gen(function* () {
        const env = yield* TestEnv;
        yield* ownerApproves;
        const session = yield* planned([
          call("goal", "write_goal", goal),
          call("plan", "write_plan", plan),
          { text: "The board will run the Goal tasks." },
        ]);
        yield* env.use(
          Effect.flatMap(GoalStates, (goalStates) => goalStates.move(session.id, "goal")),
        );
        yield* sendStatement(session.id, `${session.id}-run`, "Get this done");
        yield* waitForBoard(session.board);
        const state = yield* env.use(
          Effect.flatMap(GoalStates, (goalStates) => goalStates.get(session.id)),
        );
        expect([state.phase, state.plan?.status]).toEqual(["running", "executing"]);
        // The planner keeps the project's tools; only its prompt leaves the Goal tasks to the board.
        const tools = session.invocations()[0]?.toolNames ?? [];
        expect(tools).toEqual(expect.arrayContaining(["write_goal", "write_plan", "write_file"]));
        expect(tools).not.toContain("update_workflow_progress");
      }),
  );

  it.effect("the owner starts no board in the run that first saves the Goal", () =>
    Effect.gen(function* () {
      const env = yield* TestEnv;
      yield* ownerApproves;
      const session = yield* started(
        [
          call("goal", "write_goal", goal),
          call("plan", "write_plan", plan),
          { text: "This is what I understood. Is it right?" },
          { text: "The board will run the Goal tasks." },
        ],
        { goal: null, plan: null },
      );
      yield* env.use(
        Effect.flatMap(GoalStates, (goalStates) => goalStates.move(session.id, "goal")),
      );
      yield* sendStatement(session.id, `${session.id}-run`, "Get this done");
      yield* afterFollowup;
      // The user could not answer the Goal yet: the ready Plan waits.
      const state = yield* env.use(
        Effect.flatMap(GoalStates, (goalStates) => goalStates.get(session.id)),
      );
      expect([state.phase, state.plan?.status]).toEqual(["planning", "ready"]);
      expect(yield* session.board).toBe(false);
      // The run that ends after the user answered that Goal starts its board.
      yield* sendStatement(session.id, `${session.id}-answer`, "Yes, go on");
      yield* waitForBoard(session.board);
    }),
  );

  it.effect("a stageOnly Goal keeps its ready Plan for review even when the owner approves", () =>
    Effect.gen(function* () {
      const env = yield* TestEnv;
      yield* ownerApproves;
      const session = yield* planned([{ text: "The Plan is ready." }]);
      const state = env.use(Effect.flatMap(GoalStates, (goalStates) => goalStates.get(session.id)));
      yield* env.use(
        Effect.flatMap(GoalStates, (goalStates) => goalStates.move(session.id, "goal", true)),
      );
      // A Move goal without stageOnly keeps it.
      yield* env.use(
        Effect.flatMap(GoalStates, (goalStates) => goalStates.move(session.id, "goal")),
      );
      expect((yield* state).stageOnly).toBe(true);
      yield* sendStatement(session.id, `${session.id}-run`, "Yes, go on");
      yield* afterFollowup;
      const waiting = yield* state;
      expect([waiting.phase, waiting.plan?.status]).toEqual(["planning", "ready"]);
      expect(yield* session.board).toBe(false);
      // Move run starts the board and clears the flag.
      yield* env.use(Effect.flatMap(AgentChat, (chat) => chat.moveGoalPhase(session.id, "run")));
      yield* waitForBoard(session.board);
      expect((yield* state).stageOnly).toBe(false);
    }),
  );

  it.effect("Move chat clears stageOnly", () =>
    Effect.gen(function* () {
      const env = yield* TestEnv;
      const session = yield* planned([]);
      const move = (to: "goal" | "chat", stageOnly?: boolean) =>
        env.use(
          Effect.flatMap(GoalStates, (goalStates) => goalStates.move(session.id, to, stageOnly)),
        );
      expect((yield* move("goal", true)).stageOnly).toBe(true);
      expect((yield* move("chat")).stageOnly).toBe(false);
      expect((yield* move("goal")).stageOnly).toBe(false);
    }),
  );

  it.effect("in ask a ready Plan waits for the user's approval", () =>
    Effect.gen(function* () {
      const env = yield* TestEnv;
      const session = yield* planned([{ text: "The Plan is ready." }]);
      yield* env.use(
        Effect.flatMap(GoalStates, (goalStates) => goalStates.move(session.id, "goal")),
      );
      yield* sendStatement(session.id, `${session.id}-run`, "Yes, go on");
      yield* afterFollowup;
      const state = yield* env.use(
        Effect.flatMap(GoalStates, (goalStates) => goalStates.get(session.id)),
      );
      expect([state.phase, state.plan?.status]).toEqual(["planning", "ready"]);
      expect(yield* session.board).toBe(false);
      yield* env.use(Effect.flatMap(AgentChat, (chat) => chat.moveGoalPhase(session.id, "run")));
      yield* waitForBoard(session.board);
    }),
  );

  it.effect("the owner starts no board while a question that blocks the Goal is open", () =>
    Effect.gen(function* () {
      const env = yield* TestEnv;
      yield* ownerApproves;
      const session = yield* started(
        [call("plan", "write_plan", plan), { text: "One thing I need to know first." }],
        {
          goal: {
            ...goal,
            openQuestions: [{ id: "Q1", question: "Which account?", blocking: true }],
          },
          plan: null,
        },
      );
      yield* env.use(
        Effect.flatMap(GoalStates, (goalStates) => goalStates.move(session.id, "goal")),
      );
      yield* sendStatement(session.id, `${session.id}-run`, "Get this done");
      yield* afterFollowup;
      expect(yield* session.board).toBe(false);
    }),
  );

  it.effect("the planner of a running board keeps the project's tools and changes the board", () =>
    Effect.gen(function* () {
      const env = yield* TestEnv;
      const session = yield* planned([{ text: "Noted." }]);
      // The suspended Goal task keeps the board from running Goal tasks beside the planner's run.
      yield* env.use(
        Effect.flatMap(GoalStates, (goalStates) =>
          goalStates.setGoalTaskSuspended(
            session.id,
            { goalTaskId: "p1", suspended: true },
            BoardAuthor.cases.User.make({}),
          ),
        ),
      );
      yield* env.use(Effect.flatMap(AgentChat, (chat) => chat.moveGoalPhase(session.id, "run")));
      yield* waitForBoard(session.board);
      yield* sendStatement(session.id, `${session.id}-run`, "How is the board going?");
      const tools = session.invocations()[0]?.toolNames ?? [];
      expect(tools).toEqual(
        expect.arrayContaining(["read_goal_board", "edit_goal_board", "write_file"]),
      );
    }),
  );

  it.effect("a Plan revised on a running board keeps its planner on the board", () =>
    Effect.gen(function* () {
      const env = yield* TestEnv;
      const session = yield* planned([{ text: "Noted." }]);
      yield* env.use(
        Effect.flatMap(GoalStates, (goalStates) =>
          goalStates.setGoalTaskSuspended(
            session.id,
            { goalTaskId: "p1", suspended: true },
            BoardAuthor.cases.User.make({}),
          ),
        ),
      );
      yield* env.use(Effect.flatMap(AgentChat, (chat) => chat.moveGoalPhase(session.id, "run")));
      yield* waitForBoard(session.board);
      // A revised Plan waits to be confirmed in planning while its board stays active.
      const state = yield* env.use(
        Effect.flatMap(GoalStates, (goalStates) => goalStates.writePlan(session.id, plan)),
      );
      expect(state.phase).toBe("planning");
      expect(yield* session.board).toBe(true);
      yield* sendStatement(session.id, `${session.id}-run`, "Why does the Plan need confirming?");
      const tools = session.invocations()[0]?.toolNames ?? [];
      expect(tools).toEqual(expect.arrayContaining(["read_goal_board", "edit_goal_board"]));
    }),
  );

  it.effect("the owner's approval runs the Plan on the board that kept running", () =>
    Effect.gen(function* () {
      const env = yield* TestEnv;
      yield* ownerApproves;
      const session = yield* planned([
        call("plan", "write_plan", plan),
        { text: "The board will run the Goal tasks." },
      ]);
      // The suspended Goal task keeps the board from moving Goal tasks while the planner writes the Plan.
      yield* env.use(
        Effect.flatMap(GoalStates, (goalStates) =>
          goalStates.setGoalTaskSuspended(
            session.id,
            { goalTaskId: "p1", suspended: true },
            BoardAuthor.cases.User.make({}),
          ),
        ),
      );
      yield* env.use(Effect.flatMap(AgentChat, (chat) => chat.moveGoalPhase(session.id, "run")));
      yield* waitForBoard(session.board);
      // Back in planning the board stays active while the planner writes the next Plan.
      yield* env.use(
        Effect.flatMap(GoalStates, (goalStates) => goalStates.move(session.id, "goal")),
      );
      yield* sendStatement(session.id, `${session.id}-run`, "Plan the rest");
      // The owner approves this Plan once the run ends, and the board that kept running runs it.
      const state = yield* env
        .use(Effect.flatMap(GoalStates, (goalStates) => goalStates.get(session.id)))
        .pipe(
          Effect.repeat({
            until: (found) => found.phase === "running" && found.plan?.status === "executing",
            schedule: Schedule.spaced(10),
          }),
          Effect.timeout("5 seconds"),
        );
      expect(state.plan?.status).toBe("executing");
      expect(yield* session.board).toBe(true);
    }),
  );

  it.effect("in ask a Plan revised on a running board waits for the user's approval", () =>
    Effect.gen(function* () {
      const env = yield* TestEnv;
      const session = yield* planned([
        call("plan", "write_plan", plan),
        { text: "The Plan is ready." },
      ]);
      yield* env.use(
        Effect.flatMap(GoalStates, (goalStates) =>
          goalStates.setGoalTaskSuspended(
            session.id,
            { goalTaskId: "p1", suspended: true },
            BoardAuthor.cases.User.make({}),
          ),
        ),
      );
      yield* env.use(Effect.flatMap(AgentChat, (chat) => chat.moveGoalPhase(session.id, "run")));
      yield* waitForBoard(session.board);
      yield* env.use(
        Effect.flatMap(GoalStates, (goalStates) => goalStates.move(session.id, "goal")),
      );
      yield* sendStatement(session.id, `${session.id}-run`, "Plan the rest");
      yield* afterFollowup;
      const waiting = yield* env.use(
        Effect.flatMap(GoalStates, (goalStates) => goalStates.get(session.id)),
      );
      expect([waiting.phase, waiting.plan?.status]).toEqual(["planning", "ready"]);
      const approved = yield* env.use(
        Effect.flatMap(AgentChat, (chat) => chat.moveGoalPhase(session.id, "run")),
      );
      expect([approved.phase, approved.plan?.status]).toEqual(["running", "executing"]);
      expect(yield* session.board).toBe(true);
    }),
  );

  it.effect(
    "the user's stop pauses the Goal its board runs and its running Goal task waits without a failure",
    () =>
      Effect.gen(function* () {
        const env = yield* TestEnv;
        const { session, goalInstanceId } = yield* stoppedWhileGoalTaskRuns(
          "Hold the Goal task for the stop test",
        );
        const state = yield* env.use(
          Effect.flatMap(GoalStates, (goalStates) => goalStates.get(session.id)),
        );
        expect(state.goal?.status).toBe("paused");
        expect(yield* goalTaskStatus(session.id, "p1")).toBe("ready");
        const progress = yield* env.use(
          Effect.flatMap(GoalTaskAttempts, (attempts) => attempts.progress(goalInstanceId, "p1")),
        );
        expect(progress.failureStreak).toBe(0);
        const attempts = yield* attemptsOf(goalInstanceId, "p1");
        yield* afterFollowup;
        expect(yield* attemptsOf(goalInstanceId, "p1")).toBe(attempts);
      }),
  );

  it.effect(
    "resuming the Goal after the stop runs the Goal task again and resumes suspended notices",
    () =>
      Effect.gen(function* () {
        const env = yield* TestEnv;
        const { session, gate } = yield* stoppedWhileGoalTaskRuns(
          "Hold the Goal task for the resume test",
        );
        yield* Deferred.succeed(gate, undefined);
        yield* env.use(
          Effect.flatMap(AgentChat, (chat) => chat.controlGoalRun(session.id, "resume")),
        );
        expect(
          yield* env.use(
            Effect.flatMap(AgentDelegations, (trace) => trace.parentNoticesSuspended(session.id)),
          ),
        ).toBe(false);
        yield* eventually(
          goalTaskStatus(session.id, "p1"),
          (status) => status === "verify" || status === "done",
        );
      }),
  );

  it.effect(
    "after the user stops a live run and resumes the Goal, a planner request wakes the conversation",
    () =>
      Effect.gen(function* () {
        const env = yield* TestEnv;
        const gate = yield* Deferred.make<void>();
        yield* Effect.addFinalizer(() => Deferred.succeed(gate, undefined));
        const session = yield* planned([
          { text: "Planning.", waitFor: Deferred.await(gate) },
          { text: "Planner request answered." },
          { text: "Noted." },
          { text: "Noted." },
        ]);
        // The suspended Goal task keeps the board from running Goal tasks beside the planner's runs.
        yield* env.use(
          Effect.flatMap(GoalStates, (goalStates) =>
            goalStates.setGoalTaskSuspended(
              session.id,
              { goalTaskId: "p1", suspended: true },
              BoardAuthor.cases.User.make({}),
            ),
          ),
        );
        yield* env.use(Effect.flatMap(AgentChat, (chat) => chat.moveGoalPhase(session.id, "run")));
        yield* waitForBoard(session.board);
        const planningRun = yield* Effect.forkChild(
          sendStatement(session.id, `${session.id}-run`, "Plan the rest"),
          { startImmediately: true },
        );
        yield* eventually(
          Effect.sync(() => session.invocations().length),
          (count) => count === 1,
        );
        yield* env.use(Effect.flatMap(AgentChat, (chat) => chat.cancel(session.id)));
        yield* Fiber.await(planningRun);
        const RunRow = Schema.Struct({ run_id: Schema.String, status: Schema.String });
        const runsOf = Effect.flatMap(
          sqlAll(
            "SELECT run_id, status FROM chat_runs WHERE thread_id = ? ORDER BY started_at, rowid",
            session.id,
          ),
          Schema.decodeUnknownEffect(Schema.Array(RunRow)),
        );
        expect((yield* runsOf).map((run) => run.status)).toEqual(["aborted"]);

        yield* env.use(
          Effect.flatMap(AgentChat, (chat) => chat.controlGoalRun(session.id, "resume")),
        );
        const goalInstanceId = (yield* env.use(
          Effect.flatMap(GoalStates, (goalStates) => goalStates.goalInstanceId(session.id)),
        ))!;
        // The board's planner request waits as one its orchestration stored for the situation it last saw, so its
        // next look keeps it.
        yield* afterFollowup;
        yield* env.use(
          Effect.gen(function* () {
            const attempts = yield* GoalTaskAttempts;
            const board = Option.getOrThrow(yield* attempts.goal(goalInstanceId));
            yield* attempts.recordPlanner(
              board,
              board.planner,
              Option.some(["expected_results_open"]),
            );
          }),
        );
        yield* wake(session.id);
        const PlannerRequest = Schema.Struct({ delivered_run_id: Schema.NullOr(Schema.String) });
        const deliveredBy = Effect.flatMap(
          sqlAll(
            `SELECT delivered_run_id FROM model_notices
           WHERE session_id = ? AND sender = 'board' ORDER BY rowid DESC LIMIT 1`,
            session.id,
          ),
          Schema.decodeUnknownEffect(Schema.Array(PlannerRequest)),
        );
        yield* eventually(
          Effect.zip(deliveredBy, runsOf),
          ([[call], runs]) =>
            call?.delivered_run_id !== null &&
            call?.delivered_run_id !== undefined &&
            runs.some((run) => run.run_id === call.delivered_run_id && run.status === "completed"),
        );
        const [[call], runs] = yield* Effect.zip(deliveredBy, runsOf);
        expect(call?.delivered_run_id).not.toBe(runs[0]?.run_id);
      }),
  );
});

/** A fresh session whose execution is `state`, retrying since 1000 when it retries. */
const executionIn = Effect.fnUntraced(function* (state: "retrying" | "ready" | "running") {
  const env = yield* TestEnv;
  const sessionId = (yield* env.use(
    Effect.flatMap(Sessions, (sessions) => sessions.create(env.project.id)),
  )).id;
  yield* sqlRun(
    `INSERT INTO goal_executions (session_id, state, run_id, goal_version, plan_version, retry_at)
     VALUES (?, ?, ?, 1, 1, ?)`,
    sessionId,
    state,
    `${sessionId}:goal-run`,
    state === "retrying" ? 1000 : null,
  );
  return sessionId;
});

/** A run of `threadId` that started at `startedAt` and saved `savedSteps` steps. */
const storedRun = (runId: string, threadId: string, startedAt: number, savedSteps: number) =>
  sqlRun(
    `INSERT INTO chat_runs (run_id, thread_id, status, started_at, saved_steps)
     VALUES (?, ?, 'completed', ?, ?)`,
    runId,
    threadId,
    startedAt,
    savedSteps,
  );

/** A Goal task agent run of the Goal instance, with its run row. */
const goalTaskRun = Effect.fnUntraced(function* (
  runId: string,
  goalInstanceId: string,
  startedAt: number,
  savedSteps: number,
) {
  yield* sqlRun(
    `INSERT INTO goal_task_runs (run_id, goal_instance_id, goal_task_id, attempt_no, created_at)
     VALUES (?, ?, 'c1', 1, ?)`,
    runId,
    goalInstanceId,
    startedAt,
  );
  yield* storedRun(runId, `${runId}:goal-task-thread`, startedAt, savedSteps);
});

const restartedAgain = (sessionId: string, goalInstanceId: string | null) =>
  Effect.flatMap(TestEnv, (env) =>
    env.use(
      Effect.flatMap(GoalExecutionStates, (execution) =>
        execution.restartedAgain(sessionId, goalInstanceId),
      ),
    ),
  );

const executionOf = (sessionId: string) =>
  Effect.flatMap(TestEnv, (env) =>
    env.use(Effect.flatMap(GoalExecutionStates, (execution) => execution.get(sessionId))),
  );

const stopped = { _tag: "stopped", reason: "run_failed" };

testAgent({ testProvider: { responder } })("a retrying Goal the next start sees", (it) => {
  it.effect("progress keeps the Goal retrying and moves retryAt", () =>
    Effect.gen(function* () {
      const byGoalTask = yield* executionIn("retrying");
      const goalInstanceId = `${byGoalTask}:goal`;
      yield* goalTaskRun(`${byGoalTask}:goal-task-run`, goalInstanceId, 1000, 1);
      const continued = yield* restartedAgain(byGoalTask, goalInstanceId);
      expect(continued).toMatchObject({ _tag: "retrying", runId: `${byGoalTask}:goal-run` });
      expect(continued._tag === "retrying" && continued.retryAt !== 1000).toBe(true);
      expect(yield* executionOf(byGoalTask)).toEqual(continued);
      // No run started since this start, so the next one stops the Goal.
      expect(yield* restartedAgain(byGoalTask, goalInstanceId)).toEqual(stopped);
      expect(yield* executionOf(byGoalTask)).toEqual(stopped);

      const byConversation = yield* executionIn("retrying");
      yield* storedRun(`${byConversation}:planner`, byConversation, 1000, 1);
      expect(yield* restartedAgain(byConversation, null)).toMatchObject({ _tag: "retrying" });
      expect(yield* restartedAgain(byConversation, null)).toEqual(stopped);
    }),
  );

  it.effect("no progress stops the Goal", () =>
    Effect.gen(function* () {
      const idle = yield* executionIn("retrying");
      expect(yield* restartedAgain(idle, `${idle}:goal`)).toEqual(stopped);
      expect(yield* executionOf(idle)).toEqual(stopped);

      const stepless = yield* executionIn("retrying");
      yield* goalTaskRun(`${stepless}:goal-task-run`, `${stepless}:goal`, 2000, 0);
      yield* storedRun(`${stepless}:planner`, stepless, 2000, 0);
      expect(yield* restartedAgain(stepless, `${stepless}:goal`)).toEqual(stopped);
    }),
  );

  it.effect("progress before retryAt is not counted", () =>
    Effect.gen(function* () {
      const earlier = yield* executionIn("retrying");
      yield* goalTaskRun(`${earlier}:goal-task-run`, `${earlier}:goal`, 999, 1);
      yield* storedRun(`${earlier}:planner`, earlier, 999, 1);
      expect(yield* restartedAgain(earlier, `${earlier}:goal`)).toEqual(stopped);

      const otherGoal = yield* executionIn("retrying");
      yield* goalTaskRun(`${otherGoal}:goal-task-run`, `${otherGoal}:old-goal`, 2000, 1);
      expect(yield* restartedAgain(otherGoal, `${otherGoal}:goal`)).toEqual(stopped);
    }),
  );

  it.effect("an execution that is not retrying is unchanged", () =>
    Effect.gen(function* () {
      const ready = yield* executionIn("ready");
      const running = yield* executionIn("running");
      const expected = (sessionId: string, tag: "ready" | "running") => ({
        _tag: tag,
        runId: `${sessionId}:goal-run`,
        goalVersion: 1,
        planVersion: 1,
      });
      expect(yield* restartedAgain(ready, null)).toEqual(expected(ready, "ready"));
      expect(yield* executionOf(ready)).toEqual(expected(ready, "ready"));
      expect(yield* restartedAgain(running, null)).toEqual(expected(running, "running"));
      expect(yield* executionOf(running)).toEqual(expected(running, "running"));
    }),
  );
});
