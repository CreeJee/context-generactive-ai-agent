import {
  Array as Arr,
  Clock,
  Context,
  DateTime,
  Effect,
  Layer,
  Match,
  Number as Num,
  Option,
  Schema,
} from "effect";
import { SqlClient, type SqlError, SqlSchema } from "effect/sql";
import {
  Adr,
  DomainRule,
  GlossaryEntry,
  GlossaryTermTaken,
  KnowledgeArticle,
  DomainLayerImpure,
  DomainPage,
  isOverlayActive,
  OverlayEmpty,
  OverlayLocked,
  OverlayNotActive,
  OverlayNotFound,
  OverlayStatus,
  Provenance,
  WikiEntryKind,
  WikiRevisionNotFound,
  type WikiView,
} from "./contracts.ts";
import { overlayConflicts } from "./conflicts.ts";

/**
 * The project wiki over the engine SQLite tables (decisions.md "위키는 엔진 SQLite의 Base와 Goal
 * Overlay에 둔다"). Writes go to a Goal's Overlay, which the first write opens at the project's
 * current base_revision. A read gives Base, or Base with a Goal's active Overlay applied and the
 * entries it changed marked. Promotion applies an Overlay to Base and raises base_revision by one;
 * discarding closes it and leaves Base as it was.
 */

/** A domain page's own fields; its rules are entries of their own. */
const PageHead = Schema.Struct({
  slug: Schema.String,
  title: Schema.String,
  summary: Schema.String,
});
type PageHead = typeof PageHead.Type;

const OverlayRow = Schema.Struct({
  project_id: Schema.String,
  goal_instance_id: Schema.String,
  status: OverlayStatus,
  base_revision_at_open: Schema.Int,
});

/** A Goal's Overlay as the service reports it. */
export interface Overlay {
  readonly projectId: string;
  readonly goalInstanceId: string;
  readonly status: OverlayStatus;
  readonly baseRevisionAtOpen: number;
}

const toOverlay = (row: typeof OverlayRow.Type): Overlay => ({
  projectId: row.project_id,
  goalInstanceId: row.goal_instance_id,
  status: row.status,
  baseRevisionAtOpen: row.base_revision_at_open,
});

const EntryRow = Schema.Struct({
  kind: WikiEntryKind,
  entry_key: Schema.String,
  entry: Schema.NullOr(Schema.String),
});

const decodeJson = <S extends Schema.Top & { readonly DecodingServices: never }>(schema: S) =>
  Schema.decodeUnknownEffect(Schema.fromJsonString(schema));

const encodeJson = <S extends Schema.Top & { readonly EncodingServices: never }>(schema: S) =>
  Schema.encodeEffect(Schema.fromJsonString(schema));

const ruleKey = (rule: { readonly slug: string; readonly ruleId: string }) =>
  `${rule.slug}/${rule.ruleId}`;
const glossaryKey = (entry: { readonly domainTerm: string }) => entry.domainTerm.toLowerCase();

/** A row of the view: the entry's JSON value, and 1 when the Goal's Overlay changed it. */
const ViewedRow = <S extends Schema.Top & { readonly DecodingServices: never }>(value: S) =>
  Schema.Array(
    Schema.Struct({ value: Schema.fromJsonString(value), fromOverlay: Schema.BooleanFromBit }),
  );

const EntryKeyRows = Schema.Array(Schema.Struct({ entry_key: Schema.String }));

/** Repository path pieces and code file extensions a domain-layer text must not name. */
const implementationDetail =
  /\b(?:packages|apps|src|node_modules)\/|\.(?:ts|tsx|js|jsx|mjs|cjs)\b/i;

/** Normative prescription phrasing forbidden in non-normative Knowledge articles. */
const normativeStatement =
  /\b(?:MUST\s+NOT|SHALL\s+NOT|MUST|REQUIRED)\b|(?:반드시\s+[^.\n]{1,40}?해야\s*(?:한다|합니다)|금지(?:한다|합니다|된다)|허용하지\s*않(?:는다|습니다))/i;

