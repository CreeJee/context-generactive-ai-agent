import { Effect, Match, Option, Schema } from "effect";
import { SqlClient, SqlSchema } from "effect/sql";
import { readCodeGraph } from "../code-analysis/code-graph.ts";
import { PlanGoalTask } from "../code-analysis/contracts.ts";
import { resolvePlanDependencies } from "../code-analysis/plan-code-analysis.ts";
import {
  Adr,
  DomainRule,
  WikiVocabularyEntry,
  KnowledgeArticle,
  WikiProvenance,
  RejectedAlternative,
  AdrStatus,
  type WikiConflict,
} from "../wiki/contracts.ts";
import { domainLayerImpurity, knowledgeLayerImpurity, Wiki } from "../wiki/wiki.ts";
import { approveSpec } from "../goal-board/goal-merge-queue.ts";
import { GoalStates } from "./goal-state.ts";

/**
 * The planner's wiki tools: read_wiki, edit_wiki_overlay and read_plan_code_dependency_analysis. Each works on the
 * session's project and Goal (`WikiToolSession`); refusals answer a closed `error` code, as the
 * Goal tools do. No input or output carries `_tag`.
 */

/** What the wiki tools read of the calling session. */
export interface WikiToolSession {
  readonly projectId: string;
  readonly projectRoot: string;
  readonly goalInstanceId: string | null;
  readonly goal: { readonly version: number; readonly status: string } | null;
  /** The stored Plan's Goal tasks, as the resolver reads them. */
  readonly planGoalTasks: readonly PlanGoalTask[];
}

const SessionProjectRow = Schema.Struct({ project_id: Schema.String, root: Schema.String });

