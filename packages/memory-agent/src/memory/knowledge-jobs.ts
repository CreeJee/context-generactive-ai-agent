import {
  Array as Arr,
  Cause,
  Context,
  DateTime,
  Duration,
  Effect,
  Exit,
  FiberMap,
  HashMap,
  Iterable,
  Layer,
  MutableHashMap,
  MutableHashSet,
  Number as Num,
  Option,
  Ref,
  Result,
  Schema,
  Stream,
} from "effect";
import { SecureRandom } from "effect/crypto";
import { SqlClient, SqlSchema } from "effect/sql";
import {
  type KnowledgeJobFailure,
  KnowledgeTrackingState,
  type ProjectKnowledgeCoverage,
  type ProjectKnowledgeJobsView,
  type WikiCompileAdded,
  WikiCompileState,
} from "../api/app-api/projects.ts";
import { singleAnswerParts } from "../model/single-call.ts";
import { ActiveProvider } from "../providers/active-provider.ts";
import { AuthConnectionState, type ModelSelection } from "../providers/contracts.ts";
import {
  type Adr,
  AdrStatus,
  type DomainRule,
  type GlossaryEntry,
  type KnowledgeArticle,
  RejectedAlternative,
} from "../wiki/contracts.ts";
import { domainLayerImpurity, knowledgeLayerImpurity, Wiki } from "../wiki/wiki.ts";
import { Embedder } from "./embedding/embedder.ts";
import { Indexer } from "./embedding/indexer.ts";
import { Interpreter } from "./interpret.ts";
import { memoryPrompts } from "./prompts.ts";
import { embeddedKindFilter, meaningfulNodeFilter } from "./quality.ts";

const trackingIndexBatchPasses = 20;
const trackingLexicalBudget = 128;
const trackingVectorBudget = 64;
const maxTopicClusters = 8;
const maxFallbackClusters = 6;
const maxNodesPerCluster = 12;
const maxCuratedClusterNodes = 20;
const maxNodeTextChars = 1_500;
const failuresInARow = 2;
const distillSilenceLimit = Duration.seconds(90);

const encodePromptJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

const filterMapNonEmpty = (items: ReadonlyArray<string>, transform: (item: string) => string) =>
  Arr.dedupe(
    Arr.filterMap(items, (item) => {
      const next = transform(item);
      return next.length > 0 ? Result.succeed(next) : Result.failVoid;
    }),
  );

const DistilledPage = Schema.Struct({
  slug: Schema.String,
  title: Schema.String,
  summary: Schema.String,
  nodeId: Schema.String,
  quote: Schema.optional(Schema.String),
});
const DistilledRule = Schema.Struct({
  slug: Schema.String,
  ruleId: Schema.String,
  body: Schema.String,
  nodeId: Schema.String,
  quote: Schema.optional(Schema.String),
});
const DistilledKnowledge = Schema.Struct({
  slug: Schema.String,
  title: Schema.String,
  summary: Schema.String,
  body: Schema.String,
  /** "enduring" for reusable knowledge; anything else is the record of one event and is left out. */
  nature: Schema.optional(Schema.String),
  relatedDomainSlugs: Schema.optional(Schema.Array(Schema.String)),
  nodeId: Schema.String,
  quote: Schema.optional(Schema.String),
});
const DistilledAdr = Schema.Struct({
  adrId: Schema.String,
  title: Schema.String,
  problem: Schema.String,
  decision: Schema.String,
  rejectedAlternatives: Schema.optional(Schema.Array(RejectedAlternative)),
  invariants: Schema.optional(Schema.Array(Schema.String)),
  relatedDomainSlugs: Schema.optional(Schema.Array(Schema.String)),
  modulePaths: Schema.optional(Schema.Array(Schema.String)),
  nodeId: Schema.optional(Schema.String),
  quote: Schema.optional(Schema.String),
});
const DistilledGlossary = Schema.Struct({
  domainTerm: Schema.String,
  codeTerm: Schema.String,
  meaning: Schema.String,
  forbiddenSynonyms: Schema.optional(Schema.Array(Schema.String)),
  nodeId: Schema.String,
  quote: Schema.optional(Schema.String),
});

const DistilledPayload = Schema.Struct({
  domainPages: Schema.optional(Schema.Array(Schema.Unknown)),
  domainRules: Schema.optional(Schema.Array(Schema.Unknown)),
  knowledgeArticles: Schema.optional(Schema.Array(Schema.Unknown)),
  adrs: Schema.optional(Schema.Array(Schema.Unknown)),
  glossary: Schema.optional(Schema.Array(Schema.Unknown)),
});

const decodePayload = Schema.decodeUnknownOption(Schema.fromJsonString(DistilledPayload));
const decodePage = Schema.decodeUnknownOption(DistilledPage);
const decodeRule = Schema.decodeUnknownOption(DistilledRule);
const decodeKnowledge = Schema.decodeUnknownOption(DistilledKnowledge);
const decodeAdr = Schema.decodeUnknownOption(DistilledAdr);
const decodeGlossary = Schema.decodeUnknownOption(DistilledGlossary);

const CountRow = Schema.Struct({ count: Schema.Finite });
const ClusterNodeRow = Schema.Struct({
  id: Schema.String,
  kind: Schema.String,
  session_id: Schema.NullOr(Schema.String),
  created_at: Schema.String,
  text: Schema.String,
});
const TopTopicRow = Schema.Struct({
  id: Schema.String,
  label: Schema.String,
  linked_count: Schema.Int,
});

interface EvidenceCluster {
  readonly label: string;
  readonly nodes: ReadonlyArray<typeof ClusterNodeRow.Type>;
}

