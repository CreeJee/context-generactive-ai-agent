import {
  Array as Arr,
  Effect,
  FiberSet,
  FileSystem,
  Layer,
  Match,
  MutableHashMap,
  Option,
  Predicate,
  Result,
  Schema,
  Struct,
} from "effect";
import { identity } from "effect/Function";
import { HttpRouter, HttpServer } from "effect/http";
import { HttpApi, HttpApiBuilder } from "effect/http-api";
import { AuthConnectionState } from "../../src/providers/contracts.ts";
import { AgentChat } from "../../src/agent/chat.ts";
import { EngineApi } from "../../src/api/engine-api.ts";
import { JsonTaggedUnion } from "../../src/json-tagged-union.ts";
import { CompatibleEndpointsView } from "../../src/providers/compatible-endpoint-settings.ts";
import { EventsGroup } from "../../src/api/engine-api/events.ts";
import {
  ProjectBoardCommand,
  ProjectMemoryBatchCommand,
  ProjectMemoryBatchesView,
  ProjectSettings,
} from "../../src/api/engine-api/projects.ts";
import {
  DecisionAnswerInput,
  DisabledSkills,
  EditorMcpServersRequest,
  ForkSession,
  RunningBoardCommand,
} from "../../src/api/engine-api/sessions.ts";
import { NoStore } from "../../src/api/no-store.ts";
import { ChangeEvents } from "../../src/events/changes.ts";
import { McpServers } from "../../src/mcp/servers.ts";
import { ChatApi, SameSite } from "../../src/api/chat-api.ts";
import { ChatApiHandlers } from "../../src/api/chat-api-live.ts";
import { PermissionMode } from "../../src/projects/contracts.ts";
import { Projects, ProjectNotFound } from "../../src/projects/projects.ts";
import { ActiveProvider } from "../../src/providers/active-provider.ts";
import { ModelSelection } from "../../src/providers/contracts.ts";
import { ProviderRegistry } from "../../src/providers/registry.ts";
import {
  QueuedMessageEditRequest,
  QueuedMessageRequest,
} from "../../src/queued-messages/queue-state.ts";
import { SessionForks } from "../../src/sessions/fork.ts";
import { Sessions } from "../../src/sessions/sessions.ts";
import { ProjectSkills } from "../../src/skills/project-skills.ts";
import { BoardIntentRefused, BoardEdits } from "../../src/goal-board/board-edits.ts";
import { GoalExecutionOrder } from "../../src/goal-board/goal-execution-order.ts";
import {
  GoalMergeSettingsStore,
  type GoalMergeSettingsRefused,
} from "../../src/goal-board/goal-merge-settings.ts";
import {
  type DeveloperDecisionRefused,
  DeveloperDecisions,
} from "../../src/goal-board/developer-decision.ts";
import {
  GoalOrchestration,
  type BoardStartRefused,
} from "../../src/goal-board/goal-orchestration.ts";
import { GoalScheduler } from "../../src/goal-board/goal-scheduler.ts";
import { Boards } from "../../src/goals/board.ts";
import { BoardEditRefused } from "../../src/goals/board-edit-rules.ts";
import { BoardAuthor } from "../../src/goals/goal-task.ts";
import {
  BoardEdit,
  BoardIntent,
  GoalAction,
  GoalApproval,
  GoalPhaseMove,
} from "../../src/goals/contracts.ts";
import { GoalStates } from "../../src/goals/goal-state.ts";
import { Wiki } from "../../src/wiki/wiki.ts";
import { DomainQuestions } from "../../src/questions/questions.ts";
import { ProjectMemoryBatches } from "../../src/memory/memory-batches.ts";
import { allCopyText, domainQuestionBundles } from "../../src/questions/markdown.ts";
import { goalMergeBriefing, wikiDiff } from "../../src/goal-board/goal-merge-briefing.ts";
import { QuestionAnswerRequest, WikiCommand } from "../../src/api/engine-api/sessions.ts";
import { sdk } from "./agent-env.ts";

const SessionRequest = Schema.Struct({
  projectId: Schema.String,
  title: Schema.optional(Schema.NullOr(Schema.String)),
  model: Schema.optional(ModelSelection),
  permissionMode: Schema.optional(PermissionMode),
  worktreePath: Schema.optional(Schema.String),
});
const ApprovalRequest = Schema.Struct({ approved: Schema.Boolean });
/** The session changes the bridge asks for, as the engine's `SessionChange` reads them. */
const SessionChangeRequest = JsonTaggedUnion({
  Rename: { title: Schema.NullOr(Schema.NonEmptyString) },
  Archive: { archived: Schema.Boolean },
  Move: {
    move: GoalPhaseMove,
    approval: Schema.optionalKey(GoalApproval),
    stageOnly: Schema.optionalKey(Schema.Boolean),
  },
  Control: { goalAction: GoalAction },
});

