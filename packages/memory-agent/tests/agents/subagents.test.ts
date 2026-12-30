import { Effect, Fiber, FileSystem, Option, Path, Schema, Stream } from "effect";
import { expect } from "vite-plus/test";
import { AgentChat } from "../../src/agent/chat.ts";
import { SubagentApprovalRequests } from "../../src/approvals/subagent-requests.ts";
import { chatSnapshot } from "../../src/chat-state/snapshot.ts";
import { ApprovalDecisions } from "../../src/approvals/reviews.ts";
import type { PermissionMode } from "../../src/projects/projects.ts";
import { Sessions } from "../../src/sessions/sessions.ts";
import { Subagents, subagentThreadId } from "../../src/subagents/subagents.ts";
import { AgentDelegations } from "../../src/agent-delegations/store.ts";
import { selectTestModel } from "../support/provider.ts";
import { TestEnv, testAgent } from "../support/test-env.ts";
import {
  current,
  delegate,
  encodeJson,
  freshProject,
  heldDefaultResponse,
  heldResponses,
  send,
  delegatedWorkEnded,
  until,
} from "./agent-env.ts";
import { sqlAll, sqlGet, sqlRun, sqlTransaction } from "../support/sql.ts";

const TraceSummary = Schema.Struct({
  task_status: Schema.String,
  attempt_status: Schema.String,
  heartbeat_state: Schema.String,
  heartbeat_step: Schema.String,
  parent_run_id: Schema.String,
  parent_tool_call_id: Schema.String,
  chat_run_id: Schema.String,
  event_kinds: Schema.String,
});
const ResumeIds = Schema.Struct({ delegation_id: Schema.String, attempt_id: Schema.String });
const ResumeResult = Schema.Struct({ attempts: Schema.Finite, latest_status: Schema.String });
const RestartedTrace = Schema.Struct({
  attempt_status: Schema.String,
  task_status: Schema.String,
  active_attempt_id: Schema.NullOr(Schema.String),
  resume_reason: Schema.NullOr(Schema.String),
});

/** A parent session in a project of its own, with the test model chosen. */
const parentSession = Effect.fnUntraced(function* (mode: PermissionMode = "ask") {
  yield* current(selectTestModel());
  return yield* freshProject(mode);
});

/** The latest child attempt started from the session. */
const latestAttempt = (sessionId: string) =>
  Effect.gen(function* () {
    return yield* Schema.decodeUnknownEffect(ResumeIds)(
      yield* sqlGet(
        `SELECT t.id AS delegation_id, a.id AS attempt_id
         FROM agent_delegations t JOIN agent_run_attempts a ON a.delegation_id = t.id
         WHERE t.origin_session_id = ? ORDER BY a.created_at DESC LIMIT 1`,
        sessionId,
      ),
    );
  });

