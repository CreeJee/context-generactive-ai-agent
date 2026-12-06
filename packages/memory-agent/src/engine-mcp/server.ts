import {
  type CallToolResult,
  createMcpHandler,
  hostHeaderValidationResponse,
  localhostAllowedHostnames,
  localhostAllowedOrigins,
  McpServer,
  originValidationResponse,
} from "@modelcontextprotocol/server";
import { Array as Arr, Cause, Effect, FileSystem, Option, Schema } from "effect";
import type { AppApi, AppRequestFailed, ProjectSummary, RunSummary } from "../acp/app-api.ts";
import { StorageRoot } from "../config/storage-root.ts";
import { BoardChange, type GoalBoard, goalBoard } from "../goal-board/goal-board.ts";
import { MemorySearch } from "../memory/search.ts";
import { optionalProperty } from "../optional-property.ts";
import { projectOfFolder } from "../projects/folder-project.ts";
import { path } from "../runtime/synchronous-path.ts";
import { engineMcpToken, mcpTokenFile } from "./token.ts";

/**
 * The engine's MCP endpoint: Goals, their boards and stored memory as tools for other agents (a
 * Claude or Codex thread in t3code, any MCP client on this computer). The tools hold no engine
 * logic: the board goes through the app's HTTP API as the `/board` command does, and memory
 * through the same search `find_memory` runs.
 */

/** The app API calls the tools make. */
export type EngineMcpApi = Pick<
  AppApi,
  | "version"
  | "projects"
  | "projectBoards"
  | "sessionState"
  | "board"
  | "kanban"
  | "editBoard"
  | "boardIntent"
>;

const Folder = Schema.String.annotate({
  description:
    "An absolute path in the project: its root, a folder inside it, or the top of a git worktree of its repository. Your working folder.",
});
const Conversation = Schema.String.annotate({
  description: "The engine conversation the Goal belongs to, as list_goals names it.",
});

const ListGoalsInput = Schema.Struct({ folder: Schema.optionalKey(Folder) });
const ReadBoardInput = Schema.Struct({ conversation: Conversation });
const ChangeBoardInput = Schema.Struct({ conversation: Conversation, change: BoardChange });
const FindMemoryInput = Schema.Struct({
  query: Schema.String.check(Schema.isMinLength(1)).annotate({
    description: "What to look up: a topic, a decision, a name, a question.",
  }),
  folder: Folder,
  limit: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 30 })).annotate({
      description: "How many matches to return; 8 when left out.",
    }),
  ),
});

/** The tools' inputs as the SDK takes them: validated on each call, listed as JSON Schema. */
const listGoalsSchema = Schema.toStandardJSONSchemaV1(Schema.toStandardSchemaV1(ListGoalsInput));
const readBoardSchema = Schema.toStandardJSONSchemaV1(Schema.toStandardSchemaV1(ReadBoardInput));
const changeBoardSchema = Schema.toStandardJSONSchemaV1(
  Schema.toStandardSchemaV1(ChangeBoardInput),
);
const findMemorySchema = Schema.toStandardJSONSchemaV1(Schema.toStandardSchemaV1(FindMemoryInput));

const instructions = `Tools of the context-agent engine on this computer: its Goals, their kanban boards, and its stored memory.
A Goal belongs to one engine conversation. Its Plan is a board of cards; when the Plan is approved the board runs as kanban and card agents work the cards in their own git worktrees.
Start with list_goals (pass your working folder), read one board with read_goal_board, and change one card at a time with change_goal_board. A change acts at once, as a person's change on the board does; the engine refuses what a card's state does not allow and answers with a reason code.`;

const jsonText = Schema.fromJsonString(Schema.Unknown);

/** A tool's answer as JSON text; `isError` marks a refusal the caller can act on. */
const answered = <A>(value: A, isError = false) =>
  Effect.map(Schema.encodeEffect(jsonText)(value).pipe(Effect.orDie), (text): CallToolResult => ({
    content: [{ type: "text", text }],
    ...optionalProperty("isError", isError ? true : undefined),
  }));
const refused = <A>(value: A) => answered(value, true);

/** The Goal of a conversation's state: none in Chat or before one is written. */
const goalOf = ({ workflow }: RunSummary) =>
  workflow.phase === "chat" || workflow.goal === null
    ? null
    : { statement: workflow.goal.statement, status: workflow.goal.status };

const boardView = (board: GoalBoard) => ({
  plan: board.plan,
  kanbanActive: board.kanbanActive,
  cards: board.cards,
});

/** The bearer token a request presents, or none. */
const presentedToken = (request: Request) =>
  Option.flatMap(Option.fromNullishOr(request.headers.get("authorization")), (header) =>
    Option.fromNullishOr(/^Bearer\s+(\S+)\s*$/i.exec(header)?.[1]),
  );

