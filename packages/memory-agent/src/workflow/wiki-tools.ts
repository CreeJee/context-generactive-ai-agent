import { Effect, Match, Option, Schema } from "effect";
import { SqlClient, SqlSchema } from "effect/sql";
import { readCodeGraph } from "../resolver/code-graph.ts";
import { PlanCard } from "../resolver/contracts.ts";
import { resolvePlanDependencies } from "../resolver/resolve-plan.ts";
import {
  Adr,
  DomainRule,
  GlossaryTerm,
  KnowledgeArticle,
  Provenance,
  RejectedAlternative,
  AdrStatus,
  type WikiConflict,
} from "../wiki/contracts.ts";
import { domainLayerImpurity, knowledgeLayerImpurity, Wiki } from "../wiki/wiki.ts";
import { GoalMerges } from "../kanban/merge-queue.ts";
import { Workflows } from "./workflow.ts";

/**
 * The planner's wiki tools: read_wiki, edit_wiki_overlay and resolve_plan_graph. Each works on the
 * session's project and Goal (`WikiToolSession`); refusals answer a closed `error` code, as the
 * workflow tools do. No input or output carries `_tag`.
 */

/** What the wiki tools read of the calling session. */
export interface WikiToolSession {
  readonly projectId: string;
  readonly projectRoot: string;
  readonly goalInstanceId: string | null;
  readonly goal: { readonly version: number; readonly status: string } | null;
  /** The stored Plan's steps as resolver cards. */
  readonly planCards: readonly PlanCard[];
}

const SessionProjectRow = Schema.Struct({ project_id: Schema.String, root: Schema.String });

/** Reads `sessionId`'s project, Goal and Plan for the wiki tools. */
export const wikiToolSession = Effect.fn("WikiTools.session")(function* (sessionId: string) {
  const sql = yield* SqlClient.SqlClient;
  const workflows = yield* Workflows;
  const project = yield* SqlSchema.findOne({
    Request: Schema.String,
    Result: SessionProjectRow,
    execute: (id) => sql`
      SELECT s.project_id AS project_id, p.root AS root
      FROM sessions s JOIN projects p ON p.id = s.project_id
      WHERE s.id = ${id}`,
  })(sessionId);
  const state = yield* workflows.get(sessionId);
  const goalInstanceId = yield* workflows.goalInstanceId(sessionId);
  return {
    projectId: project.project_id,
    projectRoot: project.root,
    goalInstanceId,
    goal: state.goal === null ? null : { version: state.goal.version, status: state.goal.status },
    planCards:
      state.plan === null
        ? []
        : state.plan.steps.map((step) => ({
            id: step.id,
            dependsOn: step.dependsOn,
            boundaries: step.boundaries ?? [],
          })),
  } satisfies WikiToolSession;
});

/** An ADR status as the model writes and reads it. */
const AdrStatusInput = Schema.Struct({
  state: Schema.Literals(["accepted", "superseded"]),
  supersededBy: Schema.optional(Schema.String),
});

const AdrInput = Schema.Struct({
  adrId: Schema.String,
  title: Schema.String,
  status: AdrStatusInput,
  problem: Schema.String,
  decision: Schema.String,
  rejectedAlternatives: Schema.Array(RejectedAlternative),
  invariants: Schema.Array(Schema.String),
  relatedDomainSlugs: Schema.Array(Schema.String),
  modulePaths: Schema.Array(Schema.String),
});

const PageInput = Schema.Struct({
  slug: Schema.String,
  title: Schema.String,
  summary: Schema.String,
});

const put = <const K extends string, F extends Schema.Struct.Fields>(kind: K, fields: F) =>
  Schema.Struct({ action: Schema.Literal("put"), kind: Schema.Literal(kind), ...fields });
const remove = <const K extends string, F extends Schema.Struct.Fields>(kind: K, fields: F) =>
  Schema.Struct({ action: Schema.Literal("delete"), kind: Schema.Literal(kind), ...fields });

