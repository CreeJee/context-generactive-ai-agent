import * as NodeChildProcessSpawner from "@effect/platform-node/NodeChildProcessSpawner";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePath from "@effect/platform-node/NodePath";
import { Effect, Layer, Option, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { findExecutable, helperEnvironment } from "../runtime/host.ts";
import { path as hostPath } from "../runtime/synchronous-path.ts";

/**
 * A Git command that only reads. It runs with Git's own folder and the system folders on its search
 * path, and nothing else of this process's environment.
 */
export const readingGitCommand = ({
  git,
  args,
  cwd,
  environment,
}: {
  readonly git: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly environment?: Readonly<Record<string, string>>;
}) =>
  ChildProcess.make(git, args, {
    cwd,
    windowsHide: true,
    env: { ...helperEnvironment([hostPath.dirname(git)], { user: false }), ...environment },
    extendEnv: false,
    stderr: "ignore",
  });

/**
 * The first `limit` names a Git command prints with `-z`, and whether more followed. Reading stops
 * one name past the limit, so a huge tree costs no more than the names that are kept.
 */
export const gitNames = <E, R>(options: {
  readonly stdout: Stream.Stream<Uint8Array, E, R>;
  readonly limit: number;
}) =>
  options.stdout.pipe(
    Stream.decodeText(),
    // Each chunk completes the name the previous one left open; what follows its last NUL stays open.
    Stream.mapAccum(
      () => "",
      (open, text) => {
        const parts = (open + text).split("\0");
        return [parts.at(-1) ?? "", parts.slice(0, -1)] as const;
      },
      { onHalt: (open) => [open] },
    ),
    Stream.filter((name) => name !== ""),
    Stream.take(options.limit + 1),
    Stream.runCollect,
    Effect.map((names) => ({
      names: names.slice(0, options.limit),
      truncated: names.length > options.limit,
    })),
  );

const gitProcesses = NodeChildProcessSpawner.layer.pipe(
  Layer.provideMerge(Layer.merge(NodeFileSystem.layer, NodePath.layer)),
);

interface GitNames {
  readonly names: readonly string[];
  /** None when the list was longer than its limit: the command was stopped, not waited for. */
  readonly exitCode: Option.Option<number>;
}

/**
 * The names one Git command prints with `-z`, at most `limit`, and the code it exited with. None
 * when Git is missing or cannot be started.
 */
export const listGitNames = ({
  limit,
  ...command
}: {
  readonly args: readonly string[];
  readonly cwd: string;
  readonly environment?: Readonly<Record<string, string>>;
  readonly limit: number;
}): Effect.Effect<Option.Option<GitNames>> =>
  Effect.gen(function* () {
    const git = Option.fromNullishOr(yield* findExecutable("git"));
    if (Option.isNone(git)) return Option.none();
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const child = yield* spawner.spawn(readingGitCommand({ ...command, git: git.value }));
    const { names, truncated } = yield* gitNames({ stdout: child.stdout, limit });
    const exitCode = truncated ? Option.none<number>() : Option.some(Number(yield* child.exitCode));
    return Option.some({ names, exitCode });
  }).pipe(
    Effect.catchTag("PlatformError", () => Effect.succeedNone),
    (listing) =>
      Effect.flatMap(Layer.build(gitProcesses), (services) =>
        Effect.provideContext(listing, services),
      ),
    Effect.scoped,
  );
