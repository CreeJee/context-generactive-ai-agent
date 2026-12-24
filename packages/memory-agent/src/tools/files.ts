import * as Num from "effect/Number";
import { Cause } from "effect";
import { HashSet } from "effect";
import { isTruthy } from "../truthy.ts";
import { path as platformPath, posix } from "../runtime/synchronous-path.ts";
const { join } = platformPath;
import {
  Array as Arr,
  HashMap,
  Option,
  Ref,
  Context,
  Effect,
  Fiber,
  FileSystem,
  Result,
  Layer,
  Schema,
} from "effect";
import { Digest, SecureRandom } from "effect/crypto";
import { keyedSerialLimit } from "../concurrency/keyed-limit.ts";
import { gitGrepFilesEffect } from "../files/git-grep.ts";
import {
  listProjectFilesEffect,
  createSnapshots,
  walkLimit,
  type Snapshot,
} from "../files/listing.ts";
import { resolveReadPath, resolveRootPath, type ToolRoots } from "../files/path-policy.ts";
import { PathRejected, resolveProjectPath, type WithToolScope } from "../files/paths.ts";
import { decodeSearchCursor, encodeSearchCursor, searchTextFilesEffect } from "../files/search.ts";
import {
  createTextFileEffect,
  deleteTextFileEffect,
  createTextPageReader,
  readFileBytesEffect,
  readTextFileEffect,
  replaceTextFileEffect,
  TextFileRejected,
  TextFileRejectedReason,
} from "../files/text.ts";
import type { Project } from "../projects/projects.ts";
import { SecretRedactor } from "../secrets/redactor.ts";
import { HiddenReplaceFailure, mentionsHidden, replaceKeepingHidden } from "../secrets/restore.ts";
import { optionalProperty } from "../optional-property.ts";
import { guardedChange, guardedEffect } from "./failure.ts";
import { runTool } from "./run-tool.ts";

export const fileToolNames = [
  "list_files",
  "search_files",
  "read_file",
  "write_file",
  "edit_file",
  "delete_file",
] as const;

const directoryField = Schema.optionalKey(
  Schema.String.annotate({
    description:
      'Directory to look in: relative to the project, or absolute inside it. Defaults to the project root (".").',
  }),
);
const filePathDescription = "File path: relative to the project, or absolute inside it.";
const globField = Schema.optionalKey(
  Schema.String.annotate({
    description: 'Glob relative to the directory, like "**/*.ts" or "src/*.md".',
  }),
);
const sha256Field = Schema.String.annotate({
  description: "sha256 returned by the read that this change is based on.",
});

const listFilesInput = Schema.Struct({
  directory: directoryField,
  glob: globField,
  snapshot: Schema.optionalKey(
    Schema.String.annotate({ description: "snapshot from the previous page when paging." }),
  ),
  offset: Schema.optionalKey(
    Schema.Int.annotate({ description: "nextOffset from the previous page when paging." }),
  ),
});

const searchFilesInput = Schema.Struct({
  query: Schema.NonEmptyString.annotate({
    description: "Literal text to find (not a regular expression).",
  }),
  directory: Schema.optionalKey(
    Schema.String.annotate({
      description:
        'Directory to look in, or one file: relative to the project, or absolute inside it. Defaults to the project root (".").',
    }),
  ),
  glob: globField,
  caseSensitive: Schema.optionalKey(Schema.Boolean.annotate({ description: "Defaults to true." })),
  cursor: Schema.optionalKey(
    Schema.String.annotate({ description: "nextCursor from the previous page when paging." }),
  ),
});

const readFileInput = Schema.Struct({
  path: Schema.String.annotate({ description: filePathDescription }),
  startLine: Schema.optionalKey(Schema.Int.annotate({ description: "1-based. Defaults to 1." })),
  maxLines: Schema.optionalKey(
    Schema.Int.annotate({ description: "Lines per page, up to 2000. Defaults to 400." }),
  ),
});

export const writeFileInput = Schema.Struct({
  path: Schema.String.annotate({ description: filePathDescription }),
  content: Schema.String.annotate({ description: "The complete new file content." }),
  expectedSha256: Schema.optionalKey(
    sha256Field.annotate({
      description: "Required to replace an existing file: the sha256 from read_file.",
    }),
  ),
});

