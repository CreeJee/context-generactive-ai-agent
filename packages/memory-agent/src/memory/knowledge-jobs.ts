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
  type GlossaryTerm,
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
const modelSilenceLimit = Duration.seconds(90);

const encodePromptJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

const filterMapNonEmpty = (items: ReadonlyArray<string>, transform: (item: string) => string) =>
  Arr.dedupe(
    Arr.filterMap(items, (text) => {
      const next = transform(text);
      return next.length > 0 ? Result.succeed(next) : Result.failVoid;
    }),
  );

const DomainPageCandidate = Schema.Struct({
  slug: Schema.String,
  title: Schema.String,
  summary: Schema.String,
  nodeId: Schema.String,
  quote: Schema.optional(Schema.String),
});
const DomainRuleCandidate = Schema.Struct({
  slug: Schema.String,
  ruleId: Schema.String,
  body: Schema.String,
  nodeId: Schema.String,
  quote: Schema.optional(Schema.String),
});
const KnowledgeArticleCandidate = Schema.Struct({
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
const AdrCandidate = Schema.Struct({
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
const GlossaryTermCandidate = Schema.Struct({
  domainTerm: Schema.String,
  codeTerm: Schema.String,
  meaning: Schema.String,
  forbiddenSynonyms: Schema.Array(Schema.String).pipe(
    Schema.withDecodingDefaultTypeKey(Effect.succeed([])),
  ),
  nodeId: Schema.String,
  quote: Schema.optional(Schema.String),
});

const WikiCandidates = Schema.Struct({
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
  glossaryTerms: Schema.Array(Schema.Unknown).pipe(
    Schema.withDecodingDefaultTypeKey(Effect.succeed([])),
  ),
});

const decodeWikiCandidates = Schema.decodeUnknownOption(Schema.fromJsonString(WikiCandidates));
const decodeDomainPageCandidate = Schema.decodeUnknownOption(DomainPageCandidate);
const decodeDomainRuleCandidate = Schema.decodeUnknownOption(DomainRuleCandidate);
const decodeKnowledgeArticleCandidate = Schema.decodeUnknownOption(KnowledgeArticleCandidate);
const decodeAdrCandidate = Schema.decodeUnknownOption(AdrCandidate);
const decodeGlossaryTermCandidate = Schema.decodeUnknownOption(GlossaryTermCandidate);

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

const normalizeSlug = (text: string): string =>
  text
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .slice(0, 64);

const normalizeKey = (text: string): string => text.trim().slice(0, 80);

const verifiedQuote = (quote: string | undefined, fallbackText: string): string => {
  const cleaned = (quote ?? "").replace(/\s+/gu, " ").trim().slice(0, 200);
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

/** Stored in wiki_overlays.goal_instance_id, so it keeps the name it was first saved with. */
const wikiProposalIdPrefix = "wiki-distill:";

/** The wiki proposal to approve or discard is not waiting for a decision. */
export class WikiProposalNotPending extends Schema.TaggedError<
  WikiProposalNotPending,
  { readonly brand: unique symbol }
>()("WikiProposalNotPending", {
  proposalId: Schema.String,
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
  readonly glossaryTerms: ReadonlyArray<GlossaryTerm>;
}

interface UsedWikiKeys {
  readonly pageSlugs: HashSet.HashSet<string>;
  readonly ruleKeys: HashSet.HashSet<string>;
  readonly knowledgeSlugs: HashSet.HashSet<string>;
  readonly adrIds: HashSet.HashSet<string>;
  readonly domainTerms: HashSet.HashSet<string>;
  readonly codeTerms: HashSet.HashSet<string>;
}

interface ProposalProgress {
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
  page: typeof DomainPageCandidate.Type,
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
  rule: typeof DomainRuleCandidate.Type,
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
  article: typeof KnowledgeArticleCandidate.Type,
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
  adr: typeof AdrCandidate.Type,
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
      invariants: filterMapNonEmpty(adr.invariants, (text) => text.trim()),
      relatedDomainSlugs: filterMapNonEmpty(adr.relatedDomainSlugs, normalizeSlug),
      modulePaths: filterMapNonEmpty(adr.modulePaths, (text) => text.trim()),
    };
  });

const proposeGlossaryTerm = (
  glossaryTermCandidate: typeof GlossaryTermCandidate.Type,
  evidenceNodesById: EvidenceNodesById,
  usedKeys: UsedWikiKeys,
): Result.Result<GlossaryTerm, SkipReason> =>
  Result.gen(function* () {
    const domainTerm = yield* requireNonEmpty(
      glossaryTermCandidate.domainTerm.trim().slice(0, 100),
    );
    const codeTerm = yield* requireNonEmpty(glossaryTermCandidate.codeTerm.trim().slice(0, 100));
    const meaning = yield* requireNonEmpty(glossaryTermCandidate.meaning.trim().slice(0, 600));
    const evidenceNode = yield* requireEvidenceNode(
      evidenceNodesById,
      glossaryTermCandidate.nodeId,
    );
    yield* requireUserStatement(evidenceNode);
    yield* requireUnusedKey(usedKeys.domainTerms, domainTerm.toLowerCase());
    yield* requireUnusedKey(usedKeys.codeTerms, codeTerm.toLowerCase());
    return {
      domainTerm,
      codeTerm,
      meaning,
      forbiddenSynonyms: filterMapNonEmpty(glossaryTermCandidate.forbiddenSynonyms, (text) =>
        text.trim(),
      ),
      provenance: {
        source: "memory",
        quote: verifiedQuote(glossaryTermCandidate.quote, evidenceNode.text),
        nodeId: glossaryTermCandidate.nodeId,
      },
    };
  });

/** Adds every candidate that passes `propose` to the progress and counts why the others were skipped. */
const collectProposals =
  <Candidate, Entry>(
    candidates: ReadonlyArray<Candidate>,
    propose: (candidate: Candidate, usedKeys: UsedWikiKeys) => Result.Result<Entry, SkipReason>,
    addProposal: (progress: ProposalProgress, entry: Entry) => ProposalProgress,
  ) =>
  (progress: ProposalProgress): ProposalProgress =>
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
  progress: ProposalProgress,
  payload: typeof WikiCandidates.Type,
  evidenceNodesById: EvidenceNodesById,
): ProposalProgress =>
  pipe(
    progress,
    collectProposals(
      Arr.getSomes(
        Arr.map(payload.domainPages, (candidate) => decodeDomainPageCandidate(candidate)),
      ),
      (page, usedKeys) => proposeDomainPage(page, evidenceNodesById, usedKeys),
      ({ proposed, usedKeys, ...rest }, page) => ({
        ...rest,
        proposed: { ...proposed, domainPages: [...proposed.domainPages, page] },
        usedKeys: { ...usedKeys, pageSlugs: HashSet.add(usedKeys.pageSlugs, page.slug) },
      }),
    ),
    collectProposals(
      Arr.getSomes(
        Arr.map(payload.domainRules, (candidate) => decodeDomainRuleCandidate(candidate)),
      ),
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
      Arr.getSomes(
        Arr.map(payload.knowledgeArticles, (candidate) =>
          decodeKnowledgeArticleCandidate(candidate),
        ),
      ),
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
      Arr.getSomes(Arr.map(payload.adrs, (candidate) => decodeAdrCandidate(candidate))),
      (adr, usedKeys) => proposeAdr(adr, evidenceNodesById, usedKeys),
      ({ proposed, usedKeys, ...rest }, adr) => ({
        ...rest,
        proposed: { ...proposed, adrs: [...proposed.adrs, adr] },
        usedKeys: { ...usedKeys, adrIds: HashSet.add(usedKeys.adrIds, adr.adrId) },
      }),
    ),
    collectProposals(
      Arr.getSomes(
        Arr.map(payload.glossaryTerms, (candidate) => decodeGlossaryTermCandidate(candidate)),
      ),
      (glossaryTermCandidate, usedKeys) =>
        proposeGlossaryTerm(glossaryTermCandidate, evidenceNodesById, usedKeys),
      ({ proposed, usedKeys, ...rest }, glossaryTerm) => ({
        ...rest,
        proposed: { ...proposed, glossaryTerms: [...proposed.glossaryTerms, glossaryTerm] },
        usedKeys: {
          ...usedKeys,
          domainTerms: HashSet.add(usedKeys.domainTerms, glossaryTerm.domainTerm.toLowerCase()),
          codeTerms: HashSet.add(usedKeys.codeTerms, glossaryTerm.codeTerm.toLowerCase()),
        },
      }),
    ),
  );

const notSupersededSql = `NOT EXISTS (
  SELECT 1 FROM interpretations interpretation
  WHERE interpretation.target_id = node.id AND interpretation.status = 'applied' AND interpretation.kind IN ('corrects', 'retracts')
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
    Effect.map(Ref.get(states), (statesByProject) =>
      Option.getOrElse(HashMap.get(statesByProject, projectId), () => idleState),
    );

  const updateState = (projectId: string, update: (current: ProjectJobState) => ProjectJobState) =>
    Ref.update(states, (statesByProject) => {
      const current = Option.getOrElse(HashMap.get(statesByProject, projectId), () => idleState);
      return HashMap.set(statesByProject, projectId, update(current));
    });

  const updateTracking = (
    projectId: string,
    update: (current: KnowledgeTrackingState) => KnowledgeTrackingState,
  ) => updateState(projectId, (current) => ({ ...current, tracking: update(current.tracking) }));

  const updateWikiState = (
    projectId: string,
    update: (current: WikiCompileState) => WikiCompileState,
  ) =>
    updateState(projectId, (current) => ({
      ...current,
      wikiCompilation: update(current.wikiCompilation),
    }));

  const countUnembedded = SqlSchema.findOne({
    Request: Schema.Struct({ projectId: Schema.String, embedder: Schema.String }),
    Result: CountRow,
    execute: ({ projectId, embedder: identity }) => sql`
      SELECT count(*) AS count FROM nodes node
      LEFT JOIN node_vectors node_vector ON node_vector.node_seq = node.seq AND node_vector.embedder = ${identity}
      WHERE node.project_id = ${projectId} AND node_vector.node_seq IS NULL
        AND ${meaningful} AND ${embeddedKind}`,
  });

  const curatedClusterRows = SqlSchema.findAll({
    Request: Schema.String,
    Result: ClusterNodeRow,
    execute: (projectId) => sql`
      SELECT node.id, node.kind, node.session_id, node.created_at, node.text
      FROM nodes node
      WHERE node.project_id = ${projectId}
        AND ${meaningful}
        AND ${notSuperseded}
        AND (
          node.kind IN ('note', 'plan')
          OR (
            node.kind = 'user'
            AND EXISTS (
              SELECT 1 FROM interpretations interpretation
              WHERE interpretation.node_id = node.id AND interpretation.status = 'applied' AND interpretation.kind IN ('corrects', 'retracts')
            )
          )
        )
      ORDER BY node.seq DESC
      LIMIT ${maxCuratedClusterNodes}`,
  });

  const topTopicsRows = SqlSchema.findAll({
    Request: Schema.String,
    Result: TopTopicRow,
    execute: (projectId) => sql`
      SELECT node.id, node.text AS label, count(edge.from_id) AS linked_count
      FROM nodes node
      JOIN edges edge ON edge.to_id = node.id AND edge.kind = 'about'
      WHERE node.project_id = ${projectId}
        AND node.kind = 'topic'
        AND ${meaningful}
      GROUP BY node.id
      HAVING count(edge.from_id) >= 2
      ORDER BY linked_count DESC, node.seq DESC
      LIMIT ${maxTopicClusters}`,
  });

  const topicMemberRows = SqlSchema.findAll({
    Request: Schema.Struct({ projectId: Schema.String, topicId: Schema.String }),
    Result: ClusterNodeRow,
    execute: ({ projectId, topicId }) => sql`
      SELECT node.id, node.kind, node.session_id, node.created_at, node.text
      FROM edges edge
      JOIN nodes node ON node.id = edge.from_id
      WHERE edge.to_id = ${topicId} AND edge.kind = 'about'
        AND node.project_id = ${projectId}
        AND ${meaningful}
        AND ${notSuperseded}
        AND node.kind IN ('note', 'plan', 'user')
      ORDER BY
        CASE node.kind WHEN 'user' THEN 0 WHEN 'note' THEN 1 ELSE 2 END,
        node.seq DESC
      LIMIT ${maxNodesPerCluster}`,
  });

  const fallbackUserRows = SqlSchema.findAll({
    Request: Schema.String,
    Result: ClusterNodeRow,
    execute: (projectId) => sql`
      SELECT node.id, node.kind, node.session_id, node.created_at, node.text
      FROM nodes node
      WHERE node.project_id = ${projectId}
        AND node.kind = 'user'
        AND ${meaningful}
        AND ${notSuperseded}
        AND length(node.text) >= 30
      ORDER BY node.seq DESC
      LIMIT ${maxFallbackClusters * maxNodesPerCluster * 2}`,
  });

  const coverage = (
    projectId: string,
  ): Effect.Effect<ProjectKnowledgeCoverage, KnowledgeJobError> =>
    Effect.all(
      [
        interpreter.projectCoverage(projectId),
        Effect.map(
          countUnembedded({ projectId, embedder: embedder.identity }),
          (countRow) => countRow.count,
        ),
      ],
      { concurrency: 1 },
    ).pipe(
      Effect.mapBoth({
        onSuccess: ([statementCoverage, unembeddedNodes]) => ({
          eligibleStatements: statementCoverage.eligibleStatements,
          trackedStatements: statementCoverage.trackedStatements,
          pendingStatements: statementCoverage.pendingStatements,
          unqueuedStatements: statementCoverage.unqueuedStatements,
          failedStatements: statementCoverage.failedStatements,
          unembeddedNodes,
        }),
        onFailure: () => KnowledgeJobError.make({ reason: "storage" }),
      }),
    );

  const listPendingWikiProposals = (projectId: string) =>
    Effect.map(wiki.listActiveOverlays(projectId, wikiProposalIdPrefix), (overlays) =>
      overlays.map(({ goalInstanceId, openedAt, entryCount }) => ({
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
        listPendingWikiProposals(projectId).pipe(
          Effect.mapError(() => KnowledgeJobError.make({ reason: "storage" })),
        ),
      ],
      { concurrency: 1 },
    ).pipe(
      Effect.map(([coverageNow, current, pendingWikiProposals]): ProjectKnowledgeJobsView => ({
        projectId,
        coverage: coverageNow,
        tracking: current.tracking,
        wikiCompilation: current.wikiCompilation,
        pendingWikiProposals,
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
                  onSuccess: (countRow) => countRow.count,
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
            const endedAt = yield* nowIso;
            const processed = yield* Ref.get(processedRef);
            const topicsAdded = yield* Ref.get(topicsRef);
            const correctionsAdded = yield* Ref.get(correctionsRef);
            const failedInRun = yield* Ref.get(failedRef);
            yield* updateTracking(projectId, () =>
              Exit.match(exit, {
                onSuccess: () =>
                  KnowledgeTrackingState.cases.completed.make({
                    startedAt,
                    completedAt: endedAt,
                    processed,
                    topicsAdded,
                    correctionsAdded,
                    failedInRun,
                  }),
                onFailure: (cause) =>
                  Cause.hasInterruptsOnly(cause)
                    ? KnowledgeTrackingState.cases.stopped.make({ at: endedAt, processed })
                    : KnowledgeTrackingState.cases.failed.make({
                        reason: Option.match(Cause.findErrorOption(cause), {
                          onNone: (): KnowledgeJobFailure => "internal",
                          onSome: (failure) => failure.reason,
                        }),
                        at: endedAt,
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

  const discardPendingWikiProposals = (projectId: string) =>
    Effect.flatMap(listPendingWikiProposals(projectId), (pending) =>
      Effect.forEach(pending, ({ proposalId }) => wiki.discardOverlay(proposalId), {
        concurrency: 1,
        discard: true,
      }),
    );

  const approveOverlayUnlessGlossaryOnly = (projectId: string, proposalId: string) =>
    wiki
      .approveOverlay(projectId, proposalId)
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
        const recentUserNodes = yield* fallbackUserRows(projectId);
        const bySession = MutableHashMap.empty<string, Array<typeof ClusterNodeRow.Type>>();
        for (const userNode of recentUserNodes) {
          const key = userNode.session_id ?? "none";
          const existing: Array<typeof ClusterNodeRow.Type> = Option.getOrElse(
            MutableHashMap.get(bySession, key),
            () => [],
          );
          if (existing.length < maxNodesPerCluster) {
            existing.push(userNode);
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

  const askModelForWikiCandidates = (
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
        system: memoryPrompts.wikiCandidateInstructions,
        prompt: `Evidence cluster (JSON): ${encodedPrompt}`,
      }).pipe(
        Stream.timeoutOrElse({
          duration: modelSilenceLimit,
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
      return decodeWikiCandidates(answer.match(/\{[\s\S]*\}/)?.[0] ?? "");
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

        const initialProgress: ProposalProgress = {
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
              Iterable.map(baseView.knowledgeArticles, ({ value }) => value.slug),
            ),
            adrIds: HashSet.fromIterable(Iterable.map(baseView.adrs, ({ value }) => value.adrId)),
            domainTerms: HashSet.fromIterable(
              Iterable.map(baseView.glossaryTerms, ({ value }) => value.domainTerm.toLowerCase()),
            ),
            codeTerms: HashSet.fromIterable(
              Iterable.map(baseView.glossaryTerms, ({ value }) => value.codeTerm.toLowerCase()),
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
                phase: "proposing",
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
              const progressAfterCluster = yield* askModelForWikiCandidates(
                runtime,
                selection,
                cluster,
                existingWiki,
              ).pipe(
                Effect.map((wikiCandidates): ProposalProgress =>
                  Option.match(wikiCandidates, {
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
                    : Effect.succeed<ProposalProgress>({
                        ...progress,
                        modelFailuresInARow: progress.modelFailuresInARow + 1,
                      }),
                ),
              );
              yield* updateWikiState(projectId, (current) =>
                WikiCompileState.guards.running(current)
                  ? WikiCompileState.cases.running.make({
                      startedAt,
                      phase: "proposing",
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
                phase: "saving_proposal",
                clustersDone: clusters.length,
                clustersTotal: clusters.length,
                entriesPrepared: totalEntries,
              })
            : current,
        );

        const proposalId = `${wikiProposalIdPrefix}${yield* crypto.uuidV4()}`;
        const writeInOrder = { concurrency: 1, discard: true } as const;
        const glossaryTermsWritten = yield* Effect.gen(function* () {
          yield* discardPendingWikiProposals(projectId);
          yield* wiki.openOverlay(projectId, proposalId);
          yield* Effect.forEach(
            proposed.domainPages,
            (page) => wiki.putDomainPage(projectId, proposalId, page),
            writeInOrder,
          );
          yield* Effect.forEach(
            proposed.domainRules,
            (rule) => wiki.putDomainRule(projectId, proposalId, rule),
            writeInOrder,
          );
          yield* Effect.forEach(
            proposed.knowledgeArticles,
            (article) => wiki.putKnowledgeArticle(projectId, proposalId, article),
            writeInOrder,
          );
          yield* Effect.forEach(
            proposed.adrs,
            (adr) => wiki.putAdr(projectId, proposalId, adr),
            writeInOrder,
          );
          const glossaryWrites = yield* Effect.forEach(
            proposed.glossaryTerms,
            (glossaryTerm) =>
              wiki.putGlossaryTerm(projectId, proposalId, glossaryTerm).pipe(
                Effect.as(true),
                Effect.catchTag("GlossaryTermTaken", () => Effect.succeed(false)),
              ),
            { concurrency: 1 },
          );
          return Arr.countBy(glossaryWrites, (wasWritten) => wasWritten);
        }).pipe(
          Effect.onError(() => wiki.discardOverlay(proposalId).pipe(Effect.ignore)),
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
            const endedAt = yield* nowIso;
            yield* updateWikiState(projectId, () =>
              Exit.match(exit, {
                onSuccess: (summary) =>
                  WikiCompileState.cases.completed.make({
                    startedAt,
                    completedAt: endedAt,
                    clustersProcessed: summary.clustersProcessed,
                    added: summary.added,
                    skippedImpure: summary.skippedImpure,
                    skippedWithoutUserStatement: summary.skippedWithoutUserStatement,
                    skippedNonReusableKnowledge: summary.skippedNonReusableKnowledge,
                  }),
                onFailure: (cause) =>
                  Cause.hasInterruptsOnly(cause)
                    ? WikiCompileState.cases.stopped.make({ at: endedAt })
                    : WikiCompileState.cases.failed.make({
                        reason: Option.match(Cause.findErrorOption(cause), {
                          onNone: (): KnowledgeJobFailure => "internal",
                          onSome: (failure) => failure.reason,
                        }),
                        at: endedAt,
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
    const claimed = yield* Ref.modify(states, (statesByProject) => {
      const current = Option.getOrElse(HashMap.get(statesByProject, projectId), () => idleState);
      if (KnowledgeTrackingState.guards.running(current.tracking)) {
        return [false, statesByProject] as const;
      }
      return [
        true,
        HashMap.set(statesByProject, projectId, {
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
    const claimed = yield* Ref.modify(states, (statesByProject) => {
      const current = Option.getOrElse(HashMap.get(statesByProject, projectId), () => idleState);
      if (WikiCompileState.guards.running(current.wikiCompilation)) {
        return [false, statesByProject] as const;
      }
      return [
        true,
        HashMap.set(statesByProject, projectId, {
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

  const requirePendingWikiProposal = (projectId: string, proposalId: string) =>
    Effect.gen(function* () {
      const overlay = proposalId.startsWith(wikiProposalIdPrefix)
        ? yield* wiki
            .activeOverlay(projectId, proposalId)
            .pipe(Effect.mapError(() => KnowledgeJobError.make({ reason: "storage" })))
        : Option.none();
      if (Option.isNone(overlay)) return yield* WikiProposalNotPending.make({ proposalId });
    });

  const approveWikiProposal = Effect.fn("ProjectKnowledgeJobs.approveWikiProposal")(function* (
    projectId: string,
    proposalId: string,
  ) {
    yield* requirePendingWikiProposal(projectId, proposalId);
    yield* approveOverlayUnlessGlossaryOnly(projectId, proposalId).pipe(
      Effect.andThen(wiki.promoteOverlay(proposalId)),
      Effect.mapError(() => KnowledgeJobError.make({ reason: "storage" })),
    );
    return yield* status(projectId);
  });

  const discardWikiProposal = Effect.fn("ProjectKnowledgeJobs.discardWikiProposal")(function* (
    projectId: string,
    proposalId: string,
  ) {
    yield* requirePendingWikiProposal(projectId, proposalId);
    yield* wiki
      .discardOverlay(proposalId)
      .pipe(Effect.mapError(() => KnowledgeJobError.make({ reason: "storage" })));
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
