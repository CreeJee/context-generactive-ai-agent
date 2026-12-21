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
  HashSet,
  Iterable,
  Layer,
  MutableHashMap,
  Number as Num,
  Option,
  pipe,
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
  isReusable: Schema.optional(Schema.Boolean),
  relatedDomainSlugs: Schema.Array(Schema.String).pipe(
    Schema.withDecodingDefaultTypeKey(Effect.succeed([])),
  ),
  nodeId: Schema.String,
  quote: Schema.optional(Schema.String),
});
const DistilledAdr = Schema.Struct({
  adrId: Schema.String,
  title: Schema.String,
  problem: Schema.String,
  decision: Schema.String,
  rejectedAlternatives: Schema.Array(RejectedAlternative).pipe(
    Schema.withDecodingDefaultTypeKey(Effect.succeed([])),
  ),
  invariants: Schema.Array(Schema.String).pipe(
    Schema.withDecodingDefaultTypeKey(Effect.succeed([])),
  ),
  relatedDomainSlugs: Schema.Array(Schema.String).pipe(
    Schema.withDecodingDefaultTypeKey(Effect.succeed([])),
  ),
  modulePaths: Schema.Array(Schema.String).pipe(
    Schema.withDecodingDefaultTypeKey(Effect.succeed([])),
  ),
  nodeId: Schema.optional(Schema.String),
  quote: Schema.optional(Schema.String),
});
const DistilledGlossary = Schema.Struct({
  domainTerm: Schema.String,
  codeTerm: Schema.String,
  meaning: Schema.String,
  forbiddenSynonyms: Schema.Array(Schema.String).pipe(
    Schema.withDecodingDefaultTypeKey(Effect.succeed([])),
  ),
  nodeId: Schema.String,
  quote: Schema.optional(Schema.String),
});

