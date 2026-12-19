import { nodePlatform } from "memory-agent/node-platform";
import { Option, Schema, Stdio } from "effect";
import { path as nodePath } from "memory-agent/synchronous-path";
import { Config, Console, Effect, Match } from "effect";
import { SecureRandom } from "effect/crypto";
import { Argument, Flag } from "effect/cli";
import { runNativeEffect } from "memory-agent/native-effect";
// The app's production entry: `context-agent [folder]` serves the web app, runs the agent in this
// process and opens the folder (or the folder it was started from) as a project;
// `context-agent acp` is the stdio ACP agent editors start, working through that server.
// Runs as the packaged executable (Node SEA) or as the `vp pack` bundle (`vp run start`).
// Native host/SDK boundary uses Node types, protocols or synchronous SQLite/filesystem contracts.

// Native host/SDK boundary uses Node types, protocols or synchronous SQLite/filesystem contracts.

import { isSea } from "node:sea";
// Native host/SDK boundary uses Node types, protocols or synchronous SQLite/filesystem contracts.
import { NodeStream, NodeSink, NodeTerminal } from "@effect/platform-node";
import { ndJsonStream } from "@agentclientprotocol/sdk";
import { createAppApi, startAcpAgent } from "memory-agent/acp";
import { engineMcpToken } from "memory-agent/engine-mcp";
import { resolveStorage, runMemoryCli, resolveStorageRoot } from "memory-agent/memory-cli";
import { servingAppPort } from "memory-agent/storage-lock";
import { configureRuntimeRoot } from "memory-agent/runtime-resources";
import { SdkStreams } from "memory-agent/acp";
import { Cause, Context, Exit, Layer, MutableRef, Scope, Stream } from "effect";
import * as build from "#server-build";
import {
  isThisApp,
  launchFolder,
  openProjectEffect,
  runLaunchRequest,
  type LaunchFolder,
} from "./launch-project.ts";
import { readBuildConfig } from "./build-config.ts";
import { readReleaseInfo } from "./release-info.ts";
import { unpackRuntime } from "./runtime-assets.ts";
import { parseCommandLine } from "./command-line.ts";
import { acquireStorageLock } from "./dev-safety.ts";
import { freePort, serve, type Exposure } from "./serve.ts";
import { openInBrowser } from "memory-agent/open-in-browser";
import { msg } from "@lingui/core/runtime-macro";
import { i18n } from "memory-agent/i18n";
const { dirname } = nodePath;

const usage = msg`사용법:
  context-agent [폴더] [--port 5173|auto] [--no-open] [--storage <폴더>] [--broadcast]
      폴더(없으면 실행한 위치)를 프로젝트로 엽니다. 앱이 이미 실행 중이면 그 앱에서 엽니다.
      --port auto: 같은 저장 폴더의 앱이 실행 중이면 그 앱에서 열고, 아니면 빈 포트를 골라 엽니다.
      --broadcast: 이 컴퓨터 밖(같은 네트워크, 컨테이너 밖)에서도 접속할 수 있게 모든 네트워크에 엽니다.
      인증이 없으니 믿을 수 있는 네트워크에서만 써 주십시오.
  context-agent acp [--port 5173|auto] [--storage <폴더>]
      에디터(Zed 등)용 ACP 에이전트(실행 중인 앱에 연결)
      --port auto: 같은 저장 폴더에서 실행 중인 앱의 포트에 연결합니다. 앱이 없으면 5173입니다.
  저장 폴더는 --storage, 없으면 CONTEXT_AGENT_HOME, 없으면 ~/.context-generactive-agent입니다.
  context-agent memory <명령> [플래그]
      앱 없이 기억을 읽고 관리합니다: find-memory, read-evidence, trace-evidence, projects,
      import, import-status, compact. 자세한 사용법은 context-agent memory --help로 봅니다.
      acp와 memory는 첫 인자에서 예약어입니다. 그 이름의 폴더는 ./acp, ./memory로 엽니다.
  context-agent --version
      실행 파일의 버전, 릴리스 채널과 대상 플랫폼을 표시합니다.`;

/** The app's port without `--port`, and `acp --port auto`'s while no app runs. */
const defaultPort = 5173;

/** `--port`: a port, or `auto` for the running app's port (else a free one, or for `acp` the default). */
const PortChoice = Schema.Union([
  Schema.Literal("auto"),
  Schema.NumberFromString.check(Schema.isInt(), Schema.isBetween({ minimum: 1, maximum: 65_535 })),
]);

