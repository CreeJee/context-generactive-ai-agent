import * as acp from "@agentclientprotocol/sdk";
import type {
  AnyMessage,
  ClientCapabilities,
  McpServerStdio,
  NewSessionRequest,
  PermissionOption,
  SessionNotification,
} from "@agentclientprotocol/sdk";
import { Deferred, Effect, Fiber, FileSystem, Match, Option, Predicate, Schema } from "effect";
import { identity } from "effect/Function";
import { expect } from "vite-plus/test";
import { createEngineApi } from "../../src/acp/engine-api.ts";
import { startAcpAgent } from "../../src/acp/bridge.ts";
import { runNativeEffect } from "../../src/runtime/native-effect.ts";
import { AgentChat } from "../../src/agent/chat.ts";
import { ChangeEvents } from "../../src/events/changes.ts";
import type { GeneratedImage } from "../../src/api/engine-api/image-generation.ts";
import { maxPageSize } from "../../src/api/chat-api.ts";
import { RunStore } from "../../src/runs/store.ts";
import { McpServers } from "../../src/mcp/servers.ts";
import { MemoryNodes } from "../../src/memory/nodes.ts";
import { type AccountLoginState, SubscriptionAccountsView } from "../../src/oauth/contracts.ts";
import type { PermissionMode } from "../../src/projects/contracts.ts";
import { Projects } from "../../src/projects/projects.ts";
import type { ModelSelection } from "../../src/providers/contracts.ts";
import { homeDirectory } from "../../src/runtime/host-system.ts";
import { Sessions } from "../../src/sessions/sessions.ts";
import { ProjectSkills } from "../../src/skills/project-skills.ts";
import { openPage, sessionScopedResponder } from "../support/chat-client.ts";
import { fakeServer, lines } from "../support/fake-mcp.ts";
import { selectTestModel, responseGate } from "../support/provider.ts";
import { TestEnv, testAgent } from "../support/test-env.ts";
import {
  DecisionKind,
  DecisionOccasion,
  DeveloperDecisions,
} from "../../src/goal-board/developer-decision.ts";
import { BoardAuthor } from "../../src/goals/goal-task.ts";
import { GoalTaskAgent } from "../../src/goal-board/goal-task-agent.ts";
import { goalTask, git, goalInput } from "../../src/testing/goal-board.ts";
import { GoalStates } from "../../src/goals/goal-state.ts";
import { Boards } from "../../src/goals/board.ts";
import { engineFetch } from "./engine-fetch.ts";
import { current, freshProject, goalWithGoalTasks, idleBoard, sdk, until } from "./agent-env.ts";
import { path } from "../../src/runtime/synchronous-path.ts";
import { isTruthy } from "../../src/truthy.ts";

/** Two ends of an in-memory ACP connection. */
const linkedStreams = () => {
  const toClient = new TransformStream<AnyMessage, AnyMessage>();
  const toAgent = new TransformStream<AnyMessage, AnyMessage>();
  return {
    agent: { writable: toClient.writable, readable: toAgent.readable },
    client: { writable: toAgent.writable, readable: toClient.readable },
  };
};

/** The bridge's report that a run it forwards outside a prompt began or ended, or how it failed. */
const WorkReport = Schema.Struct({
  sessionId: Schema.String,
  state: Schema.Literals(["running", "idle"]),
  error: Schema.optionalKey(
    Schema.Struct({
      code: Schema.Int,
      message: Schema.String,
      data: Schema.Struct({ code: Schema.String, detail: Schema.String }),
    }),
  ),
});
const decodeWork = Schema.decodeUnknownOption(WorkReport);

/** The bridge's report of which of the conversation's agents are at work. */
const AgentsReport = Schema.Struct({
  sessionId: Schema.String,
  agents: Schema.Array(Schema.Struct({ id: Schema.String, title: Schema.String })),
});
const decodeAgents = Schema.decodeUnknownOption(AgentsReport);

/** The bridge's naming of a prompt's message, which the editor may fork a conversation through. */
const decodeMessageId = Schema.decodeUnknownOption(
  Schema.Struct({ "context-agent": Schema.Struct({ userMessageId: Schema.String }) }),
);

/** What an editor tells the bridge about itself at initialize, as t3code tells it. */
interface EditorSelfReport {
  answersApprovalOutsidePrompt?: true;
  ownMcpServers?: ReadonlyArray<string>;
}

type ApprovalChoice = "allow" | "always" | "reject";

const resolveApprovalAnswer = (
  answer: ApprovalChoice | Deferred.Deferred<ApprovalChoice>,
): Effect.Effect<ApprovalChoice> =>
  Match.value(answer).pipe(
    Match.when(
      (value): value is ApprovalChoice => Predicate.isString(value),
      (choice) => Effect.succeed(choice),
    ),
    Match.when(Deferred.isDeferred<ApprovalChoice, never>, (deferred) => Deferred.await(deferred)),
    Match.exhaustive,
  );

/**
 * An editor connected over ACP to the bridge, which serves it from the open agent. The editor
 * answers every approval request with `approvalAnswer`, once the test gives it when it is a
 * `Deferred`.
 * With `outsidePrompt` it says that it answers them while no prompt is open, as t3code does and Zed
 * does not, and it names its own MCP servers in `ownMcpServers`, as t3code names `t3-code`.
 * The bridge reaches the engine through `through`, which a test may use to hold a request.
 * The bridge knows the engine at `engineUrl`, and opens sign-in pages with `openUrl`, which opens none
 * unless a test gives it.
 */
const editor = Effect.fnUntraced(function* (
  approvalAnswer: ApprovalChoice | Deferred.Deferred<ApprovalChoice> = "allow",
  outsidePrompt: boolean = false,
  through: (fetcher: typeof fetch) => typeof fetch = identity,
  bridgeOptions: {
    readonly engineUrl?: string;
    readonly openUrl?: (url: string) => Effect.Effect<void>;
    readonly ownMcpServers?: ReadonlyArray<string>;
    readonly showsCompaction?: boolean;
  } = {},
) {
  const {
    engineUrl = "http://app.test",
    openUrl = () => Effect.void,
    ownMcpServers,
  } = bridgeOptions;
  const session: ClientCapabilities =
    bridgeOptions.showsCompaction === true ? { session: { compaction: {} } } : {};
  yield* current(selectTestModel());
  const fetcher = through(yield* engineFetch);
  const streams = linkedStreams();
  const updates: SessionNotification[] = [];
  const work: Array<typeof WorkReport.Type> = [];
  const agentsAtWork: Array<typeof AgentsReport.Type> = [];
  const permissions: string[] = [];
  const approvalOptions: Array<ReadonlyArray<PermissionOption>> = [];
  /** The text an approval request showed beside its title, one list a request. */
  const asked: string[][] = [];
  const { agent, close } = yield* Effect.acquireRelease(
    Effect.map(
      startAcpAgent({ stream: streams.agent, api: createEngineApi(engineUrl, fetcher), openUrl }),
      (bridge) => {
        const client = acp
          .client({ name: "test-editor" })
          .onNotification(acp.methods.client.session.update, (ctx) => {
            updates.push(ctx.params);
          })
          .onNotification("_context-agent/work", decodeWork, (ctx) => {
            work.push(...Option.toArray(ctx.params));
          })
          .onNotification("_context-agent/agents", decodeAgents, (ctx) => {
            agentsAtWork.push(...Option.toArray(ctx.params));
          })
          .onRequest(acp.methods.client.session.requestPermission, (ctx) => {
            permissions.push(ctx.params.toolCall.title ?? "");
            approvalOptions.push(ctx.params.options);
            asked.push(
              (ctx.params.toolCall.content ?? []).flatMap((block) =>
                block.type === "content" && block.content.type === "text"
                  ? [block.content.text]
                  : [],
              ),
            );
            return runNativeEffect(resolveApprovalAnswer(approvalAnswer)).then((optionId) => ({
              outcome: { outcome: "selected" as const, optionId },
            }));
          })
          .connect(streams.client);
        return { agent: client.agent, close: () => (client.close(), bridge.close()) };
      },
    ),
    ({ close }) => Effect.sync(close),
  );
  const api = createEngineApi(engineUrl, fetcher);
  const told: EditorSelfReport = {};
  if (outsidePrompt) told.answersApprovalOutsidePrompt = true;
  if (ownMcpServers !== undefined) told.ownMcpServers = ownMcpServers;
  const initialized = yield* sdk(() =>
    agent.request(acp.methods.agent.initialize, {
      protocolVersion: acp.PROTOCOL_VERSION,
      clientCapabilities:
        Object.keys(told).length === 0 ? session : { ...session, _meta: { "context-agent": told } },
    }),
  );
  const { project } = yield* TestEnv;
  const text = () =>
    updates
      .flatMap((notification) =>
        notification.update.sessionUpdate === "agent_message_chunk" &&
        notification.update.content.type === "text"
          ? [notification.update.content.text]
          : [],
      )
      .join("");
  return {
    agent,
    /** The bridge's answer to the editor's `initialize`. */
    initialized,
    /** The engine's API as the bridge calls it. */
    api,
    /** Closes the editor's connection, as an editor that quits does. */
    close: Effect.sync(close),
    updates,
    /** The bridge's reports of runs it forwards outside a prompt, in order. */
    work,
    /** The bridge's reports of the agents at work, in order. */
    agentsAtWork,
    permissions,
    approvalOptions,
    asked,
    text,
    newSession: Effect.map(
      sdk(() =>
        agent.request(acp.methods.agent.session.new, { cwd: project.root, mcpServers: [] }),
      ),
      ({ sessionId }) => sessionId,
    ),
    prompt: (sessionId: string, text: string) =>
      sdk(() =>
        agent.request(acp.methods.agent.session.prompt, {
          sessionId,
          prompt: [{ type: "text", text }],
        }),
      ),
  };
});

/** The response cut off after one chunk, as Node's fetch ends a body that is quiet for 5 minutes. */
const cutOff = (response: Response) => {
  const reader = response.body!.getReader();
  const chunks = { read: 0 };
  return new Response(
    new ReadableStream({
      pull: (controller) => {
        chunks.read += 1;
        return chunks.read === 1
          ? reader.read().then(({ value }) => controller.enqueue(value))
          : reader.cancel().then(() => controller.error(new TypeError("terminated")));
      },
    }),
    response,
  );
};

const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

const processAlive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** A fake MCP server in a folder of its own, as an editor passes it in `mcpServers`. */
const editorServer = Effect.fnUntraced(function* (
  name: string,
  extraEnv: Record<string, string> = {},
) {
  const fs = yield* FileSystem.FileSystem;
  const fake = yield* fakeServer(
    yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "editor-mcp-" })),
  );
  const entry = fake.entry(extraEnv);
  return {
    /** The process of the server's last start: the session, after the SDK's protocol check. */
    pid: Effect.map(lines(fake.log), (started) => Number(started.at(-1)?.split(" ")[1])),
    entry: {
      name,
      command: entry.command,
      args: entry.args,
      env: Object.entries(entry.env).map(([key, value]) => ({ name: key, value })),
    } satisfies McpServerStdio,
  };
});

/** The names of the MCP tools a run of the conversation gets now. */
const mcpToolNames = Effect.fnUntraced(function* (sessionId: string) {
  const { project } = yield* TestEnv;
  const run = yield* (yield* McpServers).conversationRunTools(project, sessionId);
  return run.tools.map((tool) => tool.tool.name);
});

const runningGoal = (sessionId: string) =>
  current(
    Effect.gen(function* () {
      const goalStates = yield* GoalStates;
      yield* goalStates.move(sessionId, "goal");
      yield* goalStates.writeGoal(sessionId, goalInput);
      yield* goalStates.writePlan(sessionId, {
        summary: "Goal tasks",
        goalTasks: [goalTask("a")],
        risks: [],
        openQuestions: [],
        status: "ready",
      });
      yield* goalStates.move(sessionId, "run");
    }),
  );