interface ProjectJobState {
  readonly tracking: KnowledgeTrackingState;
  readonly wikiCompilation: WikiCompileState;
}

const idleState: ProjectJobState = {
  tracking: KnowledgeTrackingState.cases.idle.make({}),
  wikiCompilation: WikiCompileState.cases.idle.make({}),
};

const emptyAdded: WikiCompileAdded = {
  domainPages: 0,
  domainRules: 0,
  knowledgeArticles: 0,
  adrs: 0,
  glossaryTerms: 0,
};

const normalizeSlug = (raw: string): string =>
  raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .slice(0, 64);

const normalizeKey = (raw: string): string => raw.trim().slice(0, 80);

const verifiedQuote = (raw: string | undefined, fallbackText: string): string => {
  const cleaned = (raw ?? "").replace(/\s+/gu, " ").trim().slice(0, 200);
  if (cleaned.length > 0) return cleaned;
  return fallbackText.replace(/\s+/gu, " ").trim().slice(0, 160);
};

class KnowledgeJobError extends Schema.TaggedError<
  KnowledgeJobError,
  { readonly brand: unique symbol }
>()("KnowledgeJobError", {
  reason: Schema.Literals([
    "storage",
    "embedding",
    "model_unavailable",
    "model_unreachable",
    "internal",
  ]),
}) {}

/** The Overlay ids of wiki compilation proposals; a Goal's Overlay is named by its Goal instance. */
const proposalPrefix = "wiki-distill:";

/**
 * Whether a person said it. A rule, a page, a term or an ADR stands only on that: a note or a plan
 * is an agent's writing, and it cannot make itself the product's rule.
 */
const saidByUser = (node: { readonly kind: string }) => node.kind === "user";