export const editFileInput = Schema.Struct({
  path: Schema.String.annotate({ description: filePathDescription }),
  oldText: Schema.NonEmptyString.annotate({
    description: "Exact text to replace, including indentation. Must occur exactly once.",
  }),
  newText: Schema.String.annotate({ description: "Replacement text." }),
  replaceAll: Schema.optionalKey(
    Schema.Boolean.annotate({ description: "Replace every occurrence instead of exactly one." }),
  ),
  expectedSha256: Schema.optionalKey(sha256Field),
});

export const deleteFileInput = Schema.Struct({
  path: Schema.String.annotate({ description: filePathDescription }),
  expectedSha256: sha256Field,
});

const listFiles = {
  name: "list_files",
  description:
    "List files in the project, recursively, honouring .gitignore in Git projects. Page with snapshot + nextOffset; a snapshot is a fixed view taken on the first page.",
  parameters: listFilesInput,
} as const;

const searchFiles = {
  name: "search_files",
  description:
    "Find literal text across project files and return matching lines with line numbers. Narrow with directory and glob. Page with nextCursor; skipped files are listed, so an empty result only covers the files actually searched.",
  parameters: searchFilesInput,
} as const;

const readFile = {
  name: "read_file",
  description:
    "Read a project text file by line range. Returns the exact content (line endings kept) and the file's sha256, which write_file, edit_file and delete_file use to avoid overwriting newer changes.",
  parameters: readFileInput,
} as const;

const writeFile = {
  name: "write_file",
  description:
    "Create a project file, or replace a whole existing file when expectedSha256 from read_file is given. Missing parent directories are created. Prefer edit_file for small changes.",
  parameters: writeFileInput,
} as const;

const editFile = {
  name: "edit_file",
  description:
    "Replace exact text in a project file. oldText must match once (or pass replaceAll). CRLF files accept oldText written with plain newlines.",
  parameters: editFileInput,
} as const;

const deleteFile = {
  name: "delete_file",
  description:
    "Delete one project file whose content still matches expectedSha256 from read_file. Directories are not deleted.",
  parameters: deleteFileInput,
} as const;

export const listPageSize = 500;

/** Characters of paths one list page holds, so long paths cannot crowd the model's context. */
export const listPageCharacters = 16_000;

/**
 * The paths of one list page from `start`: at most {@link listPageSize} and, counting each with its
 * JSON quotes and comma, {@link listPageCharacters}, but always one while any are left.
 */
export const listPage = (options: {
  readonly paths: readonly string[];
  readonly start: number;
}) => {
  const window = options.paths.slice(options.start, options.start + listPageSize);
  const fitting = Arr.takeWhile(
    Arr.scan(window, 0, (length, path) => length + path.length + 3).slice(1),
    (length) => length <= listPageCharacters,
  ).length;
  return window.slice(0, Math.max(1, fitting));
};

/** Search candidates kept per snapshot and query, so later pages do not ask Git again. */
const candidateCacheSize = 32;

/** The file's new text when `find` occurs once, or more than once with `replaceAll`. */
const replaced = (edit: {
  readonly path: string;
  readonly current: string;
  readonly find: string;
  readonly replacement: string;
  readonly replaceAll: boolean;
}) =>
  Effect.succeed(edit.current.split(edit.find).length - 1).pipe(
    Effect.filterOrFail(
      (occurrences) => occurrences > 0,
      () =>
        new Cause.UnknownError(
          new Error(`no_match: ${edit.path}. oldText does not occur; read the file again.`),
        ),
    ),
    Effect.filterOrFail(
      (occurrences) => occurrences <= 1 || edit.replaceAll,
      (occurrences) =>
        new Cause.UnknownError(
          new Error(
            `ambiguous_match: ${edit.path}. oldText occurs ${occurrences} times; add surrounding lines or pass replaceAll.`,
          ),
        ),
    ),
    Effect.map((occurrences) => ({
      text: edit.current.replaceAll(edit.find, () => edit.replacement),
      replacements: occurrences,
    })),
  );