const commandLineOptions = {
  folder: Argument.String("folder").pipe(Argument.optional),
  port: Flag.String("port").pipe(Flag.withSchema(PortChoice), Flag.withDefault(defaultPort)),
  open: Flag.Boolean("open").pipe(Flag.withDefault(true)),
  storage: Flag.String("storage").pipe(Flag.optional),
  broadcast: Flag.Boolean("broadcast").pipe(Flag.withDefault(false)),
  devBackend: Flag.Boolean("dev-backend").pipe(Flag.withDefault(false)),
  help: Flag.Boolean("help").pipe(Flag.withAlias("h"), Flag.withDefault(false)),
  version: Flag.Boolean("version").pipe(Flag.withAlias("v"), Flag.withDefault(false)),
};
// `context-agent memory …` is the read-only memory CLI. It brings its own subcommands and flags,
// which this entry's fixed option set would reject, so it is taken from the raw arguments before
// the parse below — and before the storage lock and the server, which it does not need.
const rawArguments = await nodePlatform.runPromise(
  Effect.flatMap(Stdio.Stdio, (stdio) => stdio.args),
);
if (rawArguments[0] === "memory") {
  // The commands load turbovec and start the embed·import·native-search workers, which in the
  // executable live in the unpacked runtime folder. So the storage root the CLI will use (the same
  // `--storage` → `$CONTEXT_AGENT_HOME` → default rule memory-cli exports, over the same raw
  // arguments) is decided first, the runtime is unpacked into it, and the folder is configured
  // before the CLI starts. Not the executable, i.e. a checkout, unpacks nothing (null) and the CLI
  // keeps reading its packages beside this source.
  const storageRoot = await nodePlatform.runPromise(resolveStorageRoot(rawArguments.slice(1)));
  const runtime = await unpackRuntime(storageRoot);
  configureRuntimeRoot(runtime);
  await nodePlatform.runPromise(
    NodeTerminal.layer.pipe(
      Layer.build,
      Effect.flatMap((terminal) =>
        runMemoryCli({ name: "memory", args: rawArguments.slice(1) }).pipe(
          Effect.provideContext(terminal),
        ),
      ),
      Effect.scoped,
    ),
  );
  // Native host boundary: the exit status the memory CLI left behind (2 for a refusal).
  process.exit(process.exitCode ?? 0);
}

// The parse failure already printed the usage and its details. effect/cli runs with a Terminal,
// which subscribes to stdin; it is built for the parse alone, so the server holds no stdin listener.
const commandLine = await nodePlatform.runPromise(
  NodeTerminal.layer.pipe(
    Layer.build,
    Effect.flatMap((terminal) =>
      Effect.flatMap(Stdio.Stdio, (stdio) => stdio.args).pipe(
        Effect.flatMap((args) =>
          parseCommandLine("context-agent", commandLineOptions, i18n._(usage), args),
        ),
        Effect.provideContext(terminal),
      ),
    ),
    Effect.scoped,
    Effect.catch(() => Effect.sync(() => process.exit(2))),
  ),
);
const folderArgument = Option.getOrUndefined(commandLine.folder);

if (commandLine.version) {
  const release = readReleaseInfo();
  // Native stdout/stderr or SDK logging boundary preserves the existing output format.
  await Effect.runPromise(
    Console.log(`context-agent ${release.version} (${release.channel}, ${release.target})`),
  );
  process.exit(0);
}

if (commandLine.help) {
  // Native stdout/stderr or SDK logging boundary preserves the existing output format.
  await Effect.runPromise(Console.error(i18n._(usage)));
  process.exit(0);
}
// The folder the app owns, and whose lock `--port auto` reads to find the running app: the rule
// the memory commands and the source checkout's server already follow.
const storageRoot = await nodePlatform.runPromise(resolveStorage(commandLine.storage));
const exposure = Match.value(commandLine.broadcast).pipe(
  Match.when(true, (): Exposure => ({ kind: "broadcast" })),
  Match.when(false, (): Exposure => ({ kind: "loopback" })),
  Match.exhaustive,
);
// `auto` takes the port of the app that owns the storage folder. Without one, the app takes a port
// the system has free and `acp` the default, where it starts the app itself as before.
const port: number = await nodePlatform.runPromise(
  Match.value(commandLine.port).pipe(
    Match.when("auto", () =>
      Effect.flatMap(
        servingAppPort(storageRoot),
        Option.match({
          onSome: (running) => Effect.succeed(running),
          onNone: () =>
            folderArgument === "acp" ? Effect.succeed(defaultPort) : freePort(exposure),
        }),
      ),
    ),
    Match.orElse((fixed: number) => Effect.succeed(fixed)),
  ),
);
const baseUrl = `http://127.0.0.1:${port}`;

