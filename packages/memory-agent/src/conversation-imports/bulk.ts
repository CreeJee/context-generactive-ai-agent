import * as Num from "effect/Number";
import { Array as EffectArray, HashSet, Iterable, Option } from "effect";
import { isTruthy } from "../truthy.ts";
import { NodeCrypto } from "@effect/platform-node";
import { Context, Effect, Layer, Match, Ref, Schema } from "effect";
import { SecureRandom } from "effect/crypto";
import { SqlClient, SqlSchema } from "effect/sql";
import { memoryLinkWeights, type MemoryLinkKind } from "../memory/links.ts";
import {
  hasStatementText,
  isSuppressedMemoryTool,
  memoryRepairVersion,
} from "../memory/maintenance-rules.ts";
import { MemoryEntryDetail, type MemoryEntryKind } from "../memory/entries.ts";
import { TranscriptItem, type ConversationImportSourceName } from "./items.ts";

/** Statements worth interpreting, the same rule live memory entries follow (`interpretedKinds` in memory_entries.ts). */
const interpretedKinds = HashSet.fromIterable<MemoryEntryKind>(["user"]);

/** One conversation's worth of items, already tied to a project and a session. */
export interface Migration {
  readonly source: ConversationImportSourceName;
  readonly projectId: string;
  readonly sessionId: string;
  /** In the order the other tool wrote them. */
  readonly items: readonly TranscriptItem[];
  /** Queue migrated statements for llm-interpret, as statements said here are queued. */
  readonly interpret: boolean;
}

/** A migrated conversation could not be written; nothing of that piece was kept. */
export class BulkWriteFailed extends Schema.TaggedError<
  BulkWriteFailed,
  { readonly brand: unique symbol }
>()("BulkWriteFailed", {
  cause: Schema.Defect(),
}) {}