/** The chat API's paths: a session's runs, a run's events and the session's messages. */
const chatApiPath = /^\/api\/sessions\/[^/]+\/(?:runs|messages)(?:\/|$)/;

// The engine checks the request's Origin; these requests come from the bridge itself.
const sameSite = Layer.succeed(SameSite, (httpEffect) => httpEffect);

/** The chat API's web handler on the open agent, as the engine's routes serve it. */
const chatApiHandler = Effect.gen(function* () {
  const agent = yield* Effect.context<AgentChat>();
  return yield* Effect.acquireRelease(
    Effect.sync(() =>
      HttpRouter.toWebHandler(
        HttpApiBuilder.layer(ChatApi).pipe(
          Layer.provide(ChatApiHandlers),
          Layer.provide(sameSite),
          Layer.provide(Layer.succeedContext(agent)),
          Layer.provide(HttpServer.layerServices),
        ),
        { disableLogger: true },
      ),
    ),
    ({ dispose }) => Effect.promise(dispose),
  );
});

/** The engine's change streams (`/api/events`, a project's and a session's). */
const eventsPath = /^\/api\/(?:(?:projects|sessions)\/[^/]+\/)?events$/;

class EventsApi extends HttpApi.make("events-test").add(EventsGroup) {}

/** The engine's change streams as its events handlers serve them, from the open agent's events. */
const eventsHandler = Effect.gen(function* () {
  const events = yield* ChangeEvents;
  return yield* Effect.acquireRelease(
    Effect.sync(() =>
      HttpRouter.toWebHandler(
        HttpApiBuilder.layer(EventsApi).pipe(
          Layer.provide(
            HttpApiBuilder.group(EventsApi, "events", (handlers) =>
              handlers.handleAll({
                all: () => events.allStream,
                project: ({ params }) => events.projectStream(params.project),
                session: ({ params }) => events.sessionStream(params.session),
              }),
            ),
          ),
          Layer.provide(Layer.succeed(NoStore, identity)),
          Layer.provide(HttpServer.layerServices),
        ),
        { disableLogger: true },
      ),
    ),
    ({ dispose }) => Effect.promise(dispose),
  );
});

/** What an engine API endpoint declares it answers: its value, and its refusals with their statuses. */
interface EndpointAnswers {
  readonly success: Schema.Top;
  readonly refusals: ReadonlyArray<readonly [status: number, refusal: Schema.Top]>;
}
/** By method and path. */
const endpointAnswers = MutableHashMap.empty<string, EndpointAnswers>();
HttpApi.reflect(EngineApi, {
  onGroup: () => {},
  onEndpoint: ({ endpoint, successes, errors }) => {
    const schemas = [...successes.values()].flat();
    MutableHashMap.set(endpointAnswers, `${endpoint.method} ${endpoint.path}`, {
      success: schemas.length === 1 ? schemas[0] : Schema.Union(schemas),
      refusals: [...errors].flatMap(([status, refusals]) =>
        refusals.map((refusal) => [status, refusal] as const),
      ),
    });
  },
});
const answersOf = (endpoint: string) =>
  MutableHashMap.get(endpointAnswers, endpoint).pipe(Effect.fromOption, Effect.orDie);
/** A value encoded as the engine API's endpoint `endpoint` (method and path) encodes its answer. */
const encodedAt =
  (endpoint: string) =>
  <A>(value: A) =>
    Effect.flatMap(answersOf(endpoint), ({ success }) =>
      // SAFETY: the engine API's answers need no services to encode.
      Schema.encodeUnknownEffect(success as Schema.Codec<unknown, unknown>)(value).pipe(
        Effect.orDie,
      ),
    );
/**
 * An answer as the engine API's handler at `endpoint` gives it: the encoded value, or the refusal with
 * the status the endpoint declares for it. Any other failure fails the request.
 */
const answeredAt = <A, E extends { readonly error: string } | { readonly _tag: string }, R>(
  endpoint: string,
  effect: Effect.Effect<A, E, R>,
) =>
  Effect.flatMap(effect, encodedAt(endpoint)).pipe(
    Effect.map((value) => Response.json(value)),
    Effect.catch((failure) =>
      Predicate.hasProperty(failure, "error")
        ? Effect.flatMap(answersOf(endpoint), ({ refusals }) =>
            Arr.findFirst(refusals, ([, refusal]) => Schema.is(refusal)(failure)).pipe(
              Option.match({
                onNone: () => Effect.die(failure),
                onSome: ([status]) => Effect.succeed(Response.json(failure, { status })),
              }),
            ),
          )
        : Effect.die(failure),
    ),
  );
/** An answer as the engine API's endpoint encodes it. */
const jsonAt = <A>(endpoint: string, value: A, init?: ResponseInit) =>
  Effect.map(encodedAt(endpoint)(value), (encoded) => Response.json(encoded, init));

