import { type Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { Effect, FileSystem, Option, Ref, Schema } from "effect";
import { expect } from "vite-plus/test";
import {
  type AppApi,
  createAppApi,
  requestFailure,
  type SessionModelInput,
  type WorkflowChange,
} from "../../src/acp/app-api.ts";
import { SubscriptionAccountsView } from "../../src/oauth/contracts.ts";
import type { ModelRole, ModelSelection } from "../../src/providers/contracts.ts";
import { type EngineMcpApi, makeEngineMcpHandler, stopCase } from "../../src/engine-mcp/server.ts";
import { CardFailure, CardHoldReason, CardYieldReason } from "../../src/kanban/failures.ts";
import type { JsonValue } from "../../src/json.ts";
import { CardAttempts } from "../../src/kanban/card-attempts.ts";
import { DecisionKind, DecisionOccasion, HumanDecisions } from "../../src/kanban/human-decision.ts";
import { connectClient } from "../../src/mcp/client.ts";
import { Nodes } from "../../src/memory/nodes.ts";
import { GoalQuestions } from "../../src/questions/questions.ts";
import { LoopHealth } from "../../src/runtime/loop-health.ts";
import { path } from "../../src/runtime/synchronous-path.ts";
import { Sessions } from "../../src/sessions/sessions.ts";
import { card, goalInput } from "../../src/testing/kanban.ts";
import { BoardAuthor } from "../../src/workflow/card.ts";
import { AdrStatus } from "../../src/wiki/contracts.ts";
import { Wiki } from "../../src/wiki/wiki.ts";
import { Workflows } from "../../src/workflow/workflow.ts";
import { TestEnv, testAgent } from "../support/test-env.ts";
import {
  current,
  encodeJson,
  freshProject,
  freshSession,
  goalWithCards,
  idleKanbanBoard,
  sdk,
} from "./agent-env.ts";
import { appFetch } from "./app-fetch.ts";

const url = "http://127.0.0.1:5173/mcp";

/** The endpoint over the open agent, and the token as a client reads it from the storage folder. */
const endpointWith = Effect.fnUntraced(function* (
  approvals: Option.Option<ReturnType<AppApi["approvals"]>>,
) {
  const fetcher = yield* appFetch;
  const api = createAppApi("http://app.test", fetcher);
  const made = yield* current(
    makeEngineMcpHandler(
      Option.match(approvals, {
        onNone: () => api,
        onSome: (pending) => ({ ...api, approvals: () => pending }),
      }),
    ),
  );
  const token = (yield* (yield* FileSystem.FileSystem).readFileString(made.tokenFile)).trim();
  return { ...made, token };
});
const endpoint = endpointWith(Option.none());

/** The endpoint over app API calls the test gives, the rest unused. */
const fakeEndpoint = Effect.fnUntraced(function* (api: EngineMcpApi) {
  const made = yield* current(makeEngineMcpHandler(api));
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

/** The cards' titles of a read board, in order. */
const cardTitles = Schema.decodeUnknownEffect(
  Schema.Struct({ cards: Schema.Array(Schema.Struct({ title: Schema.String })) }),
);

/** Each listed Goal's place in its project's Goal order, by conversation. */
const goalOrders = Schema.decodeUnknownEffect(
  Schema.Struct({
    projects: Schema.Array(
      Schema.Struct({
        goals: Schema.Array(Schema.Struct({ conversation: Schema.String, order: Schema.Finite })),
      }),
    ),
  }),
);

/** The listed Goals as items whose keys a test reads. */
const listedItems = Schema.decodeUnknownEffect(
  Schema.Struct({
    projects: Schema.Array(
      Schema.Struct({ goals: Schema.Array(Schema.Record(Schema.String, Schema.Unknown)) }),
    ),
  }),
);

const decodeAccounts = Schema.decodeUnknownEffect(SubscriptionAccountsView);

/** A tool's answer: whether it refused, and the JSON it answered. */
const called = Effect.fnUntraced(function* (
  client: Client,
  name: string,
  args: { readonly [argument: string]: JsonValue },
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

  it.effect("a card's stop keeps every field, Yielded's own reason under yieldReason", () =>
    Effect.gen(function* () {
      const yielded = yield* stopCase(
        CardHoldReason.cases.Yielded.make({
          reason: CardYieldReason.cases.MissingPrerequisite.make({ note: "needs s3" }),
        }),
      );
      expect(yielded).toEqual({
        reason: "Yielded",
        yieldReason: { type: "MissingPrerequisite", note: "needs s3" },
      });
      const backoff = yield* stopCase(
        CardHoldReason.cases.RetryBackoff.make({ failure: CardFailure.cases.Defect.make({}) }),
      );
      expect(backoff).toEqual({ reason: "RetryBackoff", failure: { type: "Defect" } });
    }),
  );

  it.effect("an MCP client lists the Goals, reads a board and changes its cards", () =>
    Effect.gen(function* () {
      const { project } = yield* TestEnv;
      const sessionId = yield* freshSession;
      const draftId = yield* freshSession;
      yield* current(
        Effect.gen(function* () {
          const workflows = yield* Workflows;
          yield* workflows.move(draftId, "goal");
          yield* workflows.updateGoal(draftId, goalInput);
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
      const { handle, token } = yield* endpointWith(
        Option.some(
          Effect.succeed([
            {
              id: "approval-1",
              requester: { _tag: "subagent" as const, subagentId: "sub-1", name: "helper" },
              toolName: "write_file",
              argumentsJson: '{"path":"a.ts"}',
            },
          ]),
        ),
      );
      const client = yield* connected(handle, token);
      const { tools } = yield* sdk(() => client.listTools());
      expect(tools.map((tool) => tool.name)).toEqual([
        "list_goals",
        "start_goal",
        "read_goal_board",
        "wait_goal_board",
        "change_goal_board",
        "answer_goal_decision",
        "find_memory",
        "read_evidence",
        "trace_evidence",
        "list_wiki",
        "read_wiki_page",
        "read_glossary",
        "read_question_bundle",
        "answer_stakeholder_question",
        "read_pre_release_briefing",
        "approve_wiki_overlay",
        "list_provider_accounts",
        "select_provider_account",
        "set_model_selection",
      ]);
      expect(tools.find((tool) => tool.name === "wait_goal_board")?.annotations).toMatchObject({
        readOnlyHint: true,
        openWorldHint: false,
      });
      const answerDecision = tools.find((tool) => tool.name === "answer_goal_decision");
      for (const word of ["PreReleaseReview", "merge", "create_pr", "manual_merge", "rework"])
        expect(answerDecision?.description).toContain(word);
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
      const listedGoals = (yield* listedItems(listed.value)).projects.flatMap(({ goals }) => goals);
      for (const item of listedGoals) {
        expect(item).toHaveProperty("goalInstanceId");
        expect(item).toHaveProperty("goalBranch");
        expect(item).toHaveProperty("stageOnly");
      }
      expect(listedGoals).toContainEqual(
        expect.objectContaining({
          conversation: draftId,
          goal: { statement: "Run cards", status: "active" },
          plan: null,
          order: null,
          kanbanActive: false,
          counts: {
            backlog: 0,
            ready: 0,
            in_progress: 0,
            verify: 0,
            human_decision: 0,
            done: 0,
            blocked: 0,
          },
          awaitingApproval: [],
          stageOnly: false,
        }),
      );
      expect(
        (yield* called(client, "list_goals", { folder: "/nowhere/registered" })).value,
      ).toEqual({ error: "project_not_found", folder: "/nowhere/registered" });
      expect((yield* called(client, "list_wiki", { folder: "/nowhere/registered" })).value).toEqual(
        { error: "project_not_found", folder: "/nowhere/registered" },
      );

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
        approvals: [
          {
            id: "approval-1",
            requester: { kind: "subagent", subagentId: "sub-1", name: "helper" },
            toolName: "write_file",
            argumentsJson: '{"path":"a.ts"}',
          },
        ],
      });
      expect(yield* encodeJson(read.value)).not.toContain('"_tag"');
      // Without `view` every field answered before stays, with the new runtime fields beside it.
      expect(read.value).toMatchObject({
        goalBranch: null,
        stageOnly: false,
        running: null,
        cards: [
          {
            description: expect.any(String),
            acceptanceCriteria: expect.any(Array),
            failures: 0,
            notBefore: null,
            stop: null,
            commitSha: null,
          },
          { id: "b" },
        ],
      });
      expect(read.value).toHaveProperty("goalInstanceId");
      expect(read.value).toHaveProperty("decisions");
      expect(read.value).toMatchObject({
        cards: [
          { status: expect.any(String), dependsOn: expect.any(Array) },
          { status: expect.any(String), dependsOn: expect.any(Array) },
        ],
      });

      // The 요약 뷰 keeps only the listed fields on each card.
      const summary = yield* called(client, "read_goal_board", {
        conversation: sessionId,
        view: "summary",
      });
      const summaryKeys = [
        "number",
        "id",
        "title",
        "status",
        "dependsOn",
        "risk",
        "held",
        "awaitingApproval",
        "failures",
        "notBefore",
        "stop",
        "commitSha",
      ];
      const summaryCards = yield* Schema.decodeUnknownEffect(
        Schema.Struct({ cards: Schema.Array(Schema.Record(Schema.String, Schema.Unknown)) }),
      )(summary.value);
      expect(summaryCards.cards).toHaveLength(2);
      for (const shown of summaryCards.cards) {
        expect(Object.keys(shown).every((key) => summaryKeys.includes(key))).toBe(true);
        expect(Object.keys(shown)).toEqual(
          expect.arrayContaining(summaryKeys.filter((key) => key !== "risk")),
        );
      }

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
      // A draft Plan's waiting card holds before the board runs as kanban.
      expect(
        (yield* called(client, "change_goal_board", {
          conversation: sessionId,
          change: { action: "hold", card: "b" },
        })).value,
      ).toMatchObject({ now: { id: "b", held: true } });
      expect(
        (yield* called(client, "change_goal_board", {
          conversation: sessionId,
          change: { action: "release", card: "b" },
        })).value,
      ).toMatchObject({ now: { id: "b", held: false } });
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

  it.effect("read_evidence and trace_evidence read nodes of the folder's project only", () =>
    Effect.gen(function* () {
      const { project, session } = yield* TestEnv;
      const other = yield* freshProject();
      const append = (projectId: string, sessionId: string, text: string) =>
        current(
          Effect.flatMap(Nodes, (nodes) =>
            nodes.append({ projectId, sessionId, kind: "user", text }),
          ),
        );
      const here = yield* append(project.id, session.id, "The release goes out on Tuesday");
      const there = yield* append(other.project.id, other.sessionId, "Another project's plan");
      const { handle, token } = yield* endpoint;
      const client = yield* connected(handle, token);

      expect(
        yield* called(client, "read_evidence", { id: here.id, folder: project.root }),
      ).toMatchObject({ refused: false, value: { text: here.text } });
      expect(
        yield* called(client, "trace_evidence", { id: here.id, folder: project.root }),
      ).toMatchObject({ refused: false, value: { chain: [{ id: here.id }] } });

      // A node of another project is not found through this folder.
      for (const tool of ["read_evidence", "trace_evidence"]) {
        expect(yield* called(client, tool, { id: there.id, folder: project.root })).toEqual({
          refused: true,
          value: { error: "not_found", id: there.id },
        });
      }
    }),
  );

  it.effect(
    "change_goal_board edits a card, transfers one, orders the Goal and closes the Plan",
    () =>
      Effect.gen(function* () {
        const { project, sessionId: otherId } = yield* freshProject();
        const sessionId = yield* current(
          Effect.map(
            Effect.flatMap(Sessions, (sessions) => sessions.create(project.id)),
            ({ id }) => id,
          ),
        );
        yield* goalWithCards(sessionId);
        yield* goalWithCards(otherId);
        const { handle, token } = yield* endpoint;
        const client = yield* connected(handle, token);
        const change = (changed: { readonly [field: string]: JsonValue }) =>
          called(client, "change_goal_board", { conversation: sessionId, change: changed });

        // Only the fields given change; card names resolve to ids; null clears a contract field.
        const edited = yield* change({
          action: "edit",
          card: "#3",
          title: " Write the docs ",
          acceptanceCriteria: ["The docs build"],
          dependsOn: ["#1", "b"],
          risk: "high",
        });
        expect(edited.value).toMatchObject({
          changed: "edit",
          requested: false,
          now: {
            id: "c",
            title: "Write the docs",
            description: "Do c",
            acceptanceCriteria: ["The docs build"],
            dependsOn: ["a", "b"],
            risk: "high",
          },
        });
        expect((yield* change({ action: "edit", card: "c", risk: null })).value).toMatchObject({
          now: expect.not.objectContaining({ risk: expect.anything() }),
        });
        expect(yield* change({ action: "edit", card: "c" })).toEqual({
          refused: true,
          value: { error: "nothing_to_change" },
        });
        expect((yield* change({ action: "edit", card: "c", dependsOn: ["#7"] })).value).toEqual({
          error: "card_not_found",
          card: "#7",
        });

        // A card nobody waits for goes to the end of another conversation's Plan of the project.
        expect((yield* change({ action: "transfer", card: "a", to: otherId })).value).toEqual({
          error: "card_has_dependents",
        });
        const transferred = yield* change({
          action: "transfer",
          card: "c",
          to: otherId.slice(0, 6),
        });
        expect(transferred.value).toMatchObject({
          changed: "transfer",
          card: { id: "c" },
          now: null,
          other: { conversation: otherId, title: null },
        });
        const otherBoard = yield* called(client, "read_goal_board", { conversation: otherId });
        expect((yield* cardTitles(otherBoard.value)).cards.map(({ title }) => title)).toEqual([
          "Card a",
          "Card b",
          "Card c",
          "Write the docs",
        ]);
        expect((yield* change({ action: "transfer", card: "b", to: "nowhere" })).value).toEqual({
          error: "conversation_not_found",
          conversation: "nowhere",
        });

        // The Goal goes in front of the other in the project's order, then last.
        const orderOf = Effect.gen(function* () {
          const { value } = yield* called(client, "list_goals", { folder: project.root });
          return Object.fromEntries(
            (yield* goalOrders(value)).projects.flatMap(({ goals }) =>
              goals.map(({ conversation, order }) => [conversation, order]),
            ),
          );
        });
        expect((yield* change({ action: "order", before: otherId })).value).toMatchObject({
          changed: "order",
          other: { conversation: otherId },
        });
        expect(yield* orderOf).toEqual({ [sessionId]: 1, [otherId]: 2 });
        expect((yield* change({ action: "order", before: null })).value).toMatchObject({
          other: null,
        });
        expect(yield* orderOf).toEqual({ [otherId]: 1, [sessionId]: 2 });

        // The board's own commands: a Plan not approved yet has no board to start or to restart.
        expect((yield* change({ action: "start" })).value).toEqual({ error: "plan_not_executing" });
        expect((yield* change({ action: "restart" })).value).toEqual({ error: "not_kanban" });
        expect((yield* change({ action: "retarget" })).value).toEqual({ error: "not_kanban" });
        expect((yield* change({ action: "wait", goal: otherId })).value).toEqual({
          error: "not_kanban",
        });
        expect((yield* change({ action: "recheck" })).value).toMatchObject({
          changed: "recheck",
          card: null,
        });

        expect((yield* change({ action: "close" })).value).toMatchObject({
          changed: "close",
          board: { plan: { status: "closed" } },
        });
        expect((yield* change({ action: "edit", card: "a", title: "Later" })).value).toEqual({
          error: "plan_closed",
        });
      }),
  );

  it.effect(
    "answer_goal_decision answers a card's decision; a running board waits for a Goal",
    () =>
      Effect.gen(function* () {
        const { project, sessionId: otherId } = yield* freshProject();
        const sessionId = yield* current(
          Effect.map(
            Effect.flatMap(Sessions, (sessions) => sessions.create(project.id)),
            ({ id }) => id,
          ),
        );
        const goalInstanceId = yield* goalWithCards(sessionId);
        const otherGoal = yield* goalWithCards(otherId);
        const asked = yield* current(
          Effect.flatMap(HumanDecisions, (decisions) =>
            decisions.request({
              sessionId,
              goalInstanceId,
              cardId: "a",
              occasion: DecisionOccasion.RetryExhausted({ attemptNo: 3 }),
              kind: DecisionKind.cases.RetryExhausted.make({ attempts: 3 }),
              author: BoardAuthor.cases.Orchestrator.make({ runId: "run-mcp-test" }),
            }),
          ),
        );
        const { handle, token } = yield* endpoint;
        const client = yield* connected(handle, token);

        // A decision reads as plain JSON: what it asks, its facts and the answers it takes.
        const read = yield* called(client, "read_goal_board", { conversation: sessionId });
        expect(read.value).toMatchObject({
          running: null,
          decisions: [
            {
              request: asked.requestId,
              card: "a",
              kind: "RetryExhausted",
              facts: { attempts: 3 },
              factsChanged: false,
              choices: ["requeue", "stop"],
            },
          ],
        });
        expect(yield* encodeJson(read.value)).not.toContain("_tag");

        const answer = (decision: string, choice: string) =>
          called(client, "answer_goal_decision", { conversation: sessionId, decision, choice });
        expect(yield* answer("a", "later")).toEqual({
          refused: true,
          value: { error: "choice_invalid", choices: ["requeue", "stop"] },
        });
        expect((yield* answer("goal", "create_pr")).value).toEqual({
          error: "decision_not_found",
          decision: "goal",
        });
        expect((yield* answer(asked.requestId, "requeue")).value).toMatchObject({
          answered: "requeue",
          decision: { request: asked.requestId, kind: "RetryExhausted" },
          card: { id: "a", status: "human_decision" },
          now: { id: "a", status: "ready" },
          board: { decisions: [] },
        });

        // A board that runs as kanban: it holds a card and waits for another Goal of the project.
        yield* idleKanbanBoard({ goalInstanceId, projectRoot: project.root });
        yield* idleKanbanBoard({ goalInstanceId: otherGoal, projectRoot: project.root });
        const change = (changed: { readonly [field: string]: JsonValue }) =>
          called(client, "change_goal_board", { conversation: sessionId, change: changed });
        expect((yield* change({ action: "hold", card: "b" })).value).toMatchObject({
          now: { id: "b", held: true },
        });
        expect((yield* change({ action: "wait", goal: otherId.slice(0, 8) })).value).toMatchObject({
          changed: "wait",
          other: { conversation: otherId },
          board: {
            kanbanActive: true,
            running: {
              loopStopped: false,
              targetBranch: null,
              otherGoals: [{ conversation: otherId, waitedFor: true }],
            },
          },
        });
        // A running board names its Goal, mode and runtime state; a sequential board has no branch.
        const running = yield* called(client, "read_goal_board", { conversation: sessionId });
        expect(running.value).toMatchObject({
          goalInstanceId,
          goalBranch: null,
          decisions: expect.any(Array),
          running: {
            loopStopped: false,
            paused: expect.any(Boolean),
            uncheckedOutcomes: expect.any(Array),
            targetBranch: null,
            otherGoals: [{ conversation: otherId, waitedFor: true }],
            goalInstanceId,
            mode: "sequential",
            goalBranch: null,
            plannerStalled: false,
            waitingOn: [otherGoal],
            allHeld: expect.any(Boolean),
            merge: null,
            goalCheck: null,
          },
          cards: expect.arrayContaining([
            expect.objectContaining({ id: "b", held: true, failures: 0, commitSha: null }),
          ]),
        });
        expect(yield* encodeJson(running.value)).not.toContain("_tag");
        expect((yield* change({ action: "unwait", goal: otherId })).value).toMatchObject({
          board: { running: { otherGoals: [{ conversation: otherId, waitedFor: false }] } },
        });
        expect((yield* change({ action: "wait", goal: sessionId })).value).toEqual({
          error: "conversation_not_found",
          conversation: sessionId,
        });
        // The cards run in the project's own folder one at a time: there is no branch to move.
        expect((yield* change({ action: "retarget" })).value).toEqual({ error: "not_worktree" });
      }),
  );
  it.effect(
    "change_goal_board holds before kanban, starts, pauses, resumes and requeues through decisions",
    () =>
      Effect.gen(function* () {
        const { project, sessionId } = yield* freshProject();
        const goalInstanceId = yield* goalWithCards(sessionId);
        const workflows = yield* current(Workflows);
        yield* workflows.updatePlan(sessionId, {
          summary: "Cards",
          steps: [card("a"), card("b"), card("c")],
          risks: [],
          openQuestions: [],
          status: "ready",
        });
        // The app calls that would start real work are recorded instead.
        const calls = yield* Ref.make<ReadonlyArray<WorkflowChange | string>>([]);
        const record = (call: WorkflowChange | string) =>
          Ref.update(calls, (done) => [...done, call]);
        const stopped = yield* Ref.make(false);
        const fetcher = yield* appFetch;
        const api = createAppApi("http://app.test", fetcher);
        const made = yield* current(
          makeEngineMcpHandler({
            ...api,
            kanban: (id) =>
              Effect.zipWith(Ref.get(stopped), api.kanban(id), (isStopped, summary) =>
                summary.active && isStopped
                  ? { ...summary, loop: LoopHealth.cases.Exhausted.make({ error: "test" }) }
                  : summary,
              ),
            changeWorkflow: (_id, change) => Effect.as(record(change), null),
            startKanban: () =>
              Effect.as(record("startKanban"), { goalInstanceId, mode: "sequential" as const }),
            restartKanbanLoop: () =>
              Effect.as(record("restartKanbanLoop"), { restarted: true as const }),
          }),
        );
        const token = (yield* (yield* FileSystem.FileSystem).readFileString(made.tokenFile)).trim();
        const client = yield* connected(made.handle, token);
        const change = (changed: { readonly [field: string]: JsonValue }) =>
          called(client, "change_goal_board", { conversation: sessionId, change: changed });
        const lastCall = Effect.map(Ref.get(calls), (done) => done.at(-1));

        // A ready Plan with no kanban board holds and releases its waiting cards.
        expect((yield* change({ action: "hold", card: "b" })).value).toMatchObject({
          board: { kanbanActive: false },
          now: { id: "b", held: true },
        });
        expect((yield* change({ action: "release", card: "b" })).value).toMatchObject({
          now: { id: "b", held: false },
        });

        // start approves a ready Plan (Move run); an executing Plan without a board starts kanban.
        yield* change({ action: "start" });
        expect(yield* lastCall).toMatchObject({ move: "run" });
        yield* workflows.move(sessionId, "run");
        yield* change({ action: "start" });
        expect(yield* lastCall).toBe("startKanban");
        yield* change({ action: "pause" });
        expect(yield* lastCall).toMatchObject({ workflowAction: "pause" });
        yield* change({ action: "resume" });
        expect(yield* lastCall).toMatchObject({ workflowAction: "resume" });

        const decisions = yield* current(HumanDecisions);
        const author = BoardAuthor.cases.Orchestrator.make({ runId: "run-mcp-test" });
        const retryExhausted = (cardId: string) =>
          decisions.request({
            sessionId,
            goalInstanceId,
            cardId,
            occasion: DecisionOccasion.RetryExhausted({ attemptNo: 3 }),
            kind: DecisionKind.cases.RetryExhausted.make({ attempts: 3 }),
            author,
          });
        yield* retryExhausted("a");
        const impact = yield* decisions.request({
          sessionId,
          goalInstanceId,
          cardId: "b",
          occasion: DecisionOccasion.ImpactUnclear({ fromVersion: 1, toVersion: 2 }),
          kind: DecisionKind.cases.ImpactUnclear.make({ fromGoalVersion: 1, toGoalVersion: 2 }),
          author,
        });
        yield* retryExhausted("c");
        // requeue answers a card's RetryExhausted decision with requeue.
        expect((yield* change({ action: "requeue", card: "a" })).value).toMatchObject({
          now: { id: "a", status: "ready" },
        });
        // Another decision kind on the card waits for its own answer.
        expect((yield* change({ action: "requeue", card: "b" })).value).toEqual({
          error: "decision_pending",
          card: "b",
          decision: impact.requestId,
        });
        // A plain blocked card is requeued by the board; a stopped loop runs again after it.
        // A card with a CardHoldReason stop answers it under plain keys, with no _tag.
        const backoff = current(CardAttempts).pipe(
          Effect.flatMap((attempts) =>
            attempts.updateLadder(goalInstanceId, "c", (ladder) => ({
              ...ladder,
              reason: CardHoldReason.cases.RetryBackoff.make({
                failure: CardFailure.cases.Defect.make({}),
              }),
            })),
          ),
        );
        yield* idleKanbanBoard({ goalInstanceId, projectRoot: project.root });
        yield* backoff;
        const stoppedAnswer = yield* called(client, "answer_goal_decision", {
          conversation: sessionId,
          decision: "c",
          choice: "stop",
        });
        expect(yield* encodeJson(stoppedAnswer.value)).not.toContain('"_tag"');
        expect(stoppedAnswer.value).toMatchObject({ card: { stop: { reason: "RetryBackoff" } } });
        yield* Ref.set(stopped, true);
        yield* backoff;
        const requeued = yield* change({ action: "requeue", card: "c" });
        expect(yield* encodeJson(requeued.value)).not.toContain('"_tag"');
        expect(requeued.value).toMatchObject({
          card: { id: "c", status: "blocked", stop: { reason: "RetryBackoff" } },
          now: { id: "c", status: "ready" },
        });
        expect(yield* lastCall).toBe("restartKanbanLoop");
      }),
  );

  it.effect("a superseded ADR reads with its status under plain keys, no _tag", () =>
    Effect.gen(function* () {
      const { project } = yield* TestEnv;
      yield* current(
        Effect.gen(function* () {
          const wiki = yield* Wiki;
          yield* wiki.putAdr(project.id, "goal-adr-seed", {
            adrId: "adr-old",
            title: "Old choice",
            status: AdrStatus.cases.superseded.make({ supersededBy: "adr-new" }),
            problem: "p",
            decision: "d",
            rejectedAlternatives: [],
            invariants: [],
            relatedDomainSlugs: [],
            modulePaths: [],
          });
          yield* wiki.promoteOverlay("goal-adr-seed");
        }),
      );
      const { handle, token } = yield* endpoint;
      const client = yield* connected(handle, token);
      const page = yield* called(client, "read_wiki_page", {
        folder: project.root,
        kind: "adr",
        slug: "adr-old",
      });
      expect(page.value).toMatchObject({
        kind: "adr",
        page: { adrId: "adr-old", status: "superseded", supersededBy: "adr-new" },
      });
      expect(yield* encodeJson(page.value)).not.toContain('"_tag"');
      const listed = yield* called(client, "list_wiki", { folder: project.root });
      expect(listed.value).toMatchObject({ adrs: [{ adrId: "adr-old", status: "superseded" }] });
      expect(yield* encodeJson(listed.value)).not.toContain('"_tag"');
    }),
  );
  it.effect("list_wiki names the Goal Overlay's status and its conflicts under plain keys", () =>
    Effect.gen(function* () {
      const { project, sessionId } = yield* freshProject();
      const goalInstanceId = yield* goalWithCards(sessionId);
      const entry = {
        domainTerm: "주문",
        codeTerm: "order",
        meaning: "m",
        forbiddenSynonyms: [],
        provenance: { source: "user" as const, quote: "q" },
      };
      yield* current(
        Effect.gen(function* () {
          const wiki = yield* Wiki;
          yield* wiki.putGlossaryEntry(project.id, goalInstanceId, entry);
          yield* wiki.putGlossaryEntry(project.id, "goal-other", {
            ...entry,
            codeTerm: "purchase",
          });
        }),
      );
      const { handle, token } = yield* endpoint;
      const client = yield* connected(handle, token);
      const listed = yield* called(client, "list_wiki", {
        folder: project.root,
        conversation: sessionId,
      });
      expect(listed.value).toMatchObject({
        overlayStatus: "draft",
        conflicts: [{ conflict: "overlay_overlap", otherGoalInstanceId: "goal-other" }],
      });
      expect(yield* encodeJson(listed.value)).not.toContain('"_tag"');
      const base = yield* called(client, "list_wiki", { folder: project.root });
      expect(base.value).toMatchObject({ overlayStatus: null, conflicts: [] });
    }),
  );
  it.effect("question, briefing and Overlay tools act on a conversation's Goal", () =>
    Effect.gen(function* () {
      const { project, sessionId } = yield* freshProject();
      const goalInstanceId = yield* goalWithCards(sessionId);
      const choices = [
        { id: "email", label: "이메일", experience: "메일로 받는다", buildCost: "작다" },
        { id: "sms", label: "문자", experience: "문자로 받는다", buildCost: "크다" },
      ];
      yield* current(
        Effect.gen(function* () {
          const store = yield* GoalQuestions;
          yield* store.putQuestion(project.id, goalInstanceId, {
            questionId: "q-notify",
            recipientRole: "운영 담당자",
            origin: "new_spec",
            question: "알림은 어떻게 받으시겠어요?",
            context: "주문이 들어오면 알린다",
            choices,
            defaultChoiceId: "email",
            defaultRationale: "가장 빨리 만든다",
            affectedRuleIds: [],
            affectedCardIds: [],
          });
          yield* (yield* Wiki).putDomainPage(project.id, goalInstanceId, {
            slug: "orders",
            title: "주문",
            summary: "주문을 받는다",
          });
        }),
      );
      const { handle, token } = yield* endpoint;
      const client = yield* connected(handle, token);

      const bundle = yield* called(client, "read_question_bundle", { conversation: sessionId });
      expect(bundle.value).toMatchObject({
        questions: [
          { questionId: "q-notify", number: 1, answer: null, effectiveChoiceId: "email" },
        ],
        reconciling: [],
        bundles: [{ recipientRole: "운영 담당자", questionIds: ["q-notify"] }],
      });
      expect(yield* encodeJson(bundle.value)).toContain("[운영 담당자님께 드리는 질문]");
      expect(
        (yield* called(client, "read_question_bundle", { conversation: "nowhere" })).value,
      ).toEqual({ error: "conversation_not_found", conversation: "nowhere" });

      const answer = (question: string, choiceId: string) =>
        called(client, "answer_stakeholder_question", {
          conversation: sessionId,
          question,
          choiceId,
        });
      expect(yield* answer("#1", "fax")).toEqual({
        refused: true,
        value: { error: "choice_invalid", choices: ["email", "sms"] },
      });
      expect((yield* answer("#2", "sms")).value).toEqual({
        error: "question_not_found",
        question: "#2",
      });
      // No card started and the board does not run: the answer applies at once.
      expect((yield* answer("#1", "sms")).value).toMatchObject({
        question: "q-notify",
        answer: { choiceId: "sms", resolution: "applied_pre_merge" },
      });

      const briefing = yield* called(client, "read_pre_release_briefing", {
        conversation: sessionId,
      });
      expect(briefing.value).toMatchObject({
        goalInstanceId,
        overlayStatus: "draft",
        wikiDiff: { domainPages: { added: [{ slug: "orders" }] } },
        questions: { answered: [{ questionId: "q-notify" }], reconcilingCount: 0 },
        canRelease: false,
      });
      expect(yield* encodeJson(briefing.value)).not.toContain('"_tag"');

      const overlay = (action: string) =>
        called(client, "approve_wiki_overlay", { conversation: sessionId, action });
      expect((yield* overlay("approve")).value).toEqual({
        action: "approve",
        goalInstanceId,
        overlayStatus: "approved",
      });
      expect((yield* overlay("reopen")).value).toMatchObject({ overlayStatus: "draft" });
    }),
  );
  it.effect("start_goal starts a Goal in a conversation or a new one in the folder", () =>
    Effect.gen(function* () {
      const { project, sessionId } = yield* freshProject();
      const { handle, token } = yield* endpoint;
      const client = yield* connected(handle, token);
      const start = (args: { readonly [argument: string]: JsonValue }) =>
        called(client, "start_goal", args);

      expect((yield* start({})).value).toMatchObject({ error: "invalid_input" });
      expect((yield* start({ folder: "/no/such/project/folder" })).value).toMatchObject({
        error: "project_not_found",
      });

      // A folder alone makes a new conversation of its project and moves it to Goal.
      const made = yield* start({ folder: project.root, title: "Made" });
      expect(made.refused).toBe(false);
      expect(made.value).toEqual({
        conversation: expect.any(String),
        projectId: project.id,
        phase: "planning",
        stageOnly: false,
        goalInstanceId: null,
      });

      // Chat moves to Goal with stageOnly; planning keeps it unless given.
      expect((yield* start({ conversation: sessionId, stageOnly: true })).value).toMatchObject({
        conversation: sessionId,
        phase: "planning",
        stageOnly: true,
      });
      expect((yield* start({ conversation: sessionId })).value).toMatchObject({
        phase: "planning",
        stageOnly: true,
      });
      expect((yield* start({ conversation: sessionId, stageOnly: false })).value).toMatchObject({
        phase: "planning",
        stageOnly: false,
      });

      // A running Goal is refused.
      yield* goalWithCards(sessionId);
      const workflows = yield* current(Workflows);
      yield* workflows.updatePlan(sessionId, {
        summary: "Cards",
        steps: [card("a")],
        risks: [],
        openQuestions: [],
        status: "ready",
      });
      yield* workflows.move(sessionId, "run");
      const running = yield* start({ conversation: sessionId });
      expect(running).toEqual({
        refused: true,
        value: { error: "goal_already_running", conversation: sessionId },
      });
    }),
  );

  it.effect(
    "list_provider_accounts, select_provider_account and set_model_selection inspect and switch accounts and models orthogonally",
    () =>
      Effect.gen(function* () {
        const selects = yield* Ref.make<ReadonlyArray<JsonValue>>([]);
        const modelCalls = yield* Ref.make<
          ReadonlyArray<
            | { readonly target: ModelRole | "default"; readonly model: ModelSelection | null }
            | {
                readonly target: "conversation";
                readonly sessionId: string;
                readonly model: SessionModelInput;
              }
          >
        >([]);
        const selectedId = yield* Ref.make("a1");
        const compatibleSelectedId = yield* Ref.make("c1");
        const real = createAppApi("http://app.test", () => Promise.reject(new Error("unused")));
        const profiles = (provider: "anthropic" | "openai") =>
          Effect.flatMap(Ref.get(selectedId), (selected) =>
            decodeAccounts({
              type: "subscription",
              profiles: (provider === "anthropic"
                ? [
                    { id: "a1", label: "Work" },
                    { id: "a2", label: "Home" },
                    { id: "a3", label: "home" },
                    { id: "a4", label: "Personal" },
                  ]
                : []
              ).map((profile) => ({
                ...profile,
                provider,
                selected: profile.id === selected,
                createdAt: 1,
              })),
              login: { type: "idle" },
            }).pipe(Effect.orDie),
          );
        const failure = Effect.fail(
          requestFailure({
            status: 503,
            code: "quota_status_unavailable",
            reason: "RequestRejected",
          }),
        );
        const roleModelsRef = yield* Ref.make<Record<ModelRole, ModelSelection | null>>({
          planner: null,
          executor: {
            provider: "anthropic",
            account: "a2",
            model: "claude",
            reasoningEffort: "low",
          },
          verifier: {
            provider: "openai-compatible",
            account: "c1",
            model: "local-verifier",
            reasoningEffort: "none",
          },
          skillRouter: null,
          improvement: {
            provider: "openai",
            model: "gpt-mini",
            reasoningEffort: "low",
          },
        });
        const api: EngineMcpApi = {
          ...real,
          version: Effect.succeed({ release: "test" }),
          subscriptionAccounts: profiles,
          selectAccount: (provider, accountId) =>
            Ref.update(selects, (all) => [...all, { provider, accountId }]).pipe(
              Effect.andThen(Ref.set(selectedId, accountId)),
              Effect.andThen(profiles(provider)),
            ),
          compatibleAccounts: Effect.map(Ref.get(compatibleSelectedId), (selected) => ({
            accounts: [
              { id: "c1", label: "Local GPU", selected: selected === "c1" },
              { id: "c2", label: "Lab Server", selected: selected === "c2" },
            ],
          })),
          selectCompatibleAccount: (accountId) =>
            Ref.update(selects, (all) => [
              ...all,
              { provider: "openai-compatible", accountId },
            ]).pipe(
              Effect.andThen(Ref.set(compatibleSelectedId, accountId)),
              Effect.andThen(
                Effect.succeed({
                  accounts: [
                    { id: "c1", label: "Local GPU", selected: accountId === "c1" },
                    { id: "c2", label: "Lab Server", selected: accountId === "c2" },
                  ],
                }),
              ),
            ),
          models: ({ provider, account }) =>
            provider === "openai"
              ? Effect.succeed({
                  models: [
                    {
                      provider: "openai",
                      id: "gpt-5.4",
                      displayName: "GPT-5.4",
                      defaultReasoningEffort: "medium",
                      supportedReasoningEfforts: ["low", "medium", "high"],
                    },
                  ],
                  selected: null,
                })
              : provider === "anthropic"
                ? Effect.succeed({
                    models: [
                      {
                        provider: "anthropic",
                        id: "claude",
                        displayName: "Claude",
                        defaultReasoningEffort: "medium",
                        supportedReasoningEfforts: ["low", "medium", "xhigh"],
                      },
                    ],
                    selected: {
                      provider: "anthropic",
                      model: "claude",
                      reasoningEffort: "high",
                    },
                  })
                : Effect.succeed({
                    models: [
                      {
                        provider: "openai-compatible",
                        id: account === "c2" ? "lab-model" : "local-verifier",
                        displayName: account === "c2" ? "Lab" : "Local",
                        defaultReasoningEffort: "none",
                        supportedReasoningEfforts: ["none"],
                      },
                    ],
                    selected: null,
                  }),
          accountQuota: (provider) =>
            provider === "anthropic"
              ? failure
              : Effect.succeed({ provider, checkedAt: "2026-12-18T00:00:00Z", accounts: [] }),
          selectedModel: (provider) =>
            Effect.succeed(
              provider === "anthropic"
                ? { provider, model: "claude", reasoningEffort: "high" }
                : null,
            ),
          kanbanSettings: Effect.map(Ref.get(roleModelsRef), (roles) => ({
            configured: null,
            effective: 2,
            projectOrder: [],
            roleModels: {
              planner: roles.planner,
              executor: roles.executor,
              verifier: roles.verifier,
            },
          })),
          skillRouterSettings: Effect.map(Ref.get(roleModelsRef), ({ skillRouter }) => ({
            model: skillRouter,
          })),
          improvementModelSettings: Effect.map(Ref.get(roleModelsRef), ({ improvement }) => ({
            model: improvement,
          })),
          setRoleModel: (role, selection) =>
            Ref.update(modelCalls, (all) => [...all, { target: role, model: selection }]).pipe(
              Effect.andThen(
                Ref.update(roleModelsRef, (current) => ({ ...current, [role]: selection })),
              ),
              Effect.andThen(Effect.succeed(selection)),
            ),
          setSessionModel: (sessionId, selection) =>
            Ref.update(modelCalls, (all) => [
              ...all,
              { target: "conversation" as const, sessionId, model: selection },
            ]).pipe(
              Effect.as({
                id: sessionId,
                projectId: "p1",
                permissionMode: "ask",
                model: selection,
              }),
            ),
          selectDefaultModel: (selection) =>
            Ref.update(modelCalls, (all) => [
              ...all,
              { target: "default" as const, model: selection },
            ]).pipe(Effect.as(selection)),
        };
        const { handle, token } = yield* fakeEndpoint(api);
        const client = yield* connected(handle, token);

        const listed = yield* called(client, "list_provider_accounts", { includeModels: true });
        expect(listed.refused).toBe(false);
        expect(listed.value).toMatchObject({
          providers: [
            {
              provider: "openai",
              profiles: [],
              quota: [],
              selectedModel: null,
              models: [{ id: "gpt-5.4" }],
            },
            {
              provider: "anthropic",
              quotaUnavailable: true,
              selectedModel: { model: "claude" },
              models: [{ id: "claude" }],
            },
          ],
          compatibleEndpoints: [
            { id: "c1", label: "Local GPU", selected: true, models: [{ id: "local-verifier" }] },
            { id: "c2", label: "Lab Server", selected: false, models: [{ id: "lab-model" }] },
          ],
          selectedCompatibleModel: null,
          roleSlots: {
            planner: {
              model: null,
              accountMode: "follows_selected_model",
              inheritsSelectedAccount: true,
            },
            executor: {
              model: { account: "a2" },
              accountMode: "pinned_account",
              inheritsSelectedAccount: false,
            },
            verifier: {
              model: { provider: "openai-compatible", account: "c1" },
              accountMode: "compatible_endpoint",
              inheritsSelectedAccount: false,
            },
            skillRouter: {
              model: null,
              accountMode: "off",
              inheritsSelectedAccount: false,
            },
            improvement: {
              model: { provider: "openai", model: "gpt-mini" },
              accountMode: "follows_provider_account",
              inheritsSelectedAccount: true,
            },
          },
        });

        const select = (provider: string, account: string) =>
          called(client, "select_provider_account", { provider, account });
        expect((yield* select("anthropic", "a2")).value).toMatchObject({
          providers: [
            {
              profiles: [
                { id: "a1", label: "Work", selected: false },
                { id: "a2", label: "Home", selected: true },
                { id: "a3", label: "home", selected: false },
                { id: "a4", label: "Personal", selected: false },
              ],
            },
          ],
        });
        expect((yield* select("anthropic", "PERSONAL")).refused).toBe(false);
        expect((yield* select("openai-compatible", "lab server")).value).toMatchObject({
          compatibleEndpoints: [
            { id: "c1", selected: false },
            { id: "c2", selected: true },
          ],
        });
        expect(yield* select("anthropic", "HOME")).toEqual({
          refused: true,
          value: {
            error: "account_ambiguous",
            accounts: [
              { id: "a2", label: "Home" },
              { id: "a3", label: "home" },
            ],
          },
        });
        expect(yield* select("anthropic", "nobody")).toEqual({
          refused: true,
          value: { error: "account_not_found", provider: "anthropic" },
        });
        expect(yield* Ref.get(selects)).toEqual([
          { provider: "anthropic", accountId: "a2" },
          { provider: "anthropic", accountId: "a4" },
          { provider: "openai-compatible", accountId: "c2" },
        ]);

        // set_model_selection updates each target orthogonally and resolves account labels to ids.
        const setPlanner = yield* called(client, "set_model_selection", {
          target: "planner",
          model: {
            provider: "anthropic",
            account: "PERSONAL",
            model: "claude",
            reasoningEffort: "xhigh",
          },
        });
        expect(setPlanner).toEqual({
          refused: false,
          value: {
            target: "planner",
            slot: {
              model: {
                provider: "anthropic",
                account: "a4",
                model: "claude",
                reasoningEffort: "xhigh",
              },
              accountMode: "pinned_account",
              inheritsSelectedAccount: false,
            },
          },
        });

        const setSkillRouter = yield* called(client, "set_model_selection", {
          target: "skillRouter",
          model: {
            provider: "openai-compatible",
            account: "lab server",
            model: "lab-model",
            reasoningEffort: "none",
          },
        });
        expect(setSkillRouter).toEqual({
          refused: false,
          value: {
            target: "skillRouter",
            slot: {
              model: {
                provider: "openai-compatible",
                account: "c2",
                model: "lab-model",
                reasoningEffort: "none",
              },
              accountMode: "compatible_endpoint",
              inheritsSelectedAccount: false,
            },
          },
        });

        const turnSkillRouterOff = yield* called(client, "set_model_selection", {
          target: "skillRouter",
          model: null,
        });
        expect(turnSkillRouterOff).toEqual({
          refused: false,
          value: {
            target: "skillRouter",
            slot: {
              model: null,
              accountMode: "off",
              inheritsSelectedAccount: false,
            },
          },
        });

        const setConversation = yield* called(client, "set_model_selection", {
          target: "conversation",
          conversation: "s1",
          model: { provider: "openai", model: "gpt-5.4", reasoningEffort: "high" },
        });
        expect(setConversation).toEqual({
          refused: false,
          value: {
            target: "conversation",
            conversation: "s1",
            model: { provider: "openai", model: "gpt-5.4", reasoningEffort: "high" },
          },
        });

        const setDefault = yield* called(client, "set_model_selection", {
          target: "default",
          model: {
            provider: "openai-compatible",
            account: "LOCAL GPU",
            model: "local-verifier",
            reasoningEffort: "none",
          },
        });
        expect(setDefault).toEqual({
          refused: false,
          value: {
            target: "default",
            model: {
              provider: "openai-compatible",
              account: "c1",
              model: "local-verifier",
              reasoningEffort: "none",
            },
          },
        });

        expect(
          yield* called(client, "set_model_selection", { target: "default", model: null }),
        ).toEqual({
          refused: true,
          value: { error: "invalid_input", target: "default" },
        });
        expect(
          yield* called(client, "set_model_selection", { target: "conversation", model: null }),
        ).toEqual({
          refused: true,
          value: { error: "invalid_input", target: "conversation" },
        });
        expect(
          yield* called(client, "set_model_selection", {
            target: "default",
            model: {
              provider: "anthropic",
              account: "a1",
              model: "claude",
              reasoningEffort: "high",
            },
          }),
        ).toEqual({
          refused: true,
          value: { error: "invalid_input", target: "default" },
        });
        expect(
          yield* called(client, "set_model_selection", {
            target: "executor",
            model: {
              provider: "anthropic",
              account: "HOME",
              model: "claude",
              reasoningEffort: "low",
            },
          }),
        ).toEqual({
          refused: true,
          value: {
            error: "account_ambiguous",
            accounts: [
              { id: "a2", label: "Home" },
              { id: "a3", label: "home" },
            ],
          },
        });
        expect(
          yield* called(client, "set_model_selection", {
            target: "executor",
            model: { provider: "anthropic", model: "claude", reasoningEffort: "low" },
          }),
        ).toEqual({
          refused: false,
          value: {
            target: "executor",
            slot: {
              model: { provider: "anthropic", model: "claude", reasoningEffort: "low" },
              accountMode: "follows_provider_account",
              inheritsSelectedAccount: true,
            },
          },
        });
        expect(yield* Ref.get(modelCalls)).toHaveLength(6);
      }),
  );
});