/**
 * The first repository path piece or code file extension in a domain page's title or summary or a
 * domain rule's body, as field and matched text. ADRs and the glossary are not checked.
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

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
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

  const overlayInProject = SqlSchema.findOneOption({
    Request: Schema.Struct({ projectId: Schema.String, goalInstanceId: Schema.String }),
    Result: OverlayRow,
    execute: ({ projectId, goalInstanceId }) => sql`
      SELECT project_id, goal_instance_id, status, base_revision_at_open FROM wiki_overlays
      WHERE project_id = ${projectId} AND goal_instance_id = ${goalInstanceId}`,
  });

  const activeOverlayInProject = SqlSchema.findOneOption({
    Request: Schema.Struct({ projectId: Schema.String, goalInstanceId: Schema.String }),
    Result: OverlayRow,
    execute: ({ projectId, goalInstanceId }) => sql`
      SELECT project_id, goal_instance_id, status, base_revision_at_open FROM wiki_overlays
      WHERE project_id = ${projectId} AND goal_instance_id = ${goalInstanceId}
        AND status IN ('draft', 'approved')`,
  });

  const overlayOf = (projectId: string, goalInstanceId: string) =>
    Effect.map(overlayInProject({ projectId, goalInstanceId }), Option.map(toOverlay));

  /** The Goal's Overlay, found by the Goal alone: a Goal works in one project. */
  const overlayOfGoal = SqlSchema.findOneOption({
    Request: Schema.String,
    Result: OverlayRow,
    execute: (goalInstanceId) => sql`
      SELECT project_id, goal_instance_id, status, base_revision_at_open FROM wiki_overlays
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
    return toOverlay(found.value);
  });

  /** The Goal's active (draft or approved) Overlay in the project, if any. */
  const activeOverlay = Effect.fn("Wiki.activeOverlay")(function* (
    projectId: string,
    goalInstanceId: string,
  ) {
    return Option.map(yield* activeOverlayInProject({ projectId, goalInstanceId }), toOverlay);
  });

  /** The Goal's Overlay in the project whatever its status, if it has one. Read-only. */
  const findOverlay = Effect.fn("Wiki.findOverlay")(function* (
    projectId: string,
    goalInstanceId: string,
  ) {
    return yield* overlayOf(projectId, goalInstanceId);
  });

  /** The Goal's Overlay, opened as a draft at the current base_revision when it has none. */
  const openOverlay = Effect.fn("Wiki.openOverlay")(function* (
    projectId: string,
    goalInstanceId: string,
  ) {
    const existing = yield* overlayOf(projectId, goalInstanceId);
    if (Option.isSome(existing)) return existing.value;
    const baseRevision = yield* baseRevisionOf(projectId);
    const openedAt = yield* isoNow;
    yield* sql`
        INSERT INTO wiki_overlays (project_id, goal_instance_id, status, base_revision_at_open, opened_at)
        VALUES (${projectId}, ${goalInstanceId}, 'draft', ${baseRevision}, ${openedAt})`;
    return {
      projectId,
      goalInstanceId,
      status: "draft",
      baseRevisionAtOpen: baseRevision,
    } satisfies Overlay;
  }, sql.withTransaction);

  const overlayEntries = SqlSchema.findAll({
    Request: Schema.Struct({ projectId: Schema.String, goalInstanceId: Schema.String }),
    Result: EntryRow,
    execute: ({ projectId, goalInstanceId }) => sql`
      SELECT kind, entry_key, entry FROM wiki_overlay_entries
      WHERE project_id = ${projectId} AND goal_instance_id = ${goalInstanceId}`,
  });

  /** Base's entries keyed and encoded as Overlay entries are. */
  const baseEntries = (projectId: string) => sql`
    SELECT 'domain_page' AS kind, slug AS entry_key,
      json_object('slug', slug, 'title', title, 'summary', summary) AS entry
    FROM wiki_domain_pages WHERE project_id = ${projectId}
    UNION ALL
    SELECT 'domain_rule', slug || '/' || rule_id, rule
    FROM wiki_domain_rules WHERE project_id = ${projectId}
    UNION ALL
    SELECT 'knowledge_article', slug, article FROM wiki_knowledge WHERE project_id = ${projectId}
    UNION ALL
    SELECT 'adr', adr_id, adr FROM wiki_adrs WHERE project_id = ${projectId}
    UNION ALL
    SELECT 'glossary_term', lower(domain_term),
      json_object('domainTerm', domain_term, 'codeTerm', code_term, 'meaning', meaning,
        'forbiddenSynonyms', json(forbidden_synonyms), 'provenance', json(provenance))
    FROM wiki_glossary WHERE project_id = ${projectId}`;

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

  /** Base's entries at `revision`: for each key, the last promotion up to it, unless it deleted it. */
  const entriesAtRevision = (projectId: string, revision: number) => sql`
    SELECT kind, entry_key, entry, 0 AS from_overlay FROM (
      SELECT e.kind, e.entry_key, e.entry,
        row_number() OVER (
          PARTITION BY e.kind, e.entry_key ORDER BY o.promoted_revision DESC
        ) AS recency
      FROM wiki_overlays o
      JOIN wiki_overlay_entries e
        ON e.project_id = o.project_id AND e.goal_instance_id = o.goal_instance_id
      WHERE o.project_id = ${projectId} AND o.status = 'promoted'
        AND o.promoted_revision <= ${revision})
    WHERE recency = 1 AND entry IS NOT NULL`;

  /** A query giving entry rows (kind, entry_key, entry, from_overlay), as the view reads them. */
  type EntriesQuery = ReturnType<typeof entriesAtRevision>;

  /** Domain pages with their rules; rules without a page head show under a page named by their slug. */
  const readDomainPages = (entries: EntriesQuery) =>
    Effect.flatMap(
      sql`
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
        ORDER BY slugs.slug`,
      Schema.decodeUnknownEffect(ViewedRow(DomainPage)),
    );

  const readEntriesOfKind = <S extends Schema.Top & { readonly DecodingServices: never }>(
    entries: EntriesQuery,
    kind: WikiEntryKind,
    value: S,
  ) =>
    Effect.flatMap(
      sql`
        SELECT entry AS value, from_overlay AS "fromOverlay" FROM (${entries})
        WHERE kind = ${kind} ORDER BY entry_key`,
      Schema.decodeUnknownEffect(ViewedRow(value)),
    );

  /** The view of the entries: domain pages with their rules, knowledge, ADRs and glossary, by key. */
  const readViewOf = (
    entries: EntriesQuery,
  ): Effect.Effect<WikiView, SqlError.SqlError | Schema.SchemaError> =>
    Effect.all(
      {
        domainPages: readDomainPages(entries),
        knowledge: readEntriesOfKind(entries, "knowledge_article", KnowledgeArticle),
        adrs: readEntriesOfKind(entries, "adr", Adr),
        glossary: readEntriesOfKind(entries, "glossary_term", GlossaryEntry),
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

  /**
   * Base as it was at `revision`, rebuilt from the promotions up to it. Fails with
   * `WikiRevisionNotFound` for a revision Base has never been at.
   */
  const readBaseAtRevision = Effect.fn("Wiki.readBaseAtRevision")(function* (
    projectId: string,
    revision: number,
  ) {
    const baseRevision = yield* baseRevisionOf(projectId);
    if (!Num.between(revision, { minimum: 0, maximum: baseRevision })) {
      return yield* WikiRevisionNotFound.make({ projectId, revision });
    }
    return yield* readViewOf(entriesAtRevision(projectId, revision));
  });

  const listEntryPromotions = SqlSchema.findAll({
    Request: Schema.Struct({
      projectId: Schema.String,
      kind: WikiEntryKind,
      entryKey: Schema.String,
    }),
    Result: Schema.Struct({
      revision: Schema.Int,
      goalInstanceId: Schema.String,
      promotedAt: Schema.String,
      entry: Schema.OptionFromNullOr(Schema.String),
    }),
    execute: ({ projectId, kind, entryKey }) => sql`
      SELECT o.promoted_revision AS revision, o.goal_instance_id AS "goalInstanceId",
        o.closed_at AS "promotedAt", e.entry
      FROM wiki_overlays o
      JOIN wiki_overlay_entries e
        ON e.project_id = o.project_id AND e.goal_instance_id = o.goal_instance_id
      WHERE o.project_id = ${projectId} AND o.status = 'promoted'
        AND e.kind = ${kind} AND e.entry_key = ${entryKey}
      ORDER BY o.promoted_revision`,
  });

  /** Every promotion that set or deleted one entry, oldest first; a deletion has no entry. */
  const listEntryHistory = Effect.fn("Wiki.listEntryHistory")(function* (
    projectId: string,
    kind: WikiEntryKind,
    entryKey: string,
  ) {
    return yield* listEntryPromotions({ projectId, kind, entryKey });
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

  const putEntry = (
    projectId: string,
    goalInstanceId: string,
    kind: WikiEntryKind,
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

  /** Puts a domain page's title and summary in the Goal's Overlay; its rules are put one by one. */
  const putDomainPage = Effect.fn("Wiki.putDomainPage")(function* (
    projectId: string,
    goalInstanceId: string,
    page: PageHead,
  ) {
    yield* writableOverlay(projectId, goalInstanceId);
    const head: PageHead = { slug: page.slug, title: page.title, summary: page.summary };
    yield* putEntry(
      projectId,
      goalInstanceId,
      "domain_page",
      page.slug,
      yield* encodeJson(PageHead)(head),
    );
  }, sql.withTransaction);

  const putDomainRule = Effect.fn("Wiki.putDomainRule")(function* (
    projectId: string,
    goalInstanceId: string,
    rule: DomainRule,
  ) {
    yield* writableOverlay(projectId, goalInstanceId);
    yield* putEntry(
      projectId,
      goalInstanceId,
      "domain_rule",
      ruleKey(rule),
      yield* encodeJson(DomainRule)(rule),
    );
  }, sql.withTransaction);

  const putKnowledgeArticle = Effect.fn("Wiki.putKnowledgeArticle")(function* (
    projectId: string,
    goalInstanceId: string,
    article: KnowledgeArticle,
  ) {
    yield* writableOverlay(projectId, goalInstanceId);
    yield* putEntry(
      projectId,
      goalInstanceId,
      "knowledge_article",
      article.slug,
      yield* encodeJson(KnowledgeArticle)(article),
    );
  }, sql.withTransaction);

  const putAdr = Effect.fn("Wiki.putAdr")(function* (
    projectId: string,
    goalInstanceId: string,
    adr: Adr,
  ) {
    yield* writableOverlay(projectId, goalInstanceId);
    yield* putEntry(projectId, goalInstanceId, "adr", adr.adrId, yield* encodeJson(Adr)(adr));
  }, sql.withTransaction);

  /**
   * Puts a glossary entry in the Goal's Overlay, replacing the one with the same domainTerm (case
   * aside). A codeTerm another entry of the Goal's effective view holds, case aside, is refused.
   */
  const putGlossaryEntry = Effect.fn("Wiki.putGlossaryEntry")(function* (
    projectId: string,
    goalInstanceId: string,
    entry: GlossaryEntry,
  ) {
    const overlay = yield* writableOverlay(projectId, goalInstanceId);
    const key = glossaryKey(entry);
    const holdersOfCodeTerm = yield* sql`
      SELECT entry_key FROM (${effectiveEntries(projectId, Option.some(overlay))})
      WHERE kind = 'glossary_term' AND entry_key <> ${key}
        AND lower(json_extract(entry, '$.codeTerm')) = lower(${entry.codeTerm})
      LIMIT 1`;
    if (holdersOfCodeTerm.length > 0) {
      return yield* GlossaryTermTaken.make({ field: "codeTerm", term: entry.codeTerm });
    }
    yield* putEntry(
      projectId,
      goalInstanceId,
      "glossary_term",
      key,
      yield* encodeJson(GlossaryEntry)(entry),
    );
  }, sql.withTransaction);

  /** Writes a tombstone (NULL entry) for one key in the Goal's draft Overlay. */
  const deleteEntry = (
    projectId: string,
    goalInstanceId: string,
    kind: WikiEntryKind,
    key: string,
  ) =>
    Effect.andThen(
      writableOverlay(projectId, goalInstanceId),
      putEntry(projectId, goalInstanceId, kind, key, null),
    ).pipe(sql.withTransaction);

  const deleteDomainPage = Effect.fn("Wiki.deleteDomainPage")(
    (projectId: string, goalInstanceId: string, slug: string) =>
      Effect.gen(function* () {
        const overlay = yield* writableOverlay(projectId, goalInstanceId);
        yield* putEntry(projectId, goalInstanceId, "domain_page", slug, null);
        // The page's rules go with it, so a page opened again under the slug starts empty.
        const pageRules = yield* Effect.flatMap(
          sql`
            SELECT entry_key FROM (${effectiveEntries(projectId, Option.some(overlay))})
            WHERE kind = 'domain_rule' AND json_extract(entry, '$.slug') = ${slug}`,
          Schema.decodeUnknownEffect(EntryKeyRows),
        );
        yield* Effect.forEach(
          pageRules,
          ({ entry_key }) => putEntry(projectId, goalInstanceId, "domain_rule", entry_key, null),
          { discard: true, concurrency: 1 },
        );
      }).pipe(sql.withTransaction),
  );
  const deleteDomainRule = Effect.fn("Wiki.deleteDomainRule")(
    (projectId: string, goalInstanceId: string, slug: string, ruleId: string) =>
      deleteEntry(projectId, goalInstanceId, "domain_rule", ruleKey({ slug, ruleId })),
  );
  const deleteKnowledgeArticle = Effect.fn("Wiki.deleteKnowledgeArticle")(
    (projectId: string, goalInstanceId: string, slug: string) =>
      deleteEntry(projectId, goalInstanceId, "knowledge_article", slug),
  );
  const deleteAdr = Effect.fn("Wiki.deleteAdr")(
    (projectId: string, goalInstanceId: string, adrId: string) =>
      deleteEntry(projectId, goalInstanceId, "adr", adrId),
  );
  const deleteGlossaryEntry = Effect.fn("Wiki.deleteGlossaryEntry")(
    (projectId: string, goalInstanceId: string, domainTerm: string) =>
      deleteEntry(projectId, goalInstanceId, "glossary_term", glossaryKey({ domainTerm })),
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

  /** How many pages, rules, articles and ADRs the Overlay sets: its spec, glossary aside. */
  const countSpecEntries = SqlSchema.findOne({
    Request: Schema.Struct({ projectId: Schema.String, goalInstanceId: Schema.String }),
    Result: Schema.Struct({ specEntries: Schema.Int }),
    execute: ({ projectId, goalInstanceId }) => sql`
      SELECT count(*) AS "specEntries" FROM wiki_overlay_entries
      WHERE project_id = ${projectId} AND goal_instance_id = ${goalInstanceId}
        AND entry IS NOT NULL AND kind <> 'glossary_term'`,
  });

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
            Effect.map(decodeJson(PageHead)(entry), (page) =>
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
   * Locks the Goal's spec: a draft Overlay with at least one page, rule or ADR and no domain-layer
   * purity violation becomes approved; an approved one is given as is. Fails with
   * `OverlayNotFound` for a Goal that never wrote to the wiki.
   */
  const approveOverlay = Effect.fn("Wiki.approveOverlay")(function* (
    projectId: string,
    goalInstanceId: string,
  ) {
    const found = yield* overlayOf(projectId, goalInstanceId);
    if (Option.isNone(found)) return yield* OverlayNotFound.make({ goalInstanceId });
    const overlay = found.value;
    return yield* Match.value(overlay.status).pipe(
      Match.when("approved", () => Effect.succeed(overlay)),
      Match.when("draft", () =>
        Effect.gen(function* () {
          const { specEntries } = yield* countSpecEntries({ projectId, goalInstanceId }).pipe(
            // A count always gives one row.
            Effect.catchTag("NoSuchElementError", Effect.die),
          );
          if (specEntries === 0) return yield* OverlayEmpty.make({ goalInstanceId });
          const impurity = yield* overlayImpurity(projectId, goalInstanceId);
          if (Option.isSome(impurity)) return yield* impurity.value;
          yield* sql`
            UPDATE wiki_overlays SET status = 'approved'
            WHERE project_id = ${projectId} AND goal_instance_id = ${goalInstanceId}`;
          const approved: Overlay = { ...overlay, status: "approved" };
          return approved;
        }),
      ),
      Match.orElse((status) => Effect.fail(OverlayNotActive.make({ goalInstanceId, status }))),
    );
  }, sql.withTransaction);

  /** Unlocks the Goal's spec: an approved Overlay goes back to draft; any other changes nothing. */
  const reopenOverlay = Effect.fn("Wiki.reopenOverlay")(function* (goalInstanceId: string) {
    yield* sql`
      UPDATE wiki_overlays SET status = 'draft'
      WHERE goal_instance_id = ${goalInstanceId} AND status = 'approved'`;
  });

  /** Writes one Overlay entry into Base at `revision`; a NULL entry deletes the key. */
  const promoteEntry = (projectId: string, revision: number, row: typeof EntryRow.Type) => {
    const key = row.entry_key;
    const entry = row.entry;
    return Match.value(row.kind).pipe(
      Match.when("domain_page", () =>
        entry === null
          ? sql`DELETE FROM wiki_domain_pages WHERE project_id = ${projectId} AND slug = ${key}`
          : Effect.flatMap(
              decodeJson(PageHead)(entry),
              (page) => sql`
              INSERT INTO wiki_domain_pages (project_id, slug, title, summary, changed_revision)
              VALUES (${projectId}, ${page.slug}, ${page.title}, ${page.summary}, ${revision})
              ON CONFLICT(project_id, slug) DO UPDATE SET title = excluded.title,
                summary = excluded.summary, changed_revision = excluded.changed_revision`,
            ),
      ),
      Match.when("domain_rule", () =>
        entry === null
          ? sql`DELETE FROM wiki_domain_rules
              WHERE project_id = ${projectId} AND slug || '/' || rule_id = ${key}`
          : Effect.flatMap(
              decodeJson(DomainRule)(entry),
              (rule) => sql`
              INSERT INTO wiki_domain_rules (project_id, slug, rule_id, rule, changed_revision)
              VALUES (${projectId}, ${rule.slug}, ${rule.ruleId}, ${entry}, ${revision})
              ON CONFLICT(project_id, slug, rule_id) DO UPDATE SET rule = excluded.rule,
                changed_revision = excluded.changed_revision`,
            ),
      ),
      Match.when("knowledge_article", () =>
        entry === null
          ? sql`DELETE FROM wiki_knowledge WHERE project_id = ${projectId} AND slug = ${key}`
          : sql`
              INSERT INTO wiki_knowledge (project_id, slug, article, changed_revision)
              VALUES (${projectId}, ${key}, ${entry}, ${revision})
              ON CONFLICT(project_id, slug) DO UPDATE SET article = excluded.article,
                changed_revision = excluded.changed_revision`,
      ),
      Match.when("adr", () =>
        entry === null
          ? sql`DELETE FROM wiki_adrs WHERE project_id = ${projectId} AND adr_id = ${key}`
          : sql`
              INSERT INTO wiki_adrs (project_id, adr_id, adr, changed_revision)
              VALUES (${projectId}, ${key}, ${entry}, ${revision})
              ON CONFLICT(project_id, adr_id) DO UPDATE SET adr = excluded.adr,
                changed_revision = excluded.changed_revision`,
      ),
      Match.when("glossary_term", () =>
        // The Base rows of every glossary key were deleted before this, so moving a codeTerm
        // between domainTerms in one Overlay never trips the code_term unique index.
        entry === null
          ? Effect.void
          : Effect.gen(function* () {
              const term = yield* decodeJson(GlossaryEntry)(entry);
              const synonyms = yield* encodeJson(Schema.Array(Schema.String))(
                term.forbiddenSynonyms,
              );
              const provenance = yield* encodeJson(Provenance)(term.provenance);
              yield* sql`
                  INSERT INTO wiki_glossary (project_id, domain_term, code_term, meaning,
                    forbidden_synonyms, provenance, changed_revision)
                  VALUES (${projectId}, ${term.domainTerm}, ${term.codeTerm}, ${term.meaning},
                    ${synonyms}, ${provenance}, ${revision})`;
            }),
      ),
      Match.exhaustive,
    );
  };

  /**
   * In one transaction, applies the Goal's active Overlay to Base, raises the project's
   * base_revision by one and marks the Overlay promoted. Gives the new base_revision. Fails with
   * `OverlayNotFound` for a Goal that never wrote to the wiki and `OverlayNotActive` for a closed
   * Overlay.
   */
  const promoteOverlay = Effect.fn("Wiki.promoteOverlay")(function* (goalInstanceId: string) {
    const { projectId } = yield* requireActiveOverlay(goalInstanceId);
    const revision = (yield* baseRevisionOf(projectId)) + 1;
    const entries = yield* overlayEntries({ projectId, goalInstanceId });
    yield* Effect.forEach(
      entries.filter(({ kind }) => kind === "glossary_term"),
      ({ entry_key }) => sql`DELETE FROM wiki_glossary
        WHERE project_id = ${projectId} AND lower(domain_term) = ${entry_key}`,
      { discard: true, concurrency: 1 },
    );
    yield* Effect.forEach(entries, (row) => promoteEntry(projectId, revision, row), {
      discard: true,
      concurrency: 1,
    });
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
    yield* sql`
      UPDATE wiki_overlays SET status = 'discarded', closed_at = ${closedAt}
      WHERE goal_instance_id = ${goalInstanceId} AND status IN ('draft', 'approved')`;
  });

  /**
   * Every key the project's open and promoted Overlays change. A glossary entry also holds its
   * codeTerm, so it gives a second key for it, `codeTerm:` and the lowercased codeTerm.
   */
  const overlayKeys = SqlSchema.findAll({
    Request: Schema.String,
    Result: Schema.Struct({
      goalInstanceId: Schema.String,
      status: OverlayStatus,
      promotedRevision: Schema.NullOr(Schema.Int),
      kind: WikiEntryKind,
      key: Schema.String,
    }),
    execute: (projectId) => sql`
      WITH changed AS (
        SELECT overlay.goal_instance_id, overlay.status, overlay.promoted_revision,
          overlay_entry.kind, overlay_entry.entry_key, overlay_entry.entry
        FROM wiki_overlays overlay
        JOIN wiki_overlay_entries overlay_entry
          ON overlay_entry.project_id = overlay.project_id
            AND overlay_entry.goal_instance_id = overlay.goal_instance_id
        WHERE overlay.project_id = ${projectId}
          AND overlay.status IN ('draft', 'approved', 'promoted'))
      SELECT goal_instance_id AS "goalInstanceId", status, promoted_revision AS "promotedRevision",
        kind, entry_key AS key
      FROM changed
      UNION ALL
      SELECT goal_instance_id, status, promoted_revision, kind,
        'codeTerm:' || lower(json_extract(entry, '$.codeTerm'))
      FROM changed WHERE kind = 'glossary_term' AND entry IS NOT NULL`,
  });

  /**
   * The keys the Goal's active Overlay changes that another active Overlay of the project also
   * changes, or that Base changed after the Overlay opened, in a fixed order.
   */
  const detectOverlayConflicts = Effect.fn("Wiki.detectOverlayConflicts")(function* (
    overlay: Overlay,
  ) {
    return overlayConflicts({
      goalInstanceId: overlay.goalInstanceId,
      baseRevisionAtOpen: overlay.baseRevisionAtOpen,
      keys: yield* overlayKeys(overlay.projectId),
    });
  });

  const listOverlayRows = SqlSchema.findAll({
    Request: Schema.String,
    Result: Schema.Struct({
      goal_instance_id: Schema.String,
      status: OverlayStatus,
      base_revision_at_open: Schema.Int,
      opened_at: Schema.String,
      promoted_revision: Schema.NullOr(Schema.Int),
      entry_count: Schema.Int,
    }),
    execute: (projectId) => sql`
      SELECT o.goal_instance_id, o.status, o.base_revision_at_open, o.opened_at,
        o.promoted_revision,
        (SELECT count(*) FROM wiki_overlay_entries e
          WHERE e.project_id = o.project_id AND e.goal_instance_id = o.goal_instance_id) AS entry_count
      FROM wiki_overlays o
      WHERE o.project_id = ${projectId}
      ORDER BY o.id DESC`,
  });

  /** Every Overlay of the project, newest first, with its entry count. Read-only. */
  const listOverlays = Effect.fn("Wiki.listOverlays")(function* (projectId: string) {
    const rows = yield* listOverlayRows(projectId);
    return rows.map((row) => ({
      goalInstanceId: row.goal_instance_id,
      status: row.status,
      baseRevisionAtOpen: row.base_revision_at_open,
      openedAt: row.opened_at,
      promotedRevision: row.promoted_revision,
      entryCount: row.entry_count,
    }));
  });

  const listActiveOverlayRows = SqlSchema.findAll({
    Request: Schema.Struct({ projectId: Schema.String, goalInstanceIdPrefix: Schema.String }),
    Result: Schema.Struct({
      goalInstanceId: Schema.String,
      openedAt: Schema.String,
      entryCount: Schema.Int,
    }),
    execute: ({ projectId, goalInstanceIdPrefix }) => sql`
      SELECT o.goal_instance_id AS "goalInstanceId", o.opened_at AS "openedAt",
        (SELECT count(*) FROM wiki_overlay_entries e
          WHERE e.project_id = o.project_id AND e.goal_instance_id = o.goal_instance_id)
          AS "entryCount"
      FROM wiki_overlays o
      WHERE o.project_id = ${projectId} AND o.status IN ('draft', 'approved')
        AND substr(o.goal_instance_id, 1, length(${goalInstanceIdPrefix})) = ${goalInstanceIdPrefix}
      ORDER BY o.id DESC`,
  });

  /** The project's active (draft or approved) Overlays whose Goal id starts with the prefix, newest first. */
  const listActiveOverlays = Effect.fn("Wiki.listActiveOverlays")(function* (
    projectId: string,
    goalInstanceIdPrefix: string,
  ) {
    return yield* listActiveOverlayRows({ projectId, goalInstanceIdPrefix });
  });

  return {
    openOverlay,
    activeOverlay,
    findOverlay,
    listOverlays,
    listActiveOverlays,
    putDomainPage,
    putDomainRule,
    putKnowledgeArticle,
    putAdr,
    putGlossaryEntry,
    deleteDomainPage,
    deleteDomainRule,
    deleteKnowledgeArticle,
    deleteAdr,
    deleteGlossaryEntry,
    approveOverlay,
    reopenOverlay,
    readBaseRevision: baseRevisionOf,
    readBase,
    readGoalView,
    readOverlayView,
    readBaseAtRevision,
    listEntryHistory,
    promoteOverlay,
    discardOverlay,
    detectOverlayConflicts,
  };
});

/** Each project's wiki: Base and the Goal Overlays on it, in the owner's `SqlClient`. */
export class Wiki extends Context.Service<Wiki, Effect.Success<typeof make>>()(
  "memory-agent/wiki/wiki",
) {
  static readonly layer = Layer.effect(Wiki, make);
}
