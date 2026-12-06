import * as acp from "@agentclientprotocol/sdk";
import type { AnyMessage, SessionNotification } from "@agentclientprotocol/sdk";
import { Effect, Fiber, FileSystem } from "effect";
import { expect } from "vite-plus/test";
import { createAppApi } from "../../src/acp/app-api.ts";
import { startAcpAgent } from "../../src/acp/agent-bridge.ts";
import { AgentChat } from "../../src/agent/chat.ts";
import { Nodes } from "../../src/memory/nodes.ts";
import type { PermissionMode } from "../../src/projects/contracts.ts";
import { Projects } from "../../src/projects/projects.ts";
import type { ModelSelection } from "../../src/providers/contracts.ts";
import { homeDirectory } from "../../src/runtime/host-system.ts";
import { Sessions } from "../../src/sessions/sessions.ts";
import { openPage, sessionScopedResponder } from "../support/chat-client.ts";
import { selectTestModel, turnGate } from "../support/provider.ts";
import { TestEnv, testAgent } from "../support/test-env.ts";
import { git } from "../../src/testing/kanban.ts";
import { appFetch } from "./app-fetch.ts";
import { current, sdk, until } from "./agent-env.ts";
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

/**
 * An editor connected over ACP to the bridge, which serves it from the open agent. The editor
 * answers every permission request with `answerPermission`.
 */
