import {
  Array as Arr,
  Clock,
  Context,
  DateTime,
  Effect,
  HashMap,
  Iterable,
  Layer,
  Match,
  Number as Num,
  Option,
  Record,
  Schema,
} from "effect";
import { SqlClient, SqlSchema } from "effect/sql";
import {
  Adr,
  DomainRule,
  GlossaryEntry,
  GlossaryTermTaken,
  KnowledgeArticle,
  DomainLayerImpure,
  isOverlayActive,
  OverlayEmpty,
  OverlayLocked,
  OverlayNotActive,
  OverlayStatus,
  Provenance,
  WikiEntryKind,
  WikiRevisionNotFound,
  type DomainPage,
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

const PromotedEntryRow = Schema.Struct({
  revision: Schema.Int,
  goal_instance_id: Schema.String,
  promoted_at: Schema.String,
  kind: WikiEntryKind,
  entry_key: Schema.String,
  entry: Schema.OptionFromNullOr(Schema.String),
});

const GlossaryRow = Schema.Struct({
  domain_term: Schema.String,
  code_term: Schema.String,
  meaning: Schema.String,
  forbidden_synonyms: Schema.fromJsonString(Schema.Array(Schema.String)),
  provenance: Schema.fromJsonString(Provenance),
});

const decodeJson = <S extends Schema.Top & { readonly DecodingServices: never }>(schema: S) =>
  Schema.decodeUnknownEffect(Schema.fromJsonString(schema));

const encodeJson = <S extends Schema.Top & { readonly EncodingServices: never }>(schema: S) =>
  Schema.encodeEffect(Schema.fromJsonString(schema));

const ruleKey = (rule: { readonly slug: string; readonly ruleId: string }) =>
  `${rule.slug}/${rule.ruleId}`;
const glossaryKey = (entry: { readonly domainTerm: string }) => entry.domainTerm.toLowerCase();

interface Marked<A> {
  readonly value: A;
  readonly fromOverlay: boolean;
}

/** The effective entries of each key space, keyed as wiki_overlay_entries keys them. */
interface Effective {
  readonly pages: HashMap.HashMap<string, Marked<PageHead>>;
  readonly rules: HashMap.HashMap<string, Marked<DomainRule>>;
  readonly knowledge: HashMap.HashMap<string, Marked<KnowledgeArticle>>;
  readonly adrs: HashMap.HashMap<string, Marked<Adr>>;
  readonly glossary: HashMap.HashMap<string, Marked<GlossaryEntry>>;
}

const emptyEffective: Effective = {
  pages: HashMap.empty(),
  rules: HashMap.empty(),
  knowledge: HashMap.empty(),
  adrs: HashMap.empty(),
  glossary: HashMap.empty(),
};

/** One entry an Overlay sets, or deletes when it has no entry. */
interface EntryChange {
  readonly kind: WikiEntryKind;
  readonly entry_key: string;
  readonly entry: Option.Option<string>;
}

const sortedValues = <A>(map: HashMap.HashMap<string, A>) =>
  [...map].toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([, value]) => value);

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
    })(projectId).pipe(Effect.map((rows) => rows.at(0)?.base_revision ?? 0));

  const overlayRows = SqlSchema.findAll({
    Request: Schema.Struct({
      projectId: Schema.NullOr(Schema.String),
      goalInstanceId: Schema.String,
    }),
    Result: OverlayRow,
    execute: ({ projectId, goalInstanceId }) =>
      projectId === null
        ? sql`SELECT project_id, goal_instance_id, status, base_revision_at_open FROM wiki_overlays
            WHERE goal_instance_id = ${goalInstanceId} ORDER BY id`
        : sql`SELECT project_id, goal_instance_id, status, base_revision_at_open FROM wiki_overlays
            WHERE project_id = ${projectId} AND goal_instance_id = ${goalInstanceId}`,
  });

  const overlayOf = (projectId: string | null, goalInstanceId: string) =>
    Effect.map(overlayRows({ projectId, goalInstanceId }), (rows) =>
      Option.map(Option.fromNullishOr(rows.at(0)), toOverlay),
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

  const baseEntries = Effect.fn("Wiki.baseEntries")(function* (projectId: string) {
    const pages = yield* SqlSchema.findAll({
      Request: Schema.String,
      Result: PageHead,
      execute: (id) =>
        sql`SELECT slug, title, summary FROM wiki_domain_pages WHERE project_id = ${id}`,
    })(projectId);
    const rules = yield* SqlSchema.findAll({
      Request: Schema.String,
      Result: Schema.Struct({ rule: Schema.fromJsonString(DomainRule) }),
      execute: (id) => sql`SELECT rule FROM wiki_domain_rules WHERE project_id = ${id}`,
    })(projectId);
    const knowledge = yield* SqlSchema.findAll({
      Request: Schema.String,
      Result: Schema.Struct({ article: Schema.fromJsonString(KnowledgeArticle) }),
      execute: (id) => sql`SELECT article FROM wiki_knowledge WHERE project_id = ${id}`,
    })(projectId);
    const adrs = yield* SqlSchema.findAll({
      Request: Schema.String,
      Result: Schema.Struct({ adr: Schema.fromJsonString(Adr) }),
      execute: (id) => sql`SELECT adr FROM wiki_adrs WHERE project_id = ${id}`,
    })(projectId);
    const glossary = yield* SqlSchema.findAll({
      Request: Schema.String,
      Result: GlossaryRow,
      execute: (id) => sql`
        SELECT domain_term, code_term, meaning, forbidden_synonyms, provenance FROM wiki_glossary
        WHERE project_id = ${id}`,
    })(projectId);
    const base = <A>(value: A): Marked<A> => ({ value, fromOverlay: false });
    return {
      pages: HashMap.fromIterable(Iterable.map(pages, (page) => [page.slug, base(page)])),
      rules: HashMap.fromIterable(Iterable.map(rules, ({ rule }) => [ruleKey(rule), base(rule)])),
      knowledge: HashMap.fromIterable(
        Iterable.map(knowledge, ({ article }) => [article.slug, base(article)]),
      ),
      adrs: HashMap.fromIterable(Iterable.map(adrs, ({ adr }) => [adr.adrId, base(adr)])),
      glossary: HashMap.fromIterable(
        Iterable.map(glossary, (row) => {
          const entry: GlossaryEntry = {
            domainTerm: row.domain_term,
            codeTerm: row.code_term,
            meaning: row.meaning,
            forbiddenSynonyms: row.forbidden_synonyms,
            provenance: row.provenance,
          };
          return [glossaryKey(entry), base(entry)];
        }),
      ),
    } satisfies Effective;
  });

  /** `effective` with one key set to the change's entry, or removed when the change has none. */
  const applyEntry = (
    effective: Effective,
    change: EntryChange,
    fromOverlay: boolean,
  ): Effect.Effect<Effective, Schema.SchemaError> => {
    const updateEntries = <A>(
      entries: HashMap.HashMap<string, Marked<A>>,
      decode: (json: string) => Effect.Effect<A, Schema.SchemaError>,
    ) =>
      Option.match(change.entry, {
        onNone: () => Effect.succeed(HashMap.remove(entries, change.entry_key)),
        onSome: (json) =>
          Effect.map(decode(json), (value) =>
            HashMap.set(entries, change.entry_key, { value, fromOverlay }),
          ),
      });
    return Match.value(change.kind).pipe(
      Match.when("domain_page", () =>
        Effect.map(updateEntries(effective.pages, decodeJson(PageHead)), (pages) => ({
          ...effective,
          pages,
        })),
      ),
      Match.when("domain_rule", () =>
        Effect.map(updateEntries(effective.rules, decodeJson(DomainRule)), (rules) => ({
          ...effective,
          rules,
        })),
      ),
      Match.when("knowledge_article", () =>
        Effect.map(
          updateEntries(effective.knowledge, decodeJson(KnowledgeArticle)),
          (knowledge) => ({
            ...effective,
            knowledge,
          }),
        ),
      ),
      Match.when("adr", () =>
        Effect.map(updateEntries(effective.adrs, decodeJson(Adr)), (adrs) => ({
          ...effective,
          adrs,
        })),
      ),
      Match.when("glossary_term", () =>
        Effect.map(updateEntries(effective.glossary, decodeJson(GlossaryEntry)), (glossary) => ({
          ...effective,
          glossary,
        })),
      ),
      Match.exhaustive,
    );
  };

  const effectiveOf = Effect.fn("Wiki.effectiveOf")(function* (
    projectId: string,
    overlay: Option.Option<Overlay>,
  ) {
    const base = yield* baseEntries(projectId);
    if (Option.isNone(overlay)) return base;
    const entries = yield* overlayEntries({
      projectId,
      goalInstanceId: overlay.value.goalInstanceId,
    });
    return yield* Effect.reduce(
      entries,
      () => base,
      (effective, row) =>
        applyEntry(effective, { ...row, entry: Option.fromNullOr(row.entry) }, true),
    );
  });

  /** The view's entries: domain pages with their rules, knowledge, ADRs and glossary, by key. */
  const buildWikiEntries = (
    effective: Effective,
  ): Omit<WikiView, "baseRevision" | "goalInstanceId"> => {
    const rulesByPageSlug = Arr.groupBy(sortedValues(effective.rules), (rule) => rule.value.slug);
    const toDomainPage = (pageHead: Marked<PageHead>): Marked<DomainPage> => {
      const pageRules = Option.getOrElse(
        Record.get(rulesByPageSlug, pageHead.value.slug),
        (): ReadonlyArray<Marked<DomainRule>> => [],
      );
      return {
        value: { ...pageHead.value, rules: pageRules.map((rule) => rule.value) },
        fromOverlay: pageHead.fromOverlay || pageRules.some((rule) => rule.fromOverlay),
      };
    };
    const pagesWithHead = sortedValues(effective.pages).map(toDomainPage);
    // Rules saved without a page head still show, under a page named by their slug.
    const pagesWithoutHead = Record.keys(rulesByPageSlug)
      .filter((slug) => !HashMap.has(effective.pages, slug))
      .map((slug) =>
        toDomainPage({ value: { slug, title: slug, summary: "" }, fromOverlay: false }),
      );
    const domainPages = [...pagesWithHead, ...pagesWithoutHead].toSorted((a, b) =>
      a.value.slug < b.value.slug ? -1 : a.value.slug > b.value.slug ? 1 : 0,
    );
    return {
      domainPages,
      knowledge: sortedValues(effective.knowledge),
      adrs: sortedValues(effective.adrs),
      glossary: sortedValues(effective.glossary),
    };
  };

  /** Base, or for a Goal with an active Overlay, Base with the Overlay's entries marked. */
  const readView = Effect.fn("Wiki.readView")(function* (
    projectId: string,
    goalInstanceId: string | null,
  ) {
    const baseRevision = yield* baseRevisionOf(projectId);
    const overlay =
      goalInstanceId === null ? Option.none() : yield* activeOverlay(projectId, goalInstanceId);
    const effective = yield* effectiveOf(projectId, overlay);
    return {
      baseRevision,
      goalInstanceId: Option.getOrNull(Option.map(overlay, (active) => active.goalInstanceId)),
      ...buildWikiEntries(effective),
    } satisfies WikiView;
  });

  const listPromotedEntries = SqlSchema.findAll({
    Request: Schema.Struct({ projectId: Schema.String, upToRevision: Schema.Int }),
    Result: PromotedEntryRow,
    execute: ({ projectId, upToRevision }) => sql`
      SELECT o.promoted_revision AS revision, o.goal_instance_id, o.closed_at AS promoted_at,
        e.kind, e.entry_key, e.entry
      FROM wiki_overlays o
      JOIN wiki_overlay_entries e
        ON e.project_id = o.project_id AND e.goal_instance_id = o.goal_instance_id
      WHERE o.project_id = ${projectId} AND o.status = 'promoted'
        AND o.promoted_revision <= ${upToRevision}
      ORDER BY o.promoted_revision, e.kind, e.entry_key`,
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
    const promotedEntries = yield* listPromotedEntries({ projectId, upToRevision: revision });
    const entriesAtRevision = yield* Effect.reduce(
      promotedEntries,
      () => emptyEffective,
      (effective, promoted) => applyEntry(effective, promoted, false),
    );
    return {
      baseRevision: revision,
      goalInstanceId: null,
      ...buildWikiEntries(entriesAtRevision),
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
      goal_instance_id: Schema.String,
      promoted_at: Schema.String,
      entry: Schema.OptionFromNullOr(Schema.String),
    }),
    execute: ({ projectId, kind, entryKey }) => sql`
      SELECT o.promoted_revision AS revision, o.goal_instance_id, o.closed_at AS promoted_at,
        e.entry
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
    const promotions = yield* listEntryPromotions({ projectId, kind, entryKey });
    return promotions.map((promotion) => ({
      revision: promotion.revision,
      goalInstanceId: promotion.goal_instance_id,
      promotedAt: promotion.promoted_at,
      entry: promotion.entry,
    }));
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
    const effective = yield* effectiveOf(projectId, Option.some(overlay));
    const key = glossaryKey(entry);
    const codeTerm = entry.codeTerm.toLowerCase();
    const taken = [...effective.glossary].some(
      ([other, { value }]) => other !== key && value.codeTerm.toLowerCase() === codeTerm,
    );
    if (taken) return yield* GlossaryTermTaken.make({ field: "codeTerm", term: entry.codeTerm });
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
        const effective = yield* effectiveOf(projectId, Option.some(overlay));
        const ruleKeys = sortedValues(effective.rules)
          .filter(({ value }) => value.slug === slug)
          .map(({ value }) => ruleKey(value));
        yield* Effect.forEach(
          ruleKeys,
          (key) => putEntry(projectId, goalInstanceId, "domain_rule", key, null),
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
      (row): Effect.Effect<Option.Option<DomainLayerImpure>, Schema.SchemaError> =>
        row.entry === null
          ? Effect.succeedNone
          : Match.value(row.kind).pipe(
              Match.when("domain_page", () =>
                Effect.map(decodeJson(PageHead)(row.entry ?? ""), (page) =>
                  Option.map(
                    domainLayerImpurity([
                      ["title", page.title],
                      ["summary", page.summary],
                    ]),
                    (found) =>
                      impure("domain_page", row.entry_key, {
                        ...found,
                        reason: "implementation_detail",
                      }),
                  ),
                ),
              ),
              Match.when("domain_rule", () =>
                Effect.map(decodeJson(DomainRule)(row.entry ?? ""), (rule) =>
                  Option.map(domainLayerImpurity([["body", rule.body]]), (found) =>
                    impure("domain_rule", row.entry_key, {
                      ...found,
                      reason: "implementation_detail",
                    }),
                  ),
                ),
              ),
              Match.when("knowledge_article", () =>
                Effect.map(decodeJson(KnowledgeArticle)(row.entry ?? ""), (article) =>
                  Option.map(
                    knowledgeLayerImpurity([
                      ["title", article.title],
                      ["summary", article.summary],
                      ["body", article.body],
                    ]),
                    (found) => impure("knowledge_article", row.entry_key, found),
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
          const spec = entries.filter(
            ({ kind, entry }) => entry !== null && kind !== "glossary_term",
          );
          if (spec.length === 0) return yield* OverlayEmpty.make({ goalInstanceId });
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
      SELECT o.goal_instance_id, o.status, o.promoted_revision, e.kind, e.entry_key,
        CASE WHEN e.kind = 'glossary_term' AND e.entry IS NOT NULL
          THEN json_extract(e.entry, '$.codeTerm') END AS code_term
      FROM wiki_overlays o
      JOIN wiki_overlay_entries e
        ON e.project_id = o.project_id AND e.goal_instance_id = o.goal_instance_id
      WHERE o.project_id = ${projectId} AND o.status IN ('draft', 'approved', 'promoted')`,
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
    const rows = yield* overlayKeyRows(overlay.value.projectId);
    const keys = rows.flatMap((row) => {
      const key = {
        goalInstanceId: row.goal_instance_id,
        status: row.status,
        promotedRevision: row.promoted_revision,
        kind: row.kind,
      };
      const own = { ...key, key: row.entry_key };
      return row.code_term === null ? [own] : [own, { ...key, key: codeTermKey(row.code_term) }];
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
      goal_instance_id: Schema.String,
      opened_at: Schema.String,
      entry_count: Schema.Int,
    }),
    execute: ({ projectId, goalInstanceIdPrefix }) => sql`
      SELECT o.goal_instance_id, o.opened_at,
        (SELECT count(*) FROM wiki_overlay_entries e
          WHERE e.project_id = o.project_id AND e.goal_instance_id = o.goal_instance_id) AS entry_count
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
    const rows = yield* listActiveOverlayRows({ projectId, goalInstanceIdPrefix });
    return rows.map((row) => ({
      goalInstanceId: row.goal_instance_id,
      openedAt: row.opened_at,
      entryCount: row.entry_count,
    }));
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
