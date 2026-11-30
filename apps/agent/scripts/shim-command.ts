import process from "node:process";
import { Effect } from "effect";
import { ChildProcess, CommandLine } from "effect/process";

/**
 * A command such as `vp` or `pnpm`. On Windows these are `.cmd` shims that only a shell finds, and
 * Effect refuses `shell` together with separate arguments, so there the whole line goes to
 * `cmd.exe` as one command.
 */
export const shimCommand = Effect.fnUntraced(function* (
  command: string,
  args: readonly string[],
  options: Omit<ChildProcess.CommandOptions, "shell">,
) {
  if (process.platform !== "win32") return ChildProcess.make(command, args, options);
  const line = yield* Effect.fromResult(
    CommandLine.join([command, ...args], { format: "windows" }),
  );
  return ChildProcess.make(line, { ...options, shell: true });
});
