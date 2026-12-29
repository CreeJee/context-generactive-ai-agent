import { Effect, HashMap, Option } from "effect";
import { describe, expect, it } from "vite-plus/test";
import { manualCompactionNamespace } from "../../src/agent/compaction.ts";
import { AgentChat } from "../../src/agent/chat.ts";
import { contextUsageNamespace } from "../../src/agent/context-usage.ts";
import { SummaryEnd, type SessionSummary } from "../../src/chat-store/metadata.ts";
import type { StoredMessage } from "../../src/chat-store/schema.ts";
import { RunStore } from "../../src/loop/store.ts";
import { Nodes } from "../../src/memory/nodes.ts";
import { forkCut, SessionForks } from "../../src/sessions/fork.ts";
import { Sessions } from "../../src/sessions/sessions.ts";
import { sqlGet, sqlRun } from "../support/sql.ts";
import { TestEnv, testAgent } from "../support/test-env.ts";

interface Conversation {
  readonly projectId: string;
  readonly sessionId: string;
}

/**
 * One user statement whose answer used a tool, recorded in memory the way runs record it. Its messages
 * have ids `u<name>`, `c<name>`, `t<name>` and `a<name>`; its tool call is `call-<name>`.
 */
const recordExchange = Effect.fnUntraced(function* (at: Conversation, name: string) {
  const nodes = yield* Nodes;
  const callId = `call-${name}`;
  const question = `질문 ${name}`;
  const answer = `답 ${name}`;
  yield* nodes.append({ ...at, kind: "user", text: question });
  yield* nodes.append({
    ...at,
    kind: "tool_call",
    text: 'run_shell {"command":"ls"}',
    detail: { toolName: "run_shell", toolCallId: callId },
  });
  yield* nodes.append({
    ...at,
    kind: "tool_result",
    text: `결과 ${name}`,
    detail: { toolName: "run_shell", toolCallId: callId, ok: true },
  });
  yield* nodes.append({ ...at, kind: "assistant", text: answer });
  const messages: StoredMessage[] = [
    { role: "user", id: `u${name}`, content: question },
    {
      role: "assistant",
      id: `c${name}`,
      content: null,
      toolCalls: [
        {
          id: callId,
          type: "function",
          function: { name: "run_shell", arguments: '{"command":"ls"}' },
        },
      ],
    },
    { role: "tool", id: `t${name}`, toolCallId: callId, content: `결과 ${name}` },
    { role: "assistant", id: `a${name}`, content: answer },
  ];
  return messages;
});

/** A conversation of its own with three recorded exchanges, `1` to `3`, saved as runs save it. */
const threeExchanges = Effect.gen(function* () {
  const { project } = yield* TestEnv;
  const session = yield* (yield* Sessions).create(project.id, "갈라 볼 대화");
  const at = { projectId: project.id, sessionId: session.id };
  const messages = (yield* Effect.forEach(["1", "2", "3"], (name) => recordExchange(at, name), {
    concurrency: 1,
  })).flat();
  yield* (yield* RunStore).saveThread(session.id, messages);
  return { at, messages };
});

const userTexts = (sessionId: string) =>
  Effect.map(
    Effect.flatMap(Nodes, (nodes) => nodes.userMessages(sessionId)),
    (messages) => messages.map((message) => message.text),
  );

const resultCalls = (sessionId: string) =>
  Effect.map(
    Effect.flatMap(Nodes, (nodes) =>
      nodes.toolResultIds(sessionId, ["call-1", "call-2", "call-3", "call-f"]),
    ),
    (found) => [...HashMap.keys(found)].toSorted(),
  );

const forkRow = (sessionId: string) =>
  sqlGet(
    "SELECT source_session_id, through_seq FROM session_forks WHERE session_id = ?",
    sessionId,
  );

