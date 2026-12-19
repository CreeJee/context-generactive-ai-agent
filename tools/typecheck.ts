import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { Array as Arr, Effect, Option, Path } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

const run = (command: string, args: ReadonlyArray<string>, cwd: string) =>
  Effect.scoped(
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const handle = yield* spawner.spawn(
        ChildProcess.make(command, args, {
          cwd,
          stdin: "ignore",
          stdout: "inherit",
          stderr: "inherit",
        }),
      );
      return Number(yield* handle.exitCode);
    }),
  );

const program = Effect.gen(function* () {
  const path = yield* Path.Path;
  const root = yield* path.fromFileUrl(new URL("..", import.meta.url));
  const codes = yield* Effect.all(
    [
      run("vp", ["run", "agent#typecheck"], root),
      run("vp", ["run", "memory-agent#typecheck"], root),
      run("tsc", ["-p", "tools/profile/tsconfig.json"], root),
      run("tsc", ["-p", "tools/chat-store-check/tsconfig.json"], root),
      run("tsc", ["-p", "lint/wording/tsconfig.json"], root),
    ],
    { concurrency: 5 },
  );
  const failed = Arr.findFirst(codes, (code) => code !== 0);
  yield* Option.match(failed, {
    onNone: () => Effect.void,
    onSome: (code) =>
      Effect.sync(() => {
        process.exitCode = code;
      }),
  });
});

program.pipe(Effect.provide(NodeServices.layer), NodeRuntime.runMain);
