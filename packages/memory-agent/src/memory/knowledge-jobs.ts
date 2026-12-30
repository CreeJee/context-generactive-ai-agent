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
  Option,
  pipe,
  Record,
  Ref,
  Result,
  Schema,
  Stream,
} from "effect";
import { SecureRandom } from "effect/crypto";
import { SqlClient, SqlSchema } from "effect/sql";
import {
  KnowledgeJobFailure,
  KnowledgeTrackingState,
  type ProjectKnowledgeCoverage,
  type ProjectKnowledgeJobsView,
  type WikiProposalJobAdded,
  WikiProposalJobState,
} from "../api/engine-api/projects.ts";
import { JsonValue } from "../json.ts";
import { singleAnswerParts } from "../model/single-call.ts";
import { ActiveProvider } from "../providers/active-provider.ts";
import { AuthConnectionState, type ModelSelection } from "../providers/contracts.ts";
import {
  type Adr,
  AdrStatus,
  type DomainRule,
  type WikiVocabularyEntry,
  type KnowledgeArticle,
  RejectedAlternative,
} from "../wiki/contracts.ts";
import { domainLayerImpurity, knowledgeLayerImpurity, Wiki } from "../wiki/wiki.ts";
import { Embedder } from "./embedding/embedder.ts";
import { Indexer } from "./embedding/indexer.ts";
import { Interpreter } from "./interpreter.ts";
import { memoryPrompts } from "./prompts.ts";
import { embeddedKindFilter, meaningfulEntryFilter } from "./maintenance-rules.ts";

const trackingIndexBatchPasses = 20;
const trackingLexicalBudget = 128;
const trackingVectorBudget = 64;
const maxTopicClusters = 8;
const maxFallbackClusters = 6;
const maxEntriesPerCluster = 12;
const maxCuratedClusterEntries = 20;
const maxNodeTextChars = 1_500;
const maxModelFailuresInARow = 2;
const modelSilenceLimit = Duration.seconds(90);

const encodePromptJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

const mapNonEmptyStrings = (items: ReadonlyArray<string>, transform: (item: string) => string) =>
  Arr.dedupe(
    Arr.filterMap(items, (text) => {
      const next = transform(text);
      return next.length > 0 ? Result.succeed(next) : Result.failVoid;
    }),
  );

/** A list the model may leave out of its answer. */
const listOrEmpty = <Item extends Schema.Top>(item: Item) =>
  Schema.Array(item).pipe(Schema.withDecodingDefaultTypeKey(Effect.succeed([])));

const DomainPageCandidate = Schema.Struct({
  slug: Schema.String,
  title: Schema.String,
  summary: Schema.String,
  memoryEntryId: Schema.String,
  quote: Schema.optional(Schema.String),
});
const DomainRuleCandidate = Schema.Struct({
  slug: Schema.String,
  ruleId: Schema.String,
  body: Schema.String,
  memoryEntryId: Schema.String,
  quote: Schema.optional(Schema.String),
});
const KnowledgeArticleCandidate = Schema.Struct({
  slug: Schema.String,
  title: Schema.String,
  summary: Schema.String,
  body: Schema.String,
  isReusable: Schema.optional(Schema.Boolean),
  relatedDomainSlugs: listOrEmpty(Schema.String),
  memoryEntryId: Schema.String,
  quote: Schema.optional(Schema.String),
});
const AdrCandidate = Schema.Struct({
  adrId: Schema.String,
  title: Schema.String,
  problem: Schema.String,
  decision: Schema.String,
  rejectedAlternatives: listOrEmpty(RejectedAlternative),
  invariants: listOrEmpty(Schema.String),
  relatedDomainSlugs: listOrEmpty(Schema.String),
  modulePaths: listOrEmpty(Schema.String),
  memoryEntryId: Schema.optional(Schema.String),
  quote: Schema.optional(Schema.String),
});
const VocabularyEntryCandidate = Schema.Struct({
  koreanName: Schema.String,
  englishName: Schema.String,
  meaning: Schema.String,
  forbiddenSynonyms: listOrEmpty(Schema.String),
  memoryEntryId: Schema.String,
  quote: Schema.optional(Schema.String),
});

const WikiCandidates = Schema.Struct({
  domainPages: listOrEmpty(JsonValue),
  domainRules: listOrEmpty(JsonValue),
  knowledgeArticles: listOrEmpty(JsonValue),
  adrs: listOrEmpty(JsonValue),
  vocabularyEntries: listOrEmpty(JsonValue),
});

const decodeWikiCandidates = Schema.decodeUnknownOption(Schema.fromJsonString(WikiCandidates));