const make = Effect.gen(function* () {
  const redactor = yield* SecretRedactor;
  const snapshots = yield* createSnapshots();
  const platform = yield* Effect.context<
    FileSystem.FileSystem | SecureRandom.SecureRandom | Digest.Digest
  >();
  const unexpired = <E, R>(lookup: Effect.Effect<Snapshot | undefined, E, R>, expired: string) =>
    Effect.flatMap(lookup, (found) =>
      Effect.fromOption(
        Option.liftPredicate(found, isTruthy),
        () => new Cause.UnknownError(new Error(expired)),
      ),
    );

  /**
   * The file's new text when the model's change mentions a hidden value. The model reads files
   * with secrets replaced by placeholders, so it writes against that view; the values the
   * placeholders stand for are put back here and never pass through the model.
   */
  const keepingHidden = Effect.fnUntraced(function* (options: {
    readonly path: string;
    readonly current: string;
    readonly find: string | null;
    readonly replacement: string;
    readonly replaceAll: boolean;
  }) {
    const view = yield* redactor.redactView(options.current);
    const replaced = replaceKeepingHidden({
      view,
      // Replacing the whole file replaces every placeholder the model read.
      find: options.find ?? view.text,
      replacement: options.replacement,
      replaceAll: options.replaceAll,
    });
    return yield* Effect.mapError(
      Effect.fromResult(replaced),
      (failure) =>
        new Cause.UnknownError(
          new Error(
            HiddenReplaceFailure.$match(failure, {
              no_match: () =>
                `no_match: ${options.path}. oldText does not occur; read the file again.`,
              ambiguous: ({ occurrences }) =>
                `ambiguous_match: ${options.path}. oldText occurs ${occurrences} times; add surrounding lines or pass replaceAll.`,
              cuts_hidden: () =>
                `hidden_value_split: ${options.path}. oldText starts or ends inside a [redacted:…] placeholder; include the whole placeholder.`,
            }),
          ),
        ),
    );
  });
  type Candidates = HashSet.HashSet<string> | null;
  /** Oldest first. */
  const candidateCache = yield* Ref.make<ReadonlyArray<readonly [string, Candidates]>>([]);
  const readPage = yield* createTextPageReader;
  // A step's calls run together, so two edits of one file would each start from the same text: one
  // was refused as `changed`, or was lost when both got past the check before the swap.
  const oneAtATime = yield* keyedSerialLimit();
  // A folder may take `App.ts` and `app.ts` for one file, so both wait on the same turn.
  const oneChangeAtATime = <A, E, R>(absolute: string, change: Effect.Effect<A, E, R>) =>
    oneAtATime(absolute.normalize("NFC").toLowerCase(), change);

  /** Keeps `candidates` under `key`, dropping the oldest entries past the cache's size. */
  const remember = (key: string, candidates: Candidates) =>
    Ref.update(candidateCache, (cached) =>
      [...cached.filter(([known]) => known !== key), [key, candidates] as const].slice(
        -candidateCacheSize,
      ),
    );

  /**
   * In a Git work tree, the files that can match at all; null means search every file. The first
   * page starts `git grep` together with the listing and owns its Fiber as `started`.
   */
  const candidatesFor = (
    view: Snapshot,
    query: string,
    caseSensitive: boolean,
    started: Option.Option<Fiber.Fiber<Candidates>>,
  ): Effect.Effect<Candidates> => {
    const key = `${view.id}\u0000${caseSensitive}\u0000${query}`;
    return view.source === "git"
      ? Effect.flatMap(Ref.get(candidateCache), (cached) =>
          Option.match(
            Arr.findFirst(cached, ([known]) => known === key),
            {
              onSome: ([, candidates]) => Effect.succeed(candidates),
              onNone: () =>
                Option.match(started, {
                  onNone: () =>
                    gitGrepFilesEffect({
                      root: view.root,
                      directory: view.directory,
                      query,
                      caseSensitive,
                      limit: walkLimit,
                    }),
                  onSome: Fiber.join,
                }).pipe(Effect.tap((candidates) => remember(key, candidates))),
            },
          ),
        )
      : Effect.as(
          Option.match(started, { onNone: () => Effect.void, onSome: Fiber.interrupt }),
          null,
        );
  };

  /** A view of the files below `directory`, a path already resolved in `root`. */
  const directorySnapshot = Effect.fn("FileTools.snapshot")(function* (
    root: string,
    directory: string,
    glob: string | undefined,
  ) {
    return yield* snapshots.add(
      root,
      directory,
      glob,
      yield* listProjectFilesEffect(root, directory, glob),
    );
  });
  /** A view of one file. It is searched whether or not Git ignores it: the call named it. */
  const fileSnapshot = (root: string, path: string) =>
    snapshots.add(root, path, undefined, {
      paths: [path],
      source: "walk",
      excluded: 0,
      truncated: false,
    });
  /** Where a search looks: below a directory, or in the one file its path names. */
  const searchPlace = (roots: ToolRoots, path: string) =>
    resolveRootPath(roots, path, "directory").pipe(
      Effect.catchTag("PathRejected", (rejection) =>
        rejection.reason === "not_directory"
          ? resolveRootPath(roots, path, "file")
          : Effect.fail(rejection),
      ),
    );
  /** A listing taken earlier, for a later page; its path was already reported. */
  const earlierSnapshot = (id: string, root: string) =>
    Effect.map(snapshots.get(id, root), (view) => ({ view, mappedNote: Option.none<string>() }));
  /** The note a result carries when its path was read in a card's worktree instead. */
  const pathMapped = (note: Option.Option<string>) =>
    optionalProperty("pathMapped", Option.getOrUndefined(note));

  /** The file tools' calls in the run's root, each failing with what the model reads. */
  const callsFor = ({ root, toolScope }: ToolRoots) => ({
    listFiles: ({ directory, glob, snapshot, offset }: typeof listFilesInput.Type) =>
      guardedEffect(
        directory ?? ".",
        Effect.gen(function* () {
          const taken = yield* Option.match(Option.liftPredicate(snapshot, isTruthy), {
            onNone: () =>
              Effect.flatMap(
                resolveRootPath({ root, toolScope }, directory ?? ".", "directory"),
                ({ relative, mappedNote }) =>
                  Effect.map(directorySnapshot(root, relative, glob), (view) => ({
                    view,
                    mappedNote,
                  })),
              ),
            onSome: (id) => earlierSnapshot(id, root),
          });
          const view = yield* unexpired(
            Effect.succeed(taken.view),
            "snapshot_expired: start again without snapshot and offset.",
          );
          const start = Math.max(0, offset ?? 0);
          const paths = listPage({ paths: view.paths, start });
          const next = start + paths.length;
          return {
            snapshot: view.id,
            directory: view.directory,
            ...pathMapped(taken.mappedNote),
            glob: view.glob ?? null,
            source: view.source,
            total: view.paths.length,
            excludedCredentialFiles: view.excluded,
            truncated: view.truncated,
            paths,
            nextOffset: next < view.paths.length ? next : null,
          };
        }).pipe(Effect.provideContext(platform)),
      ),

    searchFiles: ({
      query,
      directory,
      glob,
      caseSensitive = true,
      cursor,
    }: typeof searchFilesInput.Type) =>
      guardedEffect(
        directory ?? ".",
        Effect.gen(function* () {
          // A cursor continues only the search that made it.
          const given = Option.liftPredicate(cursor, isTruthy);
          const position = yield* Effect.succeed(
            Option.flatMapNullishOr(given, decodeSearchCursor),
          ).pipe(
            Effect.filterOrFail(
              (decoded) =>
                Option.isNone(given) ||
                Option.exists(
                  decoded,
                  (at) => at.query === query && at.caseSensitive === caseSensitive,
                ),
              () =>
                new Cause.UnknownError(
                  new Error(
                    "invalid_cursor: pass the same query and caseSensitive as the first page.",
                  ),
                ),
            ),
          );
          const firstPage = Effect.gen(function* () {
            const { relative, stats, mappedNote } = yield* searchPlace(
              { root, toolScope },
              directory ?? ".",
            );
            if (stats?.type === "File")
              return {
                view: yield* fileSnapshot(root, relative),
                mappedNote,
                started: Option.none<Fiber.Fiber<Candidates>>(),
              };
            // Git looks for candidate files while the listing is being taken.
            const started = yield* Effect.forkChild(
              gitGrepFilesEffect({
                root,
                directory: relative,
                query,
                caseSensitive,
                limit: walkLimit,
              }),
            );
            return {
              view: yield* directorySnapshot(root, relative, glob),
              mappedNote,
              started: Option.some<Fiber.Fiber<Candidates>>(started),
            };
          });
          const taken = yield* Option.match(position, {
            onSome: (at) =>
              Effect.map(earlierSnapshot(at.snapshot, root), (earlier) => ({
                ...earlier,
                started: Option.none<Fiber.Fiber<Candidates>>(),
              })),
            onNone: () => firstPage,
          });
          const view = yield* unexpired(
            Effect.succeed(taken.view),
            "snapshot_expired: start the search again without cursor.",
          );

          // Each directory is checked once per page (no links, still inside the project); the file
          // itself is checked on the opened handle, so thousands of files do not mean thousands of
          // synchronous path walks.
          const directories = yield* Ref.make(
            HashMap.empty<string, Result.Result<void, PathRejected>>(),
          );
          const candidates = yield* candidatesFor(view, query, caseSensitive, taken.started);
          const page = yield* searchTextFilesEffect({
            paths: view.paths,
            readBytes: Effect.fnUntraced(function* (path: string) {
              const directory = posix.dirname(path);
              const checked = yield* Option.match(
                HashMap.get(yield* Ref.get(directories), directory),
                {
                  onSome: (known) => Effect.succeed(known),
                  onNone: () =>
                    resolveProjectPath(root, directory, "directory").pipe(
                      Effect.as<Result.Result<void, PathRejected>>(Result.succeed(undefined)),
                      Effect.catchTag("PathRejected", (error) =>
                        Effect.succeed<Result.Result<void, PathRejected>>(Result.fail(error)),
                      ),
                      Effect.tap((result) =>
                        Ref.update(directories, HashMap.set(directory, result)),
                      ),
                    ),
                },
              );
              yield* Result.match(checked, {
                onSuccess: Effect.succeed,
                onFailure: (rejection) =>
                  Effect.fail(PathRejected.make({ path, reason: rejection.reason })),
              });
              return (yield* readFileBytesEffect({
                absolute: join(root, path),
                path,
                checkLeaf: true,
              })).bytes;
            }),
            readPage: Effect.fnUntraced(function* (path: string, startLine: number) {
              const resolved = yield* resolveProjectPath(root, path, "file");
              return yield* readPage({
                absolute: resolved.absolute,
                path,
                startLine,
                maxLines: 2000,
                checkLeaf: true,
              });
            }),
            query,
            caseSensitive,
            start: Option.getOrElse(position, () => ({ file: 0, line: 0 })),
            candidates,
          });
          return {
            ...pathMapped(taken.mappedNote),
            filesInView: view.paths.length,
            matches: page.matches,
            skipped: page.skipped,
            nextCursor: Option.getOrNull(
              Option.map(Option.fromNullishOr(page.next), (next) =>
                encodeSearchCursor({ snapshot: view.id, query, caseSensitive, ...next }),
              ),
            ),
            complete: page.next === null && page.skipped.length === 0,
          };
        }).pipe(Effect.provideContext(platform)),
      ),

    readFile: ({ path, startLine, maxLines }: typeof readFileInput.Type) =>
      guardedEffect(
        path,
        Effect.gen(function* () {
          const resolved = yield* resolveReadPath({ root, toolScope }, path, "file");
          const lines = Num.clamp(maxLines ?? 400, { minimum: 1, maximum: 2000 });
          return {
            path: resolved.relative,
            ...pathMapped(resolved.mappedNote),
            ...(yield* readPage({
              absolute: resolved.absolute,
              path: resolved.relative,
              startLine: startLine ?? 1,
              maxLines: lines,
              checkLeaf: true,
            })),
          };
        }).pipe(Effect.provideContext(platform)),
      ),

    writeFile: ({ path: given, content, expectedSha256 }: typeof writeFileInput.Type) =>
      guardedChange(
        given,
        Effect.gen(function* () {
          const resolved = yield* resolveRootPath({ root, toolScope }, given, "new-or-file");
          const path = resolved.relative;
          const mapped = pathMapped(resolved.mappedNote);
          const create = Effect.map(
            createTextFileEffect({ absolute: resolved.absolute, path: path, text: content }),
            (created) => ({ path, ...mapped, created: true, ...created }),
          );
          const replace = (expected: string) =>
            Effect.gen(function* () {
              yield* Effect.fromOption(Option.fromNullishOr(resolved.stats), () =>
                PathRejected.make({ path, reason: "not_found" }),
              );
              // The values hidden behind placeholders the model wrote are put back.
              const restored = readTextFileEffect({
                absolute: resolved.absolute,
                path: path,
              }).pipe(
                Effect.filterOrFail(
                  (file) => file.sha256 === expected,
                  () =>
                    TextFileRejected.make({
                      path,
                      reason: TextFileRejectedReason.cases.changed.make({}),
                    }),
                ),
                Effect.flatMap((file) =>
                  keepingHidden({
                    path,
                    current: file.text,
                    find: null,
                    replacement: content,
                    replaceAll: false,
                  }),
                ),
                Effect.map((edited) => edited.text),
              );
              const text = yield* mentionsHidden(content) ? restored : Effect.succeed(content);
              const replaced = yield* replaceTextFileEffect({
                absolute: resolved.absolute,
                path: path,
                expectedSha256: expected,
                text,
              });
              return { path, ...mapped, created: false, ...replaced };
            });
          return yield* oneChangeAtATime(
            resolved.absolute,
            Option.match(Option.fromNullishOr(expectedSha256), {
              onNone: () => create,
              onSome: replace,
            }),
          );
        }).pipe(Effect.provideContext(platform)),
      ),

    editFile: ({
      path: given,
      oldText,
      newText,
      replaceAll = false,
      expectedSha256,
    }: typeof editFileInput.Type) =>
      guardedChange(
        given,
        Effect.gen(function* () {
          const resolved = yield* resolveRootPath({ root, toolScope }, given, "file");
          const path = resolved.relative;
          const changeOnce = Effect.gen(function* () {
            const file = yield* readTextFileEffect({
              absolute: resolved.absolute,
              path: path,
            }).pipe(
              Effect.filterOrFail(
                (read) => expectedSha256 === undefined || expectedSha256 === read.sha256,
                () =>
                  TextFileRejected.make({
                    path,
                    reason: TextFileRejectedReason.cases.changed.make({}),
                  }),
              ),
            );
            const crlf = file.text.includes("\r\n") && !oldText.includes("\r\n");
            const find = crlf ? oldText.replaceAll("\n", "\r\n") : oldText;
            const replacement = crlf ? newText.replaceAll("\n", "\r\n") : newText;
            const edit = { path, current: file.text, find, replacement, replaceAll };
            const edited = yield* mentionsHidden(oldText) ? keepingHidden(edit) : replaced(edit);
            const written = yield* replaceTextFileEffect({
              absolute: resolved.absolute,
              path: path,
              expectedSha256: file.sha256,
              text: edited.text,
            });
            return {
              path,
              ...pathMapped(resolved.mappedNote),
              replacements: edited.replacements,
              ...written,
            };
          });
          return yield* oneChangeAtATime(resolved.absolute, changeOnce);
        }).pipe(Effect.provideContext(platform)),
      ),

    deleteFile: ({ path: given, expectedSha256 }: typeof deleteFileInput.Type) =>
      guardedChange(
        given,
        Effect.gen(function* () {
          const resolved = yield* resolveRootPath({ root, toolScope }, given, "file");
          const path = resolved.relative;
          const removed = yield* oneChangeAtATime(
            resolved.absolute,
            deleteTextFileEffect({
              absolute: resolved.absolute,
              path: path,
              expectedSha256: expectedSha256,
            }),
          );
          return { path, ...pathMapped(resolved.mappedNote), deleted: true, ...removed };
        }).pipe(Effect.provideContext(platform)),
      ),
  });

  return {
    /**
     * The file tools' calls in a run's root, for another tool given a path in the project: the
     * outside tools run such a call as the file tool would, with the same rules.
     */
    callsFor,

    /**
     * File tools for one project (R04). Reads, searches, creation, edits and deletion inside the
     * project run without approval; `.git`, links and credential files are refused. A path is
     * relative to the project or absolute inside it (`path-policy.ts`). They run on
     * the loop's fiber, so their spans join the run's trace.
     */
    toolsFor: (project: WithToolScope<Project>) => {
      const calls = callsFor(project);
      return [
        runTool({ ...listFiles, handler: calls.listFiles }),
        runTool({ ...searchFiles, handler: calls.searchFiles }),
        runTool({ ...readFile, handler: calls.readFile }),
        runTool({ ...writeFile, handler: calls.writeFile }),
        runTool({ ...editFile, handler: calls.editFile }),
        runTool({ ...deleteFile, lazy: true, handler: calls.deleteFile }),
      ];
    },
  };
});

/** Project file tools. Keeps recent listing snapshots so paging stays consistent across requests. */
export class FileTools extends Context.Service<FileTools, Effect.Success<typeof make>>()(
  "memory-agent/tools/files/FileTools",
) {
  static readonly layer = Layer.effect(FileTools, make).pipe(Layer.provide(SecretRedactor.layer));
}
