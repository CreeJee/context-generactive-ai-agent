import { Array as Arr, Effect, FileSystem, HashSet, Iterable, Option, Path } from "effect";
import { nulSeparated, runProcess } from "../runtime/run-process.ts";
import { overlappingBoundaries } from "./project-scheduler.ts";
import { goalBranchName } from "./worktree.ts";

/**
 * Project-agnostic summary of a Goal task worktree's changes against its Goal branch, injected into
 * GoalTaskVerifier's prompt so verification starts from the actual delta instead of re-running git
 * discovery commands.
 */

const maxVerifierDiffChars = 24_000;
const diffMaxBuffer = 8 * 1024 * 1024;
const maxPathspecEntries = 128;
/** A Goal task that generates files can change thousands: the rest are counted instead of named. */
const maxListedFiles = 200;
const truncationNotice = "\n... (diff truncated; read remaining files directly)";
const tooLargeNotice = "(Diff too large to inline; read the changed files directly.)";

const lockfileNames = HashSet.make(
  "pnpm-lock.yaml",
  "package-lock.json",
  "yarn.lock",
  "bun.lock",
  "bun.lockb",
  "Cargo.lock",
  "composer.lock",
  "Gemfile.lock",
  "poetry.lock",
  "uv.lock",
  "packages.lock.json",
);

interface ChangedEntry {
  readonly status: string;
  readonly path: string;
  readonly tracked: boolean;
}

/** `git diff --name-status -z --no-renames`: a status, then its file, each ended by a NUL. */
const parseNameStatus = (stdout: string): ReadonlyArray<ChangedEntry> =>
  Arr.fromIterable(Iterable.chunksOf(nulSeparated(stdout), 2)).flatMap(([status, filePath]) =>
    status === undefined || filePath === undefined
      ? []
      : [{ status, path: filePath, tracked: true }],
  );

const truncateDiff = (text: string, limit: number): string => {
  if (text.length <= limit) return text;
  const slice = text.slice(0, limit);
  const lastNewline = slice.lastIndexOf("\n");
  const head = lastNewline > 0 ? slice.slice(0, lastNewline) : slice;
  return `${head}${truncationNotice}`;
};

const formatAddedFilePatch = (filePath: string, content: string): string => {
  const split = content.split("\n");
  const lines = content.endsWith("\n") ? split.slice(0, -1) : split;
  const body = lines.map((line) => `+${line}`).join("\n");
  return [
    `diff --git a/${filePath} b/${filePath}`,
    "new file",
    "--- /dev/null",
    `+++ b/${filePath}`,
    body,
  ].join("\n");
};

const readAddedPatch = Effect.fnUntraced(function* (root: string, filePath: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const full = path.join(root, filePath);
  const info = yield* fs.stat(full).pipe(Effect.option);
  if (Option.isNone(info) || info.value.type !== "File") return Option.none<string>();
  if (Number(info.value.size) > maxVerifierDiffChars) return Option.none<string>();
  const content = yield* fs.readFileString(full).pipe(Effect.option);
  if (Option.isNone(content) || content.value.includes("\0")) return Option.none<string>();
  return Option.some(formatAddedFilePatch(filePath, content.value));
});

const untrackedPatches = Effect.fnUntraced(function* (
  root: string,
  paths: ReadonlyArray<string>,
  budget: number,
) {
  if (budget <= 0 || paths.length === 0) return "";
  const rendered = yield* Effect.forEach(paths, (filePath) => readAddedPatch(root, filePath), {
    concurrency: 1,
  });
  return Arr.getSomes(rendered).join("\n");
});

const listed = (title: string, items: ReadonlyArray<string>) =>
  items.length === 0
    ? []
    : [
        `${title}:`,
        ...items.slice(0, maxListedFiles).map((item) => `- ${item}`),
        ...(items.length > maxListedFiles
          ? [`- ... and ${items.length - maxListedFiles} more`]
          : []),
      ];

/**
 * The Goal task worktree's changed files, boundary comparison, and bounded unified diff against the
 * Goal branch commit it holds (`refs/heads/ctx/goal/<goalInstanceId>`): what other Goal tasks put on the
 * branch since is not this Goal task's change. Returns `""` when the Goal branch ref does not exist
 * (sequential mode or non-git folders).
 */
