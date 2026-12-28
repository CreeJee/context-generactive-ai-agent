import { Match, Schema } from "effect";
import { JsonTaggedUnion } from "../json-tagged-union.ts";

/**
 * The project wiki's values (decisions.md "위키는 엔진 SQLite의 Base와 Goal Overlay에 둔다"): domain
 * pages and their rules, developer ADRs and the bilingual vocabulary, as Base or as a Goal's
 * effective view (Base + its active Overlay).
 */

/** Where an entry came from; `quote` is the words it rests on. */
export const Provenance = Schema.Struct({
  source: Schema.Literals(["user", "memory", "code_confirmed"]),
  quote: Schema.String,
  nodeId: Schema.optional(Schema.String),
});
export type Provenance = typeof Provenance.Type;

/** The spec that checks a rule. */
export const SpecAnchor = Schema.Struct({
  specKind: Schema.Literals(["e2e", "scenario", "unit"]),
  specRef: Schema.String,
});
export type SpecAnchor = typeof SpecAnchor.Type;

export const DomainRule = Schema.Struct({
  slug: Schema.String,
  ruleId: Schema.String,
  body: Schema.String,
  provenance: Provenance,
  specAnchor: Schema.optional(SpecAnchor),
});
export type DomainRule = typeof DomainRule.Type;

/** A domain page's own fields; its rules are entries of their own. */
export const DomainPageHeader = Schema.Struct({
  slug: Schema.String,
  title: Schema.String,
  summary: Schema.String,
});
export type DomainPageHeader = typeof DomainPageHeader.Type;

/** A domain page; `summary` is the Korean concept summary. */
export const DomainPage = Schema.Struct({
  ...DomainPageHeader.fields,
  rules: Schema.Array(DomainRule),
});
export type DomainPage = typeof DomainPage.Type;

export const AdrStatus = JsonTaggedUnion({
  accepted: {},
  superseded: { supersededBy: Schema.optional(Schema.String) },
});
export type AdrStatus = typeof AdrStatus.Type;

export const RejectedAlternative = Schema.Struct({
  alternative: Schema.String,
  reason: Schema.String,
});
export type RejectedAlternative = typeof RejectedAlternative.Type;

export const Adr = Schema.Struct({
  adrId: Schema.String,
  title: Schema.String,
  status: AdrStatus,
  problem: Schema.String,
  decision: Schema.String,
  rejectedAlternatives: Schema.Array(RejectedAlternative),
  invariants: Schema.Array(Schema.String),
  relatedDomainSlugs: Schema.Array(Schema.String),
  modulePaths: Schema.Array(Schema.String),
});
export type Adr = typeof Adr.Type;

/** A Korean domain term and its English code term root. */
export const VocabularyTerm = Schema.Struct({
  domainTerm: Schema.String,
  codeTerm: Schema.String,
  meaning: Schema.String,
  forbiddenSynonyms: Schema.Array(Schema.String),
  provenance: Provenance,
});
export type VocabularyTerm = typeof VocabularyTerm.Type;

/**
 * A word of the project as a run reads it: a wiki vocabulary term, a term a conversation saved
 * (`project_terms`, which has no codeTerm), or one both keep.
 */
export const ProjectVocabularyEntry = Schema.Struct({
  term: Schema.String,
  codeTerm: Schema.NullOr(Schema.String),
  meaning: Schema.String,
  forbiddenSynonyms: Schema.Array(Schema.String),
});
export type ProjectVocabularyEntry = typeof ProjectVocabularyEntry.Type;

/** Reusable, non-normative domain background knowledge (split-wiki `Knowledge/` boundary). */
export const KnowledgeArticle = Schema.Struct({
  slug: Schema.String,
  title: Schema.String,
  summary: Schema.String,
  body: Schema.String,
  provenance: Provenance,
  relatedDomainSlugs: Schema.Array(Schema.String),
});
export type KnowledgeArticle = typeof KnowledgeArticle.Type;

/** draft and approved are active; promoted and discarded are closed. */
export const OverlayStatus = Schema.Literals(["draft", "approved", "promoted", "discarded"]);