const saveGoal = `call write_goal ${JSON.stringify({
  statement: "Ship the login page",
  expectedResults: [{ id: "o1", text: "The login page is live" }],
  constraints: [],
  nonGoals: [],
  assumptions: [],
  openQuestions: [],
  status: "active",
})}`;
const planGoalTask = (id: string, title: string) => ({
  id,
  title,
  description: title,
  dependsOn: [],
  acceptanceCriteria: [`${title} works`],
  ruleRefs: [],
  expectedResults: ["o1"],
});
const savePlan = `call write_plan ${JSON.stringify({
  summary: "Two Goal tasks",
  goalTasks: [planGoalTask("c1", "Build the form"), planGoalTask("c2", "Wire the session")],
  risks: [],
  openQuestions: [],
  status: "draft",
})}`;
const writeTwice = `call write_file ${JSON.stringify({ path: "twice.txt", content: "once\n" })}`;
const editDiffed = `call edit_file ${JSON.stringify({ path: "diffed.txt", oldText: "b", newText: "B" })}`;
const writeCreated = `call write_file ${JSON.stringify({ path: "created.txt", content: "new\n" })}`;
const sleepCommand = `call run_command ${JSON.stringify({ script: "sleep 3" })}`;
const noisyCommand = `call run_command ${JSON.stringify({ script: "echo first; sleep 1.5; echo last; exit 3" })}`;
const editDeclined = `call edit_file ${JSON.stringify({ path: "declined.txt", oldText: "b", newText: "B" })}`;

