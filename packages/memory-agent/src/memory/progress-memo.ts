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
import { replayedToolCallIds } from "../model/compatible.ts";
import { runTool } from "../tools/run-tool.ts";
import { changeAuthoritySql } from "./changes.ts";
import type { NodeLink } from "./edges.ts";
import { Nodes } from "./nodes.ts";

/**
 * A session's progress memo (docs/decisions.md 2026-11-13 "진행 중인 run도 줄이고, 진행 메모는
 * 근거와 함께 남긴다"): the agent's own notes of what it found, did, tried and left open, each resting
 * on memory nodes. Every entry is a `note` node that `cites` its evidence; changing or removing one
 * writes a later note that `supersedes` it, so nothing written is lost. The model reads the memo in
 * update_memo's answer; a request that no longer has that answer is given the memo as a message, so
 * it outlasts what compaction leaves out.
 */

export const MemoKind = Schema.Literals(["found", "done", "tried", "open"]);
export type MemoKind = typeof MemoKind.Type;

/** One entry of a session's memo as it stands. */
const MemoEntry = Schema.Struct({
  id: Schema.String,
  kind: MemoKind,
  text: Schema.String,
  /** The nodes it rests on. */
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
        "What it rests on: tool call IDs from this conversation, or memory node IDs. Required unless kind is open. Not file:line: cite the call that read the file.",
    }),
  ),
};

