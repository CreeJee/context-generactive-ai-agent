import { Effect, FiberSet, Layer, Option, Result, Schema, Struct } from "effect";
import { HttpRouter, HttpServer } from "effect/http";
import { HttpApiBuilder } from "effect/http-api";
import { AuthConnectionState } from "../../src/providers/contracts.ts";
import { AgentChat } from "../../src/agent/chat.ts";
import { appRefusalStatus } from "../../src/api/app-api.ts";
import { EditorMcpServersRequest } from "../../src/api/app-api/sessions.ts";
import { McpServers } from "../../src/mcp/servers.ts";
import { ChatApi, SameSite } from "../../src/api/chat-api.ts";
import { ChatApiHandlers } from "../../src/api/chat-api-live.ts";
import { PermissionMode } from "../../src/projects/contracts.ts";
import { Projects } from "../../src/projects/projects.ts";
import { ActiveProvider } from "../../src/providers/active-provider.ts";
import { ModelSelection } from "../../src/providers/contracts.ts";
import { ProviderRegistry } from "../../src/providers/registry.ts";
import { QueueRequest } from "../../src/queue/queue-state.ts";
import { Sessions } from "../../src/sessions/sessions.ts";
import { WorkflowAction, WorkflowMove } from "../../src/workflow/contracts.ts";
import { sdk } from "./agent-env.ts";

const SessionRequest = Schema.Struct({
  projectId: Schema.String,
  title: Schema.optional(Schema.NullOr(Schema.String)),
  model: Schema.optional(ModelSelection),
  permissionMode: Schema.optional(PermissionMode),
  worktreePath: Schema.optional(Schema.String),
});
const ApprovalRequest = Schema.Struct({ approved: Schema.Boolean });
/** The session changes the bridge asks for, as the app's `SessionChange` reads them. */
const SessionChangeRequest = Schema.TaggedUnion({
  Rename: { title: Schema.NullOr(Schema.NonEmptyString) },
  Archive: { archived: Schema.Boolean },
  Move: { move: WorkflowMove },
  Control: { workflowAction: WorkflowAction },
});

/** The chat API's paths: a session's runs, a run's events and the session's messages. */
const chatApiPath = /^\/api\/sessions\/[^/]+\/(?:runs|messages)(?:\/|$)/;

// The app checks the request's Origin; these requests come from the bridge itself.
const sameSite = Layer.succeed(SameSite, (httpEffect) => httpEffect);

/** The chat API's web handler on the open agent, as the app's routes serve it. */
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

/**
 * An `AgentChat` answer as the app API's handler gives it: the value, or the refusal with its
 * status. Any other failure fails the request.
 */
const answered = <A, R>(
  effect: Effect.Effect<A, { readonly error: string } | { readonly _tag: string }, R>,
) =>
  Effect.map(effect, (value) => Response.json(value)).pipe(
    Effect.catch((failure) =>
      "error" in failure
        ? Effect.succeed(Response.json(failure, { status: appRefusalStatus(failure) }))
        : Effect.die(failure),
    ),
  );

