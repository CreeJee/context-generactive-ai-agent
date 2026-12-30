import { Effect, Option, Schema } from "effect";
import { expect } from "vite-plus/test";
import type { StoredMessage } from "../../src/chat-store/schema.ts";
import { Interpretations } from "../../src/memory/interpretations.ts";
import { MemoryEntries } from "../../src/memory/entries.ts";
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

/** A session with recorded calls, and edit_memo for a run of it. */
const memoSession = Effect.gen(function* () {
  const { project } = yield* TestEnv;
  const sessionId = yield* freshSession;
  const memoryEntries = yield* MemoryEntries;
  const at = { projectId: project.id, sessionId, runId: `${sessionId}:run` };
  /** Records an answered call, and gives its result's memory entry. */
  const answered = Effect.fnUntraced(function* (
    toolCallId: string,
    toolName: string,
    args: string,
  ) {
    const call = yield* memoryEntries.append({
      ...at,
      kind: "tool_call",
      text: `${toolName} ${args}`,
      detail: { toolName, toolCallId },
    });
    return yield* memoryEntries.append({
      ...at,
      kind: "tool_result",
      text: "answer",
      detail: { toolName, toolCallId, ok: true },
      links: [{ kind: "returns", memoryEntryId: call.id }],
    });
  });
  const read = yield* answered("call_1", "read_file", '{"path":"src/config.ts","startLine":1}');
  const memos = yield* ProgressMemos;
  const tool = memos.toolFor(at);
  const update = (input: JsonValue) => callTool([tool], "edit_memo", input);
  return { at, answered, read, memos, update };
});

const jsonText = (value: JsonValue) => JSON.stringify(value);

testAgent()("progress memo", (it) => {
  it.effect("an entry cites the latest call its evidence quotes, or a memory entry by its id", () =>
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
            { kind: "found", text: "Cited by memory entry id", evidence: [read.id] },
            { kind: "open", text: "Is 3 enough?" },
          ],
        }),
      );
      expect(updated.memo.map(({ kind, text, evidence }) => ({ kind, text, evidence }))).toEqual([
        { kind: "found", text: "Retries are 3", evidence: [read.id] },
        { kind: "done", text: "Tests pass", evidence: [rerun.id] },
        { kind: "found", text: "Only one read", evidence: [read.id] },
        { kind: "found", text: "Cited by memory entry id", evidence: [read.id] },
        { kind: "open", text: "Is 3 enough?", evidence: [] },
      ]);
      // Each entry is a note of the session, written by the run.
      const [first] = yield* memos.current(at.sessionId);
      expect(yield* (yield* MemoryEntries).get(first.id)).toMatchObject({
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

  it.effect("a change to the memo is no evidence, under the tool's old name either", () =>
    Effect.gen(function* () {
      const { answered, update } = yield* memoSession;
      const note = '{"add":[{"kind":"done","text":"Tests pass"}]}';
      yield* answered("call_2", "update_memo", note);
      yield* answered("call_3", "edit_memo", note);
      const refused = yield* Schema.decodeUnknownEffect(Refused)(
        yield* update({
          add: ["update_memo", "edit_memo"].map((tool) => ({
            kind: "done",
            text: `Cites ${tool}`,
            evidence: [`${tool} Tests pass`],
          })),
        }),
      );
      expect(refused.error).toBe("memo_not_updated");
      expect(refused.problems.slice(0, 2)).toEqual([
        'Evidence "update_memo Tests pass" does not say which call of this conversation it means.',
        'Evidence "edit_memo Tests pass" does not say which call of this conversation it means.',
      ]);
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
      const memoryEntries = yield* MemoryEntries;
      expect((yield* memoryEntries.get(retries.id))?.text).toBe("Retries are 3");
      expect(
        (yield* memoryEntries.linksOf(retries.id)).filter(
          (memoryLink) => memoryLink.kind === "supersedes",
        ),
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

  it.effect("keeps an entry without the secrets in it", () =>
    Effect.gen(function* () {
      const { at, memos, update } = yield* memoSession;
      yield* update({ add: [{ kind: "open", text: "Is KAGI_API_KEY=kg9f2c4e1a7b still valid?" }] });
      const [entry] = yield* memos.current(at.sessionId);
      expect(entry.text).toBe("Is KAGI_API_KEY=[redacted:credential] still valid?");
    }),
  );

  it.effect("the memo is a message only for a request that does not show it as it stands", () =>
    Effect.gen(function* () {
      const { at, memos, update } = yield* memoSession;
      const note = memos.noteFor(at.sessionId);
      const asked: StoredMessage = { role: "user", content: "find the retry count" };
      /** A run's edit_memo call and the answer it read. */
      const updated = Effect.fnUntraced(function* (id: string, input: JsonValue) {
        const call: StoredMessage = {
          role: "assistant",
          content: null,
          toolCalls: [
            { id, type: "function", function: { name: "edit_memo", arguments: jsonText(input) } },
          ],
        };
        const answer: StoredMessage = {
          role: "tool",
          toolCallId: id,
          content: jsonText(yield* update(input)),
        };
        return [call, answer];
      });
      const standing = Effect.map(memos.current(at.sessionId), (entries) =>
        Option.some({ role: "user", content: memoText(entries) }),
      );
      expect(yield* note([asked])).toEqual(Option.none());

      const first = yield* updated("memo-1", { add: [{ kind: "open", text: "Is 3 enough?" }] });
      const placed = yield* note([asked]);
      expect(placed).toEqual(yield* standing);
      // Either the answer or the message shows it.
      expect(yield* note([asked, ...first])).toEqual(Option.none());
      expect(yield* note([asked, ...Option.toArray(placed)])).toEqual(Option.none());
      // An answer compaction cleared shows nothing.
      const cleared: ReadonlyArray<StoredMessage> = [
        ...first.slice(0, 1),
        { role: "tool", toolCallId: "memo-1", content: "[cleared]" },
      ];
      expect(yield* note([asked, ...cleared])).toEqual(yield* standing);

      // What was shown before a change is out of date.
      const second = yield* updated("memo-2", { add: [{ kind: "open", text: "Per call?" }] });
      expect(yield* note([asked, ...first])).toEqual(yield* standing);
      expect(yield* note([asked, ...first, ...second])).toEqual(Option.none());

      // So is what the user corrected since, which the next answer tells.
      const [entry] = yield* memos.current(at.sessionId);
      const correction = yield* (yield* MemoryEntries).append({
        ...at,
        kind: "user",
        text: "It is 5.",
      });
      yield* (yield* Interpretations).record({
        memoryEntryId: correction.id,
        kind: "corrects",
        targetId: entry.id,
        status: "applied",
        reason: "a new value",
        model: "fast-1",
      });
      expect(yield* note([asked, ...first, ...second])).toEqual(yield* standing);
      const third = yield* updated("memo-3", { add: [{ kind: "open", text: "Since when?" }] });
      expect(yield* note([asked, ...first, ...second, ...third])).toEqual(Option.none());
    }),
  );
});