const UpdateMemoInput = Schema.Struct({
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

const updateMemo = {
  name: "update_memo",
  description: `Keep this conversation's progress memo: what you found, did and tried, each with the evidence it rests on, and what is still open. The memo stays in view when older messages are left out, so keep it current and short (at most ${summaryCharacters} characters). Entries are your notes, not the user's words.`,
  parameters: UpdateMemoInput,
} as const;

const memoHeading =
  "Progress memo: your own notes for this conversation as they stand here, kept when older messages are left out. They are not the user's words. A later update_memo answer or progress memo replaces them. Keep them current with update_memo.";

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

/** The entries as a tool answer or a subagent's report gives them. */
export const memoView = (entries: ReadonlyArray<MemoEntry>) =>
  entries.map(({ id, kind, text, evidence }) => ({ id, kind, text, evidence }));

const MemoView = Schema.Array(
  Schema.Struct({
    id: Schema.String,
    kind: MemoKind,
    text: Schema.String,
    evidence: Schema.Array(Schema.String),
  }),
);
const sameView = Schema.toEquivalence(MemoView);
const decodeUpdated = Schema.decodeOption(Schema.fromJsonString(Schema.Struct({ memo: MemoView })));

/** Whether the memo `messages` showed last, as a message or update_memo's answer, is `entries`. */
const showsMemo = (
  messages: ReadonlyArray<ConversationMessage>,
  entries: ReadonlyArray<MemoEntry>,
) => {
  const updates = HashSet.fromIterable(
    Iterable.flatMap(messages, ({ toolCalls = [] }) =>
      Iterable.filterMap(toolCalls, (call) =>
        call.function.name === updateMemo.name ? Result.succeed(call.id) : Result.failVoid,
      ),
    ),
  );
  const text = memoText(entries);
  // The answer does not tell what the user changed since.
  const answered = entries.some((entry) => entry.changedByUser)
    ? Option.none()
    : Option.some(memoView(entries));
  const shown = Arr.findLast(messages, ({ role, content, toolCallId }) =>
    !Predicate.isString(content)
      ? Option.none()
      : role === "user" && content.startsWith(memoHeading)
        ? Option.some(content === text)
        : role === "tool" && toolCallId !== undefined && HashSet.has(updates, toolCallId)
          ? Option.map(decodeUpdated(content), ({ memo }) =>
              Option.exists(answered, (view) => sameView(view, memo)),
            )
          : Option.none(),
  );
  return Option.getOrElse(shown, () => false);
};

const lengthOf = (entries: ReadonlyArray<{ readonly text: string }>) =>
  Arr.reduce(entries, 0, (total, entry) => total + entry.text.length);

/** Some cited ids were not found yet; `found` holds those that were. */
class EvidencePending extends Schema.TaggedError<
  EvidencePending,
  { readonly brand: unique symbol }
>()("EvidencePending", {
  found: Schema.declare((value): value is HashMap.HashMap<string, string> =>
    HashMap.isHashMap(value),
  ),
}) {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const nodes = yield* Nodes;
  const oneAtATime = yield* Semaphore.make(1);
  const changeAuthority = sql.literal(changeAuthoritySql("source", "note"));

  /** The session's memo as it stands, oldest entry first. */
  const current = SqlSchema.findAll({
    Request: Schema.String,
    Result: MemoEntry,
    execute: (sessionId) => sql`
      SELECT note.id, json_extract(note.detail, '$.memo') AS kind, note.text,
        (SELECT json_group_array(cite.to_id ORDER BY cite.created_at, cite.rowid) FROM edges cite
          WHERE cite.kind = 'cites' AND cite.from_id = note.id) AS evidence,
        note.run_id AS "runId", note.created_at AS "createdAt",
        EXISTS (SELECT 1 FROM edges change JOIN nodes source ON source.id = change.from_id
          WHERE change.to_id = note.id AND change.kind IN ('corrects', 'retracts')
            AND ${changeAuthority}
        ) AS "changedByUser"
      FROM nodes note
      WHERE note.session_id = ${sessionId} AND note.kind = 'note'
        AND json_extract(note.detail, '$.memo') IN ${sql.in(MemoKind.literals)}
        AND NOT EXISTS (SELECT 1 FROM edges supersession
          JOIN nodes later ON later.id = supersession.from_id
          WHERE supersession.to_id = note.id AND supersession.kind = 'supersedes'
            AND later.session_id = note.session_id AND later.seq > note.seq)
      ORDER BY note.seq`,
  });
  const projectNodes = SqlSchema.findAll({
    Request: Schema.Struct({ projectId: Schema.String, ids: Schema.Array(Schema.String) }),
    Result: Schema.Struct({ id: Schema.String }),
    execute: ({ projectId, ids }) =>
      sql`SELECT id FROM nodes WHERE id IN ${sql.in(ids)} AND project_id = ${projectId}`,
  });
  // Newest first, so the first recorded result of a call is the one a key keeps.
  const sessionResults = SqlSchema.findAll({
    Request: Schema.String,
    Result: Schema.Struct({ tool_call_id: Schema.String, id: Schema.String }),
    execute: (sessionId) => sql`
      SELECT json_extract(detail, '$.toolCallId') AS tool_call_id, id FROM nodes
      WHERE session_id = ${sessionId} AND kind = 'tool_result'
        AND json_extract(detail, '$.toolCallId') > ''
      ORDER BY seq DESC`,
  });

  /**
   * The node each cited id names: a node of the project as it is, or a tool call of this
   * conversation by its result, also under the id a replayed request gave it. A call's result is
   * recorded as its step ends, beside the run, so a call the model just read is looked for again a
   * few times.
   */
  const resolve = (binding: MemoBinding, cited: ReadonlyArray<string>) => {
    const asked = Arr.dedupe(cited);
    const lookup = Effect.gen(function* () {
      const asNodes = Arr.isReadonlyArrayNonEmpty(asked)
        ? yield* projectNodes({ projectId: binding.projectId, ids: asked })
        : [];
      const results = yield* sessionResults(binding.sessionId);
      const byCall = HashMap.fromIterable(
        Iterable.flatMap(results, ({ tool_call_id, id }) =>
          Iterable.map(
            [tool_call_id, ...replayedToolCallIds(tool_call_id)],
            (seen) => [seen, id] as const,
          ),
        ),
      );
      const found = HashMap.union(
        byCall,
        HashMap.fromIterable(Iterable.map(asNodes, ({ id }) => [id, id] as const)),
      );
      const inAsked = HashMap.filter(found, (_node, id) => asked.includes(id));
      return yield* asked.every((id) => HashMap.has(inAsked, id))
        ? Effect.succeed(inAsked)
        : Effect.fail(EvidencePending.make({ found: inAsked }));
    });
    return lookup.pipe(
      Effect.retry({
        while: (failure) => failure._tag === "EvidencePending",
        schedule: Schedule.spaced("100 millis"),
        times: 10,
      }),
      Effect.catchTag("EvidencePending", ({ found }) => Effect.succeed(found)),
    );
  };

  const note = (
    binding: MemoBinding,
    memo: MemoKind | "removed",
    text: string,
    links: ReadonlyArray<NodeLink>,
  ) =>
    nodes.append({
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

  const cites = (entry: WrittenEntry, resolved: HashMap.HashMap<string, string>) =>
    Arr.dedupe(
      (entry.evidence ?? []).flatMap((id) => Option.toArray(HashMap.get(resolved, id))),
    ).map((nodeId): NodeLink => ({ kind: "cites", nodeId }));

  /** Applies a memo change, all of it or, when any part is refused, none of it. */
  const write = (binding: MemoBinding, input: typeof UpdateMemoInput.Type) =>
    Effect.gen(function* () {
      const before = yield* current(binding.sessionId);
      const known = HashSet.fromIterable(Iterable.map(before, (entry) => entry.id));
      const added = input.add ?? [];
      const replaced = input.replace ?? [];
      const removed = input.remove ?? [];
      const written: ReadonlyArray<WrittenEntry> = [...added, ...replaced];
      const resolved = yield* resolve(
        binding,
        written.flatMap((entry) => entry.evidence ?? []),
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
        ...Arr.dedupe(written.flatMap((entry) => entry.evidence ?? []))
          .filter((id) => !HashMap.has(resolved, id))
          .map(
            (id) =>
              `Evidence ${id} is neither a tool call ID of this conversation nor a memory node ID of this project. For a file, cite the call that read it.`,
          ),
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
          (entry) => note(binding, entry.kind, entry.text, cites(entry, resolved)),
          { discard: true, concurrency: 1 },
        );
        yield* Effect.forEach(
          replaced,
          (entry) =>
            note(binding, entry.kind, entry.text, [
              ...cites(entry, resolved),
              { kind: "supersedes", nodeId: entry.id },
            ]),
          { discard: true, concurrency: 1 },
        );
        yield* Effect.forEach(
          removed,
          (id) => note(binding, "removed", "removed", [{ kind: "supersedes", nodeId: id }]),
          { discard: true, concurrency: 1 },
        );
      }).pipe(sql.withTransaction);
      return { memo: memoView(yield* current(binding.sessionId)) } as const;
    }).pipe(oneAtATime.withPermits(1));

  return {
    current,

    /** update_memo for a run of the session. */
    toolFor: (binding: MemoBinding) =>
      runTool({ ...updateMemo, handler: (input) => write(binding, input) }),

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