testAgent({ testProvider: { responder: heldDefaultResponse } })("subagents", (it) => {
  it.effect(
    "a one-off child gets only the task, the parent's tools minus subagents, and reports back",
    () =>
      Effect.gen(function* () {
        const { provider } = yield* TestEnv;
        const { project, sessionId } = yield* parentSession();
        const subagents = yield* Subagents;
        const chat = yield* AgentChat;
        yield* (yield* FileSystem.FileSystem).writeFileString(
          (yield* Path.Path).join(project.root, "AGENTS.md"),
          "ROOT INSTRUCTIONS FOR EVERY AGENT",
        );
        const answer = yield* delegate(
          sessionId,
          'call run_subagent {"request":"list what matters"}',
        );
        expect(answer).toContain("child done: list what matters (earlier user messages: 0)");
        expect(answer).toContain('"status":"completed"');
        const [child] = yield* subagents.statuses(sessionId, Option.none());
        expect(Option.getOrNull(yield* subagents.find(sessionId, child.id))).toMatchObject({
          name: null,
          status: "completed",
          lastRequest: "list what matters",
        });
        const invocations = provider!.invocations;
        const parentStart = invocations.find((invocation) => invocation.run.threadId === sessionId);
        const childStart = invocations.find(
          (invocation) => invocation.run.threadId === subagentThreadId(child.id),
        );
        expect(parentStart?.system.join("\n")).toContain("You can delegate with run_subagent");
        expect(childStart?.system.join("\n")).toContain("You are a subagent");
        expect(parentStart?.toolNames).toContain("run_subagent");
        expect(parentStart?.system.join("\n")).toContain("ROOT INSTRUCTIONS FOR EVERY AGENT");
        expect(childStart?.system.join("\n")).toContain("ROOT INSTRUCTIONS FOR EVERY AGENT");
        // No nesting, and nothing the parent does not have.
        ["run_subagent", "write_goal", "write_plan"].forEach((tool) => {
          expect(childStart?.toolNames).not.toContain(tool);
        });
        expect(childStart?.system.some((prompt) => prompt.includes("Current workflow"))).toBe(
          false,
        );
        // A child has no tool of its own: read_tool_result reads its results as the parent's do.
        expect(childStart?.toolNames).toContain("read_tool_result");
        expect(childStart?.toolNames.every((name) => parentStart?.toolNames.includes(name))).toBe(
          true,
        );
        // The parent's conversation is not copied into the child.
        expect(
          childStart?.history.some(
            (message) =>
              message.role === "user" &&
              Schema.is(Schema.String)(message.content) &&
              message.content.includes("call run_subagent"),
          ),
        ).toBe(false);
        const transcript = yield* subagents.transcript(sessionId, child.id);
        expect(transcript?.messages.map((message) => message.role)).toEqual(["user", "assistant"]);
        // The page reads the child's conversation as the chat shows its own: the same messages
        // and cursor, and an unknown child is refused.
        const page = yield* chat.subagentTranscript(sessionId, child.id, 20, undefined);
        const shown = yield* current(chatSnapshot(subagentThreadId(child.id), 20, undefined));
        expect({ messages: page.messages, older: page.older }).toEqual({
          messages: shown.messages,
          older: shown.older,
        });
        expect(page.messages.length).toBeGreaterThan(0);
        expect(
          yield* Effect.flip(chat.subagentTranscript(sessionId, "no-such-child", 20, undefined)),
        ).toEqual({ error: "subagent_not_found" });
        // The child's conversation is a session of its own under the parent's, kept in memory. Its
        // task is the parent's words, not the user's: it has no user memory entry, and its answer replies to
        // the parent's call that gave the task.
        const childSessionId = subagentThreadId(child.id);
        expect(
          yield* sqlGet("SELECT parent_session_id FROM sessions WHERE id = ?", childSessionId),
        ).toEqual({ parent_session_id: sessionId });
        expect(
          yield* sqlAll(
            "SELECT kind FROM memory_entries WHERE session_id = ? ORDER BY seq",
            childSessionId,
          ),
        ).toEqual([{ kind: "assistant" }]);
        expect(
          yield* sqlGet(
            `SELECT c.session_id, json_extract(c.detail, '$.toolName') AS tool_name
             FROM memory_entries a JOIN memory_links e ON e.from_id = a.id AND e.kind = 'reply'
             JOIN memory_entries c ON c.id = e.to_id
             WHERE a.session_id = ?`,
            childSessionId,
          ),
        ).toEqual({ session_id: sessionId, tool_name: "run_subagent" });
        // Only the parent is listed.
        expect(
          (yield* current(Effect.flatMap(Sessions, (sessions) => sessions.list(project.id)))).map(
            (session) => session.id,
          ),
        ).toEqual([sessionId]);
        const trace = yield* Schema.decodeUnknownEffect(TraceSummary)(
          yield* sqlGet(
            `SELECT t.status AS task_status, a.status AS attempt_status, a.heartbeat_state,
                  a.heartbeat_step, t.parent_run_id, t.parent_tool_call_id, a.chat_run_id,
                  (SELECT group_concat(kind, ',') FROM run_events e
                   WHERE e.attempt_id = a.id ORDER BY e.attempt_sequence) AS event_kinds
               FROM agent_delegations t
               JOIN agent_run_attempts a ON a.delegation_id = t.id
               WHERE t.agent_id = ?`,
            child.id,
          ),
        );
        expect(trace).toMatchObject({
          task_status: "completed",
          attempt_status: "completed",
          heartbeat_state: "idle",
          heartbeat_step: "Subagent completed",
        });
        expect(trace.parent_run_id).not.toBe("");
        expect(trace.parent_tool_call_id).not.toBe("");
        expect(trace.chat_run_id).not.toBe("");
        expect(trace.event_kinds.split(",")).toEqual([
          "attempt_queued",
          "attempt_started",
          "attempt_completed",
        ]);
      }),
  );

  it.effect("subagent calls of one step run at the same time and answer in call order", () =>
    Effect.gen(function* () {
      const responses = yield* heldResponses;
      const { sessionId } = yield* parentSession();
      const pending = yield* Effect.forkChild(send(sessionId, "delegate twice"), {
        startImmediately: true,
      });
      // Both child model calls start while neither child can finish.
      yield* responses.waitFor("nap A");
      yield* responses.waitFor("nap B");
      yield* responses.release("nap", 2);
      const answer = yield* Fiber.join(pending);
      yield* delegatedWorkEnded(sessionId);
      const subagents = yield* Subagents;
      const children = yield* subagents.statuses(sessionId, Option.none());
      expect(children.map((child) => child.status)).toEqual(["completed", "completed"]);
      const views = yield* Effect.forEach(
        children,
        (child) => Effect.map(subagents.find(sessionId, child.id), Option.getOrThrow),
        { concurrency: 1 },
      );
      const receiptOf = (task: string) =>
        answer.indexOf(views.find((child) => child.lastRequest === task)!.id);
      expect(receiptOf("nap A")).toBeGreaterThan(-1);
      expect(receiptOf("nap A")).toBeLessThan(receiptOf("nap B"));
    }),
  );

  it.effect("a page follows a child's run as it goes, and reads it saved under the same ids", () =>
    Effect.gen(function* () {
      const responses = yield* heldResponses;
      const { sessionId } = yield* parentSession();
      const chat = yield* AgentChat;
      const subagents = yield* Subagents;
      yield* send(sessionId, 'call run_subagent {"request":"nap live"}');
      // The child's model call has started and cannot finish: nothing of its step is saved yet.
      yield* responses.waitFor("nap live");
      const [child] = yield* subagents.statuses(sessionId, Option.none());
      const running = yield* chat.subagentTranscript(sessionId, child.id, 20, undefined);
      expect(running.activeRun).not.toBeNull();
      const runId = running.activeRun!.runId;
      const followed = yield* Effect.forkChild(
        Stream.runCollect(yield* chat.subagentRunEvents(sessionId, child.id, runId, "-1")),
        { startImmediately: true },
      );
      yield* responses.release("nap live");
      const events = (yield* Fiber.join(followed)).map(({ data }) => data);
      expect(events[0]).toMatchObject({ type: "CUSTOM", name: "run.accepted" });
      expect(events.at(-1)).toMatchObject({ type: "RUN_FINISHED" });
      const streamed = events.flatMap((event) =>
        event.type === "TEXT_MESSAGE_CONTENT" ? [event] : [],
      );
      expect(streamed.map(({ delta }) => delta).join("")).toBe("napped: nap live");

      // Once saved, the step is the message the stream wrote: a follower swaps it in place.
      yield* delegatedWorkEnded(sessionId);
      const saved = yield* chat.subagentTranscript(sessionId, child.id, 20, undefined);
      expect(saved.activeRun).toBeNull();
      expect(saved.messages.at(-1)?.id).toBe(streamed[0]?.messageId);

      // Only that child's runs are followed there, and only from an offset of their log.
      const parentRun = yield* Schema.decodeUnknownEffect(Schema.Struct({ run_id: Schema.String }))(
        yield* sqlGet("SELECT run_id FROM chat_runs WHERE thread_id = ? LIMIT 1", sessionId),
      );
      const refusal = (subagentId: string, run: string, after: string) =>
        Effect.flip(chat.subagentRunEvents(sessionId, subagentId, run, after));
      expect(yield* refusal("no-such-child", runId, "-1")).toEqual({
        error: "subagent_not_found",
      });
      expect(yield* refusal(child.id, parentRun.run_id, "-1")).toEqual({
        error: "run_not_found",
      });
      expect(yield* refusal(child.id, runId, "not-an-offset")).toEqual({
        error: "invalid_stream_offset",
      });
    }),
  );

  it.effect("a named child keeps its own conversation across the session's runs", () =>
    Effect.gen(function* () {
      const { sessionId } = yield* parentSession();
      yield* delegate(sessionId, 'call run_subagent {"agent":"helper","request":"first task"}');
      const second = yield* delegate(
        sessionId,
        'call run_subagent {"agent":"helper","request":"second task"}',
      );
      expect(second).toContain("child done: second task (earlier user messages: 1)");
      const subagents = yield* Subagents;
      const children = yield* subagents.statuses(sessionId, Option.none());
      expect(children).toHaveLength(1);
      expect(Option.getOrNull(yield* subagents.find(sessionId, children[0].id))).toMatchObject({
        name: "helper",
        lastRequest: "second task",
      });
    }),
  );

  it.effect(
    "a child's approval-required call waits for the user on the page, and a denial never runs it",
    () =>
      Effect.gen(function* () {
        const { sessionId } = yield* parentSession("ask");
        const subagents = yield* Subagents;
        const approvalRequests = yield* SubagentApprovalRequests;
        const approved = yield* Effect.forkChild(
          delegate(sessionId, 'call run_subagent {"request":"shell: printf child-approved $1"}'),
        );
        yield* until(
          Effect.map(approvalRequests.pending(sessionId), (pending) => pending.length === 1),
          "the child's approval",
        );
        const [request] = yield* approvalRequests.pending(sessionId);
        expect(request).toMatchObject({ toolName: "run_command", askedBy: "every_call" });
        expect(request.requester).toMatchObject({ name: null });
        expect(yield* approvalRequests.answer("another-session", request.id, true)).toBe(false);
        expect(yield* approvalRequests.answer(sessionId, request.id, true)).toBe(true);
        const approvedAnswer = yield* Fiber.join(approved);
        expect(approvedAnswer).toContain("child-approved");
        const denied = yield* Effect.forkChild(
          delegate(sessionId, 'call run_subagent {"request":"shell: printf child-denied $1"}'),
        );
        yield* until(
          Effect.map(approvalRequests.pending(sessionId), (pending) => pending.length === 1),
          "the second approval",
        );
        yield* approvalRequests.answer(
          sessionId,
          (yield* approvalRequests.pending(sessionId))[0].id,
          false,
        );
        const deniedAnswer = yield* Fiber.join(denied);
        expect(deniedAnswer).toContain("User denied this action");
        expect(deniedAnswer).not.toContain("child-denied");
        const reviews = yield* ApprovalDecisions;
        const children = yield* subagents.statuses(sessionId, Option.none());
        expect(
          (yield* reviews.latest(sessionId, `subagent-${children[0].id}:call-shell`))?.decision,
        ).toBe("approved");
        expect(
          (yield* reviews.latest(sessionId, `subagent-${children[1].id}:call-shell`))?.decision,
        ).toBe("denied");
        // The results in each child's session carry the user's answer, as the parent's would.
        expect(
          yield* sqlAll(
            `SELECT json_extract(detail, '$.approvalDecision.decision') AS decision FROM memory_entries
                       WHERE session_id IN (?, ?) AND kind = 'tool_result'
             AND json_extract(detail, '$.toolCallId') = 'call-shell'
                       ORDER BY seq`,
            subagentThreadId(children[0].id),
            subagentThreadId(children[1].id),
          ),
        ).toEqual([{ decision: "approved" }, { decision: "denied" }]);
      }),
  );

  it.effect(
    "a child's progress memo is kept in its own session and comes back with its report",
    () =>
      Effect.gen(function* () {
        const { sessionId } = yield* parentSession("full");
        const answer = yield* delegate(
          sessionId,
          'call run_subagent {"request":"call edit_memo {\\"add\\":[{\\"kind\\":\\"open\\",\\"text\\":\\"which config wins\\"}]}"}',
        );
        const [child] = yield* (yield* Subagents).statuses(sessionId, Option.none());
        expect(
          yield* sqlAll(
            "SELECT session_id, json_extract(detail, '$.memo') AS memo FROM memory_entries WHERE kind = 'note' AND text = 'which config wins'",
          ),
        ).toEqual([{ session_id: subagentThreadId(child.id), memo: "open" }]);
        expect(answer).toContain('"memo":[{');
        expect(answer).toContain("which config wins");
      }),
  );

  it.effect("resume_subagent retries the task as a new child attempt", () =>
    Effect.gen(function* () {
      const { sessionId } = yield* parentSession();
      yield* delegate(sessionId, 'call run_subagent {"request":"collect facts"}');
      const ids = yield* latestAttempt(sessionId);
      yield* sqlTransaction(
        Effect.gen(function* () {
          yield* sqlRun(
            "UPDATE agent_run_attempts SET status = 'interrupted' WHERE id = ?",
            ids.attempt_id,
          );
          yield* sqlRun(
            "UPDATE agent_delegations SET status = 'resumable', active_attempt_id = NULL WHERE id = ?",
            ids.delegation_id,
          );
        }),
      );
      const resumed = yield* delegate(
        sessionId,
        `call resume_subagent ${yield* encodeJson({ delegationId: ids.delegation_id, expectedAttemptId: ids.attempt_id })}`,
      );
      expect(resumed).toContain('"status":"completed"');
      expect(resumed).toContain("Retry this request as a new execution attempt");
      const result = yield* Schema.decodeUnknownEffect(ResumeResult)(
        yield* sqlGet(
          `SELECT count(*) AS attempts,
                  (SELECT status FROM agent_run_attempts WHERE delegation_id = ?
                   ORDER BY attempt_number DESC LIMIT 1) AS latest_status
             FROM agent_run_attempts WHERE delegation_id = ?`,
          ids.delegation_id,
          ids.delegation_id,
        ),
      );
      expect(result).toEqual({ attempts: 2, latest_status: "completed" });
    }),
  );
});

