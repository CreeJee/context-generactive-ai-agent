import { Cause, Deferred, Effect, Fiber, MutableHashMap, Option, Schedule, Schema } from "effect";
import { expect } from "vite-plus/test";
import { AgentChat } from "../../src/agent/chat.ts";
import { messageText } from "../../src/agent/compaction.ts";
import { CardAttempts } from "../../src/kanban/card-attempts.ts";
import type { JsonValue as Json } from "../../src/json.ts";
import { Projects } from "../../src/projects/projects.ts";
import { MessageQueue } from "../../src/queue/queue.ts";
import { QueueEdit } from "../../src/queue/queue-state.ts";
import { Sessions } from "../../src/sessions/sessions.ts";
import type { ScriptedResponder, ScriptedResponse } from "../../src/testing/scripted-model.ts";
import { BoardAuthor } from "../../src/workflow/card.ts";
import { WorkflowExecution } from "../../src/workflow/execution.ts";
import { WorkTraceStore } from "../../src/work-trace/store.ts";
import { Workflows, type UpdateGoal, type UpdatePlan } from "../../src/workflow/workflow.ts";
import { sendStatement } from "../support/chat-client.ts";
import { selectTestModel } from "../support/provider.ts";
import { sqlAll, sqlGet, sqlRun } from "../support/sql.ts";
import { TestEnv, testAgent } from "../support/test-env.ts";

/**
 * An approved Plan runs on a kanban board: card agents execute it and the session's chat plans
 * (decisions.md "outcome 장부와 이어 쓰는 Plan, Plan 모드는 카드를 사용자가 승인하는 Goal이다").
 * The chat never executes or continues the Plan itself.
 */

const goal = {
  statement: "Finish the approved work",
  outcomes: [{ id: "O1", text: "Implemented and verified" }],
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
  steps: [
    {
      id: "p1",
      title: "Implement",
      description: "Perform the work",
      dependsOn: [],
      acceptanceCriteria: ["Check passes"],
      ruleRefs: [],
      outcomes: ["O1"],
    },
  ],
};

const call = (id: string, name: string, input: Json): ScriptedResponse => ({
  toolCalls: [{ id, name, arguments: JSON.stringify(input) }],
});

/** The shared model answers each session from that session's own responses. */
const scripts = MutableHashMap.empty<string, readonly ScriptedResponse[]>();
/**
 * Requests of threads without responses of their own, such as a card's agent, whose history carries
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
    if (held !== undefined) return { text: "Card work done.", waitFor: Deferred.await(held[1]) };
    const [response, ...rest] = Option.getOrElse(MutableHashMap.get(scripts, threadId), () => []);
    if (response === undefined)
      return yield* new Cause.UnknownError(undefined, `Unexpected model iteration in ${threadId}`);
    MutableHashMap.set(scripts, threadId, rest);
    return response;
  });

/** A fresh session answered by `responses`, with the Goal and Plan `saved` before any run. */
const started = Effect.fnUntraced(function* (
  responses: readonly ScriptedResponse[],
  saved: { readonly goal: UpdateGoal | null; readonly plan: UpdatePlan | null },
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
      const workflows = yield* Workflows;
      yield* Effect.when(
        Effect.suspend(() => workflows.updateGoal(id, saved.goal ?? goal)),
        Effect.succeed(saved.goal !== null),
      );
      yield* Effect.when(
        Effect.suspend(() => workflows.updatePlan(id, saved.plan ?? plan)),
        Effect.succeed(saved.plan !== null),
      );
    }),
  );
  const kanban = env.use(
    Effect.gen(function* () {
      const goalInstanceId = yield* (yield* Workflows).goalInstanceId(id);
      return goalInstanceId === null
        ? Option.none()
        : Option.filter(yield* (yield* CardAttempts).goal(goalInstanceId), (found) => found.active);
    }),
  );
  return {
    id,
    invocations: () => env.provider!.invocations.filter(({ run }) => run.threadId === id),
    board: Effect.map(kanban, Option.isSome),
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
        const item = yield* (yield* MessageQueue).add(sessionId, "poke", [], "wake");
        yield* (yield* AgentChat).editQueued(sessionId, item.id, QueueEdit.remove());
      }),
    ),
  );

