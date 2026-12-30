import {
  Array as Arr,
  Context,
  Effect,
  HashMap,
  HashSet,
  Iterable,
  Layer,
  Option,
  Predicate,
  Result,
  Schedule,
  Schema,
  Semaphore,
} from "effect";
import { SqlClient, SqlSchema } from "effect/sql";
import { summaryCharacters } from "../agent/compaction-policy.ts";
import type { CompactionMessage, ConversationMessage } from "../agent/compaction.ts";
import { optionalProperty } from "../optional-property.ts";
import { SecretRedactor } from "../secrets/redactor.ts";
import { runTool } from "../tools/run-tool.ts";
import { changeAuthoritySql } from "./corrections.ts";
import type { NewMemoryLink } from "./links.ts";
import { MemoryEntries } from "./entries.ts";

/**
 * A session's progress memo:
 * the agent's own notes of what it found, did, tried and left open, each resting
 * on memory entries. Every entry is a `note` memory entry that `cites` its evidence; changing or removing one
 * writes a later note that `supersedes` it, so nothing written is lost. The model reads the memo in
 * edit_memo's answer; a request that no longer has that answer is given the memo as a message, so
 * it outlasts what compaction leaves out.
 */

const MemoKind = Schema.Literals(["found", "done", "tried", "open"]);
type MemoKind = typeof MemoKind.Type;

/** One entry of a session's memo as it stands. */
const MemoEntry = Schema.Struct({
  id: Schema.String,
  kind: MemoKind,
  text: Schema.String,
  /** The memory entries it rests on. */
  evidence: Schema.fromJsonString(Schema.Array(Schema.String)),
  runId: Schema.NullOr(Schema.String),
  createdAt: Schema.String,
  /** A later message of the user corrected or retracted it. */
  changedByUser: Schema.BooleanFromBit,
});
export type MemoEntry = typeof MemoEntry.Type;

/** The run a memo is written from. */
export interface MemoBinding {
  readonly projectId: string;
  readonly sessionId: string;
  readonly runId: string;
}

const entryFields = {
  kind: MemoKind.annotate({
    description:
      "found: something you learned. done: something you changed or ran. tried: an attempt and how it went. open: a question still open.",
  }),
  text: Schema.NonEmptyString.annotate({ description: "One short sentence." }),
  evidence: Schema.optionalKey(
    Schema.Array(Schema.NonEmptyString).annotate({
      description:
        "The calls it rests on, each quoted as its tool's name and the part of its arguments that sets it apart: `read_file src/app.ts`, `run_command vp test`. The latest call with every quoted word is cited; give whole names, not parts of them. A memory entry ID works too. Required unless kind is open.",
    }),
  ),
};

const EditMemoInput = Schema.Struct({
  add: Schema.optionalKey(Schema.Array(Schema.Struct(entryFields))),
  replace: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        id: Schema.NonEmptyString.annotate({ description: "The entry's ID in the memo." }),
        ...entryFields,
      }),
    ),
  ),
  remove: Schema.optionalKey(
    Schema.Array(Schema.NonEmptyString).annotate({
      description: "IDs of entries that no longer hold or are no longer needed.",
    }),
  ),
});
type WrittenEntry = Schema.Struct.Type<typeof entryFields>;

const editMemo = {
  name: "edit_memo",
  description: `Keep this conversation's progress memo: what you found, did and tried, each with the evidence it rests on, and what is still open. The memo stays in view when older messages are left out, so keep it current and short (at most ${summaryCharacters} characters). Entries are your notes, not the user's words.`,
  parameters: EditMemoInput,
} as const;

/** The memo's tool, and its name up to 0.11.4: memory keeps a call as it was made. */
const memoChangeTools = [editMemo.name, "update_memo"];

const memoHeading =
  "Progress memo: your own notes for this conversation as they stand here, kept when older messages are left out. They are not the user's words. A later edit_memo answer or progress memo replaces them. Keep them current with edit_memo.";

/** The memo as a message of a request. */
export const memoText = (entries: ReadonlyArray<MemoEntry>) =>
  [
    memoHeading,
    ...entries.map(
      (entry) =>
        `- ${entry.kind} ${entry.id}: ${entry.text}${
          entry.evidence.length > 0 ? ` (evidence: ${entry.evidence.join(", ")})` : ""
        }${entry.changedByUser ? " (the user later corrected or retracted this)" : ""}`,
    ),
  ].join("\n");

const MemoView = Schema.Array(
  Schema.Struct({
    id: Schema.String,
    kind: MemoKind,
    text: Schema.String,
    evidence: Schema.Array(Schema.String),
    /** There only when the user corrected or retracted the entry. */
    changedByUser: Schema.optionalKey(Schema.Literal(true)),
  }),
);