const CountRow = Schema.Struct({ count: Schema.Finite });
const ClusterEntryRow = Schema.Struct({
  id: Schema.String,
  kind: Schema.String,
  session_id: Schema.NullOr(Schema.String),
  created_at: Schema.String,
  text: Schema.String,
});
const TopTopicRow = Schema.Struct({ id: Schema.String, label: Schema.String });

type EvidenceEntry = typeof ClusterEntryRow.Type;

interface EvidenceCluster {
  readonly label: string;
  readonly memoryEntries: ReadonlyArray<EvidenceEntry>;
}

interface ProjectJobState {
  readonly tracking: KnowledgeTrackingState;
  readonly wikiProposalJob: WikiProposalJobState;
}

const idleState: ProjectJobState = {
  tracking: KnowledgeTrackingState.cases.idle.make({}),
  wikiProposalJob: WikiProposalJobState.cases.idle.make({}),
};

const emptyAdded: WikiProposalJobAdded = {
  domainPages: 0,
  domainRules: 0,
  knowledgeArticles: 0,
  adrs: 0,
  vocabularyEntries: 0,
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
  reason: KnowledgeJobFailure,
}) {}

/** Fails with `reason` whatever the effect failed with. */
const asJobFailure =
  (reason: KnowledgeJobFailure) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.mapError(effect, () => KnowledgeJobError.make({ reason }));

/** Why a run that nobody stopped did not finish. */
const failureReason = (cause: Cause.Cause<KnowledgeJobError>): KnowledgeJobFailure =>
  Option.match(Cause.findErrorOption(cause), {
    onNone: () => "internal",
    onSome: ({ reason }) => reason,
  });

/** The wiki proposal to approve or discard is not waiting for a decision. */
export class WikiProposalNotPending extends Schema.TaggedError<
  WikiProposalNotPending,
  { readonly brand: unique symbol }
>()("WikiProposalNotPending", {
  proposalId: Schema.String,
}) {}

const isUserStatement = (memoryEntry: { readonly kind: string }) => memoryEntry.kind === "user";

type EvidenceEntriesById = HashMap.HashMap<string, EvidenceEntry>;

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
  readonly vocabularyEntries: ReadonlyArray<WikiVocabularyEntry>;
}