const waitForBoard = <E>(board: Effect.Effect<boolean, E>) =>
  board.pipe(
    Effect.repeat({ until: (running) => running, schedule: Schedule.spaced(10) }),
    Effect.timeout("5 seconds"),
  );

const Count = Schema.Struct({ count: Schema.Finite });
/** How many attempts the card of the Goal instance got. */
const attemptsOf = (goalInstanceId: string, cardId: string) =>
  Effect.map(
    Effect.flatMap(
      sqlGet(
        "SELECT count(*) AS count FROM kanban_card_attempts WHERE goal_instance_id = ? AND card_id = ?",
        goalInstanceId,
        cardId,
      ),
      Schema.decodeUnknownEffect(Count),
    ),
    (row) => row.count,
  );

/** The card's status in the session's Plan. */
const cardStatus = (sessionId: string, cardId: string) =>
  Effect.flatMap(TestEnv, (env) =>
    env.use(
      Effect.map(
        Effect.flatMap(Workflows, (workflows) => workflows.get(sessionId)),
        (state) => state.plan?.steps.find((step) => step.id === cardId)?.status,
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
 * A running board whose card p1 has the title `marker`, stopped by the user's stop of the chat
 * while p1's agent waits for its model. Letting `gate` go answers that agent.
 */
const stoppedWhileCardRuns = Effect.fnUntraced(function* (marker: string) {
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
    plan: { ...plan, steps: plan.steps.map((step) => ({ ...step, title: marker })) },
  });
  yield* env.use(Effect.flatMap(AgentChat, (chat) => chat.moveWorkflow(session.id, "run")));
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
    Effect.flatMap(Workflows, (workflows) => workflows.goalInstanceId(session.id)),
  ))!;
  yield* env.use(Effect.flatMap(AgentChat, (chat) => chat.cancel(session.id)));
  return { session, gate, goalInstanceId };
});