describe("forkCut", () => {
  const user = (id: string): StoredMessage => ({ role: "user", id, content: id });
  const answer = (id: string): StoredMessage => ({ role: "assistant", id, content: id });

  it("copies the chosen message's run up to the message that starts the next run", () => {
    const messages: StoredMessage[] = [
      user("u1"),
      answer("a1"),
      // A task notification joined the run in progress: it starts none.
      {
        role: "user",
        id: "n1",
        content: "끝난 작업",
        orchestrator: { next: "run", ended: { background: 1, subagent: 0 } },
      },
      answer("a1b"),
      // The orchestrator started a run of its own with the results.
      {
        role: "user",
        id: "o1",
        content: "결과",
        orchestrator: { next: "results", ended: { background: 1, subagent: 0 } },
      },
      answer("a2"),
      user("u3"),
      answer("a3"),
    ];
    expect(forkCut(messages, "u1")).toEqual(Option.some(4));
    expect(forkCut(messages, "a1")).toEqual(Option.some(4));
    expect(forkCut("o1")(messages)).toEqual(Option.some(6));
    expect(forkCut(messages, "a3")).toEqual(Option.some(8));
    expect(forkCut(messages, "missing")).toEqual(Option.none());
  });
});

testAgent()("forking a conversation", (it) => {
  it.effect(
    "a fork copies up to the chosen message and reads what memory recorded of it without recording it again",
    () =>
      Effect.gen(function* () {
        const { at, messages } = yield* threeExchanges;
        const forked = yield* (yield* SessionForks).fork(at.sessionId, {
          throughMessageId: "t1",
        });
        expect(forked).toMatchObject({
          projectId: at.projectId,
          title: "갈라 볼 대화",
        });
        expect(forked.id).not.toBe(at.sessionId);
        expect(yield* (yield* RunStore).thread(forked.id)).toEqual(messages.slice(0, 4));
        const nodes = yield* Nodes;
        expect(yield* nodes.session(forked.id)).toEqual([]);
        expect(yield* userTexts(forked.id)).toEqual(["질문 1"]);
        expect(yield* resultCalls(forked.id)).toEqual(["call-1"]);
        expect((yield* nodes.latestOfKind(forked.id, "assistant"))?.text).toBe("답 1");
        expect(
          (yield* nodes.recentOfKind(forked.id, "tool_result", 5)).map((node) => node.text),
        ).toEqual(["결과 1"]);
        // The source still reads all of its own.
        expect(yield* userTexts(at.sessionId)).toEqual(["질문 1", "질문 2", "질문 3"]);
      }),
  );

  it.effect("lists, opens and forks a legacy agent conversation with its whole history", () =>
    Effect.gen(function* () {
      const { at, messages } = yield* threeExchanges;
      yield* sqlRun("UPDATE sessions SET agent = 'codex' WHERE id = ?", at.sessionId);
      const sessions = yield* Sessions;
      const opened = yield* sessions.get(at.sessionId);
      expect(opened).not.toHaveProperty("agent");
      expect(yield* sessions.list(at.projectId)).toContainEqual(opened);
      const forked = yield* (yield* SessionForks).fork(at.sessionId, {});
      expect(yield* (yield* RunStore).thread(forked.id)).toEqual(messages);
      expect(yield* userTexts(forked.id)).toEqual(["질문 1", "질문 2", "질문 3"]);
      expect(yield* resultCalls(forked.id)).toEqual(["call-1", "call-2", "call-3"]);
    }),
  );

  it.effect("a message the conversation does not have is refused", () =>
    Effect.gen(function* () {
      const { at } = yield* threeExchanges;
      const forks = yield* SessionForks;
      const missing = yield* Effect.flip(forks.fork(at.sessionId, { throughMessageId: "nope" }));
      expect(missing).toMatchObject({ _tag: "ForkPointNotFound", messageId: "nope" });
      const before = yield* sqlGet("SELECT count(*) AS count FROM sessions");
      yield* Effect.flip(forks.fork(at.sessionId, { throughMessageId: "nope" }));
      expect(yield* sqlGet("SELECT count(*) AS count FROM sessions")).toEqual(before);
    }),
  );

  it.effect(
    "the summary and compaction's metadata go along only when the copy holds their end",
    () =>
      Effect.gen(function* () {
        const { at } = yield* threeExchanges;
        const metadata = (yield* RunStore).chatMetadata;
        const forks = yield* SessionForks;
        const throughStatement: SessionSummary = {
          text: "첫 발언의 요약",
          end: SummaryEnd.cases.Statement.make({ statement: 1, nodeId: "second-statement" }),
        };
        yield* metadata.replaceSummary(at.sessionId, Option.none(), throughStatement);
        yield* metadata.set(manualCompactionNamespace, at.sessionId, { compacted: true });
        yield* metadata.set(contextUsageNamespace, at.sessionId, { inputTokens: 10 });
        const throughSecond = yield* forks.fork(at.sessionId, { throughMessageId: "u2" });
        expect(yield* metadata.summary(throughSecond.id)).toEqual(Option.some(throughStatement));
        expect(yield* metadata.get(manualCompactionNamespace, throughSecond.id)).toEqual({
          compacted: true,
        });
        expect(yield* metadata.get(contextUsageNamespace, throughSecond.id)).toBeUndefined();
        const throughFirst = yield* forks.fork(at.sessionId, { throughMessageId: "u1" });
        expect(yield* metadata.summary(throughFirst.id)).toEqual(Option.none());

        const throughStep: SessionSummary = {
          text: "두 번째 답의 도구 호출까지의 요약",
          end: SummaryEnd.cases.Step.make({ callId: "call-2" }),
        };
        yield* metadata.replaceSummary(at.sessionId, Option.some(throughStatement), throughStep);
        const stepKept = yield* forks.fork(at.sessionId, { throughMessageId: "a2" });
        expect(yield* metadata.summary(stepKept.id)).toEqual(Option.some(throughStep));
        const stepLeft = yield* forks.fork(at.sessionId, { throughMessageId: "a1" });
        expect(yield* metadata.summary(stepLeft.id)).toEqual(Option.none());
      }),
  );

  it.effect(
    "a fork of a fork carries both, and deleting the middle one leaves the first part carried",
    () =>
      Effect.gen(function* () {
        const { at, messages } = yield* threeExchanges;
        const forks = yield* SessionForks;
        const first = yield* forks.fork(at.sessionId, { throughMessageId: "u2" });
        const firstAt = { projectId: at.projectId, sessionId: first.id };
        const goneOn = yield* recordExchange(firstAt, "f");
        yield* (yield* RunStore).saveThread(first.id, [...messages.slice(0, 8), ...goneOn]);
        // What the source records after it was forked is not carried.
        yield* recordExchange(at, "4");
        const second = yield* forks.fork(first.id, {});
        expect(yield* userTexts(second.id)).toEqual(["질문 1", "질문 2", "질문 f"]);
        expect(yield* resultCalls(second.id)).toEqual(["call-1", "call-2", "call-f"]);

        const firstForkedAt = yield* forkRow(first.id);
        const chat = yield* AgentChat;
        expect(yield* chat.deleteSession(first.id, "fork-middle-deleted")).toMatchObject({
          _tag: "completed",
        });
        expect(yield* forkRow(second.id)).toEqual(firstForkedAt);
        expect(yield* userTexts(second.id)).toEqual(["질문 1", "질문 2"]);

        expect(yield* chat.deleteSession(at.sessionId, "fork-source-deleted")).toMatchObject({
          _tag: "completed",
        });
        expect(yield* forkRow(second.id)).toBeUndefined();
        expect(yield* userTexts(second.id)).toEqual([]);
        expect((yield* (yield* Sessions).get(second.id)).id).toBe(second.id);
      }),
  );
});