/** Compares in time that does not depend on where the two first differ. */
const sameToken = (presented: string, token: string) => {
  const encoder = new TextEncoder();
  const given = encoder.encode(presented);
  const kept = encoder.encode(token);
  return (
    given.length === kept.length &&
    Arr.reduce(
      Arr.zip(Array.from(given), Array.from(kept)),
      0,
      (diff, [a, b]) => diff | (a ^ b),
    ) === 0
  );
};

const unauthorized = () =>
  Response.json(
    { error: "unauthorized" },
    { status: 401, headers: { "WWW-Authenticate": 'Bearer realm="context-agent"' } },
  );

/**
 * The endpoint's request handler and where its token is kept. A request answers only when its
 * `Host` is a loopback name, its `Origin` (when a browser sends one) is a loopback origin, and it
 * presents the token as `Authorization: Bearer <token>`; anything else is refused before MCP reads
 * it. The token is read (or made) once, here.
 */
export const makeEngineMcpHandler = Effect.fn("EngineMcp.make")(function* (api: EngineMcpApi) {
  const storage = yield* StorageRoot;
  const token = yield* engineMcpToken(storage.path);
  const context = yield* Effect.context<MemorySearch | FileSystem.FileSystem>();
  const release = yield* api.version.pipe(
    Effect.map(({ release }) => release),
    Effect.orElseSucceed(() => "0.0.0"),
  );
  const board = goalBoard(api);

  /** A folder as the app stores project roots: resolved through its links when it exists. */
  const realFolder = Effect.fn("EngineMcp.realFolder")(function* (folder: string) {
    const fileSystem = yield* FileSystem.FileSystem;
    const absolute = path.resolve(folder);
    return yield* fileSystem.realPath(absolute).pipe(Effect.orElseSucceed(() => absolute));
  });

  /** The project a folder belongs to, or none. */
  const projectAt = Effect.fn("EngineMcp.projectAt")(function* (
    projects: ReadonlyArray<ProjectSummary>,
    folder: string,
  ) {
    return yield* projectOfFolder(projects, yield* realFolder(folder));
  });

  /** A project's open Plans, each with its conversation's Goal. */
  const goalsOf = (project: ProjectSummary) =>
    Effect.flatMap(api.projectBoards(project.id), (boards) =>
      Effect.forEach(
        boards,
        (listed) =>
          Effect.map(api.sessionState(listed.sessionId), (state) => ({
            conversation: listed.sessionId,
            title: listed.sessionTitle,
            goal: goalOf(state),
            plan: listed.plan,
            kanbanActive: listed.kanbanActive,
            counts: listed.counts,
            awaitingApproval: listed.awaitingApproval.map(({ cardId, title }) => ({
              card: cardId,
              title,
            })),
          })),
        { concurrency: 4 },
      ),
    );

  const listGoals = Effect.fn("EngineMcp.listGoals")(function* ({
    folder,
  }: typeof ListGoalsInput.Type) {
    const projects = yield* api.projects;
    const chosen =
      folder === undefined
        ? Option.some(projects)
        : Option.map(yield* projectAt(projects, folder), Arr.of);
    return yield* Option.match(chosen, {
      onNone: () => refused({ error: "project_not_found", folder }),
      onSome: (listed) =>
        Effect.flatMap(
          Effect.forEach(
            listed,
            (project) =>
              Effect.map(goalsOf(project), (goals) => ({
                project: project.name,
                root: project.root,
                goals,
              })),
            { concurrency: 4 },
          ),
          (found) => answered({ projects: found }),
        ),
    });
  });

  const readBoard = Effect.fn("EngineMcp.readBoard")(function* ({
    conversation,
  }: typeof ReadBoardInput.Type) {
    const [state, shown] = yield* Effect.all(
      [api.sessionState(conversation), board.read(conversation)],
      { concurrency: 2 },
    );
    return yield* answered({ conversation, goal: goalOf(state), ...boardView(shown) });
  });

  const changeBoard = Effect.fn("EngineMcp.changeBoard")(function* ({
    conversation,
    change,
  }: typeof ChangeBoardInput.Type) {
    return yield* board.change(conversation, change).pipe(
      Effect.flatMap((changed) =>
        answered({
          changed: change.action,
          card: Option.getOrNull(changed.card),
          now: Option.getOrNull(changed.now),
          requested: changed.requested,
          board: boardView(changed.board),
        }),
      ),
      Effect.catchTag("BoardChangeRefused", ({ reason, card }) =>
        refused({ error: reason, ...optionalProperty("card", card) }),
      ),
    );
  });

  const findMemory = Effect.fn("EngineMcp.findMemory")(function* ({
    query,
    folder,
    limit,
  }: typeof FindMemoryInput.Type) {
    const project = yield* projectAt(yield* api.projects, folder);
    if (Option.isNone(project)) return yield* refused({ error: "project_not_found", folder });
    const search = yield* MemorySearch;
    return yield* search
      .find({ query, projectId: project.value.id, crossProject: false, limit: limit ?? 8 })
      .pipe(
        Effect.flatMap((found) => answered(found)),
        Effect.catch(() => refused({ error: "memory_search_failed" })),
      );
  });

  /**
   * Runs a tool in the app's services. The app's refusal (or an app that did not answer) is the
   * tool's answer with its code; a failure the tool did not expect is logged and answered without
   * its details.
   */
  const run = (
    tool: Effect.Effect<CallToolResult, AppRequestFailed, MemorySearch | FileSystem.FileSystem>,
  ) =>
    Effect.runPromiseWith(context)(
      tool.pipe(
        Effect.catchTag("AppRequestFailed", ({ code }) => refused({ error: code })),
        Effect.catchCause((cause) =>
          Effect.andThen(
            Effect.logError("engine MCP tool failed", Cause.pretty(cause)),
            refused({ error: "internal_error" }),
          ),
        ),
      ),
    );

  const serverFor = () => {
    const server = new McpServer({ name: "context-agent", version: release }, { instructions });
    server.registerTool(
      "list_goals",
      {
        description:
          "List the Goals of the engine project a folder belongs to: each conversation with an open Plan, its Goal statement and status, the Plan's status, how many cards stand in each column (backlog, ready, in_progress, verify, human_decision, done, blocked), whether the board runs as kanban, and the cards waiting for approval. Without `folder`, every project. Pass a Goal's `conversation` to read_goal_board and change_goal_board.",
        inputSchema: listGoalsSchema,
        annotations: { readOnlyHint: true, openWorldHint: false },
      },
      (input) => run(listGoals(input)),
    );
    server.registerTool(
      "read_goal_board",
      {
        description:
          "Read one conversation's Goal and its board: the Plan's version and status, whether it runs as kanban, and its cards in order. Each card has `number` (its place from 1), `id`, `status` (its column), `dependsOn`, `held` (kept in backlog until released) and `awaitingApproval` (added by the Goal's planner while the board runs; it waits for approval).",
        inputSchema: readBoardSchema,
        annotations: { readOnlyHint: true, openWorldHint: false },
      },
      (input) => run(readBoard(input)),
    );
    server.registerTool(
      "change_goal_board",
      {
        description: `Change one card of a conversation's Goal board, as a person does on the board. The engine decides where the card lands and refuses what its state does not allow. Name a card by its id (stable) or \`#number\` from read_goal_board. change.action:
- hold: keep a backlog or ready card from running until it is released.
- release: let a held card follow its dependencies again.
- requeue: put a blocked card back on the queue.
- approve: let a card the planner added while the board runs, waiting for approval, run.
- cancel: take a card off the Plan. A card an agent is working on gets a cancel request the Goal's planner settles (\`requested\`: true).
- move: put \`card\` in the place of \`to\`, a card of the same column.
- add: a new card at the end of the Plan, with \`title\` and an optional \`description\`.
hold, release, requeue and approve need a board that runs as kanban (the Plan was approved). Answers the card before and after the change and the board after it, or \`{ error }\` with the refusal code (for example not_kanban, card_not_found, card_not_blocked, reorder_across_columns, plan_version_conflict).`,
        inputSchema: changeBoardSchema,
        annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
      },
      (input) => run(changeBoard(input)),
    );
    server.registerTool(
      "find_memory",
      {
        description:
          "Search what the engine remembers of a project (earlier conversations, decisions, facts) for a query. Read-only; only that project's memory. Answers matches with their node ids, text and where they came from.",
        inputSchema: findMemorySchema,
        annotations: { readOnlyHint: true, openWorldHint: false },
      },
      (input) => run(findMemory(input)),
    );
    return server;
  };

  const mcp = createMcpHandler(serverFor);
  const allowedHosts = localhostAllowedHostnames();
  const allowedOrigins = localhostAllowedOrigins();
  // Promise boundary: the app's route answers a web Request with a Response.
  const handle = (request: Request): Promise<Response> => {
    const refusal =
      hostHeaderValidationResponse(request, allowedHosts) ??
      originValidationResponse(request, allowedOrigins) ??
      Option.match(presentedToken(request), {
        onNone: unauthorized,
        onSome: (presented) => (sameToken(presented, token) ? undefined : unauthorized()),
      });
    return refusal === undefined ? mcp.fetch(request) : Promise.resolve(refusal);
  };
  return { handle, tokenFile: mcpTokenFile(storage.path) };
});
