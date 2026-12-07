import { Effect } from "effect";
// Native host boundary: a detached child the caller does not wait for.
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { nodePlatform } from "./node-platform.ts";

/**
 * The command that hands a URL to the system browser. Windows goes through `rundll32`, not
 * `cmd /c start`: cmd splits a URL at `&`, and a sign-in URL carries several.
 */
const browserCommand = (url: string): readonly [string, ReadonlyArray<string>] =>
  process.platform === "darwin"
    ? ["open", [url]]
    : process.platform === "win32"
      ? ["rundll32", ["url.dll,FileProtocolHandler", url]]
      : ["xdg-open", [url]];

/** Opens the URL in the system browser of this machine, without waiting for it. */
export function openInBrowser(url: string) {
  const [command, args] = browserCommand(url);
  void nodePlatform.runPromise(
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const child = yield* spawner.spawn(
        ChildProcess.make(command, [...args], {
          stdin: "ignore",
          stdout: "ignore",
          stderr: "ignore",
          detached: true,
        }),
      );
      yield* child.unref.pipe(Effect.asVoid);
      yield* child.exitCode;
    }).pipe(Effect.scoped, Effect.ignore),
  );
}