const notSupersededSql = `NOT EXISTS (
  SELECT 1 FROM interpretations i
  WHERE i.target_id = n.id AND i.status = 'applied' AND i.kind IN ('corrects', 'retracts')
)`;

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const interpreter = yield* Interpreter;
  const indexer = yield* Indexer;
  const embedder = yield* Embedder;
  const wiki = yield* Wiki;
  const active = yield* ActiveProvider;
  const crypto = yield* SecureRandom.SecureRandom;
  const states = yield* Ref.make(HashMap.empty<string, ProjectJobState>());
  const trackingFibers = yield* FiberMap.make<string>();
  const wikiFibers = yield* FiberMap.make<string>();
  const nowIso = Effect.map(DateTime.now, DateTime.formatIso);
  const meaningful = sql.literal(meaningfulNodeFilter);
  const embeddedKind = sql.literal(embeddedKindFilter);
  const notSuperseded = sql.literal(notSupersededSql);

  const getState = (projectId: string) =>
    Effect.map(Ref.get(states), (map) =>
      Option.getOrElse(HashMap.get(map, projectId), () => idleState),
    );

  const updateState = (projectId: string, fn: (current: ProjectJobState) => ProjectJobState) =>
    Ref.update(states, (map) => {
      const current = Option.getOrElse(HashMap.get(map, projectId), () => idleState);
      return HashMap.set(map, projectId, fn(current));
    });

  const updateTracking = (
    projectId: string,
    fn: (current: KnowledgeTrackingState) => KnowledgeTrackingState,
  ) => updateState(projectId, (current) => ({ ...current, tracking: fn(current.tracking) }));

  const updateWikiState = (
    projectId: string,
    fn: (current: WikiCompileState) => WikiCompileState,
  ) =>
    updateState(projectId, (current) => ({
      ...current,
      wikiCompilation: fn(current.wikiCompilation),
    }));

  const countUnembedded = SqlSchema.findOne({
    Request: Schema.Struct({ projectId: Schema.String, embedder: Schema.String }),
    Result: CountRow,
    execute: ({ projectId, embedder: identity }) => sql`
      SELECT count(*) AS count FROM nodes n
      LEFT JOIN node_vectors v ON v.node_seq = n.seq AND v.embedder = ${identity}
      WHERE n.project_id = ${projectId} AND v.node_seq IS NULL
        AND ${meaningful} AND ${embeddedKind}`,
  });

  const curatedClusterRows = SqlSchema.findAll({
    Request: Schema.String,
    Result: ClusterNodeRow,
    execute: (projectId) => sql`
      SELECT n.id, n.kind, n.session_id, n.created_at, n.text
      FROM nodes n
      WHERE n.project_id = ${projectId}
        AND ${meaningful}
        AND ${notSuperseded}
        AND (
          n.kind IN ('note', 'plan')
          OR (
            n.kind = 'user'
            AND EXISTS (
              SELECT 1 FROM interpretations i
              WHERE i.node_id = n.id AND i.status = 'applied' AND i.kind IN ('corrects', 'retracts')
            )
          )
        )
      ORDER BY n.seq DESC
      LIMIT ${maxCuratedClusterNodes}`,
  });

  const topTopicsRows = SqlSchema.findAll({
    Request: Schema.String,
    Result: TopTopicRow,
    execute: (projectId) => sql`
      SELECT n.id, n.text AS label, count(e.from_id) AS linked_count
      FROM nodes n
      JOIN edges e ON e.to_id = n.id AND e.kind = 'about'
      WHERE n.project_id = ${projectId}
        AND n.kind = 'topic'
        AND ${meaningful}
      GROUP BY n.id
      HAVING count(e.from_id) >= 2
      ORDER BY linked_count DESC, n.seq DESC
      LIMIT ${maxTopicClusters}`,
  });

  const topicMemberRows = SqlSchema.findAll({
    Request: Schema.Struct({ projectId: Schema.String, topicId: Schema.String }),
    Result: ClusterNodeRow,
    execute: ({ projectId, topicId }) => sql`
      SELECT n.id, n.kind, n.session_id, n.created_at, n.text
      FROM edges e
      JOIN nodes n ON n.id = e.from_id
      WHERE e.to_id = ${topicId} AND e.kind = 'about'
        AND n.project_id = ${projectId}
        AND ${meaningful}
        AND ${notSuperseded}
        AND n.kind IN ('note', 'plan', 'user')
      ORDER BY
        CASE n.kind WHEN 'user' THEN 0 WHEN 'note' THEN 1 ELSE 2 END,
        n.seq DESC
      LIMIT ${maxNodesPerCluster}`,
  });

  const fallbackUserRows = SqlSchema.findAll({
    Request: Schema.String,
    Result: ClusterNodeRow,
    execute: (projectId) => sql`
      SELECT n.id, n.kind, n.session_id, n.created_at, n.text
      FROM nodes n
      WHERE n.project_id = ${projectId}
        AND n.kind = 'user'
        AND ${meaningful}
        AND ${notSuperseded}
        AND length(n.text) >= 30
      ORDER BY n.seq DESC
      LIMIT ${maxFallbackClusters * maxNodesPerCluster * 2}`,
  });

  const coverage = (
    projectId: string,
  ): Effect.Effect<ProjectKnowledgeCoverage, KnowledgeJobError> =>
    Effect.all(
      [
        interpreter.projectCoverage(projectId),
        Effect.map(countUnembedded({ projectId, embedder: embedder.identity }), (row) => row.count),
      ],
      { concurrency: 1 },
    ).pipe(
      Effect.mapBoth({
        onSuccess: ([inter, unembeddedNodes]) => ({
          eligibleStatements: inter.eligibleStatements,
          trackedStatements: inter.trackedStatements,
          pendingStatements: inter.pendingStatements,
          unqueuedStatements: inter.unqueuedStatements,
          failedStatements: inter.failedStatements,
          unembeddedNodes,
        }),
        onFailure: () => KnowledgeJobError.make({ reason: "storage" }),
      }),
    );

  /** The project's compilation proposals nobody decided on yet, oldest first. */
  const pendingProposals = (projectId: string) =>
    Effect.map(wiki.listOverlays(projectId), (overlays) =>
      overlays
        .filter(
          ({ goalInstanceId, status }) =>
            goalInstanceId.startsWith(proposalPrefix) &&
            (status === "draft" || status === "approved"),
        )
        .map(({ goalInstanceId, openedAt, entryCount }) => ({
          proposalId: goalInstanceId,
          openedAt,
          entryCount,
        })),
    );

  const status = (projectId: string) =>
    Effect.all(
      [
        coverage(projectId),
        getState(projectId),
        pendingProposals(projectId).pipe(
          Effect.mapError(() => KnowledgeJobError.make({ reason: "storage" })),
        ),
      ],
      { concurrency: 1 },
    ).pipe(
      Effect.map(([cov, current, wikiProposals]): ProjectKnowledgeJobsView => ({
        projectId,
        coverage: cov,
        tracking: current.tracking,
        wikiCompilation: current.wikiCompilation,
        wikiProposals,
      })),
    );

  const resolveSelection = (
    preferredRoles: ReadonlyArray<"planner" | "improvement">,
  ): Effect.Effect<
    {
      readonly selection: ModelSelection;
      readonly runtime: Effect.Success<ReturnType<typeof active.resolve>>["services"]["runtime"];
    },
    KnowledgeJobError
  > =>
    Effect.gen(function* () {
      let chosen: ModelSelection | null = null;
      for (const role of preferredRoles) {
        const candidate = yield* active
          .selectedFor(role)
          .pipe(Effect.mapError(() => KnowledgeJobError.make({ reason: "model_unavailable" })));
        if (candidate !== null) {
          chosen = candidate;
          break;
        }
      }
      if (chosen === null) {
        chosen = yield* active.selected.pipe(
          Effect.mapError(() => KnowledgeJobError.make({ reason: "model_unavailable" })),
        );
      }
      if (chosen === null) {
        return yield* KnowledgeJobError.make({ reason: "model_unavailable" });
      }
      const auth = yield* active.auth(chosen);
      if (!AuthConnectionState.$is("signed-in")(auth)) {
        return yield* KnowledgeJobError.make({ reason: "model_unavailable" });
      }
      const { services } = yield* active
        .resolve(chosen)
        .pipe(Effect.mapError(() => KnowledgeJobError.make({ reason: "model_unavailable" })));
      return { selection: chosen, runtime: services.runtime };
    });

  const runTracking = (projectId: string, startedAt: string, retryFailed: boolean) =>
    Effect.gen(function* () {
      const processedRef = yield* Ref.make(0);
      const topicsRef = yield* Ref.make(0);
      const correctionsRef = yield* Ref.make(0);
      const failedRef = yield* Ref.make(0);
      const streakRef = yield* Ref.make(0);

      const snapshotRunning = (phase: "indexing" | "interpreting", done: number, total: number) =>
        Effect.gen(function* () {
          const topicsAdded = yield* Ref.get(topicsRef);
          const correctionsAdded = yield* Ref.get(correctionsRef);
          const failedInRun = yield* Ref.get(failedRef);
          yield* updateTracking(projectId, (current) =>
            KnowledgeTrackingState.guards.running(current)
              ? KnowledgeTrackingState.cases.running.make({
                  startedAt,
                  phase,
                  done,
                  total,
                  topicsAdded,
                  correctionsAdded,
                  failedInRun,
                })
              : current,
          );
        });

      const work = Effect.gen(function* () {
        const { selection } = yield* resolveSelection(["improvement"]);
        yield* interpreter
          .enqueueProjectBacklog(projectId, { retryFailed })
          .pipe(Effect.mapError(() => KnowledgeJobError.make({ reason: "storage" })));

        yield* Effect.forEach(
          Arr.makeBy(trackingIndexBatchPasses, (index) => index),
          () =>
            Effect.gen(function* () {
              const unembedded = yield* countUnembedded({
                projectId,
                embedder: embedder.identity,
              }).pipe(
                Effect.mapBoth({
                  onSuccess: (row) => row.count,
                  onFailure: () => KnowledgeJobError.make({ reason: "storage" }),
                }),
              );
              if (unembedded <= 0) return;
              yield* indexer
                .lexicalUpTo(trackingLexicalBudget)
                .pipe(Effect.mapError(() => KnowledgeJobError.make({ reason: "embedding" })));
              yield* indexer
                .indexUpTo(trackingVectorBudget)
                .pipe(Effect.mapError(() => KnowledgeJobError.make({ reason: "embedding" })));
            }),
          { concurrency: 1 },
        );

        const initial = yield* interpreter
          .projectCoverage(projectId)
          .pipe(Effect.mapError(() => KnowledgeJobError.make({ reason: "storage" })));
        const total = initial.pendingStatements;
        yield* snapshotRunning("interpreting", 0, total);

        if (total > 0) {
          yield* Effect.repeat(
            Effect.gen(function* () {
              const outcome = yield* interpreter
                .runOneProjectBatch(projectId, selection)
                .pipe(Effect.mapError(() => KnowledgeJobError.make({ reason: "storage" })));
              const processed = yield* Ref.updateAndGet(
                processedRef,
                (count) => count + outcome.settled + outcome.failed,
              );
              yield* Ref.update(topicsRef, (count) => count + outcome.topicsAdded);
              yield* Ref.update(correctionsRef, (count) => count + outcome.correctionsAdded);
              yield* Ref.update(failedRef, (count) => count + outcome.failed);
              if (outcome.modelFailed) {
                const streak = yield* Ref.updateAndGet(streakRef, Num.increment);
                if (streak >= failuresInARow) {
                  return yield* KnowledgeJobError.make({ reason: "model_unreachable" });
                }
              } else {
                yield* Ref.set(streakRef, 0);
              }
              yield* snapshotRunning(
                "interpreting",
                Math.min(processed, total),
                Math.max(total, processed),
              );
              return outcome.hasMore;
            }),
            { while: (hasMore) => hasMore },
          );
        }
      });

      yield* work.pipe(
        Effect.onExit((exit) =>
          Effect.gen(function* () {
            const at = yield* nowIso;
            const processed = yield* Ref.get(processedRef);
            const topicsAdded = yield* Ref.get(topicsRef);
            const correctionsAdded = yield* Ref.get(correctionsRef);
            const failedInRun = yield* Ref.get(failedRef);
            yield* updateTracking(projectId, () =>
              Exit.match(exit, {
                onSuccess: () =>
                  KnowledgeTrackingState.cases.completed.make({
                    startedAt,
                    completedAt: at,
                    processed,
                    topicsAdded,
                    correctionsAdded,
                    failedInRun,
                  }),
                onFailure: (cause) =>
                  Cause.hasInterruptsOnly(cause)
                    ? KnowledgeTrackingState.cases.stopped.make({ at, processed })
                    : KnowledgeTrackingState.cases.failed.make({
                        reason: Option.match(Cause.findErrorOption(cause), {
                          onNone: (): KnowledgeJobFailure => "internal",
                          onSome: (err) => err.reason,
                        }),
                        at,
                        processed,
                      }),
              }),
            );
          }),
        ),
        Effect.tapCause((cause) =>
          Cause.hasDies(cause)
            ? Effect.logError("Project provenance batch tracking failed", cause)
            : Effect.void,
        ),
        Effect.ignore,
      );
    });

  const gatherClusters = (projectId: string) =>
    Effect.gen(function* () {
      const clusters: Array<EvidenceCluster> = [];
      const curated = yield* curatedClusterRows(projectId);
      if (curated.length > 0) {
        clusters.push({ label: "Curated notes, plans, and corrections", nodes: curated });
      }
      const topics = yield* topTopicsRows(projectId);
      for (const topic of topics) {
        const members = yield* topicMemberRows({ projectId, topicId: topic.id });
        if (members.length > 0) {
          clusters.push({ label: `Topic: ${topic.label}`, nodes: members });
        }
      }
      if (clusters.length === 0) {
        const rawRows = yield* fallbackUserRows(projectId);
        const bySession = MutableHashMap.empty<string, Array<typeof ClusterNodeRow.Type>>();
        for (const row of rawRows) {
          const key = row.session_id ?? "none";
          const existing: Array<typeof ClusterNodeRow.Type> = Option.getOrElse(
            MutableHashMap.get(bySession, key),
            () => [],
          );
          if (existing.length < maxNodesPerCluster) {
            existing.push(row);
            MutableHashMap.set(bySession, key, existing);
          }
          if (
            MutableHashMap.size(bySession) >= maxFallbackClusters &&
            existing.length >= maxNodesPerCluster
          ) {
            continue;
          }
        }
        let index = 1;
        for (const [sessionId, nodes] of bySession) {
          if (clusters.length >= maxFallbackClusters) break;
          clusters.push({ label: `Conversation ${index} (${sessionId.slice(0, 8)})`, nodes });
          index += 1;
        }
      }
      return clusters;
    }).pipe(Effect.mapError(() => KnowledgeJobError.make({ reason: "storage" })));

  interface ExistingWikiSummary {
    readonly domainSlugs: ReadonlyArray<string>;
    readonly knowledgeSlugs: ReadonlyArray<string>;
    readonly adrIds: ReadonlyArray<string>;
    readonly glossaryTerms: ReadonlyArray<string>;
  }

  const distillCluster = (
    runtime: Effect.Success<ReturnType<typeof active.resolve>>["services"]["runtime"],
    selection: ModelSelection,
    cluster: EvidenceCluster,
    existingWiki: ExistingWikiSummary,
  ) =>
    Effect.gen(function* () {
      const threadId = yield* crypto.uuidV4();
      const promptPayload = {
        cluster: cluster.label,
        existingWiki,
        nodes: cluster.nodes.map((node) => ({
          nodeId: node.id,
          kind: node.kind,
          createdAt: node.created_at,
          text: node.text.slice(0, maxNodeTextChars),
        })),
      };
      const encodedPrompt = yield* encodePromptJson(promptPayload);
      const answer = yield* singleAnswerParts({
        runtime,
        selection,
        threadId,
        system: memoryPrompts.distillWikiInstructions,
        prompt: `Evidence cluster (JSON): ${encodedPrompt}`,
      }).pipe(
        Stream.timeoutOrElse({
          duration: distillSilenceLimit,
          orElse: () => Stream.fail("silent" as const),
        }),
        Stream.runFold(
          () => "",
          (text, part) => (part.type === "text-delta" ? text + part.delta : text),
        ),
        Effect.map((text) =>
          text
            .trim()
            .replace(/^```(?:json)?\s*/u, "")
            .replace(/\s*```$/u, ""),
        ),
      );
      return decodePayload(answer.match(/\{[\s\S]*\}/)?.[0] ?? "");
    });

  const runWikiCompile = (projectId: string, startedAt: string) =>
    Effect.gen(function* () {
      type WikiCompileSummary = {
        readonly proposalId: string | null;
        readonly clustersProcessed: number;
        readonly added: WikiCompileAdded;
        readonly skippedImpure: number;
        readonly skippedUnbacked: number;
        readonly skippedEvents: number;
      };
      const work: Effect.Effect<WikiCompileSummary, KnowledgeJobError> = Effect.gen(function* () {
        const { selection, runtime } = yield* resolveSelection(["planner", "improvement"]);
        const baseView = yield* wiki
          .readView(projectId, null)
          .pipe(Effect.mapError(() => KnowledgeJobError.make({ reason: "storage" })));
        const clusters = yield* gatherClusters(projectId);
        if (clusters.length === 0) {
          return {
            proposalId: null,
            clustersProcessed: 0,
            added: emptyAdded,
            skippedImpure: 0,
            skippedUnbacked: 0,
            skippedEvents: 0,
          };
        }

        const existingPageSlugs = MutableHashSet.fromIterable(
          Iterable.map(baseView.domainPages, ({ value }) => value.slug),
        );
        const existingRuleKeys = MutableHashSet.fromIterable(
          baseView.domainPages.flatMap(({ value }) =>
            value.rules.map((rule) => `${rule.slug}/${rule.ruleId}`),
          ),
        );
        const existingKnowledgeSlugs = MutableHashSet.fromIterable(
          Iterable.map(baseView.knowledge, ({ value }) => value.slug),
        );
        const existingAdrIds = MutableHashSet.fromIterable(
          Iterable.map(baseView.adrs, ({ value }) => value.adrId),
        );
        const existingDomainTerms = MutableHashSet.fromIterable(
          Iterable.map(baseView.glossary, ({ value }) => value.domainTerm.toLowerCase()),
        );
        const existingCodeTerms = MutableHashSet.fromIterable(
          Iterable.map(baseView.glossary, ({ value }) => value.codeTerm.toLowerCase()),
        );

        const pagesToWrite: Array<{
          readonly slug: string;
          readonly title: string;
          readonly summary: string;
        }> = [];
        const rulesToWrite: Array<DomainRule> = [];
        const knowledgeToWrite: Array<KnowledgeArticle> = [];
        const adrsToWrite: Array<Adr> = [];
        const glossaryToWrite: Array<GlossaryEntry> = [];
        let skippedImpure = 0;
        let skippedUnbacked = 0;
        let skippedEvents = 0;
        let streak = 0;

        yield* updateWikiState(projectId, (current) =>
          WikiCompileState.guards.running(current)
            ? WikiCompileState.cases.running.make({
                startedAt,
                phase: "distilling",
                clustersDone: 0,
                clustersTotal: clusters.length,
                entriesPrepared: 0,
              })
            : current,
        );

        yield* Effect.forEach(
          Arr.map(clusters, (cluster, index) => ({ cluster, index })),
          ({ cluster, index }) =>
            Effect.gen(function* () {
              const offered = HashMap.fromIterable(
                Iterable.map(cluster.nodes, (node) => [node.id, node] as const),
              );
              const existingWiki: ExistingWikiSummary = {
                domainSlugs: [...existingPageSlugs].slice(0, 40),
                knowledgeSlugs: [...existingKnowledgeSlugs].slice(0, 40),
                adrIds: [...existingAdrIds].slice(0, 40),
                glossaryTerms: [...existingDomainTerms].slice(0, 60),
              };
              const maybePayload = yield* distillCluster(
                runtime,
                selection,
                cluster,
                existingWiki,
              ).pipe(
                Effect.tap(() =>
                  Effect.sync(() => {
                    streak = 0;
                  }),
                ),
                Effect.catch(() =>
                  Effect.gen(function* () {
                    streak += 1;
                    if (streak >= failuresInARow) {
                      return yield* KnowledgeJobError.make({ reason: "model_unreachable" });
                    }
                    return Option.none();
                  }),
                ),
              );

              if (Option.isSome(maybePayload)) {
                const payload = maybePayload.value;
                for (const raw of payload.domainPages ?? []) {
                  const parsed = decodePage(raw);
                  if (Option.isNone(parsed)) continue;
                  const page = parsed.value;
                  const slug = normalizeSlug(page.slug);
                  const cited = HashMap.get(offered, page.nodeId);
                  if (
                    slug.length === 0 ||
                    Option.isNone(cited) ||
                    MutableHashSet.has(existingPageSlugs, slug)
                  ) {
                    continue;
                  }
                  if (!saidByUser(cited.value)) {
                    skippedUnbacked += 1;
                    continue;
                  }
                  const title = page.title.trim().slice(0, 160);
                  const summary = page.summary.trim().slice(0, 1_200);
                  if (title.length === 0 || summary.length === 0) continue;
                  const impurity = domainLayerImpurity([
                    ["title", title],
                    ["summary", summary],
                  ]);
                  if (Option.isSome(impurity)) {
                    skippedImpure += 1;
                    continue;
                  }
                  MutableHashSet.add(existingPageSlugs, slug);
                  pagesToWrite.push({ slug, title, summary });
                }

                for (const raw of payload.domainRules ?? []) {
                  const parsed = decodeRule(raw);
                  if (Option.isNone(parsed)) continue;
                  const rule = parsed.value;
                  const slug = normalizeSlug(rule.slug);
                  const ruleId = normalizeKey(rule.ruleId);
                  const key = `${slug}/${ruleId}`;
                  const cited = HashMap.get(offered, rule.nodeId);
                  if (
                    slug.length === 0 ||
                    ruleId.length === 0 ||
                    Option.isNone(cited) ||
                    MutableHashSet.has(existingRuleKeys, key)
                  ) {
                    continue;
                  }
                  if (!saidByUser(cited.value)) {
                    skippedUnbacked += 1;
                    continue;
                  }
                  const body = rule.body.trim().slice(0, 1_500);
                  if (body.length === 0) continue;
                  if (Option.isSome(domainLayerImpurity([["body", body]]))) {
                    skippedImpure += 1;
                    continue;
                  }
                  MutableHashSet.add(existingRuleKeys, key);
                  rulesToWrite.push({
                    slug,
                    ruleId,
                    body,
                    provenance: {
                      source: "memory",
                      quote: verifiedQuote(rule.quote, cited.value.text),
                      nodeId: rule.nodeId,
                    },
                  });
                }

                for (const raw of payload.knowledgeArticles ?? []) {
                  const parsed = decodeKnowledge(raw);
                  if (Option.isNone(parsed)) continue;
                  const article = parsed.value;
                  const slug = normalizeSlug(article.slug);
                  const cited = HashMap.get(offered, article.nodeId);
                  if (
                    slug.length === 0 ||
                    Option.isNone(cited) ||
                    MutableHashSet.has(existingKnowledgeSlugs, slug)
                  ) {
                    continue;
                  }
                  if (article.nature !== "enduring") {
                    skippedEvents += 1;
                    continue;
                  }
                  const title = article.title.trim().slice(0, 160);
                  const summary = article.summary.trim().slice(0, 600);
                  const body = article.body.trim().slice(0, 4_000);
                  if (title.length === 0 || body.length === 0) continue;
                  if (
                    Option.isSome(
                      knowledgeLayerImpurity([
                        ["title", title],
                        ["summary", summary],
                        ["body", body],
                      ]),
                    )
                  ) {
                    skippedImpure += 1;
                    continue;
                  }
                  MutableHashSet.add(existingKnowledgeSlugs, slug);
                  knowledgeToWrite.push({
                    slug,
                    title,
                    summary,
                    body,
                    relatedDomainSlugs: filterMapNonEmpty(
                      article.relatedDomainSlugs ?? [],
                      normalizeSlug,
                    ),
                    provenance: {
                      source: "memory",
                      quote: verifiedQuote(article.quote, cited.value.text),
                      nodeId: article.nodeId,
                    },
                  });
                }

                for (const raw of payload.adrs ?? []) {
                  const parsed = decodeAdr(raw);
                  if (Option.isNone(parsed)) continue;
                  const adr = parsed.value;
                  const adrId = normalizeKey(adr.adrId);
                  if (adrId.length === 0 || MutableHashSet.has(existingAdrIds, adrId)) continue;
                  const cited = Option.flatMap(Option.fromUndefinedOr(adr.nodeId), (nodeId) =>
                    HashMap.get(offered, nodeId),
                  );
                  if (!Option.exists(cited, saidByUser)) {
                    skippedUnbacked += 1;
                    continue;
                  }
                  const title = adr.title.trim().slice(0, 160);
                  const problem = adr.problem.trim().slice(0, 1_500);
                  const decision = adr.decision.trim().slice(0, 1_500);
                  if (title.length === 0 || decision.length === 0) continue;
                  MutableHashSet.add(existingAdrIds, adrId);
                  adrsToWrite.push({
                    adrId,
                    title,
                    status: AdrStatus.cases.accepted.make({}),
                    problem,
                    decision,
                    rejectedAlternatives: adr.rejectedAlternatives ?? [],
                    invariants: filterMapNonEmpty(adr.invariants ?? [], (item) => item.trim()),
                    relatedDomainSlugs: filterMapNonEmpty(
                      adr.relatedDomainSlugs ?? [],
                      normalizeSlug,
                    ),
                    modulePaths: filterMapNonEmpty(adr.modulePaths ?? [], (item) => item.trim()),
                  });
                }

                for (const raw of payload.glossary ?? []) {
                  const parsed = decodeGlossary(raw);
                  if (Option.isNone(parsed)) continue;
                  const term = parsed.value;
                  const domainTerm = term.domainTerm.trim().slice(0, 100);
                  const codeTerm = term.codeTerm.trim().slice(0, 100);
                  const meaning = term.meaning.trim().slice(0, 600);
                  const cited = HashMap.get(offered, term.nodeId);
                  if (
                    domainTerm.length === 0 ||
                    codeTerm.length === 0 ||
                    meaning.length === 0 ||
                    Option.isNone(cited)
                  ) {
                    continue;
                  }
                  if (!saidByUser(cited.value)) {
                    skippedUnbacked += 1;
                    continue;
                  }
                  const domainKey = domainTerm.toLowerCase();
                  const codeKey = codeTerm.toLowerCase();
                  if (
                    MutableHashSet.has(existingDomainTerms, domainKey) ||
                    MutableHashSet.has(existingCodeTerms, codeKey)
                  ) {
                    continue;
                  }
                  MutableHashSet.add(existingDomainTerms, domainKey);
                  MutableHashSet.add(existingCodeTerms, codeKey);
                  glossaryToWrite.push({
                    domainTerm,
                    codeTerm,
                    meaning,
                    forbiddenSynonyms: filterMapNonEmpty(term.forbiddenSynonyms ?? [], (item) =>
                      item.trim(),
                    ),
                    provenance: {
                      source: "memory",
                      quote: verifiedQuote(term.quote, cited.value.text),
                      nodeId: term.nodeId,
                    },
                  });
                }
              }

              const prepared =
                pagesToWrite.length +
                rulesToWrite.length +
                knowledgeToWrite.length +
                adrsToWrite.length +
                glossaryToWrite.length;
              yield* updateWikiState(projectId, (current) =>
                WikiCompileState.guards.running(current)
                  ? WikiCompileState.cases.running.make({
                      startedAt,
                      phase: "distilling",
                      clustersDone: index + 1,
                      clustersTotal: clusters.length,
                      entriesPrepared: prepared,
                    })
                  : current,
              );
            }),
          { concurrency: 1 },
        );

        const totalEntries =
          pagesToWrite.length +
          rulesToWrite.length +
          knowledgeToWrite.length +
          adrsToWrite.length +
          glossaryToWrite.length;
        if (totalEntries === 0) {
          return {
            proposalId: null,
            clustersProcessed: clusters.length,
            added: emptyAdded,
            skippedImpure,
            skippedUnbacked,
            skippedEvents,
          };
        }

        yield* updateWikiState(projectId, (current) =>
          WikiCompileState.guards.running(current)
            ? WikiCompileState.cases.running.make({
                startedAt,
                phase: "promoting",
                clustersDone: clusters.length,
                clustersTotal: clusters.length,
                entriesPrepared: totalEntries,
              })
            : current,
        );

        const overlayId = `${proposalPrefix}${yield* crypto.uuidV4()}`;
        const writtenGlossary = yield* Ref.make(0);
        // The proposal stays a draft Overlay: Base changes only when a person approves it.
        yield* Effect.gen(function* () {
          // A new run replaces what an earlier run proposed and nobody decided on.
          yield* Effect.forEach(
            yield* pendingProposals(projectId),
            ({ proposalId }) => wiki.discardOverlay(proposalId),
            { concurrency: 1, discard: true },
          );
          yield* wiki.openOverlay(projectId, overlayId);
          for (const page of pagesToWrite) {
            yield* wiki.putDomainPage(projectId, overlayId, page);
          }
          for (const rule of rulesToWrite) {
            yield* wiki.putDomainRule(projectId, overlayId, rule);
          }
          for (const article of knowledgeToWrite) {
            yield* wiki.putKnowledgeArticle(projectId, overlayId, article);
          }
          for (const adr of adrsToWrite) {
            yield* wiki.putAdr(projectId, overlayId, adr);
          }
          for (const term of glossaryToWrite) {
            yield* wiki.putGlossaryEntry(projectId, overlayId, term).pipe(
              Effect.tap(() => Ref.update(writtenGlossary, Num.increment)),
              Effect.catchTag("GlossaryTermTaken", () => Effect.void),
            );
          }
        }).pipe(
          Effect.onError(() => wiki.discardOverlay(overlayId).pipe(Effect.ignore)),
          Effect.mapError(() => KnowledgeJobError.make({ reason: "storage" })),
        );

        const added: WikiCompileAdded = {
          domainPages: pagesToWrite.length,
          domainRules: rulesToWrite.length,
          knowledgeArticles: knowledgeToWrite.length,
          adrs: adrsToWrite.length,
          glossaryTerms: yield* Ref.get(writtenGlossary),
        };
        return {
          proposalId: overlayId,
          clustersProcessed: clusters.length,
          added,
          skippedImpure,
          skippedUnbacked,
          skippedEvents,
        };
      });

      yield* work.pipe(
        Effect.onExit((exit) =>
          Effect.gen(function* () {
            const at = yield* nowIso;
            yield* updateWikiState(projectId, () =>
              Exit.match(exit, {
                onSuccess: (summary) =>
                  WikiCompileState.cases.completed.make({
                    startedAt,
                    completedAt: at,
                    promotedRevision: null,
                    proposalId: summary.proposalId,
                    clustersProcessed: summary.clustersProcessed,
                    added: summary.added,
                    skippedImpure: summary.skippedImpure,
                    skippedUnbacked: summary.skippedUnbacked,
                    skippedEvents: summary.skippedEvents,
                  }),
                onFailure: (cause) =>
                  Cause.hasInterruptsOnly(cause)
                    ? WikiCompileState.cases.stopped.make({ at })
                    : WikiCompileState.cases.failed.make({
                        reason: Option.match(Cause.findErrorOption(cause), {
                          onNone: (): KnowledgeJobFailure => "internal",
                          onSome: (err) => err.reason,
                        }),
                        at,
                      }),
              }),
            );
          }),
        ),
        Effect.tapCause((cause) =>
          Cause.hasDies(cause)
            ? Effect.logError("Project LLM Wiki compilation failed", cause)
            : Effect.void,
        ),
        Effect.ignore,
      );
    });

  const startTracking = Effect.fn("ProjectKnowledgeJobs.startTracking")(function* (
    projectId: string,
    options?: { readonly retryFailed?: boolean | undefined },
  ) {
    const startedAt = yield* nowIso;
    const claimed = yield* Ref.modify(states, (map) => {
      const current = Option.getOrElse(HashMap.get(map, projectId), () => idleState);
      if (KnowledgeTrackingState.guards.running(current.tracking)) {
        return [false, map] as const;
      }
      return [
        true,
        HashMap.set(map, projectId, {
          ...current,
          tracking: KnowledgeTrackingState.cases.running.make({
            startedAt,
            phase: "indexing",
            done: 0,
            total: 0,
            topicsAdded: 0,
            correctionsAdded: 0,
            failedInRun: 0,
          }),
        }),
      ] as const;
    });
    if (claimed) {
      yield* FiberMap.run(
        trackingFibers,
        projectId,
        runTracking(projectId, startedAt, options?.retryFailed ?? true),
      );
    }
    return yield* status(projectId);
  });

  const stopTracking = Effect.fn("ProjectKnowledgeJobs.stopTracking")(function* (
    projectId: string,
  ) {
    yield* FiberMap.remove(trackingFibers, projectId);
    return yield* status(projectId);
  });

  const startWiki = Effect.fn("ProjectKnowledgeJobs.startWiki")(function* (projectId: string) {
    const startedAt = yield* nowIso;
    const claimed = yield* Ref.modify(states, (map) => {
      const current = Option.getOrElse(HashMap.get(map, projectId), () => idleState);
      if (WikiCompileState.guards.running(current.wikiCompilation)) {
        return [false, map] as const;
      }
      return [
        true,
        HashMap.set(map, projectId, {
          ...current,
          wikiCompilation: WikiCompileState.cases.running.make({
            startedAt,
            phase: "gathering",
            clustersDone: 0,
            clustersTotal: 0,
            entriesPrepared: 0,
          }),
        }),
      ] as const;
    });
    if (claimed) {
      yield* FiberMap.run(wikiFibers, projectId, runWikiCompile(projectId, startedAt));
    }
    return yield* status(projectId);
  });

  const stopWiki = Effect.fn("ProjectKnowledgeJobs.stopWiki")(function* (projectId: string) {
    yield* FiberMap.remove(wikiFibers, projectId);
    return yield* status(projectId);
  });

  /** The pending proposal named `proposalId` in the project, if it is one. */
  const pendingProposal = (projectId: string, proposalId: string) =>
    Effect.map(pendingProposals(projectId), (pending) =>
      pending.some((proposal) => proposal.proposalId === proposalId),
    );

  /**
   * Puts a proposal into Base, as a person decided. A proposal of terms alone has no spec to lock,
   * so it is promoted as it is. An id that names no pending proposal of the project changes nothing.
   */
  const approveWikiProposal = Effect.fn("ProjectKnowledgeJobs.approveWikiProposal")(function* (
    projectId: string,
    proposalId: string,
  ) {
    yield* Effect.gen(function* () {
      if (!(yield* pendingProposal(projectId, proposalId))) return;
      yield* wiki
        .approveOverlay(projectId, proposalId)
        .pipe(Effect.catchTag("OverlayEmpty", () => Effect.void));
      yield* wiki.promoteOverlay(proposalId);
    }).pipe(Effect.mapError(() => KnowledgeJobError.make({ reason: "storage" })));
    return yield* status(projectId);
  });

  /** Drops a proposal; Base stays. An id that names no pending proposal changes nothing. */
  const discardWikiProposal = Effect.fn("ProjectKnowledgeJobs.discardWikiProposal")(function* (
    projectId: string,
    proposalId: string,
  ) {
    yield* Effect.gen(function* () {
      if (!(yield* pendingProposal(projectId, proposalId))) return;
      yield* wiki.discardOverlay(proposalId);
    }).pipe(Effect.mapError(() => KnowledgeJobError.make({ reason: "storage" })));
    return yield* status(projectId);
  });

  return {
    status,
    startTracking,
    stopTracking,
    startWiki,
    stopWiki,
    approveWikiProposal,
    discardWikiProposal,
  };
});

/** Project-scoped knowledge batch jobs: provenance tracking and LLM Wiki compilation. */
export class ProjectKnowledgeJobs extends Context.Service<
  ProjectKnowledgeJobs,
  Effect.Success<typeof make>
>()("memory-agent/memory/knowledge-jobs/ProjectKnowledgeJobs") {
  static readonly layer = Layer.effect(ProjectKnowledgeJobs, make);
}