const WikiEdit = Schema.Union([
  put("domain_page", { page: PageInput }),
  put("domain_rule", { rule: DomainRule }),
  put("knowledge_article", { article: KnowledgeArticle }),
  put("adr", { adr: AdrInput }),
  put("glossary_term", { term: GlossaryTerm }),
  remove("domain_page", { slug: Schema.String }),
  remove("domain_rule", { slug: Schema.String, ruleId: Schema.String }),
  remove("knowledge_article", { slug: Schema.String }),
  remove("adr", { adrId: Schema.String }),
  remove("glossary_term", { domainTerm: Schema.String }),
  Schema.Struct({ action: Schema.Literal("approve") }),
]);
export const EditWikiOverlayInput = Schema.Struct({ edit: WikiEdit });
export type EditWikiOverlayInput = typeof EditWikiOverlayInput.Type;

export const ResolvePlanGraphInput = Schema.Struct({
  cards: Schema.optional(Schema.Array(PlanCard)).annotate({
    description: "Candidate cards to check instead of the stored Plan's steps.",
  }),
});

export const readWiki = {
  name: "read_wiki",
  description:
    "Read the project wiki as this Goal sees it: Base with the Goal's active Overlay applied (fromOverlay marks what the Overlay changed), the Overlay's status (draft, approved or null when it has none) and conflicts with other Goals' Overlays or Base changes made after it opened.",
  parameters: Schema.Struct({}),
} as const;

export const editWikiOverlay = {
  name: "edit_wiki_overlay",
  description: `Put or delete one wiki entry in this Goal's draft Overlay, or lock it again. Send it as edit: in edit, action is put, delete or approve; kind is domain_page, domain_rule, knowledge_article, adr or glossary_term. A put sends page, rule, article, adr or term; a delete sends the entry's key (slug, slug+ruleId, adrId or domainTerm). knowledge_article holds reusable, non-normative domain background knowledge only (no code paths or prescriptive rule wording). approve (no kind) locks the draft spec again after it was reopened, and the Goal branch's failed check runs again at the same head. Refusals answer an error code:
- spec_empty: approve found no domain page, rule, knowledge article or ADR in the Overlay.
- overlay_locked: the spec is approved while the board runs; it reopens when the workflow returns to planning.
- domain_impure: a domain page/rule names a repository path or code file extension, or a knowledge_article names one or contains normative prescription wording; keep each layer pure.
- unverified_memory_node: provenance source memory needs a nodeId of a memory node in this project.
- unconfirmed_code_behavior: provenance code_confirmed is refused while the Goal is its first draft; confirm the behavior with the user first.
- glossary_term_taken, overlay_not_active, no_goal.`,
  parameters: EditWikiOverlayInput,
} as const;

export const resolvePlanGraph = {
  name: "resolve_plan_graph",
  description:
    "Check the Plan's cards (or candidate cards) against the Goal HEAD's import graph: missing dependsOn edges between cards whose boundaries import each other, boundary overlaps between unordered cards, budget warnings (too many files, a shared contract module changed with its consumers) and the ADRs whose modulePaths meet each card.",
  parameters: ResolvePlanGraphInput,
} as const;

const adrStatusOut = AdrStatus.match({
  accepted: (): typeof AdrStatusInput.Type => ({ state: "accepted" }),
  superseded: ({ supersededBy }): typeof AdrStatusInput.Type =>
    supersededBy === undefined ? { state: "superseded" } : { state: "superseded", supersededBy },
});

const adrStatusIn = (status: typeof AdrStatusInput.Type): AdrStatus =>
  Match.value(status).pipe(
    Match.discriminatorsExhaustive("state")({
      accepted: (): AdrStatus => ({ _tag: "accepted" }),
      superseded: ({ supersededBy }): AdrStatus =>
        supersededBy === undefined ? { _tag: "superseded" } : { _tag: "superseded", supersededBy },
    }),
  );

const conflictOut = ({ _tag, ...fields }: WikiConflict) => ({ type: _tag, ...fields });

type ProvenanceRefusal =
  | { readonly error: "unverified_memory_node"; readonly nodeId: string }
  | { readonly error: "unconfirmed_code_behavior" };

const NodeRow = Schema.Struct({ id: Schema.String });

