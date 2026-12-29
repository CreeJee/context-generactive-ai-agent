import { Cause, Effect, Match, MutableHashMap, Option, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { expect } from "vite-plus/test";
import { Sessions } from "../../src/sessions/sessions.ts";
import type { ScriptedResponder } from "../../src/testing/scripted-model.ts";
import { isTruthy } from "../../src/truthy.ts";
import { BoardAuthor } from "../../src/workflow/card.ts";
import { Workflows } from "../../src/workflow/workflow.ts";
import { sendStatement, streamedText } from "../support/chat-client.ts";
import { selectTestModel } from "../support/provider.ts";
import { TestEnv, testAgent } from "../support/test-env.ts";
import { waitUntil } from "../support/wait-until.ts";
import { sqlAll, sqlGet } from "../support/sql.ts";

const goal = {
  statement: "original",
  expectedResults: [{ id: "O1", text: "original result" }],
  constraints: [],
  nonGoals: [],
  assumptions: [],
  openQuestions: [],
  status: "active" as const,
};

type Scenario = "goal" | "completed" | "failed-run";

interface Script {
  readonly scenario: Scenario;
  readonly sql: SqlClient.SqlClient;
  /** The Goal instance ID the model read from its prompt. */
  readonly seenId?: string;
  /** Owner state the model observed while the run was still in progress. */
  readonly observed?: {
    readonly request: Effect.Success<ReturnType<typeof requestStatus>>;
    readonly identity: Effect.Success<ReturnType<typeof sqlGet>>;
  };
}

/** The shared model answers each session from that session's own script. */
const scripts = MutableHashMap.empty<string, Script>();

const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

const requestStatus = (runId: string) =>
  sqlGet("SELECT status FROM workflow_new_goal_requests WHERE run_id = ?", runId);

/** The continuation after `start_new_goal`, by scenario. */
const continuation = Effect.fnUntraced(function* (threadId: string, runId: string, script: Script) {
  return yield* Match.value(script.scenario).pipe(
    Match.whenOr("goal", "completed", () =>
      Effect.gen(function* () {
        MutableHashMap.set(scripts, threadId, {
          ...script,
          observed: yield* Effect.all(
            {
              request: requestStatus(runId),
              identity: sqlGet(
                "SELECT goal_instance_id FROM workflow_goal_identities WHERE session_id = ?",
                threadId,
              ),
            },
            { concurrency: 1 },
          ).pipe(Effect.provideService(SqlClient.SqlClient, script.sql), Effect.orDie),
        });
        return { text: "The request was accepted, not saved yet." };
      }),
    ),
    Match.when("failed-run", () =>
      Effect.fail(new Cause.UnknownError(undefined, "provider continuation failed")),
    ),
    Match.exhaustive,
  );
});

const responder: ScriptedResponder = (invocation) =>
  Effect.gen(function* () {
    const threadId = invocation.run.threadId;
    const script = Option.getOrUndefined(MutableHashMap.get(scripts, threadId));
    if (script === undefined)
      return yield* new Cause.UnknownError(undefined, `Unexpected model iteration in ${threadId}`);
    if (invocation.history.some((message) => message.role === "tool"))
      return yield* continuation(threadId, invocation.run.runId, script);
    const id = invocation.system.join("\n").match(/Current Goal instance ID: ([\w-]+)\./)?.[1];
    if (!isTruthy(id)) return yield* new Cause.UnknownError(undefined, "Goal ID missing");
    MutableHashMap.set(scripts, threadId, { ...script, seenId: id });
    const applies = script.scenario === "goal" || script.scenario === "completed";
    return {
      toolCalls: [
        {
          id: "request-new-goal",
          name: "start_new_goal",
          arguments: yield* encodeJson({
            action: "new_independent_goal",
            previousGoalInstanceId: id,
            reason: "new independent task",
            goal: applies
              ? {
                  ...goal,
                  statement: "new task",
                  expectedResults: [{ id: "O1", text: "new result" }],
                }
              : { ...goal, statement: "not saved" },
          }).pipe(Effect.orDie),
        },
      ],
    };
  });

/** A fresh session whose Goal reached `phase`, answered by its scenario script. */
const sessionIn = Effect.fnUntraced(function* (scenario: Scenario) {
  const { project } = yield* TestEnv;
  const workflows = yield* Workflows;
  yield* selectTestModel();
  const session = (yield* (yield* Sessions).create(project.id)).id;
  MutableHashMap.set(scripts, session, { scenario, sql: yield* SqlClient.SqlClient });
  yield* Effect.addFinalizer(() => Effect.sync(() => MutableHashMap.remove(scripts, session)));
  yield* workflows.move(session, "goal");
  yield* workflows.updateGoal(session, goal);
  if (scenario === "completed") {
    yield* workflows.updatePlan(session, {
      summary: "original method",
      steps: [],
      risks: [],
      openQuestions: [],
      status: "ready",
    });
    yield* workflows.move(session, "run");
    yield* workflows.completeFromExpectedResults(
      session,
      { goalVersion: 1, planVersion: 1, met: [{ expectedResultId: "O1", summary: "verified" }] },
      BoardAuthor.cases.Orchestrator.make({ runId: "test" }),
    );
    expect((yield* workflows.get(session)).phase).toBe("completed");
  }
  return session;
});

/** Ask for a new independent Goal through a real chat run and wait until the run ends. */
const requestNewGoal = Effect.fnUntraced(function* (session: string) {
  const runId = `${session}:new-goal`;
  const body = streamedText(
    yield* sendStatement(session, runId, "Please start a new independent goal"),
  );
  yield* waitUntil(
    Effect.zipWith(
      sqlGet("SELECT status FROM chat_runs WHERE run_id = ?", runId),
      requestStatus(runId),
      (run, request) => run?.status !== "running" && request?.status !== "accepted",
    ),
    "the new Goal request to be resolved",
    3000,
  );
  return { runId, body };
});

testAgent({ testProvider: { responder } })("deferred new Goal through chat", (it) => {
  it.effect.each(["goal", "completed"] as const)(
    "chat in %s accepts intent, then applies it after run completion",
    (phase) =>
      Effect.gen(function* () {
        const workflows = yield* Workflows;
        const session = yield* sessionIn(phase);
        const previousId = yield* workflows.goalInstanceId(session);
        const { runId, body } = yield* requestNewGoal(session);
        const script = Option.getOrUndefined(MutableHashMap.get(scripts, session));
        expect(script?.seenId).toBe(previousId);
        // While the run was still in progress the request was accepted, not applied.
        expect(script?.observed).toEqual({
          request: { status: "accepted" },
          identity: { goal_instance_id: previousId },
        });
        expect(body).toContain("The request was accepted, not saved yet.");
        expect(yield* sqlGet("SELECT status FROM chat_runs WHERE run_id = ?", runId)).toEqual({
          status: "completed",
        });
        expect(yield* requestStatus(runId)).toEqual({ status: "applied" });
        expect(yield* workflows.goalInstanceId(session)).not.toBe(previousId);
        expect((yield* workflows.get(session)).goal?.statement).toBe("new task");
      }),
  );

  it.effect("chat with failed-run never applies a new Goal", () =>
    Effect.gen(function* () {
      const workflows = yield* Workflows;
      const session = yield* sessionIn("failed-run");
      const previousId = yield* workflows.goalInstanceId(session);
      const { runId } = yield* requestNewGoal(session);
      expect(
        yield* sqlAll(
          "SELECT status, reason FROM workflow_new_goal_requests WHERE session_id = ?",
          session,
        ),
      ).toEqual([{ status: "rejected", reason: "run_outcome_uncertain" }]);
      expect(yield* sqlGet("SELECT status FROM chat_runs WHERE run_id = ?", runId)).toEqual({
        status: "failed",
      });
      expect(yield* workflows.goalInstanceId(session)).toBe(previousId);
      expect((yield* workflows.get(session)).goal?.statement).toBe("original");
    }),
  );
});
