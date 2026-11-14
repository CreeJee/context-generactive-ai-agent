import { NodePath } from "@effect/platform-node";
import { Context, Effect, FileSystem, Layer, Path, Schedule, Schema } from "effect";
import { build } from "vite/rolldown";
import { expect, vi } from "vite-plus/test";
import { CardVerifier } from "../../src/kanban/card-agent.ts";
import { defaultMcpClientName, noMcpHints } from "../../src/mcp/contracts.ts";
import { McpServers, McpServerState, mcpToolName } from "../../src/mcp/servers.ts";
import { Nodes } from "../../src/memory/nodes.ts";
import { PermissionReviews } from "../../src/permissions/reviews.ts";
import { Projects } from "../../src/projects/projects.ts";
import { nativePromise } from "../../src/runtime/native-effect.ts";
import { Sessions } from "../../src/sessions/sessions.ts";
import { discoveryToolName } from "../../src/tools/discovery.ts";
import { openPage, scopedCallId, sessionScopedResponder } from "../support/chat-client.ts";
import { matchGolden, toolRequestBodies } from "../support/requests.ts";
import { fakeOAuthMcpServer } from "../support/fake-oauth-mcp-server.ts";
import { testHttpClient } from "../support/http.ts";
import { selectTestModel } from "../support/provider.ts";
import { TestEnv, testAgent } from "../support/test-env.ts";
import { waitUntil } from "../support/wait-until.ts";

const until = (condition: () => boolean, what: string) => waitUntil(condition, what, 6_000);

const processAlive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** An `mcp.json` / `.mcp.json` file as tests write it, including entries the app must reject. */
interface McpJson {
  readonly mcpServers: Readonly<
    Record<
      string,
      {
        readonly type?: string;
        readonly command?: string;
        readonly args?: readonly string[];
        readonly env?: Readonly<Record<string, string>>;
        readonly url?: string;
        readonly headers?: Readonly<Record<string, string>>;
      }
    >
  >;
}

const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

const writeJson = Effect.fnUntraced(function* (file: string, value: McpJson) {
  const fs = yield* FileSystem.FileSystem;
  yield* fs.writeFileString(file, yield* encodeJson(value));
});

const lines = Effect.fnUntraced(function* (file: string) {
  const fs = yield* FileSystem.FileSystem;
  return (yield* fs.exists(file))
    ? (yield* fs.readFileString(file)).trim().split("\n").filter(Boolean)
    : [];
});

/**
 * The fake stdio MCP server as one module, bundled once for this file. Run from its source, every
 * start loaded its imports one by one, most of a second, and a connection starts it twice.
 */
const fakeServerBundle = await Effect.runPromise(
  Effect.scoped(
    Effect.gen(function* () {
      const path = Context.get(yield* Layer.build(NodePath.layer), Path.Path);
      const input = yield* path.fromFileUrl(
        new URL("../support/fake-mcp-server.ts", import.meta.url),
      );
      const { output } = yield* nativePromise(() =>
        build({ input, platform: "node", write: false, output: { codeSplitting: false } }),
      );
      return output[0].code;
    }),
  ),
);

/**
 * The fake stdio MCP server for one project. Each start is logged in the project, so tests sharing
 * an agent count only their own starts.
 */
const fakeServer = Effect.fnUntraced(function* (root: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const script = path.join(root, "fake-mcp-server.mjs");
  yield* fs.writeFileString(script, fakeServerBundle);
  const log = path.join(root, "mcp-starts.log");
  return {
    script,
    log,
    config: path.join(root, ".mcp.json"),
    starts: Effect.map(lines(log), (started) => started.length),
    entry: (extraEnv: Record<string, string> = {}) => ({
      command: process.execPath,
      args: [script],
      env: { FAKE_MCP_LOG: log, ...extraEnv },
    }),
  };
});

/** A connection starts the fake server twice: the SDK's protocol check, then the session. */
const serverStartTimeout = 20_000;

