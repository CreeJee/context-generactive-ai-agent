import { Effect, HashMap, MutableHashMap, Option, Schema } from "effect";
import { AiError } from "effect/ai";
import type { ScriptedInvocation, ScriptedResponse } from "memory-agent/testing";
import { expect } from "vite-plus/test";
import { messageText } from "../../src/agent/compaction.ts";
import {
  GoalTaskAgentResult,
  VerificationResult,
  GoalTaskVerifier,
  GoalConflictResolver,
} from "../../src/goal-board/goal-task-agent.ts";
import { boardRunId } from "../../src/goal-board/board-run.ts";
import type { RunFailureCode } from "../../src/runtime/shown-failure.ts";
import { GoalTaskFailure, VerdictFailure } from "../../src/goal-board/goal-task-failure-reasons.ts";
import { goalTask, goalInput } from "../../src/testing/goal-board.ts";
import type { GoalTask } from "../../src/goals/contracts.ts";
import { GoalStates } from "../../src/goals/goal-state.ts";
import { selectTestModel } from "../support/provider.ts";
import { sqlAll } from "../support/sql.ts";
import { testAgent } from "../support/test-env.ts";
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
const verdictCall: ScriptedResponse = {
  toolCalls: [
    {
      id: "call-verdict",
      name: "record_verification_result",
      arguments: '{"passed":true,"evidence":["checked"]}',
    },
  ],
};
const answered: ScriptedResponse = { text: "checked" };

/**
 * What a verifier or resolver does at each request, by the script its message names. Each try is a
 * new agent and thread, so requests are counted by script, not by thread.
 */
const scripts = HashMap.fromIterable<string, ReadonlyArray<ScriptedResponse>>(
  Object.entries({
    "Do v-outage-pass": [outage, verdictCall, answered],
    "Do v-all-down": [outage],
    "Do v-progress": [outage, listed, outage, verdictCall, answered],
    "Do v-login": [loginLost, answered],
    "Do v-recorded": [verdictCall, outage],
    "Do v-goal-moved": [outage, verdictCall, answered],
    "Do r-outage-answer": [outage, answered],
    "Do r-all-down": [outage],
  }),
);

const asked = MutableHashMap.empty<string, number>();
const userText = (invocation: ScriptedInvocation) =>
  invocation.history
    .filter((message) => message.role === "user")
    .map(messageText)
    .join("\n");
const responder = (invocation: ScriptedInvocation) => {
  const text = userText(invocation);
  const script = Option.fromNullishOr(
    Array.from(HashMap.entries(scripts)).find(([key]) => text.includes(key)),
  );
  return Option.match(script, {
    onNone: () => heldDefaultResponse(invocation),
    onSome: ([key, responses]) => {
      const index = Option.getOrElse(MutableHashMap.get(asked, key), () => 0);
      MutableHashMap.set(asked, key, index + 1);
      return Effect.succeed(responses[Math.min(index, responses.length - 1)] ?? answered);
    },
  });
};

const planGoalTask = (id: string): GoalTask => ({
  ...goalTask(id),
  status: "in_progress",
  evidence: [],
});

const RunRow = Schema.Struct({
  resumes_disconnected: Schema.NullOr(Schema.Finite),
  saved_steps: Schema.NullOr(Schema.Finite),
});
/** The runs of the board's tasks under `prefix`, oldest first, with their marks. */
const runsUnder = (prefix: string) =>
  Effect.flatMap(
    sqlAll(
      `SELECT r.resumes_disconnected, r.saved_steps
       FROM agent_run_attempts a JOIN agent_delegations t ON t.id = a.delegation_id
       LEFT JOIN chat_runs r ON r.run_id = a.chat_run_id
       WHERE t.parent_run_id LIKE ? ORDER BY a.created_at, a.attempt_number`,
      `${prefix}:%`,
    ),
    Schema.decodeUnknownEffect(Schema.Array(RunRow)),
  );

/** A project of its own with a session running a Goal. */
const goalSession = Effect.gen(function* () {
  yield* current(selectTestModel());
  const { project, sessionId } = yield* freshProject("full");
  return yield* current(
    Effect.gen(function* () {
      const goalStates = yield* GoalStates;
      yield* goalStates.move(sessionId, "goal");
      yield* goalStates.writeGoal(sessionId, goalInput);
      const state = yield* goalStates.get(sessionId);
      return {
        project,
        sessionId,
        goal: Option.getOrThrow(Option.fromNullishOr(state.goal)),
        goalInstanceId: Option.getOrThrow(
          Option.fromNullishOr(yield* goalStates.goalInstanceId(sessionId)),
        ),
      };
    }),
  );
});

