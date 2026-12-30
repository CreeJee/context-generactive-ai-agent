import { Effect, HashMap, MutableHashMap, Option, Schema } from "effect";
import { AiError } from "effect/ai";
import type { ScriptedInvocation, ScriptedResponse } from "memory-agent/testing";
import { expect } from "vite-plus/test";
import { messageText } from "../../src/agent/compaction.ts";
import {
  GoalTaskAgent,
  GoalTaskAgentResult,
  type GoalTaskAgentRun,
} from "../../src/goal-board/goal-task-agent.ts";
import { GoalTaskFailure } from "../../src/goal-board/goal-task-failure-reasons.ts";
import { goalTask } from "../../src/testing/goal-board.ts";
import type { GoalTask } from "../../src/goals/contracts.ts";
import { selectTestModel } from "../support/provider.ts";
import { sqlGet, sqlRun } from "../support/sql.ts";
import { TestEnv, testAgent } from "../support/test-env.ts";
import { current, freshProject, heldDefaultResponse } from "./agent-env.ts";

const outage: ScriptedResponse = {
  failWith: AiError.InternalProviderError.make({ description: "503" }),
};
const loginLost: ScriptedResponse = {
  failWith: AiError.AuthenticationError.make({ kind: "ExpiredKey" }),
};
const listed: ScriptedResponse = {
  toolCalls: [{ id: "call-list", name: "list_files", arguments: '{"path":"."}' }],
};
const answered: ScriptedResponse = { text: "Goal task done" };

/** What a Goal task's agent does at each request of its thread, by the Goal task it works on. */
const scripts = HashMap.fromIterable<string, ReadonlyArray<ScriptedResponse>>(
  Object.entries({
    "Do outage-twice": [outage, outage, answered],
    "Do outage-progress": [outage, listed, outage, answered],
    "Do login-lost": [loginLost, answered],
  }),
);

const asked = MutableHashMap.empty<string, number>();
const lastUserText = (invocation: ScriptedInvocation) =>
  Option.fromNullishOr(invocation.history.findLast((message) => message.role === "user")).pipe(
    Option.map(messageText),
    Option.getOrElse(() => ""),
  );
const responder = (invocation: ScriptedInvocation) => {
  const text = lastUserText(invocation);
  const script = Option.fromNullishOr(
    Array.from(HashMap.entries(scripts)).find(([key]) => text.includes(key))?.[1],
  );
  return Option.match(script, {
    onNone: () => heldDefaultResponse(invocation),
    onSome: (responses) => {
      const thread = invocation.run.threadId;
      const index = Option.getOrElse(MutableHashMap.get(asked, thread), () => 0);
      MutableHashMap.set(asked, thread, index + 1);
      return Effect.succeed(responses[Math.min(index, responses.length - 1)] ?? answered);
    },
  });
};

const planGoalTask = (id: string): GoalTask => ({
  ...goalTask(id),
  status: "in_progress",
  evidence: [],
});

const RunRow = Schema.Struct({ resumes_disconnected: Schema.Finite, saved_steps: Schema.Finite });

/** Deliveries of one Goal task to its agent, each told the run the one before it started. */
const deliveries = Effect.fnUntraced(function* (id: string) {
  yield* current(selectTestModel());
  const { project, sessionId } = yield* freshProject("full");
  const agent = yield* current(GoalTaskAgent);
  const registered: Array<string> = [];
  const deliver = (
    attemptNo: number,
    previousRun: GoalTaskAgentRun["previousRun"],
    generation = 1,
  ) =>
    agent.run({
      sessionId,
      projectId: project.id,
      goalInstanceId: "goal-1",
      goalTask: planGoalTask(id),
      attemptNo,
      worktree: { toolRoot: project.root, deniedRoots: [] },
      previousRun,
      notes: [],
      generation,
      register: ({ subagentRunId }) => Effect.sync(() => registered.push(subagentRunId)),
    });
  /** The run the latest delivery started, with its marks. */
  const lastRun = Effect.gen(function* () {
    const subagentRunId = registered.at(-1) ?? "";
    return {
      subagentRunId,
      marks: yield* Effect.flatMap(
        sqlGet(
          "SELECT resumes_disconnected, saved_steps FROM chat_runs WHERE run_id = ?",
          subagentRunId,
        ),
        Schema.decodeUnknownEffect(RunRow),
      ),
    };
  });
  return { deliver, lastRun };
});