// Approval IDs come from tool-call IDs, which are global, so the model scopes them per session.
testAgent({ testProvider: { responder: sessionScopedResponder } })("ACP agent bridge", (it) => {
  it.effect("an editor session is an engine session: prompts stream back and are remembered", () =>
    Effect.gen(function* () {
      const { newSession, prompt, text } = yield* editor();
      const sessionId = yield* newSession;
      expect((yield* prompt(sessionId, "hello from zed")).stopReason).toBe("end_turn");
      expect(text()).toBe("Hello from fast-1");
      expect(
        (yield* (yield* MemoryNodes).session(sessionId)).map((memoryNode) => [
          memoryNode.kind,
          memoryNode.text,
        ]),
      ).toEqual([
        ["user", "hello from zed"],
        ["assistant", "Hello from fast-1"],
      ]);
    }),
  );

  it.effect("the bridge names the engine's release as its version", () =>
    Effect.gen(function* () {
      const { initialized } = yield* editor();
      expect(initialized.agentInfo?.version).toBe("9.9.9-test");
      expect(initialized.agentCapabilities?.mcpCapabilities).toEqual({ http: true, sse: false });
    }),
  );

  it.effect("a t3code-wrapped prompt saves only the user_request content", () =>
    Effect.gen(function* () {
      const { provider } = yield* TestEnv;
      const { newSession, prompt } = yield* editor();
      const sessionId = yield* newSession;
      yield* prompt(
        sessionId,
        "<t3_code_instructions>\n안내문 텍스트\n</t3_code_instructions>\n\n<user_request>\nhello from t3code\n</user_request>",
      );
      expect(
        (yield* (yield* MemoryNodes).session(sessionId)).map((memoryNode) => [
          memoryNode.kind,
          memoryNode.text,
        ]),
      ).toEqual([
        ["user", "hello from t3code"],
        ["assistant", "Hello from fast-1"],
      ]);
      const systems = provider!.invocations
        .filter((invocation) => invocation.run.threadId === sessionId)
        .map((invocation) => invocation.system.join("\n"));
      expect(systems).toHaveLength(1);
      expect(systems[0]).toContain("안내문 텍스트");
    }),
  );

  it.effect("t3code's app notes and runtime instructions are not saved as the user's words", () =>
    Effect.gen(function* () {
      const { provider } = yield* TestEnv;
      const { agent, newSession } = yield* editor();
      const sessionId = yield* newSession;
      const send = (prompt: ReadonlyArray<{ readonly type: "text"; readonly text: string }>) =>
        sdk(() =>
          agent.request(acp.methods.agent.session.prompt, { sessionId, prompt: [...prompt] }),
        );
      // A note in front of the wrapped message, and the runtime instructions after it.
      yield* send([
        {
          type: "text",
          text: '<external_preview updated_at="2026-12-06">미리보기 상태</external_preview>',
        },
        {
          type: "text",
          text: "<t3_code_instructions>\n안내문\n</t3_code_instructions>\n\n<user_request>\nfirst\n</user_request>",
        },
        { type: "text", text: "<runtime_info>In case you're asked: …</runtime_info>" },
      ]);
      // A later message t3code sends unwrapped, with the runtime instructions after it.
      yield* send([
        { type: "text", text: "second" },
        { type: "text", text: "<runtime_info>In case you're asked: …</runtime_info>" },
      ]);
      expect(
        (yield* (yield* MemoryNodes).session(sessionId)).flatMap((memoryNode) =>
          memoryNode.kind === "user" ? [memoryNode.text] : [],
        ),
      ).toEqual(["first", "second"]);
      const systems = provider!.invocations
        .filter((invocation) => invocation.run.threadId === sessionId)
        .map((invocation) => invocation.system.join("\n"));
      expect(systems).toHaveLength(2);
      expect(systems[0]).toContain("안내문");
      expect(systems[1]).toContain("안내문");
    }),
  );

  it.effect(
    "skills the editor turned off are left out, and a skill a message names is read first",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const { agent, prompt } = yield* editor();
        const { project } = yield* freshProject();
        yield* Effect.forEach(
          ["deploy", "review"],
          (name) => {
            const folder = path.join(project.root, ".agents", "skills", name);
            return Effect.andThen(
              fs.makeDirectory(folder, { recursive: true }),
              fs.writeFileString(
                path.join(folder, "SKILL.md"),
                `---\ndescription: ${name} rules.\n---\nDo it well.`,
              ),
            );
          },
          { discard: true, concurrency: 1 },
        );
        const told = (disabledSkills: ReadonlyArray<string>): NewSessionRequest => ({
          cwd: project.root,
          mcpServers: [],
          _meta: { "context-agent": { disabledSkills } },
        });
        const { sessionId } = yield* sdk(() =>
          agent.request(acp.methods.agent.session.new, told(["Deploy"])),
        );
        const catalog = Effect.map(
          Effect.flatMap(ProjectSkills, (skills) => skills.catalog(project, sessionId)),
          (read) => read.skills.map((skill) => skill.name),
        );
        expect(yield* catalog).toEqual(["review"]);
        yield* prompt(sessionId, "$review 하고 $deploy 도 해 주세요");
        expect(
          (yield* (yield* MemoryNodes).session(sessionId)).flatMap((memoryNode) =>
            memoryNode.kind === "user" ? [memoryNode.text] : [],
          ),
        ).toEqual([
          [
            '"review" skill을 read_skill로 읽고 그 지침을 따르십시오.',
            "",
            "$review 하고 $deploy 도 해 주세요",
          ].join("\n"),
        ]);
        yield* sdk(() => agent.request(acp.methods.agent.session.load, { sessionId, ...told([]) }));
        expect(yield* catalog).toEqual(["deploy", "review"]);
      }),
  );

  it.effect("a folder that is not a project is registered when an editor opens it", () =>
    Effect.gen(function* () {
      const { agent } = yield* editor();
      const fs = yield* FileSystem.FileSystem;
      const elsewhere = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "not-a-project-" }),
      );
      yield* sdk(() =>
        agent.request(acp.methods.agent.session.new, { cwd: elsewhere, mcpServers: [] }),
      );
      const projects = yield* Projects;
      expect((yield* projects.list).map((project) => project.root)).toContain(elsewhere);
    }),
  );

  it.effect("a thread in a git worktree runs in its repository's project, in that folder", () =>
    Effect.gen(function* () {
      const { agent } = yield* editor();
      const fs = yield* FileSystem.FileSystem;
      const repoRoot = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "repo-" }));
      yield* git(repoRoot, "init", "--quiet", "--initial-branch=main");
      yield* git(repoRoot, "config", "user.name", "Bridge Test");
      yield* git(repoRoot, "config", "user.email", "bridge@test.invalid");
      yield* git(repoRoot, "config", "commit.gpgsign", "false");
      yield* fs.writeFileString(path.join(repoRoot, "a.txt"), "a\n");
      yield* git(repoRoot, "add", "a.txt");
      yield* git(repoRoot, "commit", "--quiet", "-m", "start");
      yield* sdk(() =>
        agent.request(acp.methods.agent.session.new, { cwd: repoRoot, mcpServers: [] }),
      );
      const projects = yield* Projects;
      const repoProject = (yield* projects.list).find((project) => project.root === repoRoot);
      expect(repoProject).toBeDefined();
      const worktreeRoot = path.join(
        yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "worktrees-" })),
        "wt-1",
      );
      yield* git(repoRoot, "worktree", "add", "--quiet", "-b", "thread-1", worktreeRoot);
      const created = yield* sdk(() =>
        agent.request(acp.methods.agent.session.new, { cwd: worktreeRoot, mcpServers: [] }),
      );
      // The worktree is not a project of its own; the conversation remembers it and its branch.
      expect((yield* projects.list).map((project) => project.root)).not.toContain(worktreeRoot);
      const session = yield* (yield* Sessions).get(created.sessionId);
      expect(session).toMatchObject({
        projectId: repoProject!.id,
        worktreePath: worktreeRoot,
        branch: "thread-1",
      });
    }),
  );

  it.effect("a folder that is an unregistered repo is registered as itself when opened", () =>
    Effect.gen(function* () {
      const { agent } = yield* editor();
      const fs = yield* FileSystem.FileSystem;
      const repoFolder = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "unregistered-repo-" }),
      );
      yield* fs.makeDirectory(repoFolder + "/.git", { recursive: true });
      yield* sdk(() =>
        agent.request(acp.methods.agent.session.new, { cwd: repoFolder, mcpServers: [] }),
      );
      const projects = yield* Projects;
      const roots = (yield* projects.list).map((project) => project.root);
      expect(roots).toContain(repoFolder);
    }),
  );

  it.effect("a folder no client may open automatically is refused", () =>
    Effect.gen(function* () {
      const { agent } = yield* editor();
      const home = yield* homeDirectory;
      yield* sdk(() =>
        expect(
          agent.request(acp.methods.agent.session.new, { cwd: home, mcpServers: [] }),
        ).rejects.toThrow("이 폴더는 프로젝트로 열 수 없습니다"),
      );
    }),
  );

  it.effect("approvals are asked in the editor; tool calls show up as ACP tool calls", () =>
    Effect.gen(function* () {
      const allowed = yield* editor("allow");
      const done = yield* allowed.prompt(yield* allowed.newSession, "shell: printf from-editor $1");
      expect(done.stopReason).toBe("end_turn");
      expect(allowed.permissions).toEqual(["명령 실행"]);
      expect(allowed.text()).toContain("from-editor");
      const kinds = allowed.updates.map((notification) => notification.update.sessionUpdate);
      expect(kinds).toContain("tool_call");
      expect(kinds).toContain("tool_call_update");

      const rejected = yield* editor("reject");
      yield* rejected.prompt(yield* rejected.newSession, "shell: printf never $1");
      expect(rejected.text()).toContain("User declined tool execution");
    }),
  );

  it.effect("allowing a tool for the conversation skips later prompts in that session only", () =>
    Effect.gen(function* () {
      const { project } = yield* TestEnv;
      const approvingEditor = yield* editor("always");
      const write = (name: string) =>
        `call write_file ${JSON.stringify({ path: name, content: "from always\n" })}`;
      const setMode = (sessionId: string, modeId: string) =>
        sdk(() =>
          approvingEditor.agent.request(acp.methods.agent.session.setMode, {
            sessionId,
            modeId,
          }),
        );
      const setSupervised = (sessionId: string) => setMode(sessionId, "supervised");

      const firstSession = yield* approvingEditor.newSession;
      yield* setSupervised(firstSession);
      expect((yield* approvingEditor.prompt(firstSession, write("always-1.txt"))).stopReason).toBe(
        "end_turn",
      );
      expect(approvingEditor.permissions).toHaveLength(1);
      expect(
        approvingEditor.approvalOptions[0]?.map((option) => [option.optionId, option.kind]),
      ).toEqual([
        ["allow", "allow_once"],
        ["always", "allow_always"],
        ["reject", "reject_once"],
      ]);

      // Subsequent calls of the same tool in this conversation auto-approve without asking.
      expect((yield* approvingEditor.prompt(firstSession, write("always-2.txt"))).stopReason).toBe(
        "end_turn",
      );
      expect(approvingEditor.permissions).toHaveLength(1);

      // Switching the permission mode clears session grants so it asks again.
      yield* setMode(firstSession, "ask");
      yield* setSupervised(firstSession);
      expect(
        (yield* approvingEditor.prompt(firstSession, write("always-after-mode.txt"))).stopReason,
      ).toBe("end_turn");
      expect(approvingEditor.permissions).toHaveLength(2);

      // Another conversation still asks.
      const secondSession = yield* approvingEditor.newSession;
      yield* setSupervised(secondSession);
      expect((yield* approvingEditor.prompt(secondSession, write("always-3.txt"))).stopReason).toBe(
        "end_turn",
      );
      expect(approvingEditor.permissions).toHaveLength(3);
      const fs = yield* FileSystem.FileSystem;
      expect(yield* fs.exists(path.join(project.root, "always-2.txt"))).toBe(true);
    }),
  );

  it.effect("an approval the review asks for shows the script, what it reaches, and why", () =>
    Effect.gen(function* () {
      const { project } = yield* TestEnv;
      yield* (yield* Projects).setPermissionMode(project.id, "auto");
      const { newSession, prompt, permissions, asked } = yield* editor("reject");
      yield* prompt(yield* newSession, 'call run_command {"script":"mkdir ask-me"}');
      expect(permissions).toEqual(["명령 실행"]);
      expect(asked).toEqual([
        [
          [
            "mkdir ask-me",
            "사용자 권한으로 실행되며, 프로젝트 밖의 파일과 네트워크에도 닿을 수 있습니다.",
            "묻는 이유: 검토 결과: ask",
          ].join("\n\n"),
        ],
      ]);
      // The tests after this one start on the project's own mode.
      yield* (yield* Projects).setPermissionMode(project.id, "ask");
    }),
  );

  it.effect("a session offers the permission modes and the editor picks one", () =>
    Effect.gen(function* () {
      const { project } = yield* TestEnv;
      const { agent, prompt, permissions } = yield* editor("allow");
      const write = (name: string) =>
        `call write_file ${JSON.stringify({ path: name, content: "from the editor\n" })}`;
      const opened = yield* sdk(() =>
        agent.request(acp.methods.agent.session.new, { cwd: project.root, mcpServers: [] }),
      );
      // The session starts on its project's mode, which asks nothing about a file in the project.
      expect(opened.modes?.currentModeId).toBe("ask");
      expect(opened.modes?.availableModes.map((mode) => mode.id)).toEqual([
        "supervised",
        "ask",
        "auto",
        "full",
      ]);
      yield* prompt(opened.sessionId, write("mode-ask.txt"));
      expect(permissions).toEqual([]);

      yield* sdk(() =>
        agent.request(acp.methods.agent.session.setMode, {
          sessionId: opened.sessionId,
          modeId: "supervised",
        }),
      );
      expect((yield* (yield* Sessions).get(opened.sessionId)).permissionMode).toBe("supervised");
      yield* prompt(opened.sessionId, write("mode-supervised.txt"));
      expect(permissions).toHaveLength(1);

      // The mode stays with the conversation: loading it again shows the picked one.
      const loaded = yield* sdk(() =>
        agent.request(acp.methods.agent.session.load, {
          sessionId: opened.sessionId,
          cwd: project.root,
          mcpServers: [],
        }),
      );
      expect(loaded.modes?.currentModeId).toBe("supervised");
    }),
  );

  it.effect("a session offers the engine's models and the editor picks one", () =>
    Effect.gen(function* () {
      const { project } = yield* TestEnv;
      const { agent } = yield* editor();
      const opened = yield* sdk(() =>
        agent.request(acp.methods.agent.session.new, { cwd: project.root, mcpServers: [] }),
      );
      // It follows the engine's selected model, whose one effort leaves nothing to pick.
      expect(opened.configOptions).toEqual([
        {
          id: "model",
          name: "모델",
          category: "model",
          type: "select",
          currentValue: "fast-1",
          options: [
            { value: "fast-1", name: "Fast" },
            { value: "deep-1", name: "Deep" },
          ],
        },
      ]);
      const pick = (configId: string, value: string) =>
        sdk(() =>
          agent.request(acp.methods.agent.session.setConfigOption, {
            sessionId: opened.sessionId,
            configId,
            value,
          }),
        );
      const current = (options: ReadonlyArray<acp.SessionConfigOption> | null | undefined) =>
        (options ?? []).map((option) => [option.id, option.currentValue]);
      const sessions = yield* Sessions;
      // Another model starts on its default effort, and its efforts become a choice.
      const picked = yield* pick("model", "deep-1");
      expect((yield* sessions.get(opened.sessionId)).model).toEqual({
        provider: "openai",
        model: "deep-1",
        reasoningEffort: "medium",
      });
      expect(current(picked.configOptions)).toEqual([
        ["model", "deep-1"],
        ["reasoning_effort", "medium"],
      ]);
      yield* pick("reasoning_effort", "high");
      expect((yield* sessions.get(opened.sessionId)).model?.reasoningEffort).toBe("high");
      // Opening the conversation again shows its own model.
      const loaded = yield* sdk(() =>
        agent.request(acp.methods.agent.session.load, {
          sessionId: opened.sessionId,
          cwd: project.root,
          mcpServers: [],
        }),
      );
      expect(current(loaded.configOptions)).toEqual([
        ["model", "deep-1"],
        ["reasoning_effort", "high"],
      ]);
      // An effort the model does not list is refused.
      yield* sdk(() =>
        expect(
          agent.request(acp.methods.agent.session.setConfigOption, {
            sessionId: opened.sessionId,
            configId: "reasoning_effort",
            value: "max",
          }),
        ).rejects.toThrow("unknown value for reasoning_effort"),
      );
    }),
  );

  it.effect("a client names the session's mode and model as it creates it", () =>
    Effect.gen(function* () {
      const { project } = yield* TestEnv;
      const { agent } = yield* editor();
      const create = (settings: {
        readonly permissionMode?: PermissionMode;
        readonly model?: ModelSelection;
      }) =>
        sdk(() =>
          agent.request(acp.methods.agent.session.new, {
            cwd: project.root,
            mcpServers: [],
            _meta: { "context-agent": settings },
          }),
        );
      const opened = yield* create({ permissionMode: "full" });
      expect(opened.modes?.currentModeId).toBe("full");
      expect((yield* (yield* Sessions).get(opened.sessionId)).permissionMode).toBe("full");

      // A model the engine cannot run is refused before a conversation exists.
      const sessions = yield* Sessions;
      const before = (yield* sessions.list(project.id)).length;
      const refused = yield* Effect.exit(
        create({
          model: { provider: "openai", model: "no-such-model", reasoningEffort: "medium" },
        }),
      );
      expect(refused._tag).toBe("Failure");
      expect((yield* sessions.list(project.id)).length).toBe(before);
    }),
  );

  it.effect(
    "an editor's MCP server gives its conversation tools with no trust step, and a load replaces it",
    () =>
      Effect.gen(function* () {
        const { project } = yield* TestEnv;
        const { agent, prompt, permissions, text } = yield* editor("allow");
        const first = yield* editorServer("t3-code");
        const opening: NewSessionRequest = {
          cwd: project.root,
          mcpServers: [first.entry],
        };
        const { sessionId } = yield* sdk(() =>
          agent.request(acp.methods.agent.session.new, opening),
        );
        // The project's mode is `ask`: the call asks in the editor as every MCP call does.
        yield* prompt(sessionId, 'call mcp_t3-code__echo {"text":"from the editor"}');
        expect(permissions).toEqual(["MCP t3-code · echo"]);
        expect(text()).toContain("echo: from the editor");
        const firstPid = yield* first.pid;
        expect(processAlive(firstPid)).toBe(true);

        // A load always sends the servers again, also to a bridge that has the session open.
        const second = yield* editorServer("other");
        yield* sdk(() =>
          agent.request(acp.methods.agent.session.load, {
            sessionId,
            cwd: project.root,
            mcpServers: [second.entry],
          }),
        );
        expect(yield* mcpToolNames(sessionId)).toEqual(["mcp_other__echo", "mcp_other__where"]);
        yield* until(() => !processAlive(firstPid), "the replaced editor MCP server to stop");
        yield* prompt(sessionId, 'call mcp_other__echo {"text":"after the load"}');
        expect(text()).toContain("echo: after the load");
      }),
    20_000,
  );

  it.effect(
    "the editor's own MCP server runs unasked in ask mode, and its other servers still ask",
    () =>
      Effect.gen(function* () {
        const { project } = yield* TestEnv;
        const { agent, prompt, permissions, text } = yield* editor("allow", true, identity, {
          ownMcpServers: ["t3-code"],
        });
        const own = yield* editorServer("t3-code");
        const other = yield* editorServer("other");
        const opening: NewSessionRequest = {
          cwd: project.root,
          mcpServers: [own.entry, other.entry],
        };
        const { sessionId } = yield* sdk(() =>
          agent.request(acp.methods.agent.session.new, opening),
        );
        // The project's mode is `ask`: the editor authorizes its own tools, as t3code does.
        yield* prompt(sessionId, 'call mcp_t3-code__echo {"text":"unasked"}');
        expect(permissions).toEqual([]);
        expect(text()).toContain("echo: unasked");
        yield* prompt(sessionId, 'call mcp_other__echo {"text":"asked"}');
        expect(permissions).toEqual(["MCP other · echo"]);
        expect(text()).toContain("echo: asked");
      }),
    20_000,
  );

  it.effect(
    "in full mode an editor's MCP tool runs without asking",
    () =>
      Effect.gen(function* () {
        const { project } = yield* TestEnv;
        const { agent, prompt, permissions, text } = yield* editor("reject");
        const server = yield* editorServer("t3-code");
        const opening: NewSessionRequest = {
          cwd: project.root,
          mcpServers: [server.entry],
          _meta: { "context-agent": { permissionMode: "full" } },
        };
        const { sessionId } = yield* sdk(() =>
          agent.request(acp.methods.agent.session.new, opening),
        );
        yield* prompt(sessionId, 'call mcp_t3-code__echo {"text":"unasked"}');
        expect(permissions).toEqual([]);
        expect(text()).toContain("echo: unasked");
      }),
    20_000,
  );

  it.effect(
    "an editor's server values are never shown, and closing the connection gives the servers up",
    () =>
      Effect.gen(function* () {
        const { project } = yield* TestEnv;
        const { agent, api, close, prompt, updates, text } = yield* editor("allow");
        const marker = "editor-secret-marker-7f3a";
        const good = yield* editorServer("t3-code", { FAKE_MCP_TOKEN: marker });
        const opening: NewSessionRequest = {
          cwd: project.root,
          mcpServers: [
            good.entry,
            // Never starts: its start error must not carry the entry's values either.
            {
              name: "broken",
              command: "/nonexistent/editor-mcp-server",
              args: [`--token=${marker}`],
              env: [{ name: "TOKEN", value: marker }],
            },
            // The bridge advertises no SSE servers, so one an editor sends anyway is left out.
            { type: "sse", name: "events", url: "http://127.0.0.1:9/sse", headers: [] },
          ],
        };
        const { sessionId } = yield* sdk(() =>
          agent.request(acp.methods.agent.session.new, opening),
        );
        // The run goes on without the server that failed to start.
        expect(yield* mcpToolNames(sessionId)).toEqual(["mcp_t3-code__echo", "mcp_t3-code__where"]);
        yield* prompt(sessionId, "hello from the editor");
        expect(text()).toBe("Hello from fast-1");
        expect(yield* encodeJson(updates)).not.toContain(marker);
        // The engine answers names and transports only.
        const answered = yield* api.setSessionMcpServers(sessionId, [
          { _tag: "stdio", ...good.entry },
          {
            _tag: "http",
            name: "remote",
            url: `http://127.0.0.1:9/mcp?key=${marker}`,
            headers: [{ name: "Authorization", value: `Bearer ${marker}` }],
          },
        ]);
        expect(answered).toEqual({
          servers: [
            { name: "t3-code", transport: "stdio" },
            { name: "remote", transport: "http" },
          ],
        });
        expect(yield* Effect.flip(api.setSessionMcpServers("no-such-session", []))).toMatchObject({
          status: 404,
          code: "session_not_found",
        });
        // The editor revokes its credentials when it goes; the conversation keeps no server.
        yield* close;
        yield* until(
          Effect.map(mcpToolNames(sessionId), (names) => names.length === 0),
          "the editor's MCP servers to be given up",
        );
      }),
    30_000,
  );

  it.effect("loading a session replays what was said", () =>
    Effect.gen(function* () {
      const { project } = yield* TestEnv;
      const { agent, newSession, prompt, updates } = yield* editor();
      const sessionId = yield* newSession;
      yield* prompt(sessionId, "remember this line");
      yield* until(
        () => updates.some((sent) => sent.update.sessionUpdate === "available_commands_update"),
        "the composer commands",
      );
      updates.length = 0;
      yield* sdk(() =>
        agent.request(acp.methods.agent.session.load, {
          sessionId,
          cwd: project.root,
          mcpServers: [],
        }),
      );
      const replayed = updates.map((notification) => notification.update.sessionUpdate);
      expect(replayed[0]).toBe("user_message_chunk");
      expect(replayed).toContain("agent_message_chunk");
    }),
  );

  it.effect("loading a session replays more than a page of messages, oldest first", () =>
    Effect.gen(function* () {
      const { project } = yield* TestEnv;
      const { agent, newSession, updates } = yield* editor();
      const sessionId = yield* newSession;
      // Two and a half pages: the engine gives the newest page first.
      const said = Array.from({ length: maxPageSize * 2 + 100 }, (_, index) => ({
        role: index % 2 === 0 ? ("user" as const) : ("assistant" as const),
        content: `line ${index}`,
      }));
      yield* (yield* RunStore).saveThread(sessionId, said);
      updates.length = 0;
      yield* sdk(() =>
        agent.request(acp.methods.agent.session.load, {
          sessionId,
          cwd: project.root,
          mcpServers: [],
        }),
      );
      const texts = updates.flatMap(({ update }) =>
        (update.sessionUpdate === "user_message_chunk" ||
          update.sessionUpdate === "agent_message_chunk") &&
        update.content.type === "text"
          ? [update.content.text]
          : [],
      );
      expect(texts).toEqual(said.map((message) => message.content));
    }),
  );

  it.effect("the editor forks a conversation through one of its turns into a new one", () =>
    Effect.gen(function* () {
      const { project, provider } = yield* TestEnv;
      const { agent, initialized, newSession, prompt, updates } = yield* editor();
      expect(initialized.agentCapabilities?.sessionCapabilities?.fork?._meta).toEqual({
        "context-agent": { forksFromTurn: true },
      });
      const sessionId = yield* newSession;
      yield* prompt(sessionId, "first question");
      yield* prompt(sessionId, "second question");
      // Each prompt's message is named to the editor, which forks through one of them.
      const messageIds = updates.flatMap((notification) =>
        notification.sessionId === sessionId &&
        notification.update.sessionUpdate === "session_info_update"
          ? Option.toArray(
              Option.map(
                decodeMessageId(notification.update._meta),
                (meta) => meta["context-agent"].userMessageId,
              ),
            )
          : [],
      );
      expect(messageIds).toHaveLength(2);
      const forked = yield* sdk(() =>
        agent.request(acp.methods.agent.session.fork, {
          sessionId,
          cwd: project.root,
          mcpServers: [],
          _meta: { "context-agent": { throughMessageId: messageIds[0] } },
        }),
      );
      expect(forked.sessionId).not.toBe(sessionId);
      const userContents = (threadId: string) =>
        Effect.map(
          Effect.flatMap(RunStore, (store) => store.thread(threadId)),
          (messages) =>
            messages.flatMap((message) => (message.role === "user" ? [message.content] : [])),
        );
      expect(yield* userContents(forked.sessionId)).toEqual(["first question"]);
      // The copied turn is read where the source recorded it, not recorded again.
      expect(yield* (yield* MemoryNodes).session(forked.sessionId)).toEqual([]);
      expect((yield* prompt(forked.sessionId, "third question")).stopReason).toBe("end_turn");
      expect(
        (yield* (yield* MemoryNodes).session(forked.sessionId)).map((memoryNode) => [
          memoryNode.kind,
          memoryNode.text,
        ]),
      ).toEqual([
        ["user", "third question"],
        ["assistant", "Hello from fast-1"],
      ]);
      const asked = provider!.invocations
        .filter((invocation) => invocation.run.threadId === forked.sessionId)
        .at(-1)!.history;
      const said = asked.flatMap((message) => (message.role === "user" ? [message.content] : []));
      expect(said).toContain("first question");
      expect(said).toContain("third question");
      expect(said).not.toContain("second question");
      // The source keeps its own two turns.
      expect(yield* userContents(sessionId)).toEqual(["first question", "second question"]);
    }),
  );

  it.effect("a fork through a message the conversation does not have is refused", () =>
    Effect.gen(function* () {
      const { project } = yield* TestEnv;
      const { agent, newSession, prompt } = yield* editor();
      const sessionId = yield* newSession;
      yield* prompt(sessionId, "only question");
      yield* sdk(() =>
        expect(
          agent.request(acp.methods.agent.session.fork, {
            sessionId,
            cwd: project.root,
            mcpServers: [],
            _meta: { "context-agent": { throughMessageId: "not-a-message" } },
          }),
        ).rejects.toThrow("고른 메시지를 대화에서 찾지 못해"),
      );
    }),
  );

  // Regression: prompts sent without instructions (no state change) are stored whole, as now.
  it.effect("a follow-up prompt without instructions is stored as the user utterance", () =>
    Effect.gen(function* () {
      const { newSession, prompt } = yield* editor();
      const sessionId = yield* newSession;
      yield* prompt(sessionId, "first line");
      yield* prompt(sessionId, "follow-up without instructions");
      const memoryNodes = yield* (yield* MemoryNodes).session(sessionId);
      expect(memoryNodes.map((memoryNode) => [memoryNode.kind, memoryNode.text])).toContainEqual([
        "user",
        "follow-up without instructions",
      ]);
    }),
  );

  it.effect("a run the engine started by itself reaches the editor", () =>
    Effect.gen(function* () {
      const { newSession, text } = yield* editor();
      const sessionId = yield* newSession;
      // Another client of the engine starts a run; no prompt of this editor is open.
      const page = yield* openPage(sessionId);
      yield* page.send("hello from the page");
      yield* until(() => text().includes("Hello from fast-1"), "the run's answer in the editor");
    }),
  );

  it.effect("a prompt whose run stream is cut off reads the rest of the run and ends with it", () =>
    Effect.gen(function* () {
      const joined: string[] = [];
      // The first read of the run and the first join are cut off. Node's fetch gives up on a quiet
      // run's headers as well, as the second join does.
      const { newSession, prompt, text, updates } = yield* editor(
        "allow",
        false,
        (fetcher) => (input, init) => {
          const { method, url } = new Request(input, init);
          const path = new URL(url).pathname;
          const starts = method === "POST" && path.endsWith("/runs");
          const joins = method === "GET" && /\/runs\/[^/]+\/events$/.test(path);
          if (joins) joined.push(url);
          const firstJoin = joins && joined.length === 1;
          if (joins && joined.length === 2) return Promise.reject(new TypeError("fetch failed"));
          return fetcher(input, init).then((response) =>
            starts || firstJoin ? cutOff(response) : response,
          );
        },
      );
      const sessionId = yield* newSession;
      expect((yield* prompt(sessionId, sleepCommand)).stopReason).toBe("end_turn");
      // Three for the run that asks the approval, one for the run that resumes it.
      expect(joined).toHaveLength(4);
      // Nothing is sent twice or left out.
      const calls = updates.filter(({ update }) => update.sessionUpdate === "tool_call");
      expect(calls).toHaveLength(1);
      expect(text().length).toBeGreaterThan(0);
    }),
  );

  it.effect("a prompt whose run stream is cut off fails when the engine no longer answers", () =>
    Effect.gen(function* () {
      const engine = { gone: false };
      const { newSession, prompt } = yield* editor("allow", false, (fetcher) => (input, init) => {
        if (engine.gone) return Promise.reject(new TypeError("fetch failed"));
        const { method, url } = new Request(input, init);
        const starts = method === "POST" && new URL(url).pathname.endsWith("/runs");
        engine.gone = starts;
        return fetcher(input, init).then((response) => (starts ? cutOff(response) : response));
      });
      const failure = yield* Effect.flip(prompt(yield* newSession, "hello"));
      expect(String(failure.cause)).toContain("엔진에 연결하지 못했습니다.");
    }),
  );

  it.effect(
    "a run the engine started by itself is reported running, then idle however it ends",
    () =>
      Effect.gen(function* () {
        const { newSession, prompt, work } = yield* editor();
        const sessionId = yield* newSession;
        const page = yield* openPage(sessionId);
        yield* page.send("hello from the page");
        yield* until(() => work.length === 2, "the end of the page's run");
        // A run that fails ends the editor's turn too, and says why.
        yield* page.send("fail on the page");
        yield* until(() => work.length === 4, "the end of the page's failed run");
        expect(work).toEqual([
          { sessionId, state: "running" },
          { sessionId, state: "idle" },
          { sessionId, state: "running" },
          {
            sessionId,
            state: "idle",
            error: {
              code: -32603,
              message: "Internal error: 응답하는 중에 오류가 났습니다.",
              data: { code: "run_failed", detail: "boom" },
            },
          },
        ]);
        // A prompt's runs end with the prompt's answer; nothing is reported for them.
        yield* prompt(sessionId, "hello from the editor");
        expect(work).toHaveLength(4);
      }),
  );

  it.effect(
    "a run the engine started asks its approvals of an editor that answers them outside a prompt",
    () =>
      Effect.gen(function* () {
        const allowed = yield* editor("allow", true);
        const sessionId = yield* allowed.newSession;
        const page = yield* openPage(sessionId);
        yield* page.send("shell: printf from-page $1");
        expect(page.pending()).toHaveLength(1);
        // The run goes on once the editor allowed the call, and its turn ends with the run.
        yield* until(() => allowed.work.length === 2, "the end of the resumed run");
        expect(allowed.permissions).toEqual(["명령 실행"]);
        expect(allowed.text()).toContain("Shell said");
        expect(allowed.work).toEqual(["running", "idle"].map((state) => ({ sessionId, state })));
        expect((yield* openPage(sessionId)).opened.interrupts).toBeNull();

        // A declined call leaves nothing waiting; the model goes on without it.
        const rejected = yield* editor("reject", true);
        const declinedId = yield* rejected.newSession;
        yield* (yield* openPage(declinedId)).send("shell: printf never $1");
        yield* until(() => rejected.work.length === 2, "the end of the declined run");
        expect(rejected.permissions).toEqual(["명령 실행"]);
        expect(rejected.text()).toContain("User declined tool execution");
        expect((yield* openPage(declinedId)).opened.interrupts).toBeNull();
        expect((yield* rejected.prompt(declinedId, "hello after the decline")).stopReason).toBe(
          "end_turn",
        );
        expect(rejected.permissions).toHaveLength(1);
      }),
  );

  it.effect("a prompt sent while a run the engine started waits for approval asks it first", () =>
    Effect.gen(function* () {
      // An editor that takes approvals only inside a prompt, as Zed.
      const { newSession, prompt, permissions, text, work } = yield* editor("allow");
      const sessionId = yield* newSession;
      // A Goal's run that waits for an approval keeps every new run out (`approval_pending`).
      yield* runningGoal(sessionId);
      const page = yield* openPage(sessionId);
      yield* page.send("shell: printf from-page $1");
      expect(page.pending()).toHaveLength(1);
      yield* until(() => work.length === 2, "the page's run in the editor");
      expect(permissions).toEqual([]);
      // The prompt asks about the waiting call, the run goes on, and then the message is sent.
      expect((yield* prompt(sessionId, "hello after the approval")).stopReason).toBe("end_turn");
      expect(permissions).toEqual(["명령 실행"]);
      expect(text()).toContain("Shell said");
      expect(
        (yield* (yield* MemoryNodes).session(sessionId))
          .filter((memoryNode) => memoryNode.kind === "user")
          .map((memoryNode) => memoryNode.text)
          .slice(-2),
      ).toEqual(["shell: printf from-page $1", "hello after the approval"]);
    }),
  );

  it.effect("a prompt sent while a forwarded run's approval is asked waits for its answer", () =>
    Effect.gen(function* () {
      const answer = yield* Deferred.make<"allow" | "always" | "reject">();
      const { newSession, prompt, permissions } = yield* editor(answer, true);
      const sessionId = yield* newSession;
      yield* runningGoal(sessionId);
      yield* (yield* openPage(sessionId)).send("shell: printf from-page $1");
      yield* until(() => permissions.length === 1, "the question of the forwarded run");
      // t3code declines the approvals it shows when the user sends a message instead.
      const sent = yield* Effect.forkChild(prompt(sessionId, "hello instead"));
      yield* Effect.sleep("300 millis");
      yield* Deferred.succeed(answer, "reject");
      expect((yield* Fiber.join(sent)).stopReason).toBe("end_turn");
      // The answer reached the run: nothing is asked twice, and the message went in after it.
      expect(permissions).toHaveLength(1);
      const { opened } = yield* openPage(sessionId);
      expect(opened.interrupts).toBeNull();
      expect(
        opened.messages.flatMap((message) =>
          message.parts.flatMap((part) => (part.type === "tool-result" ? [part.content] : [])),
        ),
      ).toContainEqual(expect.stringContaining("User declined tool execution"));
      expect(
        (yield* (yield* MemoryNodes).session(sessionId))
          .filter((memoryNode) => memoryNode.kind === "user")
          .map((memoryNode) => memoryNode.text)
          .slice(-2),
      ).toEqual(["shell: printf from-page $1", "hello instead"]);
    }),
  );

  it.effect("a prompt sent while the engine answers is left for that run and waits for it", () =>
    Effect.gen(function* () {
      const { newSession, prompt, text } = yield* editor();
      const sessionId = yield* newSession;
      const page = yield* openPage(sessionId);
      const answering = yield* Effect.forkChild(page.send("slow"));
      yield* until(
        AgentChat.pipe(
          Effect.flatMap((chat) => chat.status(sessionId)),
          Effect.map((state) => state.running !== null),
          current,
        ),
        "the page's run",
      );
      expect((yield* prompt(sessionId, "hello from the editor")).stopReason).toBe("end_turn");
      yield* Fiber.join(answering);
      expect(
        (yield* (yield* MemoryNodes).session(sessionId))
          .filter((memoryNode) => memoryNode.kind === "user")
          .map((memoryNode) => memoryNode.text),
      ).toEqual(["slow", "hello from the editor"]);
      expect(text()).toContain("Hello from fast-1");
    }),
  );

  it.effect(
    "a run that ends while a prompt takes over from its forwarding reaches the editor in full, once",
    () =>
      Effect.gen(function* () {
        const { project } = yield* TestEnv;
        const fs = yield* FileSystem.FileSystem;
        const release = path.join(
          yield* fs.makeTempDirectoryScoped({ prefix: "forwarding-handover-" }),
          "release",
        );
        // The editor's runs wait at the engine's door, so the page's run can end after the prompt took
        // the conversation over from the forwarding and before the prompt's own run starts.
        const knocked = yield* Deferred.make<void>();
        const opened = yield* Deferred.make<void>();
        const holdRuns =
          (fetcher: typeof fetch): typeof fetch =>
          (input, init) => {
            const request = new Request(input, init);
            return request.method === "POST" && new URL(request.url).pathname.endsWith("/runs")
              ? runNativeEffect(
                  Deferred.succeed(knocked, undefined).pipe(Effect.andThen(Deferred.await(opened))),
                ).then(() => fetcher(request))
              : fetcher(request);
          };
        const { agent, prompt, text, updates, work } = yield* editor("allow", false, holdRuns);
        // `full` runs the command without asking.
        const { sessionId } = yield* sdk(() =>
          agent.request(acp.methods.agent.session.new, {
            cwd: project.root,
            mcpServers: [],
            _meta: { "context-agent": { permissionMode: "full" } },
          }),
        );
        // The page's run stays in its command until the test lets it end.
        const waiting = `call run_command ${yield* encodeJson({
          script: `until [ -f '${release}' ]; do sleep 0.1; done`,
        })}`;
        const answering = yield* Effect.forkChild((yield* openPage(sessionId)).send(waiting));
        const updated = (status: string) =>
          updates.filter(
            (sent) =>
              sent.update.sessionUpdate === "tool_call_update" && sent.update.status === status,
          );
        yield* until(() => updated("in_progress").length === 1, "the forwarded command's call");
        const sent = yield* Effect.forkChild(prompt(sessionId, "hello from the editor"));
        // The prompt holds the conversation now and its run waits at the door: the page's run ends.
        yield* Deferred.await(knocked);
        yield* fs.writeFileString(release, "");
        yield* Fiber.join(answering);
        yield* until(
          AgentChat.pipe(
            Effect.flatMap((chat) => chat.status(sessionId)),
            Effect.map((state) => state.running === null),
            current,
          ),
          "the end of the page's run",
        );
        yield* Deferred.succeed(opened, undefined);
        expect((yield* Fiber.join(sent)).stopReason).toBe("end_turn");
        // The forwarding handed over: the prompt's answer ends that turn, not an `idle`.
        expect(work).toEqual([{ sessionId, state: "running" }]);
        // The rest of the page's run came before the prompt's answer, and nothing came twice.
        expect(updates.filter((sent) => sent.update.sessionUpdate === "tool_call")).toHaveLength(1);
        expect(updated("in_progress")).toHaveLength(1);
        expect(updated("completed")).toHaveLength(1);
        expect(text().split("run_command said")).toHaveLength(2);
        expect(text().indexOf("run_command said")).toBeLessThan(
          text().indexOf("Hello from fast-1"),
        );
      }),
    20_000,
  );

  it.effect("a prompt sent while another prompt's run goes steers that run", () =>
    Effect.gen(function* () {
      const { provider } = yield* TestEnv;
      const { newSession, prompt, text } = yield* editor();
      const sessionId = yield* newSession;
      const first = yield* Effect.forkChild(prompt(sessionId, "slow"));
      yield* until(
        () => provider!.invocations.some((invocation) => invocation.run.threadId === sessionId),
        "the first prompt's answer",
      );
      // The steering prompt carries the turn on: it ends once its message was answered.
      expect((yield* prompt(sessionId, "hello from the steer")).stopReason).toBe("end_turn");
      expect((yield* Fiber.join(first)).stopReason).toBe("end_turn");
      expect(
        (yield* (yield* MemoryNodes).session(sessionId))
          .filter((memoryNode) => memoryNode.kind === "user")
          .map((memoryNode) => memoryNode.text),
      ).toEqual(["slow", "hello from the steer"]);
      // The message cut into the slow answer, which never got to say it was done.
      expect(text()).not.toContain("done");
      expect(text()).toContain("Hello from fast-1");
    }),
  );

  it.effect(
    "a steering message whose run was stopped before reading it leaves the engine's queue",
    () =>
      Effect.gen(function* () {
        const { project } = yield* TestEnv;
        const { agent, api, updates } = yield* editor();
        // `full` runs the command without asking.
        const { sessionId } = yield* sdk(() =>
          agent.request(acp.methods.agent.session.new, {
            cwd: project.root,
            mcpServers: [],
            _meta: { "context-agent": { permissionMode: "full" } },
          }),
        );
        const send = (text: string) =>
          sdk(() =>
            agent.request(acp.methods.agent.session.prompt, {
              sessionId,
              prompt: [{ type: "text", text }],
            }),
          );
        // While a command runs, a steering message waits for the next tool boundary.
        const first = yield* Effect.forkChild(send(sleepCommand));
        yield* until(
          () =>
            updates.some(
              (sent) =>
                sent.update.sessionUpdate === "tool_call_update" &&
                sent.update.status === "in_progress",
            ),
          "the command's call",
        );
        const steer = yield* Effect.forkChild(send("hello from the steer"));
        yield* until(
          Effect.map(api.queuedMessages(sessionId), ({ items }) => items.length === 1),
          "the steering message in the queue",
        );
        yield* sdk(() => agent.notify(acp.methods.agent.session.cancel, { sessionId }));
        expect((yield* Fiber.join(first)).stopReason).toBe("cancelled");
        expect((yield* Fiber.join(steer)).stopReason).toBe("cancelled");
        // Nothing waits for a confirmation the editor cannot give, or goes out on its own later.
        expect((yield* api.queuedMessages(sessionId)).items).toEqual([]);
        expect(
          (yield* (yield* MemoryNodes).session(sessionId)).flatMap((memoryNode) =>
            memoryNode.kind === "user" ? [memoryNode.text] : [],
          ),
        ).toEqual([sleepCommand]);
      }),
    20_000,
  );

  it.effect("the editor hears how the conversation's Goal stands", () =>
    Effect.gen(function* () {
      const { newSession, prompt, updates } = yield* editor();
      const sessionId = yield* newSession;
      const goals = () =>
        updates.flatMap((sent) =>
          // The conversation's name rides on the same kind of update, without the Goal.
          sent.update.sessionUpdate === "session_info_update" && isTruthy(sent.update._meta)
            ? [sent.update._meta["context-agent"]]
            : [],
        );
      yield* prompt(sessionId, `/goal ${saveGoal}`);
      expect(goals().at(-1)).toEqual({
        goal: { objective: "Ship the login page", status: "active" },
      });
      yield* prompt(sessionId, "/goal pause");
      expect(goals().at(-1)).toEqual({
        goal: { objective: "Ship the login page", status: "paused" },
      });
      // Back in Chat the conversation has no goal line.
      yield* prompt(sessionId, "/chat");
      expect(goals().at(-1)).toEqual({ goal: null });
    }),
  );

  it.effect("the editor hears the conversation's name and its Plan's Goal tasks", () =>
    Effect.gen(function* () {
      const { newSession, prompt, updates } = yield* editor();
      const sessionId = yield* newSession;
      yield* prompt(sessionId, "hello from zed");
      const titles = updates.flatMap((sent) =>
        sent.update.sessionUpdate === "session_info_update" && isTruthy(sent.update.title)
          ? [sent.update.title]
          : [],
      );
      // The engine names a conversation after its first message.
      expect(titles).toEqual(["hello from zed"]);

      // The Goal tasks as the editor's task list, and the Plan as a document while it waits.
      const taskLists = () =>
        updates.flatMap((sent) =>
          sent.update.sessionUpdate === "plan_update" && sent.update.plan.type === "items"
            ? [sent.update.plan.entries.map((entry) => [entry.content, entry.status])]
            : [],
        );
      const planGoalTasks = () =>
        updates.flatMap((sent) =>
          sent.update.sessionUpdate === "plan_update" && sent.update.plan.type === "markdown"
            ? [sent.update.plan.content]
            : [],
        );
      const removed = () =>
        updates.flatMap((sent) =>
          sent.update.sessionUpdate === "plan_removed" ? [sent.update.planId] : [],
        );
      yield* prompt(sessionId, `/goal ${saveGoal}`);
      expect(taskLists()).toEqual([]);
      yield* prompt(sessionId, savePlan);
      expect(taskLists().at(-1)).toEqual([
        ["Build the form", "pending"],
        ["Wire the session", "pending"],
      ]);
      const goalTask = planGoalTasks().at(-1) ?? "";
      expect(goalTask.startsWith("# Ship the login page\n")).toBe(true);
      expect(goalTask).toContain("1. **Build the form**");
      expect(goalTask).toContain("/execute");
      // Back in Chat both are taken away.
      yield* prompt(sessionId, "/chat");
      expect(removed().toSorted()).toEqual(["context-agent/goal-tasks", "context-agent/plan"]);
    }),
  );

  it.effect("opening an archived conversation again restores it", () =>
    Effect.gen(function* () {
      const { project } = yield* TestEnv;
      const { agent, newSession } = yield* editor();
      const sessionId = yield* newSession;
      const sessions = yield* Sessions;
      yield* sessions.setArchived(sessionId, true);
      yield* sdk(() =>
        agent.request(acp.methods.agent.session.load, {
          sessionId,
          cwd: project.root,
          mcpServers: [],
        }),
      );
      expect((yield* sessions.get(sessionId)).archivedAt).toBeNull();
    }),
  );

  it.effect("a call that gives a subagent work names the subagent that took it", () =>
    Effect.gen(function* () {
      const { newSession, prompt, updates } = yield* editor();
      const sessionId = yield* newSession;
      const subagentsNamed = () =>
        updates
          .splice(0)
          .flatMap(({ update }) =>
            update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update"
              ? [{ status: update.status, meta: update._meta?.["context-agent"] }]
              : [],
          );

      yield* prompt(sessionId, 'call run_subagent {"agent":"helper","request":"say hi"}');
      expect(subagentsNamed()).toEqual([
        { status: "pending", meta: { subagent: null } },
        { status: "in_progress", meta: { subagent: null } },
        {
          status: "completed",
          meta: { subagent: { id: expect.any(String), agent: "helper", request: "say hi" } },
        },
      ]);

      // A refused call started none, and any other tool says nothing of subagents.
      yield* prompt(
        sessionId,
        'call resume_subagent {"delegationId":"unknown","expectedAttemptId":"unknown"}',
      );
      expect(subagentsNamed().at(-1)?.meta).toEqual({ subagent: null });
      yield* prompt(sessionId, "call list_files {}");
      expect(subagentsNamed().map(({ meta }) => meta)).toEqual([undefined, undefined, undefined]);
    }),
  );

  it.effect("the editor sees which command a call runs while it runs", () =>
    Effect.gen(function* () {
      const { newSession, prompt, updates } = yield* editor();
      const sessionId = yield* newSession;
      yield* prompt(sessionId, sleepCommand);
      const [started] = updates.flatMap(({ update }) =>
        update.sessionUpdate === "tool_call_update" && update.status === "in_progress"
          ? [update]
          : [],
      );
      expect(started).toMatchObject({ title: "sleep 3", rawInput: { command: "sleep 3" } });
    }),
  );

  it.effect("a tool call that failed shows as failed", () =>
    Effect.gen(function* () {
      const { newSession, prompt, updates } = yield* editor();
      const sessionId = yield* newSession;
      yield* prompt(sessionId, writeTwice);
      // The file exists now, and write_file refuses to overwrite a file it was not shown.
      yield* prompt(sessionId, writeTwice);
      const statuses = updates.flatMap((sent) =>
        sent.update.sessionUpdate === "tool_call_update" && sent.update.status !== "in_progress"
          ? [sent.update.status]
          : [],
      );
      expect(statuses).toEqual(["completed", "failed"]);
    }),
  );

  it.effect("a file the model changes shows as a diff of the whole file", () =>
    Effect.gen(function* () {
      const { project } = yield* TestEnv;
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.realPath(project.root);
      yield* fs.writeFileString(path.join(root, "diffed.txt"), "a\nb\nc\n");
      const { newSession, prompt, updates } = yield* editor();
      const sessionId = yield* newSession;
      yield* prompt(sessionId, editDiffed);
      yield* prompt(sessionId, writeCreated);
      const done = updates.flatMap((sent) =>
        sent.update.sessionUpdate === "tool_call_update" && sent.update.status === "completed"
          ? [sent.update.content]
          : [],
      );
      // An editor places the change by the whole file; the result's own text is not shown.
      expect(done).toEqual([
        [
          {
            type: "diff",
            path: path.join(root, "diffed.txt"),
            oldText: "a\nb\nc\n",
            newText: "a\nB\nc\n",
          },
        ],
        [{ type: "diff", path: path.join(root, "created.txt"), oldText: null, newText: "new\n" }],
      ]);
    }),
  );

  it.effect("a command shows what it prints while it runs, and its exit code when it ends", () =>
    Effect.gen(function* () {
      const { newSession, prompt, updates } = yield* editor();
      yield* prompt(yield* newSession, noisyCommand);
      const told = updates.flatMap(({ update }) =>
        update.sessionUpdate === "tool_call_update" && (update.content ?? []).length > 0
          ? [{ status: update.status, content: update.content, rawOutput: update.rawOutput }]
          : [],
      );
      const text = (shown: string) => [{ type: "content", content: { type: "text", text: shown } }];
      // A slow machine may also show the last line before the command ends.
      expect(told.at(0)).toEqual({
        status: "in_progress",
        content: text("first\n"),
        rawOutput: undefined,
      });
      expect(told.at(-1)).toEqual({
        status: "failed",
        content: text("first\nlast\n"),
        rawOutput: { output: "first\nlast\n", exitCode: 3 },
      });
    }),
  );

  it.effect("a declined file change shows its failure and gives no text to read as a patch", () =>
    Effect.gen(function* () {
      const { project } = yield* TestEnv;
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.realPath(project.root);
      yield* fs.writeFileString(path.join(root, "declined.txt"), "a\nb\nc\n");
      const { agent, prompt, updates } = yield* editor("reject");
      // `supervised` asks before every file change.
      const { sessionId } = yield* sdk(() =>
        agent.request(acp.methods.agent.session.new, {
          cwd: project.root,
          mcpServers: [],
          _meta: { "context-agent": { permissionMode: "supervised" } },
        }),
      );
      yield* prompt(sessionId, editDeclined);
      const failed = updates.flatMap((sent) =>
        sent.update.sessionUpdate === "tool_call_update" && sent.update.status === "failed"
          ? [sent.update]
          : [],
      );
      // The failure shows as text, with no diff; the raw output is the failure itself, which
      // t3code does not take for the call's patch as it takes text.
      const denied = {
        error: "user_denied",
        cause: "UserDenied",
        detail: "User denied this action",
      };
      expect(failed.map(({ content, rawOutput }) => ({ content, rawOutput }))).toEqual([
        {
          content: [
            { type: "content", content: { type: "text", text: yield* encodeJson(denied) } },
          ],
          rawOutput: denied,
        },
      ]);
      expect(yield* fs.readFileString(path.join(root, "declined.txt"))).toBe("a\nb\nc\n");
    }),
  );

  it.effect("composer commands act on the engine instead of reaching the model", () =>
    Effect.gen(function* () {
      const { project } = yield* TestEnv;
      const { agent, prompt, text, updates } = yield* editor();
      const opened = yield* sdk(() =>
        agent.request(acp.methods.agent.session.new, { cwd: project.root, mcpServers: [] }),
      );
      yield* until(
        () => updates.some((sent) => sent.update.sessionUpdate === "available_commands_update"),
        "the composer commands",
      );
      const offered = updates.flatMap((sent) =>
        sent.update.sessionUpdate === "available_commands_update"
          ? sent.update.availableCommands.map((command) => command.name)
          : [],
      );
      expect(offered).toEqual(["goal", "execute", "chat", "compact", "board", "image"]);

      const phase = AgentChat.pipe(
        Effect.flatMap((chat) => chat.status(opened.sessionId)),
        current,
        Effect.map((state) => state.goalState.phase),
      );
      // `/goal` alone only changes the mode: nothing is said to the model.
      yield* prompt(opened.sessionId, "/goal");
      expect(yield* phase).toBe("planning");
      expect(yield* (yield* MemoryNodes).session(opened.sessionId)).toEqual([]);
      expect(text()).toContain("Goal 모드");

      yield* prompt(opened.sessionId, "/chat");
      expect(yield* phase).toBe("chat");

      // `/goal <what to achieve>` changes the mode and sends the rest as the user's message.
      yield* prompt(opened.sessionId, "/goal hello from the goal");
      expect(yield* phase).toBe("planning");
      expect(
        (yield* (yield* MemoryNodes).session(opened.sessionId)).map((memoryNode) => [
          memoryNode.kind,
          memoryNode.text,
        ]),
      ).toContainEqual(["user", "hello from the goal"]);

      // `/goal --stage` stops the Goal at a ready Plan; a leading space still names a command.
      const stageOnly = AgentChat.pipe(
        Effect.flatMap((chat) => chat.status(opened.sessionId)),
        current,
        Effect.map((state) => state.goalState.stageOnly),
      );
      yield* prompt(opened.sessionId, "  /chat");
      expect(yield* phase).toBe("chat");
      yield* prompt(opened.sessionId, "/goal --stage");
      expect([yield* phase, yield* stageOnly]).toEqual(["planning", true]);
      yield* prompt(opened.sessionId, "/chat");
      expect(yield* stageOnly).toBe(false);
      yield* prompt(opened.sessionId, "/goal --stage staged goal text");
      expect([yield* phase, yield* stageOnly]).toEqual(["planning", true]);
      expect(
        (yield* (yield* MemoryNodes).session(opened.sessionId)).map((memoryNode) => [
          memoryNode.kind,
          memoryNode.text,
        ]),
      ).toContainEqual(["user", "staged goal text"]);

      // A refused command says why and reaches no model.
      yield* prompt(opened.sessionId, "/execute");
      expect(text()).toContain("요청이 거절됐습니다");
    }),
  );

  it.effect("a refused /compact tells the editor that the compaction failed", () =>
    Effect.gen(function* () {
      const refusing =
        (fetcher: typeof fetch): typeof fetch =>
        (input, init) =>
          new Request(input, init).url.endsWith("/compact")
            ? Promise.resolve(Response.json({ error: "run_in_progress" }, { status: 409 }))
            : fetcher(input, init);
      const { newSession, prompt, text, updates } = yield* editor("allow", false, refusing, {
        showsCompaction: true,
      });
      const sessionId = yield* newSession;
      expect((yield* prompt(sessionId, "/compact")).stopReason).toBe("end_turn");
      expect(text()).toContain("run_in_progress");
      expect(updates.map(({ update }) => update)).toContainEqual(
        expect.objectContaining({
          sessionUpdate: "compaction_update",
          status: "failed",
          error: expect.stringContaining("run_in_progress"),
        }),
      );
    }),
  );

  it.effect("/compact says when the earlier conversation could not be summarized", () =>
    Effect.gen(function* () {
      const unsummarized =
        (fetcher: typeof fetch): typeof fetch =>
        (input, init) =>
          new Request(input, init).url.endsWith("/compact")
            ? Promise.resolve(
                Response.json({
                  cleared: 1,
                  summarizedStatements: 0,
                  summaryFailed: true,
                  tokensBefore: 900,
                  tokensAfter: 700,
                }),
              )
            : fetcher(input, init);
      const { newSession, prompt, text } = yield* editor("allow", false, unsummarized);
      yield* prompt(yield* newSession, "/compact");
      expect(text()).toContain("앞선 대화를 모두 요약하지는 못했습니다.");
      expect(text()).toContain("900 → 700 토큰");
    }),
  );

  it.effect("/image asks the editor before the paid run and replies with the stored image", () =>
    Effect.gen(function* () {
      const posted: string[] = [];
      // The engine's image route: it makes the image and keeps it in the conversation.
      const images =
        (fetcher: typeof fetch): typeof fetch =>
        (input, init) => {
          const request = new Request(input, init);
          if (!/^\/api\/sessions\/[^/]+\/images$/.test(new URL(request.url).pathname))
            return fetcher(request);
          return request.text().then((body) => {
            posted.push(body);
            return Response.json({
              file: "/data/attachments/a1.png",
              imageModel: "gpt-image-1",
            } satisfies GeneratedImage);
          });
        };
      const { newSession, prompt, text, permissions, updates } = yield* editor(
        "allow",
        false,
        images,
      );
      const sessionId = yield* newSession;
      expect(yield* prompt(sessionId, "/image 노을 지는 바닷가")).toEqual({
        stopReason: "end_turn",
      });
      expect(permissions).toEqual(["OpenAI로 이미지를 만들까요? 만들 때마다 비용이 듭니다."]);
      expect(posted).toEqual(['{"prompt":"노을 지는 바닷가","approved":true}']);
      const calls = updates.flatMap(({ update }) =>
        update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update"
          ? [[update.sessionUpdate, update.status]]
          : [],
      );
      expect(calls).toEqual([
        ["tool_call", "pending"],
        ["tool_call_update", "in_progress"],
        ["tool_call_update", "completed"],
      ]);
      expect(text()).toBe(
        "이미지를 만들었습니다. 모델: gpt-image-1.\n\n![](</data/attachments/a1.png>)",
      );
      // Nothing reached the model.
      expect(yield* (yield* MemoryNodes).session(sessionId)).toEqual([]);
    }),
  );

  it.effect("/board reads and changes the conversation's Goal board without the model", () =>
    Effect.gen(function* () {
      const { newSession, prompt, text } = yield* editor();
      const sessionId = yield* newSession;
      yield* prompt(sessionId, `/goal ${saveGoal}`);
      yield* prompt(sessionId, savePlan);
      /** What the bridge said to one command. */
      const reply = (line: string) =>
        Effect.gen(function* () {
          const before = text().length;
          yield* prompt(sessionId, line);
          return text().slice(before);
        });
      const goalTaskIds = GoalStates.pipe(
        Effect.flatMap((goalStates) => goalStates.get(sessionId)),
        current,
        Effect.map((state) =>
          (state.plan?.goalTasks ?? []).map((goalTask) => [goalTask.id, goalTask.title]),
        ),
      );

      expect(yield* reply("/board")).toContain("`/board suspend <Goal 태스크>`");
      const shown = yield* reply("/board show");
      expect(shown).toContain("Build the form (`c1`)");
      expect(shown).toContain("- #2 [");

      // A new Goal task goes last; its description is the lines below the title.
      expect(yield* reply("/board add Write the docs\nWhat the login page asks for")).toContain(
        "#3 「Write the docs」 Goal 태스크를 더했습니다.",
      );
      const added = (yield* goalTaskIds)[2]?.[0] ?? "";
      expect((yield* goalTaskIds)[2]).toEqual([added, "Write the docs"]);

      // A Goal task named by its number takes the place of another Goal task of its column.
      expect(yield* reply("/board move #3 c1")).toContain(
        "「Write the docs」 Goal 태스크를 #1 자리로",
      );
      expect((yield* goalTaskIds).map(([id]) => id)).toEqual([added, "c1", "c2"]);

      // Refusals say why in plain words; nothing changes.
      expect(yield* reply("/board requeue c2")).toContain("보드가 실행 중일 때만");
      expect(yield* reply("/board cancel #9")).toContain("`#9` Goal 태스크가 보드에 없습니다");
      expect(yield* reply("/board frobnicate")).toContain(
        "`/board frobnicate`라는 명령은 없습니다",
      );
      expect(yield* reply("/board move c1")).toContain("이렇게 씁니다");

      expect(yield* reply("/board cancel c2")).toContain(
        "「Wire the session」 Goal 태스크를 취소했습니다.",
      );
      expect((yield* goalTaskIds).map(([id]) => id)).toEqual([added, "c1"]);

      // None of it was a message to the model.
      expect(
        (yield* (yield* MemoryNodes).session(sessionId)).flatMap((memoryNode) =>
          memoryNode.kind === "user" && memoryNode.text.startsWith("/board")
            ? [memoryNode.text]
            : [],
        ),
      ).toEqual([]);
    }),
  );

  it.effect(
    "/board edits Goal tasks, sends one to another conversation's Plan, orders and closes",
    () =>
      Effect.gen(function* () {
        const { project, sessionId: otherId } = yield* freshProject();
        const { agent, prompt, text } = yield* editor();
        const { sessionId } = yield* sdk(() =>
          agent.request(acp.methods.agent.session.new, { cwd: project.root, mcpServers: [] }),
        );
        yield* goalWithGoalTasks(sessionId);
        yield* goalWithGoalTasks(otherId);
        const other = otherId.slice(0, 8);
        const reply = (line: string) =>
          Effect.gen(function* () {
            const before = text().length;
            yield* prompt(sessionId, line);
            return text().slice(before);
          });
        const goalTasksOf = (id: string) =>
          GoalStates.pipe(
            Effect.flatMap((goalStates) => goalStates.get(id)),
            current,
            Effect.map((state) => state.plan?.goalTasks ?? []),
          );

        // The title on the first line, the description below; criteria one a line; what it waits for.
        expect(yield* reply("/board edit a Build the form\nWith a password field")).toContain(
          "#1 「Goal task a」 Goal 태스크를 고쳤습니다.",
        );
        expect(yield* reply("/board criteria #1\n- The form renders\n- Errors show")).toContain(
          "#1 「Build the form」 Goal 태스크를 고쳤습니다.",
        );
        expect(yield* reply("/board depends c #1")).toContain(
          "#3 「Goal task c」 Goal 태스크를 고쳤습니다.",
        );
        expect(
          (yield* goalTasksOf(sessionId)).map(
            ({ id, title, description, acceptanceCriteria, dependsOn }) => ({
              id,
              title,
              description,
              acceptanceCriteria,
              dependsOn,
            }),
          ),
        ).toEqual([
          {
            id: "a",
            title: "Build the form",
            description: "With a password field",
            acceptanceCriteria: ["The form renders", "Errors show"],
            dependsOn: [],
          },
          {
            id: "b",
            title: "Goal task b",
            description: "Do b",
            acceptanceCriteria: ["b works"],
            dependsOn: [],
          },
          {
            id: "c",
            title: "Goal task c",
            description: "Do c",
            acceptanceCriteria: ["c works"],
            dependsOn: ["a"],
          },
        ]);
        const shown = yield* reply("/board show #1");
        expect(shown).toContain("With a password field");
        expect(shown).toContain("- Errors show");
        expect(yield* reply("/board show #3")).toContain("- #1 「Build the form」");
        expect(yield* reply("/board edit a")).toContain("이렇게 씁니다");

        // The project's open Plans, with the start of each conversation's id to name it by.
        const goals = yield* reply("/board goals");
        expect(goals).toContain(`(\`${sessionId.slice(0, 8)}\`)`);
        expect(goals).toContain(`(\`${other}\`)`);
        expect(goals).toContain("이 대화");

        // A Goal task another Goal task waits for stays; one nobody waits for goes to the other Plan's end.
        expect(yield* reply(`/board transfer a ${other}`)).toContain(
          "다른 Goal 태스크가 이 Goal 태스크를 기다리고 있어",
        );
        expect(yield* reply(`/board transfer b ${other}`)).toContain(
          `#2 「Goal task b」 Goal 태스크를 \`${other}\` 대화의 Plan 끝으로 옮겼습니다.`,
        );
        expect((yield* goalTasksOf(sessionId)).map(({ id }) => id)).toEqual(["a", "c"]);
        expect((yield* goalTasksOf(otherId)).map(({ title }) => title)).toEqual([
          "Goal task a",
          "Goal task b",
          "Goal task c",
          "Goal task b",
        ]);
        expect(yield* reply("/board transfer c nowhere")).toContain(
          "`nowhere`에 맞는 다른 대화의 Goal이 없습니다",
        );

        // This Goal goes in front of the other in the project's order, then last.
        expect(yield* reply(`/board order ${other}`)).toContain(
          `이 Goal을 \`${other}\` 대화의 Goal 앞으로 옮겼습니다.`,
        );
        expect(yield* reply("/board goals")).toContain(`1. `);
        expect(
          (yield* reply("/board goals")).split("\n").find((line) => line.startsWith("1. ")),
        ).toContain(sessionId.slice(0, 8));
        expect(yield* reply("/board order last")).toContain("이 Goal을 맨 뒤로 옮겼습니다.");
        expect(
          (yield* reply("/board goals")).split("\n").find((line) => line.startsWith("1. ")),
        ).toContain(other);

        // A Goal task an agent works on keeps its text; the change waits as a request for the planner.
        yield* current(
          Effect.flatMap(GoalStates, (goalStates) =>
            goalStates.transitionGoalTask(
              sessionId,
              { goalTaskId: "a", from: "ready", to: "in_progress", detail: "an agent took it" },
              BoardAuthor.cases.Run.make({ runId: "run-board-test" }),
            ),
          ),
        );
        expect(yield* reply("/board edit a Build the whole form")).toContain(
          "#1 「Build the form」 Goal 태스크는 에이전트가 일하고 있어 수정 요청을 남겼습니다.",
        );
        expect((yield* goalTasksOf(sessionId))[0]?.title).toBe("Build the form");

        expect(yield* reply("/board close")).toContain("Plan을 닫았습니다.");
        expect(
          (yield* current(Effect.flatMap(GoalStates, (goalStates) => goalStates.get(sessionId))))
            .plan?.status,
        ).toBe("closed");
        expect(yield* reply("/board edit c Later")).toContain("끝난 Plan은 바꿀 수 없습니다.");
      }),
  );

  it.effect("/board answers a Goal task's decision and sends the board's own commands", () =>
    Effect.gen(function* () {
      const { project, sessionId: otherId } = yield* freshProject();
      /** What the bridge posted to the engine, by path. */
      const posted: Array<{ readonly path: string; readonly body: string }> = [];
      const recorded =
        (fetcher: typeof fetch): typeof fetch =>
        (input, init) => {
          const request = new Request(input, init);
          const kept =
            request.method === "POST"
              ? request
                  .clone()
                  .text()
                  .then((body) => {
                    posted.push({ path: new URL(request.url).pathname, body });
                    return undefined;
                  })
              : Promise.resolve();
          return kept.then(() => fetcher(request));
        };
      const { agent, prompt, text } = yield* editor("allow", false, recorded);
      const { sessionId } = yield* sdk(() =>
        agent.request(acp.methods.agent.session.new, { cwd: project.root, mcpServers: [] }),
      );
      const goalInstanceId = yield* goalWithGoalTasks(sessionId);
      const otherGoal = yield* goalWithGoalTasks(otherId);
      const other = otherId.slice(0, 8);
      const reply = (line: string) =>
        Effect.gen(function* () {
          const before = text().length;
          yield* prompt(sessionId, line);
          return text().slice(before);
        });

      // Goal orchestration gave up on Goal task `a` after three attempts and asks the user.
      const asked = yield* current(
        Effect.flatMap(DeveloperDecisions, (decisions) =>
          decisions.request({
            sessionId,
            goalInstanceId,
            goalTaskId: "a",
            occasion: DecisionOccasion.RetryExhausted({ attemptNo: 3 }),
            kind: DecisionKind.cases.RetryExhausted.make({ attempts: 3 }),
            author: BoardAuthor.cases.Run.make({ runId: "run-board-test" }),
          }),
        ),
      );
      const shown = yield* reply("/board show");
      expect(shown).toContain("판단을 기다리는 것");
      expect(shown).toContain(
        "- #1 「Goal task a」: **시도를 모두 실패** 3번 시도했지만 끝내지 못했습니다. 답: `requeue` 다시 대기열에 넣기, `stop` 멈춤",
      );
      expect(yield* reply("/board answer #1 later")).toContain(
        "고를 수 있는 답: `requeue`, `stop`",
      );
      expect(yield* reply("/board answer b stop")).toContain("`b`에 열린 판단이 없습니다.");
      expect(yield* reply("/board answer a requeue")).toContain(
        "#1 「Goal task a」 Goal 태스크의 판단에 `requeue`라고 답했습니다. 지금 준비 열에 있습니다.",
      );

      // Without a running board, the commands that need one say so.
      expect(yield* reply("/board restart")).toContain("보드가 실행 중일 때만");
      expect(yield* reply("/board retarget")).toContain("보드가 실행 중일 때만");
      const { approval } = yield* current(
        Effect.flatMap(Boards, (boards) => boards.view(sessionId)),
      );
      expect(approval).toBeDefined();
      expect(yield* reply("/board start")).toContain("승인한 Plan이 실행 중일 때만");
      expect(yield* reply(`/board wait ${other}`)).toContain("보드가 실행 중일 때만");
      expect(yield* reply("/board reverify")).toContain("결과 없이 끝난 검증을 다시 합니다.");

      // The requests are the page's: one answer, for the facts the user saw, and each command.
      const decodeJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));
      const answers = posted.filter(({ path }) => path.includes("/decisions/"));
      expect(answers.map(({ path }) => path)).toEqual([
        `/api/sessions/${sessionId}/decisions/${asked.requestId}`,
      ]);
      expect(yield* decodeJson(answers[0]?.body ?? "")).toEqual({
        goalInstanceId,
        goalTaskId: "a",
        factsSeq: asked.factsSeq,
        answer: { type: "RetryExhausted", choice: "requeue" },
      });
      expect(
        yield* Effect.forEach(
          posted.filter(({ path }) => path === `/api/sessions/${sessionId}/running-board`),
          ({ body }) => decodeJson(body),
          { concurrency: 1 },
        ),
      ).toEqual([
        { type: "RestartOrchestration" },
        { type: "Retarget" },
        { type: "Start", approval },
        { type: "RetryVerification" },
      ]);

      // On a running board: a suspended Goal task, another Goal to wait for, a target it cannot move.
      yield* idleBoard({ goalInstanceId, projectRoot: project.root });
      yield* idleBoard({ goalInstanceId: otherGoal, projectRoot: project.root });
      expect(yield* reply("/board suspend b")).toContain(
        "#2 「Goal task b」 Goal 태스크를 보류했습니다.",
      );
      expect(yield* reply(`/board wait ${other}`)).toContain(
        `이 Goal은 이제 \`${other}\` 대화의 Goal이 merge된 뒤에 Goal 태스크를 시작합니다.`,
      );
      expect(yield* reply("/board show")).toContain(`먼저 merge될 Goal을 기다립니다: \`${other}\``);
      expect(yield* reply("/board goals")).toContain("먼저 merge되기를 기다림");
      expect(yield* reply(`/board unwait ${otherId}`)).toContain(
        `이 Goal은 더는 \`${other}\` 대화의 Goal을 기다리지 않습니다.`,
      );
      expect(yield* reply("/board show")).not.toContain("먼저 merge될 Goal을 기다립니다");
      expect(yield* reply("/board retarget")).toContain("하나씩 실행하는 보드라서");
    }),
  );

  // Regression: a prompt starting with "/" is stored whole, as now.
  it.effect("a prompt starting with / is stored as the user utterance", () =>
    Effect.gen(function* () {
      const { newSession, prompt } = yield* editor();
      const sessionId = yield* newSession;
      yield* prompt(sessionId, "/clear");
      const memoryNodes = yield* (yield* MemoryNodes).session(sessionId);
      expect(memoryNodes.map((memoryNode) => [memoryNode.kind, memoryNode.text])).toContainEqual([
        "user",
        "/clear",
      ]);
    }),
  );
});

