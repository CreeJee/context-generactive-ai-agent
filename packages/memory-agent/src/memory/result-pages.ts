import * as Num from "effect/Number";
import { Array as Arr, Effect, Iterable, Option, Ref, Schema, Stream } from "effect";
import { SqlClient } from "effect/sql";
import type { EvidencePage } from "./entries.ts";

const ResultPageReadReason = Schema.TaggedUnion({
  ReadFailed: { cause: Schema.Defect() },
  Changed: {},
});

export class ResultPageReadFailed extends Schema.TaggedError<
  ResultPageReadFailed,
  { readonly brand: unique symbol }
>()("ResultPageReadFailed", { reason: ResultPageReadReason }) {}

const Metadata = Schema.Struct({ size: Schema.Finite });
const Block = Schema.Struct({ bytes: Schema.Uint8Array });
const blockBytes = 64 * 1024;
interface Checkpoint {
  readonly byte: number;
  readonly offset: number;
}
interface TextIndex {
  readonly size: number;
  readonly length: number;
  readonly points: readonly Checkpoint[];
}
interface Cache {
  /** Moves on at every invalidation, so a read that spanned one fails as changed. */
  readonly generation: number;
  /** Oldest first. */
  readonly indexes: ReadonlyArray<readonly [string, TextIndex]>;
}

/**
 * Where the block starting at `byte` ends: `blockBytes` on, and then past the rest of the UTF-8
 * scalar there, so the next block always starts at a scalar boundary.
 */
const blockEnd = (bytes: Uint8Array, byte: number) => {
  const cut = Math.min(byte + blockBytes, bytes.length);
  const continuation = bytes.subarray(cut).findIndex((value) => (value & 0xc0) !== 0x80);
  return continuation === -1 ? bytes.length : cut + continuation;
};

/** The checkpoints of blocks of `byte`-long UTF-8 parts whose text is `length` UTF-16 units long. */
const checkpoints = (blocks: ReadonlyArray<{ readonly byte: number; readonly length: number }>) => {
  const offsets = Arr.scan(blocks, 0, (offset, block) => offset + block.length);
  return {
    length: Arr.lastNonEmpty(offsets),
    points: Arr.zipWith(blocks, offsets, ({ byte }, offset) => ({ byte, offset })),
  };
};

/** The index of `text` as stored, in the blocks a read of it would take. */
const indexText = (text: string): TextIndex => {
  const bytes = new TextEncoder().encode(text);
  const decoder = new TextDecoder();
  const blocks = Arr.unfold(0, (byte) =>
    Option.map(
      Option.liftPredicate(byte, (from) => from < bytes.length),
      (from) => {
        const end = blockEnd(bytes, from);
        return [
          { byte: from, length: decoder.decode(bytes.subarray(from, end)).length },
          end,
        ] as const;
      },
    ),
  );
  return { size: bytes.length, ...checkpoints(blocks) };
};

/** What a search of a tool result found (`createResultPageReader`'s `search`). */
export interface ResultSearchPage {
  readonly id: string;
  readonly kind: "tool_result";
  readonly query: string;
  /** Each match's line, or the part of a long line around it, from `offset`. */
  readonly matches: ReadonlyArray<{ readonly offset: number; readonly text: string }>;
  /** Where to search on from for more matches; null when there are none. */
  readonly nextOffset: number | null;
  readonly length: number;
}

/** Matches a search shows at once. */
const searchMatches = 20;
/** The most of a long line a match shows, in characters. */
const matchCharacters = 300;

