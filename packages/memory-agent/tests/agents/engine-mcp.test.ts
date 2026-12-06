import { type Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { Effect, FileSystem, Schema } from "effect";
import { expect } from "vite-plus/test";
import { createAppApi } from "../../src/acp/app-api.ts";
import { makeEngineMcpHandler } from "../../src/engine-mcp/server.ts";
import { connectClient } from "../../src/mcp/client.ts";
import { path } from "../../src/runtime/synchronous-path.ts";
import { card, goalInput } from "../../src/testing/kanban.ts";
import { Workflows } from "../../src/workflow/workflow.ts";
import { TestEnv, testAgent } from "../support/test-env.ts";
import { current, encodeJson, freshSession, sdk } from "./agent-env.ts";
import { appFetch } from "./app-fetch.ts";

const url = "http://127.0.0.1:5173/mcp";

/** The endpoint over the open agent, and the token as a client reads it from the storage folder. */
const endpoint = Effect.gen(function* () {
  const fetcher = yield* appFetch;
  const made = yield* current(makeEngineMcpHandler(createAppApi("http://app.test", fetcher)));
  const token = (yield* (yield* FileSystem.FileSystem).readFileString(made.tokenFile)).trim();
  return { ...made, token };
});

/** A request as a server receives it: the client's headers and the Host it dialled. */
const received = (input: string | URL, init: RequestInit | undefined, host: string) => {
  const headers = new Headers(init?.headers);
  headers.set("host", host);
  return new Request(input, { ...init, headers });
};

const initialize = JSON.stringify({
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "test", version: "1.0.0" },
  },
});

/** The status the endpoint answers an `initialize` with, sent with these headers and Host. */
const statusOf = (
  handle: (request: Request) => Promise<Response>,
  headers: Record<string, string>,
  host = "127.0.0.1:5173",
) =>
  Effect.map(
    sdk(() =>
      handle(
        received(
          url,
          {
            method: "POST",
            headers: {
              "content-type": "application/json",
              accept: "application/json, text/event-stream",
              ...headers,
            },
            body: initialize,
          },
          host,
        ),
      ),
    ),
    (response) => response.status,
  );

/** An MCP client connected to the endpoint with the token, as another agent connects. */
const connected = (handle: (request: Request) => Promise<Response>, token: string) =>
  Effect.acquireRelease(
    connectClient(
      new StreamableHTTPClientTransport(new URL(url), {
        fetch: (input, init) => handle(received(input, init, "127.0.0.1:5173")),
        requestInit: { headers: { authorization: `Bearer ${token}` } },
      }),
    ),
    (client) => Effect.promise(() => client.close()),
  );

const decodeJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

/** A tool's answer: whether it refused, and the JSON it answered. */
const called = Effect.fnUntraced(function* (
  client: Client,
  name: string,
  args: Record<string, string | number | Record<string, string>>,
) {
  const result = yield* sdk(() => client.callTool({ name, arguments: args }));
  const text = result.content.flatMap((block) => (block.type === "text" ? [block.text] : []));
  return { refused: result.isError === true, value: yield* decodeJson(text.join("")) };
});