/** One Goal task verification of the Goal task `id`, and the runs it started. */
const verification = Effect.fnUntraced(function* (id: string, goalInstanceId?: string) {
  const session = yield* goalSession;
  const verifiedFor = goalInstanceId ?? session.goalInstanceId;
  const verdict = yield* current(
    Effect.flatMap(GoalTaskVerifier, (verifier) =>
      verifier.verify({
        sessionId: session.sessionId,
        projectId: session.project.id,
        goalInstanceId: verifiedFor,
        goalTask: planGoalTask(id),
        worktree: { toolRoot: session.project.root, deniedRoots: [] },
        report: "done",
      }),
    ),
  );
  return { verdict, runs: yield* runsUnder(boardRunId(verifiedFor, id, "verify")) };
});

/** One conflict resolution whose Goal names the script `key`, and the runs it started. */
const resolution = Effect.fnUntraced(function* (key: string) {
  const session = yield* goalSession;
  const result = yield* current(
    Effect.flatMap(GoalConflictResolver, (resolver) =>
      resolver.resolve({
        sessionId: session.sessionId,
        projectId: session.project.id,
        goalInstanceId: session.goalInstanceId,
        goal: { ...session.goal, statement: `Do ${key}` },
        targetBranch: "main",
        files: ["a.txt"],
        worktree: { toolRoot: session.project.root, deniedRoots: [] },
        notes: [],
      }),
    ),
  );
  return {
    result,
    runs: yield* runsUnder(boardRunId(session.goalInstanceId, "goal", "merge")),
  };
});

const passed = VerificationResult.Passed({ evidence: ["checked"] });
/** A verdict the verifier did not finish, with the code its last try's run ended with. */
const notFinished = (code: RunFailureCode) =>
  VerificationResult.Failed({ failure: VerdictFailure.cases.NotFinished.make({ code }) });

testAgent({ testProvider: { responder } })("verifier and resolver cut from outside", (it) => {
  it.effect(
    "a verifier cut off from outside runs again and its verdict counts",
    () =>
      Effect.gen(function* () {
        const { verdict, runs } = yield* verification("v-outage-pass");
        expect(verdict).toEqual(passed);
        expect(runs.map((run) => run.resumes_disconnected)).toEqual([0, 1]);
      }),
    20_000,
  );

  it.effect(
    "a verifier cut off again without saving a step is not finished",
    () =>
      Effect.gen(function* () {
        const { verdict, runs } = yield* verification("v-all-down");
        expect(verdict).toEqual(notFinished("provider_failed"));
        expect(runs).toEqual([
          { resumes_disconnected: 0, saved_steps: 0 },
          { resumes_disconnected: 1, saved_steps: 0 },
        ]);
      }),
    20_000,
  );

  it.effect(
    "a verifier that saved a step before it was cut again runs again",
    () =>
      Effect.gen(function* () {
        const { verdict, runs } = yield* verification("v-progress");
        expect(verdict).toEqual(passed);
        expect(runs).toMatchObject([
          { resumes_disconnected: 0, saved_steps: 0 },
          { resumes_disconnected: 1, saved_steps: 1 },
          { resumes_disconnected: 1 },
        ]);
      }),
    20_000,
  );

  it.effect("a verifier stopped by a failure the user has to fix does not run again", () =>
    Effect.gen(function* () {
      const { verdict, runs } = yield* verification("v-login");
      expect(verdict).toEqual(notFinished("provider_auth_failed"));
      expect(runs).toHaveLength(1);
    }),
  );

  it.effect("a verifier cut off after it recorded its verdict keeps it", () =>
    Effect.gen(function* () {
      const { verdict, runs } = yield* verification("v-recorded");
      expect(verdict).toEqual(passed);
      expect(runs).toHaveLength(1);
    }),
  );

  it.effect(
    "a verifier of a Goal the session no longer runs is not run again",
    () =>
      Effect.gen(function* () {
        const { verdict, runs } = yield* verification("v-goal-moved", "another-goal");
        expect(verdict).toEqual(notFinished("provider_failed"));
        expect(runs).toHaveLength(1);
      }),
    20_000,
  );

  it.effect(
    "a conflict resolver cut off from outside runs again",
    () =>
      Effect.gen(function* () {
        const { result, runs } = yield* resolution("r-outage-answer");
        expect(result).toEqual(GoalTaskAgentResult.Finished({ report: "checked" }));
        expect(runs.map((run) => run.resumes_disconnected)).toEqual([0, 1]);
      }),
    20_000,
  );

  it.effect(
    "a conflict resolver cut off again without saving a step fails",
    () =>
      Effect.gen(function* () {
        const { result, runs } = yield* resolution("r-all-down");
        expect(result).toEqual(
          GoalTaskAgentResult.Failed({
            failure: GoalTaskFailure.cases.Agent.make({ code: "failed" }),
          }),
        );
        expect(runs).toEqual([
          { resumes_disconnected: 0, saved_steps: 0 },
          { resumes_disconnected: 1, saved_steps: 0 },
        ]);
      }),
    20_000,
  );
});
