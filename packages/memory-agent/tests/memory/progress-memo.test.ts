import { Effect, Schema } from "effect";
import { expect } from "vite-plus/test";
import type { RunScope, StepRequest } from "../../src/loop/run.ts";
import { Nodes } from "../../src/memory/nodes.ts";
import { memoText, ProgressMemos } from "../../src/memory/progress-memo.ts";
import { summaryCharacters } from "../../src/agent/compaction-policy.ts";
import type { JsonValue } from "../../src/json.ts";
import { callTool } from "../support/run-tools.ts";
import { TestEnv, freshSession, testAgent } from "../support/test-env.ts";

const Updated = Schema.Struct({
  memo: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      kind: Schema.String,
      text: Schema.String,
      evidence: Schema.Array(Schema.String),
    }),
  ),
});
const Refused = Schema.Struct({ error: Schema.String, problems: Schema.Array(Schema.String) });

/** A session with recorded calls, and update_memo for a run of it. */
const memoSession = Effect.gen(function* () {
  const { project } = yield* TestEnv;
  const sessionId = yield* freshSession;
  const nodes = yield* Nodes;
  const at = { projectId: project.id, sessionId, runId: `${sessionId}:run` };
  /** Records an answered call, and gives its result's node. */
  const answered = Effect.fnUntraced(function* (
    toolCallId: string,
    toolName: string,
    args: string,
  ) {
    const call = yield* nodes.append({
      ...at,
      kind: "tool_call",
      text: `${toolName} ${args}`,
      detail: { toolName, toolCallId },
    });
    return yield* nodes.append({
      ...at,
      kind: "tool_result",
      text: "answer",
      detail: { toolName, toolCallId, ok: true },
      links: [{ kind: "returns", nodeId: call.id }],
    });
  });
  const read = yield* answered("call_1", "read_file", '{"path":"src/config.ts","startLine":1}');
  const memos = yield* ProgressMemos;
  const tool = memos.toolFor(at);
  const update = (input: JsonValue) => callTool([tool], "update_memo", input);
  return { at, answered, read, memos, update };
});