/** Trust and live connections belong to a project, so each test registers its own. */
const freshProject = Effect.gen(function* () {
  const env = yield* TestEnv;
  const fs = yield* FileSystem.FileSystem;
  const project = yield* (yield* Projects).add(
    yield* fs.makeTempDirectory({ directory: env.base }),
  );
  return { project, fake: yield* fakeServer(project.root) };
});

/** Point the process environment at test values for the rest of the test. */
const stubEnv = (values: Record<string, string>) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      Object.entries(values).forEach(([name, value]) => vi.stubEnv(name, value));
    }),
    () => Effect.sync(() => vi.unstubAllEnvs()),
  );

/**
 * A trusted project whose fake server declares `tools.listChanged`, with the list requests the
 * trust already made. Later runs are counted against it.
 */
const listChangedProject = Effect.gen(function* () {
  const path = yield* Path.Path;
  const servers = yield* McpServers;
  const { project, fake } = yield* freshProject;
  const listLog = path.join(project.root, "mcp-lists.log");
  const entry = (extraEnv: Record<string, string> = {}) =>
    fake.entry({ FAKE_MCP_LIST_CHANGED: "true", FAKE_MCP_LIST_LOG: listLog, ...extraEnv });
  yield* writeJson(fake.config, { mcpServers: { fake: entry() } });
  yield* servers.setTrusted(project, "project", "fake", true);
  return {
    servers,
    project,
    fake,
    entry,
    listLog,
    listing: (yield* lines(listLog)).length,
  };
});

