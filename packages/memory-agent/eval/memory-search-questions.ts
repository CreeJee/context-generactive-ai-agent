import {
  Array as Arr,
  Duration,
  Effect,
  Layer,
  MutableHashMap,
  Number as Num,
  Option,
} from "effect";
import { Embedder, EmbedderRuntime, EmbeddingError } from "../src/memory/embedding/embedder.ts";
import { Indexer } from "../src/memory/embedding/indexer.ts";
import { localModel } from "../src/memory/embedding/models.ts";
import { MemoryEntries } from "../src/memory/entries.ts";
import { MemorySearch } from "../src/memory/search.ts";
import { Sessions } from "../src/sessions/sessions.ts";
import {
  decisionQuestions,
  decisionSessions,
  type SampleQuestion,
  type SampleStatement,
} from "./memory-search-samples.ts";
import { technicalQuestions, technicalSessions } from "./memory-search-technical.ts";

/** Conversations to record, and the queries that should find a statement of theirs. */
export interface MemorySearchSet {
  readonly name: string;
  readonly sessions: readonly (readonly SampleStatement[])[];
  readonly queries: readonly SampleQuestion[];
}

export const memorySearchSets: readonly MemorySearchSet[] = [
  { name: "decisions", sessions: decisionSessions, queries: decisionQuestions },
  { name: "technical", sessions: technicalSessions, queries: technicalQuestions },
];

/** Leaves the text rankings to answer alone. */
export const noEmbedder = Layer.succeed(Embedder, {
  identity: "none",
  dimensions: localModel.dimensions,
  embed: () => Effect.fail(EmbeddingError.make({ cause: "disabled" })),
  runtime: () => EmbedderRuntime.other(),
});

type StatementKeys = MutableHashMap.MutableHashMap<string, string>;

/** Records the conversations, each as a session. Gives each statement's key by the memory entry that holds it. */
export const recordSessions = Effect.fn("eval.recordSessions")(function* ({
  projectId,
  sessions,
}: {
  readonly projectId: string;
  readonly sessions: MemorySearchSet["sessions"];
}) {
  const memoryEntries = yield* MemoryEntries;
  const recorded = yield* Effect.forEach(
    sessions,
    Effect.fnUntraced(function* (statements) {
      const session = yield* (yield* Sessions).create(projectId);
      return yield* Effect.forEach(
        statements,
        (statement) =>
          Effect.map(
            memoryEntries.append({
              projectId,
              sessionId: session.id,
              kind: statement.kind ?? "user",
              text: statement.text,
            }),
            (memoryEntry) => [memoryEntry.id, statement.key] as const,
          ),
        { concurrency: 1 },
      );
    }),
    { concurrency: 1 },
  );
  return MutableHashMap.fromIterable(recorded.flat()) satisfies StatementKeys;
});

/** Fills the lexical and the vector index. Gives how many milliseconds it took. */
export const indexRecorded = Effect.gen(function* () {
  const indexer = yield* Indexer;
  const [took] = yield* Effect.timed(
    Effect.ignore(indexer.lexicalAll()).pipe(Effect.andThen(Effect.ignore(indexer.indexAll()))),
  );
  return Math.round(Duration.toMillis(took));
});

/** Asks a set's queries one at a time. */
export const askQueries = Effect.fn("eval.askQueries")(function* ({
  projectId,
  keys,
  queries,
}: {
  readonly projectId: string;
  readonly keys: StatementKeys;
  readonly queries: MemorySearchSet["queries"];
}) {
  const search = yield* MemorySearch;
  return yield* Effect.forEach(
    queries,
    Effect.fnUntraced(function* ({ query, expected }) {
      const [took, result] = yield* Effect.timed(search.find({ query, projectId, limit: 10 }));
      const found = result.matches.map((match) =>
        Option.getOrUndefined(MutableHashMap.get(keys, match.id)),
      );
      return {
        query,
        first: found[0],
        /** Where the expected statement ranked, from 0; -1 when it was not found. */
        rank: found.indexOf(expected),
        elapsedMs: Duration.toMillis(took),
        degraded: result.degraded,
        /** -1 when the search did not report it. */
        unindexed: result.coverage?.unindexed ?? -1,
      };
    }),
    { concurrency: 1 },
  );
});

type AskedQuery = Effect.Success<ReturnType<typeof askQueries>>[number];

const missLine = ({ query, first, rank, degraded }: AskedQuery) =>
  `${query} → ${rank < 0 ? "없음" : `${rank + 1}위`} (1위 ${first ?? "-"}${
    degraded.length > 0 ? `, degraded ${degraded.join(",")}` : ""
  })`;

/** How well and how fast the queries were answered. */
export const scoreAnswers = (asked: readonly AskedQuery[]) => {
  const ranks = asked.map(({ rank }) => rank);
  const within = (limit: number) => Arr.countBy(ranks, (rank) => rank >= 0 && rank < limit);
  const reciprocal = ranks
    .filter((rank) => rank >= 0)
    .reduce((sum, rank) => sum + 1 / (rank + 1), 0);
  const elapsed = asked.map(({ elapsedMs }) => elapsedMs);
  return {
    total: asked.length,
    top1: within(1),
    top3: within(3),
    top5: within(5),
    mrr: (reciprocal / asked.length).toFixed(3),
    msPerQuery: Num.sumAll(elapsed) / asked.length,
    maxQueryMs: Math.round(Arr.reduce(elapsed, 0, Num.max)),
    misses: asked.filter(({ rank }) => rank !== 0).map(missLine),
  };
};