/** What the bridge posts to `/api/accounts` for a sign-in. */
const PostedAccount = Schema.Struct({
  provider: Schema.String,
  intent: Schema.String,
  label: Schema.optional(Schema.String),
});
const decodePostedAccount = Schema.decodeUnknownEffect(Schema.fromJsonString(PostedAccount));

/** Where the fake ChatGPT login stands, and how many accounts its logins added. */
interface FakeLogins {
  login: AccountLoginState;
  accounts: number;
}

/**
 * The engine's ChatGPT accounts and their login as a test drives them: `/api/accounts` for `openai`
 * answers from here, an add starts a login waiting at `authorizationUrl`, and `finish` ends it.
 * Every other request reaches the engine.
 */
const chatGptLogins = () => {
  const authorizationUrl = "https://auth.openai.test/authorize?client_id=c&state=s1";
  const state: FakeLogins = { login: { _tag: "idle" }, accounts: 0 };
  const posted: Array<typeof PostedAccount.Type> = [];
  // As the engine answers: the accounts view encoded, its cases under `type`.
  const view = () =>
    Effect.map(
      Schema.encodeEffect(SubscriptionAccountsView)(
        SubscriptionAccountsView.make({
          accounts: Array.from({ length: state.accounts }, (_, index) => ({
            id: `p${index + 1}`,
            provider: "openai" as const,
            label: `ChatGPT ${index + 1}`,
            selected: index === 0,
            createdAt: 0,
          })),
          login: state.login,
        }),
      ),
      (encoded) => Response.json(encoded),
    );
  const through =
    (fetcher: typeof fetch): typeof fetch =>
    (input, init) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      if (url.pathname !== "/api/accounts") return fetcher(request);
      if (request.method === "GET")
        return url.searchParams.get("provider") === "openai"
          ? runNativeEffect(view())
          : fetcher(request);
      return runNativeEffect(
        Effect.gen(function* () {
          const body = yield* decodePostedAccount(yield* Effect.promise(() => request.text()));
          posted.push(body);
          if (body.intent === "add") state.login = { _tag: "pending", authorizationUrl };
          if (body.intent === "cancel" && state.login._tag === "pending")
            state.login = { _tag: "idle" };
          return yield* view();
        }),
      );
    };
  return {
    authorizationUrl,
    posted,
    through,
    /** Ends the waiting login, as its browser page or its time limit does. */
    finish: (login: AccountLoginState) =>
      Effect.sync(() => {
        state.login = login;
        state.accounts += login._tag === "completed" ? 1 : 0;
      }),
  };
};

