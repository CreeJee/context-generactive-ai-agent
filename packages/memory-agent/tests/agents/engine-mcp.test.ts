import { GoalApproval } from "../../src/goals/contracts.ts";
import { type Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { Effect, FileSystem, Match, Option, Ref, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { expect } from "vite-plus/test";
import {
  type EngineApi,
  createEngineApi,
  requestFailure,
  type SessionModelInput,
  type GoalStateChange,
} from "../../src/acp/engine-api.ts";
import {
  type ConversationSettings,
  ConversationSettingsChange,
  ImageSettingsCommand,
  KagiCommand,
  BoardSettingsCommand,
  ScanCommand,
} from "../../src/api/engine-api/settings.ts";
import { EmbeddingChoice } from "../../src/settings/contracts.ts";
import { SubscriptionAccountsView } from "../../src/oauth/contracts.ts";
import type { ModelRole, ModelSelection } from "../../src/providers/contracts.ts";
import {
  type EngineMcpApi,
  makeEngineMcpHandler,
  pendingReasonCase,
} from "../../src/engine-mcp/server.ts";
import {
  GoalTaskFailure,
  GoalTaskPendingReason,
  GoalTaskDecisionRequestReason,
  VerdictFailure,
} from "../../src/goal-board/goal-task-failure-reasons.ts";
import type { JsonValue } from "../../src/json.ts";
import { GoalTaskAttempts } from "../../src/goal-board/goal-task-attempts.ts";
import { GoalMergeState } from "../../src/goal-board/contracts.ts";
import { GoalMergeSettingsStore } from "../../src/goal-board/goal-merge-settings.ts";
import {
  DecisionKind,
  DecisionOccasion,
  DeveloperDecisions,
} from "../../src/goal-board/developer-decision.ts";
import { connectClient } from "../../src/mcp/client.ts";
import { MemoryNodes } from "../../src/memory/nodes.ts";
import { DomainQuestions } from "../../src/questions/questions.ts";
import { SupervisedRetryHealth } from "../../src/runtime/supervised-retry.ts";
import { QueuedMessageState } from "../../src/queued-messages/queue-state.ts";
import { path } from "../../src/runtime/synchronous-path.ts";
import { Sessions } from "../../src/sessions/sessions.ts";
import { SubagentMessageSent } from "../../src/subagents/subagent-state.ts";
import { goalTask, goalInput } from "../../src/testing/goal-board.ts";
import { BoardAuthor } from "../../src/goals/goal-task.ts";
import { AdrStatus } from "../../src/wiki/contracts.ts";
import { ProjectVocabulary } from "../../src/projects/project-vocabulary.ts";
import { Wiki } from "../../src/wiki/wiki.ts";
import { GoalStates } from "../../src/goals/goal-state.ts";
import { TestEnv, testAgent } from "../support/test-env.ts";
import {
  current,
  encodeJson,
  freshProject,
  freshSession,
  goalWithGoalTasks,
  idleBoard,
  sdk,
} from "./agent-env.ts";
import { engineFetch } from "./engine-fetch.ts";

const url = "http://127.0.0.1:5173/mcp";

/** The endpoint over the open agent, and the token as a client reads it from the storage folder. */
const endpointWith = Effect.fnUntraced(function* (
  approvals: Option.Option<ReturnType<EngineApi["approvals"]>>,
) {
  const fetcher = yield* engineFetch;
  const api = createEngineApi("http://app.test", fetcher);
  const made = yield* approvals.pipe(
    Option.match({
      onNone: () => api,
      onSome: (pending) => ({ ...api, approvals: () => pending }),
    }),
    makeEngineMcpHandler,
    current,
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

/** The Goal tasks' titles of a read board, in order. */
const goalTaskTitles = Schema.decodeUnknownEffect(
  Schema.Struct({ goalTasks: Schema.Array(Schema.Struct({ title: Schema.String })) }),
);

/** Each listed Goal's place in its project's Goal Execution Order, by conversation. */
const goalExecutionOrders = Schema.decodeUnknownEffect(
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

const reviewedApproval = Effect.fnUntraced(function* (client: Client, conversation: string) {
  const read = yield* called(client, "read_goal_board", { conversation });
  const { approval } = yield* Schema.decodeUnknownEffect(Schema.Struct({ approval: GoalApproval }))(
    read.value,
  );
  return approval;
});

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

  it.effect(
    "a Goal task's stop keeps every field, DecisionRequested's own reason under decisionRequestReason",
    () =>
      Effect.gen(function* () {
        const decisionRequested = yield* pendingReasonCase(
          GoalTaskPendingReason.cases.DecisionRequested.make({
            reason: GoalTaskDecisionRequestReason.cases.MissingPrerequisite.make({
              note: "needs s3",
            }),
          }),
        );
        expect(decisionRequested).toEqual({
          reason: "DecisionRequested",
          decisionRequestReason: { type: "MissingPrerequisite", note: "needs s3" },
        });
        const backoff = yield* pendingReasonCase(
          GoalTaskPendingReason.cases.RetryBackoff.make({
            failure: GoalTaskFailure.cases.Defect.make({}),
          }),
        );
        expect(backoff).toEqual({ reason: "RetryBackoff", failure: { type: "Defect" } });
      }),
  );

  it.effect("an MCP client lists the Goals, reads a board and changes its Goal tasks", () =>
    Effect.gen(function* () {
      const { project } = yield* TestEnv;
      const sessionId = yield* freshSession;
      const draftId = yield* freshSession;
      yield* current(
        Effect.gen(function* () {
          const goalStates = yield* GoalStates;
          yield* goalStates.move(draftId, "goal");
          yield* goalStates.writeGoal(draftId, goalInput);
          yield* goalStates.move(sessionId, "goal");
          yield* goalStates.writeGoal(sessionId, goalInput);
          yield* goalStates.writePlan(sessionId, {
            summary: "Goal tasks",
            goalTasks: [goalTask("a"), goalTask("b")],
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
              requester: { name: "helper" },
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
        "edit_goal_board",
        "answer_developer_decision",
        "find_memory",
        "read_evidence",
        "trace_evidence",
        "list_wiki",
        "read_wiki_page",
        "read_vocabulary",
        "edit_vocabulary",
        "read_domain_questions",
        "answer_domain_question",
        "read_goal_merge_briefing",
        "approve_wiki_overlay",
        "list_provider_accounts",
        "select_provider_account",
        "edit_model_selection",
        "read_engine_settings",
        "edit_engine_settings",
        "list_projects",
        "read_project",
        "edit_project",
        "edit_provider_account",
        "read_subagents",
        "control_memory_batches",
        "control_conversation",
      ]);
      expect(tools.find((tool) => tool.name === "wait_goal_board")?.annotations).toMatchObject({
        readOnlyHint: true,
        openWorldHint: false,
      });
      const answerDecision = tools.find((tool) => tool.name === "answer_developer_decision");
      for (const word of ["GoalMergeReview", "merge", "create_pr", "manual_merge", "rework"])
        expect(answerDecision?.description).toContain(word);
      // Clients read the arguments as an object of JSON Schema; the change is one of its shapes.
      const change = tools.find((tool) => tool.name === "edit_goal_board")?.inputSchema;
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
                goal: { statement: "Run Goal tasks", status: "active" },
                plan: expect.objectContaining({ status: "draft" }),
                boardRunning: false,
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
          goal: { statement: "Run Goal tasks", status: "active" },
          plan: null,
          order: null,
          boardRunning: false,
          counts: {
            backlog: 0,
            ready: 0,
            in_progress: 0,
            verify: 0,
            developer_decision: 0,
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
        goal: { statement: "Run Goal tasks" },
        plan: { status: "draft" },
        boardRunning: false,
        goalTasks: [
          { number: 1, id: "a", title: "Goal task a", suspended: false, awaitingApproval: false },
          { number: 2, id: "b", title: "Goal task b" },
        ],
        approvals: [
          {
            id: "approval-1",
            requester: { kind: "subagent", name: "helper" },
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
        goalTasks: [
          {
            description: expect.any(String),
            acceptanceCriteria: expect.any(Array),
            failures: 0,
            notBefore: null,
            pendingReason: null,
            commitSha: null,
          },
          { id: "b" },
        ],
      });
      expect(read.value).toHaveProperty("goalInstanceId");
      expect(read.value).toHaveProperty("decisions");
      expect(read.value).toMatchObject({
        goalTasks: [
          { status: expect.any(String), dependsOn: expect.any(Array) },
          { status: expect.any(String), dependsOn: expect.any(Array) },
        ],
      });

      // The 요약 뷰 keeps only the listed fields on each Goal task.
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
        "suspended",
        "awaitingApproval",
        "failures",
        "notBefore",
        "pendingReason",
        "commitSha",
      ];
      const summaryGoalTasks = yield* Schema.decodeUnknownEffect(
        Schema.Struct({ goalTasks: Schema.Array(Schema.Record(Schema.String, Schema.Unknown)) }),
      )(summary.value);
      expect(summaryGoalTasks.goalTasks).toHaveLength(2);
      for (const shown of summaryGoalTasks.goalTasks) {
        expect(Object.keys(shown).every((key) => summaryKeys.includes(key))).toBe(true);
        expect(Object.keys(shown)).toEqual(
          expect.arrayContaining(summaryKeys.filter((key) => key !== "risk")),
        );
      }

      const added = yield* called(client, "edit_goal_board", {
        conversation: sessionId,
        change: { action: "add", title: "  Write the docs  ", description: "For the page" },
      });
      expect(added.value).toMatchObject({
        changed: "add",
        goalTask: null,
        now: { number: 3, title: "Write the docs", description: "For the page" },
        requested: false,
      });
      const moved = yield* called(client, "edit_goal_board", {
        conversation: sessionId,
        change: { action: "move", goalTask: "#3", to: "a" },
      });
      expect(moved.value).toMatchObject({ goalTask: { number: 3 }, now: { number: 1 } });

      // Refusals are the tool's answer, with the code; nothing changed.
      // A draft Plan's waiting Goal task can be suspended before the board runs.
      expect(
        (yield* called(client, "edit_goal_board", {
          conversation: sessionId,
          change: { action: "suspend", goalTask: "b" },
        })).value,
      ).toMatchObject({ now: { id: "b", suspended: true } });
      expect(
        (yield* called(client, "edit_goal_board", {
          conversation: sessionId,
          change: { action: "resume", goalTask: "b" },
        })).value,
      ).toMatchObject({ now: { id: "b", suspended: false } });
      const missing = yield* called(client, "edit_goal_board", {
        conversation: sessionId,
        change: { action: "cancel", goalTask: "#9" },
      });
      expect(missing).toEqual({
        refused: true,
        value: { error: "goal_task_not_found", goalTask: "#9" },
      });
      expect(
        (yield* called(client, "read_goal_board", { conversation: "no-such-conversation" })).value,
      ).toEqual({ error: "session_not_found" });

      const cancelled = yield* called(client, "edit_goal_board", {
        conversation: sessionId,
        change: { action: "cancel", goalTask: "b" },
      });
      expect(cancelled.value).toMatchObject({
        changed: "cancel",
        goalTask: { id: "b" },
        now: null,
      });

      const memory = yield* called(client, "find_memory", {
        query: "goalTasks",
        folder: project.root,
      });
      expect(memory.refused).toBe(false);
      expect(memory.value).toHaveProperty("matches");
    }),
  );

  it.effect("read_evidence and trace_evidence read memory nodes of the folder's project only", () =>
    Effect.gen(function* () {
      const { project, session } = yield* TestEnv;
      const other = yield* freshProject();
      const append = (projectId: string, sessionId: string, text: string) =>
        current(
          Effect.flatMap(MemoryNodes, (memoryNodes) =>
            memoryNodes.append({ projectId, sessionId, kind: "user", text }),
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

      // A memory node of another project is not found through this folder.
      for (const tool of ["read_evidence", "trace_evidence"]) {
        expect(yield* called(client, tool, { id: there.id, folder: project.root })).toEqual({
          refused: true,
          value: { error: "not_found", id: there.id },
        });
      }
    }),
  );

  it.effect(
    "edit_goal_board edits a Goal task, transfers one, orders the Goal and closes the Plan",
    () =>
      Effect.gen(function* () {
        const { project, sessionId: otherId } = yield* freshProject();
        const sessionId = yield* Sessions.pipe(
          Effect.flatMap((sessions) => sessions.create(project.id)),
          Effect.map(({ id }) => id),
          current,
        );
        yield* goalWithGoalTasks(sessionId);
        yield* goalWithGoalTasks(otherId);
        const { handle, token } = yield* endpoint;
        const client = yield* connected(handle, token);
        const change = (changed: { readonly [field: string]: JsonValue }) =>
          called(client, "edit_goal_board", { conversation: sessionId, change: changed });

        // Only the fields given change; Goal task names resolve to ids; null clears a contract field.
        const edited = yield* change({
          action: "edit",
          goalTask: "#3",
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
        expect((yield* change({ action: "edit", goalTask: "c", risk: null })).value).toMatchObject({
          now: expect.not.objectContaining({ risk: expect.anything() }),
        });
        expect(yield* change({ action: "edit", goalTask: "c" })).toEqual({
          refused: true,
          value: { error: "nothing_to_change" },
        });
        expect((yield* change({ action: "edit", goalTask: "c", dependsOn: ["#7"] })).value).toEqual(
          {
            error: "goal_task_not_found",
            goalTask: "#7",
          },
        );

        // A Goal task nobody waits for goes to the end of another conversation's Plan of the project.
        expect((yield* change({ action: "transfer", goalTask: "a", to: otherId })).value).toEqual({
          error: "goal_task_has_dependents",
        });
        const transferred = yield* change({
          action: "transfer",
          goalTask: "c",
          to: otherId.slice(0, 6),
        });
        expect(transferred.value).toMatchObject({
          changed: "transfer",
          goalTask: { id: "c" },
          now: null,
          other: { conversation: otherId, title: null },
        });
        const otherBoard = yield* called(client, "read_goal_board", { conversation: otherId });
        expect(
          (yield* goalTaskTitles(otherBoard.value)).goalTasks.map(({ title }) => title),
        ).toEqual(["Goal task a", "Goal task b", "Goal task c", "Write the docs"]);
        expect((yield* change({ action: "transfer", goalTask: "b", to: "nowhere" })).value).toEqual(
          {
            error: "conversation_not_found",
            conversation: "nowhere",
          },
        );

        // The Goal goes in front of the other in the project's order, then last.
        const orderOf = Effect.gen(function* () {
          const { value } = yield* called(client, "list_goals", { folder: project.root });
          return Object.fromEntries(
            (yield* goalExecutionOrders(value)).projects.flatMap(({ goals }) =>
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
        expect(
          (yield* change({ action: "start", approval: yield* reviewedApproval(client, sessionId) }))
            .value,
        ).toEqual({ error: "plan_not_executing" });
        expect((yield* change({ action: "restart" })).value).toEqual({
          error: "board_not_running",
        });
        expect((yield* change({ action: "retarget" })).value).toEqual({
          error: "board_not_running",
        });
        expect((yield* change({ action: "wait", goal: otherId })).value).toEqual({
          error: "board_not_running",
        });
        expect((yield* change({ action: "reverify" })).value).toMatchObject({
          changed: "reverify",
          goalTask: null,
        });

        expect((yield* change({ action: "close" })).value).toMatchObject({
          changed: "close",
          board: { plan: { status: "closed" } },
        });
        expect((yield* change({ action: "edit", goalTask: "a", title: "Later" })).value).toEqual({
          error: "plan_closed",
        });
      }),
  );

  it.effect(
    "answer_developer_decision answers a Goal task's decision; a running board waits for a Goal",
    () =>
      Effect.gen(function* () {
        const { project, sessionId: otherId } = yield* freshProject();
        const sessionId = yield* Sessions.pipe(
          Effect.flatMap((sessions) => sessions.create(project.id)),
          Effect.map(({ id }) => id),
          current,
        );
        const goalInstanceId = yield* goalWithGoalTasks(sessionId);
        const otherGoal = yield* goalWithGoalTasks(otherId);
        const asked = yield* current(
          Effect.flatMap(DeveloperDecisions, (decisions) =>
            decisions.request({
              sessionId,
              goalInstanceId,
              goalTaskId: "a",
              occasion: DecisionOccasion.RetryExhausted({ attemptNo: 3 }),
              kind: DecisionKind.cases.RetryExhausted.make({ attempts: 3 }),
              author: BoardAuthor.cases.Run.make({ runId: "run-mcp-test" }),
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
              goalTask: "a",
              kind: "RetryExhausted",
              facts: { attempts: 3 },
              factsChanged: false,
              choices: ["requeue", "stop"],
            },
          ],
        });
        expect(yield* encodeJson(read.value)).not.toContain("_tag");

        const answer = (decision: string, choice: string) =>
          called(client, "answer_developer_decision", {
            conversation: sessionId,
            decision,
            choice,
          });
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
          goalTask: { id: "a", status: "developer_decision" },
          now: { id: "a", status: "ready" },
          board: { decisions: [] },
        });

        // A board that runs: it suspends a Goal task and waits for another Goal of the project.
        yield* idleBoard({ goalInstanceId, projectRoot: project.root });
        yield* idleBoard({ goalInstanceId: otherGoal, projectRoot: project.root });
        const change = (changed: { readonly [field: string]: JsonValue }) =>
          called(client, "edit_goal_board", { conversation: sessionId, change: changed });
        expect((yield* change({ action: "suspend", goalTask: "b" })).value).toMatchObject({
          now: { id: "b", suspended: true },
        });
        expect((yield* change({ action: "wait", goal: otherId.slice(0, 8) })).value).toMatchObject({
          changed: "wait",
          other: { conversation: otherId },
          board: {
            boardRunning: true,
            running: {
              orchestrationStopped: false,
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
            orchestrationStopped: false,
            paused: expect.any(Boolean),
            unverifiedGoalTasks: expect.any(Array),
            unverifiedExpectedResults: expect.any(Array),
            targetBranch: null,
            otherGoals: [{ conversation: otherId, waitedFor: true }],
            goalInstanceId,
            mode: "sequential",
            goalBranch: null,
            plannerStalled: false,
            waitingOn: [otherGoal],
            allGoalTasksSuspended: expect.any(Boolean),
            merge: null,
            unverifiedGoal: null,
          },
          goalTasks: expect.arrayContaining([
            expect.objectContaining({ id: "b", suspended: true, failures: 0, commitSha: null }),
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
        // The Goal tasks run in the project's own folder one at a time: there is no branch to move.
        expect((yield* change({ action: "retarget" })).value).toEqual({ error: "not_worktree" });
      }),
  );
  it.effect(
    "edit_goal_board suspends before the board runs, starts, pauses, resumes and requeues through decisions",
    () =>
      Effect.gen(function* () {
        const { project, sessionId } = yield* freshProject();
        const goalInstanceId = yield* goalWithGoalTasks(sessionId);
        const goalStates = yield* current(GoalStates);
        yield* goalStates.writePlan(sessionId, {
          summary: "Goal tasks",
          goalTasks: [goalTask("a"), goalTask("b"), goalTask("c")],
          risks: [],
          openQuestions: [],
          status: "ready",
        });
        // The engine calls that would start real work are recorded instead.
        const calls = yield* Ref.make<ReadonlyArray<GoalStateChange | string>>([]);
        const record = (call: GoalStateChange | string) =>
          Ref.update(calls, (done) => [...done, call]);
        const stopped = yield* Ref.make(false);
        const fetcher = yield* engineFetch;
        const api = createEngineApi("http://app.test", fetcher);
        const made = yield* current(
          makeEngineMcpHandler({
            ...api,
            runningBoard: (id) =>
              Effect.zipWith(Ref.get(stopped), api.runningBoard(id), (isStopped, summary) =>
                summary.active && isStopped
                  ? {
                      ...summary,
                      orchestration: SupervisedRetryHealth.cases.Exhausted.make({ error: "test" }),
                    }
                  : summary,
              ),
            changeGoalState: (_id, change) => Effect.as(record(change), null),
            startBoard: () =>
              Effect.as(record("startBoard"), { goalInstanceId, mode: "sequential" as const }),
            restartGoalOrchestration: () =>
              Effect.as(record("restartGoalOrchestration"), { restarted: true as const }),
          }),
        );
        const token = (yield* (yield* FileSystem.FileSystem).readFileString(made.tokenFile)).trim();
        const client = yield* connected(made.handle, token);
        const change = (changed: { readonly [field: string]: JsonValue }) =>
          called(client, "edit_goal_board", { conversation: sessionId, change: changed });
        const lastCall = Effect.map(Ref.get(calls), (done) => done.at(-1));

        // A ready Plan with no Goal board suspends and resumes its waiting Goal tasks.
        expect((yield* change({ action: "suspend", goalTask: "b" })).value).toMatchObject({
          board: { boardRunning: false },
          now: { id: "b", suspended: true },
        });
        expect((yield* change({ action: "resume", goalTask: "b" })).value).toMatchObject({
          now: { id: "b", suspended: false },
        });

        // start approves a ready Plan (Move run); an executing Plan without a board starts its board.
        expect((yield* change({ action: "start" })).value).toEqual({ error: "plan_outdated" });
        const approval = yield* reviewedApproval(client, sessionId);
        yield* change({ action: "start", approval });
        expect(yield* lastCall).toMatchObject({ move: "run", approval });
        yield* goalStates.move(sessionId, "run");
        yield* change({ action: "start", approval: yield* reviewedApproval(client, sessionId) });
        expect(yield* lastCall).toBe("startBoard");
        yield* change({ action: "pause" });
        expect(yield* lastCall).toMatchObject({ goalAction: "pause" });
        yield* change({ action: "resume" });
        expect(yield* lastCall).toMatchObject({ goalAction: "resume" });

        const decisions = yield* current(DeveloperDecisions);
        const author = BoardAuthor.cases.Run.make({ runId: "run-mcp-test" });
        const retryExhausted = (goalTaskId: string) =>
          decisions.request({
            sessionId,
            goalInstanceId,
            goalTaskId,
            occasion: DecisionOccasion.RetryExhausted({ attemptNo: 3 }),
            kind: DecisionKind.cases.RetryExhausted.make({ attempts: 3 }),
            author,
          });
        yield* retryExhausted("a");
        const impact = yield* decisions.request({
          sessionId,
          goalInstanceId,
          goalTaskId: "b",
          occasion: DecisionOccasion.ImpactUnclear({ fromVersion: 1, toVersion: 2 }),
          kind: DecisionKind.cases.ImpactUnclear.make({ fromGoalVersion: 1, toGoalVersion: 2 }),
          author,
        });
        yield* retryExhausted("c");
        // requeue answers a Goal task's RetryExhausted decision with requeue.
        expect((yield* change({ action: "requeue", goalTask: "a" })).value).toMatchObject({
          now: { id: "a", status: "ready" },
        });
        // Another decision kind on the Goal task waits for its own answer.
        expect((yield* change({ action: "requeue", goalTask: "b" })).value).toEqual({
          error: "decision_pending",
          goalTask: "b",
          decision: impact.requestId,
        });
        // A plain blocked Goal task is requeued by the board; a stopped orchestration runs again after it.
        // A Goal task with a GoalTaskPendingReason stop answers it under plain keys, with no _tag.
        const backoff = current(GoalTaskAttempts).pipe(
          Effect.flatMap((attempts) =>
            attempts.updateProgress(goalInstanceId, "c", (progress) => ({
              ...progress,
              reason: GoalTaskPendingReason.cases.RetryBackoff.make({
                failure: GoalTaskFailure.cases.Defect.make({}),
              }),
            })),
          ),
        );
        yield* idleBoard({ goalInstanceId, projectRoot: project.root });
        yield* backoff;
        const stoppedAnswer = yield* called(client, "answer_developer_decision", {
          conversation: sessionId,
          decision: "c",
          choice: "stop",
        });
        expect(yield* encodeJson(stoppedAnswer.value)).not.toContain('"_tag"');
        expect(stoppedAnswer.value).toMatchObject({
          goalTask: { pendingReason: { reason: "RetryBackoff" } },
        });
        yield* Ref.set(stopped, true);
        yield* backoff;
        const requeued = yield* change({ action: "requeue", goalTask: "c" });
        expect(yield* encodeJson(requeued.value)).not.toContain('"_tag"');
        expect(requeued.value).toMatchObject({
          goalTask: { id: "c", status: "blocked", pendingReason: { reason: "RetryBackoff" } },
          now: { id: "c", status: "ready" },
        });
        expect(yield* lastCall).toBe("restartGoalOrchestration");
      }),
  );

  it.effect("a superseded ADR reads with its status under plain keys, no _tag", () =>
    Effect.gen(function* () {
      const { project } = yield* TestEnv;
      yield* current(
        Effect.gen(function* () {
          const wiki = yield* Wiki;
          yield* wiki.overlay.saveAdr(project.id, "goal-adr-seed", {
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
  it.effect(
    "a word saved from outside the engine is in the vocabulary an outside agent reads",
    () =>
      Effect.gen(function* () {
        const { project } = yield* freshProject();
        const { handle, token } = yield* endpoint;
        const client = yield* connected(handle, token);
        const entries = [
          {
            koreanName: "주문",
            meaning: "What a customer asked for.",
            source: "user",
            reference: "said so",
          },
        ];
        expect(
          (yield* called(client, "edit_vocabulary", { folder: project.root, entries })).value,
        ).toEqual({ savedEntries: ["주문"], totalEntries: 1 });
        const prompt = yield* current(
          Effect.flatMap(ProjectVocabulary, (vocabulary) =>
            vocabulary.promptForExternalAgent(project.id),
          ),
        );
        expect(prompt).toContain("- 주문: What a customer asked for.");
        expect(prompt).toContain("edit_vocabulary");
      }),
  );
  it.effect(
    "read_vocabulary gives every entry, and a call with a field of another name is not half done",
    () =>
      Effect.gen(function* () {
        const { project } = yield* freshProject();
        const { handle, token } = yield* endpoint;
        const client = yield* connected(handle, token);
        const folder = project.root;
        const word = { meaning: "m", source: "document", reference: "README.md" };
        yield* called(client, "edit_vocabulary", {
          folder,
          entries: [
            { ...word, koreanName: "환불", englishName: "Refund" },
            { ...word, koreanName: "주문" },
          ],
        });
        // An entry reads the same whether it has an English name or not.
        const entry = {
          meaning: "m",
          forbiddenSynonyms: [],
          provenance: { source: "user", quote: "document: README.md" },
          fromOverlay: false,
        };
        const everyEntry = [
          { ...entry, koreanName: "주문", englishName: null },
          { ...entry, koreanName: "환불", englishName: "Refund" },
        ];
        expect((yield* called(client, "read_vocabulary", { folder })).value).toMatchObject({
          entries: everyEntry,
        });
        expect(
          (yield* called(client, "read_vocabulary", { folder, query: "주" })).value,
        ).toMatchObject({ entries: [everyEntry[0]] });
        expect((yield* called(client, "list_wiki", { folder })).value).toMatchObject({
          vocabularyEntryCount: 2,
        });

        const { tools } = yield* sdk(() => client.listTools());
        expect(tools.find(({ name }) => name === "edit_vocabulary")?.inputSchema).toMatchObject({
          type: "object",
          additionalProperties: false,
        });
        const refused = yield* sdk(() =>
          client.callTool({
            name: "edit_vocabulary",
            arguments: { folder, terms: [{ ...word, term: "주문" }], remove: ["주문"] },
          }),
        );
        expect(refused.isError).toBe(true);
        expect((yield* called(client, "read_vocabulary", { folder })).value).toMatchObject({
          entries: everyEntry,
        });
      }),
  );
  it.effect("list_wiki names the Goal Overlay's status and its conflicts under plain keys", () =>
    Effect.gen(function* () {
      const { project, sessionId } = yield* freshProject();
      const goalInstanceId = yield* goalWithGoalTasks(sessionId);
      const entry = {
        koreanName: "주문",
        englishName: "order",
        meaning: "m",
        forbiddenSynonyms: [],
        provenance: { source: "user" as const, quote: "q" },
      };
      yield* current(
        Effect.gen(function* () {
          const wiki = yield* Wiki;
          yield* wiki.overlay.saveVocabularyEntry(project.id, goalInstanceId, entry);
          yield* wiki.overlay.saveVocabularyEntry(project.id, "goal-other", {
            ...entry,
            englishName: "purchase",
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
  it.effect(
    "list_wiki and read_wiki_page expose non-normative knowledge and challenged provenance",
    () =>
      Effect.gen(function* () {
        const { project, sessionId } = yield* freshProject();
        yield* current(
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            yield* sql`INSERT INTO memory_nodes (id, project_id, session_id, kind, text, created_at)
              VALUES ('src-n1', ${project.id}, ${sessionId}, 'user', '옛 기준', '2026-01-01T00:00:00Z'),
                     ('fix-n2', ${project.id}, ${sessionId}, 'user', '새 기준', '2026-01-02T00:00:00Z')`;
            yield* sql`INSERT INTO interpretations (memory_node_id, kind, target_id, status, reason, model, created_at)
              VALUES ('fix-n2', 'corrects', 'src-n1', 'applied', '정책 변경', 'test', '2026-01-02T00:00:00Z')`;
            const wiki = yield* Wiki;
            yield* wiki.overlay.saveKnowledgeArticle(project.id, "goal-k1", {
              slug: "invoice-settlement",
              title: "Goal 태스크 정산 배경",
              summary: "정산 주기 개요",
              body: "카드사 정산은 영업일 단위로 이뤄진다.",
              provenance: { source: "memory", quote: "옛 기준", memoryNodeId: "src-n1" },
              relatedDomainSlugs: [],
            });
            yield* wiki.promoteOverlay("goal-k1");
          }),
        );
        const { handle, token } = yield* endpoint;
        const client = yield* connected(handle, token);
        const listed = yield* called(client, "list_wiki", { folder: project.root });
        expect(listed.value).toMatchObject({
          knowledgeArticles: [{ slug: "invoice-settlement", title: "Goal 태스크 정산 배경" }],
          challengedProvenance: ["src-n1"],
        });
        const article = yield* called(client, "read_wiki_page", {
          folder: project.root,
          kind: "knowledge_article",
          slug: "invoice-settlement",
        });
        expect(article.value).toMatchObject({
          kind: "knowledge_article",
          page: { slug: "invoice-settlement", title: "Goal 태스크 정산 배경" },
        });
      }),
  );
  it.effect("question, briefing and Overlay tools act on a conversation's Goal", () =>
    Effect.gen(function* () {
      const { project, sessionId } = yield* freshProject();
      const goalInstanceId = yield* goalWithGoalTasks(sessionId);
      const choices = [
        { id: "email", label: "이메일", experience: "메일로 받는다", buildCost: "작다" },
        { id: "sms", label: "문자", experience: "문자로 받는다", buildCost: "크다" },
      ];
      yield* current(
        Effect.gen(function* () {
          const store = yield* DomainQuestions;
          yield* store.saveQuestion(project.id, goalInstanceId, {
            questionId: "q-notify",
            recipientRole: "운영 담당자",
            origin: "new_spec",
            question: "알림은 어떻게 받으시겠어요?",
            context: "주문이 들어오면 알린다",
            choices,
            defaultChoiceId: "email",
            defaultRationale: "가장 빨리 만든다",
            affectedRuleIds: [],
            affectedGoalTaskIds: [],
          });
          yield* (yield* Wiki).overlay.saveDomainPage(project.id, goalInstanceId, {
            slug: "orders",
            title: "주문",
            summary: "주문을 받는다",
          });
        }),
      );
      const { handle, token } = yield* endpoint;
      const client = yield* connected(handle, token);

      const bundle = yield* called(client, "read_domain_questions", { conversation: sessionId });
      expect(bundle.value).toMatchObject({
        questions: [
          { questionId: "q-notify", number: 1, answer: null, effectiveChoiceId: "email" },
        ],
        reconciling: [],
        bundles: [{ recipientRole: "운영 담당자", questionIds: ["q-notify"] }],
      });
      expect(yield* encodeJson(bundle.value)).toContain("[운영 담당자님께 드리는 질문]");
      const projectBundle = yield* called(client, "read_domain_questions", {
        folder: project.root,
        recipientRole: "운영 담당자",
      });
      expect(projectBundle.value).toMatchObject({
        projectId: project.id,
        questions: [{ questionId: "q-notify", goalInstanceId, conversation: sessionId }],
      });
      const filteredEmpty = yield* called(client, "read_domain_questions", {
        folder: project.root,
        recipientRole: "없는 역할",
      });
      expect(filteredEmpty.value).toMatchObject({ questions: [] });
      expect(
        (yield* called(client, "read_domain_questions", { conversation: "nowhere" })).value,
      ).toEqual({ error: "conversation_not_found", conversation: "nowhere" });

      const answer = (question: string, choiceId: string) =>
        called(client, "answer_domain_question", {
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
      // No Goal task started and the board does not run: the answer applies at once.
      expect((yield* answer("#1", "sms")).value).toMatchObject({
        question: "q-notify",
        answer: { choiceId: "sms", resolution: "applied_pre_merge" },
      });

      const briefing = yield* called(client, "read_goal_merge_briefing", {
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
        Effect.gen(function* () {
          const wiki = yield* current(Wiki);
          const specVersion = yield* wiki.specVersion(project.id, goalInstanceId);
          return yield* called(client, "approve_wiki_overlay", {
            conversation: sessionId,
            action,
            specVersion,
          });
        });
      // The board's merge failed its Goal-level verification: locking the spec starts it over.
      yield* idleBoard({ goalInstanceId, projectRoot: project.root });
      const mergeSettingsStore = yield* current(GoalMergeSettingsStore);
      yield* mergeSettingsStore.setMerge(
        goalInstanceId,
        GoalMergeState.cases.VerifyFailed.make({
          head: "0".repeat(40),
          verdict: VerdictFailure.cases.Rejected.make({ note: "spec" }),
        }),
      );
      expect((yield* overlay("approve")).value).toEqual({
        action: "approve",
        goalInstanceId,
        overlayStatus: "approved",
      });
      const mergeSettings = yield* mergeSettingsStore.get(goalInstanceId);
      expect(Option.map(mergeSettings, ({ merge }) => merge)).toEqual(Option.some(null));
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
      yield* goalWithGoalTasks(sessionId);
      const goalStates = yield* current(GoalStates);
      yield* goalStates.writePlan(sessionId, {
        summary: "Goal tasks",
        goalTasks: [goalTask("a")],
        risks: [],
        openQuestions: [],
        status: "ready",
      });
      yield* goalStates.move(sessionId, "run");
      const running = yield* start({ conversation: sessionId });
      expect(running).toEqual({
        refused: true,
        value: { error: "goal_already_running", conversation: sessionId },
      });
    }),
  );

  it.effect(
    "list_provider_accounts, select_provider_account and edit_model_selection inspect and switch accounts and models orthogonally",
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
        const compatibleEndpointSelectedId = yield* Ref.make("c1");
        const real = createEngineApi("http://app.test", () => Promise.reject(new Error("unused")));
        const accounts = (provider: "anthropic" | "openai") =>
          Effect.flatMap(Ref.get(selectedId), (selected) =>
            decodeAccounts({
              type: "subscription",
              accounts: (provider === "anthropic"
                ? [
                    { id: "a1", label: "Work" },
                    { id: "a2", label: "Home" },
                    { id: "a3", label: "home" },
                    { id: "a4", label: "Personal" },
                  ]
                : []
              ).map((account) => ({
                ...account,
                provider,
                selected: account.id === selected,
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
          goalTaskAgent: {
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
          skillSelection: null,
          improvement: {
            provider: "openai",
            model: "gpt-mini",
            reasoningEffort: "low",
          },
        });
        const api: EngineMcpApi = {
          ...real,
          version: Effect.succeed({ release: "test" }),
          subscriptionAccounts: accounts,
          selectAccount: (provider, accountId) =>
            Ref.update(selects, (all) => [...all, { provider, accountId }]).pipe(
              Effect.andThen(Ref.set(selectedId, accountId)),
              Effect.andThen(accounts(provider)),
            ),
          compatibleEndpoints: Effect.map(Ref.get(compatibleEndpointSelectedId), (selected) => ({
            accounts: [
              { id: "c1", label: "Local GPU", selected: selected === "c1" },
              { id: "c2", label: "Lab Server", selected: selected === "c2" },
            ],
          })),
          selectCompatibleEndpoint: (accountId) =>
            Ref.update(selects, (all) => [
              ...all,
              { provider: "openai-compatible", accountId },
            ]).pipe(
              Effect.andThen(Ref.set(compatibleEndpointSelectedId, accountId)),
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
          boardSettings: Effect.map(Ref.get(roleModelsRef), (roles) => ({
            configured: null,
            effective: 2,
            projectOrder: [],
            roleModels: {
              planner: roles.planner,
              goalTaskAgent: roles.goalTaskAgent,
              verifier: roles.verifier,
            },
          })),
          skillSelectionSettings: Effect.map(Ref.get(roleModelsRef), ({ skillSelection }) => ({
            model: skillSelection,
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
              accounts: [],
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
          selectedCompatibleEndpointModel: null,
          roleSlots: {
            planner: {
              model: null,
              accountMode: "follows_selected_model",
              inheritsSelectedAccount: true,
            },
            goalTaskAgent: {
              model: { account: "a2" },
              accountMode: "pinned_account",
              inheritsSelectedAccount: false,
            },
            verifier: {
              model: { provider: "openai-compatible", account: "c1" },
              accountMode: "compatible_endpoint",
              inheritsSelectedAccount: false,
            },
            skillSelection: {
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
              accounts: [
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

        // edit_model_selection updates each target orthogonally and resolves account labels to ids.
        const setPlanner = yield* called(client, "edit_model_selection", {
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

        const setSkillSelection = yield* called(client, "edit_model_selection", {
          target: "skillSelection",
          model: {
            provider: "openai-compatible",
            account: "lab server",
            model: "lab-model",
            reasoningEffort: "none",
          },
        });
        expect(setSkillSelection).toEqual({
          refused: false,
          value: {
            target: "skillSelection",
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

        const skillSelectionOff = yield* called(client, "edit_model_selection", {
          target: "skillSelection",
          model: null,
        });
        expect(skillSelectionOff).toEqual({
          refused: false,
          value: {
            target: "skillSelection",
            slot: {
              model: null,
              accountMode: "off",
              inheritsSelectedAccount: false,
            },
          },
        });

        const setConversation = yield* called(client, "edit_model_selection", {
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

        const setDefault = yield* called(client, "edit_model_selection", {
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
          yield* called(client, "edit_model_selection", { target: "default", model: null }),
        ).toEqual({
          refused: true,
          value: { error: "invalid_input", target: "default" },
        });
        expect(
          yield* called(client, "edit_model_selection", { target: "conversation", model: null }),
        ).toEqual({
          refused: true,
          value: { error: "invalid_input", target: "conversation" },
        });
        expect(
          yield* called(client, "edit_model_selection", {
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
          yield* called(client, "edit_model_selection", {
            target: "goalTaskAgent",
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
          yield* called(client, "edit_model_selection", {
            target: "goalTaskAgent",
            model: { provider: "anthropic", model: "claude", reasoningEffort: "low" },
          }),
        ).toEqual({
          refused: false,
          value: {
            target: "goalTaskAgent",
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

  it.effect(
    "read_engine_settings, edit_engine_settings, list_projects and edit_project work via the engine API without _tag",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const { project: first } = yield* freshProject();
        const secondDir = path.join(path.dirname(first.root), "mcp-second-project");
        yield* fs.makeDirectory(secondDir, { recursive: true });
        const fetcher = yield* engineFetch;
        const concurrencyRef = yield* Ref.make<number | null>(null);
        const projectOrderRef = yield* Ref.make<ReadonlyArray<string>>([first.id]);
        const conversationRef = yield* Ref.make<ConversationSettings>({
          contextStrategy: "summary",
          summaryStartPercent: 20,
        });
        const memorySearchRef = yield* Ref.make({ crossProjectMemorySearch: false });
        const embeddingRef = yield* Ref.make<EmbeddingChoice>("auto");
        const conversationImportsRef = yield* Ref.make({ enabled: false, interpret: false });
        const initialPairs: Readonly<Record<string, "disabled" | "ask" | "always">> = {};
        const imageRef = yield* Ref.make({
          imageGenerationEnabled: false,
          crossProviderImageConsent: {
            version: 1 as const,
            pairs: initialPairs,
          },
        });
        const scanStateRef = yield* Ref.make<JsonValue>({ type: "idle" });
        const settingsApi = {
          boardSettings: () =>
            Effect.all(
              {
                configured: Ref.get(concurrencyRef),
                projectOrder: Ref.get(projectOrderRef),
              },
              { concurrency: 1 },
            ).pipe(
              Effect.map(({ configured, projectOrder }) => ({
                configured,
                effective: configured ?? 2,
                projectOrder,
                roleModels: { planner: null, goalTaskAgent: null, verifier: null },
              })),
            ),
          embedding: () =>
            Effect.map(Ref.get(embeddingRef), (choice) => ({
              choice,
              running: { type: "local", mode: choice === "cpu" ? "cpu" : "gpu", device: "webgpu" },
              next: choice === "cpu" ? "cpu" : "gpu",
              gpu: { type: "available", checkedAt: "2026-12-19T00:00:00.000Z" },
              unindexed: 0,
              maintenance: {
                version: 1,
                status: "completed",
                scanned: 0,
                repairedLinks: 0,
                suppressedLinks: 0,
                retiredTopics: 0,
                error: null,
              },
            })),
          imports: () =>
            Effect.map(Ref.get(conversationImportsRef), ({ enabled, interpret }) => ({
              enabled,
              interpret,
              sources: [],
              unplaced: [],
              failures: [],
              unindexed: 0,
              activity: {
                type: "finished",
                checked: 1,
                total: 1,
                written: 0,
                failed: 0,
                startedAt: "2026-12-19T00:00:00.000Z",
                finishedAt: "2026-12-19T00:00:01.000Z",
              },
              health: { type: "Healthy" },
            })),
        };
        const context = yield* Effect.context();
        const settingsFetch: typeof fetch = (input, init) => {
          const req = new Request(input, init);
          const reqUrl = new URL(req.url);
          if (!reqUrl.pathname.startsWith("/api/settings/")) {
            return fetcher(input, init);
          }
          const runSettings = Effect.gen(function* () {
            const rawBody = req.method === "POST" ? yield* sdk(() => req.text()) : "{}";
            const parsed = yield* decodeJson(rawBody || "{}");
            const pathname = reqUrl.pathname;
            if (pathname === "/api/settings/goal-board") {
              if (req.method === "POST") {
                const command = yield* Schema.decodeUnknownEffect(BoardSettingsCommand)(parsed);
                yield* Match.value(command).pipe(
                  Match.tag("SetConcurrency", ({ concurrency }) =>
                    Ref.set(concurrencyRef, concurrency),
                  ),
                  Match.tag("MoveProject", ({ projectId, before }) =>
                    Ref.update(projectOrderRef, (currentOrder) => {
                      const rest = currentOrder.filter((id) => id !== projectId);
                      if (before === null) return [...rest, projectId];
                      const idx = rest.indexOf(before);
                      return idx < 0
                        ? [...rest, projectId]
                        : [...rest.slice(0, idx), projectId, ...rest.slice(idx)];
                    }),
                  ),
                  Match.orElse(() => Effect.void),
                );
              }
              return Response.json(yield* settingsApi.boardSettings());
            }
            if (pathname === "/api/settings/skill-selection") {
              return Response.json({ model: null });
            }
            if (pathname === "/api/settings/improvement-model") {
              return Response.json({ model: null });
            }
            if (pathname === "/api/settings/conversation") {
              if (req.method === "POST") {
                const change = yield* Schema.decodeUnknownEffect(ConversationSettingsChange)(
                  parsed,
                );
                yield* Ref.update(conversationRef, (before) => ({ ...before, ...change }));
              }
              return Response.json(yield* Ref.get(conversationRef));
            }
            if (pathname === "/api/settings/memory-search") {
              if (req.method === "POST") {
                const patch = yield* Schema.decodeUnknownEffect(
                  Schema.Struct({
                    crossProjectMemorySearch: Schema.optional(Schema.Boolean),
                  }),
                )(parsed);
                yield* Ref.update(memorySearchRef, (prev) => ({
                  crossProjectMemorySearch:
                    patch.crossProjectMemorySearch ?? prev.crossProjectMemorySearch,
                }));
              }
              return Response.json(yield* Ref.get(memorySearchRef));
            }
            if (pathname === "/api/settings/embedding") {
              if (req.method === "POST") {
                const choiceBody = yield* Schema.decodeUnknownEffect(
                  Schema.Struct({ type: Schema.String, choice: Schema.optional(EmbeddingChoice) }),
                )(parsed);
                if (choiceBody.type === "choose" && choiceBody.choice !== undefined) {
                  yield* Ref.set(embeddingRef, choiceBody.choice);
                }
              }
              return Response.json(yield* settingsApi.embedding());
            }
            if (pathname === "/api/settings/model-downloads") {
              return Response.json([]);
            }
            if (pathname === "/api/settings/model-downloads/retry") {
              return Response.json([]);
            }
            if (
              pathname === "/api/settings/interpretation" ||
              pathname === "/api/settings/interpretation/retry"
            ) {
              return Response.json({ failed: 0 });
            }
            if (pathname === "/api/settings/conversation-imports") {
              if (req.method === "POST") {
                const cmd = yield* Schema.decodeUnknownEffect(
                  Schema.Struct({
                    type: Schema.String,
                    interpret: Schema.optional(Schema.Boolean),
                  }),
                )(parsed);
                if (cmd.type === "enable")
                  yield* Ref.update(conversationImportsRef, (s) => ({ ...s, enabled: true }));
                if (cmd.type === "disable")
                  yield* Ref.update(conversationImportsRef, (s) => ({ ...s, enabled: false }));
                if (cmd.type === "interpret" && cmd.interpret !== undefined) {
                  yield* Ref.update(conversationImportsRef, (s) => ({
                    ...s,
                    interpret: cmd.interpret === true,
                  }));
                }
              }
              return Response.json(yield* settingsApi.imports());
            }
            if (pathname === "/api/settings/kagi") {
              if (req.method === "POST") {
                const cmd = yield* Schema.decodeUnknownEffect(KagiCommand)(parsed);
                if (cmd._tag === "enable") {
                  return Response.json({ error: "kagi_key_required" }, { status: 409 });
                }
              }
              return Response.json({ keyRegistered: false, enabled: false });
            }
            if (pathname === "/api/settings/image") {
              if (req.method === "POST") {
                const cmd = yield* Schema.decodeUnknownEffect(ImageSettingsCommand)(parsed);
                yield* Match.value(cmd).pipe(
                  Match.tag("image_generation", ({ enabled }) =>
                    Ref.update(imageRef, (s) => ({ ...s, imageGenerationEnabled: enabled })),
                  ),
                  Match.tag("cross_provider_image", ({ mode }) =>
                    Ref.update(imageRef, (s) => ({
                      ...s,
                      crossProviderImageConsent: {
                        version: 1 as const,
                        pairs: {
                          ...s.crossProviderImageConsent.pairs,
                          "anthropic->openai:media.image.generate": mode,
                        },
                      },
                    })),
                  ),
                  Match.exhaustive,
                );
              }
              return Response.json(yield* Ref.get(imageRef));
            }
            if (pathname === "/api/settings/improvements") {
              if (req.method === "POST") {
                const cmd = yield* Schema.decodeUnknownEffect(ScanCommand)(parsed);
                const nextState: JsonValue =
                  cmd._tag === "start"
                    ? {
                        type: "running",
                        startedAt: "2026-12-19T00:00:00.000Z",
                        repositories: { done: 0, total: 1 },
                        items: { done: 0, total: 2 },
                      }
                    : { type: "stopped", at: "2026-12-19T00:00:01.000Z" };
                yield* Ref.set(scanStateRef, nextState);
                return Response.json({ state: nextState });
              }
              return Response.json({
                state: yield* Ref.get(scanStateRef),
                scan: {
                  generatedAt: "2026-12-18T00:00:00.000Z",
                  reports: [
                    {
                      repository: "/work/app",
                      file: "/store/improvements/app.md",
                      markdown: "# A long report body",
                      items: [
                        {
                          id: "tool-failure-1",
                          repository: "/work/app",
                          source: "tool_failure",
                          title: "Tests time out under load",
                          count: 3,
                          evidence: ["entry-1"],
                          excerpts: ["an excerpt of the failing run"],
                          latestAt: null,
                          interpretation: { type: "failed", reason: "model_failed" },
                        },
                      ],
                    },
                  ],
                },
              });
            }
            return Response.json({ error: "not_found" }, { status: 404 });
          });
          return Effect.runPromiseWith(context)(runSettings);
        };
        const api = createEngineApi("http://app.test", settingsFetch);
        const { handle, token } = yield* fakeEndpoint(api);
        const client = yield* connected(handle, token);

        const initial = yield* called(client, "read_engine_settings", {});
        expect(initial.refused).toBe(false);
        expect(yield* encodeJson(initial.value)).not.toContain('"_tag"');
        expect(initial.value).toMatchObject({
          goals: { concurrency: { configured: null } },
          memory: { summaryStartPercent: expect.any(Number) },
          tools: { kagi: { keyRegistered: false, enabled: false } },
          improvements: {
            state: { type: "idle" },
            scan: {
              generatedAt: "2026-12-18T00:00:00.000Z",
              reports: [
                {
                  repository: "/work/app",
                  file: "/store/improvements/app.md",
                  itemTitles: ["Tests time out under load"],
                },
              ],
            },
          },
        });
        // Project order and role slots belong to list_projects and list_provider_accounts.
        expect(initial.value).not.toHaveProperty("goals.projectOrder");
        expect(initial.value).not.toHaveProperty("goals.roleSlots");
        expect(initial.value).not.toHaveProperty("tools.skillSelection");
        expect(initial.value).not.toHaveProperty("improvements.model");
        const settingsText = yield* encodeJson(initial.value);
        expect(settingsText).not.toContain("A long report body");
        expect(settingsText).not.toContain("an excerpt of the failing run");

        const registered = yield* called(client, "edit_project", {
          action: "register",
          folder: secondDir,
        });
        expect(registered.refused).toBe(false);
        expect(registered.value).toMatchObject({
          action: "register",
          project: { root: secondDir, hiddenAt: null, protectedBranches: ["main", "staging"] },
        });
        // The scheduler's order names only the first project, so the new one has no place yet.
        expect(registered.value).not.toHaveProperty("project.order");

        const duplicate = yield* called(client, "edit_project", {
          action: "register",
          folder: secondDir,
        });
        expect(duplicate).toEqual({
          refused: true,
          value: { error: "project_rejected", reason: "already_registered" },
        });

        const updatedProject = yield* called(client, "edit_project", {
          action: "update",
          folder: secondDir,
          permissionMode: "auto",
          crossProjectMemorySearchExcluded: true,
          protectedBranches: ["main", "release"],
        });
        expect(updatedProject.refused).toBe(false);
        expect(updatedProject.value).toMatchObject({
          action: "update",
          project: {
            root: secondDir,
            permissionMode: "auto",
            crossProjectMemorySearchExcluded: true,
            protectedBranches: ["main", "release"],
          },
        });

        const hiddenProject = yield* called(client, "edit_project", {
          action: "update",
          folder: secondDir,
          hidden: true,
        });
        expect(hiddenProject.refused).toBe(false);
        const visibleOnly = yield* called(client, "list_projects", {});
        expect(visibleOnly.refused).toBe(false);
        expect(yield* encodeJson(visibleOnly.value)).not.toContain(secondDir);
        const withHidden = yield* called(client, "list_projects", { includeHidden: true });
        expect(withHidden.refused).toBe(false);
        expect(withHidden.value).toMatchObject({
          projects: expect.arrayContaining([
            expect.objectContaining({ root: secondDir, hidden: true }),
          ]),
        });
        // The list names projects; their settings and Goal Execution Order are read one at a time.
        expect(withHidden.value).not.toHaveProperty("projects.0.permissionMode");
        expect(withHidden.value).not.toHaveProperty("projects.0.protectedBranches");
        expect(withHidden.value).not.toHaveProperty("projects.0.goalExecutionOrder");

        const byFolder = yield* called(client, "read_project", { folder: secondDir });
        expect(byFolder.refused).toBe(false);
        expect(byFolder.value).toMatchObject({
          project: {
            root: secondDir,
            permissionMode: "auto",
            crossProjectMemorySearchExcluded: true,
            hiddenAt: expect.any(String),
            folderMissing: false,
            protectedBranches: ["main", "release"],
            goalExecutionOrder: [],
          },
        });
        const byId = yield* called(client, "read_project", { project: first.id });
        expect(byId.refused).toBe(false);
        expect(byId.value).toMatchObject({ project: { id: first.id, root: first.root } });
        const unknown = yield* called(client, "read_project", { project: "no-such-project" });
        expect(unknown).toEqual({
          refused: true,
          value: { error: "project_not_found", project: "no-such-project" },
        });

        const concurrency = yield* called(client, "edit_engine_settings", {
          change: { setting: "concurrency", concurrency: 3 },
        });
        expect(concurrency).toEqual({
          refused: false,
          value: { setting: "concurrency", configured: 3, effective: 3 },
        });
        const order = yield* called(client, "edit_engine_settings", {
          change: { setting: "project_order", project: secondDir, before: first.id },
        });
        expect(order.refused).toBe(false);
        const ordered = yield* called(client, "list_projects", { includeHidden: true });
        expect(ordered.refused).toBe(false);
        expect(ordered.value).toHaveProperty(
          "projects.0",
          expect.objectContaining({ root: secondDir, order: 0 }),
        );
        expect(ordered.value).toHaveProperty(
          "projects.1",
          expect.objectContaining({ id: first.id, order: 1 }),
        );
        // Other tests' projects, which the scheduler's order does not name, follow without a place.
        expect(ordered.value).not.toHaveProperty("projects.2.order");
        const summary = yield* called(client, "edit_engine_settings", {
          change: { setting: "summary_start", summaryStartPercent: 30 },
        });
        expect(summary).toEqual({
          refused: false,
          value: { setting: "summary_start", summaryStartPercent: 30 },
        });
        const engine = yield* called(client, "edit_engine_settings", {
          change: { setting: "context_strategy", contextStrategy: "memory" },
        });
        expect(engine).toEqual({
          refused: false,
          value: { setting: "context_strategy", contextStrategy: "memory" },
        });
        const memorySearch = yield* called(client, "edit_engine_settings", {
          change: { setting: "memory_search", crossProjectMemorySearch: true },
        });
        expect(memorySearch.refused).toBe(false);
        expect(memorySearch.value).toMatchObject({
          setting: "memory_search",
          crossProjectMemorySearch: true,
        });
        const embedding = yield* called(client, "edit_engine_settings", {
          change: { setting: "embedding_mode", choice: "cpu" },
        });
        expect(embedding.refused).toBe(false);
        expect(yield* encodeJson(embedding.value)).not.toContain('"_tag"');
        expect(embedding.value).toMatchObject({
          setting: "embedding_mode",
          embedding: { choice: "cpu" },
        });
        const image = yield* called(client, "edit_engine_settings", {
          change: { setting: "cross_provider_image", mode: "always" },
        });
        expect(image.refused).toBe(false);
        expect(image.value).toMatchObject({
          setting: "cross_provider_image",
          image: {
            crossProviderImageConsent: {
              pairs: { "anthropic->openai:media.image.generate": "always" },
            },
          },
        });
        const kagiMissing = yield* called(client, "edit_engine_settings", {
          change: { setting: "kagi", enabled: true },
        });
        expect(kagiMissing).toEqual({
          refused: true,
          value: { error: "kagi_key_required" },
        });
      }),
  );

  it.effect("edit_provider_account manages endpoints and models without exposing credentials", () =>
    Effect.gen(function* () {
      const real = createEngineApi("http://app.test", () => Promise.reject(new Error("unused")));
      const endpointsRef = yield* Ref.make<
        ReadonlyArray<{
          readonly id: string;
          readonly label: string;
          readonly selected: boolean;
          readonly baseUrl: string;
          readonly hasApiKey: boolean;
          readonly models: ReadonlyArray<{
            readonly id: string;
            readonly contextWindow: number;
            readonly outputBudget: number | null;
            readonly toolCalling: boolean;
          }>;
        }>
      >([]);
      const compatibleEndpointView = Effect.map(Ref.get(endpointsRef), (accounts) => ({
        accounts,
      }));
      const api: EngineMcpApi = {
        ...real,
        version: Effect.succeed({ release: "test" }),
        compatibleEndpoints: compatibleEndpointView,
        models: () => Effect.succeed({ models: [], selected: null }),
        boardSettings: Effect.succeed({
          configured: null,
          effective: 2,
          projectOrder: [],
          roleModels: { planner: null, goalTaskAgent: null, verifier: null },
        }),
        skillSelectionSettings: Effect.succeed({ model: null }),
        improvementModelSettings: Effect.succeed({ model: null }),
        createCompatibleEndpoint: ({ baseUrl, label }) =>
          Ref.update(endpointsRef, (all) => [
            ...all,
            {
              id: "ep1",
              label: label ?? baseUrl,
              selected: all.length === 0,
              baseUrl,
              hasApiKey: false,
              models: [],
            },
          ]).pipe(Effect.andThen(compatibleEndpointView)),
        connectCompatibleEndpoint: (accountId, baseUrl) =>
          Ref.update(endpointsRef, (all) =>
            all.map((item) =>
              item.id === accountId ? { ...item, baseUrl, hasApiKey: true } : item,
            ),
          ).pipe(Effect.andThen(compatibleEndpointView)),
        renameAccount: (provider, accountId, label) =>
          provider === "openai-compatible"
            ? Ref.update(endpointsRef, (all) =>
                all.map((item) => (item.id === accountId ? { ...item, label } : item)),
              ).pipe(Effect.andThen(compatibleEndpointView))
            : real.renameAccount(provider, accountId, label),
        discoverCompatibleEndpointModels: () =>
          Effect.succeed({ models: [{ id: "qwen3-coder", contextWindow: 65_536 }] }),
        saveCompatibleEndpointModel: (accountId, model) =>
          Ref.update(endpointsRef, (all) =>
            all.map((item) =>
              item.id === accountId
                ? {
                    ...item,
                    models: [
                      ...item.models.filter(({ id }) => id !== model.id),
                      {
                        id: model.id,
                        contextWindow: model.contextWindow,
                        outputBudget: model.outputBudget,
                        toolCalling: model.toolCalling,
                      },
                    ],
                  }
                : item,
            ),
          ).pipe(Effect.andThen(compatibleEndpointView)),
        removeCompatibleEndpointModel: (accountId, modelId) =>
          Ref.update(endpointsRef, (all) =>
            all.map((item) =>
              item.id === accountId
                ? { ...item, models: item.models.filter(({ id }) => id !== modelId) }
                : item,
            ),
          ).pipe(Effect.andThen(compatibleEndpointView)),
        testCompatibleEndpointModel: () => Effect.succeed({ ok: true as const }),
        removeCompatibleEndpoint: (accountId) =>
          Ref.update(endpointsRef, (all) => all.filter(({ id }) => id !== accountId)).pipe(
            Effect.andThen(compatibleEndpointView),
          ),
      };
      const { handle, token } = yield* fakeEndpoint(api);
      const client = yield* connected(handle, token);

      const added = yield* called(client, "edit_provider_account", {
        change: { action: "add_endpoint", baseUrl: "http://127.0.0.1:8080/v1", label: "Local" },
      });
      expect(added.refused).toBe(false);
      expect(added.value).toMatchObject({
        compatibleEndpoints: [
          { id: "ep1", label: "Local", baseUrl: "http://127.0.0.1:8080/v1", hasApiKey: false },
        ],
      });
      const updated = yield* called(client, "edit_provider_account", {
        change: {
          action: "edit_endpoint",
          endpoint: "local",
          baseUrl: "http://127.0.0.1:8081/v1",
        },
      });
      expect(updated.value).toMatchObject({
        compatibleEndpoints: [{ id: "ep1", baseUrl: "http://127.0.0.1:8081/v1", hasApiKey: true }],
      });
      const renamed = yield* called(client, "edit_provider_account", {
        change: {
          action: "rename",
          provider: "openai-compatible",
          account: "ep1",
          label: "Work GPU",
        },
      });
      expect(renamed.value).toMatchObject({
        compatibleEndpoints: [{ id: "ep1", label: "Work GPU" }],
      });
      const discovered = yield* called(client, "edit_provider_account", {
        change: { action: "discover_models", endpoint: "work gpu" },
      });
      expect(discovered).toEqual({
        refused: false,
        value: { endpointId: "ep1", models: [{ id: "qwen3-coder", contextWindow: 65_536 }] },
      });
      const savedModel = yield* called(client, "edit_provider_account", {
        change: {
          action: "write_model",
          endpoint: "ep1",
          model: {
            id: "qwen3-coder",
            contextWindow: 65_536,
            outputBudget: 8_192,
            toolCalling: true,
          },
        },
      });
      expect(savedModel.value).toMatchObject({
        compatibleEndpoints: [
          { id: "ep1", registeredModels: [{ id: "qwen3-coder", contextWindow: 65_536 }] },
        ],
      });
      expect(yield* encodeJson(savedModel.value)).not.toContain('"apiKey"');
      expect(
        yield* called(client, "edit_provider_account", {
          change: { action: "test_model", endpoint: "ep1", modelId: "qwen3-coder" },
        }),
      ).toEqual({
        refused: false,
        value: { endpointId: "ep1", modelId: "qwen3-coder", ok: true },
      });
      const removedModel = yield* called(client, "edit_provider_account", {
        change: { action: "remove_model", endpoint: "ep1", modelId: "qwen3-coder" },
      });
      expect(removedModel.value).toMatchObject({
        compatibleEndpoints: [{ id: "ep1", registeredModels: [] }],
      });
      const removed = yield* called(client, "edit_provider_account", {
        change: { action: "remove_endpoint", endpoint: "ep1" },
      });
      expect(removed.value).toMatchObject({ compatibleEndpoints: [] });
    }),
  );

  it.effect(
    "read_subagents and control_conversation inspect agents and control the conversation without _tag",
    () =>
      Effect.gen(function* () {
        const { sessionId } = yield* freshProject();
        yield* goalWithGoalTasks(sessionId);
        const goalTaskId = "a";
        const fetcher = yield* engineFetch;
        const real = createEngineApi("http://app.test", fetcher);
        const answeredApprovals = yield* Ref.make<
          ReadonlyArray<{ approvalId: string; approved: boolean }>
        >([]);
        const api: EngineMcpApi = {
          ...real,
          subagentStatuses: () =>
            Effect.succeed([
              {
                id: "sub-1",
                name: "goal-task-a-g1",
                status: "running",
                error: null,
                createdAt: 100,
                updatedAt: 200,
                board: { goalInstanceId: "g1", goalTaskId, role: "goal_task", goalTaskTitle: "a" },
              },
            ]),
          subagentTranscript: () =>
            Effect.succeed({
              subagent: {
                id: "sub-1",
                name: "goal-task-a-g1",
                status: "running",
                lastRequest: "work",
                lastAnswer: null,
                error: null,
                createdAt: 100,
                updatedAt: 200,
                board: { goalInstanceId: "g1", goalTaskId, role: "goal_task" },
              },
              messages: [
                {
                  id: "m1",
                  role: "assistant",
                  parts: [
                    { type: "text", content: "Working on Goal task" },
                    {
                      type: "tool-call",
                      id: "tc1",
                      name: "read_file",
                      arguments: "{}",
                      state: "complete",
                    },
                    {
                      type: "tool-result",
                      toolCallId: "tc1",
                      content: "secret-huge-result",
                      state: "complete",
                    },
                  ],
                },
              ],
              older: null,
              activeRun: { runId: "r1" },
            }),
          goalTaskFolder: () =>
            Effect.succeed({ folder: "/tmp/goal-task-wt", branch: "ctx/goal-task/a" }),
          messageSubagent: () =>
            Effect.succeed(
              SubagentMessageSent.cases.Queued.make({
                message: {
                  id: "qm-1",
                  seq: 1,
                  text: "focus",
                  attachmentIds: [],
                  state: QueuedMessageState.waiting({ delivery: "wake" }),
                  createdAt: 300,
                },
              }),
            ),
          answerApproval: (_sessionId, approvalId, approved) =>
            Ref.update(answeredApprovals, (all) => [...all, { approvalId, approved }]),
          approvals: () => Effect.succeed([]),
        };
        const { handle, token } = yield* fakeEndpoint(api);
        const client = yield* connected(handle, token);

        const listAgents = yield* called(client, "read_subagents", {
          conversation: sessionId,
          goalTask: "#1",
        });
        expect(listAgents.refused).toBe(false);
        expect(listAgents.value).toMatchObject({
          conversation: sessionId,
          goalTask: goalTaskId,
          goalTaskFolder: { folder: "/tmp/goal-task-wt", branch: "ctx/goal-task/a" },
          agents: [{ id: "sub-1", name: "goal-task-a-g1" }],
        });

        const transcript = yield* called(client, "read_subagents", {
          conversation: sessionId,
          subagent: "goal-task-a-g1",
        });
        expect(transcript.refused).toBe(false);
        const transcriptJson = yield* encodeJson(transcript.value);
        expect(transcriptJson).not.toContain('"_tag"');
        expect(transcriptJson).not.toContain("secret-huge-result");
        expect(transcript.value).toMatchObject({
          activeRun: "r1",
          goalTaskFolder: { folder: "/tmp/goal-task-wt", branch: "ctx/goal-task/a" },
          messages: [
            {
              id: "m1",
              role: "assistant",
              text: "Working on Goal task",
              tools: [{ id: "tc1", name: "read_file", state: "done" }],
            },
          ],
        });

        const messaged = yield* called(client, "control_conversation", {
          conversation: sessionId,
          command: { action: "message_subagent", subagent: "goal-task-a-g1", text: "focus" },
        });
        expect(messaged).toEqual({
          refused: false,
          value: {
            conversation: sessionId,
            subagentId: "sub-1",
            delivery: "queued",
            messageId: "qm-1",
          },
        });

        const approved = yield* called(client, "control_conversation", {
          conversation: sessionId,
          command: { action: "answer_approval", approvalId: "ap-1", approved: true },
        });
        expect(approved).toEqual({
          refused: false,
          value: { conversation: sessionId, approvalId: "ap-1", approved: true, approvals: [] },
        });
        expect(yield* Ref.get(answeredApprovals)).toEqual([{ approvalId: "ap-1", approved: true }]);

        const modeSet = yield* called(client, "control_conversation", {
          conversation: sessionId,
          command: { action: "set_permission_mode", permissionMode: "supervised" },
        });
        expect(modeSet).toEqual({
          refused: false,
          value: { conversation: sessionId, permissionMode: "supervised" },
        });
        const modeCleared = yield* called(client, "control_conversation", {
          conversation: sessionId,
          command: { action: "set_permission_mode", permissionMode: null },
        });
        expect(modeCleared).toEqual({
          refused: false,
          value: { conversation: sessionId, permissionMode: null },
        });

        const skills = yield* called(client, "control_conversation", {
          conversation: sessionId,
          command: { action: "read_skills" },
        });
        expect(skills.refused).toBe(false);
        const disabled = yield* called(client, "control_conversation", {
          conversation: sessionId,
          command: { action: "set_disabled_skills", disabledSkills: ["sample-skill"] },
        });
        expect(disabled).toEqual({
          refused: false,
          value: { conversation: sessionId, disabledSkills: ["sample-skill"] },
        });

        const renamed = yield* called(client, "control_conversation", {
          conversation: sessionId,
          command: { action: "rename", title: "Renamed Goal" },
        });
        expect(renamed).toEqual({
          refused: false,
          value: { conversation: sessionId, title: "Renamed Goal" },
        });

        const queue = yield* called(client, "control_conversation", {
          conversation: sessionId,
          command: { action: "read_queued_messages" },
        });
        expect(queue).toEqual({
          refused: false,
          value: { conversation: sessionId, items: [] },
        });
      }),
  );

  it.effect("control_memory_batches reads a registered project's knowledge coverage", () =>
    Effect.gen(function* () {
      const { project } = yield* freshProject();
      const { handle, token } = yield* endpoint;
      const client = yield* connected(handle, token);
      const status = yield* called(client, "control_memory_batches", {
        folder: project.root,
      });
      expect(status.refused).toBe(false);
      expect(status.value).toMatchObject({
        projectId: project.id,
        coverage: {
          eligibleStatements: 0,
          trackedStatements: 0,
          pendingStatements: 0,
          unqueuedStatements: 0,
          failedStatements: 0,
          unembeddedEntries: 0,
        },
        tracking: { type: "idle" },
        wikiDrafting: { type: "idle" },
      });
    }),
  );
});