// Reopening replaces the block's agent, so each restart test has a block of its own and reads
// services through `env.use` once it has reopened.
testAgent({ testProvider: { responder: heldDefaultResponse } })(
  "subagent blocked recovery",
  (it) => {
    it.effect(
      "a restart continues a task whose tool call never finished, and tells the child, not the parent",
      () =>
        Effect.gen(function* () {
          const env = yield* TestEnv;
          const { provider } = env;
          const { sessionId } = yield* parentSession();
          yield* delegate(sessionId, 'call run_subagent {"request":"write externally"}');
          const ids = yield* latestAttempt(sessionId);
          const [child] = yield* (yield* Subagents).statuses(sessionId, Option.none());
          const threadId = subagentThreadId(child.id);
          // The child was running a call when the process died: its start is written, its end never.
          yield* sqlTransaction(
            Effect.gen(function* () {
              yield* sqlRun(
                `UPDATE agent_run_attempts SET status = 'running', finished_at = NULL,
                heartbeat_state = 'working', heartbeat_step = 'Running write_file' WHERE id = ?`,
                ids.attempt_id,
              );
              yield* sqlRun(
                `INSERT INTO run_tool_calls (thread_id, tool_call_id, run_id, name, arguments, started_at)
               SELECT ?, 'non-idempotent-write', chat_run_id, 'write_file', '{}', 0
               FROM agent_run_attempts WHERE id = ?`,
                threadId,
                ids.attempt_id,
              );
              yield* sqlRun(
                "UPDATE agent_delegations SET status = 'running', active_attempt_id = ? WHERE id = ?",
                ids.attempt_id,
                ids.delegation_id,
              );
            }),
          );
          const before = provider!.invocations.length;
          yield* env.reopen;
          yield* until(
            Effect.map(
              sqlGet(
                `SELECT count(*) AS attempts,
(SELECT status FROM agent_run_attempts WHERE delegation_id = ?
 ORDER BY attempt_number DESC LIMIT 1) AS latest_status
               FROM agent_run_attempts WHERE delegation_id = ?`,
                ids.delegation_id,
                ids.delegation_id,
              ),
              (row) =>
                Schema.is(ResumeResult)(row) &&
                row.attempts === 2 &&
                row.latest_status === "completed",
            ),
            "the server to continue the task",
          );
          expect(
            yield* sqlAll(
              `SELECT failure, resume_reason FROM agent_run_attempts WHERE delegation_id = ?
             ORDER BY attempt_number`,
              ids.delegation_id,
            ),
          ).toEqual([
            {
              failure: '{"reason":{"type":"ServerRestarted"},"stage":"restart"}',
              resume_reason: "server_restarted",
            },
            { failure: null, resume_reason: "server_restarted" },
          ]);
          // The parent is not asked or told; the child hears of the call that may have run.
          expect(
            yield* sqlGet(
              `SELECT count(*) AS told FROM model_notices
             WHERE json_extract(payload, '$.delegationId') = ?
 AND json_extract(payload, '$.kind') = 'interrupted'`,
              ids.delegation_id,
            ),
          ).toEqual({ told: 0 });
          const continued = provider!.invocations
            .slice(before)
            .find((invocation) => invocation.run.threadId === threadId);
          expect(
            continued?.history.some(
              (message) =>
                Schema.is(Schema.String)(message.content) &&
                message.content.includes("was cut off before its step was saved") &&
                message.content.includes("Call non-idempotent-write: write_file"),
            ),
          ).toBe(true);
        }),
    );
  },
);