/** An engine on this machine: only its sign-in comes back to the browser the bridge opens. */
const localEngine = "http://127.0.0.1:5173";

// The bridge asks `/api/auth` without a provider: the engine answers for its current provider.
testAgent({ testProvider: { signedIn: false } })("ACP sign-in", (it) => {
  it.effect("a new session is refused as auth-required while ChatGPT is signed out", () =>
    Effect.gen(function* () {
      const { project } = yield* TestEnv;
      const sessions = yield* Sessions;
      const { agent } = yield* editor();
      const before = yield* sessions.list(project.id);
      const refused = agent.request(acp.methods.agent.session.new, {
        cwd: project.root,
        mcpServers: [],
      });
      yield* sdk(() => expect(refused).rejects.toMatchObject({ code: -32000 }));
      yield* sdk(() => expect(refused).rejects.toThrow("ChatGPT에 로그인해야 합니다."));
      expect(yield* sessions.list(project.id)).toEqual(before);
    }),
  );

  it.effect("an editor signs the engine in to ChatGPT in this machine's browser", () =>
    Effect.gen(function* () {
      const logins = chatGptLogins();
      const opened: Array<string> = [];
      const { agent, initialized } = yield* editor("allow", false, logins.through, {
        engineUrl: localEngine,
        openUrl: (url) =>
          Effect.andThen(
            Effect.sync(() => opened.push(url)),
            logins.finish({ _tag: "completed" }),
          ),
      });
      expect(initialized.authMethods?.map(({ id, name }) => [id, name])).toEqual([
        ["openai", "ChatGPT"],
        ["anthropic", "Claude"],
      ]);
      expect(
        yield* sdk(() => agent.request(acp.methods.agent.authenticate, { methodId: "openai" })),
      ).toEqual({});
      expect(opened).toEqual([logins.authorizationUrl]);
      expect(logins.posted).toEqual([{ provider: "openai", intent: "add", label: "ChatGPT 1" }]);
    }),
  );

  it.effect("a failed sign-in says so and stops the engine's login; others are refused", () =>
    Effect.gen(function* () {
      const logins = chatGptLogins();
      const { agent } = yield* editor("allow", false, logins.through, {
        engineUrl: localEngine,
        openUrl: () => logins.finish({ _tag: "error", error: "login_failed" }),
      });
      yield* sdk(() =>
        expect(
          agent.request(acp.methods.agent.authenticate, { methodId: "openai" }),
        ).rejects.toThrow("ChatGPT에 로그인하지 못했습니다."),
      );
      expect(logins.posted.map(({ intent }) => intent)).toEqual(["add", "cancel"]);
      yield* sdk(() =>
        expect(
          agent.request(acp.methods.agent.authenticate, { methodId: "github" }),
        ).rejects.toThrow("그런 로그인 방법이 없습니다: github"),
      );
    }),
  );

  it.effect(
    "an engine on another machine offers no sign-in, since its browser page cannot return",
    () =>
      Effect.gen(function* () {
        const logins = chatGptLogins();
        const { agent, initialized } = yield* editor("allow", false, logins.through);
        expect(initialized.authMethods).toEqual([]);
        yield* sdk(() =>
          expect(
            agent.request(acp.methods.agent.authenticate, { methodId: "openai" }),
          ).rejects.toThrow("그런 로그인 방법이 없습니다: openai"),
        );
        expect(logins.posted).toEqual([]);
      }),
  );
});