/** The conversation's project and Goal, refused as the engine refuses them. */
const goalOf = Effect.fnUntraced(function* (sessionId: string) {
  const { projectId } = yield* Effect.flatMap(Sessions, (sessions) => sessions.get(sessionId)).pipe(
    Effect.catchTag("SessionNotFound", () => Effect.fail({ error: "session_not_found" } as const)),
  );
  const goalInstanceId = yield* (yield* GoalStates).goalInstanceId(sessionId);
  if (goalInstanceId === null) return yield* Effect.fail({ error: "goal_missing" } as const);
  return { projectId, goalInstanceId };
});

/** A board edit refused as the engine answers it: the reason is the code. */
const editRefusals = {
  BoardEditRefused: ({ reason }: BoardEditRefused) => Effect.fail({ error: reason }),
  PlanDependenciesRejected: () => Effect.fail({ error: "plan_dependencies_rejected" }),
  PlanExpectedResultsRejected: () => Effect.fail({ error: "plan_expected_results_rejected" }),
};

/** A dragged Goal task's intent or a board command refused as the engine answers it. */
const intentRefusals = {
  ...editRefusals,
  BoardIntentRefused: ({ reason }: BoardIntentRefused) => Effect.fail({ error: reason }),
  BoardStartRefused: ({ reason }: BoardStartRefused) => Effect.fail({ error: reason }),
  GoalMergeSettingsRefused: ({ reason }: GoalMergeSettingsRefused) =>
    Effect.fail({ error: reason === "invalid_branch" ? "invalid_board_settings" : reason }),
};

/** What the board's running-board endpoint takes: a board command or a dragged Goal task's intent. */
const RunningBoardRequest = Schema.Union([RunningBoardCommand, BoardIntent]);

