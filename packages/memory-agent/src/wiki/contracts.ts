import { Match, Schema } from "effect";
import { JsonTaggedUnion } from "../json-tagged-union.ts";

/**
 * The project wiki's values: domain
 * pages and their rules, developer ADRs and the bilingual vocabulary, as Base or as a Goal's
 * effective view (Base + its active Overlay).
 */

/** Where an entry came from; `quote` is the words it rests on. */
export const WikiProvenance = Schema.Struct({
  source: Schema.Literals(["user", "memory", "code_confirmed"]),
  quote: Schema.String,
  memoryNodeId: Schema.optional(Schema.String),
});
export type WikiProvenance = typeof WikiProvenance.Type;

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
  provenance: WikiProvenance,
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

/** A vocabulary entry as the wiki keeps it: always with an English name, and where it is from. */
export const WikiVocabularyEntry = Schema.Struct({
  koreanName: Schema.String,
  englishName: Schema.String,
  meaning: Schema.String,
  forbiddenSynonyms: Schema.Array(Schema.String),
  provenance: WikiProvenance,
});
export type WikiVocabularyEntry = typeof WikiVocabularyEntry.Type;

/**
 * One word of the project's vocabulary as a run reads it: the wiki's entry, one without an English
 * name (`vocabulary_entries_without_english_name`), or one both keep. A word the project has in
 * English only is its koreanName as it is.
 */
export const VocabularyEntry = Schema.Struct({
  koreanName: Schema.String,
  englishName: Schema.NullOr(Schema.String),
  meaning: Schema.String,
  forbiddenSynonyms: Schema.Array(Schema.String),
});
export type VocabularyEntry = typeof VocabularyEntry.Type;

/** Reusable, non-normative domain background knowledge (split-wiki `Knowledge/` boundary). */
export const KnowledgeArticle = Schema.Struct({
  slug: Schema.String,
  title: Schema.String,
  summary: Schema.String,
  body: Schema.String,
  provenance: WikiProvenance,
  relatedDomainSlugs: Schema.Array(Schema.String),
});
export type KnowledgeArticle = typeof KnowledgeArticle.Type;

/** draft and approved are active; promoted and discarded are closed. */
export const OverlayStatus = Schema.Literals(["draft", "approved", "promoted", "discarded"]);

/**
 * Who opened an Overlay: a Goal, the wiki proposal job, or the user changing an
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

/** The key spaces of wiki entries. */
export const WikiEntryKind = Schema.Literals([
  "domain_page",
  "domain_rule",
  "adr",
  "knowledge_article",
  "vocabulary_entry",
]);
export type WikiEntryKind = typeof WikiEntryKind.Type;

export const SpecVersion = Schema.Struct({
  goalInstanceId: Schema.NonEmptyString,
  specVersion: Schema.NonEmptyString,
});
export type SpecVersion = typeof SpecVersion.Type;

export const WikiHistoryEntry = Schema.Struct({
  kind: WikiEntryKind,
  key: Schema.String,
  before: Schema.NullOr(Schema.String),
  after: Schema.NullOr(Schema.String),
  dependency: Schema.Boolean,
});

export const GoalWikiHistory = Schema.Struct({
  statement: Schema.NullOr(Schema.String),
  planVersion: Schema.NullOr(Schema.Int),
  commits: Schema.Array(Schema.String),
  assumptions: Schema.Array(Schema.String),
  id: Schema.Int,
  action: Schema.Literals(["approved", "reopened", "promoted", "discarded"]),
  recordedAt: Schema.String,
  baseRevision: Schema.Int,
  revisionId: Schema.NullOr(Schema.Int),
  entries: Schema.Array(
    Schema.Struct({
      ...WikiHistoryEntry.fields,
      current: Schema.NullOr(Schema.String),
    }),
  ),
  questions: Schema.Array(Schema.String),
});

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
  vocabularyEntries: Schema.Array(Viewed(WikiVocabularyEntry)),
});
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
  vocabularyEntryCount: Schema.Int,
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
const overlayChangesFields = {
  domainPages: Changes(DomainPageHeader),
  domainRules: Changes(DomainRule),
  knowledgeArticles: Changes(KnowledgeArticle),
  adrs: Schema.Struct({ ...Changes(Adr).fields, superseded: Schema.Array(Adr) }),
  vocabularyEntries: Changes(WikiVocabularyEntry),
} as const;
export const OverlayChanges = Schema.Struct(overlayChangesFields);
export type OverlayChanges = typeof OverlayChanges.Type;

/** What a Goal's Overlay changes against Base, with a Korean markdown summary. */
export const WikiDiff = Schema.Struct({
  ...overlayChangesFields,
  summaryMarkdown: Schema.String,
});
export type WikiDiff = typeof WikiDiff.Type;

/** The keys Base holds, each kind apart; the vocabulary's names lowercased. */
export const BaseKeys = Schema.Struct({
  pageSlugs: Schema.Array(Schema.String),
  ruleKeys: Schema.Array(Schema.String),
  knowledgeSlugs: Schema.Array(Schema.String),
  adrIds: Schema.Array(Schema.String),
  koreanNames: Schema.Array(Schema.String),
  englishNames: Schema.Array(Schema.String),
});
export type BaseKeys = typeof BaseKeys.Type;

/** A memory node a wiki entry cites as provenance that later statements corrected or retracted. */
export const ChallengedProvenanceEntry = Schema.Struct({
  memoryNodeId: Schema.String,
  appliedCount: Schema.Int,
  unconfirmedCount: Schema.Int,
  latestReason: Schema.NullOr(Schema.String),
  latestChallengingEntryId: Schema.NullOr(Schema.String),
});
export type ChallengedProvenanceEntry = typeof ChallengedProvenanceEntry.Type;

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

/** A vocabulary write whose englishName another entry already has, case aside. */
export class EnglishNameTaken extends Schema.TaggedError<
  EnglishNameTaken,
  { readonly brand: unique symbol }
>()("EnglishNameTaken", { englishName: Schema.String }) {}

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

/** The Goal's Overlay changes nothing but the vocabulary, so it has no spec to approve. */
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
