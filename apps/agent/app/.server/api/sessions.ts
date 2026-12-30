import { Array as Arr, Effect, Match, Option, Predicate } from "effect";
import { SqlClient } from "effect/sql";
import { HttpApiBuilder } from "effect/http-api";
import {
  ActiveProvider,
  AgentChat,
  ChangeEvents,
  Attachments,
  BoardAuthor,
  BoardEdit,
  type BoardIntent,
  Boards,
  DecisionScope,
  DeveloperDecisions,
  ImageGeneration,
  BoardEdits,
  GoalOrchestration,
  McpServers,
  type ModelUnavailable,
  Projects,
  ProjectSkills,
  SessionForks,
  Sessions,
  GoalStates,
  Wiki,
  DomainQuestions,
  allCopyText,
  goalMergeBriefing,
  domainQuestionBundles,
  wikiDiff,
} from "memory-agent";
import { EngineApi, WikiCommand } from "memory-agent/engine-api";
import { boardRefusal } from "../board-failures.ts";
import { refusalsOnly } from "./agent-chat-refusals.ts";
import { imageGenerationRefusals } from "./image-generation.ts";

/** A person changed the board from the page. */
const user = BoardAuthor.cases.User.make({});

/** The sessions group of `EngineApi` (`/api/sessions/*`). */
export const SessionsApiHandlers = HttpApiBuilder.group(
  EngineApi,
  "sessions",
  Effect.fn(function* (handlers) {
    const sql = yield* SqlClient.SqlClient;
    const sessions = yield* Sessions;
    const projects = yield* Projects;
    const events = yield* ChangeEvents;
    const decisions = yield* DeveloperDecisions;
    const goalOrchestration = yield* GoalOrchestration;
    const boards = yield* Boards;
    const goalStates = yield* GoalStates;
    const actions = yield* BoardEdits;
    const chat = yield* AgentChat;
    const active = yield* ActiveProvider;
    const images = yield* ImageGeneration;
    const attachments = yield* Attachments;
    const mcpServers = yield* McpServers;
    const forks = yield* SessionForks;
    const projectSkills = yield* ProjectSkills;
    const wiki = yield* Wiki;
    const domainQuestions = yield* DomainQuestions;
    /** The conversation's project and Goal; a conversation without a Goal is refused. */
    const goalOf = Effect.fnUntraced(function* (session: string) {
      const { projectId } = yield* sessions.get(session);
      const goalInstanceId = yield* goalStates.goalInstanceId(session);
      if (goalInstanceId === null) return yield* Effect.fail({ error: "goal_missing" } as const);
      return { projectId, goalInstanceId };
    });
    const factoryReadRefusals = {
      SessionNotFound: boardRefusal.SessionNotFound,
      GoalStateStorageError: boardRefusal.GoalStateStorageError,
      SqlError: boardRefusal.SqlError,
      SchemaError: boardRefusal.SchemaError,
    };

    /** Closes a stopped Goal task's decision, or wakes the loop of a closed Plan's board. */
    const followEdit = (session: string, edit: BoardEdit) =>
      Effect.gen(function* () {
        const goalInstanceId = yield* goalStates.goalInstanceId(session);
        if (goalInstanceId === null) return;
        // A stopped Goal task's decision is closed, not answered: nobody refused it.
        if (BoardEdit.guards.CancelGoalTask(edit))
          yield* decisions.close(
            DecisionScope.GoalTask({
              sessionId: session,
              goalInstanceId,
              goalTaskId: edit.goalTaskId,
            }),
            "goal_task_stopped",
          );
        // A closed Plan's Goal orchestration stops its Goal tasks and itself on its next look; wake it now.
        if (BoardEdit.guards.ClosePlan(edit)) yield* goalOrchestration.poke(goalInstanceId);
      });

    /** Carries out what a person meant by dragging a Goal task; the board is told it changed. */
    const applyIntent = (session: string, intent: BoardIntent) =>
      actions
        .applyIntent(session, intent, user)
        .pipe(Effect.tap(() => events.publishSession(session, "run-state")));

    /** How a model that cannot be used is refused, when a conversation is given one. */
    const modelRefusals = {
      ModelUnavailable: (unavailable: ModelUnavailable) =>
        Effect.fail({
          error: "model_unavailable",
          provider: unavailable.provider,
          model: unavailable.model,
          reasoningEffort: unavailable.reasoningEffort ?? null,
        } as const),
      ProviderUnavailable: () => Effect.fail({ error: "provider_unavailable" } as const),
      ProviderOperationFailed: () => Effect.fail({ error: "model_list_failed" } as const),
    };
    return handlers.handleAll({
      list: ({ query: { project, archived } }) =>
        Effect.orDie(sessions.list(project, archived === "1")),
      create: ({ payload: { projectId, title, model: asked, permissionMode, worktreePath } }) =>
        Effect.gen(function* () {
          const model = yield* Option.match(Option.fromUndefinedOr(asked), {
            // A model the caller names is refused here, before a conversation exists.
            onSome: active.checked,
            // A conversation the engine's own model answers starts on the model selected now.
            // A provider that is not registered leaves it unset; the run reports it.
            onNone: () =>
              active.selected.pipe(
                Effect.catchTag("ProviderUnavailable", () => Effect.succeed(null)),
                Effect.orDie,
              ),
          });
          const created = yield* sessions.create(
            projectId,
            title ?? null,
            model,
            permissionMode ?? null,
            worktreePath ?? null,
          );
          yield* events.publishProject(projectId, "sessions");
          return created;
        }).pipe(
          Effect.catchTags(
            {
              ProjectNotFound: () => Effect.fail({ error: "project_not_found" } as const),
              SessionFolderRejected: () => Effect.fail({ error: "worktree_rejected" } as const),
              ...modelRefusals,
            },
            (failure) => Effect.die(failure),
          ),
        ),
      fork: ({ params: { session }, payload }) =>
        forks.fork(session, payload).pipe(
          Effect.tap((forked) => events.publishProject(forked.projectId, "sessions")),
          Effect.catchTags(
            {
              SessionNotFound: () => Effect.fail({ error: "session_not_found" } as const),
              ForkPointNotFound: () => Effect.fail({ error: "fork_point_missing" } as const),
              SessionFolderRejected: () => Effect.fail({ error: "worktree_rejected" } as const),
            },
            (failure) => Effect.die(failure),
          ),
        ),
      decisions: ({ params: { session } }) =>
        sessions.get(session).pipe(
          Effect.andThen(decisions.pending(session)),
          Effect.catchTags({
            SessionNotFound: boardRefusal.SessionNotFound,
            BoardStorageFailed: boardRefusal.BoardStorageFailed,
            SqlError: boardRefusal.SqlError,
            SchemaError: boardRefusal.SchemaError,
          }),
        ),
      answerDecision: ({ params: { session, decision }, payload }) =>
        decisions.answer({ ...payload, sessionId: session, requestId: decision }).pipe(
          // The answer moved the Goal task; Goal orchestration takes it up now instead of at its next look.
          Effect.tap((answered) => goalOrchestration.poke(answered.goalInstanceId)),
          Effect.catchTags({
            DeveloperDecisionRefused: boardRefusal.DeveloperDecisionRefused,
            BoardStorageFailed: boardRefusal.BoardStorageFailed,
            GoalStateStorageError: boardRefusal.GoalStateStorageError,
          }),
        ),
      wiki: ({ params: { session } }) =>
        Effect.gen(function* () {
          const { projectId, goalInstanceId } = yield* goalOf(session);
          const overlay = yield* wiki.findOverlay(projectId, goalInstanceId);
          return {
            goalInstanceId,
            overlayStatus: Option.getOrNull(Option.map(overlay, ({ status }) => status)),
            changedRules: yield* wiki.changedRules(projectId, goalInstanceId),
            specVersion: yield* wiki.specVersion(projectId, goalInstanceId),
            view: yield* wiki.readGoalView(projectId, goalInstanceId),
            diff: wikiDiff(yield* wiki.readOverlayChanges(projectId, goalInstanceId)),
            conflicts: yield* wiki.detectOverlayConflicts(projectId, goalInstanceId),
          };
        }).pipe(sql.withTransaction, Effect.catchTags(factoryReadRefusals)),
      changeWiki: ({ params: { session }, payload }) =>
        Effect.gen(function* () {
          const { projectId, goalInstanceId } = yield* goalOf(session);
          const overlayStatus = yield* wiki.changeSpec(
            projectId,
            goalInstanceId,
            payload.approval,
            WikiCommand.guards.ApproveOverlay(payload) ? "approve" : "reopen",
          );
          return { goalInstanceId, overlayStatus };
        }).pipe(
          sql.withTransaction,
          Effect.tap(({ goalInstanceId, overlayStatus }) =>
            Effect.andThen(
              events.publishSession(session, "run-state"),
              goalOrchestration.specChanged(goalInstanceId, overlayStatus),
            ),
          ),
          Effect.catchTags({
            ...factoryReadRefusals,
            BoardStorageFailed: boardRefusal.BoardStorageFailed,
            GoalMergeSettingsStorageFailed: boardRefusal.GoalMergeSettingsStorageFailed,
            SpecChanged: () => Effect.fail({ error: "spec_changed" } as const),
            OverlayEmpty: () => Effect.fail({ error: "spec_empty" } as const),
            DomainLayerImpure: ({ field, matched }) =>
              Effect.fail({ error: "domain_impure", reason: `${field}: ${matched}` } as const),
            OverlayNotActive: () => Effect.fail({ error: "overlay_not_active" } as const),
            OverlayNotFound: () => Effect.fail({ error: "overlay_not_found" } as const),
          }),
        ),
      questions: ({ params: { session } }) =>
        Effect.gen(function* () {
          const { projectId, goalInstanceId } = yield* goalOf(session);
          const questions = yield* domainQuestions.listQuestions(projectId, goalInstanceId);
          return {
            goalInstanceId,
            specVersion: yield* wiki.specVersion(projectId, goalInstanceId),
            questions,
            reconcilingCount: Arr.countBy(
              questions,
              (question) => question.answer?.resolution === "reconciling",
            ),
            bundles: domainQuestionBundles(questions),
            allCopyText: allCopyText(questions),
          };
        }).pipe(sql.withTransaction, Effect.catchTags(factoryReadRefusals)),
      answerQuestion: ({ params: { session, question }, payload }) =>
        actions.answerQuestion({ ...payload, sessionId: session, questionId: question }).pipe(
          Effect.tap(() => events.publishSession(session, "run-state")),
          Effect.catchTags({
            GoalStateStorageError: boardRefusal.GoalStateStorageError,
            SqlError: boardRefusal.SqlError,
            QuestionAnswerRefused: ({ reason }) => Effect.fail({ error: reason }),
            QuestionNotFound: () => Effect.fail({ error: "question_not_found" } as const),
            BoardStorageFailed: boardRefusal.BoardStorageFailed,
            GoalMergeSettingsStorageFailed: boardRefusal.GoalMergeSettingsStorageFailed,
            // Holding the affected Goal tasks moves only Goal tasks the answer found running.
            BoardEditRefused: Effect.die,
          }),
        ),
      briefing: ({ params: { session } }) =>
        Effect.gen(function* () {
          const { projectId, goalInstanceId } = yield* goalOf(session);
          return yield* goalMergeBriefing(projectId, goalInstanceId);
        }).pipe(
          Effect.provideService(Wiki, wiki),
          Effect.provideService(DomainQuestions, domainQuestions),
          Effect.catchTags(factoryReadRefusals),
        ),
      board: ({ params: { session } }) =>
        sessions.get(session).pipe(
          Effect.andThen(boards.view(session)),
          Effect.catchTags({
            SessionNotFound: boardRefusal.SessionNotFound,
            GoalStateStorageError: boardRefusal.GoalStateStorageError,
            SqlError: boardRefusal.SqlError,
            SchemaError: boardRefusal.SchemaError,
          }),
        ),
      editBoard: ({ params: { session }, payload }) =>
        Effect.gen(function* () {
          yield* sessions.get(session);
          const result = yield* goalStates.editBoard(session, payload, user);
          yield* Effect.when(
            followEdit(session, payload),
            Effect.succeed(Predicate.isTagged(result, "Applied")),
          );
          yield* events.publishSession(session, "run-state");
          return result;
        }).pipe(
          Effect.catchTags({
            SessionNotFound: boardRefusal.SessionNotFound,
            BoardEditRefused: boardRefusal.BoardEditRefused,
            PlanDependenciesRejected: boardRefusal.PlanDependenciesRejected,
            PlanExpectedResultsRejected: boardRefusal.PlanExpectedResultsRejected,
            BoardStorageFailed: boardRefusal.BoardStorageFailed,
            GoalStateStorageError: boardRefusal.GoalStateStorageError,
            SqlError: boardRefusal.SqlError,
            SchemaError: boardRefusal.SchemaError,
          }),
        ),
      runningBoard: ({ params: { session } }) =>
        sessions.get(session).pipe(
          Effect.andThen(actions.view(session)),
          Effect.map(
            Option.match({
              onNone: () => ({ active: false }) as const,
              onSome: (board) => ({ active: true, ...board }) as const,
            }),
          ),
          Effect.catchTags({
            SessionNotFound: boardRefusal.SessionNotFound,
            BoardStorageFailed: boardRefusal.BoardStorageFailed,
            GoalStateStorageError: boardRefusal.GoalStateStorageError,
            GoalMergeSettingsStorageFailed: boardRefusal.GoalMergeSettingsStorageFailed,
            SqlError: boardRefusal.SqlError,
            SchemaError: boardRefusal.SchemaError,
          }),
        ),
      goalTaskFolder: ({ params: { session, goalTask } }) =>
        sessions.get(session).pipe(
          Effect.andThen(actions.goalTaskFolder(session, goalTask)),
          Effect.map(Option.getOrNull),
          Effect.catchTags({
            SessionNotFound: boardRefusal.SessionNotFound,
            BoardStorageFailed: boardRefusal.BoardStorageFailed,
            GoalStateStorageError: boardRefusal.GoalStateStorageError,
            SqlError: boardRefusal.SqlError,
            SchemaError: boardRefusal.SchemaError,
          }),
        ),
      runningBoardAction: ({ params: { session }, payload }) =>
        sessions.get(session).pipe(
          Effect.andThen(
            Match.valueTags(payload, {
              Start: ({ approval }) =>
                goalOrchestration
                  .start(session, approval ?? null)
                  .pipe(Effect.tap(() => events.publishSession(session, "run-state"))),
              RestartOrchestration: () =>
                Effect.as(actions.restartOrchestration(session), { restarted: true } as const),
              RetryVerification: () =>
                Effect.as(goalOrchestration.retryVerification(session), {
                  rerun: true,
                } as const),
              SetDependencies: ({ dependsOn }) =>
                actions.setDependencies(session, dependsOn).pipe(
                  Effect.tap(() => events.publishSession(session, "run-state")),
                  Effect.map((dependsOn) => ({ dependsOn })),
                ),
              Retarget: () =>
                actions
                  .retarget(session)
                  .pipe(Effect.tap(() => events.publishSession(session, "run-state"))),
              Reorder: (intent) => applyIntent(session, intent),
              Requeue: (intent) => applyIntent(session, intent),
              Suspend: (intent) => applyIntent(session, intent),
              Resume: (intent) => applyIntent(session, intent),
              Approve: (intent) => applyIntent(session, intent),
              ChangeRequest: (intent) => applyIntent(session, intent),
              Cancel: (intent) => applyIntent(session, intent),
              // The Goal task lands on another conversation's board, so that board is told too.
              Transfer: (intent) =>
                applyIntent(session, intent).pipe(
                  Effect.tap(() => events.publishSession(intent.toSessionId, "run-state")),
                ),
            }),
          ),
          Effect.catchTags({
            ProjectNotFound: boardRefusal.ProjectNotFound,
            SessionNotFound: boardRefusal.SessionNotFound,
            BoardEditRefused: boardRefusal.BoardEditRefused,
            PlanDependenciesRejected: boardRefusal.PlanDependenciesRejected,
            PlanExpectedResultsRejected: boardRefusal.PlanExpectedResultsRejected,
            BoardIntentRefused: boardRefusal.BoardIntentRefused,
            BoardStartRefused: boardRefusal.BoardStartRefused,
            GoalMergeSettingsRefused: boardRefusal.GoalMergeSettingsRefused,
            PersistedQueueItemsFailed: boardRefusal.PersistedQueueItemsFailed,
            GoalTaskWorktreeFailed: boardRefusal.GoalTaskWorktreeFailed,
            BoardStorageFailed: boardRefusal.BoardStorageFailed,
            GoalStateStorageError: boardRefusal.GoalStateStorageError,
            GoalMergeSettingsStorageFailed: boardRefusal.GoalMergeSettingsStorageFailed,
            SqlError: boardRefusal.SqlError,
            SchemaError: boardRefusal.SchemaError,
          }),
        ),
      queuedMessages: ({ params: { session } }) => refusalsOnly(chat.queuedMessages(session)),
      addQueuedMessage: ({ params: { session }, payload }) =>
        refusalsOnly(chat.addQueuedMessage(session, payload)).pipe(
          Effect.tap(() => events.publishSession(session, "queued-messages")),
        ),
      editQueuedMessage: ({ params: { session, message }, payload }) =>
        refusalsOnly(chat.editQueuedMessage(session, message, payload)).pipe(
          Effect.tap(() => events.publishSession(session, "queued-messages")),
        ),
      subagentStatus: ({ params: { session }, query }) =>
        refusalsOnly(chat.subagentStatuses(session, query.id)),
      messageSubagent: ({ params: { session, subagent }, payload: { text } }) =>
        refusalsOnly(chat.messageSubagent(session, subagent, text)),
      subagentTranscript: ({ params: { session, subagent }, query }) =>
        refusalsOnly(chat.subagentTranscript(session, subagent, query.limit, query.before)),
      subagentRunEvents: ({ params: { session, subagent, run }, query }) =>
        refusalsOnly(chat.subagentRunEvents(session, subagent, run, query.after ?? "-1")),
      approvals: ({ params: { session } }) => refusalsOnly(chat.approvals(session)),
      answerApproval: ({ params: { session, approval }, payload: { approved } }) =>
        refusalsOnly(chat.answerApproval(session, approval, approved)).pipe(
          Effect.tap(() => events.publishSession(session, "subagent-approval-requests")),
        ),
      status: ({ params: { session } }) => refusalsOnly(chat.status(session)),
      change: ({ params: { session }, payload }) =>
        Effect.gen(function* () {
          const { projectId } = yield* sessions.get(session);
          return yield* Match.valueTags(payload, {
            Archive: ({ archived, idempotencyKey }) =>
              chat
                .archive(session, archived, idempotencyKey)
                .pipe(Effect.tap(() => events.publishProject(projectId, "sessions"))),
            Delete: ({ idempotencyKey }) =>
              chat
                .deleteSession(session, idempotencyKey)
                .pipe(Effect.tap(() => events.publishProject(projectId, "sessions"))),
            Rename: ({ title }) =>
              sessions
                .rename(session, title)
                .pipe(Effect.tap(() => events.publishProject(projectId, "sessions"))),
            Move: ({ move, stageOnly, approval }) =>
              chat
                .moveGoalPhase(session, move, stageOnly, approval)
                .pipe(Effect.tap(() => events.publishSession(session, "run-state"))),
            Control: ({ goalAction }) =>
              chat
                .controlGoal(session, goalAction)
                .pipe(Effect.tap(() => events.publishSession(session, "run-state"))),
          });
        }).pipe(
          Effect.catchTag("SessionNotFound", () =>
            Effect.fail({ error: "session_not_found" } as const),
          ),
          refusalsOnly,
        ),
      cancel: ({ params: { session } }) =>
        refusalsOnly(chat.cancel(session)).pipe(
          Effect.tap(() => events.publishSession(session, "run-state")),
        ),
      compact: ({ params: { session } }) => refusalsOnly(chat.compact(session)),
      setModel: ({ params: { session }, payload: { model } }) =>
        Effect.gen(function* () {
          // A model of its own must be one its provider lists; none needs no check.
          yield* Option.match(Option.fromNullishOr(model), {
            onNone: () => Effect.void,
            onSome: (chosen) => Effect.asVoid(active.checked(chosen)),
          });
          const changed = yield* sessions.setModel(session, model);
          yield* events.publishProject(changed.projectId, "sessions");
          yield* events.publishSession(session, "run-state");
          return changed;
        }).pipe(
          Effect.catchTags(
            {
              SessionNotFound: () => Effect.fail({ error: "session_not_found" } as const),
              ...modelRefusals,
            },
            (failure) => Effect.die(failure),
          ),
        ),
      setPermissionMode: ({ params: { session }, payload: { mode } }) =>
        Effect.gen(function* () {
          const changed = yield* sessions.setPermissionMode(session, mode);
          yield* events.publishProject(changed.projectId, "sessions");
          return changed;
        }).pipe(
          Effect.catchTag(
            "SessionNotFound",
            () => Effect.fail({ error: "session_not_found" } as const),
            (failure) => Effect.die(failure),
          ),
        ),
      setMcpServers: ({ params: { session }, payload: { servers } }) =>
        Effect.gen(function* () {
          // Only a conversation that exists gets servers. They stay in memory, never on disk.
          yield* sessions.get(session);
          return { servers: yield* mcpServers.setEditorServers(session, servers) };
        }).pipe(
          Effect.catchTag(
            "SessionNotFound",
            () => Effect.fail({ error: "session_not_found" } as const),
            (failure) => Effect.die(failure),
          ),
        ),
      skills: ({ params: { session } }) =>
        Effect.gen(function* () {
          const found = yield* sessions.get(session);
          const project = yield* sessions.projectForRun(
            yield* projects.get(found.projectId),
            found,
          );
          return yield* projectSkills.catalog(project, session);
        }).pipe(
          Effect.catchTag(
            "SessionNotFound",
            () => Effect.fail({ error: "session_not_found" } as const),
            (failure) => Effect.die(failure),
          ),
        ),
      setDisabledSkills: ({ params: { session }, payload: { names } }) =>
        projectSkills.setDisabled(session, names).pipe(
          Effect.orDie,
          Effect.flatMap(
            Option.match({
              onNone: () => Effect.fail({ error: "session_not_found" } as const),
              onSome: (kept) => Effect.succeed({ names: kept }),
            }),
          ),
        ),
      generateImage: ({ params: { session }, payload }) =>
        Effect.gen(function* () {
          const conversationModel = yield* refusalsOnly(chat.imageConversationModel(session));
          const asset = yield* images.generate({ ...payload, conversationModel });
          yield* chat.recordImage(session, { prompt: payload.prompt, asset });
          return { file: attachments.pathOf(asset.attachment), imageModel: asset.model };
        }).pipe(Effect.catchTags(imageGenerationRefusals)),
    });
  }),
);