const DistilledPayload = Schema.Struct({
  domainPages: Schema.Array(Schema.Unknown).pipe(
    Schema.withDecodingDefaultTypeKey(Effect.succeed([])),
  ),
  domainRules: Schema.Array(Schema.Unknown).pipe(
    Schema.withDecodingDefaultTypeKey(Effect.succeed([])),
  ),
  knowledgeArticles: Schema.Array(Schema.Unknown).pipe(
    Schema.withDecodingDefaultTypeKey(Effect.succeed([])),
  ),
  adrs: Schema.Array(Schema.Unknown).pipe(Schema.withDecodingDefaultTypeKey(Effect.succeed([]))),
  glossary: Schema.Array(Schema.Unknown).pipe(
    Schema.withDecodingDefaultTypeKey(Effect.succeed([])),
  ),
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

const distilledOverlayIdPrefix = "wiki-distill:";

/** The distilled Overlay to approve or discard is not waiting for a decision. */
export class DistilledOverlayNotPending extends Schema.TaggedError<
  DistilledOverlayNotPending,
  { readonly brand: unique symbol }
>()("DistilledOverlayNotPending", {
  overlayId: Schema.String,
}) {}

const isUserStatement = (node: { readonly kind: string }) => node.kind === "user";

type EvidenceNode = typeof ClusterNodeRow.Type;
type EvidenceNodesById = HashMap.HashMap<string, EvidenceNode>;

type SkipReason =
  | "unusable"
  | "alreadyInWiki"
  | "withoutUserStatement"
  | "nonReusableKnowledge"
  | "impure";

interface ProposedDomainPage {
  readonly slug: string;
  readonly title: string;
  readonly summary: string;
}

interface ProposedEntries {
  readonly domainPages: ReadonlyArray<ProposedDomainPage>;
  readonly domainRules: ReadonlyArray<DomainRule>;
  readonly knowledgeArticles: ReadonlyArray<KnowledgeArticle>;
  readonly adrs: ReadonlyArray<Adr>;
  readonly glossaryTerms: ReadonlyArray<GlossaryEntry>;
}

interface UsedWikiKeys {
  readonly pageSlugs: HashSet.HashSet<string>;
  readonly ruleKeys: HashSet.HashSet<string>;
  readonly knowledgeSlugs: HashSet.HashSet<string>;
  readonly adrIds: HashSet.HashSet<string>;
  readonly domainTerms: HashSet.HashSet<string>;
  readonly codeTerms: HashSet.HashSet<string>;
}

interface DistillProgress {
  readonly proposed: ProposedEntries;
  readonly usedKeys: UsedWikiKeys;
  readonly skipped: Readonly<Record<SkipReason, number>>;
  readonly modelFailuresInARow: number;
}

const countProposedEntries = (proposed: ProposedEntries) =>
  proposed.domainPages.length +
  proposed.domainRules.length +
  proposed.knowledgeArticles.length +
  proposed.adrs.length +
  proposed.glossaryTerms.length;

const ruleKeyOf = (slug: string, ruleId: string) => `${slug}/${ruleId}`;

const requireNonEmpty = (text: string): Result.Result<string, SkipReason> =>
  text.length > 0 ? Result.succeed(text) : Result.fail("unusable");

const requireUnusedKey = (
  usedKeys: HashSet.HashSet<string>,
  key: string,
): Result.Result<string, SkipReason> =>
  HashSet.has(usedKeys, key) ? Result.fail("alreadyInWiki") : Result.succeed(key);

const requireEvidenceNode = (evidenceNodesById: EvidenceNodesById, nodeId: string) =>
  Result.fromOption(HashMap.get(evidenceNodesById, nodeId), (): SkipReason => "unusable");

const requireUserStatement = (node: EvidenceNode): Result.Result<EvidenceNode, SkipReason> =>
  isUserStatement(node) ? Result.succeed(node) : Result.fail("withoutUserStatement");

const requirePure = <Impurity>(
  impurity: Option.Option<Impurity>,
): Result.Result<void, SkipReason> =>
  Option.isSome(impurity) ? Result.fail("impure") : Result.succeed(undefined);

const proposeDomainPage = (
  page: typeof DistilledPage.Type,
  evidenceNodesById: EvidenceNodesById,
  usedKeys: UsedWikiKeys,
): Result.Result<ProposedDomainPage, SkipReason> =>
  Result.gen(function* () {
    const slug = yield* requireNonEmpty(normalizeSlug(page.slug));
    const evidenceNode = yield* requireEvidenceNode(evidenceNodesById, page.nodeId);
    yield* requireUnusedKey(usedKeys.pageSlugs, slug);
    yield* requireUserStatement(evidenceNode);
    const title = yield* requireNonEmpty(page.title.trim().slice(0, 160));
    const summary = yield* requireNonEmpty(page.summary.trim().slice(0, 1_200));
    yield* requirePure(
      domainLayerImpurity([
        ["title", title],
        ["summary", summary],
      ]),
    );
    return { slug, title, summary };
  });

const proposeDomainRule = (
  rule: typeof DistilledRule.Type,
  evidenceNodesById: EvidenceNodesById,
  usedKeys: UsedWikiKeys,
): Result.Result<DomainRule, SkipReason> =>
  Result.gen(function* () {
    const slug = yield* requireNonEmpty(normalizeSlug(rule.slug));
    const ruleId = yield* requireNonEmpty(normalizeKey(rule.ruleId));
    const evidenceNode = yield* requireEvidenceNode(evidenceNodesById, rule.nodeId);
    yield* requireUnusedKey(usedKeys.ruleKeys, ruleKeyOf(slug, ruleId));
    yield* requireUserStatement(evidenceNode);
    const body = yield* requireNonEmpty(rule.body.trim().slice(0, 1_500));
    yield* requirePure(domainLayerImpurity([["body", body]]));
    return {
      slug,
      ruleId,
      body,
      provenance: {
        source: "memory",
        quote: verifiedQuote(rule.quote, evidenceNode.text),
        nodeId: rule.nodeId,
      },
    };
  });

const proposeKnowledgeArticle = (
  article: typeof DistilledKnowledge.Type,
  evidenceNodesById: EvidenceNodesById,
  usedKeys: UsedWikiKeys,
): Result.Result<KnowledgeArticle, SkipReason> =>
  Result.gen(function* () {
    const slug = yield* requireNonEmpty(normalizeSlug(article.slug));
    const evidenceNode = yield* requireEvidenceNode(evidenceNodesById, article.nodeId);
    yield* requireUnusedKey(usedKeys.knowledgeSlugs, slug);
    if (article.isReusable !== true) return yield* Result.fail("nonReusableKnowledge" as const);
    const title = yield* requireNonEmpty(article.title.trim().slice(0, 160));
    const summary = article.summary.trim().slice(0, 600);
    const body = yield* requireNonEmpty(article.body.trim().slice(0, 4_000));
    yield* requirePure(
      knowledgeLayerImpurity([
        ["title", title],
        ["summary", summary],
        ["body", body],
      ]),
    );
    return {
      slug,
      title,
      summary,
      body,
      relatedDomainSlugs: filterMapNonEmpty(article.relatedDomainSlugs, normalizeSlug),
      provenance: {
        source: "memory",
        quote: verifiedQuote(article.quote, evidenceNode.text),
        nodeId: article.nodeId,
      },
    };
  });

const proposeAdr = (
  adr: typeof DistilledAdr.Type,
  evidenceNodesById: EvidenceNodesById,
  usedKeys: UsedWikiKeys,
): Result.Result<Adr, SkipReason> =>
  Result.gen(function* () {
    const adrId = yield* requireNonEmpty(normalizeKey(adr.adrId));
    yield* requireUnusedKey(usedKeys.adrIds, adrId);
    const evidenceNode = Option.flatMap(Option.fromUndefinedOr(adr.nodeId), (nodeId) =>
      HashMap.get(evidenceNodesById, nodeId),
    );
    yield* Result.fromOption(evidenceNode, (): SkipReason => "withoutUserStatement").pipe(
      Result.flatMap(requireUserStatement),
    );
    const title = yield* requireNonEmpty(adr.title.trim().slice(0, 160));
    const decision = yield* requireNonEmpty(adr.decision.trim().slice(0, 1_500));
    return {
      adrId,
      title,
      status: AdrStatus.cases.accepted.make({}),
      problem: adr.problem.trim().slice(0, 1_500),
      decision,
      rejectedAlternatives: adr.rejectedAlternatives,
      invariants: filterMapNonEmpty(adr.invariants, (item) => item.trim()),
      relatedDomainSlugs: filterMapNonEmpty(adr.relatedDomainSlugs, normalizeSlug),
      modulePaths: filterMapNonEmpty(adr.modulePaths, (item) => item.trim()),
    };
  });

const proposeGlossaryTerm = (
  term: typeof DistilledGlossary.Type,
  evidenceNodesById: EvidenceNodesById,
  usedKeys: UsedWikiKeys,
): Result.Result<GlossaryEntry, SkipReason> =>
  Result.gen(function* () {
    const domainTerm = yield* requireNonEmpty(term.domainTerm.trim().slice(0, 100));
    const codeTerm = yield* requireNonEmpty(term.codeTerm.trim().slice(0, 100));
    const meaning = yield* requireNonEmpty(term.meaning.trim().slice(0, 600));
    const evidenceNode = yield* requireEvidenceNode(evidenceNodesById, term.nodeId);
    yield* requireUserStatement(evidenceNode);
    yield* requireUnusedKey(usedKeys.domainTerms, domainTerm.toLowerCase());
    yield* requireUnusedKey(usedKeys.codeTerms, codeTerm.toLowerCase());
    return {
      domainTerm,
      codeTerm,
      meaning,
      forbiddenSynonyms: filterMapNonEmpty(term.forbiddenSynonyms, (item) => item.trim()),
      provenance: {
        source: "memory",
        quote: verifiedQuote(term.quote, evidenceNode.text),
        nodeId: term.nodeId,
      },
    };
  });

/** Adds every candidate that passes `propose` to the progress and counts why the others were skipped. */
const collectProposals =
  <Candidate, Entry>(
    candidates: ReadonlyArray<Candidate>,
    propose: (candidate: Candidate, usedKeys: UsedWikiKeys) => Result.Result<Entry, SkipReason>,
    addProposal: (progress: DistillProgress, entry: Entry) => DistillProgress,
  ) =>
  (progress: DistillProgress): DistillProgress =>
    Arr.reduce(candidates, progress, (current, candidate) =>
      Result.match(propose(candidate, current.usedKeys), {
        onSuccess: (entry) => addProposal(current, entry),
        onFailure: (reason) => ({
          ...current,
          skipped: { ...current.skipped, [reason]: current.skipped[reason] + 1 },
        }),
      }),
    );

const collectPayloadProposals = (
  progress: DistillProgress,
  payload: typeof DistilledPayload.Type,
  evidenceNodesById: EvidenceNodesById,
): DistillProgress =>
  pipe(
    progress,
    collectProposals(
      Arr.getSomes(Arr.map(payload.domainPages, (candidate) => decodePage(candidate))),
      (page, usedKeys) => proposeDomainPage(page, evidenceNodesById, usedKeys),
      ({ proposed, usedKeys, ...rest }, page) => ({
        ...rest,
        proposed: { ...proposed, domainPages: [...proposed.domainPages, page] },
        usedKeys: { ...usedKeys, pageSlugs: HashSet.add(usedKeys.pageSlugs, page.slug) },
      }),
    ),
    collectProposals(
      Arr.getSomes(Arr.map(payload.domainRules, (candidate) => decodeRule(candidate))),
      (rule, usedKeys) => proposeDomainRule(rule, evidenceNodesById, usedKeys),
      ({ proposed, usedKeys, ...rest }, rule) => ({
        ...rest,
        proposed: { ...proposed, domainRules: [...proposed.domainRules, rule] },
        usedKeys: {
          ...usedKeys,
          ruleKeys: HashSet.add(usedKeys.ruleKeys, ruleKeyOf(rule.slug, rule.ruleId)),
        },
      }),
    ),
    collectProposals(
      Arr.getSomes(Arr.map(payload.knowledgeArticles, (candidate) => decodeKnowledge(candidate))),
      (article, usedKeys) => proposeKnowledgeArticle(article, evidenceNodesById, usedKeys),
      ({ proposed, usedKeys, ...rest }, article) => ({
        ...rest,
        proposed: { ...proposed, knowledgeArticles: [...proposed.knowledgeArticles, article] },
        usedKeys: {
          ...usedKeys,
          knowledgeSlugs: HashSet.add(usedKeys.knowledgeSlugs, article.slug),
        },
      }),
    ),
    collectProposals(
      Arr.getSomes(Arr.map(payload.adrs, (candidate) => decodeAdr(candidate))),
      (adr, usedKeys) => proposeAdr(adr, evidenceNodesById, usedKeys),
      ({ proposed, usedKeys, ...rest }, adr) => ({
        ...rest,
        proposed: { ...proposed, adrs: [...proposed.adrs, adr] },
        usedKeys: { ...usedKeys, adrIds: HashSet.add(usedKeys.adrIds, adr.adrId) },
      }),
    ),
    collectProposals(
      Arr.getSomes(Arr.map(payload.glossary, (candidate) => decodeGlossary(candidate))),
      (term, usedKeys) => proposeGlossaryTerm(term, evidenceNodesById, usedKeys),
      ({ proposed, usedKeys, ...rest }, term) => ({
        ...rest,
        proposed: { ...proposed, glossaryTerms: [...proposed.glossaryTerms, term] },
        usedKeys: {
          ...usedKeys,
          domainTerms: HashSet.add(usedKeys.domainTerms, term.domainTerm.toLowerCase()),
          codeTerms: HashSet.add(usedKeys.codeTerms, term.codeTerm.toLowerCase()),
        },
      }),
    ),
  );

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

  const listPendingDistilledOverlays = (projectId: string) =>
    Effect.map(wiki.listActiveOverlays(projectId, distilledOverlayIdPrefix), (overlays) =>
      overlays.map(({ goalInstanceId, openedAt, entryCount }) => ({
        overlayId: goalInstanceId,
        openedAt,
        entryCount,
      })),
    );

  const status = (projectId: string) =>
    Effect.all(
      [
        coverage(projectId),
        getState(projectId),
        listPendingDistilledOverlays(projectId).pipe(
          Effect.mapError(() => KnowledgeJobError.make({ reason: "storage" })),
        ),
      ],
      { concurrency: 1 },
    ).pipe(
      Effect.map(([cov, current, pendingDistilledOverlays]): ProjectKnowledgeJobsView => ({
        projectId,
        coverage: cov,
        tracking: current.tracking,
        wikiCompilation: current.wikiCompilation,
        pendingDistilledOverlays,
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

  const discardPendingDistilledOverlays = (projectId: string) =>
    Effect.flatMap(listPendingDistilledOverlays(projectId), (pending) =>
      Effect.forEach(pending, ({ overlayId }) => wiki.discardOverlay(overlayId), {
        concurrency: 1,
        discard: true,
      }),
    );

  const approveOverlayUnlessGlossaryOnly = (projectId: string, overlayId: string) =>
    wiki
      .approveOverlay(projectId, overlayId)
      .pipe(Effect.catchTag("OverlayEmpty", () => Effect.void));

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
        readonly clustersProcessed: number;
        readonly added: WikiCompileAdded;
        readonly skippedImpure: number;
        readonly skippedWithoutUserStatement: number;
        readonly skippedNonReusableKnowledge: number;
      };
      const work: Effect.Effect<WikiCompileSummary, KnowledgeJobError> = Effect.gen(function* () {
        const { selection, runtime } = yield* resolveSelection(["planner", "improvement"]);
        const baseView = yield* wiki
          .readView(projectId, null)
          .pipe(Effect.mapError(() => KnowledgeJobError.make({ reason: "storage" })));
        const clusters = yield* gatherClusters(projectId);
        if (clusters.length === 0) {
          return {
            clustersProcessed: 0,
            added: emptyAdded,
            skippedImpure: 0,
            skippedWithoutUserStatement: 0,
            skippedNonReusableKnowledge: 0,
          };
        }

        const initialProgress: DistillProgress = {
          proposed: {
            domainPages: [],
            domainRules: [],
            knowledgeArticles: [],
            adrs: [],
            glossaryTerms: [],
          },
          usedKeys: {
            pageSlugs: HashSet.fromIterable(
              Iterable.map(baseView.domainPages, ({ value }) => value.slug),
            ),
            ruleKeys: HashSet.fromIterable(
              baseView.domainPages.flatMap(({ value }) =>
                value.rules.map((rule) => ruleKeyOf(rule.slug, rule.ruleId)),
              ),
            ),
            knowledgeSlugs: HashSet.fromIterable(
              Iterable.map(baseView.knowledge, ({ value }) => value.slug),
            ),
            adrIds: HashSet.fromIterable(Iterable.map(baseView.adrs, ({ value }) => value.adrId)),
            domainTerms: HashSet.fromIterable(
              Iterable.map(baseView.glossary, ({ value }) => value.domainTerm.toLowerCase()),
            ),
            codeTerms: HashSet.fromIterable(
              Iterable.map(baseView.glossary, ({ value }) => value.codeTerm.toLowerCase()),
            ),
          },
          skipped: {
            unusable: 0,
            alreadyInWiki: 0,
            withoutUserStatement: 0,
            nonReusableKnowledge: 0,
            impure: 0,
          },
          modelFailuresInARow: 0,
        };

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

        const { proposed, skipped } = yield* Effect.reduce(
          clusters,
          () => initialProgress,
          (progress, cluster, index) =>
            Effect.gen(function* () {
              const existingWiki: ExistingWikiSummary = {
                domainSlugs: Arr.take(Arr.fromIterable(progress.usedKeys.pageSlugs), 40),
                knowledgeSlugs: Arr.take(Arr.fromIterable(progress.usedKeys.knowledgeSlugs), 40),
                adrIds: Arr.take(Arr.fromIterable(progress.usedKeys.adrIds), 40),
                glossaryTerms: Arr.take(Arr.fromIterable(progress.usedKeys.domainTerms), 60),
              };
              const progressAfterCluster = yield* distillCluster(
                runtime,
                selection,
                cluster,
                existingWiki,
              ).pipe(
                Effect.map((distilledPayload): DistillProgress =>
                  Option.match(distilledPayload, {
                    onNone: () => ({ ...progress, modelFailuresInARow: 0 }),
                    onSome: (payload) =>
                      collectPayloadProposals(
                        { ...progress, modelFailuresInARow: 0 },
                        payload,
                        HashMap.fromIterable(
                          Iterable.map(cluster.nodes, (node) => [node.id, node] as const),
                        ),
                      ),
                  }),
                ),
                Effect.catch(() =>
                  progress.modelFailuresInARow + 1 >= failuresInARow
                    ? Effect.fail(KnowledgeJobError.make({ reason: "model_unreachable" }))
                    : Effect.succeed<DistillProgress>({
                        ...progress,
                        modelFailuresInARow: progress.modelFailuresInARow + 1,
                      }),
                ),
              );
              yield* updateWikiState(projectId, (current) =>
                WikiCompileState.guards.running(current)
                  ? WikiCompileState.cases.running.make({
                      startedAt,
                      phase: "distilling",
                      clustersDone: index + 1,
                      clustersTotal: clusters.length,
                      entriesPrepared: countProposedEntries(progressAfterCluster.proposed),
                    })
                  : current,
              );
              return progressAfterCluster;
            }),
        );

        const totalEntries = countProposedEntries(proposed);
        if (totalEntries === 0) {
          return {
            clustersProcessed: clusters.length,
            added: emptyAdded,
            skippedImpure: skipped.impure,
            skippedWithoutUserStatement: skipped.withoutUserStatement,
            skippedNonReusableKnowledge: skipped.nonReusableKnowledge,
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

        const overlayId = `${distilledOverlayIdPrefix}${yield* crypto.uuidV4()}`;
        const writeInOrder = { concurrency: 1, discard: true } as const;
        const glossaryTermsWritten = yield* Effect.gen(function* () {
          yield* discardPendingDistilledOverlays(projectId);
          yield* wiki.openOverlay(projectId, overlayId);
          yield* Effect.forEach(
            proposed.domainPages,
            (page) => wiki.putDomainPage(projectId, overlayId, page),
            writeInOrder,
          );
          yield* Effect.forEach(
            proposed.domainRules,
            (rule) => wiki.putDomainRule(projectId, overlayId, rule),
            writeInOrder,
          );
          yield* Effect.forEach(
            proposed.knowledgeArticles,
            (article) => wiki.putKnowledgeArticle(projectId, overlayId, article),
            writeInOrder,
          );
          yield* Effect.forEach(
            proposed.adrs,
            (adr) => wiki.putAdr(projectId, overlayId, adr),
            writeInOrder,
          );
          const glossaryWrites = yield* Effect.forEach(
            proposed.glossaryTerms,
            (term) =>
              wiki.putGlossaryEntry(projectId, overlayId, term).pipe(
                Effect.as(true),
                Effect.catchTag("GlossaryTermTaken", () => Effect.succeed(false)),
              ),
            { concurrency: 1 },
          );
          return Arr.countBy(glossaryWrites, (wasWritten) => wasWritten);
        }).pipe(
          Effect.onError(() => wiki.discardOverlay(overlayId).pipe(Effect.ignore)),
          Effect.mapError(() => KnowledgeJobError.make({ reason: "storage" })),
        );

        const added: WikiCompileAdded = {
          domainPages: proposed.domainPages.length,
          domainRules: proposed.domainRules.length,
          knowledgeArticles: proposed.knowledgeArticles.length,
          adrs: proposed.adrs.length,
          glossaryTerms: glossaryTermsWritten,
        };
        return {
          clustersProcessed: clusters.length,
          added,
          skippedImpure: skipped.impure,
          skippedWithoutUserStatement: skipped.withoutUserStatement,
          skippedNonReusableKnowledge: skipped.nonReusableKnowledge,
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
                    clustersProcessed: summary.clustersProcessed,
                    added: summary.added,
                    skippedImpure: summary.skippedImpure,
                    skippedWithoutUserStatement: summary.skippedWithoutUserStatement,
                    skippedNonReusableKnowledge: summary.skippedNonReusableKnowledge,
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

  const requirePendingDistilledOverlay = (projectId: string, overlayId: string) =>
    Effect.gen(function* () {
      const overlay = overlayId.startsWith(distilledOverlayIdPrefix)
        ? yield* wiki
            .activeOverlay(projectId, overlayId)
            .pipe(Effect.mapError(() => KnowledgeJobError.make({ reason: "storage" })))
        : Option.none();
      if (Option.isNone(overlay)) return yield* DistilledOverlayNotPending.make({ overlayId });
    });

  const approveDistilledOverlay = Effect.fn("ProjectKnowledgeJobs.approveDistilledOverlay")(
    function* (projectId: string, overlayId: string) {
      yield* requirePendingDistilledOverlay(projectId, overlayId);
      yield* approveOverlayUnlessGlossaryOnly(projectId, overlayId).pipe(
        Effect.andThen(wiki.promoteOverlay(overlayId)),
        Effect.mapError(() => KnowledgeJobError.make({ reason: "storage" })),
      );
      return yield* status(projectId);
    },
  );

  const discardDistilledOverlay = Effect.fn("ProjectKnowledgeJobs.discardDistilledOverlay")(
    function* (projectId: string, overlayId: string) {
      yield* requirePendingDistilledOverlay(projectId, overlayId);
      yield* wiki
        .discardOverlay(overlayId)
        .pipe(Effect.mapError(() => KnowledgeJobError.make({ reason: "storage" })));
      return yield* status(projectId);
    },
  );

  return {
    status,
    startTracking,
    stopTracking,
    startWiki,
    stopWiki,
    approveDistilledOverlay,
    discardDistilledOverlay,
  };
});

/** Project-scoped knowledge batch jobs: provenance tracking and LLM Wiki compilation. */
export class ProjectKnowledgeJobs extends Context.Service<
  ProjectKnowledgeJobs,
  Effect.Success<typeof make>
>()("memory-agent/memory/knowledge-jobs/ProjectKnowledgeJobs") {
  static readonly layer = Layer.effect(ProjectKnowledgeJobs, make);
}