const failedWith = (failure: GoalTaskFailure) => GoalTaskAgentResult.Failed({ failure });
const agentFailed = failedWith(GoalTaskFailure.cases.Agent.make({ code: "failed" }));
const cutOff = failedWith(GoalTaskFailure.cases.Disconnected.make({ code: "provider_failed" }));

testAgent({ testProvider: { responder } })("Goal task agent cut from outside", (it) => {
  it.effect("a Goal task cut off again without saving a step counts a failure", () =>
    Effect.gen(function* () {
      const { deliver, lastRun } = yield* deliveries("outage-twice");
      expect(yield* deliver(1, Option.none())).toEqual(cutOff);
      const first = yield* lastRun;
      expect(first.marks).toEqual({ resumes_disconnected: 0, saved_steps: 0 });
      expect(
        yield* deliver(
          2,
          Option.some({
            subagentRunId: first.subagentRunId,
            redelivered: false,
            sameGeneration: true,
          }),
        ),
      ).toEqual(agentFailed);
      expect((yield* lastRun).marks).toEqual({ resumes_disconnected: 1, saved_steps: 0 });
    }),
  );

  it.effect("a Goal task that saved a step before it was cut again runs again", () =>
    Effect.gen(function* () {
      const { deliver, lastRun } = yield* deliveries("outage-progress");
      expect(yield* deliver(1, Option.none())).toEqual(cutOff);
      const first = yield* lastRun;
      expect(
        yield* deliver(
          2,
          Option.some({
            subagentRunId: first.subagentRunId,
            redelivered: false,
            sameGeneration: true,
          }),
        ),
      ).toEqual(cutOff);
      expect((yield* lastRun).marks).toEqual({ resumes_disconnected: 1, saved_steps: 1 });
    }),
  );

  it.effect("a failure the user has to fix climbs the progress", () =>
    Effect.gen(function* () {
      const { deliver } = yield* deliveries("login-lost");
      expect(yield* deliver(1, Option.none())).toEqual(agentFailed);
    }),
  );

  it.effect(
    "a delivery after a restart cut off a run that went on with a disconnected one and saved no step climbs the progress",
    () =>
      Effect.gen(function* () {
        const { provider } = yield* TestEnv;
        const { deliver, lastRun } = yield* deliveries("restart-stalled");
        yield* deliver(1, Option.none());
        const first = yield* lastRun;
        // The restart cut this delivery's run, which itself went on with a disconnected run, before it saved.
        yield* sqlRun(
          `UPDATE chat_runs SET status = 'failed', error_code = 'server_restarted', resumes_disconnected = 1,
             saved_steps = 0 WHERE run_id = ?`,
          first.subagentRunId,
        );
        const before = provider!.invocations.length;
        expect(
          yield* deliver(
            1,
            Option.some({
              subagentRunId: first.subagentRunId,
              redelivered: true,
              sameGeneration: true,
            }),
          ),
        ).toEqual(agentFailed);
        expect(provider!.invocations.length).toBe(before);
      }),
  );

  it.effect("a delivery after a restart cut off a run that got somewhere goes on with it", () =>
    Effect.gen(function* () {
      const { deliver, lastRun } = yield* deliveries("restart-progress");
      yield* deliver(1, Option.none());
      const first = yield* lastRun;
      // The next start ended the run the restart cut off.
      yield* sqlRun(
        "UPDATE chat_runs SET status = 'failed', error_code = 'server_restarted' WHERE run_id = ?",
        first.subagentRunId,
      );
      expect(
        yield* deliver(
          1,
          Option.some({
            subagentRunId: first.subagentRunId,
            redelivered: true,
            sameGeneration: true,
          }),
        ),
      ).toMatchObject({ _tag: "Finished" });
      const continued = yield* lastRun;
      expect(continued.subagentRunId).not.toBe(first.subagentRunId);
      expect(continued.marks).toMatchObject({ resumes_disconnected: 1 });
    }),
  );

  it.effect("a new generation's first run is not marked as going on with a disconnected run", () =>
    Effect.gen(function* () {
      const { deliver, lastRun } = yield* deliveries("outage-twice");
      expect(yield* deliver(1, Option.none(), 1)).toEqual(cutOff);
      const first = yield* lastRun;
      // The Goal task was reassigned: its next run starts a new conversation, cut at its first step.
      expect(
        yield* deliver(
          2,
          Option.some({
            subagentRunId: first.subagentRunId,
            redelivered: false,
            sameGeneration: false,
          }),
          2,
        ),
      ).toEqual(cutOff);
      expect((yield* lastRun).marks).toEqual({ resumes_disconnected: 0, saved_steps: 0 });
    }),
  );
});
