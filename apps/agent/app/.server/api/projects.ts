import { Effect, FileSystem, Match, Option, Schema } from "effect";
import { HttpApiBuilder } from "effect/http-api";
import type { SqlClient } from "effect/sql";
import {
  allCopyText,
  ChangeEvents,
  Boards,
  GoalOrder,
  DomainQuestions,
  GoalMergeSettingsStore,
  MemoryLinkSearch,
  Interpretations,
  McpServers,
  type MemorySearch,
  MemoryEntries,
  type Project,
  ProjectVocabulary,
  ProjectNotFound,
  ProjectKnowledgeJobs,
  Projects,
  ProjectScheduler,
  ProjectSkills,
  projectAtFolder,
  projectOfFolder,
  domainQuestionBundles,
  readStructuredEvidence,
  renderWikiMarkdown,
  Sessions,
  traceStructuredEvidence,
  Wiki,
  wikiDiff,
} from "memory-agent";
import { EngineApi, ProjectKnowledgeJobCommand } from "memory-agent/engine-api";
import { boardRefusal } from "../board-failures.ts";
import { viewProjectMemory } from "../project-memory.ts";

const projectNotFound = () => Effect.fail({ error: "project_not_found" } as const);
const wikiProposalNotPending = () => Effect.fail({ error: "wiki_proposal_not_pending" } as const);
const vocabularyEntryNotFound = () => Effect.fail({ error: "vocabulary_entry_not_found" } as const);
const vocabularyEntryChanged = () => Effect.fail({ error: "vocabulary_entry_changed" } as const);
const vocabularyNameTaken = () => Effect.fail({ error: "vocabulary_name_taken" } as const);
const memoryEntryNotFound = () => Effect.fail({ error: "memory_entry_not_found" } as const);

