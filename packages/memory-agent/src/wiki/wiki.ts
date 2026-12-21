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
import { SqlClient, SqlSchema } from "effect/sql";
import {
  Adr,
  DomainRule,
  GlossaryTerm,
  GlossaryTermTaken,
  KnowledgeArticle,
  DomainLayerImpure,
  DomainPage,
  isOverlayActive,
  OverlayEmpty,
  OverlayLocked,
  OverlayNotActive,
  OverlayOrigin,
  OverlayStatus,
  WikiEntryKind,
  WikiRevisionNotFound,
  type WikiView,
} from "./contracts.ts";
import { codeTermKey, overlayConflicts } from "./conflicts.ts";

/**
 * The project wiki over the engine SQLite tables (decisions.md "위키는 엔진 SQLite의 Base와 Goal
 * Overlay에 둔다"). Writes go to a Goal's Overlay, which the first write opens at the project's
 * current base_revision. A read gives Base, or Base with a Goal's active Overlay applied and the
 * entries it changed marked. Promotion applies an Overlay to Base and raises base_revision by one;
 * discarding closes it and leaves Base as it was.
 */

/** A domain page's own fields; its rules are entries of their own. */
const DomainPageHeader = Schema.Struct({
  slug: Schema.String,
  title: Schema.String,
  summary: Schema.String,
});
type DomainPageHeader = typeof DomainPageHeader.Type;

const OverlayRow = Schema.Struct({
  project_id: Schema.String,
  goal_instance_id: Schema.String,
  origin: OverlayOrigin,
  status: OverlayStatus,
  base_revision_at_open: Schema.Int,
});

/** A Goal's Overlay as the service reports it. */
export interface Overlay {
  readonly projectId: string;
  readonly goalInstanceId: string;
  readonly origin: OverlayOrigin;
  readonly status: OverlayStatus;
  readonly baseRevisionAtOpen: number;
}