const editor = Effect.fnUntraced(function* (answerPermission: "allow" | "reject" = "allow") {
  yield* current(selectTestModel());
  const fetcher = yield* appFetch;
  const streams = linkedStreams();
  const updates: SessionNotification[] = [];
  const permissions: string[] = [];
  /** The text an approval request showed beside its title, one list a request. */
  const asked: string[][] = [];
  const { agent } = yield* Effect.acquireRelease(
    Effect.map(
      startAcpAgent({
        stream: streams.agent,
        api: createAppApi("http://app.test", fetcher),
      }),
      (bridge) => {
        const client = acp
          .client({ name: "test-editor" })
          .onNotification(acp.methods.client.session.update, (ctx) => {
            updates.push(ctx.params);
          })
          .onRequest(acp.methods.client.session.requestPermission, (ctx) => {
            permissions.push(ctx.params.toolCall.title ?? "");
            asked.push(
              (ctx.params.toolCall.content ?? []).flatMap((block) =>
                block.type === "content" && block.content.type === "text"
                  ? [block.content.text]
                  : [],
              ),
            );
            return { outcome: { outcome: "selected", optionId: answerPermission } };
          })
          .connect(streams.client);
        return { agent: client.agent, close: () => (client.close(), bridge.close()) };
      },
    ),
    ({ close }) => Effect.sync(close),
  );
  yield* sdk(() =>
    agent.request(acp.methods.agent.initialize, {
      protocolVersion: acp.PROTOCOL_VERSION,
      clientCapabilities: {},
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
    updates,
    permissions,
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

const saveGoal = `call update_goal ${JSON.stringify({
  statement: "Ship the login page",
  outcomes: [{ id: "o1", text: "The login page is live" }],
  constraints: [],
  nonGoals: [],
  assumptions: [],
  openQuestions: [],
  status: "active",
})}`;
const planCard = (id: string, title: string) => ({
  id,
  title,
  description: title,
  dependsOn: [],
  acceptanceCriteria: [`${title} works`],
  ruleRefs: [],
  outcomes: ["o1"],
});
const savePlan = `call update_plan ${JSON.stringify({
  summary: "Two cards",
  steps: [planCard("c1", "Build the form"), planCard("c2", "Wire the session")],
  risks: [],
  openQuestions: [],
  status: "draft",
})}`;
const writeTwice = `call write_file ${JSON.stringify({ path: "twice.txt", content: "once\n" })}`;

// Approval IDs come from tool-call IDs, which are global, so the model scopes them per session.
testAgent({ testProvider: { responder: sessionScopedResponder } })("ACP agent bridge", (it) => {
  it.effect("an editor session is an app session: prompts stream back and are remembered", () =>
    Effect.gen(function* () {
      const { newSession, prompt, text } = yield* editor();
      const sessionId = yield* newSession;
      expect((yield* prompt(sessionId, "hello from zed")).stopReason).toBe("end_turn");
      expect(text()).toBe("Hello from fast-1");
      expect(
        (yield* (yield* Nodes).session(sessionId)).map((node) => [node.kind, node.text]),
      ).toEqual([
        ["user", "hello from zed"],
        ["assistant", "Hello from fast-1"],
      ]);
    }),
  );

  it.effect("a t3code-wrapped prompt saves only the user_request content", () =>
    Effect.gen(function* () {
      const { newSession, prompt } = yield* editor();
      const sessionId = yield* newSession;
      yield* prompt(
        sessionId,
        "<t3_code_instructions>\n안내문 텍스트\n</t3_code_instructions>\n\n<user_request>\nhello from t3code\n</user_request>",
      );
      expect(
        (yield* (yield* Nodes).session(sessionId)).map((node) => [node.kind, node.text]),
      ).toEqual([
        ["user", "hello from t3code"],
        ["assistant", "Hello from fast-1"],
      ]);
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
      expect(allowed.permissions).toEqual(["코드 스킬 저장"]);
      expect(allowed.text()).toContain("scriptSha256");
      const kinds = allowed.updates.map((notification) => notification.update.sessionUpdate);
      expect(kinds).toContain("tool_call");
      expect(kinds).toContain("tool_call_update");

      const rejected = yield* editor("reject");
      yield* rejected.prompt(yield* rejected.newSession, "shell: printf never $1");
      expect(rejected.text()).toContain("User declined tool execution");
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

      // A model the app cannot run is refused before a conversation exists.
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

  it.effect("loading a session replays what was said", () =>
    Effect.gen(function* () {
      const { project } = yield* TestEnv;
      const { agent, newSession, prompt, updates } = yield* editor();
      const sessionId = yield* newSession;
      yield* prompt(sessionId, "remember this line");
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

  // Regression: prompts sent without instructions (no state change) are stored whole, as now.
  it.effect("a follow-up prompt without instructions is stored as the user utterance", () =>
    Effect.gen(function* () {
      const { newSession, prompt } = yield* editor();
      const sessionId = yield* newSession;
      yield* prompt(sessionId, "first line");
      yield* prompt(sessionId, "follow-up without instructions");
      const nodes = yield* (yield* Nodes).session(sessionId);
      expect(nodes.map((node) => [node.kind, node.text])).toContainEqual([
        "user",
        "follow-up without instructions",
      ]);
    }),
  );

  it.effect("a run the app started by itself reaches the editor", () =>
    Effect.gen(function* () {
      const { newSession, text } = yield* editor();
      const sessionId = yield* newSession;
      // Another client of the app starts a run; no prompt of this editor is open.
      const page = yield* openPage(sessionId);
      yield* page.send("hello from the page");
      yield* until(() => text().includes("Hello from fast-1"), "the run's answer in the editor");
    }),
  );

  it.effect("a prompt sent while the app answers is left for that run and waits for it", () =>
    Effect.gen(function* () {
      const { newSession, prompt, text } = yield* editor();
      const sessionId = yield* newSession;
      const page = yield* openPage(sessionId);
      const answering = yield* Effect.forkChild(page.send("slow"));
      yield* until(
        current(
          Effect.map(
            Effect.flatMap(AgentChat, (chat) => chat.status(sessionId)),
            (state) => state.running !== null,
          ),
        ),
        "the page's run",
      );
      expect((yield* prompt(sessionId, "hello from the editor")).stopReason).toBe("end_turn");
      yield* Fiber.join(answering);
      expect(
        (yield* (yield* Nodes).session(sessionId))
          .filter((node) => node.kind === "user")
          .map((node) => node.text),
      ).toEqual(["slow", "hello from the editor"]);
      expect(text()).toContain("Hello from fast-1");
    }),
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

  it.effect("the editor hears the conversation's name and its Plan's cards", () =>
    Effect.gen(function* () {
      const { newSession, prompt, updates } = yield* editor();
      const sessionId = yield* newSession;
      yield* prompt(sessionId, "hello from zed");
      const titles = updates.flatMap((sent) =>
        sent.update.sessionUpdate === "session_info_update" && isTruthy(sent.update.title)
          ? [sent.update.title]
          : [],
      );
      // The app names a conversation after its first message.
      expect(titles).toEqual(["hello from zed"]);

      // The cards as the editor's task list, and the Plan as a document while it waits.
      const taskLists = () =>
        updates.flatMap((sent) =>
          sent.update.sessionUpdate === "plan_update" && sent.update.plan.type === "items"
            ? [sent.update.plan.entries.map((entry) => [entry.content, entry.status])]
            : [],
        );
      const planCards = () =>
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
      const card = planCards().at(-1) ?? "";
      expect(card.startsWith("# Ship the login page\n")).toBe(true);
      expect(card).toContain("1. **Build the form**");
      expect(card).toContain("/execute");
      // Back in Chat both are taken away.
      yield* prompt(sessionId, "/chat");
      expect(removed().toSorted()).toEqual(["context-agent/cards", "context-agent/plan"]);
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

  it.effect("composer commands act on the app instead of reaching the model", () =>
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
      expect(offered).toEqual(["goal", "execute", "chat", "compact"]);

      const phase = Effect.map(
        current(Effect.flatMap(AgentChat, (chat) => chat.status(opened.sessionId))),
        (state) => state.workflow.phase,
      );
      // `/goal` alone only changes the mode: nothing is said to the model.
      yield* prompt(opened.sessionId, "/goal");
      expect(yield* phase).toBe("shaping");
      expect(yield* (yield* Nodes).session(opened.sessionId)).toEqual([]);
      expect(text()).toContain("Goal 모드");

      yield* prompt(opened.sessionId, "/chat");
      expect(yield* phase).toBe("chat");

      // `/goal <what to achieve>` changes the mode and sends the rest as the user's message.
      yield* prompt(opened.sessionId, "/goal hello from the goal");
      expect(yield* phase).toBe("shaping");
      expect(
        (yield* (yield* Nodes).session(opened.sessionId)).map((node) => [node.kind, node.text]),
      ).toContainEqual(["user", "hello from the goal"]);

      // A refused command says why and reaches no model.
      yield* prompt(opened.sessionId, "/execute");
      expect(text()).toContain("요청이 거절됐습니다");
    }),
  );

  // Regression: a prompt starting with "/" is stored whole, as now.
  it.effect("a prompt starting with / is stored as the user utterance", () =>
    Effect.gen(function* () {
      const { newSession, prompt } = yield* editor();
      const sessionId = yield* newSession;
      yield* prompt(sessionId, "/clear");
      const nodes = yield* (yield* Nodes).session(sessionId);
      expect(nodes.map((node) => [node.kind, node.text])).toContainEqual(["user", "/clear"]);
    }),
  );
});

// The bridge asks `/api/auth` without a provider: the app answers for its current provider.
testAgent({ testProvider: { signedIn: false } })("ACP sign-in", (it) => {
  it.effect("a new session is refused while the app's current provider is signed out", () =>
    Effect.gen(function* () {
      const { project } = yield* TestEnv;
      const sessions = yield* Sessions;
      const { agent } = yield* editor();
      const before = yield* sessions.list(project.id);
      yield* sdk(() =>
        expect(
          agent.request(acp.methods.agent.session.new, { cwd: project.root, mcpServers: [] }),
        ).rejects.toThrow("앱에서 지금 쓰는 모델 제공자에 로그인해 주십시오."),
      );
      expect(yield* sessions.list(project.id)).toEqual(before);
    }),
  );
});

/** Slow model turns of the cancellation block wait here until it ends. */
const slowTurn = turnGate();

testAgent({ testProvider: { delayedTurnGate: slowTurn.waitFor } })("ACP cancellation", (it) => {
  it.effect(
    "cancel stops the app's run",
    () =>
      Effect.gen(function* () {
        yield* Effect.addFinalizer(() => Effect.sync(slowTurn.release));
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
});