/** The entries as a tool answer or a subagent's report gives them. */
export const memoView = (entries: ReadonlyArray<MemoEntry>) =>
  entries.map(({ id, kind, text, evidence, changedByUser }): (typeof MemoView.Type)[number] => ({
    id,
    kind,
    text,
    evidence,
    ...optionalProperty("changedByUser", changedByUser ? true : undefined),
  }));

const sameView = Schema.toEquivalence(MemoView);
const decodeUpdated = Schema.decodeOption(Schema.fromJsonString(Schema.Struct({ memo: MemoView })));

/** Whether the memo `messages` showed last, as a message or edit_memo's answer, is `entries`. */
const showsMemo = (
  messages: ReadonlyArray<ConversationMessage>,
  entries: ReadonlyArray<MemoEntry>,
) => {
  const updates = HashSet.fromIterable(
    Iterable.flatMap(messages, ({ toolCalls = [] }) =>
      Iterable.filterMap(toolCalls, (call) =>
        call.function.name === editMemo.name ? Result.succeed(call.id) : Result.failVoid,
      ),
    ),
  );
  const text = memoText(entries);
  const view = memoView(entries);
  const shown = Arr.findLast(messages, ({ role, content, toolCallId }) =>
    !Predicate.isString(content)
      ? Option.none()
      : role === "user" && content.startsWith(memoHeading)
        ? Option.some(content === text)
        : role === "tool" && toolCallId !== undefined && HashSet.has(updates, toolCallId)
          ? Option.map(decodeUpdated(content), ({ memo }) => sameView(view, memo))
          : Option.none(),
  );
  return Option.getOrElse(shown, () => false);
};

const lengthOf = (entries: ReadonlyArray<{ readonly text: string }>) =>
  Arr.reduce(entries, 0, (total, entry) => total + entry.text.length);

/** How much of a call a quote is looked for in, from its start: file contents later on are not it. */
const quotableCharacters = 400;
/** How many of the latest calls a refusal shows, and how much of each. */
const shownCalls = 8;
const shownCallCharacters = 120;

/** One answered call of the conversation: its tool's name and arguments as recorded. */
const AnsweredCall = Schema.Struct({
  toolName: Schema.String,
  text: Schema.String,
  resultId: Schema.String,
});
type AnsweredCall = typeof AnsweredCall.Type;

/**
 * The start of a recorded call as its arguments read, on one line: they are recorded as JSON, where
 * the line end in `cd app\nvp test` would make one word of its `n` and the next line's `vp`.
 */
const readableCall = (recorded: string) =>
  recorded.replace(/\\(?:u([0-9a-fA-F]{4})|([\s\S]))/gu, (_whole, code: string, letter: string) =>
    code === undefined
      ? letter.replace(/[nrtbf]/u, " ")
      : String.fromCodePoint(Number.parseInt(code, 16)),
  );

