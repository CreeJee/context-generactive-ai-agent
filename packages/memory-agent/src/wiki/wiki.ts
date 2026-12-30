import {
  Array as Arr,
  Clock,
  Context,
  DateTime,
  Effect,
  Layer,
  Match,
  Option,
  Schema,
} from "effect";
import { goalWikiQueries } from "./goal-history.ts";
import { SqlClient, type SqlError, SqlSchema } from "effect/sql";
import {
  Adr,
  BaseKeys,
  ChallengedProvenanceEntry,
  DomainPageHeader,
  DomainRule,
  WikiVocabularyEntry,
  EnglishNameTaken,
  KnowledgeArticle,
  DomainLayerImpure,
  DomainPage,
  isOverlayActive,
  OverlayEmpty,
  OverlayLocked,
  OverlayNotActive,
  OverlayOrigin,
  OverlayNotFound,
  OverlayChanges,
  OverlayStatus,
  OverlaySummary,
  WikiProvenance,
  VocabularyEntry,
  WikiConflict,
  WikiEntryKind,
  WikiIndex,
  type SpecVersion,
  type WikiView,
} from "./contracts.ts";

/**
 * The project wiki over the engine SQLite tables.
 * Writes go to a Goal's Overlay, which the first write opens at the project's
 * current base_revision. A read gives Base, or Base with a Goal's active Overlay applied and the
 * entries it changed marked. Promotion applies an Overlay to Base and raises base_revision by one;
 * discarding closes it and leaves Base as it was.
 */

/** A Goal's Overlay as the service reports it. */
const Overlay = Schema.Struct({
  projectId: Schema.String,
  goalInstanceId: Schema.String,
  origin: OverlayOrigin,
  status: OverlayStatus,
});
export type Overlay = typeof Overlay.Type;

/** The single row of an aggregate query, its JSON in `value`. */
const AggregateRow = Schema.Tuple([Schema.Struct({ value: Schema.String })]);

const decodeJson = <S extends Schema.Top & { readonly DecodingServices: never }>(schema: S) =>
  Schema.decodeUnknownEffect(Schema.fromJsonString(schema));

const encodeJson = <S extends Schema.Top & { readonly EncodingServices: never }>(schema: S) =>
  Schema.encodeEffect(Schema.fromJsonString(schema));

/** An entry's kind as the tables name it. */
type StoredEntryKind = typeof WikiEntryKind.Encoded;

const ruleKey = (rule: { readonly slug: string; readonly ruleId: string }) =>
  `${rule.slug}/${rule.ruleId}`;
const vocabularyEntryKey = (entry: { readonly koreanName: string }) =>
  entry.koreanName.toLowerCase();

/** A row of the view: the entry's JSON value, and 1 when the Goal's Overlay changed it. */
const ViewedRow = <S extends Schema.Top & { readonly DecodingServices: never }>(value: S) =>
  Schema.Array(
    Schema.Struct({ value: Schema.fromJsonString(value), fromOverlay: Schema.BooleanFromBit }),
  );

/** A row of the project's vocabulary, as a run reads it and as one looking an entry up does. */
const VocabularyEntryRow = Schema.Struct({
  ...VocabularyEntry.fields,
  forbiddenSynonyms: Schema.fromJsonString(VocabularyEntry.fields.forbiddenSynonyms),
});
const FoundVocabularyEntryRow = Schema.Struct({
  ...VocabularyEntryRow.fields,
  provenance: Schema.fromJsonString(WikiProvenance),
  fromOverlay: Schema.BooleanFromBit,
});

/** Repository path pieces and code file extensions a domain-layer text must not name. */
const implementationDetail =
  /\b(?:packages|apps|src|node_modules)\/|\.(?:ts|tsx|js|jsx|mjs|cjs)\b/i;

/** Normative prescription phrasing forbidden in non-normative Knowledge articles. */
const normativeStatement =
  /\b(?:MUST\s+NOT|SHALL\s+NOT|MUST|REQUIRED)\b|(?:반드시\s+[^.\n]{1,40}?해야\s*(?:한다|합니다)|금지(?:한다|합니다|된다)|허용하지\s*않(?:는다|습니다))/i;

/**
 * The first repository path piece or code file extension in a domain page's title or summary or a
 * domain rule's body, as field and matched text. ADRs and the vocabulary are not checked.
 */
export const domainLayerImpurity = (
  fields: ReadonlyArray<readonly [field: string, text: string]>,
): Option.Option<{ readonly field: string; readonly matched: string }> =>
  Arr.findFirst(fields, ([field, text]) =>
    Option.fromNullishOr(implementationDetail.exec(text)).pipe(
      Option.map((match) => ({ field, matched: match[0] ?? "" })),
    ),
  );

/**
 * Non-normative Knowledge articles (`split-wiki` Knowledge/ rule) must not name repository paths
 * or code extensions, nor contain normative prescription markers.
 */
export const knowledgeLayerImpurity = (
  fields: ReadonlyArray<readonly [field: string, text: string]>,
): Option.Option<{
  readonly field: string;
  readonly matched: string;
  readonly reason: "implementation_detail" | "normative_statement";
}> =>
  Option.orElse(
    Option.map(domainLayerImpurity(fields), (found) => ({
      ...found,
      reason: "implementation_detail" as const,
    })),
    () =>
      Arr.findFirst(fields, ([field, text]) =>
        Option.fromNullishOr(normativeStatement.exec(text)).pipe(
          Option.map((match) => ({
            field,
            matched: match[0] ?? "",
            reason: "normative_statement" as const,
          })),
        ),
      ),
  );

export class SpecChanged extends Schema.TaggedError<
  SpecChanged,
  { readonly brand: unique symbol }