const route = Effect.fnUntraced(function* (
  chatApi: (request: Request) => Promise<Response>,
  eventsApi: (request: Request) => Promise<Response>,
  request: Request,
) {
  const url = new URL(request.url);
  const path = url.pathname;
  const body = sdk(() => request.text()).pipe(
    Effect.flatMap((text) =>
      Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown))(text || "{}"),
    ),
  );
  if (chatApiPath.test(path)) return yield* sdk(() => chatApi(request));
  if (eventsPath.test(path)) return yield* sdk(() => eventsApi(request));
  const chat = yield* AgentChat;
  const events = yield* ChangeEvents;

  if (path === "/api/auth") {
    const registry = yield* ProviderRegistry;
    const requested = url.searchParams.get("provider");
    // Without `provider` the engine answers for its current provider, as the bridge asks.
    const provider =
      registry.providers.find((candidate) => candidate === requested) ??
      (yield* (yield* ActiveProvider).provider);
    const configured = yield* registry.get(provider);
    const state = yield* configured.auth.status;
    return yield* jsonAt(
      "GET /api/auth",
      AuthConnectionState.$is("pending")(state)
        ? { ...Struct.omit(state, ["authorizationUrl"]), authUrl: state.authorizationUrl }
        : state,
    );
  }
  if (path === "/api/models") {
    const registry = yield* ProviderRegistry;
    const requested = url.searchParams.get("provider");
    const provider = registry.providers.find((candidate) => candidate === requested);
    // As the engine does: a provider it has no configuration for is unavailable.
    if (provider === undefined)
      return Response.json({ error: "provider_unavailable" }, { status: 404 });
    const { models } = yield* registry.get(provider);
    return Response.json({ models: yield* models.list, selected: yield* models.selected });
  }
  // The test app has no compatible endpoint registered.
  if (path === "/api/accounts")
    return yield* jsonAt("GET /api/accounts", CompatibleEndpointsView.make({ accounts: [] }));
  if (path === "/api/version") return Response.json({ release: "9.9.9-test" });
  const projectBoards = /^\/api\/projects\/([^/]+)\/boards$/.exec(path);
  if (projectBoards !== null)
    return yield* answeredAt(
      "GET /api/projects/:project/boards",
      Effect.flatMap(Boards, (boards) => boards.list(projectBoards[1] ?? "")),
    );
  const projectMemoryBatches = /^\/api\/projects\/([^/]+)\/memory-batches$/.exec(path);
  if (projectMemoryBatches !== null && request.method === "GET") {
    const projectId = decodeURIComponent(projectMemoryBatches[1] ?? "");
    return yield* Effect.flatMap(ProjectMemoryBatches, (jobs) => jobs.status(projectId)).pipe(
      Effect.flatMap((view) => Schema.encodeEffect(ProjectMemoryBatchesView)(view)),
      Effect.map((encoded) => Response.json(encoded)),
    );
  }
  if (projectMemoryBatches !== null && request.method === "POST") {
    const projectId = decodeURIComponent(projectMemoryBatches[1] ?? "");
    const command = yield* Schema.decodeUnknownEffect(ProjectMemoryBatchCommand)(yield* body);
    return yield* Effect.flatMap(ProjectMemoryBatches, (jobs) =>
      ProjectMemoryBatchCommand.match(command, {
        start_tracking: ({ retryFailed }) => jobs.startTracking(projectId, { retryFailed }),
        stop_tracking: () => jobs.stopTracking(projectId),
        start_wiki_drafting: () => jobs.startWikiDrafting(projectId),
        stop_wiki_drafting: () => jobs.stopWikiDrafting(projectId),
        approve_wiki_proposal: ({ proposalId }) => jobs.approveWikiProposal(projectId, proposalId),
        discard_wiki_proposal: ({ proposalId }) => jobs.discardWikiProposal(projectId, proposalId),
      }),
    ).pipe(
      Effect.flatMap((view) => Schema.encodeEffect(ProjectMemoryBatchesView)(view)),
      Effect.map((encoded) => Response.json(encoded)),
    );
  }
  const projectBoardSettings = /^\/api\/projects\/([^/]+)\/board-settings$/.exec(path);
  if (projectBoardSettings !== null && request.method === "GET") {
    const projectId = projectBoardSettings[1] ?? "";
    const mergeSettingsStore = yield* GoalMergeSettingsStore;
    const goalExecutionOrder = yield* GoalExecutionOrder;
    return yield* answeredAt(
      "GET /api/projects/:project/board-settings",
      Effect.all(
        {
          protectedBranches: mergeSettingsStore.protectedBranches(projectId),
          goalExecutionOrder: goalExecutionOrder.goals(projectId),
        },
        { concurrency: 1 },
      ).pipe(
        Effect.catchTag("GoalMergeSettingsStorageFailed", () =>
          Effect.fail({ error: "goal_merge_settings_storage_failed" } as const),
        ),
      ),
    );
  }
  if (projectBoardSettings !== null && request.method === "POST") {
    const projectId = projectBoardSettings[1] ?? "";
    const command = yield* Schema.decodeUnknownEffect(ProjectBoardCommand)(yield* body);
    const mergeSettingsStore = yield* GoalMergeSettingsStore;
    const goalExecutionOrder = yield* GoalExecutionOrder;
    return yield* answeredAt(
      "POST /api/projects/:project/board-settings",
      Match.value(command).pipe(
        Match.tag("SetProtectedBranches", ({ protectedBranches }) =>
          mergeSettingsStore.setProtectedBranches(projectId, protectedBranches),
        ),
        Match.tag("MoveGoal", ({ sessionId, before }) =>
          Effect.gen(function* () {
            const sessions = yield* Sessions;
            yield* sessions.get(sessionId);
            yield* Effect.transposeOption(Option.map(Option.fromNullOr(before), sessions.get));
            yield* (yield* GoalScheduler).moveGoal(projectId, sessionId, before);
            yield* events.publishProject(projectId, "sessions");
          }),
        ),
        Match.exhaustive,
        Effect.andThen(
          Effect.all(
            {
              protectedBranches: mergeSettingsStore.protectedBranches(projectId),
              goalExecutionOrder: goalExecutionOrder.goals(projectId),
            },
            { concurrency: 1 },
          ),
        ),
        Effect.catchTags({
          SessionNotFound: () => Effect.fail({ error: "session_not_found" } as const),
          GoalMergeSettingsStorageFailed: () =>
            Effect.fail({ error: "goal_merge_settings_storage_failed" } as const),
        }),
      ),
    );
  }
  const projectUpdate = /^\/api\/projects\/([^/]+)$/.exec(path);
  if (projectUpdate !== null && request.method === "POST") {
    const projectId = projectUpdate[1] ?? "";
    const settings = yield* Schema.decodeUnknownEffect(ProjectSettings)(yield* body);
    const projects = yield* Projects;
    return yield* answeredAt(
      "POST /api/projects/:project",
      projects.get(projectId).pipe(
        Effect.andThen(
          Effect.gen(function* () {
            yield* Effect.transposeOption(
              Option.map(
                Option.fromUndefinedOr(settings.crossProjectMemorySearchExcluded),
                (excluded) => projects.setCrossProjectMemorySearchExcluded(projectId, excluded),
              ),
            );
            yield* Effect.transposeOption(
              Option.map(Option.fromUndefinedOr(settings.permissionMode), (mode) =>
                projects.setPermissionMode(projectId, mode),
              ),
            );
            yield* Effect.transposeOption(
              Option.map(Option.fromUndefinedOr(settings.hidden), (hide) =>
                projects.setHidden(projectId, hide),
              ),
            );
            yield* events.publishGlobal("projects");
            return yield* projects.get(projectId);
          }),
        ),
        Effect.catchIf(
          Schema.is(ProjectNotFound),
          () => Effect.fail({ error: "project_not_found" } as const),
          Effect.die,
        ),
      ),
    );
  }
  if (path === "/api/projects" && request.method === "POST") {
    const { root } = yield* Schema.decodeUnknownEffect(
      Schema.Struct({ root: Schema.NonEmptyString }),
    )(yield* body);
    return yield* (yield* Projects).add(root).pipe(
      Effect.map((project) => Response.json(project, { status: 201 })),
      Effect.catchTag("ProjectRootRejected", ({ reason }) =>
        Effect.succeed(Response.json({ error: "project_rejected", reason }, { status: 422 })),
      ),
    );
  }
  if (path === "/api/projects") {
    const projects = yield* Projects;
    const fs = yield* FileSystem.FileSystem;
    const all =
      url.searchParams.get("hidden") === "1"
        ? (yield* projects.listAll).filter((project) => project.hiddenAt !== null)
        : yield* projects.list;
    const listed = yield* Effect.forEach(
      all,
      (project) =>
        fs.exists(project.root).pipe(
          Effect.orElseSucceed(() => true),
          Effect.map((exists) => ({ ...project, folderMissing: !exists })),
        ),
      { concurrency: 8 },
    );
    return Response.json(listed);
  }
  if (path === "/api/sessions" && request.method === "POST") {
    const { projectId, title, model, permissionMode, worktreePath } =
      yield* Schema.decodeUnknownEffect(SessionRequest)(yield* body);
    // As the engine does: a model its provider does not list is refused before anything is created.
    const checked = yield* Effect.transposeOption(
      Option.map(Option.fromUndefinedOr(model), (yield* ActiveProvider).checked),
    ).pipe(Effect.result);
    if (Result.isFailure(checked))
      return Response.json({ error: "model_unavailable" }, { status: 404 });
    return yield* Effect.map(
      (yield* Sessions).create(
        projectId,
        title,
        Option.getOrNull(checked.success),
        permissionMode ?? null,
        worktreePath ?? null,
      ),
      (created) => Response.json(created, { status: 201 }),
    ).pipe(
      Effect.catchTag("SessionFolderRejected", () =>
        Effect.succeed(Response.json({ error: "worktree_rejected" }, { status: 422 })),
      ),
    );
  }
  if (path === "/api/sessions")
    return Response.json(yield* (yield* Sessions).list(url.searchParams.get("project") ?? ""));
  const session =
    /^\/api\/sessions\/([^/]+)(?:\/(cancel|approvals|model|permission-mode|mcp-servers|skills|disabled-skills|compact|fork|queued-messages|board|running-board|decisions|subagents|wiki|questions|briefing)(?:\/([^/]+))?)?$/.exec(
      path,
    );
  if (session === null) return Response.json({ error: "not_found" }, { status: 404 });
  // The approval or the queued message the path names, below its action.
  const [, sessionId, action, itemId] = session;
  return yield* Match.value(action ?? "").pipe(
    Match.when("", () =>
      Effect.gen(function* () {
        if (request.method === "POST") {
          const change = yield* Schema.decodeUnknownEffect(SessionChangeRequest)(yield* body);
          // As the engine does: a changed name or archive says so on the project's stream, a changed
          // workflow on the session's.
          const listed = <A extends { readonly projectId: string }, E, R>(
            changing: Effect.Effect<A, E, R>,
          ) =>
            Effect.tap(changing, (changed) => events.publishProject(changed.projectId, "sessions"));
          const goalStateChanged = Effect.tap(() => events.publishSession(sessionId, "run-state"));
          return yield* SessionChangeRequest.match(change, {
            Rename: ({ title }) =>
              Effect.flatMap(Sessions, (sessions) => sessions.rename(sessionId, title)).pipe(
                listed,
                Effect.flatMap((renamed) => jsonAt("POST /api/sessions/:session", renamed)),
              ),
            Archive: ({ archived }) =>
              Effect.flatMap(Sessions, (sessions) =>
                sessions.setArchived(sessionId, archived),
              ).pipe(
                listed,
                Effect.flatMap((changed) => jsonAt("POST /api/sessions/:session", changed)),
              ),
            Move: ({ move, stageOnly, approval }) =>
              answeredAt(
                "POST /api/sessions/:session",
                chat.moveGoalPhase(sessionId, move, stageOnly, approval).pipe(goalStateChanged),
              ),
            Control: ({ goalAction }) =>
              answeredAt(
                "POST /api/sessions/:session",
                chat.controlGoalRun(sessionId, goalAction).pipe(goalStateChanged),
              ),
          });
        }
        return yield* answeredAt("GET /api/sessions/:session", chat.status(sessionId));
      }),
    ),
    Match.when("model", () =>
      Effect.gen(function* () {
        const { model } = yield* Schema.decodeUnknownEffect(
          Schema.Struct({ model: Schema.NullOr(ModelSelection) }),
        )(yield* body);
        return Response.json(yield* (yield* Sessions).setModel(sessionId, model));
      }),
    ),
    Match.when("permission-mode", () =>
      Effect.gen(function* () {
        const { mode } = yield* Schema.decodeUnknownEffect(
          Schema.Struct({ mode: Schema.NullOr(PermissionMode) }),
        )(yield* body);
        return Response.json(yield* (yield* Sessions).setPermissionMode(sessionId, mode));
      }),
    ),
    Match.when("mcp-servers", () =>
      Effect.gen(function* () {
        const { servers } = yield* Schema.decodeUnknownEffect(EditorMcpServersRequest)(yield* body);
        // As the engine does: only a conversation that exists gets servers.
        return yield* Effect.flatMap(Sessions, (sessions) => sessions.get(sessionId)).pipe(
          Effect.andThen(
            Effect.flatMap(McpServers, (mcp) => mcp.setEditorServers(sessionId, servers)),
          ),
          Effect.map((kept) => Response.json({ servers: kept })),
          Effect.catchTag("SessionNotFound", () =>
            Effect.succeed(Response.json({ error: "session_not_found" }, { status: 404 })),
          ),
        );
      }),
    ),
    Match.when("skills", () =>
      // As the engine does: the catalog a run of the conversation reads, in its folder.
      answeredAt(
        "GET /api/sessions/:session/skills",
        Effect.gen(function* () {
          const sessions = yield* Sessions;
          const found = yield* sessions.get(sessionId);
          const project = yield* sessions.projectForRun(
            yield* (yield* Projects).get(found.projectId),
            found,
          );
          return yield* (yield* ProjectSkills).catalog(project, sessionId);
        }).pipe(
          Effect.catchTag(
            "SessionNotFound",
            () => Effect.fail({ error: "session_not_found" }),
            (failure) => Effect.die(failure),
          ),
        ),
      ),
    ),
    Match.when("disabled-skills", () =>
      Effect.gen(function* () {
        const { names } = yield* Schema.decodeUnknownEffect(DisabledSkills)(yield* body);
        return yield* Effect.map(
          (yield* ProjectSkills).setDisabled(sessionId, names),
          Option.match({
            onNone: () => Response.json({ error: "session_not_found" }, { status: 404 }),
            onSome: (kept) => Response.json({ names: kept }),
          }),
        );
      }),
    ),
    Match.when("compact", () =>
      answeredAt("POST /api/sessions/:session/compact", chat.compact(sessionId)),
    ),
    Match.when("fork", () =>
      Effect.gen(function* () {
        const forking = yield* Schema.decodeUnknownEffect(ForkSession)(yield* body);
        // As the engine does: the new conversation is listed on the project's stream.
        const refused = (error: string, status: number) => () =>
          Effect.succeed(Response.json({ error }, { status }));
        return yield* Effect.flatMap(SessionForks, (forks) => forks.fork(sessionId, forking)).pipe(
          Effect.tap((forked) => events.publishProject(forked.projectId, "sessions")),
          Effect.map((forked) => Response.json(forked, { status: 201 })),
          Effect.catchTags({
            SessionNotFound: refused("session_not_found", 404),
            ForkPointNotFound: refused("fork_point_missing", 404),
            SessionFolderRejected: refused("worktree_rejected", 422),
          }),
        );
      }),
    ),
    Match.when("board", () =>
      Effect.gen(function* () {
        // As the engine does: a person's change, refused with the reason as the code.
        if (request.method !== "POST")
          return yield* answeredAt(
            "GET /api/sessions/:session/board",
            Effect.flatMap(Boards, (boards) => boards.view(sessionId)),
          );
        const edit = yield* Schema.decodeUnknownEffect(BoardEdit)(yield* body);
        return yield* answeredAt(
          "POST /api/sessions/:session/board",
          Effect.flatMap(GoalStates, (goalStates) =>
            goalStates.editBoard(sessionId, edit, BoardAuthor.cases.User.make({})),
          ).pipe(
            Effect.catchTags(editRefusals),
            Effect.tap(() => events.publishSession(sessionId, "run-state")),
          ),
        );
      }),
    ),
    Match.when("running-board", () =>
      Effect.gen(function* () {
        const boardEdits = yield* BoardEdits;
        if (request.method !== "POST")
          return yield* answeredAt(
            "GET /api/sessions/:session/running-board",
            Effect.map(
              boardEdits.view(sessionId),
              Option.match({
                onNone: () => ({ active: false as const }),
                onSome: (board) => ({ active: true as const, ...board }),
              }),
            ),
          );
        const goalOrchestration = yield* GoalOrchestration;
        const changed = Effect.tap(() => events.publishSession(sessionId, "run-state"));
        const intent = (sent: BoardIntent) =>
          boardEdits.applyIntent(sessionId, sent, BoardAuthor.cases.User.make({})).pipe(changed);
        // As the engine does: a board command, or a dragged Goal task's intent.
        const runningBoardRequest = yield* Schema.decodeUnknownEffect(RunningBoardRequest)(
          yield* body,
        );
        return yield* answeredAt(
          "POST /api/sessions/:session/running-board",
          Match.valueTags(runningBoardRequest, {
            Start: ({ approval }) =>
              goalOrchestration.start(sessionId, approval ?? null).pipe(changed),
            RestartOrchestration: () =>
              Effect.as(boardEdits.restartOrchestration(sessionId), { restarted: true } as const),
            RetryVerification: () =>
              Effect.as(goalOrchestration.retryVerification(sessionId), {
                rerun: true,
              } as const),
            SetDependencies: ({ dependsOn }) =>
              boardEdits.setDependencies(sessionId, dependsOn).pipe(
                changed,
                Effect.map((saved) => ({ dependsOn: saved })),
              ),
            Retarget: () => boardEdits.retarget(sessionId).pipe(changed),
            Reorder: intent,
            Requeue: intent,
            Suspend: intent,
            Resume: intent,
            Approve: intent,
            ChangeRequest: intent,
            Cancel: intent,
            Transfer: (sent) =>
              intent(sent).pipe(
                Effect.tap(() => events.publishSession(sent.toSessionId, "run-state")),
              ),
          }).pipe(Effect.catchTags(intentRefusals)),
        );
      }),
    ),
    Match.when("decisions", () =>
      Effect.gen(function* () {
        const decisions = yield* DeveloperDecisions;
        if (itemId === undefined)
          return yield* answeredAt(
            "GET /api/sessions/:session/decisions",
            decisions.pending(sessionId),
          );
        // As the engine does: the answer moves the Goal task, and Goal orchestration looks now.
        const input = yield* Schema.decodeUnknownEffect(DecisionAnswerInput)(yield* body);
        return yield* answeredAt(
          "POST /api/sessions/:session/decisions/:decision",
          decisions.answer({ ...input, sessionId: sessionId, requestId: itemId }).pipe(
            Effect.tap((done) =>
              Effect.flatMap(GoalOrchestration, (goalOrchestration) =>
                goalOrchestration.poke(done.goalInstanceId),
              ),
            ),
            Effect.catchTag("DeveloperDecisionRefused", ({ reason }: DeveloperDecisionRefused) =>
              Effect.fail({ error: reason }),
            ),
          ),
        );
      }),
    ),
    Match.when("wiki", () =>
      Effect.gen(function* () {
        const wiki = yield* Wiki;
        if (request.method !== "POST")
          return yield* answeredAt(
            "GET /api/sessions/:session/wiki",
            Effect.gen(function* () {
              const { projectId, goalInstanceId } = yield* goalOf(sessionId);
              const overlay = yield* wiki.findOverlay(projectId, goalInstanceId);
              return {
                goalInstanceId,
                overlayStatus: Option.getOrNull(Option.map(overlay, ({ status }) => status)),
                specVersion: yield* wiki.specVersion(projectId, goalInstanceId),
                view: yield* wiki.readGoalView(projectId, goalInstanceId),
                diff: wikiDiff(yield* wiki.readOverlayChanges(projectId, goalInstanceId)),
                conflicts: yield* wiki.detectOverlayConflicts(projectId, goalInstanceId),
              };
            }),
          );
        // As the engine does: the lock changes, the session hears it, and the board looks again.
        const command = yield* Schema.decodeUnknownEffect(WikiCommand)(yield* body);
        return yield* answeredAt(
          "POST /api/sessions/:session/wiki",
          Effect.gen(function* () {
            const { projectId, goalInstanceId } = yield* goalOf(sessionId);
            yield* wiki.changeSpec(
              projectId,
              goalInstanceId,
              command.approval,
              WikiCommand.guards.ApproveOverlay(command) ? "approve" : "reopen",
            );
            const overlay = yield* wiki.findOverlay(projectId, goalInstanceId);
            yield* events.publishSession(sessionId, "run-state");
            yield* (yield* GoalOrchestration).poke(goalInstanceId);
            return { overlayStatus: Option.getOrNull(Option.map(overlay, ({ status }) => status)) };
          }).pipe(
            Effect.catchTags({
              SpecChanged: () => Effect.fail({ error: "spec_changed" } as const),
              OverlayEmpty: () => Effect.fail({ error: "spec_empty" }),
              DomainLayerImpure: ({ field, matched }) =>
                Effect.fail({ error: "domain_impure", reason: `${field}: ${matched}` }),
              OverlayNotActive: () => Effect.fail({ error: "overlay_not_active" }),
            }),
          ),
        );
      }),
    ),
    Match.when("questions", () =>
      Effect.gen(function* () {
        const questions = yield* DomainQuestions;
        if (itemId === undefined)
          return yield* answeredAt(
            "GET /api/sessions/:session/questions",
            Effect.gen(function* () {
              const { projectId, goalInstanceId } = yield* goalOf(sessionId);
              const found = yield* questions.listQuestions(projectId, goalInstanceId);
              return {
                goalInstanceId,
                specVersion: yield* (yield* Wiki).specVersion(projectId, goalInstanceId),
                questions: found,
                reconcilingCount: Arr.countBy(
                  found,
                  (question) => question.answer?.resolution === "reconciling",
                ),
                bundles: domainQuestionBundles(found),
                allCopyText: allCopyText(found),
              };
            }),
          );
        // As the engine does: the answer is taken in as 4-A says and the session hears it.
        const answer = yield* Schema.decodeUnknownEffect(QuestionAnswerRequest)(yield* body);
        return yield* answeredAt(
          "POST /api/sessions/:session/questions/:question",
          (yield* BoardEdits)
            .answerQuestion({ ...answer, sessionId: sessionId, questionId: itemId })
            .pipe(
              Effect.tap(() => events.publishSession(sessionId, "run-state")),
              Effect.catchTags({
                QuestionAnswerRefused: ({ reason }) => Effect.fail({ error: reason }),
                QuestionNotFound: () => Effect.fail({ error: "question_not_found" }),
              }),
            ),
        );
      }),
    ),
    Match.when("briefing", () =>
      answeredAt(
        "GET /api/sessions/:session/briefing",
        Effect.flatMap(goalOf(sessionId), ({ projectId, goalInstanceId }) =>
          goalMergeBriefing(projectId, goalInstanceId),
        ),
      ),
    ),
    Match.when("queued-messages", () =>
      Effect.gen(function* () {
        // A queued message's own path edits it, as the page removes or confirms one.
        if (itemId !== undefined)
          return yield* answeredAt(
            "POST /api/sessions/:session/queued-messages/:message",
            Effect.flatMap(
              Schema.decodeUnknownEffect(QueuedMessageEditRequest)(yield* body),
              (edit) => chat.editQueuedMessage(sessionId, itemId, edit),
            ),
          );
        return request.method === "POST"
          ? yield* answeredAt(
              "POST /api/sessions/:session/queued-messages",
              Effect.flatMap(
                Schema.decodeUnknownEffect(QueuedMessageRequest)(yield* body),
                (queued) => chat.addQueuedMessage(sessionId, queued),
              ),
            )
          : yield* answeredAt(
              "GET /api/sessions/:session/queued-messages",
              chat.queuedMessages(sessionId),
            );
      }),
    ),
    Match.when("cancel", () =>
      answeredAt("POST /api/sessions/:session/cancel", chat.cancel(sessionId)),
    ),
    Match.when("subagents", () =>
      itemId === "status"
        ? answeredAt(
            "GET /api/sessions/:session/subagents/status",
            chat.subagentStatuses(sessionId, undefined),
          )
        : Effect.succeed(Response.json({ error: "not_found" }, { status: 404 })),
    ),
    Match.when("approvals", () =>
      Effect.gen(function* () {
        if (itemId === undefined)
          return yield* answeredAt(
            "GET /api/sessions/:session/approvals",
            chat.approvals(sessionId),
          );
        const { approved } = yield* Schema.decodeUnknownEffect(ApprovalRequest)(yield* body);
        return yield* answeredAt(
          "POST /api/sessions/:session/approvals/:approval",
          chat.answerApproval(sessionId, itemId, approved),
        );
      }),
    ),
    Match.orElse(() => Effect.succeed(Response.json({ error: "not_found" }, { status: 404 }))),
  );
});

/**
 * The engine's API routes the ACP bridge calls, served in-process from the open agent, so bridge
 * tests exercise the real handlers without starting the web app. Requests run in fibers owned by
 * the calling test.
 */
export const engineFetch = Effect.gen(function* () {
  const run = yield* FiberSet.makeRuntimePromise<
    | ActiveProvider
    | AgentChat
    | ChangeEvents
    | Boards
    | DeveloperDecisions
    | BoardEdits
    | GoalOrchestration
    | FileSystem.FileSystem
    | GoalExecutionOrder
    | GoalMergeSettingsStore
    | McpServers
    | Projects
    | ProjectMemoryBatches
    | GoalScheduler
    | ProjectSkills
    | ProviderRegistry
    | SessionForks
    | Sessions
    | GoalStates
    | Wiki
    | DomainQuestions
  >();
  const chatApi = yield* chatApiHandler;
  const eventsApi = yield* eventsHandler;
  const fetcher: typeof fetch = (input, init) =>
    run(route(chatApi.handler, eventsApi.handler, new Request(input, init)));
  return fetcher;
});