const IdRow = Schema.Struct({ id: Schema.String });
const InsertedSeq = Schema.Struct({ seq: Schema.Finite });
const decodeInsertedSeq = Schema.decodeUnknownEffect(InsertedSeq);
const encodeDetail = Schema.encodeEffect(Schema.fromJsonString(MemoryEntryDetail));

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const crypto = yield* SecureRandom.SecureRandom;
  const idOf = Effect.map(
    Option.match({ onNone: () => null, onSome: (row: typeof IdRow.Type) => row.id }),
  );

  const latestWithRef = SqlSchema.findOneOption({
    Request: Schema.Struct({ ref: Schema.String, projectId: Schema.String }),
    Result: IdRow,
    execute: ({ ref, projectId }) => sql`
      SELECT r.memory_entry_id AS id FROM memory_entry_refs r JOIN memory_entries n ON n.id = r.memory_entry_id
      WHERE r.ref = ${ref} AND n.project_id = ${projectId} ORDER BY n.seq DESC LIMIT 1`,
  });
  const lastInSession = SqlSchema.findOneOption({
    Request: Schema.String,
    Result: IdRow,
    execute: (sessionId) =>
      sql`SELECT id FROM memory_entries WHERE session_id = ${sessionId} ORDER BY seq DESC LIMIT 1`,
  });
  const lastUser = SqlSchema.findOneOption({
    Request: Schema.String,
    Result: IdRow,
    execute: (sessionId) => sql`SELECT id FROM memory_entries WHERE session_id = ${sessionId}
      AND kind = 'user' ORDER BY seq DESC LIMIT 1`,
  });
  // Only an answer in the exchange still open: after a user message nothing has answered yet.
  const answerInOpenExchange = SqlSchema.findOneOption({
    Request: Schema.String,
    Result: IdRow,
    execute: (sessionId) => sql`
      SELECT id FROM memory_entries WHERE session_id = ${sessionId} AND kind = 'assistant'
      AND seq > coalesce((SELECT max(seq) FROM memory_entries
        WHERE session_id = ${sessionId} AND kind = 'user'), 0)
      ORDER BY seq DESC LIMIT 1`,
  });
  const callEntry = SqlSchema.findOneOption({
    Request: Schema.Struct({ sessionId: Schema.String, toolCallId: Schema.String }),
    Result: Schema.Struct({ id: Schema.String, tool_name: Schema.NullOr(Schema.String) }),
    execute: ({ sessionId, toolCallId }) => sql`
      SELECT id, json_extract(detail, '$.toolName') AS tool_name FROM memory_entries
      WHERE session_id = ${sessionId} AND kind = 'tool_call'
      AND json_extract(detail, '$.toolCallId') = ${toolCallId} ORDER BY seq LIMIT 1`,
  });
  const alreadyImported = SqlSchema.findAll({
    Request: Schema.Struct({
      source: Schema.String,
      externalIds: Schema.fromJsonString(Schema.Array(Schema.String)),
    }),
    Result: Schema.Struct({ externalId: Schema.String }),
    execute: ({ source, externalIds }) => sql`
      SELECT imported.external_id AS "externalId" FROM imported_memory_entries imported
      WHERE imported.source = ${source}
        AND imported.external_id IN (SELECT value FROM json_each(${externalIds}))`,
  });

  /** An memory link between two memory entries; none while an end is unknown (nothing before it, a call unseen). */
  const link = (fromId: string | null, toId: string | null, kind: MemoryLinkKind, at: string) =>
    Option.match(Option.all([Option.fromNullishOr(fromId), Option.fromNullishOr(toId)]), {
      onNone: () => Effect.void,
      onSome: ([from, to]) =>
        Effect.asVoid(sql`INSERT INTO memory_links
          VALUES (${from}, ${to}, ${kind}, 'structure', ${memoryLinkWeights[kind]}, ${at})
          ON CONFLICT DO NOTHING`),
    });

  /**
   * Writes one conversation as memory entries, keeping the times the other tool recorded, and gives how many
   * it wrote. This is the bulk path on purpose: `MemoryEntries.append` stamps the present and opens a
   * transaction per memory entry, which is right for a live run and wrong for a transcript of thousands of
   * lines.
   */
  const write = (migration: Migration) =>
    Effect.gen(function* () {
      const { source, projectId, sessionId } = migration;
      // Resuming mid-transcript (a later pass, or the next piece of a long one) must continue the
      // exchange it stopped in, so the state comes from the session rather than from this batch.
      const previousId = yield* Ref.make(yield* idOf(lastInSession(sessionId)));
      /** The user memory entry of the open exchange, and the answer it has so far. */
      const openExchange = yield* Ref.make({
        user: yield* idOf(lastUser(sessionId)),
        assistant: yield* idOf(answerInOpenExchange(sessionId)),
      });
      const written = yield* Ref.make(0);
      // Lines this batch writes join the set too, so a line repeated within the batch is written once.
      const imported = yield* Ref.make(
        HashSet.fromIterable(
          Iterable.map(
            yield* alreadyImported({
              source,
              externalIds: migration.items.flatMap((item) =>
                Match.valueTags(item, {
                  session: () => [],
                  ignored: () => [],
                  message: (item) => [item.externalId],
                  tool_call: (item) => [item.externalId],
                  tool_result: (item) => [item.externalId],
                }),
              ),
            }),
            (row) => row.externalId,
          ),
        ),
      );

      const append = Effect.fnUntraced(function* (
        kind: MemoryEntryKind,
        text: string,
        at: string,
        externalId: string | null,
        detail: MemoryEntryDetail,
      ) {
        const id = yield* crypto.uuidV4();
        // A user statement opens its own run, and what answers it joins that run. `history.ts` groups
        // a transcript by run id, so this is what makes a migrated conversation render as runs.
        const runId =
          kind === "user"
            ? `imported:${id}`
            : `imported:${(yield* Ref.get(openExchange)).user ?? sessionId}`;
        const [inserted] = yield* sql`INSERT INTO memory_entries ${sql.insert({
          id,
          project_id: projectId,
          session_id: sessionId,
          run_id: runId,
          kind,
          text,
          detail: yield* encodeDetail({ ...detail, importedFrom: source }),
          created_at: at,
        })} RETURNING seq`;
        const { seq } = yield* decodeInsertedSeq(inserted);
        yield* Effect.when(
          sql`INSERT INTO suppressed_memory_entries (memory_entry_seq, version, reason)
            VALUES (${seq}, ${memoryRepairVersion}, 'memory_tool_echo')
            ON CONFLICT DO NOTHING`,
          Effect.succeed(
            (kind === "tool_call" || kind === "tool_result") &&
              isSuppressedMemoryTool(detail.toolName),
          ),
        );
        yield* link(yield* Ref.getAndSet(previousId, id), id, "next", at);
        // An empty answer is not a statement; interpreting it would cost a model call for nothing.
        if (migration.interpret && HashSet.has(interpretedKinds, kind) && hasStatementText(text))
          yield* sql`INSERT INTO interpret_jobs (memory_entry_id, status, updated_at)
            VALUES (${id}, 'pending', ${at})`;
        yield* Effect.when(
          sql`INSERT INTO imported_memory_entries (source, external_id, memory_entry_id)
            VALUES (${source}, ${externalId}, ${id}) ON CONFLICT DO NOTHING`,
          Effect.succeed(externalId !== null),
        );
        yield* Ref.update(written, Num.increment);
        return id;
      });

      /**
       * The assistant statement a tool call belongs to. When the assistant called a tool without saying
       * anything, there is no statement to hang the call on, so an empty one stands in — the same
       * memory entry the live recorder writes in that case, so both look alike to `trace_evidence`.
       */
      const assistantFor = Effect.fnUntraced(function* (at: string) {
        const open = yield* Ref.get(openExchange);
        if (isTruthy(open.assistant)) return open.assistant;
        const id = yield* append("assistant", "", at, null, {});
        yield* link(id, open.user, "reply", at);
        yield* Ref.set(openExchange, { user: open.user, assistant: id });
        return id;
      });

      /** Writes an item unless its line already became a memory entry, so rereading a transcript is free. */
      const once = <E, R>(externalId: string, writeItem: Effect.Effect<void, E, R>) =>
        Effect.flatMap(Ref.get(imported), (known) =>
          HashSet.has(known, externalId)
            ? Effect.void
            : Effect.andThen(writeItem, Ref.update(imported, HashSet.add(externalId))),
        );

      yield* Effect.forEach(
        migration.items,
        (item) =>
          Match.valueTags(item, {
            session: () => Effect.void,
            ignored: () => Effect.void,
            message: (item) =>
              once(
                item.externalId,
                Effect.gen(function* () {
                  const id = yield* append(item.role, item.text, item.at, item.externalId, {});
                  const { user } = yield* Ref.get(openExchange);
                  yield* item.role === "user"
                    ? Ref.set(openExchange, { user: id, assistant: null })
                    : Effect.andThen(
                        link(id, user, "reply", item.at),
                        Ref.set(openExchange, { user, assistant: id }),
                      );
                }),
              ),
            tool_call: (item) =>
              once(
                item.externalId,
                Effect.gen(function* () {
                  const calledBy = yield* assistantFor(item.at);
                  const id = yield* append("tool_call", item.text, item.at, item.externalId, {
                    toolName: item.toolName,
                    toolCallId: item.toolCallId,
                  });
                  yield* link(calledBy, id, "calls", item.at);
                  yield* Effect.forEach(
                    EffectArray.dedupe(item.refs),
                    (ref) =>
                      Effect.gen(function* () {
                        const earlier = yield* idOf(latestWithRef({ ref, projectId }));
                        yield* sql`INSERT INTO memory_entry_refs VALUES (${id}, ${ref}) ON CONFLICT DO NOTHING`;
                        yield* link(id, earlier, "touches", item.at);
                      }),
                    { discard: true, concurrency: 1 },
                  );
                }),
              ),
            tool_result: (item) =>
              once(
                item.externalId,
                Effect.gen(function* () {
                  const called = Option.getOrNull(
                    yield* callEntry({ sessionId, toolCallId: item.toolCallId }),
                  );
                  const id = yield* append("tool_result", item.text, item.at, item.externalId, {
                    toolName: called?.tool_name ?? undefined,
                    toolCallId: item.toolCallId,
                    ok: item.ok,
                  });
                  yield* link(called?.id ?? null, id, "returns", item.at);
                }),
              ),
          }),
        { discard: true, concurrency: 1 },
      );
      return yield* Ref.get(written);
    }).pipe(
      sql.withTransaction,
      Effect.mapError((cause) => BulkWriteFailed.make({ cause })),
    );

  return { write };
});

/**
 * Writes a migrated conversation straight into the memory entry tables. Memory entries stay immutable evidence and
 * get the same structural memory links live ones do; only the clock differs.
 */
export class BulkMemoryEntries extends Context.Service<
  BulkMemoryEntries,
  Effect.Success<typeof make>
>()("memory-agent/conversation-imports/bulk/BulkMemoryEntries") {
  static readonly layer = Layer.effect(BulkMemoryEntries, make).pipe(
    Layer.provide(NodeCrypto.layer),
  );
}