testAgent()("progress memo", (it) => {
  it.effect("an entry cites the latest call its evidence quotes, or a node by its id", () =>
    Effect.gen(function* () {
      const { at, answered, read, memos, update } = yield* memoSession;
      yield* answered(
        "call_2",
        "run_command",
        String.raw`{"script":"cd app && vp test \"retry\""}`,
      );
      const rerun = yield* answered(
        "call_3",
        "run_command",
        String.raw`{"script":"vp test \"retry\" -t two"}`,
      );
      const updated = yield* Schema.decodeUnknownEffect(Updated)(
        yield* update({
          add: [
            { kind: "found", text: "Retries are 3", evidence: ["read_file src/config.ts:12-30"] },
            { kind: "done", text: "Tests pass", evidence: ['run_command vp test "retry"'] },
            { kind: "found", text: "Only one read", evidence: ["read_file"] },
            { kind: "found", text: "Cited by node id", evidence: [read.id] },
            { kind: "open", text: "Is 3 enough?" },
          ],
        }),
      );
      expect(updated.memo.map(({ kind, text, evidence }) => ({ kind, text, evidence }))).toEqual([
        { kind: "found", text: "Retries are 3", evidence: [read.id] },
        { kind: "done", text: "Tests pass", evidence: [rerun.id] },
        { kind: "found", text: "Only one read", evidence: [read.id] },
        { kind: "found", text: "Cited by node id", evidence: [read.id] },
        { kind: "open", text: "Is 3 enough?", evidence: [] },
      ]);
      // Each entry is a note of the session, written by the run.
      const [first] = yield* memos.current(at.sessionId);
      expect(yield* (yield* Nodes).get(first.id)).toMatchObject({
        kind: "note",
        sessionId: at.sessionId,
        runId: at.runId,
        detail: { memo: "found" },
      });
    }),
  );

  it.effect("a line of a longer script is quoted as it reads, not as an older call's", () =>
    Effect.gen(function* () {
      const { answered, update } = yield* memoSession;
      yield* answered("call_2", "run_command", '{"script":"vp test"}');
      const latest = yield* answered(
        "call_3",
        "run_command",
        String.raw`{"script":"cd app\nvp test\n\ttail log"}`,
      );
      const cited = yield* Schema.decodeUnknownEffect(Updated)(
        yield* update({
          add: [{ kind: "done", text: "Tests pass", evidence: ["run_command vp test"] }],
        }),
      );
      expect(cited.memo.map(({ evidence }) => evidence)).toEqual([[latest.id]]);
    }),
  );

  it.effect("a quote names whole parts of a call, and one tool", () =>
    Effect.gen(function* () {
      const { answered, update } = yield* memoSession;
      const app = yield* answered("call_2", "read_file", '{"path":"/w/src/app.ts"}');
      yield* answered("call_3", "read_file", '{"path":"src/app.tsx"}');
      yield* answered("call_4", "read_file", '{"path":"src/my-app.ts"}');
      yield* answered("call_5", "run_command", '{"script":"grep read_file src/app.ts"}');
      const cited = yield* Schema.decodeUnknownEffect(Updated)(
        yield* update({
          add: [
            { kind: "found", text: "The path", evidence: ["read_file src/app.ts"] },
            { kind: "found", text: "The name", evidence: ['read_file({"path": "app.ts"})'] },
          ],
        }),
      );
      expect(cited.memo.map(({ evidence }) => evidence)).toEqual([[app.id], [app.id]]);
      const refused = yield* Schema.decodeUnknownEffect(Refused)(
        yield* update({ add: [{ kind: "found", text: "Which tool?", evidence: ["app.ts"] }] }),
      );
      expect(refused.error).toBe("memo_not_updated");
    }),
  );

  it.effect(
    "refuses the whole change when an entry lacks evidence or cites what is not there",
    () =>
      Effect.gen(function* () {
        const { at, answered, memos, update } = yield* memoSession;
        yield* answered("call_2", "read_file", '{"path":"src/app.ts"}');
        const refused = yield* Schema.decodeUnknownEffect(Refused)(
          yield* update({
            add: [
              { kind: "open", text: "fine on its own" },
              { kind: "done", text: "Changed the config" },
              { kind: "found", text: "Made up", evidence: ["toolu_01"] },
              { kind: "found", text: "One of two reads", evidence: ["read_file"] },
            ],
            remove: ["no-such-entry"],
          }),
        );
        expect(refused.error).toBe("memo_not_updated");
        expect(refused.problems).toEqual([
          "No entry no-such-entry in the memo.",
          '"Changed the config" needs evidence: only open entries go without.',
          'Evidence "toolu_01" does not say which call of this conversation it means.',
          'Evidence "read_file" does not say which call of this conversation it means.',
          [
            "Quote a call by its tool's name and part of its arguments; a call of this same step can be cited from the next one. The latest calls:",
            '- read_file {"path":"src/app.ts"}',
            '- read_file {"path":"src/config.ts","startLine":1}',
          ].join("\n"),
        ]);
        expect(yield* memos.current(at.sessionId)).toEqual([]);
      }),
  );

  it.effect("a replaced or removed entry leaves the memo, and its note stays", () =>
    Effect.gen(function* () {
      const { at, read, memos, update } = yield* memoSession;
      yield* update({
        add: [
          { kind: "found", text: "Retries are 3", evidence: [read.id] },
          { kind: "open", text: "Is 3 enough?" },
        ],
      });
      const [retries, question] = yield* memos.current(at.sessionId);
      yield* update({
        replace: [
          { id: retries.id, kind: "found", text: "Retries are 3, per call", evidence: [read.id] },
        ],
        remove: [question.id],
      });
      const now = yield* memos.current(at.sessionId);
      expect(now.map(({ text }) => text)).toEqual(["Retries are 3, per call"]);
      const nodes = yield* Nodes;
      expect((yield* nodes.get(retries.id))?.text).toBe("Retries are 3");
      expect(
        (yield* nodes.edgesOf(retries.id)).filter((edge) => edge.kind === "supersedes"),
      ).toMatchObject([{ fromId: now[0].id, toId: retries.id }]);
    }),
  );

  it.effect("refuses to grow past its limit until entries are replaced or removed", () =>
    Effect.gen(function* () {
      const { at, memos, update } = yield* memoSession;
      const long = "x".repeat(summaryCharacters - 10);
      yield* update({ add: [{ kind: "open", text: long }] });
      const refused = yield* Schema.decodeUnknownEffect(Refused)(
        yield* update({ add: [{ kind: "open", text: "one more question" }] }),
      );
      expect(refused.problems).toEqual([
        `The memo would hold ${summaryCharacters + 7} characters, over ${summaryCharacters}: replace or remove entries first.`,
      ]);
      const [entry] = yield* memos.current(at.sessionId);
      // Shrinking it is always allowed.
      yield* update({ replace: [{ id: entry.id, kind: "open", text: "short now" }] });
      expect((yield* memos.current(at.sessionId)).map(({ text }) => text)).toEqual(["short now"]);
    }),
  );

  it.effect("the memo is shown at the end of every request, once it has an entry", () =>
    Effect.gen(function* () {
      const { at, memos, update } = yield* memoSession;
      const hook = memos.hookFor(at.sessionId);
      const request: StepRequest = {
        system: ["system"],
        history: [{ role: "user", content: "find the retry count" }],
        tools: [],
      };
      const scope: RunScope = {
        threadId: at.sessionId,
        runId: at.runId,
        emit: () => Effect.void,
        inBackground: Effect.ignore,
      };
      expect(yield* hook.request!(scope, request)).toEqual(request);
      yield* update({ add: [{ kind: "open", text: "Is 3 enough?" }] });
      const entries = yield* memos.current(at.sessionId);
      expect((yield* hook.request!(scope, request)).history).toEqual([
        ...request.history,
        { role: "user", content: memoText(entries), perRequest: true },
      ]);
    }),
  );
});