testAgent()("MCP servers of a project", (it) => {
  it.effect(
    "concurrent discovery shares one listing",
    () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const servers = yield* McpServers;
        const { project, fake } = yield* freshProject;
        const listLog = path.join(project.root, "mcp-lists.log");
        yield* writeJson(fake.config, {
          mcpServers: { fake: fake.entry({ FAKE_MCP_LIST_LOG: listLog }) },
        });
        yield* servers.setTrusted(project, "project", "fake", true);
        // Trusting lists the tools once.
        const listing = (yield* lines(listLog)).length;
        const [left, right] = yield* Effect.all(
          [servers.runTools(project), servers.runTools(project)],
          {
            concurrency: "unbounded",
          },
        );
        expect(left.tools.map((tool) => tool.tool.name)).toEqual(
          right.tools.map((tool) => tool.tool.name),
        );
        expect(yield* lines(listLog)).toHaveLength(2 * listing);
      }),
    serverStartTimeout,
  );

  it.effect(
    "a server that declares tool changes is not listed again on each run",
    () =>
      Effect.gen(function* () {
        const { servers, project, listLog, listing } = yield* listChangedProject;
        const first = yield* servers.runTools(project);
        const second = yield* servers.runTools(project);
        expect(yield* lines(listLog)).toHaveLength(listing);
        expect(first.tools.map((tool) => tool.tool.name)).toEqual(
          second.tools.map((tool) => tool.tool.name),
        );
      }),
    serverStartTimeout,
  );

  it.effect(
    "a run lists again once the server says its tools changed",
    () =>
      Effect.gen(function* () {
        const { servers, project, listLog, listing } = yield* listChangedProject;
        const change = Effect.fromNullishOr(
          (yield* servers.runTools(project)).tools.find(
            (tool) => tool.tool.name === mcpToolName("fake", "change"),
          ),
        );
        yield* change.pipe(
          Effect.flatMap((tool) => tool.prepare({})),
          Effect.flatMap((call) => call({ toolCallId: "call-change" })),
        );
        yield* servers.runTools(project);
        expect(yield* lines(listLog)).toHaveLength(2 * listing);
        yield* servers.runTools(project);
        expect(yield* lines(listLog)).toHaveLength(2 * listing);
      }),
    serverStartTimeout,
  );

  it.effect(
    "a changed configuration runs the new connection's tools without listing them again",
    () =>
      Effect.gen(function* () {
        const { servers, project, fake, entry, listLog } = yield* listChangedProject;
        yield* servers.runTools(project);
        yield* writeJson(fake.config, {
          mcpServers: { fake: entry({ FAKE_MCP_TOKEN: "another" }) },
        });
        yield* servers.setTrusted(project, "project", "fake", true);
        const listed = (yield* lines(listLog)).length;
        const where = (yield* servers.runTools(project)).tools.find(
          (tool) => tool.tool.name === mcpToolName("fake", "where"),
        );
        const call = yield* Effect.flatMap(Effect.fromNullishOr(where), (tool) => tool.prepare({}));
        // The tool belongs to the connection the new configuration started, not to the old kept list.
        expect(yield* call({ toolCallId: "call-where" })).toMatchObject({ token: "another" });
        expect(yield* lines(listLog)).toHaveLength(listed);
      }),
    serverStartTimeout,
  );

  it.effect(
    "a kept list is dropped when its server process ends",
    () =>
      Effect.gen(function* () {
        const { servers, project, fake } = yield* listChangedProject;
        expect((yield* servers.runTools(project)).tools.map((tool) => tool.tool.name)).toContain(
          mcpToolName("fake", "echo"),
        );
        // The last start is the session. The first is the SDK's protocol check, already stopped.
        const pid = Number((yield* lines(fake.log)).at(-1)?.split(" ")[1]);
        process.kill(pid);
        yield* until(() => !processAlive(pid), "the MCP server process to end");
        // The close reaches the client a moment after the process ends.
        const dropped = Effect.gen(function* () {
          const { tools } = yield* servers.runTools(project);
          const { servers: shown } = yield* servers.overview(project);
          return tools.length === 0 && shown[0]?.state._tag === "failed";
        });
        yield* waitUntil(dropped, "the ended server's kept tools to be dropped", 6_000);
      }),
    serverStartTimeout,
  );

  it.effect(
    "removing a configured server closes its live process",
    () =>
      Effect.gen(function* () {
        const servers = yield* McpServers;
        const { project, fake } = yield* freshProject;
        yield* writeJson(fake.config, { mcpServers: { fake: fake.entry() } });
        yield* servers.setTrusted(project, "project", "fake", true);
        // The last start is the session. The first is the SDK's protocol check, already stopped.
        const pid = Number((yield* lines(fake.log)).at(-1)?.split(" ")[1]);
        yield* writeJson(fake.config, { mcpServers: {} });
        expect((yield* servers.overview(project)).servers).toEqual([]);
        yield* until(() => !processAlive(pid), "the removed MCP server to stop");
        expect((yield* servers.runTools(project)).tools).toEqual([]);
      }),
    serverStartTimeout,
  );

  it.effect(
    "tools are listed by name only until asked for",
    () =>
      Effect.gen(function* () {
        const servers = yield* McpServers;
        const { project, fake } = yield* freshProject;
        yield* writeJson(fake.config, { mcpServers: { fake: fake.entry() } });
        yield* servers.setTrusted(project, "project", "fake", true);
        expect((yield* servers.runTools(project)).tools.map((tool) => tool.lazy)).toEqual([
          true,
          true,
        ]);
      }),
    serverStartTimeout,
  );

  it.effect(
    "a server runs in the project with only the configured environment",
    () =>
      Effect.gen(function* () {
        const servers = yield* McpServers;
        const { project, fake } = yield* freshProject;
        yield* stubEnv({ SHOULD_NOT_LEAK: "inherited", FAKE_TOKEN_SOURCE: "expanded-token" });
        yield* writeJson(fake.config, {
          mcpServers: { fake: fake.entry({ FAKE_MCP_TOKEN: "${FAKE_TOKEN_SOURCE}" }) },
        });
        yield* servers.setTrusted(project, "project", "fake", true);
        const where = (yield* servers.runTools(project)).tools.find(
          (tool) => tool.tool.name === mcpToolName("fake", "where"),
        );
        const call = yield* Effect.flatMap(Effect.fromNullishOr(where), (tool) => tool.prepare({}));
        // The server answers JSON text, which the model reads parsed.
        expect(yield* call({ toolCallId: "call-where" })).toEqual({
          cwd: project.root,
          token: "expanded-token",
          inheritedSecret: null,
        });
      }),
    serverStartTimeout,
  );

  it.effect(
    "a server's tools ask with its schema and answer with its result",
    () =>
      Effect.gen(function* () {
        const servers = yield* McpServers;
        const { project, fake } = yield* freshProject;
        yield* writeJson(fake.config, { mcpServers: { fake: fake.entry() } });
        yield* servers.setTrusted(project, "project", "fake", true);
        const run = yield* servers.runTools(project);
        // As offered once the model has discovered them.
        yield* Effect.flatMap(
          toolRequestBodies(run.tools.map((tool) => tool.tool)),
          matchGolden("./__golden__/mcp.json"),
        );
        const name = mcpToolName("fake", "echo");
        const runEcho = Effect.fromNullishOr(run.tools.find((tool) => tool.tool.name === name));
        const ran = yield* runEcho.pipe(
          Effect.flatMap((tool) => tool.prepare({ text: "same" })),
          Effect.flatMap((call) => call({ toolCallId: "call-echo" })),
        );
        expect(ran).toBe("echo: same");
        // The arguments are checked against the server's schema, as TanStack checked them.
        const rejected = yield* Effect.flip(
          Effect.flatMap(runEcho, (tool) => tool.prepare({ count: 1 })),
        );
        expect(rejected.message).toContain('required property "text"');
      }),
    serverStartTimeout,
  );

  it.effect(
    "read-only phases get only the tools a server marks read-only",
    () =>
      Effect.gen(function* () {
        const servers = yield* McpServers;
        const { project, fake } = yield* freshProject;
        yield* writeJson(fake.config, { mcpServers: { fake: fake.entry() } });
        yield* servers.setTrusted(project, "project", "fake", true);
        const { tools, guides } = yield* servers.readOnlyRunTools(project);
        expect(tools.map((tool) => tool.tool.name)).toEqual([mcpToolName("fake", "where")]);
        expect(guides.map((guide) => guide.server)).toEqual(["fake"]);
      }),
    serverStartTimeout,
  );

  it.effect(
    "the user's hint wins over the server's, and clearing it goes back to the server's",
    () =>
      Effect.gen(function* () {
        const servers = yield* McpServers;
        const { project, fake } = yield* freshProject;
        yield* writeJson(fake.config, { mcpServers: { fake: fake.entry() } });
        yield* servers.setTrusted(project, "project", "fake", true);
        const readOnlyNames = Effect.map(servers.readOnlyRunTools(project), ({ tools }) =>
          tools.map((tool) => tool.tool.name),
        );
        const set = (tool: string, value: boolean | null) =>
          servers.setToolHint(project, {
            scope: "project",
            name: "fake",
            tool,
            hint: "readOnly",
            value,
          });
        // The server leaves `echo` unmarked (the spec assumes it changes things) and marks `where` read-only.
        const changed = yield* set("echo", true);
        yield* set("where", false);
        expect(yield* readOnlyNames).toEqual([mcpToolName("fake", "echo")]);
        const shown = changed.servers[0]?.state;
        expect(McpServerState.$is("connected")(shown) && shown.tools[0]).toEqual({
          name: "echo",
          server: noMcpHints,
          user: { ...noMcpHints, readOnly: true },
        });
        // The model reads the hints with each tool's description.
        const echo = (yield* servers.runTools(project)).tools.find(
          (tool) => tool.tool.name === mcpToolName("fake", "echo"),
        );
        expect(echo?.tool.description).toContain("(reads only, reaches outside services)");
        yield* set("echo", null);
        yield* set("where", null);
        expect(yield* readOnlyNames).toEqual([mcpToolName("fake", "where")]);
      }),
    serverStartTimeout,
  );

  it.effect(
    "a tool that must run as a task answers once its task ends",
    () =>
      Effect.gen(function* () {
        const servers = yield* McpServers;
        const { project, fake } = yield* freshProject;
        yield* writeJson(fake.config, {
          mcpServers: { fake: fake.entry({ FAKE_MCP_TASKS: "true" }) },
        });
        yield* servers.setTrusted(project, "project", "fake", true);
        const later = (yield* servers.runTools(project)).tools.find(
          (tool) => tool.tool.name === mcpToolName("fake", "later"),
        );
        const call = yield* Effect.flatMap(Effect.fromNullishOr(later), (tool) => tool.prepare({}));
        expect(yield* call({ toolCallId: "call-later" })).toBe("later: done");
      }),
    serverStartTimeout,
  );
});