testAgent({ testProvider: { responder: heldDefaultResponse } })("resumable task restart", (it) => {
  it.effect("a task an earlier start left resumable is not continued by the next one", () =>
    Effect.gen(function* () {
      const env = yield* TestEnv;
      const { sessionId } = yield* parentSession();
      yield* delegate(sessionId, 'call run_subagent {"request":"left for the user"}');
      const ids = yield* latestAttempt(sessionId);
      yield* sqlTransaction(
        Effect.gen(function* () {
          yield* sqlRun(
            "UPDATE agent_run_attempts SET status = 'interrupted' WHERE id = ?",
            ids.attempt_id,
          );
          yield* sqlRun(
            "UPDATE agent_delegations SET status = 'resumable', active_attempt_id = NULL WHERE id = ?",
            ids.delegation_id,
          );
        }),
      );
      yield* env.reopen;
      // The server continues only what this start found cut off.
      expect((yield* env.use(AgentDelegations)).recoveredAttempts).toEqual([]);
      expect(
        yield* sqlGet(
          "SELECT count(*) AS attempts FROM agent_run_attempts WHERE delegation_id = ?",
          ids.delegation_id,
        ),
      ).toEqual({ attempts: 1 });
    }),
  );
});

testAgent({ testProvider: { responder: heldDefaultResponse } })(
  "board task restart recovery",
  (it) => {
    it.effect("a restart ends a task the board started, so it holds no next Goal back", () =>
      Effect.gen(function* () {
        const env = yield* TestEnv;
        const { sessionId } = yield* parentSession();
        yield* delegate(sessionId, 'call run_subagent {"request":"verify an expected result"}');
        const ids = yield* latestAttempt(sessionId);
        // The board's verifier stopped mid tool call, as a restart once left one blocked for good.
        yield* sqlTransaction(
          Effect.gen(function* () {
            yield* sqlRun(
              `UPDATE agent_run_attempts SET status = 'running', finished_at = NULL,
              heartbeat_state = 'working', heartbeat_step = 'Running read_file' WHERE id = ?`,
              ids.attempt_id,
            );
            yield* sqlRun(
              `UPDATE agent_delegations SET status = 'running', active_attempt_id = ?,
              parent_run_id = 'board:goal:expected-result:O1:verify:run' WHERE id = ?`,
              ids.attempt_id,
              ids.delegation_id,
            );
          }),
        );
        yield* env.reopen;
        expect(
          yield* sqlGet(
            `SELECT a.status AS attempt_status, t.status AS task_status, t.active_attempt_id
           FROM agent_run_attempts a JOIN agent_delegations t ON t.id = a.delegation_id WHERE a.id = ?`,
            ids.attempt_id,
          ),
        ).toEqual({
          attempt_status: "interrupted",
          task_status: "failed",
          active_attempt_id: null,
        });
      }),
    );
  },
);