const route = Effect.fnUntraced(function* (
  chatApi: (request: Request) => Promise<Response>,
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
  const chat = yield* AgentChat;

  if (path === "/api/auth") {
    const registry = yield* ProviderRegistry;
    const requested = url.searchParams.get("provider");
    // Without `provider` the app answers for its current provider, as the bridge asks.
    const provider =
      registry.providers.find((candidate) => candidate === requested) ??
      (yield* (yield* ActiveProvider).provider);
    const configured = yield* registry.get(provider);
    const state = yield* configured.auth.status;
    return Response.json(
      AuthConnectionState.$is("pending")(state)
        ? { ...Struct.omit(state, ["authorizationUrl"]), authUrl: state.authorizationUrl }
        : state,
    );
  }
  if (path === "/api/models") {
    const registry = yield* ProviderRegistry;
    const requested = url.searchParams.get("provider");
    const provider = registry.providers.find((candidate) => candidate === requested);
    // As the app does: a provider it has no configuration for is unavailable.
    if (provider === undefined)
      return Response.json({ error: "provider_unavailable" }, { status: 404 });
    const { models } = yield* registry.get(provider);
    return Response.json({ models: yield* models.list, selected: yield* models.selected });
  }
  // The test app has no compatible endpoint registered.
  if (path === "/api/accounts") return Response.json({ _tag: "compatible-endpoint", accounts: [] });
  if (path === "/api/version") return Response.json({ release: "9.9.9-test" });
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
  if (path === "/api/projects") return Response.json(yield* (yield* Projects).list);
  if (path === "/api/sessions" && request.method === "POST") {
    const { projectId, title, model, permissionMode, worktreePath } =
      yield* Schema.decodeUnknownEffect(SessionRequest)(yield* body);
    // As the app does: a model its provider does not list is refused before anything is created.
    const checked = yield* Effect.transposeOption(
      Option.map(Option.fromUndefinedOr(model), (yield* ActiveProvider).checked),
    ).pipe(Effect.result);
    if (Result.isFailure(checked))
      return Response.json({ error: "model_unavailable" }, { status: 404 });
    return yield* Effect.map(
      (yield* Sessions).create(
        projectId,
        title,
        null,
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
    /^\/api\/sessions\/([^/]+)(?:\/(cancel|approvals|model|permission-mode|mcp-servers|compact|queue)(?:\/([^/]+))?)?$/.exec(
      path,
    );
  if (session === null) return Response.json({ error: "not_found" }, { status: 404 });
  const [, sessionId, action, approvalId] = session;
  switch (action) {
    case undefined:
      if (request.method === "POST") {
        const change = yield* Schema.decodeUnknownEffect(SessionChangeRequest)(yield* body);
        return yield* SessionChangeRequest.match(change, {
          Rename: ({ title }) =>
            Effect.map(
              Effect.flatMap(Sessions, (sessions) => sessions.rename(sessionId!, title)),
              (renamed) => Response.json(renamed),
            ),
          Archive: ({ archived }) =>
            Effect.map(
              Effect.flatMap(Sessions, (sessions) => sessions.setArchived(sessionId!, archived)),
              (changed) => Response.json(changed),
            ),
          Move: ({ move }) => answered(chat.moveWorkflow(sessionId!, move)),
          Control: ({ workflowAction }) =>
            answered(chat.controlWorkflow(sessionId!, workflowAction)),
        });
      }
      return yield* answered(chat.status(sessionId!));
    case "model": {
      const { model } = yield* Schema.decodeUnknownEffect(
        Schema.Struct({ model: Schema.NullOr(ModelSelection) }),
      )(yield* body);
      return Response.json(yield* (yield* Sessions).setModel(sessionId!, model));
    }
    case "permission-mode": {
      const { mode } = yield* Schema.decodeUnknownEffect(
        Schema.Struct({ mode: Schema.NullOr(PermissionMode) }),
      )(yield* body);
      return Response.json(yield* (yield* Sessions).setPermissionMode(sessionId!, mode));
    }
    case "mcp-servers": {
      const { servers } = yield* Schema.decodeUnknownEffect(EditorMcpServersRequest)(yield* body);
      // As the app does: only a conversation that exists gets servers.
      return yield* Effect.flatMap(Sessions, (sessions) => sessions.get(sessionId!)).pipe(
        Effect.andThen(
          Effect.flatMap(McpServers, (mcp) => mcp.setEditorServers(sessionId!, servers)),
        ),
        Effect.map((kept) => Response.json({ servers: kept })),
        Effect.catchTag("SessionNotFound", () =>
          Effect.succeed(Response.json({ error: "session_not_found" }, { status: 404 })),
        ),
      );
    }
    case "compact":
      return yield* answered(chat.compact(sessionId!));
    case "queue":
      return request.method === "POST"
        ? yield* answered(
            Effect.flatMap(Schema.decodeUnknownEffect(QueueRequest)(yield* body), (queued) =>
              chat.enqueue(sessionId!, queued),
            ),
          )
        : yield* answered(chat.queued(sessionId!));
    case "cancel":
      return yield* answered(chat.cancel(sessionId!));
    case "approvals": {
      if (approvalId === undefined) return yield* answered(chat.approvals(sessionId!));
      const { approved } = yield* Schema.decodeUnknownEffect(ApprovalRequest)(yield* body);
      return yield* answered(chat.answerApproval(sessionId!, approvalId, approved));
    }
    default:
      return Response.json({ error: "not_found" }, { status: 404 });
  }
});

/**
 * The app's API routes the ACP bridge calls, served in-process from the open agent, so bridge
 * tests exercise the real handlers without starting the web app. Requests run in fibers owned by
 * the calling test.
 */
export const appFetch = Effect.gen(function* () {
  const run = yield* FiberSet.makeRuntimePromise<
    ActiveProvider | AgentChat | McpServers | Projects | ProviderRegistry | Sessions
  >();
  const { handler } = yield* chatApiHandler;
  const fetcher: typeof fetch = (input, init) => run(route(handler, new Request(input, init)));
  return fetcher;
});