testAgent()("MCP servers that failed to start", (it) => {
  it.effect(
    "runs leave a failed server alone while it waits, and settings start it at once",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { project, fake } = yield* freshProject;
          const servers = yield* McpServers;
          yield* writeJson(fake.config, {
            mcpServers: { fake: fake.entry({ FAKE_MCP_TOKEN: "${MCP_RETRY_TOKEN}" }) },
          });
          // Without the variable the server cannot start.
          const failed = yield* servers.setTrusted(project, "project", "fake", true);
          expect(failed.servers[0]?.state).toEqual(
            McpServerState.failed({ failure: { code: "missing_env", detail: "MCP_RETRY_TOKEN" } }),
          );
          // Fixed now, but a run does not try it again until its wait is over.
          yield* stubEnv({ MCP_RETRY_TOKEN: "set" });
          expect((yield* servers.runTools(project)).tools).toEqual([]);
          expect(yield* fake.starts).toBe(0);
          expect((yield* servers.overview(project)).servers[0]?.state).toEqual(
            failed.servers[0]?.state,
          );
          // Starting it again from settings does not wait.
          const started = yield* servers.setTrusted(project, "project", "fake", true);
          expect(McpServerState.$is("connected")(started.servers[0]!.state)).toBe(true);
          expect((yield* servers.runTools(project)).tools.length).toBeGreaterThan(0);
        }),
      ),
    serverStartTimeout,
  );
});