interface UsedWikiKeys {
  readonly pageSlugs: HashSet.HashSet<string>;
  readonly ruleKeys: HashSet.HashSet<string>;
  readonly knowledgeSlugs: HashSet.HashSet<string>;
  readonly adrIds: HashSet.HashSet<string>;
  readonly koreanNames: HashSet.HashSet<string>;
  readonly englishNames: HashSet.HashSet<string>;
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
  proposed.vocabularyEntries.length;

const ruleKeyOf = (slug: string, ruleId: string) => `${slug}/${ruleId}`;

const requireNonEmpty = (text: string): Result.Result<string, SkipReason> =>
  text.length > 0 ? Result.succeed(text) : Result.fail("unusable");

const requireUnusedKey = (
  usedKeys: HashSet.HashSet<string>,
  key: string,
): Result.Result<string, SkipReason> =>
  HashSet.has(usedKeys, key) ? Result.fail("alreadyInWiki") : Result.succeed(key);

const requireEvidenceEntry = (evidenceEntriesById: EvidenceEntriesById, memoryEntryId: string) =>
  Result.fromOption(HashMap.get(evidenceEntriesById, memoryEntryId), (): SkipReason => "unusable");

const requireUserStatement = (
  memoryEntry: EvidenceEntry,
): Result.Result<EvidenceEntry, SkipReason> =>
  isUserStatement(memoryEntry) ? Result.succeed(memoryEntry) : Result.fail("withoutUserStatement");

const requirePure = <Impurity>(
  impurity: Option.Option<Impurity>,
): Result.Result<void, SkipReason> =>
  Option.isSome(impurity) ? Result.fail("impure") : Result.succeed(undefined);

const proposeDomainPage = (
  page: typeof DomainPageCandidate.Type,
  evidenceEntriesById: EvidenceEntriesById,
  usedKeys: UsedWikiKeys,
): Result.Result<ProposedDomainPage, SkipReason> =>
  Result.gen(function* () {
    const slug = yield* requireNonEmpty(normalizeSlug(page.slug));
    const evidenceEntry = yield* requireEvidenceEntry(evidenceEntriesById, page.memoryEntryId);
    yield* requireUnusedKey(usedKeys.pageSlugs, slug);
    yield* requireUserStatement(evidenceEntry);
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
  evidenceEntriesById: EvidenceEntriesById,
  usedKeys: UsedWikiKeys,
): Result.Result<DomainRule, SkipReason> =>
  Result.gen(function* () {
    const slug = yield* requireNonEmpty(normalizeSlug(rule.slug));
    const ruleId = yield* requireNonEmpty(normalizeKey(rule.ruleId));
    const evidenceEntry = yield* requireEvidenceEntry(evidenceEntriesById, rule.memoryEntryId);
    yield* requireUnusedKey(usedKeys.ruleKeys, ruleKeyOf(slug, ruleId));
    yield* requireUserStatement(evidenceEntry);
    const body = yield* requireNonEmpty(rule.body.trim().slice(0, 1_500));
    yield* requirePure(domainLayerImpurity([["body", body]]));
    return {
      slug,
      ruleId,
      body,
      provenance: {
        source: "memory",
        quote: verifiedQuote(rule.quote, evidenceEntry.text),
        memoryEntryId: rule.memoryEntryId,
      },
    };
  });

const proposeKnowledgeArticle = (
  article: typeof KnowledgeArticleCandidate.Type,
  evidenceEntriesById: EvidenceEntriesById,
  usedKeys: UsedWikiKeys,
): Result.Result<KnowledgeArticle, SkipReason> =>
  Result.gen(function* () {
    const slug = yield* requireNonEmpty(normalizeSlug(article.slug));
    const evidenceEntry = yield* requireEvidenceEntry(evidenceEntriesById, article.memoryEntryId);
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
      relatedDomainSlugs: mapNonEmptyStrings(article.relatedDomainSlugs, normalizeSlug),
      provenance: {
        source: "memory",
        quote: verifiedQuote(article.quote, evidenceEntry.text),
        memoryEntryId: article.memoryEntryId,
      },
    };
  });

const proposeAdr = (
  adr: typeof AdrCandidate.Type,
  evidenceEntriesById: EvidenceEntriesById,
  usedKeys: UsedWikiKeys,
): Result.Result<Adr, SkipReason> =>
  Result.gen(function* () {
    const adrId = yield* requireNonEmpty(normalizeKey(adr.adrId));
    yield* requireUnusedKey(usedKeys.adrIds, adrId);
    const evidenceEntry = Option.flatMap(
      Option.fromUndefinedOr(adr.memoryEntryId),
      (memoryEntryId) => HashMap.get(evidenceEntriesById, memoryEntryId),
    );
    yield* Result.fromOption(evidenceEntry, (): SkipReason => "withoutUserStatement").pipe(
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
      invariants: mapNonEmptyStrings(adr.invariants, (text) => text.trim()),
      relatedDomainSlugs: mapNonEmptyStrings(adr.relatedDomainSlugs, normalizeSlug),
      modulePaths: mapNonEmptyStrings(adr.modulePaths, (text) => text.trim()),
    };
  });

const proposeVocabularyEntry = (
  vocabularyEntryCandidate: typeof VocabularyEntryCandidate.Type,
  evidenceEntriesById: EvidenceEntriesById,
  usedKeys: UsedWikiKeys,
): Result.Result<WikiVocabularyEntry, SkipReason> =>
  Result.gen(function* () {
    const koreanName = yield* requireNonEmpty(
      vocabularyEntryCandidate.koreanName.trim().slice(0, 100),
    );
    const englishName = yield* requireNonEmpty(
      vocabularyEntryCandidate.englishName.trim().slice(0, 100),
    );
    const meaning = yield* requireNonEmpty(vocabularyEntryCandidate.meaning.trim().slice(0, 600));
    const evidenceEntry = yield* requireEvidenceEntry(
      evidenceEntriesById,
      vocabularyEntryCandidate.memoryEntryId,
    );
    yield* requireUserStatement(evidenceEntry);
    yield* requireUnusedKey(usedKeys.koreanNames, koreanName.toLowerCase());
    yield* requireUnusedKey(usedKeys.englishNames, englishName.toLowerCase());
    return {
      koreanName,
      englishName,
      meaning,
      forbiddenSynonyms: mapNonEmptyStrings(vocabularyEntryCandidate.forbiddenSynonyms, (text) =>
        text.trim(),
      ),
      provenance: {
        source: "memory",
        quote: verifiedQuote(vocabularyEntryCandidate.quote, evidenceEntry.text),
        memoryEntryId: vocabularyEntryCandidate.memoryEntryId,
      },
    };
  });

/**
 * Adds every candidate that passes `propose` to the progress and counts why the others were
 * skipped. A candidate `schema` cannot decode is left out.
 */
const collectProposals =
  <Candidate extends Schema.Top & { readonly DecodingServices: never }, Entry>(
    candidates: ReadonlyArray<JsonValue>,
    schema: Candidate,
    propose: (
      candidate: Candidate["Type"],
      usedKeys: UsedWikiKeys,
    ) => Result.Result<Entry, SkipReason>,
    addProposal: (progress: ProposalProgress, entry: Entry) => ProposalProgress,
  ) =>
  (progress: ProposalProgress): ProposalProgress =>
    pipe(
      candidates,
      Arr.map((candidate) => Schema.decodeOption(schema)(candidate)),
      Arr.getSomes,
      Arr.reduce(progress, (current, candidate) =>
        Result.match(propose(candidate, current.usedKeys), {
          onSuccess: (entry) => addProposal(current, entry),
          onFailure: (reason) => ({
            ...current,
            skipped: { ...current.skipped, [reason]: current.skipped[reason] + 1 },
          }),
        }),
      ),
    );

const collectPayloadProposals = (
  progress: ProposalProgress,
  payload: typeof WikiCandidates.Type,
  evidenceEntriesById: EvidenceEntriesById,
): ProposalProgress =>
  pipe(
    progress,
    collectProposals(
      payload.domainPages,
      DomainPageCandidate,
      (page, usedKeys) => proposeDomainPage(page, evidenceEntriesById, usedKeys),
      ({ proposed, usedKeys, ...rest }, page) => ({
        ...rest,
        proposed: { ...proposed, domainPages: [...proposed.domainPages, page] },
        usedKeys: { ...usedKeys, pageSlugs: HashSet.add(usedKeys.pageSlugs, page.slug) },
      }),
    ),
    collectProposals(
      payload.domainRules,
      DomainRuleCandidate,
      (rule, usedKeys) => proposeDomainRule(rule, evidenceEntriesById, usedKeys),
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
      payload.knowledgeArticles,
      KnowledgeArticleCandidate,
      (article, usedKeys) => proposeKnowledgeArticle(article, evidenceEntriesById, usedKeys),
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
      payload.adrs,
      AdrCandidate,
      (adr, usedKeys) => proposeAdr(adr, evidenceEntriesById, usedKeys),
      ({ proposed, usedKeys, ...rest }, adr) => ({
        ...rest,
        proposed: { ...proposed, adrs: [...proposed.adrs, adr] },
        usedKeys: { ...usedKeys, adrIds: HashSet.add(usedKeys.adrIds, adr.adrId) },
      }),
    ),
    collectProposals(
      payload.vocabularyEntries,
      VocabularyEntryCandidate,
      (vocabularyEntryCandidate, usedKeys) =>
        proposeVocabularyEntry(vocabularyEntryCandidate, evidenceEntriesById, usedKeys),
      ({ proposed, usedKeys, ...rest }, vocabularyEntry) => ({
        ...rest,
        proposed: {
          ...proposed,
          vocabularyEntries: [...proposed.vocabularyEntries, vocabularyEntry],
        },
        usedKeys: {
          ...usedKeys,
          koreanNames: HashSet.add(usedKeys.koreanNames, vocabularyEntry.koreanName.toLowerCase()),
          englishNames: HashSet.add(
            usedKeys.englishNames,
            vocabularyEntry.englishName.toLowerCase(),
          ),
        },
      }),
    ),
  );

const notSupersededSql = `NOT EXISTS (
  SELECT 1 FROM interpretations interpretation
  WHERE interpretation.target_id = memory_entry.id AND interpretation.status = 'applied' AND interpretation.kind IN ('corrects', 'retracts')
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
  const meaningful = sql.literal(meaningfulEntryFilter);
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
    update: (current: WikiProposalJobState) => WikiProposalJobState,
  ) =>
    updateState(projectId, (current) => ({
      ...current,
      wikiProposalJob: update(current.wikiProposalJob),
    }));

  const countUnembedded = SqlSchema.findOne({
    Request: Schema.Struct({ projectId: Schema.String, embedder: Schema.String }),
    Result: CountRow,
    execute: ({ projectId, embedder: identity }) => sql`
      SELECT count(*) AS count FROM memory_entries memory_entry
      LEFT JOIN memory_entry_vectors memory_entry_vector ON memory_entry_vector.memory_entry_seq = memory_entry.seq AND memory_entry_vector.embedder = ${identity}
      WHERE memory_entry.project_id = ${projectId} AND memory_entry_vector.memory_entry_seq IS NULL
        AND ${meaningful} AND ${embeddedKind}`,
  });

  const curatedClusterRows = SqlSchema.findAll({
    Request: Schema.String,
    Result: ClusterEntryRow,
    execute: (projectId) => sql`
      SELECT memory_entry.id, memory_entry.kind, memory_entry.session_id, memory_entry.created_at, memory_entry.text
      FROM memory_entries memory_entry
      WHERE memory_entry.project_id = ${projectId}
        AND ${meaningful}
        AND ${notSuperseded}
AND (
  memory_entry.kind IN ('note', 'plan')
  OR (
    memory_entry.kind = 'user'
    AND EXISTS (
      SELECT 1 FROM interpretations interpretation
      WHERE interpretation.memory_entry_id = memory_entry.id AND interpretation.status = 'applied' AND interpretation.kind IN ('corrects', 'retracts')
    )
  )
)
      ORDER BY memory_entry.seq DESC
      LIMIT ${maxCuratedClusterEntries}`,
  });

  const topTopicsRows = SqlSchema.findAll({
    Request: Schema.String,
    Result: TopTopicRow,
    execute: (projectId) => sql`
      SELECT memory_entry.id, memory_entry.text AS label
      FROM memory_entries memory_entry
      JOIN memory_links memory_link ON memory_link.to_id = memory_entry.id AND memory_link.kind = 'about'
      WHERE memory_entry.project_id = ${projectId}
        AND memory_entry.kind = 'topic'
        AND ${meaningful}
      GROUP BY memory_entry.id
      HAVING count(memory_link.from_id) >= 2
      ORDER BY count(memory_link.from_id) DESC, memory_entry.seq DESC
      LIMIT ${maxTopicClusters}`,
  });

  const topicMemberRows = SqlSchema.findAll({
    Request: Schema.Struct({ projectId: Schema.String, topicId: Schema.String }),
    Result: ClusterEntryRow,
    execute: ({ projectId, topicId }) => sql`
      SELECT memory_entry.id, memory_entry.kind, memory_entry.session_id, memory_entry.created_at, memory_entry.text
      FROM memory_links memory_link
      JOIN memory_entries memory_entry ON memory_entry.id = memory_link.from_id
      WHERE memory_link.to_id = ${topicId} AND memory_link.kind = 'about'
        AND memory_entry.project_id = ${projectId}
        AND ${meaningful}
        AND ${notSuperseded}
AND memory_entry.kind IN ('note', 'plan', 'user')
      ORDER BY
CASE memory_entry.kind WHEN 'user' THEN 0 WHEN 'note' THEN 1 ELSE 2 END,
memory_entry.seq DESC
      LIMIT ${maxEntriesPerCluster}`,
  });

  const fallbackUserRows = SqlSchema.findAll({
    Request: Schema.String,
    Result: ClusterEntryRow,
    execute: (projectId) => sql`
      SELECT memory_entry.id, memory_entry.kind, memory_entry.session_id, memory_entry.created_at, memory_entry.text
      FROM memory_entries memory_entry
      WHERE memory_entry.project_id = ${projectId}
        AND memory_entry.kind = 'user'
        AND ${meaningful}
        AND ${notSuperseded}
AND length(memory_entry.text) >= 30
      ORDER BY memory_entry.seq DESC
      LIMIT ${maxFallbackClusters * maxEntriesPerCluster * 2}`,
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
        onSuccess: ([statementCoverage, unembeddedEntries]) => ({
          eligibleStatements: statementCoverage.eligibleStatements,
          trackedStatements: statementCoverage.trackedStatements,
          pendingStatements: statementCoverage.pendingStatements,
          unqueuedStatements: statementCoverage.unqueuedStatements,
          failedStatements: statementCoverage.failedStatements,
          unembeddedEntries,
        }),
        onFailure: () => KnowledgeJobError.make({ reason: "storage" }),
      }),
    );

  const status = (projectId: string) =>
    Effect.all(
      [
        coverage(projectId),
        getState(projectId),
        wiki.listPendingWikiProposals(projectId).pipe(asJobFailure("storage")),
      ],
      { concurrency: 1 },
    ).pipe(
      Effect.map(([coverageNow, current, pendingWikiProposals]): ProjectKnowledgeJobsView => ({
        projectId,
        coverage: coverageNow,
        tracking: current.tracking,
        wikiProposalJob: current.wikiProposalJob,
        pendingWikiProposals,
      })),
    );

  const resolveKnowledgeModel = (
    preferredRoles: ReadonlyArray<"planner" | "improvement">,
  ): Effect.Effect<
    {
      readonly selection: ModelSelection;
      readonly runtime: Effect.Success<ReturnType<typeof active.resolve>>["services"]["runtime"];
    },
    KnowledgeJobError
  > =>
    Effect.gen(function* () {
      // The first of the roles that has a model of its own, or the model every role falls back to.
      const chosen = yield* Effect.reduce(
        [...preferredRoles.map((role) => active.selectedFor(role)), active.selected],
        (): ModelSelection | null => null,
        (found, selected) => (found === null ? selected : Effect.succeed(found)),
      ).pipe(asJobFailure("model_unavailable"));
      if (chosen === null) {
        return yield* KnowledgeJobError.make({ reason: "model_unavailable" });
      }
      const auth = yield* active.auth(chosen);
      if (!AuthConnectionState.$is("signed-in")(auth)) {
        return yield* KnowledgeJobError.make({ reason: "model_unavailable" });
      }
      const { services } = yield* active.resolve(chosen).pipe(asJobFailure("model_unavailable"));
      return { selection: chosen, runtime: services.runtime };
    });

  const runTracking = (projectId: string, startedAt: string, retryFailed: boolean) =>
    Effect.gen(function* () {
      const progressRef = yield* Ref.make({
        processed: 0,
        topicsAdded: 0,
        correctionsAdded: 0,
        failedInRun: 0,
        modelFailuresInARow: 0,
      });

      const reportInterpreting = (pendingAtStart: number) =>
        Effect.flatMap(
          Ref.get(progressRef),
          ({ processed, topicsAdded, correctionsAdded, failedInRun }) =>
            updateTracking(projectId, (current) =>
              KnowledgeTrackingState.guards.running(current)
                ? KnowledgeTrackingState.cases.running.make({
                    startedAt,
                    phase: "interpreting",
                    done: Math.min(processed, pendingAtStart),
                    total: Math.max(processed, pendingAtStart),
                    topicsAdded,
                    correctionsAdded,
                    failedInRun,
                  })
                : current,
            ),
        );

      const work = Effect.gen(function* () {
        const { selection } = yield* resolveKnowledgeModel(["improvement"]);
        yield* interpreter
          .enqueueProjectBacklog(projectId, { retryFailed })
          .pipe(asJobFailure("storage"));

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
              yield* indexer.lexicalUpTo(trackingLexicalBudget).pipe(asJobFailure("embedding"));
              yield* indexer.indexUpTo(trackingVectorBudget).pipe(asJobFailure("embedding"));
            }),
          { concurrency: 1 },
        );

        const { pendingStatements } = yield* interpreter
          .projectCoverage(projectId)
          .pipe(asJobFailure("storage"));
        yield* reportInterpreting(pendingStatements);

        if (pendingStatements > 0) {
          yield* Effect.repeat(
            Effect.gen(function* () {
              const result = yield* interpreter
                .runOneProjectBatch(projectId, selection)
                .pipe(asJobFailure("storage"));
              const { modelFailuresInARow } = yield* Ref.updateAndGet(progressRef, (progress) => ({
                processed: progress.processed + result.interpreted + result.failed,
                topicsAdded: progress.topicsAdded + result.topicsAdded,
                correctionsAdded: progress.correctionsAdded + result.correctionsAdded,
                failedInRun: progress.failedInRun + result.failed,
                modelFailuresInARow: result.modelFailed ? progress.modelFailuresInARow + 1 : 0,
              }));
              if (modelFailuresInARow >= maxModelFailuresInARow) {
                return yield* KnowledgeJobError.make({ reason: "model_unreachable" });
              }
              yield* reportInterpreting(pendingStatements);
              return result.hasMore;
            }),
            { while: (hasMore) => hasMore },
          );
        }
      });

      yield* work.pipe(
        Effect.onExit((exit) =>
          Effect.gen(function* () {
            const endedAt = yield* nowIso;
            const { processed, topicsAdded, correctionsAdded, failedInRun } =
              yield* Ref.get(progressRef);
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
                        reason: failureReason(cause),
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

  const approveOverlayUnlessVocabularyOnly = (projectId: string, proposalId: string) =>
    wiki
      .approveOverlay(projectId, proposalId)
      .pipe(Effect.catchTag("OverlayEmpty", () => Effect.void));

  const gatherClusters = (projectId: string) =>
    Effect.gen(function* () {
      const curated: EvidenceCluster = {
        label: "Curated notes, plans, and corrections",
        memoryEntries: yield* curatedClusterRows(projectId),
      };
      const topics = yield* Effect.forEach(
        yield* topTopicsRows(projectId),
        (topic) =>
          Effect.map(
            topicMemberRows({ projectId, topicId: topic.id }),
            (memoryEntries): EvidenceCluster => ({
              label: `Topic: ${topic.label}`,
              memoryEntries,
            }),
          ),
        { concurrency: 1 },
      );
      const clusters = [curated, ...topics].filter(({ memoryEntries }) => memoryEntries.length > 0);
      if (clusters.length > 0) return clusters;
      const recentStatements = yield* fallbackUserRows(projectId);
      const conversations = Record.toEntries(
        Arr.groupBy(recentStatements, (memoryEntry) => memoryEntry.session_id ?? "none"),
      );
      return Arr.take(conversations, maxFallbackClusters).map(
        ([sessionId, memoryEntries], index): EvidenceCluster => ({
          label: `Conversation ${index + 1} (${sessionId.slice(0, 8)})`,
          memoryEntries: Arr.take(memoryEntries, maxEntriesPerCluster),
        }),
      );
    }).pipe(asJobFailure("storage"));

  interface ExistingWikiSummary {
    readonly domainSlugs: ReadonlyArray<string>;
    readonly knowledgeSlugs: ReadonlyArray<string>;
    readonly adrIds: ReadonlyArray<string>;
    readonly vocabularyEntries: ReadonlyArray<string>;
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
        memoryEntries: cluster.memoryEntries.map((memoryEntry) => ({
          memoryEntryId: memoryEntry.id,
          kind: memoryEntry.kind,
          createdAt: memoryEntry.created_at,
          text: memoryEntry.text.slice(0, maxNodeTextChars),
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

  const runWikiProposalJob = (projectId: string, startedAt: string) =>
    Effect.gen(function* () {
      const reportRunning = (progress: {
        readonly phase: "proposing" | "saving_proposal";
        readonly clustersDone: number;
        readonly clustersTotal: number;
        readonly entriesPrepared: number;
      }) =>
        updateWikiState(projectId, (current) =>
          WikiProposalJobState.guards.running(current)
            ? WikiProposalJobState.cases.running.make({ startedAt, ...progress })
            : current,
        );

      const work = Effect.gen(function* () {
        const { selection, runtime } = yield* resolveKnowledgeModel(["planner", "improvement"]);
        const baseKeys = yield* wiki.readBaseKeys(projectId).pipe(asJobFailure("storage"));
        const clusters = yield* gatherClusters(projectId);
        const clustersProcessed = clusters.length;

        const initialProgress: ProposalProgress = {
          proposed: {
            domainPages: [],
            domainRules: [],
            knowledgeArticles: [],
            adrs: [],
            vocabularyEntries: [],
          },
          usedKeys: {
            pageSlugs: HashSet.fromIterable(baseKeys.pageSlugs),
            ruleKeys: HashSet.fromIterable(baseKeys.ruleKeys),
            knowledgeSlugs: HashSet.fromIterable(baseKeys.knowledgeSlugs),
            adrIds: HashSet.fromIterable(baseKeys.adrIds),
            koreanNames: HashSet.fromIterable(baseKeys.koreanNames),
            englishNames: HashSet.fromIterable(baseKeys.englishNames),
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

        yield* reportRunning({
          phase: "proposing",
          clustersDone: 0,
          clustersTotal: clusters.length,
          entriesPrepared: 0,
        });

        const { proposed, skipped } = yield* Effect.reduce(
          clusters,
          () => initialProgress,
          (progress, cluster, index) =>
            Effect.gen(function* () {
              const existingWiki: ExistingWikiSummary = {
                domainSlugs: Arr.take(Arr.fromIterable(progress.usedKeys.pageSlugs), 40),
                knowledgeSlugs: Arr.take(Arr.fromIterable(progress.usedKeys.knowledgeSlugs), 40),
                adrIds: Arr.take(Arr.fromIterable(progress.usedKeys.adrIds), 40),
                vocabularyEntries: Arr.take(Arr.fromIterable(progress.usedKeys.koreanNames), 60),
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
                          Iterable.map(
                            cluster.memoryEntries,
                            (memoryEntry) => [memoryEntry.id, memoryEntry] as const,
                          ),
                        ),
                      ),
                  }),
                ),
                Effect.catch(() =>
                  progress.modelFailuresInARow + 1 >= maxModelFailuresInARow
                    ? Effect.fail(KnowledgeJobError.make({ reason: "model_unreachable" }))
                    : Effect.succeed<ProposalProgress>({
                        ...progress,
                        modelFailuresInARow: progress.modelFailuresInARow + 1,
                      }),
                ),
              );
              yield* reportRunning({
                phase: "proposing",
                clustersDone: index + 1,
                clustersTotal: clusters.length,
                entriesPrepared: countProposedEntries(progressAfterCluster.proposed),
              });
              return progressAfterCluster;
            }),
        );

        const totalEntries = countProposedEntries(proposed);
        if (totalEntries === 0) return { clustersProcessed, added: emptyAdded, skipped };

        yield* reportRunning({
          phase: "saving_proposal",
          clustersDone: clusters.length,
          clustersTotal: clusters.length,
          entriesPrepared: totalEntries,
        });

        const proposalId = yield* crypto.uuidV4();
        const writeInOrder = { concurrency: 1, discard: true } as const;
        const vocabularyEntriesWritten = yield* Effect.gen(function* () {
          yield* wiki.discardPendingWikiProposals(projectId);
          yield* wiki.openWikiProposal(projectId, proposalId);
          yield* Effect.forEach(
            proposed.domainPages,
            (page) => wiki.overlay.saveDomainPage(projectId, proposalId, page),
            writeInOrder,
          );
          yield* Effect.forEach(
            proposed.domainRules,
            (rule) => wiki.overlay.saveDomainRule(projectId, proposalId, rule),
            writeInOrder,
          );
          yield* Effect.forEach(
            proposed.knowledgeArticles,
            (article) => wiki.overlay.saveKnowledgeArticle(projectId, proposalId, article),
            writeInOrder,
          );
          yield* Effect.forEach(
            proposed.adrs,
            (adr) => wiki.overlay.saveAdr(projectId, proposalId, adr),
            writeInOrder,
          );
          const vocabularyWrites = yield* Effect.forEach(
            proposed.vocabularyEntries,
            (vocabularyEntry) =>
              wiki.overlay.saveVocabularyEntry(projectId, proposalId, vocabularyEntry).pipe(
                Effect.as(true),
                Effect.catchTag("EnglishNameTaken", () => Effect.succeed(false)),
              ),
            { concurrency: 1 },
          );
          return Arr.countBy(vocabularyWrites, (wasWritten) => wasWritten);
        }).pipe(
          Effect.onError(() => wiki.discardOverlay(proposalId).pipe(Effect.ignore)),
          asJobFailure("storage"),
        );

        const added: WikiProposalJobAdded = {
          domainPages: proposed.domainPages.length,
          domainRules: proposed.domainRules.length,
          knowledgeArticles: proposed.knowledgeArticles.length,
          adrs: proposed.adrs.length,
          vocabularyEntries: vocabularyEntriesWritten,
        };
        return { clustersProcessed, added, skipped };
      });

      yield* work.pipe(
        Effect.onExit((exit) =>
          Effect.gen(function* () {
            const endedAt = yield* nowIso;
            yield* updateWikiState(projectId, () =>
              Exit.match(exit, {
                onSuccess: ({ clustersProcessed, added, skipped }) =>
                  WikiProposalJobState.cases.completed.make({
                    startedAt,
                    completedAt: endedAt,
                    clustersProcessed,
                    added,
                    skippedImpure: skipped.impure,
                    skippedWithoutUserStatement: skipped.withoutUserStatement,
                    skippedNonReusableKnowledge: skipped.nonReusableKnowledge,
                  }),
                onFailure: (cause) =>
                  Cause.hasInterruptsOnly(cause)
                    ? WikiProposalJobState.cases.stopped.make({ at: endedAt })
                    : WikiProposalJobState.cases.failed.make({
                        reason: failureReason(cause),
                        at: endedAt,
                      }),
              }),
            );
          }),
        ),
        Effect.tapCause((cause) =>
          Cause.hasDies(cause)
            ? Effect.logError("Project wiki proposal generation failed", cause)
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
      if (WikiProposalJobState.guards.running(current.wikiProposalJob)) {
        return [false, statesByProject] as const;
      }
      return [
        true,
        HashMap.set(statesByProject, projectId, {
          ...current,
          wikiProposalJob: WikiProposalJobState.cases.running.make({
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
      yield* FiberMap.run(wikiFibers, projectId, runWikiProposalJob(projectId, startedAt));
    }
    return yield* status(projectId);
  });

  const stopWiki = Effect.fn("ProjectKnowledgeJobs.stopWiki")(function* (projectId: string) {
    yield* FiberMap.remove(wikiFibers, projectId);
    return yield* status(projectId);
  });

  const requirePendingWikiProposal = (projectId: string, proposalId: string) =>
    Effect.gen(function* () {
      const proposal = yield* wiki
        .findPendingWikiProposal(projectId, proposalId)
        .pipe(asJobFailure("storage"));
      if (Option.isNone(proposal)) return yield* WikiProposalNotPending.make({ proposalId });
    });

  const approveWikiProposal = Effect.fn("ProjectKnowledgeJobs.approveWikiProposal")(function* (
    projectId: string,
    proposalId: string,
  ) {
    yield* requirePendingWikiProposal(projectId, proposalId);
    yield* approveOverlayUnlessVocabularyOnly(projectId, proposalId).pipe(
      Effect.andThen(wiki.promoteOverlay(proposalId)),
      asJobFailure("storage"),
    );
    return yield* status(projectId);
  });

  const discardWikiProposal = Effect.fn("ProjectKnowledgeJobs.discardWikiProposal")(function* (
    projectId: string,
    proposalId: string,
  ) {
    yield* requirePendingWikiProposal(projectId, proposalId);
    yield* wiki.discardOverlay(proposalId).pipe(asJobFailure("storage"));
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

/** Project-scoped knowledge batch jobs: provenance tracking and wiki proposal generation. */
export class ProjectKnowledgeJobs extends Context.Service<
  ProjectKnowledgeJobs,
  Effect.Success<typeof make>
>()("memory-agent/memory/knowledge-jobs/ProjectKnowledgeJobs") {
  static readonly layer = Layer.effect(ProjectKnowledgeJobs, make);
}