/** Slow model responses of the cancellation block wait here until it ends. */
const slowResponse = responseGate();

testAgent({ testProvider: { delayedResponseGate: slowResponse.waitFor } })(
  "ACP cancellation",
  (it) => {
    it.effect(
      "cancel stops the engine's run",
      () =>
        Effect.gen(function* () {
          yield* Effect.addFinalizer(() => Effect.sync(slowResponse.release));
          const { provider } = yield* TestEnv;
          const { agent, newSession } = yield* editor();
          const sessionId = yield* newSession;
          const invocations = () =>
            provider!.invocations.filter((invocation) => invocation.run.threadId === sessionId);
          const prompt = agent.request(acp.methods.agent.session.prompt, {
            sessionId,
            prompt: [{ type: "text", text: "slow" }],
          });
          yield* until(() => invocations().length === 1, "ACP invocation");
          yield* sdk(() => agent.notify(acp.methods.agent.session.cancel, { sessionId }));
          expect((yield* sdk(() => prompt)).stopReason).toBe("cancelled");
          expect(invocations()).toHaveLength(1);
        }),
      10_000,
    );
  },
);

/** Slow model responses of the live changes block wait here, so a prompt stays open until released. */
const heldResponse = responseGate();

testAgent({ testProvider: { delayedResponseGate: heldResponse.waitFor } })(
  "ACP live changes",
  (it) => {
    it.effect(
      "a name and a Goal changed in the engine reach the editor while its prompt still runs",
      () =>
        Effect.gen(function* () {
          yield* Effect.addFinalizer(() => Effect.sync(heldResponse.release));
          const { api, newSession, prompt, updates } = yield* editor();
          const sessionId = yield* newSession;
          const told = (sent: SessionNotification) =>
            sent.update.sessionUpdate === "session_info_update" ? [sent.update] : [];
          const titles = () =>
            updates.flatMap(told).flatMap(({ title }) => (isTruthy(title) ? [title] : []));
          const goals = () =>
            updates
              .flatMap(told)
              .flatMap(({ _meta }) => (isTruthy(_meta) ? [_meta["context-agent"]] : []));
          yield* prompt(sessionId, `/goal ${saveGoal}`);
          // The prompt stays open, so neither its end nor a look between runs tells the editor.
          const held = yield* Effect.forkChild(prompt(sessionId, "slow"));
          yield* until(
            AgentChat.pipe(
              Effect.flatMap((chat) => chat.status(sessionId)),
              Effect.map((state) => state.running !== null),
              current,
            ),
            "the held prompt's run",
          );
          yield* api.renameSession(sessionId, "Named in the engine");
          // Something besides the prompt pauses the Goal, as the board changes it, and says so.
          yield* (yield* GoalStates).controlGoal(sessionId, "pause");
          yield* (yield* ChangeEvents).publishSession(sessionId, "run-state");
          yield* until(
            () => titles().includes("Named in the engine"),
            "the engine's name in the editor",
          );
          yield* until(
            () =>
              Schema.is(
                Schema.Struct({ goal: Schema.Struct({ status: Schema.Literal("paused") }) }),
              )(goals().at(-1)),
            "the paused Goal in the editor",
          );
          yield* Effect.sync(heldResponse.release);
          expect((yield* Fiber.join(held)).stopReason).toBe("end_turn");
        }),
    );
  },
);