testAgent()("engine MCP endpoint", (it) => {
  it.effect("the token is kept owner-only in the storage folder and stays the same", () =>
    Effect.gen(function* () {
      const { storage } = yield* TestEnv;
      const first = yield* endpoint;
      expect(first.tokenFile).toBe(path.join(storage, "mcp-token"));
      expect(first.token).toMatch(/^[0-9a-f]{64}$/);
      const info = yield* (yield* FileSystem.FileSystem).stat(first.tokenFile);
      expect(info.mode & 0o777).toBe(0o600);
      expect((yield* endpoint).token).toBe(first.token);
    }),
  );

  it.effect("a request without the token, from another Host or from another site is refused", () =>
    Effect.gen(function* () {
      const { handle, token } = yield* endpoint;
      const bearer = { authorization: `Bearer ${token}` };
      expect(yield* statusOf(handle, {})).toBe(401);
      expect(yield* statusOf(handle, { authorization: `Bearer ${"0".repeat(64)}` })).toBe(401);
      expect(yield* statusOf(handle, { authorization: token })).toBe(401);
      // A page that renamed itself to this address (DNS rebinding) still names its own host.
      expect(yield* statusOf(handle, bearer, "evil.example:5173")).toBe(403);
      // A page of another site sends its own Origin.
      expect(yield* statusOf(handle, { ...bearer, origin: "https://evil.example" })).toBe(403);
      expect(yield* statusOf(handle, bearer)).toBe(200);
      expect(yield* statusOf(handle, { ...bearer, origin: "http://localhost:5173" })).toBe(200);
    }),
  );

  it.effect("an MCP client lists the Goals, reads a board and changes its cards", () =>
    Effect.gen(function* () {
      const { project } = yield* TestEnv;
      const sessionId = yield* freshSession;
      yield* current(
        Effect.gen(function* () {
          const workflows = yield* Workflows;
          yield* workflows.move(sessionId, "goal");
          yield* workflows.updateGoal(sessionId, goalInput);
          yield* workflows.updatePlan(sessionId, {
            summary: "Cards",
            steps: [card("a"), card("b")],
            risks: [],
            openQuestions: [],
            status: "draft",
          });
        }),
      );
      const { handle, token } = yield* endpoint;
      const client = yield* connected(handle, token);
      const { tools } = yield* sdk(() => client.listTools());
      expect(tools.map((tool) => tool.name)).toEqual([
        "list_goals",
        "read_goal_board",
        "change_goal_board",
        "find_memory",
      ]);
      // Clients read the arguments as an object of JSON Schema; the change is one of its shapes.
      const change = tools.find((tool) => tool.name === "change_goal_board")?.inputSchema;
      expect(change).toMatchObject({ type: "object", required: ["conversation", "change"] });
      expect(yield* encodeJson(change)).toContain('"requeue"');

      // A folder inside the project names it.
      const listed = yield* called(client, "list_goals", {
        folder: path.join(project.root, "src", "deep"),
      });
      expect(listed.refused).toBe(false);
      expect(listed.value).toMatchObject({
        projects: [
          {
            root: project.root,
            goals: expect.arrayContaining([
              expect.objectContaining({
                conversation: sessionId,
                title: null,
                goal: { statement: "Run cards", status: "active" },
                plan: expect.objectContaining({ status: "draft" }),
                kanbanActive: false,
              }),
            ]),
          },
        ],
      });
      expect(
        (yield* called(client, "list_goals", { folder: "/nowhere/registered" })).value,
      ).toEqual({ error: "project_not_found", folder: "/nowhere/registered" });

      const read = yield* called(client, "read_goal_board", { conversation: sessionId });
      expect(read.value).toMatchObject({
        conversation: sessionId,
        goal: { statement: "Run cards" },
        plan: { status: "draft" },
        kanbanActive: false,
        cards: [
          { number: 1, id: "a", title: "Card a", held: false, awaitingApproval: false },
          { number: 2, id: "b", title: "Card b" },
        ],
      });

      const added = yield* called(client, "change_goal_board", {
        conversation: sessionId,
        change: { action: "add", title: "  Write the docs  ", description: "For the page" },
      });
      expect(added.value).toMatchObject({
        changed: "add",
        card: null,
        now: { number: 3, title: "Write the docs", description: "For the page" },
        requested: false,
      });
      const moved = yield* called(client, "change_goal_board", {
        conversation: sessionId,
        change: { action: "move", card: "#3", to: "a" },
      });
      expect(moved.value).toMatchObject({ card: { number: 3 }, now: { number: 1 } });

      // Refusals are the tool's answer, with the code; nothing changed.
      expect(
        (yield* called(client, "change_goal_board", {
          conversation: sessionId,
          change: { action: "hold", card: "b" },
        })).value,
      ).toEqual({ error: "not_kanban" });
      const missing = yield* called(client, "change_goal_board", {
        conversation: sessionId,
        change: { action: "cancel", card: "#9" },
      });
      expect(missing).toEqual({ refused: true, value: { error: "card_not_found", card: "#9" } });
      expect(
        (yield* called(client, "read_goal_board", { conversation: "no-such-conversation" })).value,
      ).toEqual({ error: "session_not_found" });

      const cancelled = yield* called(client, "change_goal_board", {
        conversation: sessionId,
        change: { action: "cancel", card: "b" },
      });
      expect(cancelled.value).toMatchObject({ changed: "cancel", card: { id: "b" }, now: null });

      const memory = yield* called(client, "find_memory", {
        query: "cards",
        folder: project.root,
      });
      expect(memory.refused).toBe(false);
      expect(memory.value).toHaveProperty("matches");
    }),
  );
});