const toOverlay = (row: typeof OverlayRow.Type): Overlay => ({
  projectId: row.project_id,
  goalInstanceId: row.goal_instance_id,
  origin: row.origin,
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
const glossaryTermKey = (entry: { readonly domainTerm: string }) => entry.domainTerm.toLowerCase();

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

  const baseRevisionOf = (projectId: string) =>
    SqlSchema.findAll({
      Request: Schema.String,
      Result: Schema.Struct({ base_revision: Schema.Int }),
      execute: (id) => sql`SELECT base_revision FROM wiki_base_revisions WHERE project_id = ${id}`,
    })(projectId).pipe(Effect.map((revisionRows) => revisionRows.at(0)?.base_revision ?? 0));

  const overlayRows = SqlSchema.findAll({
    Request: Schema.Struct({
      projectId: Schema.NullOr(Schema.String),
      goalInstanceId: Schema.String,
    }),
    Result: OverlayRow,
    execute: ({ projectId, goalInstanceId }) =>
      projectId === null
        ? sql`SELECT project_id, goal_instance_id, origin, status, base_revision_at_open FROM wiki_overlays
            WHERE goal_instance_id = ${goalInstanceId} ORDER BY id`
        : sql`SELECT project_id, goal_instance_id, origin, status, base_revision_at_open FROM wiki_overlays
            WHERE project_id = ${projectId} AND goal_instance_id = ${goalInstanceId}`,
  });

  const overlayOf = (projectId: string | null, goalInstanceId: string) =>
    Effect.map(overlayRows({ projectId, goalInstanceId }), (overlays) =>
      Option.map(Option.fromNullishOr(overlays.at(0)), toOverlay),
    );

  /** The Goal's active (draft or approved) Overlay in the project, if any. */
  const activeOverlay = Effect.fn("Wiki.activeOverlay")(function* (
    projectId: string,
    goalInstanceId: string,
  ) {
    const overlay = yield* overlayOf(projectId, goalInstanceId);
    return Option.filter(overlay, ({ status }) => isOverlayActive(status));
  });

  /** The Goal's Overlay in the project whatever its status, if it has one. Read-only. */
  const findOverlay = Effect.fn("Wiki.findOverlay")(function* (
    projectId: string,
    goalInstanceId: string,
  ) {
    return yield* overlayOf(projectId, goalInstanceId);
  });

  /** Opens an Overlay as a draft at the current base_revision, or gives the one already open. */
  const openOverlayOf = (origin: OverlayOrigin) =>
    Effect.fn("Wiki.openOverlay")(function* (projectId: string, goalInstanceId: string) {
      const existing = yield* overlayOf(projectId, goalInstanceId);
      if (Option.isSome(existing)) return existing.value;
      const baseRevision = yield* baseRevisionOf(projectId);
      const openedAt = yield* isoNow;
      yield* sql`
        INSERT INTO wiki_overlays
          (project_id, goal_instance_id, origin, status, base_revision_at_open, opened_at)
        VALUES (${projectId}, ${goalInstanceId}, ${origin}, 'draft', ${baseRevision}, ${openedAt})`;
      return {
        projectId,
        goalInstanceId,
        origin,
        status: "draft",
        baseRevisionAtOpen: baseRevision,
      } satisfies Overlay;
    }, sql.withTransaction);

  /** The Goal's Overlay, opened as a draft at the current base_revision when it has none. */
  const openOverlay = openOverlayOf("goal");

  /** A wiki proposal's Overlay, opened as a draft at the current base_revision. */
  const openWikiProposal = openOverlayOf("wiki_proposal");

  const overlayEntries = SqlSchema.findAll({
    Request: Schema.Struct({ projectId: Schema.String, goalInstanceId: Schema.String }),
    Result: EntryRow,
    execute: ({ projectId, goalInstanceId }) => sql`
      SELECT kind, entry_key, entry FROM wiki_overlay_entries
      WHERE project_id = ${projectId} AND goal_instance_id = ${goalInstanceId}`,
  });

  const baseEntries = (projectId: string) => sql`
    SELECT kind, entry_key, entry FROM wiki_base_entries WHERE project_id = ${projectId}`;

  /**
   * The entries a reader of the Goal's view sees, one row per key: Base's, except where the Goal's
   * Overlay replaced or deleted them, and the Overlay's own, with `from_overlay` 1.
   */
  const effectiveEntries = (projectId: string, overlay: Option.Option<Overlay>) =>
    Option.match(overlay, {
      onNone: () => sql`
        SELECT kind, entry_key, entry, 0 AS from_overlay FROM (${baseEntries(projectId)})`,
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
      SELECT overlay_entry.kind, overlay_entry.entry_key, overlay_entry.entry,
        row_number() OVER (
          PARTITION BY overlay_entry.kind, overlay_entry.entry_key ORDER BY overlay.promoted_revision DESC
        ) AS recency
      FROM wiki_overlays overlay
      JOIN wiki_overlay_entries overlay_entry
        ON overlay_entry.project_id = overlay.project_id AND overlay_entry.goal_instance_id = overlay.goal_instance_id
      WHERE overlay.project_id = ${projectId} AND overlay.status = 'promoted'
        AND overlay.promoted_revision <= ${revision})
    WHERE recency = 1 AND entry IS NOT NULL`;

  type WikiEntries = ReturnType<typeof entriesAtRevision>;

  /** Domain pages with their rules; rules without a page head show under a page named by their slug. */
  const readDomainPages = (entries: WikiEntries) =>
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
    entries: WikiEntries,
    kind: WikiEntryKind,
    value: S,
  ) =>
    Effect.flatMap(
      sql`
        SELECT entry AS value, from_overlay AS "fromOverlay" FROM (${entries})
        WHERE kind = ${kind} ORDER BY entry_key`,
      Schema.decodeUnknownEffect(ViewedRow(value)),
    );

  /** The view's entries: domain pages with their rules, knowledge, ADRs and glossary, by key. */
  const readWikiEntries = (entries: WikiEntries) =>
    Effect.all(
      {
        domainPages: readDomainPages(entries),
        knowledgeArticles: readEntriesOfKind(entries, "knowledge_article", KnowledgeArticle),
        adrs: readEntriesOfKind(entries, "adr", Adr),
        glossaryTerms: readEntriesOfKind(entries, "glossary_term", GlossaryTerm),
      },
      { concurrency: 1 },
    );

  /** Base, or for a Goal with an active Overlay, Base with the Overlay's entries marked. */
  const readView = Effect.fn("Wiki.readView")(function* (
    projectId: string,
    goalInstanceId: string | null,
  ) {
    const baseRevision = yield* baseRevisionOf(projectId);
    const overlay =
      goalInstanceId === null ? Option.none() : yield* activeOverlay(projectId, goalInstanceId);
    return {
      baseRevision,
      goalInstanceId: Option.getOrNull(Option.map(overlay, (active) => active.goalInstanceId)),
      ...(yield* readWikiEntries(effectiveEntries(projectId, overlay))),
    } satisfies WikiView;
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
    return {
      baseRevision: revision,
      goalInstanceId: null,
      ...(yield* readWikiEntries(entriesAtRevision(projectId, revision))),
    } satisfies WikiView;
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
      SELECT overlay.promoted_revision AS revision, overlay.goal_instance_id AS "goalInstanceId",
        overlay.closed_at AS "promotedAt", overlay_entry.entry
      FROM wiki_overlays overlay
      JOIN wiki_overlay_entries overlay_entry
        ON overlay_entry.project_id = overlay.project_id AND overlay_entry.goal_instance_id = overlay.goal_instance_id
      WHERE overlay.project_id = ${projectId} AND overlay.status = 'promoted'
        AND overlay_entry.kind = ${kind} AND overlay_entry.entry_key = ${entryKey}
      ORDER BY overlay.promoted_revision`,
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
    page: DomainPageHeader,
  ) {
    yield* writableOverlay(projectId, goalInstanceId);
    const head: DomainPageHeader = { slug: page.slug, title: page.title, summary: page.summary };
    yield* putEntry(
      projectId,
      goalInstanceId,
      "domain_page",
      page.slug,
      yield* encodeJson(DomainPageHeader)(head),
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
  const putGlossaryTerm = Effect.fn("Wiki.putGlossaryTerm")(function* (
    projectId: string,
    goalInstanceId: string,
    entry: GlossaryTerm,
  ) {
    const overlay = yield* writableOverlay(projectId, goalInstanceId);
    const key = glossaryTermKey(entry);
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
      yield* encodeJson(GlossaryTerm)(entry),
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
  const deleteGlossaryTerm = Effect.fn("Wiki.deleteGlossaryTerm")(
    (projectId: string, goalInstanceId: string, domainTerm: string) =>
      deleteEntry(projectId, goalInstanceId, "glossary_term", glossaryTermKey({ domainTerm })),
  );

  /** The first domain- or knowledge-layer purity violation among the Overlay's own entries. */
  const overlayImpurity = (
    goalInstanceId: string,
    entries: ReadonlyArray<typeof EntryRow.Type>,
  ) => {
    const impure = (
      kind: "domain_page" | "domain_rule" | "knowledge_article",
      key: string,
      found: {
        readonly field: string;
        readonly matched: string;
        readonly reason: "implementation_detail" | "normative_statement";
      },
    ) => DomainLayerImpure.make({ goalInstanceId, kind, key, ...found });
    return Effect.forEach(
      entries,
      (overlayEntry): Effect.Effect<Option.Option<DomainLayerImpure>, Schema.SchemaError> =>
        overlayEntry.entry === null
          ? Effect.succeedNone
          : Match.value(overlayEntry.kind).pipe(
              Match.when("domain_page", () =>
                Effect.map(decodeJson(DomainPageHeader)(overlayEntry.entry ?? ""), (page) =>
                  Option.map(
                    domainLayerImpurity([
                      ["title", page.title],
                      ["summary", page.summary],
                    ]),
                    (found) =>
                      impure("domain_page", overlayEntry.entry_key, {
                        ...found,
                        reason: "implementation_detail",
                      }),
                  ),
                ),
              ),
              Match.when("domain_rule", () =>
                Effect.map(decodeJson(DomainRule)(overlayEntry.entry ?? ""), (rule) =>
                  Option.map(domainLayerImpurity([["body", rule.body]]), (found) =>
                    impure("domain_rule", overlayEntry.entry_key, {
                      ...found,
                      reason: "implementation_detail",
                    }),
                  ),
                ),
              ),
              Match.when("knowledge_article", () =>
                Effect.map(decodeJson(KnowledgeArticle)(overlayEntry.entry ?? ""), (article) =>
                  Option.map(
                    knowledgeLayerImpurity([
                      ["title", article.title],
                      ["summary", article.summary],
                      ["body", article.body],
                    ]),
                    (found) => impure("knowledge_article", overlayEntry.entry_key, found),
                  ),
                ),
              ),
              Match.orElse(() => Effect.succeedNone),
            ),
      { concurrency: 1 },
    ).pipe(Effect.map((found) => Option.firstSomeOf(found)));
  };

  /**
   * Locks the Goal's spec: a draft Overlay with at least one page, rule or ADR and no domain-layer
   * purity violation becomes approved. No Overlay gives none; an approved one is given as is.
   */
  const approveOverlay = Effect.fn("Wiki.approveOverlay")(function* (
    projectId: string,
    goalInstanceId: string,
  ) {
    const found = yield* overlayOf(projectId, goalInstanceId);
    if (Option.isNone(found)) return Option.none<Overlay>();
    const overlay = found.value;
    return yield* Match.value(overlay.status).pipe(
      Match.when("approved", () => Effect.succeedSome(overlay)),
      Match.when("draft", () =>
        Effect.gen(function* () {
          const entries = yield* overlayEntries({ projectId, goalInstanceId });
          const specEntries = entries.filter(
            ({ kind, entry }) => entry !== null && kind !== "glossary_term",
          );
          if (specEntries.length === 0) return yield* OverlayEmpty.make({ goalInstanceId });
          const impurity = yield* overlayImpurity(goalInstanceId, entries);
          if (Option.isSome(impurity)) return yield* impurity.value;
          yield* sql`
            UPDATE wiki_overlays SET status = 'approved'
            WHERE project_id = ${projectId} AND goal_instance_id = ${goalInstanceId}`;
          return Option.some<Overlay>({ ...overlay, status: "approved" });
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

  /**
   * In one transaction, applies the Goal's active Overlay to Base, raises the project's
   * base_revision by one and marks the Overlay promoted. A Goal without an active Overlay changes
   * nothing. Gives the new base_revision, if any.
   */
  const promoteOverlay = Effect.fn("Wiki.promoteOverlay")(function* (goalInstanceId: string) {
    const overlay = Option.filter(yield* overlayOf(null, goalInstanceId), ({ status }) =>
      isOverlayActive(status),
    );
    if (Option.isNone(overlay)) return Option.none<number>();
    const { projectId } = overlay.value;
    const revision = (yield* baseRevisionOf(projectId)) + 1;
    // Every key the Overlay changes leaves Base first, so moving a codeTerm between domainTerms
    // in one Overlay never trips the code term's unique index.
    yield* sql`
        DELETE FROM wiki_base_entries
        WHERE project_id = ${projectId} AND EXISTS (
          SELECT 1 FROM wiki_overlay_entries changed
          WHERE changed.project_id = wiki_base_entries.project_id
            AND changed.goal_instance_id = ${goalInstanceId}
            AND changed.kind = wiki_base_entries.kind
            AND changed.entry_key = wiki_base_entries.entry_key)`;
    yield* sql`
        INSERT INTO wiki_base_entries (project_id, kind, entry_key, entry, changed_revision)
        SELECT project_id, kind, entry_key, entry, ${revision} FROM wiki_overlay_entries
        WHERE project_id = ${projectId} AND goal_instance_id = ${goalInstanceId}
          AND entry IS NOT NULL`;
    yield* sql`
        INSERT INTO wiki_base_revisions (project_id, base_revision) VALUES (${projectId}, ${revision})
        ON CONFLICT(project_id) DO UPDATE SET base_revision = excluded.base_revision`;
    const closedAt = yield* isoNow;
    yield* sql`
        UPDATE wiki_overlays SET status = 'promoted', promoted_revision = ${revision},
          closed_at = ${closedAt}
        WHERE project_id = ${projectId} AND goal_instance_id = ${goalInstanceId}`;
    return Option.some(revision);
  }, sql.withTransaction);

  /** Marks the Goal's active Overlay discarded; Base stays. A Goal without one changes nothing. */
  const discardOverlay = Effect.fn("Wiki.discardOverlay")(function* (goalInstanceId: string) {
    const closedAt = yield* isoNow;
    yield* sql`
      UPDATE wiki_overlays SET status = 'discarded', closed_at = ${closedAt}
      WHERE goal_instance_id = ${goalInstanceId} AND status IN ('draft', 'approved')`;
  });

  const overlayKeyRows = SqlSchema.findAll({
    Request: Schema.String,
    Result: Schema.Struct({
      goal_instance_id: Schema.String,
      status: OverlayStatus,
      promoted_revision: Schema.NullOr(Schema.Int),
      kind: WikiEntryKind,
      entry_key: Schema.String,
      code_term: Schema.NullOr(Schema.String),
    }),
    execute: (projectId) => sql`
      SELECT overlay.goal_instance_id, overlay.status, overlay.promoted_revision, overlay_entry.kind, overlay_entry.entry_key,
        CASE WHEN overlay_entry.kind = 'glossary_term' AND overlay_entry.entry IS NOT NULL
          THEN json_extract(overlay_entry.entry, '$.codeTerm') END AS code_term
      FROM wiki_overlays overlay
      JOIN wiki_overlay_entries overlay_entry
        ON overlay_entry.project_id = overlay.project_id AND overlay_entry.goal_instance_id = overlay.goal_instance_id
      WHERE overlay.project_id = ${projectId} AND overlay.status IN ('draft', 'approved', 'promoted')`,
  });

  /**
   * The keys the Goal's active Overlay changes that another active Overlay of the project also
   * changes, or that Base changed after the Overlay opened, in a fixed order. No active Overlay
   * gives none.
   */
  const detectOverlayConflicts = Effect.fn("Wiki.detectOverlayConflicts")(function* (
    goalInstanceId: string,
  ) {
    const overlay = Option.filter(yield* overlayOf(null, goalInstanceId), ({ status }) =>
      isOverlayActive(status),
    );
    if (Option.isNone(overlay)) return [];
    const changedKeys = yield* overlayKeyRows(overlay.value.projectId);
    const keys = changedKeys.flatMap((changedKey) => {
      const owner = {
        goalInstanceId: changedKey.goal_instance_id,
        status: changedKey.status,
        promotedRevision: changedKey.promoted_revision,
        kind: changedKey.kind,
      };
      const entryKey = { ...owner, key: changedKey.entry_key };
      return changedKey.code_term === null
        ? [entryKey]
        : [entryKey, { ...owner, key: codeTermKey(changedKey.code_term) }];
    });
    return overlayConflicts({
      goalInstanceId,
      baseRevisionAtOpen: overlay.value.baseRevisionAtOpen,
      keys,
    });
  });

  const listOverlayRows = SqlSchema.findAll({
    Request: Schema.String,
    Result: Schema.Struct({
      goalInstanceId: Schema.String,
      status: OverlayStatus,
      baseRevisionAtOpen: Schema.Int,
      openedAt: Schema.String,
      promotedRevision: Schema.NullOr(Schema.Int),
      entryCount: Schema.Int,
    }),
    execute: (projectId) => sql`
      SELECT overlay.goal_instance_id AS "goalInstanceId", overlay.status,
        overlay.base_revision_at_open AS "baseRevisionAtOpen", overlay.opened_at AS "openedAt",
        overlay.promoted_revision AS "promotedRevision",
        (SELECT count(*) FROM wiki_overlay_entries overlay_entry
          WHERE overlay_entry.project_id = overlay.project_id
            AND overlay_entry.goal_instance_id = overlay.goal_instance_id) AS "entryCount"
      FROM wiki_overlays overlay
      WHERE overlay.project_id = ${projectId}
      ORDER BY overlay.id DESC`,
  });

  /** Every Overlay of the project, newest first, with its entry count. Read-only. */
  const listOverlays = Effect.fn("Wiki.listOverlays")(function* (projectId: string) {
    return yield* listOverlayRows(projectId);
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

  return {
    openOverlay,
    openWikiProposal,
    activeOverlay,
    findOverlay,
    listOverlays,
    listPendingWikiProposals,
    putDomainPage,
    putDomainRule,
    putKnowledgeArticle,
    putAdr,
    putGlossaryTerm,
    deleteDomainPage,
    deleteDomainRule,
    deleteKnowledgeArticle,
    deleteAdr,
    deleteGlossaryTerm,
    approveOverlay,
    reopenOverlay,
    readView,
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
