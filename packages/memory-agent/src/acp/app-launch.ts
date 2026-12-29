import { Array as Arr, Effect, FileSystem, Match } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
// Native host boundary: the packaged-app check has no Effect API.
import { isSea } from "node:sea";
import { homeDirectory } from "../runtime/host-system.ts";
import { nodePlatform } from "../runtime/node-platform.ts";
import { path } from "../runtime/synchronous-path.ts";
import { isTruthy } from "../truthy.ts";
import { AppRequestFailed, AppRequestReason, type AppApi } from "./app-api.ts";

/**
 * The app the ACP bridge works through, started by the bridge itself when nothing answers on its
 * address (decided 2026-12-02: a client that opens a folder may start the app for it). Only the
 * packaged app starts this way: the executable, or the `vp pack` bundle the `start` script runs,
 * both from the same entry that serves the app and speaks ACP. A source checkout starts the app
 * by hand (`vp run dev`), and the bridge keeps refusing with `app_start_failed` until it answers.
 */

/** Native host boundary: the folder of the executable only the packaged app has. */
const executableFolder = (): string | null => (isSea() ? path.dirname(process.execPath) : null);

/**
 * The folders `context-agent <folder>` refuses on its own: a filesystem root, the home folder and
 * the executable's own folder. Registering one would widen what file tools may touch far beyond
 * a working directory, so a client's automatic registration refuses them the same way.
 * The storage root's own rule is the app's to keep (`overlaps_storage`).
 */
export const launchFolderRefusal = Effect.fn("AppLaunch.folderRefusal")(function* (options: {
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
 * Who answers on the app's address: the app (`app`), nobody (`none`), or a server that is not the
 * app (`other`), such as a Vite project on the default port 5173. The app answers its version; an
 * app that cannot serve it yet still refuses with its own error body.
 */
export const addressAnswer = (api: AppApi): Effect.Effect<"app" | "none" | "other"> =>
  api.version.pipe(
    Effect.as("app" as const),
    Effect.catchTag("AppRequestFailed", (failure) =>
      Effect.succeed(
        Match.valueTags(failure.reason, {
          TransportFailed: () => "none" as const,
          RequestRejected: () =>
            failure.code === "request_failed" ? ("other" as const) : ("app" as const),
          InvalidResponse: () => "other" as const,
        }),
      ),
    ),
  );

/** How many ports after the default a bridge looks at for one its app can serve on. */
const portsLookedAt = 20;

/**
 * The first port from `from` up on which nobody answers: where a bridge starts the app of its
 * storage folder while no app owns that folder. Whoever answers there, be it the app of another
 * storage folder, is not that app. Two bridges that look before either has started it take the same
 * port. None when all of {@link portsLookedAt} answer.
 */
export const unansweredPort = Effect.fn("AppLaunch.unansweredPort")(
  (options: { readonly from: number; readonly apiAt: (port: number) => AppApi }) =>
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

/** Whether the app answers on its address. */
const appStarted = (api: AppApi) => Effect.map(addressAnswer(api), (answer) => answer === "app");

/** How the bridge starts the app: the folder to open, and where the app serves and stores. */
interface AppStart {
  readonly root: string;
  readonly port: string;
  /** The bridge's own storage folder; without one the app takes its environment's or the default. */
  readonly storageRoot: string | undefined;
}

/** The app's command line for a start, as `context-agent <folder>` reads it. */
export const appArguments = ({ port, root, storageRoot }: AppStart): ReadonlyArray<string> => [
  root,
  "--no-open",
  "--port",
  port,
  // One argument: a folder whose name starts with a dash would be read as a flag of its own.
  ...(storageRoot === undefined ? [] : [`--storage=${storageRoot}`]),
];

/** The command that starts the app with the folder open, or null when this process has none. */
const appCommand = (
  start: AppStart,
): { readonly command: string; readonly args: ReadonlyArray<string> } | null => {
  // Native host boundary: the packaged executable serves the app by itself.
  if (isSea()) return { command: process.execPath, args: appArguments(start) };
  const entry = process.argv[1];
  // The packed bundle serves the app and speaks ACP from the same file; `acp` is its argument.
  if (isTruthy(entry) && entry.endsWith("context-agent.mjs"))
    return { command: process.execPath, args: [entry, ...appArguments(start)] };
  return null;
};

/**
 * Whether an editor put this variable in the bridge's environment for one thread: t3code's
 * thread id, and the address, bearer token and launch details of its own MCP server, all named
 * `T3_ACP_MCP_*` (more of them may come). The app serves every conversation and outlives the
 * thread, so it does not inherit them; the conversation gets that server through `session/new`.
 */
const isEditorThreadVariable = (name: string) =>
  name === "T3CODE_THREAD_ID" || name.startsWith("T3_ACP_MCP_");

/** The bridge's environment without the editor's per-thread variables. */
export const appEnvironment = (environment: NodeJS.ProcessEnv): Record<string, string> =>
  Object.fromEntries(
    Object.entries(environment).flatMap(([name, value]) =>
      value === undefined || isEditorThreadVariable(name) ? [] : [[name, value]],
    ),
  );

/** Starts the app as a detached process of its own; its output is dropped. */
const spawnApp = (start: {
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
            env: appEnvironment(process.env),
            extendEnv: false,
          }),
        );
        yield* child.unref.pipe(Effect.asVoid);
      }).pipe(Effect.scoped, Effect.ignore),
    );
  });

/** Waits until the app answers, at most `timeoutMs`; a start unpacks its runtime first. */
const waitUntilStarted = (api: AppApi, timeoutMs = 90_000): Effect.Effect<boolean> =>
  Effect.gen(function* () {
    let remaining = timeoutMs;
    for (;;) {
      if (yield* appStarted(api)) return true;
      if (remaining <= 0) return false;
      yield* Effect.sleep(500);
      remaining -= 500;
    }
  });

/**
 * Whether the app answers on this machine's loopback address. Only such an app is started by the
 * bridge, and only its sign-in can come back to the browser the bridge opens here.
 */
export const isLoopbackApp = (api: AppApi) => {
  const { hostname } = new URL(api.baseUrl);
  return hostname === "127.0.0.1" || hostname === "localhost";
};

/**
 * Starts the app when nothing answers on its address, or refuses: `app_address_taken` when another
 * server answers there, which the app could not start beside, and `app_start_failed` otherwise.
 */
export const startAppIfNeeded = Effect.fn("AppLaunch.startAppIfNeeded")(function* (options: {
  readonly api: AppApi;
  readonly root: string;
  readonly storageRoot?: string | undefined;
}) {
  const { api, root, storageRoot } = options;
  const refused = (code: "app_start_failed" | "app_address_taken") =>
    AppRequestFailed.make({
      status: 0,
      code,
      message: `${code} (0)`,
      reason: AppRequestReason.cases.TransportFailed.make({}),
    });
  const answer = yield* addressAnswer(api);
  if (answer === "app") return;
  if (answer === "other") return yield* refused("app_address_taken");
  const command = isLoopbackApp(api)
    ? appCommand({ root, port: new URL(api.baseUrl).port || "80", storageRoot })
    : null;
  if (!isTruthy(command)) return yield* refused("app_start_failed");
  yield* spawnApp(command);
  if (!(yield* waitUntilStarted(api))) return yield* refused("app_start_failed");
});