/** Reads `sessionId`'s project, Goal and Plan for the wiki tools. */
export const wikiToolSession = Effect.fn("WikiTools.session")(function* (sessionId: string) {
  const sql = yield* SqlClient.SqlClient;
  const goalStates = yield* GoalStates;
  const project = yield* SqlSchema.findOne({
    Request: Schema.String,
    Result: SessionProjectRow,
    execute: (id) => sql`
      SELECT s.project_id AS project_id, p.root AS root
      FROM sessions s JOIN projects p ON p.id = s.project_id
      WHERE s.id = ${id}`,
  })(sessionId);
  const state = yield* goalStates.get(sessionId);
  const goalInstanceId = yield* goalStates.goalInstanceId(sessionId);
  return {
    projectId: project.project_id,
    projectRoot: project.root,
    goalInstanceId,
    goal: state.goal === null ? null : { version: state.goal.version, status: state.goal.status },
    planGoalTasks:
      state.plan === null
        ? []
        : state.plan.goalTasks.map((goalTask) => ({
            id: goalTask.id,
            dependsOn: goalTask.dependsOn,
            boundaries: goalTask.boundaries ?? [],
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

const save = <const K extends string, F extends Schema.Struct.Fields>(kind: K, fields: F) =>
  Schema.Struct({ action: Schema.Literal("save"), kind: Schema.Literal(kind), ...fields });
const remove = <const K extends string, F extends Schema.Struct.Fields>(kind: K, fields: F) =>
  Schema.Struct({ action: Schema.Literal("delete"), kind: Schema.Literal(kind), ...fields });

const WikiEdit = Schema.Union([
  save("domain_page", { page: PageInput }),
  save("domain_rule", { rule: DomainRule }),
  save("knowledge_article", { article: KnowledgeArticle }),
  save("adr", { adr: AdrInput }),
  save("vocabulary_entry", { entry: WikiVocabularyEntry }),
  remove("domain_page", { slug: Schema.String }),
  remove("domain_rule", { slug: Schema.String, ruleId: Schema.String }),
  remove("knowledge_article", { slug: Schema.String }),
  remove("adr", { adrId: Schema.String }),
  remove("vocabulary_entry", { koreanName: Schema.String }),
  Schema.Struct({
    action: Schema.Literal("approve"),
    specVersion: Schema.optionalKey(Schema.NonEmptyString),
  }),
]);
export const EditWikiOverlayInput = Schema.Struct({ edit: WikiEdit });
export type EditWikiOverlayInput = typeof EditWikiOverlayInput.Type;

const ReadPlanCodeDependencyAnalysisInput = Schema.Struct({
  goalTasks: Schema.optional(Schema.Array(PlanGoalTask)).annotate({
    description: "Candidate Goal tasks to check instead of the stored Plan's Goal tasks.",
  }),
});

const ReadWikiInput = Schema.Struct({
  previousGoalInstanceId: Schema.optionalKey(Schema.NonEmptyString),
});
export const readWiki = {
  name: "read_wiki",
  description:
    "Read the project wiki as this Goal sees it: Base with the Goal's active Overlay applied (fromOverlay marks what the Overlay changed), the Overlay's status (draft, approved or null when it has none) and conflicts with other Goals' Overlays or Base changes made after it opened. For a follow-up, select a previousGoalInstanceId from previousGoals to compare its historical decisions with current Base. Earlier approvals, assumptions and verification do not carry over. Respect later corrections and check the scope before reusing a rule.",
  parameters: ReadWikiInput,
} as const;

export const editWikiOverlay = {
  name: "edit_wiki_overlay",
  description: `Save or delete one wiki entry in this Goal's draft Overlay, or lock it again. Send it as edit: in edit, action is save, delete or approve; kind is domain_page, domain_rule, knowledge_article, adr or vocabulary_entry. A save sends the whole entry as page, rule, article, adr or entry; a delete sends its key (slug, slug+ruleId, adrId or koreanName) and takes the entry out of Base when the Goal merges, even one this Overlay saved. knowledge_article holds reusable, non-normative domain background knowledge only (no code paths or prescriptive rule wording). approve (with specVersion from read_wiki, no kind) locks the draft spec again after it was reopened, and the Goal branch's failed verification runs again at the same head. Refusals answer an error code:
- spec_empty: approve found no domain page, rule, knowledge article or ADR in the Overlay.
- overlay_locked: the spec is approved while the board runs; it reopens when the Goal returns to planning.
- domain_impure: a domain page/rule names a repository path or code file extension, or a knowledge_article names one or contains normative prescription wording; keep each layer pure.
- unverified_memory_node: provenance source memory needs a memoryNodeId of a memory node in this project.
- unconfirmed_code_behavior: provenance code_confirmed is refused while the Goal is its first draft; confirm the behavior with the user first.
- english_name_taken: another vocabulary entry already has this englishName.
- overlay_not_active, no_goal.`,
  parameters: EditWikiOverlayInput,
} as const;

export const readPlanCodeDependencyAnalysis = {
  name: "read_plan_code_dependency_analysis",
  description:
    "Check the Plan's Goal tasks (or candidate Goal tasks) against the Goal HEAD's import graph: missing dependsOn edges between Goal tasks whose boundaries import each other, boundary overlaps between unordered Goal tasks, budget warnings (too many files, a shared contract module changed with its consumers) and the ADRs whose modulePaths meet each Goal task.",
  parameters: ReadPlanCodeDependencyAnalysisInput,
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
  | { readonly error: "unverified_memory_node"; readonly memoryNodeId: string }
  | { readonly error: "unconfirmed_code_behavior" };

const MemoryNodeRow = Schema.Struct({ id: Schema.String });

/** The tools' handlers over the calling session. */
export const wikiToolHandlers = <E, R>(session: Effect.Effect<WikiToolSession, E, R>) => {
  const readWikiHandler = ({ previousGoalInstanceId }: typeof ReadWikiInput.Type = {}) =>
    Effect.gen(function* () {
      const wiki = yield* Wiki;
      return yield* wiki.readConsistently(
        Effect.gen(function* () {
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
            onSome: (active) => wiki.detectOverlayConflicts(projectId, active.goalInstanceId),
          });
          return {
            ...(goalInstanceId && {
              specVersion: yield* wiki.specVersion(projectId, goalInstanceId),
            }),
            previousGoals: yield* wiki.goalHistorySources(projectId),
            ...(previousGoalInstanceId && {
              previousGoal: yield* wiki.readGoalHistory({
                projectId,
                goalInstanceId: previousGoalInstanceId,
              }),
            }),
            ...(goalInstanceId && {
              changedRules: yield* wiki.changedRules(projectId, goalInstanceId),
            }),
            baseRevision: yield* wiki.readBaseRevision(projectId),
            goalInstanceId: Option.getOrNull(
              Option.map(overlay, (active) => active.goalInstanceId),
            ),
            overlayStatus: Option.getOrNull(Option.map(overlay, ({ status }) => status)),
            domainPages: view.domainPages.map(({ value, fromOverlay }) => ({
              ...value,
              fromOverlay,
            })),
            knowledgeArticles: view.knowledgeArticles.map(({ value, fromOverlay }) => ({
              ...value,
              fromOverlay,
            })),
            adrs: view.adrs.map(({ value, fromOverlay }) => ({
              ...value,
              status: adrStatusOut(value.status),
              fromOverlay,
            })),
            vocabularyEntries: view.vocabularyEntries.map(({ value, fromOverlay }) => ({
              ...value,
              fromOverlay,
            })),
            conflicts: conflicts.map(conflictOut),
          };
        }),
      );
    });

  const provenanceRefusal = (
    sql: SqlClient.SqlClient,
    current: WikiToolSession,
    provenance: WikiProvenance,
  ) =>
    Effect.gen(function* () {
      const memoryNodeRefusal = Effect.gen(function* () {
        const memoryNodeId = provenance.memoryNodeId ?? "";
        const found =
          memoryNodeId.length === 0
            ? []
            : yield* SqlSchema.findAll({
                Request: Schema.String,
                Result: MemoryNodeRow,
                execute: (id) =>
                  sql`SELECT id FROM memory_nodes WHERE id = ${id} AND project_id = ${current.projectId}`,
              })(memoryNodeId);
        return found.length === 0
          ? Option.some<ProvenanceRefusal>({ error: "unverified_memory_node", memoryNodeId })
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

  const approve = (goal: {
    readonly projectId: string;
    readonly goalInstanceId: string;
    readonly specVersion: string | undefined;
  }) =>
    approveSpec(goal).pipe(
      Effect.map(({ status }) => ({ approved: true as const, status })),
      Effect.catchTag("SpecChanged", () => Effect.succeed({ error: "spec_changed" as const })),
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
      if (edit.action === "approve")
        return yield* approve({ projectId, goalInstanceId: goal, specVersion: edit.specVersion });
      const { provenance, impurity, write } = Match.value(edit).pipe(
        Match.discriminatorsExhaustive("action")({
          save: (save) =>
            Match.value(save).pipe(
              Match.discriminatorsExhaustive("kind")({
                domain_page: ({ page }) => ({
                  provenance: Option.none<WikiProvenance>(),
                  impurity: domainLayerImpurity([
                    ["title", page.title],
                    ["summary", page.summary],
                  ]),
                  write: wiki.overlay.saveDomainPage(projectId, goal, page),
                }),
                domain_rule: ({ rule }) => ({
                  provenance: Option.some(rule.provenance),
                  impurity: domainLayerImpurity([["body", rule.body]]),
                  write: wiki.overlay.saveDomainRule(projectId, goal, rule),
                }),
                knowledge_article: ({ article }) => ({
                  provenance: Option.some(article.provenance),
                  impurity: knowledgeLayerImpurity([
                    ["title", article.title],
                    ["summary", article.summary],
                    ["body", article.body],
                  ]),
                  write: wiki.overlay.saveKnowledgeArticle(projectId, goal, article),
                }),
                adr: ({ adr }) => ({
                  provenance: Option.none<WikiProvenance>(),
                  impurity: Option.none(),
                  write: wiki.overlay.saveAdr(projectId, goal, {
                    ...adr,
                    status: adrStatusIn(adr.status),
                  } satisfies Adr),
                }),
                vocabulary_entry: ({ entry }) => ({
                  provenance: Option.some(entry.provenance),
                  impurity: Option.none(),
                  write: wiki.overlay.saveVocabularyEntry(projectId, goal, entry),
                }),
              }),
            ),
          delete: (removal) => ({
            provenance: Option.none<WikiProvenance>(),
            impurity: Option.none(),
            write: Match.value(removal).pipe(
              Match.discriminatorsExhaustive("kind")({
                domain_page: ({ slug }) => wiki.overlay.deleteDomainPage(projectId, goal, slug),
                domain_rule: ({ slug, ruleId }) =>
                  wiki.overlay.deleteDomainRule(projectId, goal, slug, ruleId),
                knowledge_article: ({ slug }) =>
                  wiki.overlay.deleteKnowledgeArticle(projectId, goal, slug),
                adr: ({ adrId }) => wiki.overlay.deleteAdr(projectId, goal, adrId),
                vocabulary_entry: ({ koreanName }) =>
                  wiki.overlay.deleteVocabularyEntry(projectId, goal, koreanName),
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
          EnglishNameTaken: ({ englishName }) =>
            Effect.succeed({ error: "english_name_taken" as const, englishName }),
        }),
      );
    });

  const readPlanCodeDependencyAnalysisHandler = (
    input: typeof ReadPlanCodeDependencyAnalysisInput.Type,
  ) =>
    Effect.gen(function* () {
      const wiki = yield* Wiki;
      const current = yield* session;
      const overlay = yield* Option.match(Option.fromNullishOr(current.goalInstanceId), {
        onNone: () => Effect.succeedNone,
        onSome: (goal) => wiki.activeOverlay(current.projectId, goal),
      });
      const adrs = yield* wiki.listAcceptedAdrs(current.projectId, overlay);
      return yield* readCodeGraph(
        current.projectRoot,
        Option.fromNullishOr(current.goalInstanceId),
      ).pipe(
        Effect.map((graph) =>
          resolvePlanDependencies({
            graph,
            goalTasks: input.goalTasks ?? current.planGoalTasks,
            adrs,
          }),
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
    readPlanCodeDependencyAnalysis: readPlanCodeDependencyAnalysisHandler,
  };
};
