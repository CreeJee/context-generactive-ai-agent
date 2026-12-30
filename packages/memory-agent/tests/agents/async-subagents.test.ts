import { Cause, Deferred, Effect, Fiber, HashSet, Match, Option, Schema } from "effect";
import { expect } from "vite-plus/test";
import { AgentChat } from "../../src/agent/chat.ts";
import { RunStore } from "../../src/runs/store.ts";
import type { JsonValue } from "../../src/json.ts";
import { messageText } from "../../src/agent/compaction.ts";
import { EngineMessagesToModel } from "../../src/sessions/model-notices.ts";
import { boardRunId } from "../../src/goal-board/board-run.ts";
import { Subagents } from "../../src/subagents/subagents.ts";
import type { ScriptedInvocation, ScriptedResponse } from "../../src/testing/scripted-model.ts";
import {
  AttemptFailureReason,
  type DelegationStatus,
} from "../../src/agent-delegations/contracts.ts";
import { AgentDelegations } from "../../src/agent-delegations/store.ts";
import { GoalStates } from "../../src/goals/goal-state.ts";
import { joinedNotice, selectTestModel } from "../support/provider.ts";
import { TestEnv, testAgent } from "../support/test-env.ts";
import {
  current,
  encodeJson,
  freshSession,
  heldDefaultResponse,
  heldResponses,
  send,
  delegatedWorkEnded,
  until,
} from "./agent-env.ts";
import { sqlAll, sqlGet, sqlRun } from "../support/sql.ts";

const Ids = Schema.Struct({ delegationId: Schema.String, attemptId: Schema.String });
const Receipt = Schema.Struct({
  ...Ids.fields,
  status: Schema.Literal("running"),
  subagentId: Schema.String,
});
const Report = Schema.Struct({
  ...Ids.fields,
  status: Schema.String,
  answer: Schema.String,
});
const Count = Schema.Struct({ count: Schema.Finite });
const RunSpans = Schema.Array(
  Schema.Struct({ started_at: Schema.Finite, finished_at: Schema.Finite }),
);

/** The JSON object an answer ends with: the tool result the model echoed back. */
const jsonTail = (answer: string) => answer.slice(answer.indexOf("{"));
const receiptFrom = (answer: string) =>
  Schema.decodeEffect(Schema.fromJsonString(Receipt))(jsonTail(answer));
/** The one report a read_subagent_reports call for a single attempt returned. */
const reportFrom = (answer: string) =>
  Effect.map(
    Schema.decodeEffect(Schema.fromJsonString(Schema.Struct({ reports: Schema.Tuple([Report]) })))(
      jsonTail(answer),
    ),
    ({ reports: [report] }) => report,
  );
const idsOf = ({ delegationId, attemptId }: typeof Ids.Type) => ({ delegationId, attemptId });
/** read_subagent_reports for one attempt, as the model calls it. */
const oneAttempt = (ids: typeof Ids.Type) => ({ attempts: [idsOf(ids)] });

const toolCall = (id: string, name: string, args: JsonValue) =>
  Effect.map(encodeJson(args), (json): ScriptedResponse => ({
    toolCalls: [{ id, name, arguments: json }],
  }));

const followUpPrompt = "This is an automatic run after an agent delegation ended";

/** Holds the parent's second step of "delegate and get told" until the test lets it answer. */
const toldGate = Deferred.makeUnsafe<void>();