/** Opens the launch folder on the app at `baseUrl` and returns the page to show. */
// Promise/async-iterator boundary for the native SDK caller; domain Effects run in the caller runtime.
const pageFor = Effect.fn("launch.pageFor")(function* (folder: LaunchFolder) {
  return yield* Match.value(folder).pipe(
    Match.whenOr({ kind: "none" }, { kind: "invalid" }, () => Effect.succeed(baseUrl)),
    Match.when({ kind: "folder" }, ({ root }) =>
      openProjectEffect(baseUrl, root).pipe(
        Effect.flatMap((opened) =>
          Match.value(opened).pipe(
            Match.when({ kind: "opened" }, ({ added, projectId }) =>
              // Native stdout/stderr or SDK logging boundary preserves the existing output format.
              Console.log(
                added
                  ? i18n._(msg`프로젝트로 추가했습니다: ${{ root }}`)
                  : i18n._(msg`등록된 프로젝트입니다: ${{ root }}`),
              ).pipe(Effect.as(`${baseUrl}/?project=${encodeURIComponent(projectId)}`)),
            ),
            Match.when({ kind: "rejected" }, ({ reason }) =>
              // Native stdout/stderr or SDK logging boundary preserves the existing output format.
              Console.error(
                i18n._(msg`이 폴더는 프로젝트로 열 수 없습니다(${{ reason }}): ${{ root }}`),
              ).pipe(Effect.as(baseUrl)),
            ),
            Match.exhaustive,
          ),
        ),
      ),
    ),
    Match.exhaustive,
  );
});