testAgent({ testProvider: { responder: heldDefaultResponse } })(
  "subagent recovery after restart",
  (it) => {
    it.effect(
      "cancelling the parent stops a waiting child, and a restart continues a cut-off one on its own",
      () =>
        Effect.gen(function* () {
          const env = yield* TestEnv;
          const { sessionId } = yield* parentSession("ask");
          const subagents = yield* Subagents;
          const approvalRequests = yield* SubagentApprovalRequests;
          const run = yield* Effect.forkChild(
            send(sessionId, 'call run_subagent {"request":"shell: printf never-runs $1"}'),
          );
          yield* until(
            Effect.map(approvalRequests.pending(sessionId), (pending) => pending.length === 1),
            "the child's approval",
          );
          yield* (yield* AgentChat).cancel(sessionId);
          yield* Fiber.join(run);
          yield* until(
            Effect.map(
              subagents.statuses(sessionId, Option.none()),
              (listed) => listed[0]?.status === "cancelled",
            ),
            "the child to stop",
          );
          expect(yield* approvalRequests.pending(sessionId)).toEqual([]);
          // Finish a child with no unfinished tool call, then simulate a crash while that newest
          // child attempt is still running.
          yield* delegate(sessionId, 'call run_subagent {"request":"recover facts"}');
          const ids = yield* latestAttempt(sessionId);
          yield* sqlTransaction(
            Effect.gen(function* () {
              yield* sqlRun(
                "UPDATE subagents SET status = 'running' WHERE session_id = ?",
                sessionId,
              );
              yield* sqlRun(
                "UPDATE agent_run_attempts SET status = 'running', finished_at = NULL WHERE id = ?",
                ids.attempt_id,
              );
              yield* sqlRun(
                "UPDATE agent_delegations SET status = 'running', active_attempt_id = ? WHERE id = ?",
                ids.attempt_id,
                ids.delegation_id,
              );
            }),
          );
          yield* env.reopen;
          // The server continues the child as a new attempt, asking no one and telling no one.
          yield* until(
            Effect.map(
              sqlGet(
                `SELECT count(*) AS attempts,
                  (SELECT status FROM agent_run_attempts WHERE delegation_id = ?
                   ORDER BY attempt_number DESC LIMIT 1) AS latest_status
                               FROM agent_run_attempts WHERE delegation_id = ?`,
                ids.delegation_id,
                ids.delegation_id,
              ),
              (row) =>
                Schema.is(ResumeResult)(row) &&
                row.attempts === 2 &&
                row.latest_status === "completed",
            ),
            "the server to continue the child",
          );
          expect(
            yield* sqlGet(
              "SELECT s.status FROM subagents s JOIN agent_delegations t ON t.agent_id = s.id WHERE t.id = ?",
              ids.delegation_id,
            ),
          ).toEqual({ status: "completed" });
          expect(
            yield* Schema.decodeUnknownEffect(RestartedTrace)(
              yield* sqlGet(
                `SELECT a.status AS attempt_status, a.resume_reason, t.status AS task_status,
                  t.active_attempt_id
                               FROM agent_run_attempts a JOIN agent_delegations t ON t.id = a.delegation_id
                               WHERE a.id = ?`,
                ids.attempt_id,
              ),
            ),
          ).toEqual({
            attempt_status: "interrupted",
            task_status: "completed",
            active_attempt_id: null,
            resume_reason: "server_restarted",
          });
          expect(
            yield* sqlGet(
              `SELECT count(*) AS told FROM model_notices
                           WHERE json_extract(payload, '$.delegationId') = ?
               AND json_extract(payload, '$.kind') = 'interrupted'`,
              ids.delegation_id,
            ),
          ).toEqual({ told: 0 });
        }),
    );
  },
);