/**
 * Who opened an Overlay: a Goal, the compile job proposing wiki entries, or the user changing an
 * entry by hand, whose Overlay is promoted at once.
 */
export const OverlayOrigin = Schema.Literals(["goal", "wiki_proposal", "user_edit"]);
export type OverlayOrigin = typeof OverlayOrigin.Type;
export type OverlayStatus = typeof OverlayStatus.Type;

export const isOverlayActive = (status: OverlayStatus): boolean =>
  Match.value(status).pipe(
    Match.when("draft", () => true),
    Match.when("approved", () => true),
    Match.when("promoted", () => false),
    Match.when("discarded", () => false),
    Match.exhaustive,
  );

/** The key spaces of wiki entries. Tables and releases know a vocabulary term as `glossary_term`. */
export const WikiEntryKind = Schema.Union([
  Schema.Literals(["domain_page", "domain_rule", "adr", "knowledge_article"]),
  Schema.Literal("glossary_term").transform("vocabulary_term"),
]);
export type WikiEntryKind = typeof WikiEntryKind.Type;

/** The names releases know the vocabulary by, for the JSON of what holds it. */
export const releasedVocabularyKeys = { vocabularyTerms: "glossaryTerms" } as const;

/** An effective-view value; `fromOverlay` marks one the Goal's Overlay changed. */
const Viewed = <S extends Schema.Top>(value: S) =>
  Schema.Struct({ value, fromOverlay: Schema.Boolean });

/**
 * The wiki's entries as a reader sees them: Base, or Base with a Goal's active Overlay applied.
 * Which revision and Overlay it was read at is the reader's to say, not the view's.
 */
export const WikiView = Schema.Struct({
  domainPages: Schema.Array(Viewed(DomainPage)),
  knowledgeArticles: Schema.Array(Viewed(KnowledgeArticle)),
  adrs: Schema.Array(Viewed(Adr)),
  vocabularyTerms: Schema.Array(Viewed(VocabularyTerm)),
}).pipe(Schema.encodeKeys(releasedVocabularyKeys));
export type WikiView = typeof WikiView.Type;

/** A key one Goal's Overlay changes that another active Overlay or Base also changed. */
export const WikiConflict = JsonTaggedUnion({
  overlay_overlap: {
    kind: WikiEntryKind,
    key: Schema.String,
    otherGoalInstanceId: Schema.String,
  },
  base_changed: {
    kind: WikiEntryKind,
    key: Schema.String,
    baseRevisionAtOpen: Schema.Int,
    changedRevision: Schema.Int,
  },
});
export type WikiConflict = typeof WikiConflict.Type;

/** What the wiki holds, by title: what list_wiki shows without any page's body. */
export const WikiIndex = Schema.Struct({
  domainPages: Schema.Array(
    Schema.Struct({
      slug: Schema.String,
      title: Schema.String,
      ruleCount: Schema.Int,
      fromOverlay: Schema.Boolean,
    }),
  ),
  knowledgeArticles: Schema.Array(
    Schema.Struct({
      slug: Schema.String,
      title: Schema.String,
      summary: Schema.String,
      fromOverlay: Schema.Boolean,
    }),
  ),
  adrs: Schema.Array(
    Schema.Struct({
      adrId: Schema.String,
      title: Schema.String,
      status: Schema.Literals(["accepted", "superseded"]),
      fromOverlay: Schema.Boolean,
    }),
  ),
  vocabularyTermCount: Schema.Int,
});
export type WikiIndex = typeof WikiIndex.Type;

const Changes = <S extends Schema.Top>(value: S) =>
  Schema.Struct({
    added: Schema.Array(value),
    modified: Schema.Array(value),
    removed: Schema.Array(value),
  });

/**
 * What a Goal's active Overlay changes against Base, by entry: added and modified carry the
 * Overlay's entry, removed the Base entry it deletes. An ADR the Overlay newly marks superseded is
 * listed under `superseded`, not `modified`.
 */