/** The words a call is quoted by. One without a letter, such as a line range, says nothing. */
const quotedWords = (text: string): ReadonlyArray<string> =>
  (text.match(/[^\s"'`\\(),;:{}[\]<>=|…]+/gu) ?? [])
    .filter((word) => /\p{L}/u.test(word))
    .map((word) => word.replace(/^\.\/|[./]+$/gu, ""));

/**
 * How a word of a quote may stand in a word of a call, the surest way first: as that word, as some
 * names of that path, or as the beginning of one of its names (`README`, `app.test`). `app.ts` is no
 * part of `app.tsx` or `my-app.ts`.
 */
const waysToQuote: ReadonlyArray<(word: string, part: string) => boolean> = [
  (word, part) => word === part,
  (word, part) => `/${word}/`.includes(`/${part}/`),
  (word, part) =>
    `/${word}/`
      .split(`/${part}`)
      .some((after, index) => index > 0 && /^[^\p{L}\p{N}]/u.test(after)),
];

/**
 * The latest call with every word of the quote, of the tool the quote names when it names one. A
 * quote that fits several calls has to say more than their tool's name, and one that fits calls of
 * several tools says nothing.
 */
const quotedCall = (
  calls: ReadonlyArray<AnsweredCall & { readonly words: ReadonlyArray<string> }>,
  quote: string,
) => {
  const words = quotedWords(quote);
  if (words.length === 0) return Option.none();
  const named = calls.filter(({ toolName }) => words.includes(toolName));
  const asked = named.length > 0 ? named : calls;
  const fitting = Arr.findFirst(waysToQuote, (fits) =>
    Option.liftPredicate(
      asked.filter((call) => words.every((part) => call.words.some((word) => fits(word, part)))),
      Arr.isReadonlyArrayNonEmpty,
    ),
  ).pipe(Option.getOrElse((): ReadonlyArray<AnsweredCall> => []));
  return Arr.head(fitting).pipe(
    Option.filter(
      ({ toolName }) =>
        fitting.length === 1 ||
        (words.some((word) => word !== toolName) &&
          fitting.every((call) => call.toolName === toolName)),
    ),
  );
};

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const memoryEntries = yield* MemoryEntries;
  const redactor = yield* SecretRedactor;
  const oneAtATime = yield* Semaphore.make(1);
  const changeAuthority = sql.literal(changeAuthoritySql("source", "note"));

  /** The session's memo as it stands, oldest entry first. */
  const current = SqlSchema.findAll({
    Request: Schema.String,
    Result: MemoEntry,
    execute: (sessionId) => sql`
      SELECT note.id, json_extract(note.detail, '$.memo') AS kind, note.text,
        (SELECT json_group_array(cite.to_id ORDER BY cite.created_at, cite.rowid) FROM memory_links cite
          WHERE cite.kind = 'cites' AND cite.from_id = note.id) AS evidence,
        note.run_id AS "runId", note.created_at AS "createdAt",
        EXISTS (SELECT 1 FROM memory_links change JOIN memory_entries source ON source.id = change.from_id
          WHERE change.to_id = note.id AND change.kind IN ('corrects', 'retracts')
            AND ${changeAuthority}
        ) AS "changedByUser"
      FROM memory_entries note
      WHERE note.session_id = ${sessionId} AND note.kind = 'note'
        AND json_extract(note.detail, '$.memo') IN ${sql.in(MemoKind.literals)}
AND NOT EXISTS (SELECT 1 FROM memory_links supersession
  JOIN memory_entries later ON later.id = supersession.from_id
  WHERE supersession.to_id = note.id AND supersession.kind = 'supersedes'
    AND later.session_id = note.session_id AND later.seq > note.seq)
      ORDER BY note.seq`,
  });
  const projectEntries = SqlSchema.findAll({
    Request: Schema.Struct({ projectId: Schema.String, ids: Schema.Array(Schema.String) }),
    Result: Schema.Struct({ id: Schema.String }),
    execute: ({ projectId, ids }) =>
      sql`SELECT id FROM memory_entries WHERE id IN ${sql.in(ids)} AND project_id = ${projectId}`,
  });
  /** The conversation's answered calls but its memo changes, latest first. */
  const answeredCalls = SqlSchema.findAll({
    Request: Schema.String,
    Result: AnsweredCall,
    execute: (sessionId) => sql`
      SELECT json_extract(call.detail, '$.toolName') AS "toolName",
        substr(call.text, 1, ${quotableCharacters}) AS text, answer.to_id AS "resultId"
      FROM memory_entries call JOIN memory_links answer ON answer.from_id = call.id AND answer.kind = 'returns'
      WHERE call.session_id = ${sessionId} AND call.kind = 'tool_call'
        AND json_extract(call.detail, '$.toolName') NOT IN ${sql.in(memoChangeTools)}
      ORDER BY call.seq DESC`,
  });

  /**
   * The memory entry each piece of evidence names: a memory entry of the project by its id, or the result of the
   * call it quotes. A call is recorded as its step ends, beside the run, so a call the model just
   * read is looked for again a few times.
   */
  const resolve = (binding: MemoBinding, cited: ReadonlyArray<string>) => {
    const asked = Arr.dedupe(cited);
    return Effect.gen(function* () {
      const asEntries = Arr.isReadonlyArrayNonEmpty(asked)
        ? yield* projectEntries({ projectId: binding.projectId, ids: asked })
        : [];
      const calls = (yield* answeredCalls(binding.sessionId)).map((call) => ({
        ...call,
        text: readableCall(call.text),
      }));
      const quotable = calls.map((call) => ({ ...call, words: quotedWords(call.text) }));
      const byQuote = asked.flatMap((quote) =>
        Option.toArray(quotedCall(quotable, quote)).map(
          ({ resultId }) => [quote, resultId] as const,
        ),
      );
      const byId = asEntries.map(({ id }) => [id, id] as const);
      return { calls, found: HashMap.fromIterable([...byQuote, ...byId]) };
    }).pipe(
      Effect.repeat({
        until: ({ found }) => HashMap.size(found) === asked.length,
        schedule: Schedule.spaced("100 millis"),
        times: 10,
      }),
    );
  };

  const note = (
    binding: MemoBinding,
    memo: MemoKind | "removed",
    text: string,
    links: ReadonlyArray<NewMemoryLink>,
  ) =>
    memoryEntries.append({
      projectId: binding.projectId,
      sessionId: binding.sessionId,
      runId: binding.runId,
      kind: "note",
      text,
      detail: { memo },
      links,
      // Written during a step, before the step's own calls are recorded.
      inFlow: false,
    });

  const cites = (entry: WrittenEntry, found: HashMap.HashMap<string, string>) =>
    Arr.dedupe(
      (entry.evidence ?? []).flatMap((cited) => Option.toArray(HashMap.get(found, cited))),
    ).map((memoryEntryId): NewMemoryLink => ({ kind: "cites", memoryEntryId }));

  /** The entries as memory keeps them: without the secrets that the tool's answer hides too. */
  const withoutSecrets = <Entry extends WrittenEntry>(entries: ReadonlyArray<Entry>) =>
    Effect.forEach(
      entries,
      (entry) => Effect.map(redactor.redactText(entry.text), ({ text }) => ({ ...entry, text })),
      { concurrency: 1 },
    );

  /** Applies a memo change, all of it or, when any part is refused, none of it. */
  const write = (binding: MemoBinding, input: typeof EditMemoInput.Type) =>
    Effect.gen(function* () {
      const before = yield* current(binding.sessionId);
      const known = HashSet.fromIterable(Iterable.map(before, (entry) => entry.id));
      const added = yield* withoutSecrets(input.add ?? []);
      const replaced = yield* withoutSecrets(input.replace ?? []);
      const removed = input.remove ?? [];
      const written: ReadonlyArray<WrittenEntry> = [...added, ...replaced];
      const { calls, found } = yield* resolve(
        binding,
        written.flatMap((entry) => entry.evidence ?? []),
      );
      const notFound = Arr.dedupe(written.flatMap((entry) => entry.evidence ?? [])).filter(
        (cited) => !HashMap.has(found, cited),
      );
      const gone = HashSet.fromIterable([...replaced.map((entry) => entry.id), ...removed]);
      const after =
        lengthOf(before.filter((entry) => !HashSet.has(gone, entry.id))) + lengthOf(written);
      const problems = [
        ...Arr.dedupe([...replaced.map((entry) => entry.id), ...removed])
          .filter((id) => !HashSet.has(known, id))
          .map((id) => `No entry ${id} in the memo.`),
        ...written
          .filter((entry) => entry.kind !== "open" && (entry.evidence ?? []).length === 0)
          .map((entry) => `"${entry.text}" needs evidence: only open entries go without.`),
        ...notFound.map(
          (cited) => `Evidence "${cited}" does not say which call of this conversation it means.`,
        ),
        ...(notFound.length > 0
          ? [
              [
                "Quote a call by its tool's name and part of its arguments; a call of this same step can be cited from the next one. The latest calls:",
                ...calls
                  .slice(0, shownCalls)
                  .map(({ text }) => `- ${text.slice(0, shownCallCharacters)}`),
              ].join("\n"),
            ]
          : []),
        ...(after > summaryCharacters && after > lengthOf(before)
          ? [
              `The memo would hold ${after} characters, over ${summaryCharacters}: replace or remove entries first.`,
            ]
          : []),
      ];
      if (Arr.isReadonlyArrayNonEmpty(problems))
        return { error: "memo_not_updated", problems } as const;
      yield* Effect.gen(function* () {
        yield* Effect.forEach(
          added,
          (entry) => note(binding, entry.kind, entry.text, cites(entry, found)),
          { discard: true, concurrency: 1 },
        );
        yield* Effect.forEach(
          replaced,
          (entry) =>
            note(binding, entry.kind, entry.text, [
              ...cites(entry, found),
              { kind: "supersedes", memoryEntryId: entry.id },
            ]),
          { discard: true, concurrency: 1 },
        );
        yield* Effect.forEach(
          removed,
          (id) => note(binding, "removed", "removed", [{ kind: "supersedes", memoryEntryId: id }]),
          { discard: true, concurrency: 1 },
        );
      }).pipe(sql.withTransaction);
      return { memo: memoView(yield* current(binding.sessionId)) } as const;
    }).pipe(oneAtATime.withPermits(1));

  return {
    current,

    /** edit_memo for a run of the session. */
    toolFor: (binding: MemoBinding) =>
      runTool({ ...editMemo, handler: (input) => write(binding, input) }),

    /** The session's memo as a message, unless it has none or `sent` shows it as it stands. */
    noteFor:
      (sessionId: string) =>
      (
        sent: ReadonlyArray<ConversationMessage>,
      ): Effect.Effect<
        Option.Option<CompactionMessage>,
        Effect.Error<ReturnType<typeof current>>
      > =>
        Effect.map(current(sessionId), (entries) =>
          Option.liftPredicate(
            { role: "user" as const, content: memoText(entries) },
            () => entries.length > 0 && !showsMemo(sent, entries),
          ),
        ),
  };
});

/** Each session's progress memo: notes the agent keeps with their evidence. */
export class ProgressMemos extends Context.Service<ProgressMemos, Effect.Success<typeof make>>()(
  "memory-agent/memory/progress-memo/ProgressMemos",
) {
  static readonly layer = Layer.effect(ProgressMemos, make);
}