/** The parent's own scripted moves for the asynchronous contract; everything else is default. */
const asyncResponder = Effect.fnUntraced(
  function* (invocation: ScriptedInvocation) {
    const read = invocation.history.filter((message) => !joinedNotice(message));
    const user = messageText(
      read.findLast((message) => message.role === "user") ?? {
        role: "user",
        content: "",
      },
    );
    const internal = user.includes(followUpPrompt);
    const last = read.at(-1);
    const lastTool = last?.role === "tool" ? last.toolCallId : undefined;
    if (!internal && user.startsWith("review-batch "))
      return yield* Match.value(lastTool).pipe(
        Match.when("call-review-batch", () =>
          Effect.flatMap(
            Schema.decodeEffect(
              Schema.fromJsonString(Schema.Struct({ reports: Schema.Array(Report) })),
            )(messageText(last!)),
            ({ reports }) => Effect.map(encodeJson(reports.map(idsOf)), (text) => ({ text })),
          ),
        ),
        Match.orElse(() =>
          Effect.flatMap(
            Schema.decodeEffect(Schema.fromJsonString(Schema.Array(Ids)))(
              user.slice("review-batch ".length),
            ),
            (attempts) => toolCall("call-review-batch", "read_subagent_reports", { attempts }),
          ),
        ),
      );
    if (!internal && user === "delegate and keep working")
      return yield* Match.value(lastTool).pipe(
        Match.when("call-background", () =>
          Effect.andThen(
            receiptFrom(messageText(last!)),
            toolCall("call-independent-work", "find_memory", { query: "SQLite 결정" }),
          ),
        ),
        Match.when("call-independent-work", () =>
          Effect.succeed({ text: "Independent parent work finished." }),
        ),
        Match.orElse(() =>
          toolCall("call-background", "run_subagent", { request: "nap background" }),
        ),
      );
    if (!internal && user === "delegate and get told")
      return yield* Match.value(lastTool).pipe(
        Match.when("call-told-dispatch", () =>
          Effect.map(
            toolCall("call-told-work", "find_memory", { query: "SQLite 결정" }),
            (response): ScriptedResponse => ({ ...response, waitFor: Deferred.await(toldGate) }),
          ),
        ),
        Match.when("call-told-work", () => Effect.succeed({ text: "Told while working." })),
        Match.orElse(() => toolCall("call-told-dispatch", "run_subagent", { request: "nap told" })),
      );
    if (!internal && user.startsWith("dispatch only resume ") && lastTool === undefined)
      return {
        toolCalls: [
          {
            id: "call-resume_subagent",
            name: "resume_subagent",
            arguments: user.slice("dispatch only resume ".length),
          },
        ],
      };
    return yield* heldDefaultResponse(invocation);
  },
  Effect.mapError((cause) => new Cause.UnknownError(cause)),
);

const testProvider = { responder: asyncResponder };

/** A parent session with the test model chosen, and the test's held model responses. */
const parentSession = Effect.gen(function* () {
  yield* current(selectTestModel());
  return { sessionId: yield* freshSession, responses: yield* heldResponses };
});

const callTool = Effect.fnUntraced(function* (sessionId: string, name: string, args: JsonValue) {
  return yield* send(sessionId, `call ${name} ${yield* encodeJson(args)}`);
});

const count = (query: string, ...params: string[]) =>
  Effect.map(
    Effect.flatMap(sqlGet(query, ...params), Schema.decodeUnknownEffect(Count)),
    (row) => row.count,
  );

const runningRuns = (sessionId: string) =>
  count(
    "SELECT count(*) AS count FROM chat_runs WHERE thread_id = ? AND status = 'running'",
    sessionId,
  );

const deliveredCompletions = (sessionId: string) =>
  count(
    `SELECT count(*) AS count FROM model_notices
     WHERE session_id = ? AND sender = 'delegation' AND json_extract(payload, '$.type') = 'DelegationStatus'
       AND json_extract(payload, '$.kind') = 'completed' AND state = 'delivered'`,
    sessionId,
  );

const userEntries = (sessionId: string) =>
  count(
    "SELECT count(*) AS count FROM memory_nodes WHERE session_id = ? AND kind = 'user'",
    sessionId,
  );

/** Whether the model was asked for the session's automatic follow-up. */
const followedUp = Effect.fnUntraced(function* (sessionId: string) {
  const { provider } = yield* TestEnv;
  return () =>
    provider!.invocations.some(
      (invocation) =>
        invocation.run.threadId === sessionId &&
        invocation.history.some(
          (message) => message.role === "user" && messageText(message).includes(followUpPrompt),
        ),
    );
});