export const overlayChangesFields = {
  domainPages: Changes(DomainPageHeader),
  domainRules: Changes(DomainRule),
  knowledgeArticles: Changes(KnowledgeArticle),
  adrs: Schema.Struct({ ...Changes(Adr).fields, superseded: Schema.Array(Adr) }),
  vocabularyTerms: Changes(VocabularyTerm),
} as const;
export const OverlayChanges = Schema.Struct(overlayChangesFields).pipe(
  Schema.encodeKeys(releasedVocabularyKeys),
);
export type OverlayChanges = typeof OverlayChanges.Type;

/** The keys Base holds, each kind apart; vocabulary terms lowercased. */
export const BaseKeys = Schema.Struct({
  pageSlugs: Schema.Array(Schema.String),
  ruleKeys: Schema.Array(Schema.String),
  knowledgeSlugs: Schema.Array(Schema.String),
  adrIds: Schema.Array(Schema.String),
  domainTerms: Schema.Array(Schema.String),
  codeTerms: Schema.Array(Schema.String),
});
export type BaseKeys = typeof BaseKeys.Type;

/** A memory node a wiki entry cites as provenance that later statements corrected or retracted. */
export const ChallengedProvenanceNode = Schema.Struct({
  nodeId: Schema.String,
  appliedCount: Schema.Int,
  unconfirmedCount: Schema.Int,
  latestReason: Schema.NullOr(Schema.String),
  latestChallengingNodeId: Schema.NullOr(Schema.String),
});
export type ChallengedProvenanceNode = typeof ChallengedProvenanceNode.Type;

/** An Overlay of the project as its list shows it: the Goal's conversation, size and conflicts. */
export const OverlaySummary = Schema.Struct({
  goalInstanceId: Schema.String,
  sessionId: Schema.NullOr(Schema.String),
  sessionTitle: Schema.NullOr(Schema.String),
  origin: OverlayOrigin,
  status: OverlayStatus,
  baseRevisionAtOpen: Schema.Int,
  openedAt: Schema.String,
  promotedRevision: Schema.NullOr(Schema.Int),
  entryCount: Schema.Int,
  conflictCount: Schema.Int,
});
export type OverlaySummary = typeof OverlaySummary.Type;

/** A vocabulary write whose domainTerm or codeTerm another entry already holds, case aside. */
export class VocabularyTermTaken extends Schema.TaggedError<
  VocabularyTermTaken,
  { readonly brand: unique symbol }
>()("VocabularyTermTaken", {
  field: Schema.Literals(["domainTerm", "codeTerm"]),
  term: Schema.String,
}) {}

/** An Overlay write or promotion for a Goal whose Overlay is closed (promoted or discarded). */
export class OverlayNotActive extends Schema.TaggedError<
  OverlayNotActive,
  { readonly brand: unique symbol }
>()("OverlayNotActive", {
  goalInstanceId: Schema.String,
  status: OverlayStatus,
}) {}

/** An approval or promotion for a Goal that never wrote to the wiki, so has no Overlay. */
export class OverlayNotFound extends Schema.TaggedError<
  OverlayNotFound,
  { readonly brand: unique symbol }
>()("OverlayNotFound", {
  goalInstanceId: Schema.String,
}) {}

/** The Goal's Overlay is approved (spec locked) and refuses writes until it is reopened. */
export class OverlayLocked extends Schema.TaggedError<
  OverlayLocked,
  { readonly brand: unique symbol }
>()("OverlayLocked", {
  goalInstanceId: Schema.String,
}) {}

/** The Goal's Overlay has no entries, so its spec cannot be approved. */
export class OverlayEmpty extends Schema.TaggedError<
  OverlayEmpty,
  { readonly brand: unique symbol }
>()("OverlayEmpty", {
  goalInstanceId: Schema.String,
}) {}

/** A domain or knowledge entry of the Overlay violates its layer boundary. */
export class DomainLayerImpure extends Schema.TaggedError<
  DomainLayerImpure,
  { readonly brand: unique symbol }
>()("DomainLayerImpure", {
  goalInstanceId: Schema.String,
  kind: Schema.Literals(["domain_page", "domain_rule", "knowledge_article"]),
  key: Schema.String,
  field: Schema.String,
  matched: Schema.String,
  reason: Schema.optional(Schema.Literals(["implementation_detail", "normative_statement"])),
}) {}