testAgent({ testProvider: { responder } })("approved Plan execution", (it) => {
  it.effect("approving the Plan runs it on a kanban board", () =>
    Effect.gen(function* () {
      const env = yield* TestEnv;
      const session = yield* planned([]);
      expect(yield* session.board).toBe(false);
      yield* env.use(Effect.flatMap(AgentChat, (chat) => chat.moveWorkflow(session.id, "run")));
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
      yield* env.use(Effect.flatMap(Workflows, (workflows) => workflows.move(session.id, "run")));
      expect(yield* session.board).toBe(false);
      yield* sendStatement(session.id, `${session.id}-run`, "How is the Plan going?");
      yield* waitForBoard(session.board);
      // The chat did not continue the Plan after its run.
      expect(session.invocations()).toHaveLength(1);
    }),
  );

  it.effect("a notification run after a failed Goal run does not start its board", () =>
    Effect.gen(function* () {
      const env = yield* TestEnv;
      const session = yield* planned([]);
      yield* env.use(Effect.flatMap(Workflows, (workflows) => workflows.move(session.id, "run")));
      expect(yield* session.board).toBe(false);
      // A failed Goal run stopped the execution, and a notification run ended after it.
      yield* env.use(
        Effect.flatMap(WorkflowExecution, (execution) => execution.stop(session.id, "run_failed")),
      );
      yield* sqlRun(
        `INSERT INTO chat_runs (run_id, thread_id, status, started_at, finished_at, saved_steps)
         VALUES (?, ?, 'completed', 1000, 2000, 1)`,
        `${session.id}:notification-run`,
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
          call("goal", "update_goal", goal),
          call("plan", "update_plan", plan),
          { text: "The board will run the cards." },
        ]);
        yield* env.use(
          Effect.flatMap(Workflows, (workflows) => workflows.move(session.id, "goal")),
        );
        yield* sendStatement(session.id, `${session.id}-run`, "Get this done");
        yield* waitForBoard(session.board);
        const state = yield* env.use(
          Effect.flatMap(Workflows, (workflows) => workflows.get(session.id)),
        );
        expect([state.phase, state.plan?.status]).toEqual(["running", "executing"]);
        // The planner keeps the project's tools; only its prompt leaves the cards to the board.
        const tools = session.invocations()[0]?.toolNames ?? [];
        expect(tools).toEqual(expect.arrayContaining(["update_goal", "update_plan", "write_file"]));
        expect(tools).not.toContain("update_workflow_progress");
      }),
  );

  it.effect("the owner starts no board in the run that first saves the Goal", () =>
    Effect.gen(function* () {
      const env = yield* TestEnv;
      yield* ownerApproves;
      const session = yield* started(
        [
          call("goal", "update_goal", goal),
          call("plan", "update_plan", plan),
          { text: "This is what I understood. Is it right?" },
          { text: "The board will run the cards." },
        ],
        { goal: null, plan: null },
      );
      yield* env.use(Effect.flatMap(Workflows, (workflows) => workflows.move(session.id, "goal")));
      yield* sendStatement(session.id, `${session.id}-run`, "Get this done");
      yield* afterFollowup;
      // The user could not answer the Goal yet: the ready Plan waits.
      const state = yield* env.use(
        Effect.flatMap(Workflows, (workflows) => workflows.get(session.id)),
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
      const state = env.use(Effect.flatMap(Workflows, (workflows) => workflows.get(session.id)));
      yield* env.use(
        Effect.flatMap(Workflows, (workflows) => workflows.move(session.id, "goal", true)),
      );
      // A Move goal without stageOnly keeps it.
      yield* env.use(Effect.flatMap(Workflows, (workflows) => workflows.move(session.id, "goal")));
      expect((yield* state).stageOnly).toBe(true);
      yield* sendStatement(session.id, `${session.id}-run`, "Yes, go on");
      yield* afterFollowup;
      const waiting = yield* state;
      expect([waiting.phase, waiting.plan?.status]).toEqual(["planning", "ready"]);
      expect(yield* session.board).toBe(false);
      // Move run starts the board and clears the flag.
      yield* env.use(Effect.flatMap(AgentChat, (chat) => chat.moveWorkflow(session.id, "run")));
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
          Effect.flatMap(Workflows, (workflows) => workflows.move(session.id, to, stageOnly)),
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
      yield* env.use(Effect.flatMap(Workflows, (workflows) => workflows.move(session.id, "goal")));
      yield* sendStatement(session.id, `${session.id}-run`, "Yes, go on");
      yield* afterFollowup;
      const state = yield* env.use(
        Effect.flatMap(Workflows, (workflows) => workflows.get(session.id)),
      );
      expect([state.phase, state.plan?.status]).toEqual(["planning", "ready"]);
      expect(yield* session.board).toBe(false);
      yield* env.use(Effect.flatMap(AgentChat, (chat) => chat.moveWorkflow(session.id, "run")));
      yield* waitForBoard(session.board);
    }),
  );

  it.effect("a Plan that waits for approval is among the project's waiting approvals", () =>
    Effect.gen(function* () {
      const env = yield* TestEnv;
      const waitingPlans = (sessionId: string) =>
        env.use(
          Effect.map(
            Effect.flatMap(AgentChat, (chat) => chat.waitingApprovals(env.project.id)),
            (waiting) =>
              waiting.filter((entry) => entry._tag === "Plan" && entry.sessionId === sessionId),
          ),
        );
      const session = yield* planned([{ text: "The Plan is ready." }]);
      yield* env.use(Effect.flatMap(Workflows, (workflows) => workflows.move(session.id, "goal")));
      yield* sendStatement(session.id, `${session.id}-run`, "Yes, go on");
      yield* afterFollowup;
      expect(yield* waitingPlans(session.id)).toEqual([
        expect.objectContaining({ _tag: "Plan", summary: "Implement", cardCount: 1 }),
      ]);
      // A conversation with a Goal and no Plan has nothing to approve.
      const unplanned = yield* started([], { goal, plan: null });
      expect(yield* waitingPlans(unplanned.id)).toEqual([]);
      // A conversation in Chat mode shows no approve button; back in Goal mode the same Plan waits.
      yield* env.use(Effect.flatMap(AgentChat, (chat) => chat.moveWorkflow(session.id, "chat")));
      expect(yield* waitingPlans(session.id)).toEqual([]);
      yield* env.use(Effect.flatMap(AgentChat, (chat) => chat.moveWorkflow(session.id, "goal")));
      expect(yield* waitingPlans(session.id)).toEqual([
        expect.objectContaining({ _tag: "Plan", summary: "Implement", cardCount: 1 }),
      ]);
      yield* env.use(Effect.flatMap(AgentChat, (chat) => chat.moveWorkflow(session.id, "run")));
      yield* waitForBoard(session.board);
      expect(yield* waitingPlans(session.id)).toEqual([]);
    }),
  );

  it.effect("the owner starts no board while a question that blocks the Goal is open", () =>
    Effect.gen(function* () {
      const env = yield* TestEnv;
      yield* ownerApproves;
      const session = yield* started(
        [call("plan", "update_plan", plan), { text: "One thing I need to know first." }],
        {
          goal: {
            ...goal,
            openQuestions: [{ id: "Q1", question: "Which account?", blocking: true }],
          },
          plan: null,
        },
      );
      yield* env.use(Effect.flatMap(Workflows, (workflows) => workflows.move(session.id, "goal")));
      yield* sendStatement(session.id, `${session.id}-run`, "Get this done");
      yield* afterFollowup;
      expect(yield* session.board).toBe(false);
    }),
  );

  it.effect("the planner of a running board keeps the project's tools and changes the board", () =>
    Effect.gen(function* () {
      const env = yield* TestEnv;
      const session = yield* planned([{ text: "Noted." }]);
      // The held card keeps the board from running cards beside the planner's run.
      yield* env.use(
        Effect.flatMap(Workflows, (workflows) =>
          workflows.holdCard(
            session.id,
            { cardId: "p1", hold: true },
            BoardAuthor.cases.User.make({}),
          ),
        ),
      );
      yield* env.use(Effect.flatMap(AgentChat, (chat) => chat.moveWorkflow(session.id, "run")));
      yield* waitForBoard(session.board);
      yield* sendStatement(session.id, `${session.id}-run`, "How is the board going?");
      const tools = session.invocations()[0]?.toolNames ?? [];
      expect(tools).toEqual(
        expect.arrayContaining(["read_kanban_board", "edit_kanban_board", "write_file"]),
      );
    }),
  );

  it.effect("a Plan revised on a running board keeps its planner on the board", () =>
    Effect.gen(function* () {
      const env = yield* TestEnv;
      const session = yield* planned([{ text: "Noted." }]);
      yield* env.use(
        Effect.flatMap(Workflows, (workflows) =>
          workflows.holdCard(
            session.id,
            { cardId: "p1", hold: true },
            BoardAuthor.cases.User.make({}),
          ),
        ),
      );
      yield* env.use(Effect.flatMap(AgentChat, (chat) => chat.moveWorkflow(session.id, "run")));
      yield* waitForBoard(session.board);
      // A revised Plan waits to be confirmed in planning while its board stays active.
      const state = yield* env.use(
        Effect.flatMap(Workflows, (workflows) => workflows.updatePlan(session.id, plan)),
      );
      expect(state.phase).toBe("planning");
      expect(yield* session.board).toBe(true);
      yield* sendStatement(session.id, `${session.id}-run`, "Why does the Plan need confirming?");
      const tools = session.invocations()[0]?.toolNames ?? [];
      expect(tools).toEqual(expect.arrayContaining(["read_kanban_board", "edit_kanban_board"]));
    }),
  );

  it.effect("the owner's approval runs the Plan on the board that kept running", () =>
    Effect.gen(function* () {
      const env = yield* TestEnv;
      yield* ownerApproves;
      const session = yield* planned([
        call("plan", "update_plan", plan),
        { text: "The board will run the cards." },
      ]);
      // The held card keeps the board from moving cards while the planner writes the Plan.
      yield* env.use(
        Effect.flatMap(Workflows, (workflows) =>
          workflows.holdCard(
            session.id,
            { cardId: "p1", hold: true },
            BoardAuthor.cases.User.make({}),
          ),
        ),
      );
      yield* env.use(Effect.flatMap(AgentChat, (chat) => chat.moveWorkflow(session.id, "run")));
      yield* waitForBoard(session.board);
      // Back in planning the board stays active while the planner writes the next Plan.
      yield* env.use(Effect.flatMap(Workflows, (workflows) => workflows.move(session.id, "goal")));
      yield* sendStatement(session.id, `${session.id}-run`, "Plan the rest");
      // The owner approves this Plan once the run ends, and the board that kept running runs it.
      const state = yield* env
        .use(Effect.flatMap(Workflows, (workflows) => workflows.get(session.id)))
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
        call("plan", "update_plan", plan),
        { text: "The Plan is ready." },
      ]);
      yield* env.use(
        Effect.flatMap(Workflows, (workflows) =>
          workflows.holdCard(
            session.id,
            { cardId: "p1", hold: true },
            BoardAuthor.cases.User.make({}),
          ),
        ),
      );
      yield* env.use(Effect.flatMap(AgentChat, (chat) => chat.moveWorkflow(session.id, "run")));
      yield* waitForBoard(session.board);
      yield* env.use(Effect.flatMap(Workflows, (workflows) => workflows.move(session.id, "goal")));
      yield* sendStatement(session.id, `${session.id}-run`, "Plan the rest");
      yield* afterFollowup;
      const waiting = yield* env.use(
        Effect.flatMap(Workflows, (workflows) => workflows.get(session.id)),
      );
      expect([waiting.phase, waiting.plan?.status]).toEqual(["planning", "ready"]);
      const approved = yield* env.use(
        Effect.flatMap(AgentChat, (chat) => chat.moveWorkflow(session.id, "run")),
      );
      expect([approved.phase, approved.plan?.status]).toEqual(["running", "executing"]);
      expect(yield* session.board).toBe(true);
    }),
  );

  it.effect(
    "the user's stop pauses the Goal its board runs and its running card waits without a failure",
    () =>
      Effect.gen(function* () {
        const env = yield* TestEnv;
        const { session, goalInstanceId } = yield* stoppedWhileCardRuns(
          "Hold the card for the stop test",
        );
        const state = yield* env.use(
          Effect.flatMap(Workflows, (workflows) => workflows.get(session.id)),
        );
        expect(state.goal?.status).toBe("paused");
        expect(yield* cardStatus(session.id, "p1")).toBe("ready");
        const ladder = yield* env.use(
          Effect.flatMap(CardAttempts, (attempts) => attempts.ladder(goalInstanceId, "p1")),
        );
        expect(ladder.failureStreak).toBe(0);
        const attempts = yield* attemptsOf(goalInstanceId, "p1");
        yield* afterFollowup;
        expect(yield* attemptsOf(goalInstanceId, "p1")).toBe(attempts);
      }),
  );

  it.effect(
    "resuming the Goal after the stop runs the card again and releases held notifications",
    () =>
      Effect.gen(function* () {
        const env = yield* TestEnv;
        const { session, gate } = yield* stoppedWhileCardRuns("Hold the card for the resume test");
        yield* Deferred.succeed(gate, undefined);
        yield* env.use(
          Effect.flatMap(AgentChat, (chat) => chat.controlWorkflow(session.id, "resume")),
        );
        expect(
          yield* env.use(
            Effect.flatMap(WorkTraceStore, (trace) => trace.parentNotificationsHeld(session.id)),
          ),
        ).toBe(false);
        yield* eventually(
          cardStatus(session.id, "p1"),
          (status) => status === "verify" || status === "done",
        );
      }),
  );

  it.effect(
    "after the user stops a live run and resumes the Goal, a board call wakes the conversation",
    () =>
      Effect.gen(function* () {
        const env = yield* TestEnv;
        const gate = yield* Deferred.make<void>();
        yield* Effect.addFinalizer(() => Deferred.succeed(gate, undefined));
        const session = yield* planned([
          { text: "Planning.", waitFor: Deferred.await(gate) },
          { text: "Board call answered." },
          { text: "Noted." },
          { text: "Noted." },
        ]);
        // The held card keeps the board from running cards beside the planner's runs.
        yield* env.use(
          Effect.flatMap(Workflows, (workflows) =>
            workflows.holdCard(
              session.id,
              { cardId: "p1", hold: true },
              BoardAuthor.cases.User.make({}),
            ),
          ),
        );
        yield* env.use(Effect.flatMap(AgentChat, (chat) => chat.moveWorkflow(session.id, "run")));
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
          Effect.flatMap(AgentChat, (chat) => chat.controlWorkflow(session.id, "resume")),
        );
        const goalInstanceId = (yield* env.use(
          Effect.flatMap(Workflows, (workflows) => workflows.goalInstanceId(session.id)),
        ))!;
        // The board's call waits as one its loop stored for the situation it last saw, so the loop's
        // next look keeps it.
        yield* afterFollowup;
        yield* env.use(
          Effect.gen(function* () {
            const attempts = yield* CardAttempts;
            const board = Option.getOrThrow(yield* attempts.goal(goalInstanceId));
            yield* attempts.recordPlanner(board, board.planner, Option.some(["outcomes_open"]));
          }),
        );
        yield* wake(session.id);
        const BoardCall = Schema.Struct({ delivered_run_id: Schema.NullOr(Schema.String) });
        const deliveredBy = Effect.flatMap(
          sqlAll(
            `SELECT delivered_run_id FROM orchestrator_notifications
           WHERE session_id = ? AND sender = 'board' ORDER BY rowid DESC LIMIT 1`,
            session.id,
          ),
          Schema.decodeUnknownEffect(Schema.Array(BoardCall)),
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
    `INSERT INTO workflow_executions (session_id, state, run_id, goal_version, plan_version, retry_at)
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

/** A card agent run of the Goal instance, with its run row. */
const cardRun = Effect.fnUntraced(function* (
  runId: string,
  goalInstanceId: string,
  startedAt: number,
  savedSteps: number,
) {
  yield* sqlRun(
    `INSERT INTO kanban_card_runs (run_id, goal_instance_id, card_id, attempt_no, created_at)
     VALUES (?, ?, 'c1', 1, ?)`,
    runId,
    goalInstanceId,
    startedAt,
  );
  yield* storedRun(runId, `${runId}:card-thread`, startedAt, savedSteps);
});

const restartedAgain = (sessionId: string, goalInstanceId: string | null) =>
  Effect.flatMap(TestEnv, (env) =>
    env.use(
      Effect.flatMap(WorkflowExecution, (execution) =>
        execution.restartedAgain(sessionId, goalInstanceId),
      ),
    ),
  );

const executionOf = (sessionId: string) =>
  Effect.flatMap(TestEnv, (env) =>
    env.use(Effect.flatMap(WorkflowExecution, (execution) => execution.get(sessionId))),
  );

const stopped = { _tag: "stopped", reason: "run_failed" };

testAgent({ testProvider: { responder } })("a retrying Goal the next start sees", (it) => {
  it.effect("progress keeps the Goal retrying and moves retryAt", () =>
    Effect.gen(function* () {
      const byCard = yield* executionIn("retrying");
      const goalInstanceId = `${byCard}:goal`;
      yield* cardRun(`${byCard}:card-run`, goalInstanceId, 1000, 1);
      const continued = yield* restartedAgain(byCard, goalInstanceId);
      expect(continued).toMatchObject({ _tag: "retrying", runId: `${byCard}:goal-run` });
      expect(continued._tag === "retrying" && continued.retryAt !== 1000).toBe(true);
      expect(yield* executionOf(byCard)).toEqual(continued);
      // No run started since this start, so the next one stops the Goal.
      expect(yield* restartedAgain(byCard, goalInstanceId)).toEqual(stopped);
      expect(yield* executionOf(byCard)).toEqual(stopped);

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
      yield* cardRun(`${stepless}:card-run`, `${stepless}:goal`, 2000, 0);
      yield* storedRun(`${stepless}:planner`, stepless, 2000, 0);
      expect(yield* restartedAgain(stepless, `${stepless}:goal`)).toEqual(stopped);
    }),
  );

  it.effect("progress before retryAt is not counted", () =>
    Effect.gen(function* () {
      const earlier = yield* executionIn("retrying");
      yield* cardRun(`${earlier}:card-run`, `${earlier}:goal`, 999, 1);
      yield* storedRun(`${earlier}:planner`, earlier, 999, 1);
      expect(yield* restartedAgain(earlier, `${earlier}:goal`)).toEqual(stopped);

      const otherGoal = yield* executionIn("retrying");
      yield* cardRun(`${otherGoal}:card-run`, `${otherGoal}:old-goal`, 2000, 1);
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