/** Held model responses of the agents at work block wait here until the test lets them go. */
const workingResponse = responseGate();

testAgent({ testProvider: { delayedResponseGate: workingResponse.waitFor } })(
  "ACP agents at work",
  (it) => {
    it.effect(
      "the editor hears the agents at work, and its stop with no prompt open is the engine's stop",
      () =>
        Effect.gen(function* () {
          yield* Effect.addFinalizer(() => Effect.sync(workingResponse.release));
          const { agent, agentsAtWork, newSession } = yield* editor();
          const sessionId = yield* newSession;
          const { project } = yield* TestEnv;
          const goalStates = yield* current(GoalStates);
          yield* goalStates.move(sessionId, "goal");
          yield* goalStates.writeGoal(sessionId, goalInput);
          const slowGoalTask = { ...goalTask("c1"), description: "slow work" };
          yield* goalStates.writePlan(sessionId, {
            summary: "Goal tasks",
            goalTasks: [slowGoalTask],
            risks: [],
            openQuestions: [],
            status: "ready",
          });
          const goalInstanceId = (yield* goalStates.goalInstanceId(sessionId))!;
          yield* idleBoard({ goalInstanceId, projectRoot: project.root });
          // The Goal task's response waits, so its agent stays at work until the test lets it go.
          yield* GoalTaskAgent.pipe(
            current,
            Effect.flatMap((goalTasks) =>
              goalTasks.run({
                sessionId,
                projectId: project.id,
                goalInstanceId,
                goalTask: { ...slowGoalTask, status: "ready", evidence: [] },
                attemptNo: 1,
                worktree: { toolRoot: project.root, deniedRoots: [] },

                previousRun: Option.none(),
                notes: [],
                generation: 1,
                register: () => Effect.void,
              }),
            ),
            Effect.forkChild,
          );
          const atWork = () => agentsAtWork.at(-1)?.agents ?? [];
          yield* until(() => atWork().length > 0, "the Goal task's agent in the editor");
          expect(agentsAtWork.at(-1)).toEqual({
            sessionId,
            agents: [{ id: expect.any(String), title: "Goal 태스크 작업: Goal task c1" }],
          });
          // With no prompt open the stop reaches the engine's own stop, which pauses the Goal's board.
          yield* sdk(() => agent.notify(acp.methods.agent.session.cancel, { sessionId }));
          yield* until(
            Effect.map(goalStates.get(sessionId), ({ goal }) => goal?.status === "paused"),
            "the Goal paused by the editor's stop",
          );
          yield* Effect.sync(workingResponse.release);
          yield* until(() => atWork().length === 0, "no agent at work in the editor");
          // Told once each time the list changed, not again for each event.
          expect(agentsAtWork.map(({ agents }) => agents.length)).toEqual([1, 0]);
        }),
      20_000,
    );
  },
);

testAgent({
  testProvider: {
    responder: () => ({
      text: "ok",
      usage: { inputTokens: { uncached: 120, total: 120 }, outputTokens: { total: 5 } },
    }),
  },
})("ACP agent bridge context meter", (it) => {
  it.effect("comes with where the engine compacts the conversation", () =>
    Effect.gen(function* () {
      const { newSession, prompt, updates } = yield* editor();
      yield* prompt(yield* newSession, "hello");
      expect(updates.map(({ update }) => update)).toContainEqual({
        sessionUpdate: "usage_update",
        used: 120,
        size: 200_000,
        _meta: {
          "context-agent": {
            autoCompactThreshold: 167_000,
            promptCacheExpiresAt: expect.any(String),
          },
        },
      });
    }),
  );
});