// The restart tests replace the block's agent, so every test reads services through `current`
// instead of the block's layer, and all of them share one agent.
testAgent({ testProvider })("asynchronous subagents", (it) => {
  it.effect("batch retrieval returns every requested attempt's report in one call", () =>
    Effect.gen(function* () {
      const { sessionId, responses } = yield* parentSession;
      const first = yield* receiptFrom(
        yield* send(sessionId, 'call run_subagent {"request":"nap first dispatch only"}'),
      );
      const second = yield* receiptFrom(
        yield* send(sessionId, 'call run_subagent {"request":"nap second dispatch only"}'),
      );
      yield* responses.release("nap", 2);
      const attempts = [idsOf(first), idsOf(second)];
      yield* delegatedWorkEnded(sessionId);
      expect(yield* send(sessionId, `review-batch ${yield* encodeJson(attempts)}`)).toBe(
        yield* encodeJson(attempts),
      );
    }),
  );

  it.effect("the parent executes independent tools in the same run before the child finishes", () =>
    Effect.gen(function* () {
      const { provider } = yield* TestEnv;
      const { sessionId, responses } = yield* parentSession;
      const children = yield* current(Subagents);
      expect(yield* send(sessionId, "delegate and keep working")).toBe(
        "Independent parent work finished.",
      );
      expect((yield* children.statuses(sessionId, Option.none()))[0]?.status).toBe("running");
      expect(
        provider!.invocations.some(
          (invocation) =>
            invocation.run.threadId === sessionId &&
            invocation.history.some(
              (message) =>
                message.role === "tool" && message.toolCallId === "call-independent-work",
            ),
        ),
      ).toBe(true);
      yield* responses.release("nap");
      yield* until(
        Effect.zipWith(
          children.statuses(sessionId, Option.none()),
          runningRuns(sessionId),
          (listed, running) => listed[0]?.status === "completed" && running === 0,
        ),
        "child finishes after parent work",
      );
    }),
  );

  it.effect("a task that ends while the run works is told in a message that joins the run", () =>
    Effect.gen(function* () {
      const { provider } = yield* TestEnv;
      const { sessionId, responses } = yield* parentSession;
      const children = yield* current(Subagents);
      const parent = yield* Effect.forkChild(send(sessionId, "delegate and get told"), {
        startImmediately: true,
      });
      yield* responses.release("nap told");
      yield* until(
        Effect.zipWith(
          children.statuses(sessionId, Option.none()),
          count(
            `SELECT count(*) AS count FROM model_notices
             WHERE session_id = ? AND sender = 'delegation' AND json_extract(payload, '$.type') = 'DelegationStatus'
               AND state = 'waiting'`,
            sessionId,
          ),
          (listed, pending) => listed[0]?.status === "completed" && pending === 1,
        ),
        "the child's end while the parent works",
      );
      yield* Deferred.succeed(toldGate, undefined);
      expect(yield* Fiber.join(parent)).toBe("Told while working.");
      const notices = (yield* (yield* current(RunStore)).thread(sessionId)).filter(joinedNotice);
      expect(notices.map((message) => message.role === "user" && message.modelNotice)).toEqual([
        { next: "run", ended: { background: 0, subagent: 1 } },
      ]);
      // Every request of the run kept the same system prompt.
      const systems = provider!.invocations
        .filter((invocation) => invocation.run.threadId === sessionId)
        .map((invocation) => invocation.system.join("\n"));
      expect(HashSet.size(HashSet.fromIterable(systems))).toBe(1);
    }),
  );

  it.effect(
    "immediate receipt, parent-end survival, and durable idle follow-up without a synthetic user",
    () =>
      Effect.gen(function* () {
        const { sessionId, responses } = yield* parentSession;
        const children = yield* current(Subagents);
        yield* receiptFrom(yield* send(sessionId, "dispatch only"));
        expect((yield* children.statuses(sessionId, Option.none()))[0]?.status).toBe("running");
        expect(yield* send(sessionId, "unrelated parent work")).toContain("Hello");
        yield* responses.release("nap");
        yield* until(
          Effect.map(
            children.statuses(sessionId, Option.none()),
            (listed) => listed[0]?.status === "completed",
          ),
          "child survives parent end",
        );
        const followUp = yield* followedUp(sessionId);
        yield* until(
          Effect.map(runningRuns(sessionId), (running) => followUp() && running === 0),
          "idle follow-up",
        );
        // The run's record ends before the run marks what it delivered.
        yield* until(
          Effect.map(deliveredCompletions(sessionId), (delivered) => delivered === 1),
          "the follow-up delivers the completion",
        );
        expect(yield* userEntries(sessionId)).toBe(2);
        const messages = yield* (yield* current(RunStore)).thread(sessionId);
        expect(
          messages.some(
            (message) =>
              message.role === "assistant" &&
              messageText(message).includes("Background work completed"),
          ),
        ).toBe(true);
        // The engine's message started the follow-up; no user statement was made up for it.
        expect(
          messages.filter(
            (message) => message.role === "user" && message.modelNotice === undefined,
          ),
        ).toHaveLength(2);
        expect(
          messages.flatMap((message) =>
            message.role === "user" && message.modelNotice !== undefined
              ? [message.modelNotice]
              : [],
          ),
        ).toEqual([{ next: "results", ended: { background: 0, subagent: 1 } }]);
      }),
  );

  it.effect("a child that ends after its parent's run failed wakes the parent", () =>
    Effect.gen(function* () {
      const { sessionId, responses } = yield* parentSession;
      yield* receiptFrom(yield* send(sessionId, "dispatch only"));
      yield* until(
        Effect.map(runningRuns(sessionId), (running) => running === 0),
        "the parent's run to end",
      );
      // The parent's run failed in a way the user has to fix, before the child ended.
      yield* sqlRun(
        `UPDATE chat_runs SET status = 'failed', error = 'login lost',
           error_code = 'provider_auth_failed' WHERE thread_id = ?`,
        sessionId,
      );
      expect(
        yield* count(
          `SELECT count(*) AS count FROM chat_runs
           WHERE thread_id = ? AND status = 'failed' AND error_code = 'provider_auth_failed'`,
          sessionId,
        ),
      ).toBe(1);
      yield* responses.release("nap");
      const followUp = yield* followedUp(sessionId);
      yield* until(
        Effect.map(runningRuns(sessionId), (running) => followUp() && running === 0),
        "idle follow-up",
      );
      yield* until(
        Effect.map(deliveredCompletions(sessionId), (delivered) => delivered === 1),
        "the follow-up delivers the completion",
      );
    }),
  );

  it.effect("a task the conversation started wakes it while its Goal board runs", () =>
    Effect.gen(function* () {
      const { project } = yield* TestEnv;
      const { sessionId, responses } = yield* parentSession;
      const children = yield* current(Subagents);
      const goalStates = yield* current(GoalStates);
      yield* goalStates.move(sessionId, "goal");
      yield* goalStates.writeGoal(sessionId, {
        statement: "Keep the board running",
        expectedResults: [{ id: "O1", text: "The board runs" }],
        constraints: [],
        nonGoals: [],
        assumptions: [],
        openQuestions: [],
        status: "active",
      });
      // A board runs an approved Plan; while the Goal is still planned, tool refusal blocks subagents.
      yield* goalStates.writePlan(sessionId, {
        summary: "Run the board",
        goalTasks: [],
        risks: [],
        openQuestions: [],
        status: "ready",
      });
      expect((yield* goalStates.move(sessionId, "run")).phase).toBe("running");
      yield* sqlRun(
        `INSERT INTO goal_boards (goal_instance_id, project_root, mode, goal_version, status,
           created_at, updated_at)
         VALUES (?, ?, 'sequential', 1, 'active', 1, 1)`,
        String(yield* goalStates.goalInstanceId(sessionId)),
        project.root,
      );
      yield* receiptFrom(yield* send(sessionId, "dispatch only"));
      yield* responses.release("nap");
      const followUp = yield* followedUp(sessionId);
      yield* until(
        Effect.map(runningRuns(sessionId), (running) => followUp() && running === 0),
        "follow-up on a running board",
      );
      expect((yield* children.statuses(sessionId, Option.none()))[0]?.status).toBe("completed");
      // The run's record ends before the run marks what it delivered.
      yield* until(
        Effect.map(deliveredCompletions(sessionId), (delivered) => delivered === 1),
        "the follow-up delivers the completion",
      );
    }),
  );

  it.effect("concurrent children cannot cause overlapping parent runs", () =>
    Effect.gen(function* () {
      const { sessionId, responses } = yield* parentSession;
      const children = yield* current(Subagents);
      const answer = yield* send(sessionId, "delegate twice dispatch only");
      expect(answer.match(/"status":"running"/g)).toHaveLength(2);
      expect(
        (yield* children.statuses(sessionId, Option.none())).map((child) => child.status),
      ).toEqual(["running", "running"]);
      const parent = yield* Effect.forkChild(send(sessionId, "slow parent work"), {
        startImmediately: true,
      });
      // The held model response proves the parent is actually answering.
      yield* responses.waitFor("slow parent work");
      yield* responses.release("nap", 2);
      yield* until(
        Effect.map(children.statuses(sessionId, Option.none()), (listed) =>
          listed.every((child) => child.status === "completed"),
        ),
        "both children finish",
      );
      expect(yield* runningRuns(sessionId)).toBe(1);
      expect((yield* followedUp(sessionId))()).toBe(false);
      yield* responses.release("slow parent work");
      yield* Fiber.join(parent);
      yield* until(
        Effect.zipWith(
          deliveredCompletions(sessionId),
          runningRuns(sessionId),
          (delivered, running) => delivered === 2 && running === 0,
        ),
        "post-parent notice",
      );
      const runs = yield* Schema.decodeUnknownEffect(RunSpans)(
        yield* sqlAll(
          "SELECT started_at, finished_at FROM chat_runs WHERE thread_id = ? ORDER BY started_at",
          sessionId,
        ),
      );
      runs.slice(1).forEach((run, index) => {
        expect(run.started_at).toBeGreaterThanOrEqual(runs[index].finished_at);
      });
      expect(yield* userEntries(sessionId)).toBe(2);
    }),
  );

  it.effect("an unfinished attempt reports running until it completes", () =>
    Effect.gen(function* () {
      const { sessionId, responses } = yield* parentSession;
      const ids = idsOf(yield* receiptFrom(yield* send(sessionId, "dispatch only")));
      expect(yield* callTool(sessionId, "read_subagent_reports", oneAttempt(ids))).toContain(
        '"status":"running"',
      );
      yield* responses.release("nap");
      yield* delegatedWorkEnded(sessionId);
      const report = yield* reportFrom(
        yield* callTool(sessionId, "read_subagent_reports", oneAttempt(ids)),
      );
      expect(report.status).toBe("completed");
    }),
  );

  it.effect("cancel reaches an approval-waiting child after its parent ended", () =>
    Effect.gen(function* () {
      const { sessionId } = yield* parentSession;
      const children = yield* current(Subagents);
      const trace = yield* current(AgentDelegations);
      const receipt = yield* receiptFrom(
        yield* send(sessionId, 'call run_subagent {"request":"shell: printf dispatch only $1"}'),
      );
      yield* until(
        Effect.map(
          trace.statusOfDelegation(sessionId, receipt.delegationId),
          Option.contains<DelegationStatus>("waiting"),
        ),
        "child approval wait",
      );
      const agent = yield* current(AgentChat);
      yield* agent.cancel(sessionId);
      expect((yield* children.statuses(sessionId, Option.none()))[0]?.status).toBe("cancelled");
      expect(yield* trace.statusOfDelegation(sessionId, receipt.delegationId)).toEqual(
        Option.some("cancelled"),
      );
      expect(
        yield* count(
          `SELECT count(*) AS count FROM run_events
           WHERE delegation_id = ? AND kind = 'tool_completed'`,
          receipt.delegationId,
        ),
      ).toBe(0);
      // Follow-ups start only from notices the session does not hold; cancel holds them.
      expect(yield* (yield* current(EngineMessagesToModel)).wakes(sessionId)).toBe(false);
      expect((yield* agent.status(sessionId)).running).toBeNull();
      expect(
        yield* count("SELECT count(*) AS count FROM chat_runs WHERE thread_id = ?", sessionId),
      ).toBe(1);
    }),
  );

  it.effect("the chat's stop leaves the children the board started", () =>
    Effect.gen(function* () {
      const { project } = yield* TestEnv;
      const { sessionId, responses } = yield* parentSession;
      const children = yield* current(Subagents);
      const trace = yield* current(AgentDelegations);
      const chatChild = yield* receiptFrom(
        yield* send(sessionId, 'call run_subagent {"request":"nap chat child dispatch only"}'),
      );
      const boardHandle = yield* Deferred.make<string>();
      const boardChild = yield* Effect.forkChild(
        children.runAttempt(
          {
            project,
            sessionId,
            parentRunId: boardRunId("g-1", "a", 1),
            selection: { provider: "openai", model: "fast-1", reasoningEffort: "low" },
            tools: [],
            systemPrompts: [],
            approvalTools: HashSet.empty(),
          },
          { agent: "goal-task-a-g1", message: "nap board child", instructions: "" },
          (handle) => Deferred.succeed(boardHandle, handle.delegationId),
        ),
        { startImmediately: true },
      );
      const boardDelegationId = yield* Deferred.await(boardHandle);
      yield* responses.waitFor("nap chat child");
      yield* responses.waitFor("nap board child");

      yield* children.stopSession(sessionId);
      expect(
        yield* sqlGet(
          "SELECT status, heartbeat_step AS step FROM agent_run_attempts WHERE delegation_id = ?",
          chatChild.delegationId,
        ),
      ).toEqual({ status: "cancelled", step: "Subagent stopped by the user" });
      expect(yield* trace.statusOfDelegation(sessionId, boardDelegationId)).toEqual(
        Option.some("running"),
      );

      expect(yield* children.stopDelegation(boardDelegationId)).toBe("stopped");
      yield* Fiber.join(boardChild);
    }),
  );

  it.effect("queued named attempts cancel separately and reports use exact attempts", () =>
    Effect.gen(function* () {
      const { sessionId, responses } = yield* parentSession;
      const children = yield* current(Subagents);
      const trace = yield* current(AgentDelegations);
      const first = yield* receiptFrom(
        yield* send(
          sessionId,
          'call run_subagent {"agent":"helper","request":"nap first dispatch only"}',
        ),
      );
      const second = yield* receiptFrom(
        yield* send(
          sessionId,
          'call run_subagent {"agent":"helper","request":"nap queued dispatch only"}',
        ),
      );
      expect(first.subagentId).toBe(second.subagentId);
      expect(first.attemptId).not.toBe(second.attemptId);
      expect(yield* children.stopDelegation(second.delegationId)).toBe("stopped");
      expect(yield* trace.statusOfDelegation(sessionId, second.delegationId)).toEqual(
        Option.some("cancelled"),
      );
      expect(yield* trace.statusOfDelegation(sessionId, first.delegationId)).toEqual(
        Option.some("running"),
      );
      yield* responses.release("nap first");
      yield* delegatedWorkEnded(sessionId);
      const firstReport = yield* reportFrom(
        yield* callTool(sessionId, "read_subagent_reports", oneAttempt(first)),
      );
      const secondReport = yield* reportFrom(
        yield* callTool(sessionId, "read_subagent_reports", oneAttempt(second)),
      );
      expect(firstReport.answer).toContain("nap first");
      expect(secondReport.status).toBe("cancelled");
      expect(secondReport.answer).toBe("");
    }),
  );

  it.effect("resume returns a new running attempt receipt without awaiting its report", () =>
    Effect.gen(function* () {
      const { sessionId, responses } = yield* parentSession;
      const children = yield* current(Subagents);
      const first = yield* receiptFrom(yield* send(sessionId, "dispatch only"));
      yield* responses.release("nap");
      yield* delegatedWorkEnded(sessionId);
      yield* sqlRun(
        "UPDATE agent_run_attempts SET status = 'interrupted' WHERE id = ?",
        first.attemptId,
      );
      yield* sqlRun(
        "UPDATE agent_delegations SET status = 'resumable', active_attempt_id = NULL WHERE id = ?",
        first.delegationId,
      );
      const resumed = yield* receiptFrom(
        yield* send(
          sessionId,
          `dispatch only resume ${yield* encodeJson({ delegationId: first.delegationId, expectedAttemptId: first.attemptId })}`,
        ),
      );
      expect(resumed.delegationId).toBe(first.delegationId);
      expect(resumed.attemptId).not.toBe(first.attemptId);
      expect((yield* children.statuses(sessionId, Option.none()))[0]?.status).toBe("running");
      yield* responses.release("nap");
      yield* delegatedWorkEnded(sessionId);
    }),
  );

  it.effect(
    "reports survive restart and a notice no conversation tells yet is still given after it",
    () =>
      Effect.gen(function* () {
        const env = yield* TestEnv;
        const { sessionId, responses } = yield* parentSession;
        const trace = yield* current(AgentDelegations);
        const receipt = yield* receiptFrom(yield* send(sessionId, "dispatch only"));
        yield* responses.release("nap");
        yield* delegatedWorkEnded(sessionId);
        const before = yield* reportFrom(
          yield* callTool(sessionId, "read_subagent_reports", oneAttempt(receipt)),
        );
        const noticeId = yield* trace.notifyParent({
          delegationId: receipt.delegationId,
          kind: "completed",
          summary: "Undelivered after crash",
          idempotencyKey: `${sessionId}:crash-delivery`,
        });
        expect(
          (yield* (yield* current(EngineMessagesToModel)).untoldDelegationNotices(
            sessionId,
            HashSet.empty(),
          )).map((entry) => entry.id),
        ).toContain(noticeId);
        yield* env.reopen;
        expect(
          (yield* (yield* env.use(EngineMessagesToModel)).untoldDelegationNotices(
            sessionId,
            HashSet.empty(),
          )).map((entry) => entry.id),
        ).toContain(noticeId);
        expect(
          yield* reportFrom(
            yield* callTool(sessionId, "read_subagent_reports", oneAttempt(receipt)),
          ),
        ).toEqual(before);
      }),
  );

  it.effect("a suspended parent notice stays out of automatic follow-up after restart", () =>
    Effect.gen(function* () {
      const env = yield* TestEnv;
      const { sessionId } = yield* parentSession;
      const trace = yield* current(AgentDelegations);
      const receipt = yield* receiptFrom(yield* send(sessionId, "dispatch only"));
      yield* trace.suspendParentNotices(sessionId);
      const noticeId = yield* trace.notifyParent({
        delegationId: receipt.delegationId,
        kind: "completed",
        summary: "Wait for an explicit user statement",
        idempotencyKey: `${sessionId}:held-notice`,
      });
      expect(noticeId).not.toBeNull();
      expect(yield* (yield* current(EngineMessagesToModel)).wakes(sessionId)).toBe(false);
      yield* env.reopen;
      const reopened = yield* env.use(AgentDelegations);
      const told = yield* env.use(EngineMessagesToModel);
      expect(yield* reopened.parentNoticesSuspended(sessionId)).toBe(true);
      expect(yield* told.wakes(sessionId)).toBe(false);
      yield* reopened.resumeParentNotices(sessionId);
      expect(yield* told.wakes(sessionId)).toBe(true);
    }),
  );

  it.effect("a child continued after a restart wakes the parent whose run the restart cut", () =>
    Effect.gen(function* () {
      const env = yield* TestEnv;
      const { sessionId, responses } = yield* parentSession;
      yield* receiptFrom(
        yield* send(sessionId, 'call run_subagent {"request":"nap cut parent dispatch only"}'),
      );
      yield* responses.waitFor("nap cut parent");
      // The parent's run was still going when the server went down.
      yield* sqlRun(
        "UPDATE chat_runs SET status = 'running', finished_at = NULL WHERE thread_id = ?",
        sessionId,
      );
      yield* env.reopen;
      expect(
        yield* count(
          `SELECT count(*) AS count FROM chat_runs
           WHERE thread_id = ? AND status = 'failed' AND error_code = 'server_restarted'`,
          sessionId,
        ),
      ).toBe(1);
      // The child's held response from before the restart and the continued attempt's.
      yield* responses.release("nap cut parent", 2);
      // The server goes on with the disconnected run too, so the child's end reaches the parent in that
      // run or in a follow-up after it.
      yield* until(
        Effect.zipWith(
          runningRuns(sessionId),
          deliveredCompletions(sessionId),
          (running, delivered) => running === 0 && delivered === 1,
        ),
        "the parent to be told the continued child's end",
      );
    }),
  );

  it.effect(
    "service disposal leaves background children cut off, and the next start continues them",
    () =>
      Effect.gen(function* () {
        const env = yield* TestEnv;
        const { sessionId } = yield* parentSession;
        const receipt = yield* receiptFrom(yield* send(sessionId, "dispatch only"));
        yield* env.reopen;
        const trace = yield* env.use(AgentDelegations);
        yield* until(
          Effect.map(
            count(
              "SELECT count(*) AS count FROM agent_run_attempts WHERE resumed_from_attempt_id = ?",
              receipt.attemptId,
            ),
            (continued) => continued === 1,
          ),
          "the next start to continue the child",
        );
        expect(
          Option.getOrThrow(yield* trace.attemptReport({ sessionId, ...idsOf(receipt) })),
        ).toMatchObject({
          status: "interrupted",
          failure: {
            reason: AttemptFailureReason.cases.ServerRestarted.make({}),
            stage: "restart",
          },
        });
      }),
  );
});