/** The tools' handlers over the calling session. */
export const wikiToolHandlers = <E, R>(session: Effect.Effect<WikiToolSession, E, R>) => {
  const readWikiHandler = () =>
    Effect.gen(function* () {
      const wiki = yield* Wiki;
      const { projectId, goalInstanceId } = yield* session;
      const overlay = yield* Option.match(Option.fromNullishOr(goalInstanceId), {
        onNone: () => Effect.succeedNone,
        onSome: (goal) => wiki.activeOverlay(projectId, goal),
      });
      const view = yield* Option.match(overlay, {
        onNone: () => wiki.readBase(projectId),
        onSome: wiki.readOverlayView,
      });
      const conflicts = yield* Option.match(overlay, {
        onNone: () => Effect.succeed([]),
        onSome: wiki.detectOverlayConflicts,
      });
      return {
        baseRevision: yield* wiki.readBaseRevision(projectId),
        goalInstanceId: Option.getOrNull(Option.map(overlay, (active) => active.goalInstanceId)),
        overlayStatus: Option.getOrNull(Option.map(overlay, ({ status }) => status)),
        domainPages: view.domainPages.map(({ value, fromOverlay }) => ({ ...value, fromOverlay })),
        knowledgeArticles: view.knowledgeArticles.map(({ value, fromOverlay }) => ({
          ...value,
          fromOverlay,
        })),
        adrs: view.adrs.map(({ value, fromOverlay }) => ({
          ...value,
          status: adrStatusOut(value.status),
          fromOverlay,
        })),
        glossaryTerms: view.glossaryTerms.map(({ value, fromOverlay }) => ({
          ...value,
          fromOverlay,
        })),
        conflicts: conflicts.map(conflictOut),
      };
    });

  const provenanceRefusal = (
    sql: SqlClient.SqlClient,
    current: WikiToolSession,
    provenance: Provenance,
  ) =>
    Effect.gen(function* () {
      const memoryNodeRefusal = Effect.gen(function* () {
        const nodeId = provenance.nodeId ?? "";
        const found =
          nodeId.length === 0
            ? []
            : yield* SqlSchema.findAll({
                Request: Schema.String,
                Result: NodeRow,
                execute: (id) =>
                  sql`SELECT id FROM nodes WHERE id = ${id} AND project_id = ${current.projectId}`,
              })(nodeId);
        return found.length === 0
          ? Option.some<ProvenanceRefusal>({ error: "unverified_memory_node", nodeId })
          : Option.none<ProvenanceRefusal>();
      });
      const firstDraft = current.goal?.version === 1 && current.goal.status === "draft";
      return yield* Match.value(provenance.source).pipe(
        Match.when("memory", () => memoryNodeRefusal),
        Match.when("code_confirmed", () =>
          Effect.succeed(
            firstDraft
              ? Option.some<ProvenanceRefusal>({ error: "unconfirmed_code_behavior" })
              : Option.none<ProvenanceRefusal>(),
          ),
        ),
        Match.when("user", () => Effect.succeed(Option.none<ProvenanceRefusal>())),
        Match.exhaustive,
      );
    });

  /**
   * Locks the Goal's draft spec again and asks the merge queue, when this owner runs one, to check
   * the Goal branch again at its head now.
   */
  const approveSpec = (projectId: string, goal: string) =>
    Effect.gen(function* () {
      const wiki = yield* Wiki;
      const approved = yield* wiki.approveOverlay(projectId, goal);
      const merges = yield* Effect.serviceOption(GoalMerges);
      yield* Option.match(merges, {
        onNone: () => Effect.void,
        onSome: (found) => found.reverify(goal),
      });
      return { approved: true as const, status: approved.status };
    }).pipe(
      Effect.catchTags({
        OverlayNotFound: () => Effect.succeed({ error: "overlay_not_found" as const }),
        OverlayEmpty: () => Effect.succeed({ error: "spec_empty" as const }),
        DomainLayerImpure: ({ kind, key, field, matched }) =>
          Effect.succeed({ error: "domain_impure" as const, kind, key, field, matched }),
        OverlayNotActive: ({ status }) =>
          Effect.succeed({ error: "overlay_not_active" as const, status }),
      }),
    );

  const editWikiOverlayHandler = (input: EditWikiOverlayInput) =>
    Effect.gen(function* () {
      const wiki = yield* Wiki;
      const sql = yield* SqlClient.SqlClient;
      const current = yield* session;
      const goal = current.goalInstanceId;
      if (goal === null) return { error: "no_goal" as const };
      const { projectId } = current;
      const edit = input.edit;
      if (edit.action === "approve") return yield* approveSpec(projectId, goal);
      const { provenance, impurity, write } = Match.value(edit).pipe(
        Match.discriminatorsExhaustive("action")({
          put: (put) =>
            Match.value(put).pipe(
              Match.discriminatorsExhaustive("kind")({
                domain_page: ({ page }) => ({
                  provenance: Option.none<Provenance>(),
                  impurity: domainLayerImpurity([
                    ["title", page.title],
                    ["summary", page.summary],
                  ]),
                  write: wiki.putDomainPage(projectId, goal, page),
                }),
                domain_rule: ({ rule }) => ({
                  provenance: Option.some(rule.provenance),
                  impurity: domainLayerImpurity([["body", rule.body]]),
                  write: wiki.putDomainRule(projectId, goal, rule),
                }),
                knowledge_article: ({ article }) => ({
                  provenance: Option.some(article.provenance),
                  impurity: knowledgeLayerImpurity([
                    ["title", article.title],
                    ["summary", article.summary],
                    ["body", article.body],
                  ]),
                  write: wiki.putKnowledgeArticle(projectId, goal, article),
                }),
                adr: ({ adr }) => ({
                  provenance: Option.none<Provenance>(),
                  impurity: Option.none(),
                  write: wiki.putAdr(projectId, goal, {
                    ...adr,
                    status: adrStatusIn(adr.status),
                  } satisfies Adr),
                }),
                glossary_term: ({ term }) => ({
                  provenance: Option.some(term.provenance),
                  impurity: Option.none(),
                  write: wiki.putGlossaryTerm(projectId, goal, term),
                }),
              }),
            ),
          delete: (removal) => ({
            provenance: Option.none<Provenance>(),
            impurity: Option.none(),
            write: Match.value(removal).pipe(
              Match.discriminatorsExhaustive("kind")({
                domain_page: ({ slug }) => wiki.deleteDomainPage(projectId, goal, slug),
                domain_rule: ({ slug, ruleId }) =>
                  wiki.deleteDomainRule(projectId, goal, slug, ruleId),
                knowledge_article: ({ slug }) => wiki.deleteKnowledgeArticle(projectId, goal, slug),
                adr: ({ adrId }) => wiki.deleteAdr(projectId, goal, adrId),
                glossary_term: ({ domainTerm }) =>
                  wiki.deleteGlossaryTerm(projectId, goal, domainTerm),
              }),
            ),
          }),
        }),
      );
      const refused = Option.isSome(provenance)
        ? yield* provenanceRefusal(sql, current, provenance.value)
        : Option.none();
      if (Option.isSome(refused)) return refused.value;
      if (Option.isSome(impurity)) {
        return { error: "domain_impure" as const, ...impurity.value };
      }
      return yield* write.pipe(
        Effect.as({ saved: true as const, action: edit.action, kind: edit.kind }),
        Effect.catchTags({
          OverlayLocked: () => Effect.succeed({ error: "overlay_locked" as const }),
          OverlayNotActive: ({ status }) =>
            Effect.succeed({ error: "overlay_not_active" as const, status }),
          GlossaryTermTaken: ({ field, term }) =>
            Effect.succeed({ error: "glossary_term_taken" as const, field, term }),
        }),
      );
    });

  const resolvePlanGraphHandler = (input: typeof ResolvePlanGraphInput.Type) =>
    Effect.gen(function* () {
      const wiki = yield* Wiki;
      const current = yield* session;
      const view = yield* Option.match(Option.fromNullishOr(current.goalInstanceId), {
        onNone: () => wiki.readBase(current.projectId),
        onSome: (goal) => wiki.readGoalView(current.projectId, goal),
      });
      const adrs = view.adrs
        .filter(({ value }) => AdrStatus.guards.accepted(value.status))
        .map(({ value }) => ({
          adrId: value.adrId,
          modulePaths: value.modulePaths,
        }));
      return yield* readCodeGraph(
        current.projectRoot,
        Option.fromNullishOr(current.goalInstanceId),
      ).pipe(
        Effect.map((graph) =>
          resolvePlanDependencies({ graph, cards: input.cards ?? current.planCards, adrs }),
        ),
        Effect.catchTags({
          CodeGraphReadFailed: ({ step }) =>
            Effect.succeed({ error: "code_graph_unavailable" as const, step }),
          CodeParserUnavailable: () =>
            Effect.succeed({ error: "code_graph_unavailable" as const, step: "parse" as const }),
        }),
      );
    });

  return {
    readWiki: readWikiHandler,
    editWikiOverlay: editWikiOverlayHandler,
    resolvePlanGraph: resolvePlanGraphHandler,
  };
};