// The global `mcp.json` and its trust are shared by every project, so these tests own an agent.
// Each writes the global file whole before it reads it.
testAgent()("MCP global and project configuration", (it) => {
  it.effect(
    "configured servers start only after the user trusts that exact configuration",
    () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const { project, storage } = yield* TestEnv;
        const servers = yield* McpServers;
        const fake = yield* fakeServer(project.root);
        yield* writeJson(path.join(storage, "mcp.json"), {
          mcpServers: {
            fake: fake.entry({ API_TOKEN: "${NOT_SHOWN}" }),
            docs: { type: "http", url: "https://example.com/mcp", headers: { Authorization: "x" } },
          },
        });
        yield* writeJson(fake.config, { mcpServers: { docs: fake.entry() } });
        const listed = yield* servers.overview(project);
        expect(listed.servers).toEqual([
          expect.objectContaining({
            scope: "global",
            name: "fake",
            transport: "stdio",
            envNames: ["FAKE_MCP_LOG", "API_TOKEN"],
            shadowed: false,
            state: McpServerState.untrusted(),
          }),
          expect.objectContaining({
            scope: "global",
            name: "docs",
            transport: "http",
            headerNames: ["Authorization"],
            shadowed: true,
          }),
          expect.objectContaining({
            scope: "project",
            name: "docs",
            state: McpServerState.untrusted(),
          }),
        ]);
        // Values of the environment and headers never leave the server.
        expect(yield* encodeJson(listed)).not.toContain("NOT_SHOWN");
        expect((yield* servers.runTools(project)).tools).toEqual([]);
        expect(yield* fake.starts).toBe(0);
        // `fake` needs NOT_SHOWN, which the environment does not have: trusting reports why it failed.
        const failed = yield* servers.setTrusted(project, "global", "fake", true);
        expect(failed.servers[0]?.state).toEqual(
          McpServerState.failed({ failure: { code: "missing_env", detail: "NOT_SHOWN" } }),
        );
        const trusted = yield* servers.setTrusted(project, "project", "docs", true);
        expect(trusted.servers[2]?.state).toEqual(
          McpServerState.connected({
            tools: [
              { name: "echo", server: noMcpHints, user: noMcpHints },
              { name: "where", server: { ...noMcpHints, readOnly: true }, user: noMcpHints },
            ],
          }),
        );
        // A connection starts the server twice: a short-lived copy answers which protocol it
        // speaks (`server/discover`), then the session starts.
        expect(yield* fake.starts).toBe(2);
        const { tools, guides } = yield* servers.runTools(project);
        expect(tools.map((tool) => tool.tool.name)).toEqual(["mcp_docs__echo", "mcp_docs__where"]);
        // What the server said at connect about its tools goes to the run, under the configured name.
        expect(guides).toEqual([{ server: "docs", text: "Call echo to repeat text back." }]);
        expect(yield* fake.starts).toBe(2);
        // A changed configuration is not the one the user trusted.
        yield* writeJson(fake.config, {
          mcpServers: { docs: { ...fake.entry(), args: [fake.script, "--changed"] } },
        });
        expect((yield* servers.overview(project)).servers[2]?.state).toEqual(
          McpServerState.changed(),
        );
        expect((yield* servers.runTools(project)).tools).toEqual([]);
        const untrusted = yield* servers.setTrusted(project, "project", "docs", false);
        expect(untrusted.servers[2]?.state).toEqual(McpServerState.untrusted());
      }),
    serverStartTimeout,
  );

  it.effect("invalid files and names are reported by code", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { project, storage } = yield* TestEnv;
      yield* fs.writeFileString(path.join(storage, "mcp.json"), "{ not json");
      yield* writeJson(path.join(project.root, ".mcp.json"), {
        mcpServers: { "bad name!": { command: "x" } },
      });
      const listed = yield* (yield* McpServers).overview(project);
      expect(listed.servers).toEqual([]);
      expect(listed.files.map((file) => file.error)).toEqual([
        { code: "invalid_config", detail: expect.any(String) },
        { code: "invalid_names", detail: "bad name!" },
      ]);
    }),
  );

  it.effect("a server that fails to start keeps its own text, secrets hidden", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { project, storage } = yield* TestEnv;
      // The spawn error quotes the command, a credential in it.
      yield* writeJson(path.join(storage, "mcp.json"), {
        mcpServers: { broken: { command: "/nonexistent/API_KEY=zq81Hd72kdP0xQ" } },
      });
      const failed = yield* (yield* McpServers).setTrusted(project, "global", "broken", true);
      expect(failed.servers[0]?.state).toEqual(
        McpServerState.failed({
          failure: { code: "start_failed", detail: expect.stringContaining("API_KEY=") },
        }),
      );
      // The settings page shows the configured command too, with the same value hidden.
      expect(failed.servers[0]?.target).toContain("API_KEY=");
      expect(yield* encodeJson(failed)).not.toContain("zq81Hd72kdP0xQ");
    }),
  );
});

