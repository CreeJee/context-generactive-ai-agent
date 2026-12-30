import { Array as Arr, Effect, FileSystem, Match } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
// Native host boundary: the packaged-app check has no Effect API.
import { isSea } from "node:sea";
import { homeDirectory } from "../runtime/host-system.ts";
import { nodePlatform } from "../runtime/node-platform.ts";
import { path } from "../runtime/synchronous-path.ts";
import { isTruthy } from "../truthy.ts";
import { EngineRequestFailed, EngineRequestReason, type EngineApi } from "./engine-api.ts";

/**
 * The engine the ACP bridge works through, started by the bridge itself when nothing answers on its
 * address (decided 2026-12-02: a client that opens a folder may start the engine for it). Only the
 * packaged app starts this way: the executable, or the `vp pack` bundle the `start` script runs,
 * both from the same entry that serves the web app and speaks ACP. A source checkout starts the engine
 * by hand (`vp run dev`), and the bridge keeps refusing with `engine_start_failed` until it answers.
 */

/** Native host boundary: the folder of the executable only the packaged app has. */
const executableFolder = (): string | null => (isSea() ? path.dirname(process.execPath) : null);

/**
 * The folders `context-agent <folder>` refuses on its own: a filesystem root, the home folder and
 * the executable's own folder. Registering one would widen what file tools may touch far beyond
 * a working directory, so a client's automatic registration refuses them the same way.
 * The storage folder's own rule is the engine's to keep (`overlaps_storage`).
 */
export const launchFolderRefusal = Effect.fn("EngineLaunch.folderRefusal")(function* (options: {
  readonly fileSystem: FileSystem.FileSystem;
  readonly root: string;
}) {
  const { fileSystem, root } = options;
  if (path.dirname(root) === root) return "filesystem_root";
  const canonical = (target: string) =>
    Effect.map(
      fileSystem.realPath(target).pipe(Effect.orElseSucceed(() => target)),
      (resolved) => resolved.replace(/\/+$/, "") || resolved,
    );
  const home = yield* Effect.flatMap(homeDirectory, canonical);
  if (root === home) return "home";
  const executable = executableFolder();
  if (isTruthy(executable) && root === (yield* canonical(executable))) return "executable_folder";
  return null;
});

/**
 * Who answers on the engine's address: the engine (`app`), nobody (`none`), or a server that is not the
 * app (`other`), such as a Vite project on the default port 5173. The engine answers its version; an
 * app that cannot serve it yet still refuses with its own error body.
 */
export const addressAnswer = (api: EngineApi): Effect.Effect<"engine" | "none" | "other"> =>
  api.version.pipe(
    Effect.as("engine" as const),
    Effect.catchTag("EngineRequestFailed", (failure) =>
      Effect.succeed(
        Match.valueTags(failure.reason, {
          TransportFailed: () => "none" as const,
          RequestRejected: () =>
            failure.code === "request_failed" ? ("other" as const) : ("engine" as const),
          InvalidResponse: () => "other" as const,
        }),
      ),
    ),
  );

/** How many ports after the default a bridge looks at for one its app can serve on. */
const portsLookedAt = 20;

/**
 * The first port from `from` up on which nobody answers: where a bridge starts the engine of its
 * storage folder while no engine owns that folder. Whoever answers there, be it the engine of another
 * storage folder, is not that app. Two bridges that look before either has started it take the same
 * port. None when all of {@link portsLookedAt} answer.
 */
export const unansweredPort = Effect.fn("EngineLaunch.unansweredPort")(
  (options: { readonly from: number; readonly apiAt: (port: number) => EngineApi }) =>
    Effect.findFirst(Arr.range(options.from, options.from + portsLookedAt - 1), (port) =>
      addressAnswer(options.apiAt(port)).pipe(
        // A server that takes the connection and says nothing has the port as well.
        Effect.timeoutOrElse({
          duration: "2 seconds",
          orElse: () => Effect.succeed("other" as const),
        }),
        Effect.map((answer) => answer === "none"),
      ),
    ),
);

/** Whether the engine answers on its address. */
const engineStarted = (api: EngineApi) =>
  Effect.map(addressAnswer(api), (answer) => answer === "engine");

/** How the bridge starts the engine: the folder to open, and where the engine serves and stores. */
interface EngineStart {
  readonly root: string;
  readonly port: string;
  /** The bridge's own storage folder; without one the engine takes its environment's or the default. */
  readonly storageFolder: string | undefined;
}