/** The projects group of `EngineApi` (`/api/projects/*`). */
export const ProjectsApiHandlers = HttpApiBuilder.group(
  EngineApi,
  "projects",
  Effect.fn(function* (handlers) {
    const projects = yield* Projects;
    const events = yield* ChangeEvents;
    const servers = yield* McpServers;
    const skills = yield* ProjectSkills;
    const mergeSettingsStore = yield* GoalMergeSettingsStore;
    const goalOrder = yield* GoalOrder;
    const scheduler = yield* ProjectScheduler;
    const sessions = yield* Sessions;
    const boards = yield* Boards;
    const wiki = yield* Wiki;
    const vocabulary = yield* ProjectVocabulary;
    const domainQuestions = yield* DomainQuestions;
    const knowledgeJobs = yield* ProjectKnowledgeJobs;
    const memoryContext = yield* Effect.context<
      MemoryLinkSearch | Interpretations | MemorySearch | MemoryEntries | SqlClient.SqlClient
    >();

    /**
     * Runs `use` on the project the path names; an unregistered one is refused. These routes
     * declared no other refusals, so any other failure stays a 500, as before.
     */
    const withProject = <A, E, R>(id: string, use: (project: Project) => Effect.Effect<A, E, R>) =>
      projects
        .get(id)
        .pipe(
          Effect.flatMap(use),
          Effect.catchIf(Schema.is(ProjectNotFound), projectNotFound, Effect.die),
        );

    const fs = yield* FileSystem.FileSystem;
    /** Marks projects whose folder is gone; a folder that cannot be checked is not marked. */
    const listed = (all: ReadonlyArray<Project>) =>
      Effect.forEach(
        all,
        (project) =>
          fs.exists(project.root).pipe(
            Effect.orElseSucceed(() => true),
            Effect.map((exists) => ({ ...project, folderMissing: !exists })),
          ),
        { concurrency: 8 },
      );

    const boardSettings = (projectId: string) =>
      Effect.all(
        {
          protectedBranches: mergeSettingsStore.protectedBranches(projectId),
          goalOrder: goalOrder.goals(projectId),
        },
        { concurrency: 1 },
      );

    const storageFailure = () => Effect.fail({ error: "storage_failed" } as const);

    return handlers.handleAll({
      list: ({ query }) =>
        Effect.orDie(query.hidden === "1" ? projects.listHidden : projects.list).pipe(
          Effect.flatMap(listed),
        ),
      add: ({ payload }) =>
        projects.add(payload.root).pipe(
          Effect.tap(() => events.publishGlobal("projects")),
          Effect.catchTag(
            "ProjectRootRejected",
            ({ reason }) => Effect.fail({ error: "project_rejected", reason } as const),
            // `Effect.die` itself would type the other failures as `unknown` and lose the tag.
            (failure) => Effect.die(failure),
          ),
        ),
      update: ({ params, payload }) =>
        withProject(params.project, ({ id }) =>
          Effect.gen(function* () {
            const { crossProjectMemorySearchExcluded, permissionMode, hidden } = payload;
            yield* Effect.transposeOption(
              Option.map(Option.fromUndefinedOr(crossProjectMemorySearchExcluded), (excluded) =>
                projects.setCrossProjectMemorySearchExcluded(id, excluded),
              ),
            );
            yield* Effect.transposeOption(
              Option.map(Option.fromUndefinedOr(permissionMode), (mode) =>
                projects.setPermissionMode(id, mode),
              ),
            );
            yield* Effect.transposeOption(
              Option.map(Option.fromUndefinedOr(hidden), (hide) => projects.setHidden(id, hide)),
            );
            yield* events.publishGlobal("projects");
            return yield* projects.get(id);
          }),
        ),
      mcp: ({ params }) => withProject(params.project, servers.overview),
      mcpAction: ({ params, payload }) =>
        withProject(params.project, (project) =>
          Match.valueTags(payload, {
            trust: ({ scope, name, trusted }) => servers.setTrusted(project, scope, name, trusted),
            login: ({ scope, name, clientName }) => servers.login(project, scope, name, clientName),
            cancelLogin: ({ scope, name }) => servers.cancelLogin(project, scope, name),
            logout: ({ scope, name }) => servers.logout(project, scope, name),
            toolHint: (change) => servers.setToolHint(project, change),
          }),
        ),
      skills: ({ params }) => withProject(params.project, (project) => skills.catalog(project)),
      folderSkills: ({ query: { folder } }) =>
        Effect.gen(function* () {
          // Roots are stored as real paths; an editor may name the folder through a link.
          const real = yield* fs.realPath(folder).pipe(Effect.orElseSucceed(() => folder));
          const owner = yield* projectAtFolder(yield* projects.list, real).pipe(
            Effect.provideService(FileSystem.FileSystem, fs),
          );
          // A worktree's runs read the committed skill folders of the worktree, not the project's.
          return yield* Option.match(owner, {
            onSome: (project) => skills.catalog({ ...project, root: real }),
            onNone: () => skills.folderCatalog(real),
          });
        }).pipe(Effect.orDie),
      vocabulary: ({ query: { folder } }) =>
        Effect.gen(function* () {
          const real = yield* fs.realPath(folder).pipe(Effect.orElseSucceed(() => folder));
          const owner = yield* projectOfFolder(yield* projects.list, real).pipe(
            Effect.provideService(FileSystem.FileSystem, fs),
          );
          const prompt = yield* Option.match(owner, {
            onNone: () => Effect.succeed(""),
            onSome: ({ id }) => vocabulary.promptForExternalAgent(id),
          });
          return { prompt };
        }).pipe(Effect.orDie),
      boardSettings: ({ params }) =>
        projects.get(params.project).pipe(
          Effect.andThen(boardSettings(params.project)),
          Effect.catchTags({
            ProjectNotFound: boardRefusal.ProjectNotFound,
            GoalMergeSettingsStorageFailed: boardRefusal.GoalMergeSettingsStorageFailed,
            SqlError: boardRefusal.SqlError,
            SchemaError: boardRefusal.SchemaError,
          }),
        ),
      boardSettingsAction: ({ params, payload }) =>
        projects.get(params.project).pipe(
          Effect.andThen(
            Match.valueTags(payload, {
              SetProtectedBranches: ({ protectedBranches }) =>
                mergeSettingsStore.setProtectedBranches(params.project, protectedBranches),
              MoveGoal: ({ sessionId, before }) =>
                Effect.gen(function* () {
                  yield* sessions.get(sessionId);
                  yield* Effect.transposeOption(
                    Option.map(Option.fromNullOr(before), sessions.get),
                  );
                  yield* scheduler.moveGoal(params.project, sessionId, before);
                  // The board list carries each Goal's place, so open boards read it again.
                  yield* events.publishProject(params.project, "sessions");
                }),
            }),
          ),
          Effect.andThen(boardSettings(params.project)),
          Effect.catchTags({
            ProjectNotFound: boardRefusal.ProjectNotFound,
            SessionNotFound: boardRefusal.SessionNotFound,
            GoalMergeSettingsRefused: boardRefusal.GoalMergeSettingsRefused,
            GoalMergeSettingsStorageFailed: boardRefusal.GoalMergeSettingsStorageFailed,
            BoardStorageFailed: boardRefusal.BoardStorageFailed,
            SqlError: boardRefusal.SqlError,
            SchemaError: boardRefusal.SchemaError,
          }),
        ),
      boards: ({ params }) =>
        projects.get(params.project).pipe(
          Effect.andThen(boards.list(params.project)),
          Effect.catchTags({
            ProjectNotFound: boardRefusal.ProjectNotFound,
            GoalStateStorageError: boardRefusal.GoalStateStorageError,
            SqlError: boardRefusal.SqlError,
            SchemaError: boardRefusal.SchemaError,
          }),
        ),
      wiki: ({ params, query }) =>
        projects.get(params.project).pipe(
          Effect.flatMap((project) =>
            Effect.gen(function* () {
              const selectedGoal = Option.filter(
                Option.map(Option.fromNullishOr(query.goalInstanceId), (id) => id.trim()),
                (id) => id.length > 0,
              );
              const selectedOverlay = yield* Option.match(selectedGoal, {
                onNone: () => Effect.succeedNone,
                onSome: (goal) => wiki.activeOverlay(project.id, goal),
              });
              const view = yield* Option.match(selectedOverlay, {
                onNone: () => wiki.readBase(project.id),
                onSome: wiki.readOverlayView,
              });
              const conflicts = yield* Option.match(selectedOverlay, {
                onNone: () => Effect.succeed([]),
                onSome: ({ goalInstanceId }) =>
                  wiki.detectOverlayConflicts(project.id, goalInstanceId),
              });
              const diff = yield* Effect.transposeOption(
                Option.map(selectedOverlay, ({ goalInstanceId }) =>
                  Effect.map(wiki.readOverlayChanges(project.id, goalInstanceId), wikiDiff),
                ),
              );
              const [overlays, questions, assumptions, challengedProvenance] = yield* Effect.all(
                [
                  wiki.listOverlays(project.id),
                  domainQuestions.listProjectQuestions(project.id),
                  domainQuestions.listProjectAssumptions(project.id),
                  wiki.listChallengedProvenance(project.id, selectedOverlay),
                ],
                { concurrency: 1 },
              );
              const openQuestions = questions
                .filter((entry) => entry.question.answer === null)
                .map((entry) => entry.question);
              return {
                projectId: project.id,
                baseRevision: yield* wiki.readBaseRevision(project.id),
                selectedGoalInstanceId: Option.getOrNull(
                  Option.map(selectedOverlay, ({ goalInstanceId }) => goalInstanceId),
                ),
                overlayStatus: Option.getOrNull(
                  Option.map(selectedOverlay, ({ status }) => status),
                ),
                view,
                vocabulary: yield* vocabulary.read(project.id),
                diff: Option.getOrNull(diff),
                conflicts,
                overlays,
                challengedProvenance,
                questions,
                assumptions,
                openBundles: domainQuestionBundles(openQuestions),
                openAllCopyText: allCopyText(openQuestions),
                markdownFiles: renderWikiMarkdown(view),
              };
            }),
          ),
          Effect.catchTag("ProjectNotFound", projectNotFound, storageFailure),
        ),
      vocabularyAction: ({ params, payload }) =>
        projects.get(params.project).pipe(
          Effect.flatMap((project) => vocabulary.edit(project.id, payload)),
          Effect.catchTags(
            {
              ProjectNotFound: projectNotFound,
              VocabularyEntryNotFound: vocabularyEntryNotFound,
              VocabularyNameTaken: vocabularyNameTaken,
              VocabularyEntryChanged: vocabularyEntryChanged,
              // The one refusal of a change that has no error of its own: the list is at its limit.
              ToolFailed: () => Effect.fail({ error: "vocabulary_full" } as const),
            },
            storageFailure,
          ),
        ),
      memory: ({ params, query }) =>
        projects.get(params.project).pipe(
          Effect.flatMap((project) => viewProjectMemory(project.id, query)),
          Effect.provide(memoryContext),
          Effect.catchTag("ProjectNotFound", projectNotFound, storageFailure),
        ),
      knowledgeJobs: ({ params }) =>
        projects.get(params.project).pipe(
          Effect.flatMap((project) => knowledgeJobs.status(project.id)),
          Effect.catchTag("ProjectNotFound", projectNotFound, storageFailure),
        ),
      knowledgeJobAction: ({ params, payload }) =>
        projects.get(params.project).pipe(
          Effect.flatMap((project) =>
            ProjectKnowledgeJobCommand.match(payload, {
              start_tracking: ({ retryFailed }) =>
                knowledgeJobs.startTracking(project.id, { retryFailed }),
              stop_tracking: () => knowledgeJobs.stopTracking(project.id),
              start_wiki: () => knowledgeJobs.startWiki(project.id),
              stop_wiki: () => knowledgeJobs.stopWiki(project.id),
              approve_wiki_proposal: ({ proposalId }) =>
                knowledgeJobs.approveWikiProposal(project.id, proposalId),
              discard_wiki_proposal: ({ proposalId }) =>
                knowledgeJobs.discardWikiProposal(project.id, proposalId),
            }),
          ),
          Effect.catchTags(
            {
              ProjectNotFound: projectNotFound,
              WikiProposalNotPending: wikiProposalNotPending,
            },
            storageFailure,
          ),
        ),
      memoryEntry: ({ params, query }) =>
        projects.get(params.project).pipe(
          Effect.flatMap((project) =>
            Effect.gen(function* () {
              const offset = Math.max(0, Math.trunc(query.offset ?? 0));
              const crossProject = query.crossProject === "1";
              const [evidence, trace] = yield* Effect.all(
                [
                  readStructuredEvidence(params.memoryEntry, offset, project.id, crossProject),
                  traceStructuredEvidence(params.memoryEntry, project.id, crossProject),
                ],
                { concurrency: 1 },
              );
              if (evidence === null) return yield* memoryEntryNotFound();

              return {
                memoryEntryId: evidence.id,
                kind: evidence.kind,
                createdAt: evidence.createdAt,
                projectId: evidence.projectId,
                sessionId: evidence.sessionId,
                text: evidence.text,
                offset: evidence.offset,
                endOffset: evidence.evidenceContext.sourceSpan.end,
                totalChars: evidence.length,
                hasMore: evidence.nextOffset !== null,
                nextOffset: evidence.nextOffset,
                assessment: evidence.evidenceContext.assessment.kind,
                hasUnconfirmedChanges: evidence.evidenceContext.hasUnconfirmedChanges,
                provenanceScopeLimited: evidence.evidenceContext.provenanceScopeLimited,
                provenance: evidence.evidenceContext.provenance,
                changes: evidence.evidenceContext.changes,
                trace: trace ?? { chain: [], challengedBy: [], unconfirmed: [] },
              };
            }).pipe(Effect.provide(memoryContext)),
          ),
          Effect.catchTag("ProjectNotFound", projectNotFound, storageFailure),
        ),
    });
  }),
);