// A login is kept per server for the whole agent, so these tests own an agent.
testAgent()("MCP servers behind OAuth", (it) => {
  it.effect(
    "a server that wants a login connects with it, refreshes it, and forgets it on logout",
    () =>
      Effect.gen(function* () {
        const servers = yield* McpServers;
        const { project, fake } = yield* freshProject;
        const oauth = yield* fakeOAuthMcpServer;
        yield* writeJson(fake.config, { mcpServers: { docs: { type: "http", url: oauth.url } } });
        const trusted = yield* servers.setTrusted(project, "project", "docs", true);
        expect(trusted.servers[0]).toMatchObject({
          signedIn: false,
          clientName: defaultMcpClientName,
          state: McpServerState.needsLogin({ failure: null }),
        });
        expect((yield* servers.runTools(project)).tools).toEqual([]);

        const started = (yield* servers.login(project, "project", "docs")).servers[0]?.state;
        const authorizationUrl = yield* Effect.fromNullishOr(
          started !== undefined && McpServerState.$is("loggingIn")(started)
            ? started.authorizationUrl
            : undefined,
        );
        expect(new URL(authorizationUrl).searchParams.get("code_challenge_method")).toBe("S256");
        // The browser: the authorization server consents at once and sends it back to the app.
        const callback = yield* (yield* testHttpClient()).get(authorizationUrl);
        expect(callback.status).toBe(200);
        const connected = yield* servers.overview(project).pipe(
          Effect.map((overview) => overview.servers[0]),
          Effect.repeat({
            until: (server) =>
              server !== undefined && McpServerState.$is("connected")(server.state),
            schedule: Schedule.spaced("20 millis"),
          }),
          Effect.timeout("5 seconds"),
        );
        expect(connected).toMatchObject({
          signedIn: true,
          state: McpServerState.connected({
            tools: [{ name: "echo", server: noMcpHints, user: noMcpHints }],
          }),
        });

        const echo = (text: string) =>
          Effect.gen(function* () {
            const tool = yield* Effect.fromNullishOr(
              (yield* servers.runTools(project)).tools.find(
                (candidate) => candidate.tool.name === mcpToolName("docs", "echo"),
              ),
            );
            const call = yield* tool.prepare({ text });
            return yield* call({ toolCallId: `call-${text}` });
          });
        expect(yield* echo("first")).toBe("echo: first");
        // An access token the server no longer takes is refreshed once, and the call goes through.
        yield* oauth.expireTokens;
        expect(yield* echo("again")).toBe("echo: again");
        expect(yield* oauth.refreshes).toBe(1);

        const loggedOut = yield* servers.logout(project, "project", "docs");
        expect(loggedOut.servers[0]).toMatchObject({
          signedIn: false,
          state: McpServerState.needsLogin({ failure: null }),
        });
      }),
    serverStartTimeout,
  );

  // Some authorization servers register only client names they know and refuse others with 403.
  it.effect(
    "a login registers the client under the name the person chose, and the next login keeps it",
    () =>
      Effect.gen(function* () {
        const servers = yield* McpServers;
        const { project, fake } = yield* freshProject;
        const oauth = yield* fakeOAuthMcpServer;
        yield* writeJson(fake.config, { mcpServers: { docs: { type: "http", url: oauth.url } } });
        yield* servers.setTrusted(project, "project", "docs", true);

        const chosen = yield* servers.login(project, "project", "docs", "Claude Code");
        expect(chosen.servers[0]).toMatchObject({
          clientName: "Claude Code",
          state: { _tag: "loggingIn" },
        });
        expect(yield* oauth.registeredNames).toEqual(["Claude Code"]);
        yield* servers.cancelLogin(project, "project", "docs");

        // Each login listens on a new port, so the client registers again, under the same name.
        yield* servers.login(project, "project", "docs");
        expect(yield* oauth.registeredNames).toEqual(["Claude Code", "Claude Code"]);
        yield* servers.cancelLogin(project, "project", "docs");
      }),
    serverStartTimeout,
  );
});