/** The engine's command line for a start, as `context-agent <folder>` reads it. */
export const engineArguments = ({
  port,
  root,
  storageFolder,
}: EngineStart): ReadonlyArray<string> => [
  root,
  "--no-open",
  "--port",
  port,
  // One argument: a folder whose name starts with a dash would be read as a flag of its own.
  ...(storageFolder === undefined ? [] : [`--storage=${storageFolder}`]),
];

/** The command that starts the engine with the folder open, or null when this process has none. */
const engineCommand = (
  start: EngineStart,
): { readonly command: string; readonly args: ReadonlyArray<string> } | null => {
  // Native host boundary: the packaged executable serves the web app by itself.
  if (isSea()) return { command: process.execPath, args: engineArguments(start) };
  const entry = process.argv[1];
  // The packed bundle serves the web app and speaks ACP from the same file; `acp` is its argument.
  if (isTruthy(entry) && entry.endsWith("context-agent.mjs"))
    return { command: process.execPath, args: [entry, ...engineArguments(start)] };
  return null;
};

/**
 * Whether an editor put this variable in the bridge's environment for one thread: t3code's
 * thread id, and the address, bearer token and launch details of its own MCP server, all named
 * `T3_ACP_MCP_*` (more of them may come). The engine serves every conversation and outlives the
 * thread, so it does not inherit them; the conversation gets that server through `session/new`.
 */
const isEditorThreadVariable = (name: string) =>
  name === "T3CODE_THREAD_ID" || name.startsWith("T3_ACP_MCP_");

/** The bridge's environment without the editor's per-thread variables. */
export const engineEnvironment = (environment: NodeJS.ProcessEnv): Record<string, string> =>
  Object.fromEntries(
    Object.entries(environment).flatMap(([name, value]) =>
      value === undefined || isEditorThreadVariable(name) ? [] : [[name, value]],
    ),
  );

/** Starts the engine as a detached process of its own; its output is dropped. */
const spawnEngine = (start: {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
}): Effect.Effect<void> =>
  Effect.sync(() => {
    // Native host boundary: a detached child the bridge does not wait for.
    void nodePlatform.runPromise(
      Effect.gen(function* () {
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const child = yield* spawner.spawn(
          ChildProcess.make(start.command, [...start.args], {
            stdin: "ignore",
            stdout: "ignore",
            stderr: "ignore",
            detached: true,
            env: engineEnvironment(process.env),
            extendEnv: false,
          }),
        );
        yield* child.unref.pipe(Effect.asVoid);
      }).pipe(Effect.scoped, Effect.ignore),
    );
  });

/** Waits until the engine answers, at most `timeoutMs`; a start unpacks its runtime first. */
const waitUntilStarted = (api: EngineApi, timeoutMs = 90_000): Effect.Effect<boolean> =>
  Effect.gen(function* () {
    let remaining = timeoutMs;
    for (;;) {
      if (yield* engineStarted(api)) return true;
      if (remaining <= 0) return false;
      yield* Effect.sleep(500);
      remaining -= 500;
    }
  });

/**
 * Whether the engine answers on this machine's loopback address. Only such an engine is started by the
 * bridge, and only its sign-in can come back to the browser the bridge opens here.
 */
export const isLoopbackEngine = (api: EngineApi) => {
  const { hostname } = new URL(api.baseUrl);
  return hostname === "127.0.0.1" || hostname === "localhost";
};

/**
 * Starts the engine when nothing answers on its address, or refuses: `engine_address_taken` when another
 * server answers there, which the engine could not start beside, and `engine_start_failed` otherwise.
 */
export const startEngineIfNeeded = Effect.fn("EngineLaunch.startEngineIfNeeded")(
  function* (options: {
    readonly api: EngineApi;
    readonly root: string;
    readonly storageFolder?: string | undefined;
  }) {
    const { api, root, storageFolder } = options;
    const refused = (code: "engine_start_failed" | "engine_address_taken") =>
      EngineRequestFailed.make({
        status: 0,
        code,
        message: `${code} (0)`,
        reason: EngineRequestReason.cases.TransportFailed.make({}),
      });
    const answer = yield* addressAnswer(api);
    if (answer === "engine") return;
    if (answer === "other") return yield* refused("engine_address_taken");
    const command = isLoopbackEngine(api)
      ? engineCommand({ root, port: new URL(api.baseUrl).port || "80", storageFolder })
      : null;
    if (!isTruthy(command)) return yield* refused("engine_start_failed");
    yield* spawnEngine(command);
    if (!(yield* waitUntilStarted(api))) return yield* refused("engine_start_failed");
  },
);