>()("SpecChanged", {}) {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const history = goalWikiQueries(sql);
  const isoNow = Effect.map(Clock.currentTimeMillis, (millis) =>
    DateTime.formatIso(DateTime.makeUnsafe(millis)),
  );

  /** The project's base_revision; 0 before its first promotion. */
  const baseRevisionOf = (projectId: string) =>
    SqlSchema.findOne({
      Request: Schema.String,
      Result: Schema.Struct({ baseRevision: Schema.Int }),
      execute: (id) => sql`
        SELECT coalesce(max(base_revision), 0) AS "baseRevision"
        FROM wiki_base_revisions WHERE project_id = ${id}`,
    })(projectId).pipe(
      Effect.map(({ baseRevision }) => baseRevision),
      // An aggregate always gives one row.
      Effect.catchTag("NoSuchElementError", Effect.die),
    );

  /** The columns of `wiki_overlays` an {@link Overlay} is read from. */
  const overlayColumns = sql.literal(
    `project_id AS "projectId", goal_instance_id AS "goalInstanceId", origin, status`,
  );

  const overlayInProject = SqlSchema.findOneOption({
    Request: Schema.Struct({ projectId: Schema.String, goalInstanceId: Schema.String }),
    Result: Overlay,
    execute: ({ projectId, goalInstanceId }) => sql`
      SELECT ${overlayColumns} FROM wiki_overlays
      WHERE project_id = ${projectId} AND goal_instance_id = ${goalInstanceId}`,
  });

  /** The Goal's Overlay, found by the Goal alone: a Goal works in one project. */
  const overlayOfGoal = SqlSchema.findOneOption({
    Request: Schema.String,
    Result: Overlay,
    execute: (goalInstanceId) => sql`
      SELECT ${overlayColumns} FROM wiki_overlays
      WHERE goal_instance_id = ${goalInstanceId} ORDER BY id LIMIT 1`,
  });

  /**
   * The Goal's active Overlay. Fails with `OverlayNotFound` for a Goal that never wrote to the wiki
   * and with `OverlayNotActive` for one whose Overlay is closed.
   */
  const requireActiveOverlay = Effect.fn("Wiki.requireActiveOverlay")(function* (
    goalInstanceId: string,
  ) {
    const found = yield* overlayOfGoal(goalInstanceId);
    if (Option.isNone(found)) return yield* OverlayNotFound.make({ goalInstanceId });
    const { status } = found.value;
    if (!isOverlayActive(status)) return yield* OverlayNotActive.make({ goalInstanceId, status });
    return found.value;
  });

  /** The Goal's Overlay in the project whatever its status, if it has one. Read-only. */
  const findOverlay = Effect.fn("Wiki.findOverlay")((projectId: string, goalInstanceId: string) =>
    overlayInProject({ projectId, goalInstanceId }),
  );

  /** The Goal's active (draft or approved) Overlay in the project, if any. */
  const activeOverlay = Effect.fn("Wiki.activeOverlay")(
    (projectId: string, goalInstanceId: string) =>
      Effect.map(
        overlayInProject({ projectId, goalInstanceId }),
        Option.filter(({ status }) => isOverlayActive(status)),
      ),
  );

  /** Opens an Overlay as a draft at the current base_revision, or gives the one already open. */
  const openOverlayOf = (origin: OverlayOrigin) =>
    Effect.fn("Wiki.openOverlay")(function* (projectId: string, goalInstanceId: string) {
      const existing = yield* overlayInProject({ projectId, goalInstanceId });
      if (Option.isSome(existing)) return existing.value;
      const baseRevision = yield* baseRevisionOf(projectId);
      const openedAt = yield* isoNow;
      yield* sql`
        INSERT INTO wiki_overlays
          (project_id, goal_instance_id, origin, status, base_revision_at_open, opened_at)
        VALUES (${projectId}, ${goalInstanceId}, ${origin}, 'draft', ${baseRevision}, ${openedAt})`;
      return { projectId, goalInstanceId, origin, status: "draft" } satisfies Overlay;
    }, sql.withTransaction);

  /** The Goal's Overlay, opened as a draft at the current base_revision when it has none. */
  const openOverlay = openOverlayOf("goal");

  /** A wiki proposal's Overlay, opened as a draft at the current base_revision. */
  const openWikiProposal = openOverlayOf("wiki_proposal");

  /** The Overlay of a change the user makes by hand, which its caller promotes at once. */
  const openUserEdit = openOverlayOf("user_edit");

  const baseEntries = (projectId: string) => sql`
    SELECT kind, entry_key, entry FROM wiki_base_entries WHERE project_id = ${projectId}`;

  /** Base's entries, none of them marked as the Overlay's. */
  const unmarkedBaseEntries = (projectId: string) => sql`
    SELECT kind, entry_key, entry, 0 AS from_overlay FROM (${baseEntries(projectId)})`;

  /**
   * The entries a reader of the Goal's view sees, one row per key: Base's, except where the Goal's
   * Overlay replaced or deleted them, and the Overlay's own, with `from_overlay` 1.
   */
  const effectiveEntries = (projectId: string, overlay: Option.Option<Overlay>) =>
    Option.match(overlay, {
      onNone: () => unmarkedBaseEntries(projectId),
      onSome: ({ goalInstanceId }) => sql`
        SELECT kind, entry_key, entry, 0 AS from_overlay FROM (${baseEntries(projectId)}) base
        WHERE NOT EXISTS (
          SELECT 1 FROM wiki_overlay_entries changed
          WHERE changed.project_id = ${projectId} AND changed.goal_instance_id = ${goalInstanceId}
            AND changed.kind = base.kind AND changed.entry_key = base.entry_key)
        UNION ALL
        SELECT kind, entry_key, entry, 1 FROM wiki_overlay_entries
        WHERE project_id = ${projectId} AND goal_instance_id = ${goalInstanceId}
          AND entry IS NOT NULL`,
    });

  /** A query giving entry rows (kind, entry_key, entry, from_overlay), as the view reads them. */
  type EntriesQuery = ReturnType<typeof effectiveEntries>;

  /**
   * Domain pages with their rules as rows (value, fromOverlay), by slug; rules without a page head
   * show under a page named by their slug.
   */
  const domainPagesOf = (entries: EntriesQuery) => sql`
        WITH entries AS (${entries}),
        heads AS (
          SELECT entry_key AS slug, entry, from_overlay FROM entries WHERE kind = 'domain_page'),
        rules AS (
          SELECT json_extract(entry, '$.slug') AS slug, entry_key, entry, from_overlay
          FROM entries WHERE kind = 'domain_rule'),
        slugs AS (SELECT slug FROM heads UNION SELECT slug FROM rules)
        SELECT
          json_object(
            'slug', slugs.slug,
            'title', coalesce(json_extract(heads.entry, '$.title'), slugs.slug),
            'summary', coalesce(json_extract(heads.entry, '$.summary'), ''),
            'rules', json((
              SELECT json_group_array(json(rules.entry) ORDER BY rules.entry_key)
              FROM rules WHERE rules.slug = slugs.slug))
          ) AS value,
          max(
            coalesce(heads.from_overlay, 0),
            coalesce((SELECT max(rules.from_overlay) FROM rules WHERE rules.slug = slugs.slug), 0)
          ) AS "fromOverlay"
        FROM slugs LEFT JOIN heads ON heads.slug = slugs.slug
        ORDER BY slugs.slug`;

  const readDomainPages = (entries: EntriesQuery) =>
    Effect.flatMap(domainPagesOf(entries), Schema.decodeUnknownEffect(ViewedRow(DomainPage)));

  const readEntriesOfKind = <S extends Schema.Top & { readonly DecodingServices: never }>(
    entries: EntriesQuery,
    kind: StoredEntryKind,
    value: S,
  ) =>
    Effect.flatMap(
      sql`
        SELECT entry AS value, from_overlay AS "fromOverlay" FROM (${entries})
        WHERE kind = ${kind} ORDER BY entry_key`,
      Schema.decodeUnknownEffect(ViewedRow(value)),
    );

  /** The view of the entries: domain pages with their rules, knowledge, ADRs and vocabulary, by key. */
  const readViewOf = (
    entries: EntriesQuery,
  ): Effect.Effect<WikiView, SqlError.SqlError | Schema.SchemaError> =>
    Effect.all(
      {
        domainPages: readDomainPages(entries),
        knowledgeArticles: readEntriesOfKind(entries, "knowledge_article", KnowledgeArticle),
        adrs: readEntriesOfKind(entries, "adr", Adr),
        vocabularyEntries: readEntriesOfKind(entries, "vocabulary_entry", WikiVocabularyEntry),
      },
      { concurrency: 1 },
    );

  /** Base as it is now. */
  const readBase = Effect.fn("Wiki.readBase")(function* (projectId: string) {
    return yield* readViewOf(unmarkedBaseEntries(projectId));
  });

  /**
   * What the Goal reads: Base with its active Overlay applied and the entries it changed marked,
   * or Base for a Goal without one.
   */
  const readGoalView = Effect.fn("Wiki.readGoalView")(function* (
    projectId: string,
    goalInstanceId: string,
  ) {
    const overlay = yield* activeOverlay(projectId, goalInstanceId);
    return yield* readViewOf(effectiveEntries(projectId, overlay));
  });

  /** Base with the active Overlay applied and the entries it changed marked. */
  const readOverlayView = Effect.fn("Wiki.readOverlayView")(function* (overlay: Overlay) {
    return yield* readViewOf(effectiveEntries(overlay.projectId, Option.some(overlay)));
  });

  /** The one JSON value an aggregate query gives in its `value` column, decoded. */
  const readAggregate = <S extends Schema.Top & { readonly DecodingServices: never }>(
    query: EntriesQuery,
    value: S,
  ) =>
    Effect.flatMap(query, Schema.decodeUnknownEffect(AggregateRow)).pipe(
      Effect.flatMap(([row]) => decodeJson(value)(row.value)),
    );

  /** The view's entry of one kind and key with its Overlay mark, if the view holds it. */
  const findViewedEntry = <S extends Schema.Top & { readonly DecodingServices: never }>(
    entries: EntriesQuery,
    kind: StoredEntryKind,
    key: string,
    value: S,
  ) =>
    Effect.flatMap(
      sql`
        SELECT entry AS value, from_overlay AS "fromOverlay" FROM (${entries})
        WHERE kind = ${kind} AND entry_key = ${key}`,
      Schema.decodeUnknownEffect(ViewedRow(value)),
    ).pipe(Effect.map(Arr.head));

  /** One domain page of Base, or of Base with the active Overlay applied, with its rules. */
  const findDomainPage = Effect.fn("Wiki.findDomainPage")(function* (
    projectId: string,
    overlay: Option.Option<Overlay>,
    slug: string,
  ) {
    const rows = yield* Effect.flatMap(
      sql`
        SELECT value, "fromOverlay" FROM (${domainPagesOf(effectiveEntries(projectId, overlay))})
        WHERE json_extract(value, '$.slug') = ${slug}`,
      Schema.decodeUnknownEffect(ViewedRow(DomainPage)),
    );
    return Arr.head(rows);
  });

  /** One knowledge article of Base, or of Base with the active Overlay applied. */
  const findKnowledgeArticle = Effect.fn("Wiki.findKnowledgeArticle")(function* (
    projectId: string,
    overlay: Option.Option<Overlay>,
    slug: string,
  ) {
    return yield* findViewedEntry(
      effectiveEntries(projectId, overlay),
      "knowledge_article",
      slug,
      KnowledgeArticle,
    );
  });

  /** One ADR of Base, or of Base with the active Overlay applied. */
  const findAdr = Effect.fn("Wiki.findAdr")(function* (
    projectId: string,
    overlay: Option.Option<Overlay>,
    adrId: string,
  ) {
    return yield* findViewedEntry(effectiveEntries(projectId, overlay), "adr", adrId, Adr);
  });

  /**
   * The project's entries without an English name, in the order they were saved, and then its wiki
   * entries by key. A word both keep, by its koreanName or its englishName, is one entry with the
   * saved meaning, which the user can correct at any time, and the forbidden synonyms of both.
   * Letter case makes no other word (SQLite folds ASCII letters only). An entry without an English
   * name has the provenance `edit_vocabulary` would give it in the wiki.
   */
  const projectVocabulary = (projectId: string, overlay: Option.Option<Overlay>) => sql`
    WITH named AS (
      SELECT entry_key, json_extract(entry, '$.koreanName') AS korean_name,
        json_extract(entry, '$.englishName') AS english_name,
        json_extract(entry, '$.meaning') AS meaning,
        json_extract(entry, '$.forbiddenSynonyms') AS forbidden_synonyms,
        json_extract(entry, '$.provenance') AS provenance, from_overlay
      FROM (${effectiveEntries(projectId, overlay)}) WHERE kind = 'vocabulary_entry'),
    unnamed AS (
      SELECT rowid AS saved_order, korean_name, meaning, forbidden_synonyms,
        json_object(
          'source', iif(source = 'code', 'code_confirmed', 'user'),
          'quote', iif(source IN ('document', 'web'), source || ': ' || reference, reference)
        ) AS provenance
      FROM vocabulary_entries_without_english_name WHERE project_id = ${projectId})
    SELECT korean_name AS "koreanName", english_name AS "englishName", meaning,
      forbidden_synonyms AS "forbiddenSynonyms", provenance, from_overlay AS "fromOverlay"
    FROM (
      SELECT 0 AS from_wiki, saved_order, '' AS entry_key, korean_name, NULL AS english_name,
        meaning, forbidden_synonyms, provenance, 0 AS from_overlay
      FROM unnamed
      WHERE NOT EXISTS (
        SELECT 1 FROM named WHERE unnamed.korean_name IN (named.korean_name, named.english_name))
      UNION ALL
      SELECT 1, 0, entry_key, named.korean_name, english_name,
        coalesce(same.meaning, named.meaning),
        (SELECT json_group_array(value ORDER BY from_same, key) FROM (
          SELECT 0 AS from_same, key, value FROM json_each(named.forbidden_synonyms)
          UNION ALL
          SELECT 1, key, value FROM json_each(coalesce(same.forbidden_synonyms, '[]'))
          WHERE value NOT IN (SELECT value FROM json_each(named.forbidden_synonyms)))),
        coalesce(same.provenance, named.provenance), from_overlay
      FROM named LEFT JOIN unnamed same ON same.saved_order = (
        SELECT saved_order FROM unnamed
        WHERE unnamed.korean_name = named.korean_name
          OR unnamed.korean_name = named.english_name
        ORDER BY unnamed.korean_name = named.korean_name DESC LIMIT 1))
    ORDER BY from_wiki, saved_order, entry_key`;

  /** The project's vocabulary as a run reads it. */
  const readProjectVocabulary = Effect.fn("Wiki.readProjectVocabulary")(function* (
    projectId: string,
    overlay: Option.Option<Overlay>,
  ) {
    return yield* Effect.flatMap(
      projectVocabulary(projectId, overlay),
      Schema.decodeUnknownEffect(Schema.Array(VocabularyEntryRow)),
    );
  });

  /**
   * The project's vocabulary entries whose koreanName or englishName contains `query`, case aside
   * (SQLite folds ASCII letters only), each with where it is from and its Overlay mark, those
   * without an English name first; an empty query keeps them all.
   */
  const findVocabularyEntries = Effect.fn("Wiki.findVocabularyEntries")(function* (
    projectId: string,
    overlay: Option.Option<Overlay>,
    query: string,
  ) {
    return yield* Effect.flatMap(
      sql`
        SELECT * FROM (${projectVocabulary(projectId, overlay)})
        WHERE instr(lower("koreanName"), lower(${query})) > 0
          OR instr(lower("englishName"), lower(${query})) > 0
        ORDER BY "englishName" IS NOT NULL, lower("koreanName")`,
      Schema.decodeUnknownEffect(Schema.Array(FoundVocabularyEntryRow)),
    );
  });

  /** Base's ADRs, or Base's with the active Overlay applied, that are accepted, by adrId. */
  const listAcceptedAdrs = Effect.fn("Wiki.listAcceptedAdrs")(function* (
    projectId: string,
    overlay: Option.Option<Overlay>,
  ) {
    return yield* readAggregate(
      sql`
        SELECT json_group_array(json(entry) ORDER BY entry_key) AS value
        FROM (${effectiveEntries(projectId, overlay)})
        WHERE kind = 'adr' AND json_extract(entry, '$.status.type') = 'accepted'`,
      Schema.Array(Adr),
    );
  });

  /** A boolean JSON value of a 0/1 column, for json_object. */
  const jsonBoolean = (column: string) =>
    sql.literal(`json(CASE WHEN ${column} THEN 'true' ELSE 'false' END)`);

  /** What the wiki holds by title, Base or Base with the active Overlay applied. */
  const readWikiIndex = Effect.fn("Wiki.readWikiIndex")(function* (
    projectId: string,
    overlay: Option.Option<Overlay>,
  ) {
    const entries = effectiveEntries(projectId, overlay);
    const titledEntries = (kind: StoredEntryKind, fields: EntriesQuery) => sql`
      json((SELECT json_group_array(json_object(${fields}, 'fromOverlay', ${jsonBoolean("from_overlay")})
          ORDER BY entry_key)
        FROM (${entries}) WHERE kind = ${kind}))`;
    return yield* readAggregate(
      sql`
        SELECT json_object(
          'domainPages', json((
            SELECT json_group_array(json_object(
                'slug', json_extract(value, '$.slug'),
                'title', json_extract(value, '$.title'),
                'ruleCount', json_array_length(value, '$.rules'),
                'fromOverlay', ${jsonBoolean('"fromOverlay"')})
              ORDER BY json_extract(value, '$.slug'))
            FROM (${domainPagesOf(entries)}))),
          'knowledgeArticles', ${titledEntries(
            "knowledge_article",
            sql`'slug', entry_key, 'title', json_extract(entry, '$.title'),
              'summary', json_extract(entry, '$.summary')`,
          )},
          'adrs', ${titledEntries(
            "adr",
            sql`'adrId', entry_key, 'title', json_extract(entry, '$.title'),
              'status', json_extract(entry, '$.status.type')`,
          )},
          'vocabularyEntryCount', (
            SELECT count(*) FROM (${projectVocabulary(projectId, overlay)}))
        ) AS value`,
      WikiIndex,
    );
  });

  /**
   * The memory nodes the view's rules, knowledge articles and vocabulary entries cite as provenance
   * that a later memory corrects or retracts, the most recently challenged first.
   */
  const listChallengedProvenance = Effect.fn("Wiki.listChallengedProvenance")(function* (
    projectId: string,
    overlay: Option.Option<Overlay>,
  ) {
    return yield* Effect.flatMap(
      sql`
        WITH cited AS (
          SELECT DISTINCT json_extract(entry, '$.provenance.memoryNodeId') AS memory_node_id
          FROM (${effectiveEntries(projectId, overlay)})
WHERE kind IN ('domain_rule', 'knowledge_article', 'vocabulary_entry')
  AND coalesce(json_extract(entry, '$.provenance.memoryNodeId'), '') <> ''),
        challenge AS (
SELECT interpretation.id, interpretation.target_id, interpretation.memory_node_id,
  interpretation.status, interpretation.reason,
  row_number() OVER (
    PARTITION BY interpretation.target_id ORDER BY interpretation.id DESC) AS recency
FROM interpretations interpretation
JOIN cited ON cited.memory_node_id = interpretation.target_id
WHERE interpretation.kind IN ('corrects', 'retracts'))
        SELECT target_id AS "memoryNodeId",
sum(status = 'applied') AS "appliedCount",
sum(status = 'unconfirmed') AS "unconfirmedCount",
max(CASE WHEN recency = 1 THEN reason END) AS "latestReason",
max(CASE WHEN recency = 1 THEN memory_node_id END) AS "latestChallengingEntryId"
        FROM challenge
        GROUP BY target_id
        ORDER BY max(id) DESC`,
      Schema.decodeUnknownEffect(Schema.Array(ChallengedProvenanceEntry)),
    );
  });

  /** Every key Base holds, each kind apart, for a job that must not propose one twice. */
  const readBaseKeys = Effect.fn("Wiki.readBaseKeys")(function* (projectId: string) {
    const keysOf = (kind: StoredEntryKind, key: string) => sql`
      json((SELECT json_group_array(${sql.literal(key)} ORDER BY entry_key)
        FROM wiki_base_entries WHERE project_id = ${projectId} AND kind = ${kind}))`;
    return yield* readAggregate(
      sql`
        SELECT json_object(
          'pageSlugs', json((
            SELECT json_group_array(slug ORDER BY slug) FROM (
              SELECT entry_key AS slug FROM wiki_base_entries
              WHERE project_id = ${projectId} AND kind = 'domain_page'
              UNION
              SELECT json_extract(entry, '$.slug') FROM wiki_base_entries
              WHERE project_id = ${projectId} AND kind = 'domain_rule'))),
          'ruleKeys', ${keysOf("domain_rule", "entry_key")},
          'knowledgeSlugs', ${keysOf("knowledge_article", "entry_key")},
          'adrIds', ${keysOf("adr", "entry_key")},
          'koreanNames', ${keysOf("vocabulary_entry", "entry_key")},
          'englishNames', ${keysOf("vocabulary_entry", "lower(json_extract(entry, '$.englishName'))")}
        ) AS value`,
      BaseKeys,
    );
  });

  /**
   * What the Goal's active Overlay changes against Base now; nothing for a Goal without one. An
   * entry the Overlay sets as Base has it, or deletes where Base has none, is no change.
   */
  const readOverlayChanges = Effect.fn("Wiki.readOverlayChanges")(function* (
    projectId: string,
    goalInstanceId: string,
  ) {
    const entriesOf = (kind: StoredEntryKind, change: string) => sql`
      json((SELECT json_group_array(json(value) ORDER BY entry_key)
        FROM overlay_change WHERE kind = ${kind} AND change = ${change}))`;
    const changesOf = (kind: StoredEntryKind) => sql`
      json_object(
        'added', ${entriesOf(kind, "added")},
        'modified', ${entriesOf(kind, "modified")},
        'removed', ${entriesOf(kind, "removed")})`;
    return yield* readAggregate(
      sql`
        WITH overlay_change AS (
          SELECT overlay_entry.kind, overlay_entry.entry_key,
            coalesce(overlay_entry.entry, base.entry) AS value,
            CASE
              WHEN base.entry IS NULL THEN 'added'
              WHEN overlay_entry.entry IS NULL THEN 'removed'
              WHEN overlay_entry.kind = 'adr'
                AND json_extract(overlay_entry.entry, '$.status.type') = 'superseded'
                AND json_extract(base.entry, '$.status.type') IS NOT 'superseded' THEN 'superseded'
              ELSE 'modified'
            END AS change
          FROM wiki_overlays overlay
          JOIN wiki_overlay_entries overlay_entry
            ON overlay_entry.project_id = overlay.project_id
              AND overlay_entry.goal_instance_id = overlay.goal_instance_id
          LEFT JOIN wiki_base_entries base
            ON base.project_id = overlay_entry.project_id AND base.kind = overlay_entry.kind
              AND base.entry_key = overlay_entry.entry_key
          WHERE overlay.project_id = ${projectId} AND overlay.goal_instance_id = ${goalInstanceId}
            AND overlay.status IN ('draft', 'approved')
            AND coalesce(overlay_entry.entry, base.entry) IS NOT NULL
            AND overlay_entry.entry IS NOT base.entry)
        SELECT json_object(
          'domainPages', ${changesOf("domain_page")},
          'domainRules', ${changesOf("domain_rule")},
          'knowledgeArticles', ${changesOf("knowledge_article")},
          'adrs', json_object(
            'added', ${entriesOf("adr", "added")},
            'modified', ${entriesOf("adr", "modified")},
            'removed', ${entriesOf("adr", "removed")},
            'superseded', ${entriesOf("adr", "superseded")}),
          'vocabularyEntries', ${changesOf("vocabulary_entry")}
        ) AS value`,
      OverlayChanges,
    );
  });

  /**
   * The Goal's Overlay to write to, opened when it has none. Only a draft takes writes: an approved
   * (spec-locked) one is refused as locked, a closed one as not active.
   */
  const writableOverlay = Effect.fn("Wiki.writableOverlay")(function* (
    projectId: string,
    goalInstanceId: string,
  ) {
    const overlay = yield* openOverlay(projectId, goalInstanceId);
    return yield* Match.value(overlay.status).pipe(
      Match.when("draft", () => Effect.succeed(overlay)),
      Match.when("approved", () => Effect.fail(OverlayLocked.make({ goalInstanceId }))),
      Match.orElse((status) => Effect.fail(OverlayNotActive.make({ goalInstanceId, status }))),
    );
  });

  const saveEntry = (
    projectId: string,
    goalInstanceId: string,
    kind: StoredEntryKind,
    key: string,
    entry: string | null,
  ) =>
    Effect.flatMap(
      isoNow,
      (savedAt) => sql`
      INSERT INTO wiki_overlay_entries (project_id, goal_instance_id, kind, entry_key, entry, saved_at)
      VALUES (${projectId}, ${goalInstanceId}, ${kind}, ${key}, ${entry}, ${savedAt})
      ON CONFLICT(project_id, goal_instance_id, kind, entry_key) DO UPDATE
        SET entry = excluded.entry, saved_at = excluded.saved_at`,
    ).pipe(Effect.asVoid);

  /** Saves a domain page's title and summary in the Goal's Overlay; its rules are saved one by one. */
  const saveDomainPage = Effect.fn("Wiki.overlay.saveDomainPage")(function* (
    projectId: string,
    goalInstanceId: string,
    page: DomainPageHeader,
  ) {
    yield* writableOverlay(projectId, goalInstanceId);
    const head: DomainPageHeader = { slug: page.slug, title: page.title, summary: page.summary };
    yield* saveEntry(
      projectId,
      goalInstanceId,
      "domain_page",
      page.slug,
      yield* encodeJson(DomainPageHeader)(head),
    );
  }, sql.withTransaction);

  const saveDomainRule = Effect.fn("Wiki.overlay.saveDomainRule")(function* (
    projectId: string,
    goalInstanceId: string,
    rule: DomainRule,
  ) {
    yield* writableOverlay(projectId, goalInstanceId);
    yield* saveEntry(
      projectId,
      goalInstanceId,
      "domain_rule",
      ruleKey(rule),
      yield* encodeJson(DomainRule)(rule),
    );
  }, sql.withTransaction);

  const saveKnowledgeArticle = Effect.fn("Wiki.overlay.saveKnowledgeArticle")(function* (
    projectId: string,
    goalInstanceId: string,
    article: KnowledgeArticle,
  ) {
    yield* writableOverlay(projectId, goalInstanceId);
    yield* saveEntry(
      projectId,
      goalInstanceId,
      "knowledge_article",
      article.slug,
      yield* encodeJson(KnowledgeArticle)(article),
    );
  }, sql.withTransaction);

  const saveAdr = Effect.fn("Wiki.overlay.saveAdr")(function* (
    projectId: string,
    goalInstanceId: string,
    adr: Adr,
  ) {
    yield* writableOverlay(projectId, goalInstanceId);
    yield* saveEntry(projectId, goalInstanceId, "adr", adr.adrId, yield* encodeJson(Adr)(adr));
  }, sql.withTransaction);

  /**
   * Puts a vocabulary entry in the Goal's Overlay, replacing the one with the same koreanName (case
   * aside). An englishName another entry has, case aside, is refused, be it in the Goal's effective
   * view or in the active Overlay of another Goal, whose entry Base gets when that Goal merges. A
   * wiki proposal holds no name: the user has not approved it.
   */
  const saveVocabularyEntry = Effect.fn("Wiki.overlay.saveVocabularyEntry")(function* (
    projectId: string,
    goalInstanceId: string,
    entry: WikiVocabularyEntry,
  ) {
    const overlay = yield* writableOverlay(projectId, goalInstanceId);
    const key = vocabularyEntryKey(entry);
    const holdersOfEnglishName = yield* sql`
      SELECT entry_key FROM (
        SELECT kind, entry_key, entry FROM (${effectiveEntries(projectId, Option.some(overlay))})
        UNION ALL
        SELECT changed.kind, changed.entry_key, changed.entry
        FROM wiki_overlays other JOIN wiki_overlay_entries changed
          ON changed.project_id = other.project_id
            AND changed.goal_instance_id = other.goal_instance_id
        WHERE other.project_id = ${projectId} AND other.goal_instance_id <> ${goalInstanceId}
          AND other.origin = 'goal' AND other.status IN ('draft', 'approved'))
      WHERE kind = 'vocabulary_entry' AND entry_key <> ${key}
        AND lower(json_extract(entry, '$.englishName')) = lower(${entry.englishName})
      LIMIT 1`;
    if (holdersOfEnglishName.length > 0) {
      return yield* EnglishNameTaken.make({ englishName: entry.englishName });
    }
    yield* saveEntry(
      projectId,
      goalInstanceId,
      "vocabulary_entry",
      key,
      yield* encodeJson(WikiVocabularyEntry)(entry),
    );
  }, sql.withTransaction);

  /** Writes a tombstone (NULL entry) for one key in the Goal's draft Overlay. */
  const deleteEntry = (
    projectId: string,
    goalInstanceId: string,
    kind: StoredEntryKind,
    key: string,
  ) =>
    Effect.andThen(
      writableOverlay(projectId, goalInstanceId),
      saveEntry(projectId, goalInstanceId, kind, key, null),
    ).pipe(sql.withTransaction);

  const deleteDomainPage = Effect.fn("Wiki.overlay.deleteDomainPage")(
    (projectId: string, goalInstanceId: string, slug: string) =>
      Effect.gen(function* () {
        const overlay = yield* writableOverlay(projectId, goalInstanceId);
        yield* saveEntry(projectId, goalInstanceId, "domain_page", slug, null);
        const savedAt = yield* isoNow;
        // The page's rules go with it, so a page opened again under the slug starts empty.
        yield* sql`
          INSERT INTO wiki_overlay_entries
            (project_id, goal_instance_id, kind, entry_key, entry, saved_at)
          SELECT ${projectId}, ${goalInstanceId}, 'domain_rule', entry_key, NULL, ${savedAt}
          FROM (${effectiveEntries(projectId, Option.some(overlay))})
          WHERE kind = 'domain_rule' AND json_extract(entry, '$.slug') = ${slug}
          ON CONFLICT(project_id, goal_instance_id, kind, entry_key) DO UPDATE
            SET entry = excluded.entry, saved_at = excluded.saved_at`;
      }).pipe(sql.withTransaction),
  );
  const deleteDomainRule = Effect.fn("Wiki.overlay.deleteDomainRule")(
    (projectId: string, goalInstanceId: string, slug: string, ruleId: string) =>
      deleteEntry(projectId, goalInstanceId, "domain_rule", ruleKey({ slug, ruleId })),
  );
  const deleteKnowledgeArticle = Effect.fn("Wiki.overlay.deleteKnowledgeArticle")(
    (projectId: string, goalInstanceId: string, slug: string) =>
      deleteEntry(projectId, goalInstanceId, "knowledge_article", slug),
  );
  const deleteAdr = Effect.fn("Wiki.overlay.deleteAdr")(
    (projectId: string, goalInstanceId: string, adrId: string) =>
      deleteEntry(projectId, goalInstanceId, "adr", adrId),
  );
  const deleteVocabularyEntry = Effect.fn("Wiki.overlay.deleteVocabularyEntry")(
    (projectId: string, goalInstanceId: string, koreanName: string) =>
      deleteEntry(
        projectId,
        goalInstanceId,
        "vocabulary_entry",
        vocabularyEntryKey({ koreanName }),
      ),
  );

  /** The Overlay's page heads, rules and articles it sets, the entries a layer boundary binds. */
  const layerBoundEntries = SqlSchema.findAll({
    Request: Schema.Struct({ projectId: Schema.String, goalInstanceId: Schema.String }),
    Result: Schema.Struct({
      kind: Schema.Literals(["domain_page", "domain_rule", "knowledge_article"]),
      key: Schema.String,
      entry: Schema.String,
    }),
    execute: ({ projectId, goalInstanceId }) => sql`
      SELECT kind, entry_key AS key, entry FROM wiki_overlay_entries
      WHERE project_id = ${projectId} AND goal_instance_id = ${goalInstanceId}
        AND entry IS NOT NULL AND kind IN ('domain_page', 'domain_rule', 'knowledge_article')
      ORDER BY kind, entry_key`,
  });

  const specEntryCount = SqlSchema.findOne({
    Request: Schema.Struct({ projectId: Schema.String, goalInstanceId: Schema.String }),
    Result: Schema.Struct({ specEntries: Schema.Int }),
    execute: ({ projectId, goalInstanceId }) => sql`
      SELECT count(*) AS "specEntries" FROM wiki_overlay_entries overlay_entry
      LEFT JOIN wiki_base_entries base
        ON base.project_id = overlay_entry.project_id AND base.kind = overlay_entry.kind
          AND base.entry_key = overlay_entry.entry_key
      WHERE overlay_entry.project_id = ${projectId}
        AND overlay_entry.goal_instance_id = ${goalInstanceId}
        AND overlay_entry.kind <> 'vocabulary_entry'
        AND coalesce(overlay_entry.entry, base.entry) IS NOT NULL`,
  });

  /**
   * How many pages, rules, articles and ADRs the Overlay sets or deletes from Base: its spec,
   * vocabulary aside. Deleting what Base does not have is no part of it.
   */
  const countSpecEntries = (projectId: string, goalInstanceId: string) =>
    specEntryCount({ projectId, goalInstanceId }).pipe(
      Effect.map(({ specEntries }) => specEntries),
      // A count always gives one row.
      Effect.catchTag("NoSuchElementError", Effect.die),
    );

  /** The first domain- or knowledge-layer purity violation among the Overlay's own entries. */
  const overlayImpurity = Effect.fn("Wiki.overlayImpurity")(function* (
    projectId: string,
    goalInstanceId: string,
  ) {
    const entries = yield* layerBoundEntries({ projectId, goalInstanceId });
    const found = yield* Effect.forEach(
      entries,
      ({ kind, key, entry }) =>
        Match.value(kind).pipe(
          Match.when("domain_page", () =>
            Effect.map(decodeJson(DomainPageHeader)(entry), (page) =>
              Option.map(
                domainLayerImpurity([
                  ["title", page.title],
                  ["summary", page.summary],
                ]),
                (impurity) => ({ ...impurity, reason: "implementation_detail" as const }),
              ),
            ),
          ),
          Match.when("domain_rule", () =>
            Effect.map(decodeJson(DomainRule)(entry), (rule) =>
              Option.map(domainLayerImpurity([["body", rule.body]]), (impurity) => ({
                ...impurity,
                reason: "implementation_detail" as const,
              })),
            ),
          ),
          Match.when("knowledge_article", () =>
            Effect.map(decodeJson(KnowledgeArticle)(entry), (article) =>
              knowledgeLayerImpurity([
                ["title", article.title],
                ["summary", article.summary],
                ["body", article.body],
              ]),
            ),
          ),
          Match.exhaustive,
          Effect.map(
            Option.map((impurity) =>
              DomainLayerImpure.make({ goalInstanceId, kind, key, ...impurity }),
            ),
          ),
        ),
      { concurrency: 1 },
    );
    return Option.firstSomeOf(found);
  });

  /**
   * Locks the Goal's spec: a draft Overlay that sets or deletes at least one page, rule, article or
   * ADR and has no domain-layer purity violation becomes approved; an approved one is given as is.
   * Fails with `OverlayNotFound` for a Goal that never wrote to the wiki.
   */
  const approveOverlay = Effect.fn("Wiki.approveOverlay")(function* (
    projectId: string,
    goalInstanceId: string,
  ) {
    const found = yield* overlayInProject({ projectId, goalInstanceId });
    if (Option.isNone(found)) return yield* OverlayNotFound.make({ goalInstanceId });
    const overlay = found.value;
    return yield* Match.value(overlay.status).pipe(
      Match.when("approved", () => Effect.succeed(overlay)),
      Match.when("draft", () =>
        Effect.gen(function* () {
          if ((yield* countSpecEntries(projectId, goalInstanceId)) === 0)
            return yield* OverlayEmpty.make({ goalInstanceId });
          const impurity = yield* overlayImpurity(projectId, goalInstanceId);
          if (Option.isSome(impurity)) return yield* impurity.value;
          yield* history.record(projectId, goalInstanceId, "approved", yield* isoNow);
          yield* sql`
            UPDATE wiki_overlays SET status = 'approved', awaiting_spec_approval = 0
            WHERE project_id = ${projectId} AND goal_instance_id = ${goalInstanceId}`;
          const approved: Overlay = { ...overlay, status: "approved" };
          return approved;
        }),
      ),
      Match.orElse((status) => Effect.fail(OverlayNotActive.make({ goalInstanceId, status }))),
    );
  }, sql.withTransaction);

  /** Unlocks the Goal's spec: an approved Overlay goes back to draft; any other changes nothing. */
  const reopenOverlay = Effect.fn("Wiki.reopenOverlay")(function* (
    goalInstanceId: string,
    awaitApproval: boolean = false,
  ) {
    const rows = yield* sql<{ readonly project_id: string }>`
      UPDATE wiki_overlays SET status = 'draft', awaiting_spec_approval = ${awaitApproval ? 1 : 0}
      WHERE goal_instance_id = ${goalInstanceId} AND status = 'approved' RETURNING project_id`;
    for (const row of rows)
      yield* history.record(row.project_id, goalInstanceId, "reopened", yield* isoNow);
  }, sql.withTransaction);

  /**
   * In one transaction, applies the Goal's active Overlay to Base, raises the project's
   * base_revision by one and marks the Overlay promoted. Gives the new base_revision. Fails with
   * `OverlayNotFound` for a Goal that never wrote to the wiki and `OverlayNotActive` for a closed
   * Overlay. A vocabulary entry whose englishName Base gave another entry since it was written stays
   * out of Base, and the rest is applied. A promoted Overlay's entries are the history of what
   * changed in Base, so those, and what Base has already, are taken off the Overlay first.
   */
  const promoteOverlay = Effect.fn("Wiki.promoteOverlay")(function* (goalInstanceId: string) {
    const { projectId } = yield* requireActiveOverlay(goalInstanceId);
    const revision = (yield* baseRevisionOf(projectId)) + 1;
    const ofOverlay = sql`project_id = ${projectId} AND goal_instance_id = ${goalInstanceId}`;
    yield* sql`
        DELETE FROM wiki_overlay_entries
        WHERE ${ofOverlay} AND entry IS (
          SELECT base.entry FROM wiki_base_entries base
          WHERE base.project_id = wiki_overlay_entries.project_id
            AND base.kind = wiki_overlay_entries.kind
            AND base.entry_key = wiki_overlay_entries.entry_key)`;
    // An entry the Overlay changes gives up its englishName in Base, unless it is left out itself.
    const leftOut = yield* sql`
        WITH RECURSIVE own AS (
          SELECT entry_key, lower(json_extract(entry, '$.englishName')) AS english_name
          FROM wiki_overlay_entries WHERE ${ofOverlay} AND kind = 'vocabulary_entry'),
        held AS (
          SELECT entry_key, lower(json_extract(entry, '$.englishName')) AS english_name
          FROM wiki_base_entries WHERE project_id = ${projectId} AND kind = 'vocabulary_entry'),
        left_out AS (
          SELECT own.entry_key FROM own JOIN held USING (english_name)
          WHERE held.entry_key NOT IN (SELECT entry_key FROM own)
          UNION
          SELECT own.entry_key FROM left_out
          JOIN held ON held.entry_key = left_out.entry_key
          JOIN own ON own.english_name = held.english_name)
        DELETE FROM wiki_overlay_entries
        WHERE ${ofOverlay} AND kind = 'vocabulary_entry'
          AND entry_key IN (SELECT entry_key FROM left_out)
        RETURNING entry_key`;
    yield* Effect.when(
      Effect.logWarning("Vocabulary entries left out of the wiki, their English names are taken", {
        goalInstanceId,
        count: leftOut.length,
      }),
      Effect.succeed(leftOut.length > 0),
    );
    yield* history.record(projectId, goalInstanceId, "promoted", yield* isoNow);
    // Every key the Overlay changes leaves Base first, so moving an englishName between entries
    // in one Overlay never trips its unique index.
    yield* sql`
        DELETE FROM wiki_base_entries
        WHERE project_id = ${projectId} AND (kind, entry_key) IN (
          SELECT kind, entry_key FROM wiki_overlay_entries WHERE ${ofOverlay})`;
    yield* sql`
        INSERT INTO wiki_base_entries (project_id, kind, entry_key, entry, changed_revision)
        SELECT project_id, kind, entry_key, entry, ${revision} FROM wiki_overlay_entries
        WHERE ${ofOverlay} AND entry IS NOT NULL`;
    yield* sql`
        INSERT INTO wiki_base_revisions (project_id, base_revision) VALUES (${projectId}, ${revision})
        ON CONFLICT(project_id) DO UPDATE SET base_revision = excluded.base_revision`;
    const closedAt = yield* isoNow;
    yield* sql`
        UPDATE wiki_overlays SET status = 'promoted', promoted_revision = ${revision},
          closed_at = ${closedAt}
        WHERE project_id = ${projectId} AND goal_instance_id = ${goalInstanceId}`;
    return revision;
  }, sql.withTransaction);

  /** Marks the Goal's active Overlay discarded; Base stays. A Goal without one changes nothing. */
  const discardOverlay = Effect.fn("Wiki.discardOverlay")(function* (goalInstanceId: string) {
    const closedAt = yield* isoNow;
    const rows = yield* sql<{ readonly project_id: string }>`SELECT project_id FROM wiki_overlays
      WHERE goal_instance_id = ${goalInstanceId} AND status IN ('draft','approved')`;
    for (const row of rows)
      yield* history.record(row.project_id, goalInstanceId, "discarded", closedAt);
    yield* sql`
      UPDATE wiki_overlays SET status = 'discarded', closed_at = ${closedAt}
      WHERE goal_instance_id = ${goalInstanceId} AND status IN ('draft', 'approved')`;
  }, sql.withTransaction);

  /**
   * Every conflict of the project's active Overlays, one row each, under the Overlay it is of
   * (`goal_instance_id`): a key it changes that another active Overlay also changes, or that Base
   * changed after it opened, at the latest such revision. An entry an active Overlay sets as Base
   * has it now, or deletes where Base has none, is no change. Every Base change comes from a promoted
   * Overlay, whose entries stay with its promoted_revision, so the promoted Overlays' keys are the
   * Base change history, deletions too. A vocabulary entry also holds its englishName, so it gives a
   * second key for it, `englishName:` and the lowercased englishName.
   */
  const overlayConflictsOf = (projectId: string) => sql`
    WITH overlay_key AS (
      SELECT overlay.goal_instance_id, overlay.status, overlay.base_revision_at_open,
        overlay.promoted_revision, overlay_entry.kind, overlay_entry.entry_key AS key,
        overlay_entry.entry
      FROM wiki_overlays overlay
      JOIN wiki_overlay_entries overlay_entry
        ON overlay_entry.project_id = overlay.project_id
          AND overlay_entry.goal_instance_id = overlay.goal_instance_id
      LEFT JOIN wiki_base_entries base
        ON base.project_id = overlay_entry.project_id AND base.kind = overlay_entry.kind
          AND base.entry_key = overlay_entry.entry_key
      WHERE overlay.project_id = ${projectId}
        AND (overlay.status = 'promoted'
          OR overlay.status IN ('draft', 'approved') AND overlay_entry.entry IS NOT base.entry)),
    changed AS (
      SELECT goal_instance_id, status, base_revision_at_open, promoted_revision, kind, key
      FROM overlay_key
      UNION ALL
      SELECT goal_instance_id, status, base_revision_at_open, promoted_revision, kind,
        'englishName:' || lower(json_extract(entry, '$.englishName'))
      FROM overlay_key WHERE kind = 'vocabulary_entry' AND entry IS NOT NULL),
    own AS (
      SELECT DISTINCT goal_instance_id, base_revision_at_open, kind, key FROM changed
      WHERE status IN ('draft', 'approved'))
    SELECT own.goal_instance_id, own.kind, own.key, 'overlay_overlap' AS type,
      other.goal_instance_id AS other_goal_instance_id,
      json_object('type', 'overlay_overlap',
        'kind', own.kind, 'key', own.key,
        'otherGoalInstanceId', other.goal_instance_id) AS conflict
    FROM own
    JOIN changed other
      ON other.kind = own.kind AND other.key = own.key
        AND other.goal_instance_id <> own.goal_instance_id AND other.status IN ('draft', 'approved')
    UNION
    SELECT own.goal_instance_id, own.kind, own.key, 'base_changed', '',
      json_object('type', 'base_changed',
        'kind', own.kind, 'key', own.key,
        'baseRevisionAtOpen', own.base_revision_at_open,
        'changedRevision', max(promotion.promoted_revision))
    FROM own
    JOIN changed promotion
      ON promotion.kind = own.kind AND promotion.key = own.key AND promotion.status = 'promoted'
        AND promotion.promoted_revision > own.base_revision_at_open
    GROUP BY own.goal_instance_id, own.kind, own.key, own.base_revision_at_open`;

  /**
   * The conflicts of the Goal's active Overlay, by key kind, key, conflict type and other Goal;
   * none for a Goal without one.
   */
  const detectOverlayConflicts = Effect.fn("Wiki.detectOverlayConflicts")(function* (
    projectId: string,
    goalInstanceId: string,
  ) {
    return yield* readAggregate(
      sql`
        SELECT json_group_array(json(conflict) ORDER BY kind, key, type, other_goal_instance_id)
          AS value
        FROM (${overlayConflictsOf(projectId)})
        WHERE goal_instance_id = ${goalInstanceId}`,
      Schema.Array(WikiConflict),
    );
  });

  /**
   * Every Overlay of the project, newest first, with the Goal's conversation, its entry count and
   * how many conflicts it has. Read-only.
   */
  const listOverlays = Effect.fn("Wiki.listOverlays")(function* (projectId: string) {
    return yield* Effect.flatMap(
      sql`
        WITH conflict AS (${overlayConflictsOf(projectId)})
        SELECT overlay.goal_instance_id AS "goalInstanceId", goal.session_id AS "sessionId",
          session.title AS "sessionTitle", overlay.origin, overlay.status,
          overlay.base_revision_at_open AS "baseRevisionAtOpen", overlay.opened_at AS "openedAt",
          overlay.promoted_revision AS "promotedRevision",
          (SELECT count(*) FROM wiki_overlay_entries overlay_entry
            WHERE overlay_entry.project_id = overlay.project_id
              AND overlay_entry.goal_instance_id = overlay.goal_instance_id) AS "entryCount",
          (SELECT count(*) FROM conflict
            WHERE conflict.goal_instance_id = overlay.goal_instance_id) AS "conflictCount"
        FROM wiki_overlays overlay
        LEFT JOIN goal_instances goal ON goal.goal_instance_id = overlay.goal_instance_id
        LEFT JOIN sessions session ON session.id = goal.session_id
        WHERE overlay.project_id = ${projectId}
        ORDER BY overlay.id DESC`,
      Schema.decodeUnknownEffect(Schema.Array(OverlaySummary)),
    );
  });

  /** Marks every wiki proposal of the project still waiting for a decision discarded. */
  const discardPendingWikiProposals = Effect.fn("Wiki.discardPendingWikiProposals")(function* (
    projectId: string,
  ) {
    const closedAt = yield* isoNow;
    yield* sql`
      UPDATE wiki_overlays SET status = 'discarded', closed_at = ${closedAt}
      WHERE project_id = ${projectId} AND origin = 'wiki_proposal'
        AND status IN ('draft', 'approved')`;
  });

  const listPendingWikiProposalRows = SqlSchema.findAll({
    Request: Schema.String,
    Result: Schema.Struct({
      proposalId: Schema.String,
      openedAt: Schema.String,
      entryCount: Schema.Int,
    }),
    execute: (projectId) => sql`
      SELECT overlay.goal_instance_id AS "proposalId", overlay.opened_at AS "openedAt",
        (SELECT count(*) FROM wiki_overlay_entries overlay_entry
          WHERE overlay_entry.project_id = overlay.project_id AND overlay_entry.goal_instance_id = overlay.goal_instance_id)
          AS "entryCount"
      FROM wiki_overlays overlay
      WHERE overlay.project_id = ${projectId} AND overlay.origin = 'wiki_proposal'
        AND overlay.status IN ('draft', 'approved')
      ORDER BY overlay.id DESC`,
  });

  /** The project's wiki proposals still waiting for a decision (draft or approved), newest first. */
  const listPendingWikiProposals = Effect.fn("Wiki.listPendingWikiProposals")(function* (
    projectId: string,
  ) {
    return yield* listPendingWikiProposalRows(projectId);
  });

  /** The project's wiki proposal by id while it still waits for a decision, if it does. */
  const findPendingWikiProposal = Effect.fn("Wiki.findPendingWikiProposal")(
    (projectId: string, proposalId: string) =>
      Effect.map(
        activeOverlay(projectId, proposalId),
        Option.filter(({ origin }) => origin === "wiki_proposal"),
      ),
  );

  return {
    changeSpec: Effect.fn("Wiki.changeSpec")(function* (
      projectId: string,
      goalInstanceId: string,
      approval: SpecVersion | undefined,
      action: "approve" | "reopen",
    ) {
      if (
        approval?.goalInstanceId !== goalInstanceId ||
        approval.specVersion !== (yield* history.specVersion(projectId, goalInstanceId))
      )
        return yield* SpecChanged.make({});
      if (action === "approve") return (yield* approveOverlay(projectId, goalInstanceId)).status;
      yield* reopenOverlay(goalInstanceId, true);
      return Option.getOrNull(
        Option.map(yield* findOverlay(projectId, goalInstanceId), (o) => o.status),
      );
    }, sql.withTransaction),
    // A user reopening the spec must have a chance to edit and approve it before a merge retry.
    relockForVerification: Effect.fn("Wiki.relockForVerification")(function* (
      projectId: string,
      goalInstanceId: string,
    ) {
      const awaiting =
        yield* sql`SELECT 1 FROM wiki_overlays WHERE project_id = ${projectId} AND goal_instance_id = ${goalInstanceId} AND awaiting_spec_approval = 1`;
      if (awaiting.length > 0) return false;
      yield* approveOverlay(projectId, goalInstanceId);
      return true;
    }, sql.withTransaction),
    readConsistently: sql.withTransaction,
    specVersion: history.specVersion,
    readGoalHistory: history.read,
    goalHistorySources: history.sources,
    changedRules: history.changedRules,
    openWikiProposal,
    openUserEdit,
    activeOverlay,
    findOverlay,
    listOverlays,
    listPendingWikiProposals,
    findPendingWikiProposal,
    /**
     * Writes to a draft Overlay, a Goal's, a wiki proposal's or a user edit's, by its id. Base
     * changes when the Overlay is promoted (`promoteOverlay`).
     */
    overlay: {
      saveDomainPage,
      saveDomainRule,
      saveKnowledgeArticle,
      saveAdr,
      saveVocabularyEntry,
      deleteDomainPage,
      deleteDomainRule,
      deleteKnowledgeArticle,
      deleteAdr,
      deleteVocabularyEntry,
    },
    countSpecEntries,
    approveOverlay,
    reopenOverlay,
    readBaseRevision: baseRevisionOf,
    readBase,
    readGoalView,
    readOverlayView,
    findDomainPage,
    findKnowledgeArticle,
    findAdr,
    readProjectVocabulary,
    findVocabularyEntries,
    listAcceptedAdrs,
    readWikiIndex,
    listChallengedProvenance,
    readBaseKeys,
    readOverlayChanges,
    promoteOverlay,
    discardOverlay,
    discardPendingWikiProposals,
    detectOverlayConflicts,
  };
});

/** Each project's wiki: Base and the Goal Overlays on it, in the owner's `SqlClient`. */
export class Wiki extends Context.Service<Wiki, Effect.Success<typeof make>>()(
  "memory-agent/wiki/wiki",
) {
  static readonly layer = Layer.effect(Wiki, make);
}