/**
 * A trusted fake server in a fresh project whose permission mode is `mode`, and a chat page whose
 * conversation has already discovered the server's `echo`.
 */
const mcpChat = Effect.fnUntraced(function* (mode: "ask" | "auto") {
  const { project, fake } = yield* freshProject;
  yield* writeJson(fake.config, { mcpServers: { fake: fake.entry() } });
  yield* selectTestModel();
  yield* (yield* Projects).setPermissionMode(project.id, mode);
  yield* (yield* McpServers).setTrusted(project, "project", "fake", true);
  const session = (yield* (yield* Sessions).create(project.id)).id;
  const page = yield* openPage(session);
  yield* page.send(`call ${discoveryToolName} {"toolNames":["mcp_fake__echo"]}`);
  return { page, session, callId: scopedCallId("call-mcp_fake__echo", session) };
});

// Interrupt IDs are unique across the database, so the model scopes its call IDs to the session.
testAgent({ testProvider: { responder: sessionScopedResponder } })(
  "MCP tool calls in a chat",
  (it) => {
    it.effect(
      "a card verifier gets the read-only MCP tools, told they show the main folder",
      () =>
        Effect.gen(function* () {
          const env = yield* TestEnv;
          const { project, fake } = yield* freshProject;
          yield* writeJson(fake.config, { mcpServers: { fake: fake.entry() } });
          yield* selectTestModel();
          yield* (yield* McpServers).setTrusted(project, "project", "fake", true);
          const session = (yield* (yield* Sessions).create(project.id)).id;
          yield* (yield* CardVerifier).verify({
            sessionId: session,
            projectId: project.id,
            goalInstanceId: "goal",
            card: {
              id: "c1",
              title: "Find the callers",
              description: "Look the callers up",
              dependsOn: [],
              acceptanceCriteria: ["The callers are listed"],
              ruleRefs: [],
              outcomes: [],
              status: "verify",
              evidence: [],
            },
            worktree: { toolRoot: project.root, deniedRoots: [] },
            report: "Listed them.",
          });
          const verifier = env.provider!.invocations.find(
            (invocation) => invocation.run.threadId !== session,
          );
          expect(verifier?.toolNames).toEqual(
            expect.arrayContaining([discoveryToolName, "record_card_verdict"]),
          );
          expect(verifier?.system.join("\n")).toContain(
            "MCP servers run for the project's main folder",
          );
        }),
      serverStartTimeout,
    );

    it.effect(
      "ask mode asks before every MCP call and runs it once approved",
      () =>
        Effect.gen(function* () {
          const { page, session, callId } = yield* mcpChat("ask");
          const nodes = yield* Nodes;
          yield* page.send('call mcp_fake__echo {"text":"hi from mcp"}');
          expect(page.pending()).toMatchObject([
            { reason: "permission_review", metadata: { payload: { toolName: "mcp_fake__echo" } } },
          ]);
          expect((yield* nodes.session(session)).some((node) => node.kind === "tool_result")).toBe(
            false,
          );
          yield* page.resolve(() => true);
          expect(page.answer()).toContain("echo: hi from mcp");
          expect(yield* (yield* PermissionReviews).latest(session, callId)).toMatchObject({
            decision: "approved",
            decidedBy: "user",
          });
        }),
      serverStartTimeout,
    );

    it.effect(
      "a declined MCP call never reaches the server",
      () =>
        Effect.gen(function* () {
          const { page, session } = yield* mcpChat("ask");
          yield* page.send('call mcp_fake__echo {"text":"never"}');
          expect(page.pending()).toHaveLength(1);
          yield* page.resolve(() => false);
          expect(page.answer()).toContain("mcp_fake__echo said");
          expect(page.answer()).not.toContain("echo: never");
          expect(
            (yield* (yield* Nodes).session(session)).find((node) => node.kind === "tool_result")
              ?.detail,
          ).toMatchObject({ ok: false, permission: { decision: "denied" } });
        }),
      serverStartTimeout,
    );

    it.effect(
      "auto mode sends MCP calls through the permission review",
      () =>
        Effect.gen(function* () {
          const { page, session, callId } = yield* mcpChat("auto");
          yield* page.send('call mcp_fake__echo {"text":"reviewed"}');
          expect(page.pending()).toHaveLength(0);
          expect(page.answer()).toContain("echo: reviewed");
          expect(yield* (yield* PermissionReviews).latest(session, callId)).toMatchObject({
            decision: "allow",
            decidedBy: "classifier",
          });
        }),
      serverStartTimeout,
    );
  },
);