export const goalTaskChangesTextAt = Effect.fn("GoalTaskChanges.textAt")(function* (
  root: string,
  goalInstanceId: string,
  boundaries: ReadonlyArray<string> | undefined,
) {
  const path = yield* Path.Path;
  const base = `refs/heads/${goalBranchName(goalInstanceId)}`;
  const git = (args: ReadonlyArray<string>, maxBuffer?: number) =>
    runProcess(
      maxBuffer === undefined
        ? { command: "git", args: ["-C", root, ...args] }
        : { command: "git", args: ["-C", root, ...args], maxBuffer },
    );

  const hasBase = yield* git(["rev-parse", "--verify", "--quiet", base]).pipe(
    Effect.as(true),
    Effect.orElseSucceed(() => false),
  );
  if (!hasBase) return "";

  const trackedStdout = yield* git([
    "diff",
    "--name-status",
    "-z",
    "--no-renames",
    "--relative",
    "--merge-base",
    base,
  ]).pipe(Effect.map(({ stdout }) => stdout));
  const tracked = parseNameStatus(trackedStdout);
  const trackedPaths = HashSet.fromIterable(Iterable.map(tracked, (entry) => entry.path));
  const untrackedStdout = yield* git(["ls-files", "-z", "--others", "--exclude-standard"]).pipe(
    Effect.map(({ stdout }) => stdout),
  );
  const untracked: ReadonlyArray<ChangedEntry> = nulSeparated(untrackedStdout).flatMap((filePath) =>
    HashSet.has(trackedPaths, filePath) ? [] : [{ status: "A", path: filePath, tracked: false }],
  );
  const entries = [...tracked, ...untracked];
  if (entries.length === 0)
    return "Changes against Goal branch: none (no files differ from the Goal branch).";

  const outside =
    boundaries !== undefined && boundaries.length > 0
      ? entries.flatMap((entry) =>
          overlappingBoundaries({ boundaries: [entry.path] }, { boundaries }).length === 0
            ? [entry.path]
            : [],
        )
      : [];

  const isLockfile = (filePath: string) => HashSet.has(lockfileNames, path.basename(filePath));
  const omittedLockfiles = entries.flatMap((entry) => (isLockfile(entry.path) ? [entry.path] : []));
  const trackedDiffPaths = tracked.flatMap((entry) => (isLockfile(entry.path) ? [] : [entry.path]));
  const untrackedDiffPaths = untracked.flatMap((entry) =>
    isLockfile(entry.path) ? [] : [entry.path],
  );

  const trackedDiff =
    trackedDiffPaths.length === 0
      ? Option.some("")
      : yield* git(
          [
            "diff",
            "--no-ext-diff",
            "--no-textconv",
            "--no-color",
            "--unified=3",
            "--relative",
            "--merge-base",
            base,
            ...(trackedDiffPaths.length <= maxPathspecEntries ? ["--", ...trackedDiffPaths] : []),
          ],
          diffMaxBuffer,
        ).pipe(
          Effect.map(({ stdout }) => Option.some(stdout.trimEnd())),
          Effect.orElseSucceed(() => Option.none<string>()),
        );

  const diffSection = yield* Option.match(trackedDiff, {
    onNone: () => Effect.succeed(tooLargeNotice),
    onSome: (patch) =>
      Effect.map(
        untrackedPatches(root, untrackedDiffPaths, maxVerifierDiffChars - patch.length),
        (added) => {
          const combined = [patch, added].filter((part) => part !== "").join("\n");
          return combined === "" ? "" : truncateDiff(combined, maxVerifierDiffChars);
        },
      ),
  });

  return [
    listed(
      "Changed files against Goal branch",
      entries.map((entry) => `${entry.status} ${entry.path}`),
    ).join("\n"),
    listed("Changed files outside Expected files", outside).join("\n"),
    omittedLockfiles.length === 0 ? "" : `Lockfile patches omitted: ${omittedLockfiles.join(", ")}`,
    diffSection === "" ? "" : `Diff against Goal branch:\n${diffSection}`,
  ]
    .filter((part) => part !== "")
    .join("\n\n");
});
