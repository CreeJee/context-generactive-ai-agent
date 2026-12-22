import { Array as Arr, Effect, Match, Option, Predicate } from "effect";
import { HttpApiBuilder } from "effect/http-api";
import {
  ActiveProvider,
  AgentChat,
  AppEvents,
  Attachments,
  BoardAuthor,
  BoardEdit,
  type BoardIntent,
  Boards,
  DecisionCloseScope,
  ExternalAgents,
  HumanDecisions,
  ImageMediaWorkflow,
  KanbanBoardActions,
  KanbanOrchestrator,
  McpServers,
  type ModelUnavailable,
  Projects,
  ProjectSkills,
  SessionForks,
  Sessions,
  Workflows,
  Wiki,
  GoalQuestions,
  allCopyText,
  preReleaseBriefing,
  questionBundles,
  overlayDiff,
} from "memory-agent";
import { AppApi, WikiCommand } from "memory-agent/app-api";
import { kanbanRefusal } from "../kanban-failures.ts";
import { refusalsOnly } from "./agent-chat-refusals.ts";
import { imageGenerationRefusals } from "./media.ts";

/** A person changed the board from the page. */
const user = BoardAuthor.cases.User.make({});

/** The sessions group of `AppApi` (`/api/sessions/*`). */
export const SessionsApiHandlers = HttpApiBuilder.group(
  AppApi,
  "sessions",
  Effect.fn(function* (handlers) {
    const sessions = yield* Sessions;
    const projects = yield* Projects;
    const agents = yield* ExternalAgents;
    const events = yield* AppEvents;
    const decisions = yield* HumanDecisions;
    const orchestrator = yield* KanbanOrchestrator;
    const boards = yield* Boards;
    const workflows = yield* Workflows;
    const actions = yield* KanbanBoardActions;
    const chat = yield* AgentChat;
    const active = yield* ActiveProvider;
    const workflow = yield* ImageMediaWorkflow;
    const attachments = yield* Attachments;
    const mcpServers = yield* McpServers;
    const forks = yield* SessionForks;
    const projectSkills = yield* ProjectSkills;
    const wiki = yield* Wiki;
    const goalQuestions = yield* GoalQuestions;
    /** The conversation's project and Goal; a conversation without a Goal is refused. */
    const goalOf = Effect.fnUntraced(function* (session: string) {
      const { projectId } = yield* sessions.get(session);
      const goalInstanceId = yield* workflows.goalInstanceId(session);
      if (goalInstanceId === null) return yield* Effect.fail({ error: "goal_missing" } as const);
      return { projectId, goalInstanceId };
    });
    const factoryReadRefusals = {
      SessionNotFound: kanbanRefusal.SessionNotFound,
      WorkflowStorageError: kanbanRefusal.WorkflowStorageError,
      SqlError: kanbanRefusal.SqlError,
      SchemaError: kanbanRefusal.SchemaError,
    };

    /** Refuses an external agent the project has not configured, trusted and started. */
    const checkAgent = (projectId: string, external: string) =>
      projects.get(projectId).pipe(
        Effect.flatMap(agents.available),
        Effect.filterOrFail(
          (available) => available.includes(external),
          () => ({ error: "external_agent_unavailable" }) as const,
        ),
      );

    /** Closes a stopped card's decision, or wakes the loop of a closed Plan's board. */
    const followEdit = (session: string, edit: BoardEdit) =>
      Effect.gen(function* () {
        const goalInstanceId = yield* workflows.goalInstanceId(session);
        if (goalInstanceId === null) return;
        // A stopped card's decision is closed, not answered: nobody refused it.
        if (BoardEdit.guards.CancelCard(edit))
          yield* decisions.close(
            DecisionCloseScope.Card({ sessionId: session, goalInstanceId, cardId: edit.cardId }),
            "card_stopped",
          );
        // A closed Plan's board loop stops its cards and itself on its next look; wake it now.
        if (BoardEdit.guards.ClosePlan(edit)) yield* orchestrator.poke(goalInstanceId);
      });

    /** Carries out what a person meant by dragging a card; the board is told it changed. */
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
      create: ({
        payload: { projectId, title, agent, model: asked, permissionMode, worktreePath },
      }) =>
        Effect.gen(function* () {
          yield* Option.match(Option.fromNullishOr(agent), {
            onNone: () => Effect.void,
            onSome: (external) => checkAgent(projectId, external),
          });
          const model = Option.isSome(Option.fromNullishOr(agent))
            ? null
            : yield* Option.match(Option.fromUndefinedOr(asked), {
                // A model the caller names is refused here, before a conversation exists.
                onSome: active.checked,
                // A conversation the app's own model answers starts on the model selected now.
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
            agent ?? null,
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
              ExternalAgentFork: () =>
                Effect.fail({ error: "external_agent_conversation" } as const),
              SessionFolderRejected: () => Effect.fail({ error: "worktree_rejected" } as const),
            },
            (failure) => Effect.die(failure),
          ),
        ),
      decisions: ({ params: { session } }) =>
        sessions.get(session).pipe(
          Effect.andThen(decisions.pending(session)),
          Effect.catchTags({
            SessionNotFound: kanbanRefusal.SessionNotFound,
            KanbanStorageFailed: kanbanRefusal.KanbanStorageFailed,
            WorkflowStorageError: kanbanRefusal.WorkflowStorageError,
            SqlError: kanbanRefusal.SqlError,
            SchemaError: kanbanRefusal.SchemaError,
          }),
        ),
      answerDecision: ({ params: { session, decision }, payload }) =>
        decisions.answer({ ...payload, sessionId: session, requestId: decision }).pipe(
          // The answer moved the card; the board's loop takes it up now instead of at its next look.
          Effect.tap((answered) => orchestrator.poke(answered.goalInstanceId)),
          Effect.catchTags({
            HumanDecisionRefused: kanbanRefusal.HumanDecisionRefused,
            KanbanStorageFailed: kanbanRefusal.KanbanStorageFailed,
            WorkflowStorageError: kanbanRefusal.WorkflowStorageError,
          }),
        ),
      wiki: ({ params: { session } }) =>
        Effect.gen(function* () {
          const { projectId, goalInstanceId } = yield* goalOf(session);
          const view = yield* wiki.readGoalView(projectId, goalInstanceId);
          const overlay = yield* wiki.findOverlay(projectId, goalInstanceId);
          const activeOverlay = yield* wiki.activeOverlay(projectId, goalInstanceId);
          return {
            goalInstanceId,
            overlayStatus: Option.getOrNull(Option.map(overlay, ({ status }) => status)),
            view,
            diff: overlayDiff({ base: yield* wiki.readBase(projectId), effective: view }),
            conflicts: yield* Option.match(activeOverlay, {
              onNone: () => Effect.succeed([]),
              onSome: wiki.detectOverlayConflicts,
            }),
          };
        }).pipe(Effect.catchTags(factoryReadRefusals)),
      changeWiki: ({ params: { session }, payload }) =>
        Effect.gen(function* () {
          const { projectId, goalInstanceId } = yield* goalOf(session);
          yield* WikiCommand.match(payload, {
            ApproveOverlay: () => Effect.asVoid(wiki.approveOverlay(projectId, goalInstanceId)),
            ReopenOverlay: () => wiki.reopenOverlay(goalInstanceId),
          });
          const overlay = yield* wiki.findOverlay(projectId, goalInstanceId);
          yield* events.publishSession(session, "run-state");
          // An active board looks again now: the lock decides whether its Goal may merge.
          yield* orchestrator.poke(goalInstanceId);
          return { overlayStatus: Option.getOrNull(Option.map(overlay, ({ status }) => status)) };
        }).pipe(
          Effect.catchTags({
            ...factoryReadRefusals,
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
          const questions = yield* goalQuestions.listQuestions(projectId, goalInstanceId);
          return {
            goalInstanceId,
            questions,
            reconcilingCount: Arr.countBy(
              questions,
              (question) => question.answer?.resolution === "reconciling",
            ),
            bundles: questionBundles(questions),
            allCopyText: allCopyText(questions),
          };
        }).pipe(Effect.catchTags(factoryReadRefusals)),
      answerQuestion: ({ params: { session, question }, payload }) =>
        actions.answerQuestion({ ...payload, sessionId: session, questionId: question }).pipe(
          Effect.tap(() => events.publishSession(session, "run-state")),
          Effect.catchTags({
            WorkflowStorageError: kanbanRefusal.WorkflowStorageError,
            SqlError: kanbanRefusal.SqlError,
            QuestionAnswerRefused: ({ reason }) => Effect.fail({ error: reason }),
            QuestionNotFound: () => Effect.fail({ error: "question_not_found" } as const),
            KanbanStorageFailed: kanbanRefusal.KanbanStorageFailed,
            GoalScheduleStorageFailed: kanbanRefusal.GoalScheduleStorageFailed,
            // Holding the affected cards moves only cards the answer found running.
            BoardEditRefused: Effect.die,
          }),
        ),
      briefing: ({ params: { session } }) =>
        Effect.gen(function* () {
          const { projectId, goalInstanceId } = yield* goalOf(session);
          return yield* preReleaseBriefing(projectId, goalInstanceId);
        }).pipe(
          Effect.provideService(Wiki, wiki),
          Effect.provideService(GoalQuestions, goalQuestions),
          Effect.catchTags(factoryReadRefusals),
        ),
      board: ({ params: { session } }) =>
        sessions.get(session).pipe(
          Effect.andThen(boards.view(session)),
          Effect.catchTags({
            SessionNotFound: kanbanRefusal.SessionNotFound,
            WorkflowStorageError: kanbanRefusal.WorkflowStorageError,
            SqlError: kanbanRefusal.SqlError,
            SchemaError: kanbanRefusal.SchemaError,
          }),
        ),
      editBoard: ({ params: { session }, payload }) =>
        Effect.gen(function* () {
          yield* sessions.get(session);
          const result = yield* workflows.editBoard(session, payload, user);
          yield* Effect.when(
            followEdit(session, payload),
            Effect.succeed(Predicate.isTagged(result, "Applied")),
          );
          yield* events.publishSession(session, "run-state");
          return result;
        }).pipe(
          Effect.catchTags({
            SessionNotFound: kanbanRefusal.SessionNotFound,
            BoardEditRefused: kanbanRefusal.BoardEditRefused,
            PlanDependenciesRejected: kanbanRefusal.PlanDependenciesRejected,
            PlanOutcomesRejected: kanbanRefusal.PlanOutcomesRejected,
            KanbanStorageFailed: kanbanRefusal.KanbanStorageFailed,
            WorkflowStorageError: kanbanRefusal.WorkflowStorageError,
            SqlError: kanbanRefusal.SqlError,
            SchemaError: kanbanRefusal.SchemaError,
          }),
        ),
      kanban: ({ params: { session } }) =>
        sessions.get(session).pipe(
          Effect.andThen(actions.view(session)),
          Effect.map(
            Option.match({
              onNone: () => ({ active: false }) as const,
              onSome: (board) => ({ active: true, ...board }) as const,
            }),
          ),
          Effect.catchTags({
            SessionNotFound: kanbanRefusal.SessionNotFound,
            KanbanStorageFailed: kanbanRefusal.KanbanStorageFailed,
            WorkflowStorageError: kanbanRefusal.WorkflowStorageError,
            GoalScheduleStorageFailed: kanbanRefusal.GoalScheduleStorageFailed,
            SqlError: kanbanRefusal.SqlError,
            SchemaError: kanbanRefusal.SchemaError,
          }),
        ),
      cardFolder: ({ params: { session, card } }) =>
        sessions.get(session).pipe(
          Effect.andThen(actions.cardFolder(session, card)),
          Effect.map(Option.getOrNull),
          Effect.catchTags({
            SessionNotFound: kanbanRefusal.SessionNotFound,
            KanbanStorageFailed: kanbanRefusal.KanbanStorageFailed,
            WorkflowStorageError: kanbanRefusal.WorkflowStorageError,
            SqlError: kanbanRefusal.SqlError,
            SchemaError: kanbanRefusal.SchemaError,
          }),
        ),
      kanbanAction: ({ params: { session }, payload }) =>
        sessions.get(session).pipe(
          Effect.andThen(
            Match.valueTags(payload, {
              Start: () =>
                orchestrator
                  .start(session)
                  .pipe(Effect.tap(() => events.publishSession(session, "run-state"))),
              RestartLoop: () =>
                Effect.as(actions.restartLoop(session), { restarted: true } as const),
              RecheckOutcomes: () =>
                Effect.as(orchestrator.recheckOutcomes(session), { rechecked: true } as const),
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
              Hold: (intent) => applyIntent(session, intent),
              Release: (intent) => applyIntent(session, intent),
              Approve: (intent) => applyIntent(session, intent),
              ChangeRequest: (intent) => applyIntent(session, intent),
              Cancel: (intent) => applyIntent(session, intent),
              // The card lands on another conversation's board, so that board is told too.
              Transfer: (intent) =>
                applyIntent(session, intent).pipe(
                  Effect.tap(() => events.publishSession(intent.toSessionId, "run-state")),
                ),
            }),
          ),
          Effect.catchTags({
            ProjectNotFound: kanbanRefusal.ProjectNotFound,
            SessionNotFound: kanbanRefusal.SessionNotFound,
            BoardEditRefused: kanbanRefusal.BoardEditRefused,
            PlanDependenciesRejected: kanbanRefusal.PlanDependenciesRejected,
            PlanOutcomesRejected: kanbanRefusal.PlanOutcomesRejected,
            KanbanActionRefused: kanbanRefusal.KanbanActionRefused,
            KanbanStartRefused: kanbanRefusal.KanbanStartRefused,
            GoalScheduleRefused: kanbanRefusal.GoalScheduleRefused,
            PersistedQueueItemsFailed: kanbanRefusal.PersistedQueueItemsFailed,
            CardWorktreeFailed: kanbanRefusal.CardWorktreeFailed,
            KanbanStorageFailed: kanbanRefusal.KanbanStorageFailed,
            WorkflowStorageError: kanbanRefusal.WorkflowStorageError,
            GoalScheduleStorageFailed: kanbanRefusal.GoalScheduleStorageFailed,
            SqlError: kanbanRefusal.SqlError,
            SchemaError: kanbanRefusal.SchemaError,
          }),
        ),
      queue: ({ params: { session } }) => refusalsOnly(chat.queued(session)),
      notifications: ({ params: { session } }) => refusalsOnly(chat.waitingNotifications(session)),
      enqueue: ({ params: { session }, payload }) =>
        refusalsOnly(chat.enqueue(session, payload)).pipe(
          Effect.tap(() => events.publishSession(session, "queue")),
        ),
      editQueued: ({ params: { session, message }, payload }) =>
        refusalsOnly(chat.editQueued(session, message, payload)).pipe(
          Effect.tap(() => events.publishSession(session, "queue")),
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
          Effect.tap(() => events.publishSession(session, "relayed-approvals")),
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
            Move: ({ move, stageOnly }) =>
              chat
                .moveWorkflow(session, move, stageOnly)
                .pipe(Effect.tap(() => events.publishSession(session, "run-state"))),
            Control: ({ workflowAction }) =>
              chat
                .controlWorkflow(session, workflowAction)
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
      discardInterrupts: ({ params: { session } }) => refusalsOnly(chat.discardInterrupts(session)),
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
          const initiatorChatRouteId = yield* refusalsOnly(chat.imageOrigin(session));
          // The paid request stops when the page goes away and the handler is interrupted.
          const signal = yield* Effect.abortSignal;
          const asset = yield* workflow.generate({ ...payload, initiatorChatRouteId, signal });
          yield* chat.recordImage(session, { prompt: payload.prompt, asset });
          return {
            ...asset,
            url: `/api/attachments/${encodeURIComponent(asset.attachment.id)}`,
            file: attachments.pathOf(asset.attachment),
          };
        }).pipe(Effect.scoped, Effect.catchTags(imageGenerationRefusals)),
    });
  }),
);