/** `query` matched as written, case aside. */
const literalPattern = (query: string) =>
  new RegExp(query.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"), "giu");

/** The line of `text` around the match at `at`, cut around the match when it is long. */
const matchLine = (text: string, at: number, length: number) => {
  const lineStart = at === 0 ? 0 : text.lastIndexOf("\n", at - 1) + 1;
  const lineEnd = text.indexOf("\n", at);
  const from = Math.max(lineStart, at - matchCharacters / 2);
  const to = Math.min(lineEnd === -1 ? text.length : lineEnd, at + length + matchCharacters / 2);
  return { offset: from, text: text.slice(from, to) };
};

/**
 * Append-only memory entry text. Cache IDs are strings; no schema migration or persisted copy is needed.
 * Only bounded BLOB slices cross into JavaScript.
 */
export const createResultPageReader = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const failed = <C>(cause: C) =>
    ResultPageReadFailed.make({ reason: ResultPageReadReason.cases.ReadFailed.make({ cause }) });
  /**
   * The sessions whose results `sessionId` reads: its own tree, the top-level session and its
   * subagents' sessions. A subagent reads what its parent read, and the parent what it delegated.
   */
  const tree = (sessionId: string) => sql`SELECT t.id FROM sessions s JOIN sessions t
    ON t.id = coalesce(s.parent_session_id, s.id)
      OR t.parent_session_id = coalesce(s.parent_session_id, s.id)
    WHERE s.id = ${sessionId}`;
  const metadata = (id: string, projectId: string, sessionId: string) =>
    sql`SELECT length(CAST(text AS BLOB)) AS size FROM memory_entries
      WHERE id = ${id} AND kind = 'tool_result' AND project_id = ${projectId}
        AND session_id IN (${tree(sessionId)})`.pipe(Effect.mapError(failed));
  const block = (start: number, length: number, id: string, projectId: string, sessionId: string) =>
    sql`SELECT substr(CAST(text AS BLOB), ${start}, ${length}) AS bytes FROM memory_entries
      WHERE id = ${id} AND kind = 'tool_result' AND project_id = ${projectId}
        AND session_id IN (${tree(sessionId)})`.pipe(Effect.mapError(failed));
  const cache = yield* Ref.make<Cache>({ generation: 0, indexes: [] });
  /** Caches the index; past 32 entries, the earliest cached go first. */
  const withIndex = (state: Cache, id: string, index: TextIndex): Cache => ({
    ...state,
    indexes: [...state.indexes.filter(([cached]) => cached !== id), [id, index] as const].slice(
      -32,
    ),
  });
  const changed = () =>
    ResultPageReadFailed.make({ reason: ResultPageReadReason.cases.Changed.make({}) });
  const read = Effect.fnUntraced(function* (
    id: string,
    projectId: string,
    sessionId: string,
    byte: number,
    size: number,
  ) {
    const [row] = yield* block(
      byte + 1,
      Math.min(blockBytes + 4, size - byte),
      id,
      projectId,
      sessionId,
    );
    if (row === undefined) return Option.none();
    const { bytes } = yield* Schema.decodeUnknownEffect(Block)(row).pipe(
      Effect.mapError((cause) =>
        ResultPageReadFailed.make({
          reason: ResultPageReadReason.cases.ReadFailed.make({ cause }),
        }),
      ),
    );
    const end = blockEnd(bytes, 0);
    const text = yield* Effect.try({
      try: () =>
        new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes.subarray(0, end)),
      catch: (cause) =>
        ResultPageReadFailed.make({
          reason: ResultPageReadReason.cases.ReadFailed.make({ cause }),
        }),
    });
    return Option.some({ byte, text, bytes: end });
  });
  /**
   * The blocks from `from` to the end, in order. A block of a memory entry that went away is None, and the
   * last one read.
   */
  const blocksFrom = (
    id: string,
    projectId: string,
    sessionId: string,
    from: number,
    size: number,
  ) =>
    from >= size
      ? Stream.empty
      : Stream.paginate(from, (byte) =>
          Effect.map(
            read(id, projectId, sessionId, byte, size),
            (part) =>
              [
                Arr.of(part),
                Option.flatMap(part, ({ bytes }) =>
                  Option.liftPredicate(byte + bytes, (next) => next < size),
                ),
              ] as const,
          ),
        );
  /** Reads the memory entry's text through once to index it; null when the memory entry went away. */
  const indexOf = Effect.fnUntraced(function* (
    id: string,
    projectId: string,
    sessionId: string,
    size: number,
    started: number,
  ) {
    // Only each block's length stays; its text goes as soon as it was measured.
    const parts = Option.all(
      yield* blocksFrom(id, projectId, sessionId, 0, size).pipe(
        Stream.map(Option.map(({ byte, text }) => ({ byte, length: text.length }))),
        Stream.tap(() => Effect.yieldNow),
        Stream.runCollect,
      ),
    );
    if (Option.isNone(parts)) return null;
    const built: TextIndex = { size, ...checkpoints(parts.value) };
    // Cached only when nothing changed meanwhile, checked and cached in one step.
    const unchanged = yield* Ref.modify(cache, (state) =>
      state.generation === started ? [true, withIndex(state, id, built)] : [false, state],
    );
    yield* Effect.when(Effect.fail(changed()), Effect.succeed(!unchanged));
    return built;
  });
  const readPage = Effect.fn("MemoryEntries.readToolResultPage")(function* (
    id: string,
    projectId: string,
    sessionId: string,
    offset: number,
  ): Effect.fn.Return<EvidencePage | null, ResultPageReadFailed> {
    const { generation: started, indexes } = yield* Ref.get(cache);
    // Authorization happens before text retrieval, including for cached indexes and deleted memory entries.
    const [row] = yield* metadata(id, projectId, sessionId);
    if (row === undefined) return null;
    const { size } = yield* Schema.decodeUnknownEffect(Metadata)(row).pipe(
      Effect.mapError((cause) =>
        ResultPageReadFailed.make({
          reason: ResultPageReadReason.cases.ReadFailed.make({ cause }),
        }),
      ),
    );
    const cached = indexes.find(([cachedId]) => cachedId === id)?.[1];
    const index =
      cached?.size === size ? cached : yield* indexOf(id, projectId, sessionId, size, started);
    if (index === null) return null;
    const start = Num.clamp(Math.trunc(offset), { minimum: 0, maximum: index.length });
    // Offsets only grow, so the last checkpoint at or before the start is the nearest.
    const point = Option.getOrElse(
      Arr.findLast(index.points, (candidate) => candidate.offset <= start),
      (): Checkpoint => ({ byte: 0, offset: 0 }),
    );
    const begin = start - point.offset;
    // Blocks are read until they hold the page.
    const pageText = Option.flatten(
      yield* blocksFrom(id, projectId, sessionId, point.byte, size).pipe(
        Stream.scan(
          () => Option.some(""),
          (text, part) => Option.zipWith(text, part, (text, { text: more }) => text + more),
        ),
        Stream.takeUntil((text) =>
          Option.match(text, { onNone: () => true, onSome: (text) => text.length >= begin + 4000 }),
        ),
        Stream.runLast,
      ),
    );
    if (Option.isNone(pageText)) return null;
    const text = pageText.value;
    const cut = Math.min(begin + 4000, text.length);
    const last = text.charCodeAt(cut - 1);
    // A page that would end between the halves of a pair stops before it, unless that leaves it empty.
    const end =
      start + cut - begin < index.length && cut - begin > 1 && last >= 0xd800 && last <= 0xdbff
        ? cut - 1
        : cut;
    yield* Effect.when(
      Effect.fail(changed()),
      Effect.map(Ref.get(cache), (state) => state.generation !== started),
    );
    return {
      id,
      kind: "tool_result",
      text: text.slice(begin, end),
      offset: start,
      nextOffset: start + end - begin < index.length ? start + end - begin : null,
      length: index.length,
    };
  });
  /**
   * Where `query` occurs in the text, case aside, from `offset` on: the first
   * {@link searchMatches}, each the part of its line around it from the offset a page read starts
   * at. Null when the memory entry is not there.
   */
  const search = Effect.fn("MemoryEntries.searchToolResult")(function* (
    id: string,
    projectId: string,
    sessionId: string,
    query: string,
    offset: number,
  ): Effect.fn.Return<ResultSearchPage | null, ResultPageReadFailed> {
    const [row] = yield* metadata(id, projectId, sessionId);
    if (row === undefined) return null;
    const { size } = yield* Schema.decodeUnknownEffect(Metadata)(row).pipe(Effect.mapError(failed));
    const blocks = Option.all(
      yield* blocksFrom(id, projectId, sessionId, 0, size).pipe(Stream.runCollect),
    );
    if (Option.isNone(blocks)) return null;
    const text = blocks.value.map((block) => block.text).join("");
    const start = Num.clamp(Math.trunc(offset), { minimum: 0, maximum: text.length });
    const found = Arr.fromIterable(
      Iterable.take(
        Iterable.map(
          text.slice(start).matchAll(literalPattern(query)),
          (match) => start + match.index,
        ),
        searchMatches + 1,
      ),
    );
    const shown = Arr.take(found, searchMatches);
    return {
      id,
      kind: "tool_result",
      query,
      matches: Arr.dedupeWith(
        shown.map((at) => matchLine(text, at, query.length)),
        (left, right) => left.offset === right.offset,
      ),
      nextOffset:
        found.length > searchMatches
          ? Option.getOrNull(Option.map(Arr.last(shown), Num.increment))
          : null,
      length: text.length,
    };
  });
  return {
    read: readPage,
    search,
    invalidate: Ref.update(cache, (state) => ({ generation: state.generation + 1, indexes: [] })),
    /**
     * Saving already has the complete redacted string. Index it here, before any page is asked for.
     * Memory entry text does not change, so a memory entry indexed already is not indexed again.
     */
    remember: (id: string, text: string) =>
      Ref.update(cache, (state) =>
        state.indexes.some(([cached]) => cached === id)
          ? state
          : withIndex(state, id, indexText(text)),
      ),
  };
});