if (folderArgument === "acp") {
  // stdout is the protocol channel: nothing else may be written to it.
  const api = createAppApi(baseUrl);
  const { readable, writable } = await SdkStreams.layer({
    input: NodeStream.fromReadable({
      evaluate: () => process.stdin,
      onError: (cause) => new Cause.UnknownError(cause),
    }),
    output: NodeSink.fromWritable({
      evaluate: () => process.stdout,
      onError: (cause) => new Cause.UnknownError(cause),
      endOnDone: false,
    }),
    closeOutput: Stream.run(
      Stream.empty,
      NodeSink.fromWritable({
        evaluate: () => process.stdout,
        onError: (cause) => new Cause.UnknownError(cause),
        endOnDone: true,
      }),
    ),
  }).pipe(
    Layer.build,
    Effect.map((context) => Context.get(context, SdkStreams)),
    Effect.scoped,
    Effect.runPromise,
  );
  const connection = await Effect.runPromise(
    startAcpAgent({
      api,
      stream: ndJsonStream(writable, readable),
    }),
  );
  await connection.closed;
} else {
  // Only the executable has a folder of its own; `node` running the bundle does not count.
  const executableFolder = isSea() ? dirname(process.execPath) : null;
  const folder: LaunchFolder = commandLine.devBackend
    ? { kind: "none" }
    : await launchFolder(folderArgument, process.cwd(), storageRoot, executableFolder);
  if (folder.kind === "invalid") {
    // Native stdout/stderr or SDK logging boundary preserves the existing output format.
    await Effect.runPromise(
      Console.error(i18n._(msg`폴더를 찾을 수 없습니다: ${{ path: folder.path }}`)),
    );
    process.exit(2);
  }

  if (await isThisApp(baseUrl)) {
    // One server per storage root: a second start hands the folder to the running app.
    const page = await runLaunchRequest(pageFor(folder));
    // Native stdout/stderr or SDK logging boundary preserves the existing output format.
    await Effect.runPromise(
      Console.log(i18n._(msg`이미 실행 중인 앱(${{ baseUrl }})에서 열었습니다.`)),
    );
    if (commandLine.open) openInBrowser(page);
    process.exit(0);
  }

  // Native host/SDK configuration boundary reads or forwards the host environment.
  const developmentBuildId = Option.getOrUndefined(
    await Effect.runPromise(Config.option(Config.String("CONTEXT_AGENT_BUILD_ID"))),
  );
  const runtimeInstanceId = await nodePlatform.runPromise(
    Effect.flatMap(SecureRandom.SecureRandom, (crypto) => crypto.uuidV4()),
  );
  const releaseStorageLock = await acquireStorageLock(storageRoot, port, runtimeInstanceId);
  const backendScope = Scope.makeUnsafe();
  const closeBackend = () => runNativeEffect(Scope.close(backendScope, Exit.void));
  await runNativeEffect(Scope.addFinalizer(backendScope, Effect.promise(releaseStorageLock)));
  const stopping = MutableRef.make(false);
  const shutdown = () => {
    if (MutableRef.getAndSet(stopping, true)) return;
    void closeBackend().finally(() => process.exit(0));
  };
  // The dev script holds stdin open and never writes to it. Its end, or a failed read, means the
  // script is gone, even killed outright, so the backend stops too.
  const devScriptGone = Effect.flatMap(Stdio.Stdio, (stdio) => Stream.runDrain(stdio.stdin)).pipe(
    Effect.exit,
  );
  if (commandLine.devBackend) void nodePlatform.runPromise(devScriptGone).then(shutdown);
  await runNativeEffect(
    Effect.forEach(
      ["SIGINT", "SIGTERM", "SIGHUP"] as const,
      (signal) =>
        Effect.sync(() => process.once(signal, shutdown)).pipe(
          Effect.andThen(
            Scope.addFinalizer(
              backendScope,
              Effect.sync(() => process.off(signal, shutdown)),
            ),
          ),
        ),
      { discard: true, concurrency: 1 },
    ),
  );
  const beforeExit = () => void closeBackend();
  process.once("beforeExit", beforeExit);
  await runNativeEffect(
    Scope.addFinalizer(
      backendScope,
      Effect.sync(() => process.off("beforeExit", beforeExit)),
    ),
  );
  const runtime = await unpackRuntime(storageRoot).catch((error: Error) =>
    closeBackend().then(() => Promise.reject(error)),
  );
  const buildConfig = await runNativeEffect(readBuildConfig).catch((error: Error) =>
    closeBackend().then(() => Promise.reject(error)),
  );
  // Native host/SDK configuration boundary reads or forwards the host environment.
  build.entry.module.configureAgentBackend({
    storageRoot,
    runtimeRoot: runtime,
    buildConfig,
    release: readReleaseInfo().version,
  });
  await runNativeEffect(
    Scope.addFinalizer(backendScope, Effect.promise(build.entry.module.disposeAgent)),
  );
  // Another agent reads the MCP endpoint's token from the storage folder before its first request.
  // The endpoint makes it again on its first request when this fails.
  await nodePlatform.runPromise(
    engineMcpToken(storageRoot).pipe(
      Effect.asVoid,
      Effect.catch((failure) => Effect.logWarning("MCP token not written", failure._tag)),
    ),
  );
  const clientDirectory =
    runtime === null
      ? await runNativeEffect(nodePath.fromFileUrl(new URL("../build/client", import.meta.url)))
      : `${runtime}/client`;
  await serve({
    build,
    port,
    exposure,
    clientDirectory,
    developmentBuildId,
    runtimeInstanceId,
  }).catch((error: NodeJS.ErrnoException) =>
    closeBackend()
      .then(() =>
        // Native stdout/stderr or SDK logging boundary preserves the existing output format.
        Effect.runPromise(
          Console.error(
            error.code === "EADDRINUSE"
              ? i18n._(
                  msg`포트 ${{ port }}를 다른 프로그램이 쓰고 있습니다. --port로 다른 포트를 지정해 주십시오.`,
                )
              : i18n._(msg`서버를 시작하지 못했습니다: ${{ message: error.message }}`),
          ),
        ),
      )
      .then(() => process.exit(1)),
  );
  // Native stdout/stderr or SDK logging boundary preserves the existing output format.
  await Effect.runPromise(
    Console.log(
      i18n._(msg`Context Agent가 ${{ baseUrl }} 에서 실행 중입니다. Ctrl+C를 누르면 끝납니다.`),
    ),
  );
  // Native stdout/stderr or SDK logging boundary preserves the existing output format.
  await Effect.runPromise(
    Console.error(
      i18n._(
        msg`--broadcast: 모든 네트워크의 ${{ port }} 포트에 열었습니다. 인증이 없으니 같은 네트워크의 누구나 이 앱을 쓸 수 있습니다.`,
      ),
    ).pipe(Effect.when(Effect.succeed(commandLine.broadcast))),
  );
  const page = await runLaunchRequest(pageFor(folder));
  if (commandLine.open) openInBrowser(page);
}
