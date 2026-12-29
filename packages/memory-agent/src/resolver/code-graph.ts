import { Array as Arr, Effect, HashMap, HashSet, Match, Option, Order, Schema } from "effect";
import type { Declaration, ModuleExportName, Program } from "oxc-parser";
import { CodeParserUnavailable } from "../code/written-strings.ts";
import { goalBranchName } from "../kanban/worktree.ts";
import { requireRuntime } from "../runtime/resources.ts";
import { nulSeparated, runProcess } from "../runtime/run-process.ts";
import { posix } from "../runtime/synchronous-path.ts";
import type { CodeGraph, CodeModule, ExportSymbol } from "./contracts.ts";

/**
 * The Goal-HEAD 코드그래프 (see README.md): read with read-only git commands from the Goal HEAD
 * commit of `ctx/goal/<goalInstanceId>` when that branch exists, else from the project's HEAD.
 * It does not use the CodeGraph MCP index.
 */

/** What import specifiers resolve against: the commit's file paths and its workspace packages. */
export interface ModuleResolution {
  readonly files: HashSet.HashSet<string>;
  /** Workspace package name → its repository-relative directory ("" for the root). */
  readonly packages: HashMap.HashMap<string, string>;
}

export interface CodeGraphOptions {
  /** Leave out test files (`*.test.ts`, `*.spec.ts`, `__tests__/`). Defaults to true. */
  readonly excludeTests?: boolean;
}

/** git could not list or show the commit the code graph is read from. */
export class CodeGraphReadFailed extends Schema.TaggedError<
  CodeGraphReadFailed,
  { readonly brand: unique symbol }
>()("CodeGraphReadFailed", { step: Schema.Literals(["head", "list", "show"]) }) {}

const sourceFile = /\.tsx?$/;
const testFile = /(^|\/)__tests__\/|\.(test|spec)\.tsx?$/;
const excludedFolder = /(^|\/)(node_modules|dist)\//;

const isCodeFile = (file: string, options: CodeGraphOptions) =>
  sourceFile.test(file) &&
  !excludedFolder.test(file) &&
  !((options.excludeTests ?? true) && testFile.test(file));

const candidatesOf = (base: string) => {
  const stem = base.replace(/\.(m|c)?jsx?$/, "");
  return [
    base,
    `${stem}.ts`,
    `${stem}.tsx`,
    posix.join(base, "index.ts"),
    posix.join(base, "index.tsx"),
    posix.join(base, "src/index.ts"),
    posix.join(base, "src/index.tsx"),
  ];
};

/** The workspace package a bare specifier names, longest name first, with the rest of the path. */
const packageTarget = (specifier: string, resolution: ModuleResolution) =>
  resolution.packages.pipe(
    Arr.fromIterable,
    (entries) =>
      entries.toSorted(
        Order.mapInput(
          Order.flip(Order.Number),
          ([name]: readonly [string, string]) => name.length,
        ),
      ),
    Arr.findFirst(([name]) => specifier === name || specifier.startsWith(`${name}/`)),
    Option.map(([name, directory]) => posix.join(directory || ".", specifier.slice(name.length))),
  );

/** The repository-relative file an import specifier names; none for an outside package. */
const resolveSpecifier = (
  from: string,
  specifier: string,
  resolution: ModuleResolution,
): Option.Option<string> =>
  (specifier.startsWith(".")
    ? Option.some(posix.normalize(posix.join(posix.dirname(from), specifier)))
    : packageTarget(specifier, resolution)
  ).pipe(
    Option.flatMap((base) =>
      Arr.findFirst(candidatesOf(base), (candidate) => HashSet.has(resolution.files, candidate)),
    ),
  );

const exportedName = (name: ModuleExportName) =>
  Match.value(name).pipe(
    Match.when({ type: "Literal" }, ({ value }) => value),
    Match.orElse(({ name: identifier }) => identifier),
  );

const typeDeclarations = HashSet.make("TSTypeAliasDeclaration", "TSInterfaceDeclaration");

const declarationSymbols = (declaration: Declaration): ReadonlyArray<ExportSymbol> => {
  const kind = HashSet.has(typeDeclarations, declaration.type) ? "type" : "value";
  const names =
    declaration.type === "VariableDeclaration"
      ? declaration.declarations.flatMap(({ id }) => (id.type === "Identifier" ? [id.name] : []))
      : declaration.id === null || declaration.id.type === "TSQualifiedName"
        ? []
        : [declaration.id.type === "Literal" ? declaration.id.value : declaration.id.name];
  return names.map((name) => ({ name, kind }));
};

interface Found {
  readonly imports: ReadonlyArray<string>;
  readonly reexports: ReadonlyArray<string>;
  readonly exports: ReadonlyArray<ExportSymbol>;
}

const none: Found = { imports: [], reexports: [], exports: [] };

const foundIn = (program: Program): ReadonlyArray<Found> =>
  program.body.map((statement) =>
    Match.value(statement).pipe(
      Match.when({ type: "ImportDeclaration" }, ({ source }): Found => ({
        ...none,
        imports: [source.value],
      })),
      Match.when({ type: "ExportAllDeclaration" }, ({ source, exported, exportKind }): Found => ({
        ...none,
        reexports: [source.value],
        exports:
          exported === null
            ? []
            : [{ name: exportedName(exported), kind: exportKind === "type" ? "type" : "value" }],
      })),
      Match.when(
        { type: "ExportNamedDeclaration" },
        ({ source, declaration, specifiers, exportKind }): Found => ({
          ...none,
          reexports: source === null ? [] : [source.value],
          exports: [
            ...(declaration === null ? [] : declarationSymbols(declaration)),
            ...specifiers.map((specifier): ExportSymbol => ({
              name: exportedName(specifier.exported),
              kind: exportKind === "type" || specifier.exportKind === "type" ? "type" : "value",
            })),
          ],
        }),
      ),
      Match.when({ type: "ExportDefaultDeclaration" }, ({ declaration }): Found => ({
        ...none,
        exports: [
          {
            name: "default",
            kind:
              declaration.type === "TSInterfaceDeclaration"
                ? ("type" as const)
                : ("value" as const),
          },
        ],
      })),
      Match.orElse(() => none),
    ),
  );

const lineCount = (source: string) =>
  source.length === 0 ? 0 : source.split("\n").length - (source.endsWith("\n") ? 1 : 0);

/**
 * One file's module from its path and source, with its imports resolved against `resolution`.
 * A file that does not fully parse gives what the parser could read.
 */
const codeModuleOf = Effect.fn("CodeGraph.codeModuleOf")(function* (
  file: string,
  source: string,
  resolution: ModuleResolution,
) {
  const { parseSync } = yield* requireRuntime("oxc-parser").pipe(
    Effect.mapError(() => CodeParserUnavailable.make({})),
  );
  const parsed = parseSync(file, source, { sourceType: "module" });
  const found = foundIn(parsed.program);
  const resolved = (specifiers: ReadonlyArray<string>) =>
    Arr.dedupe(
      specifiers.flatMap((specifier) =>
        Option.toArray(resolveSpecifier(file, specifier, resolution)),
      ),
    );
  return {
    path: file,
    imports: resolved(found.flatMap(({ imports }) => imports)),
    reexports: resolved(found.flatMap(({ reexports }) => reexports)),
    exports: Arr.dedupeWith(
      found.flatMap(({ exports }) => exports),
      (left, right) => left.name === right.name && left.kind === right.kind,
    ),
    lines: lineCount(source),
  } satisfies CodeModule;
});

const git = (projectRoot: string, args: ReadonlyArray<string>) =>
  runProcess({
    command: "git",
    args: ["-C", projectRoot, ...args],
    maxBuffer: 256 * 1024 * 1024,
  }).pipe(Effect.map(({ stdout }) => stdout));

const noResolution: ModuleResolution = { files: HashSet.empty(), packages: HashMap.empty() };

/** The names a file exports, from its path and source. */
export const exportedNames = Effect.fn("CodeGraph.exportedNames")(function* (
  file: string,
  source: string,
) {
  const { exports } = yield* codeModuleOf(file, source, noResolution);
  return exports.map(({ name }) => name);
});

/**
 * What the code files changed in the checkout at `root` exported before they changed, read at the
 * commit the checkout left `branch` at. A name in here is not the change's own, even when the
 * change moved it to another file.
 */
export const exportedNamesBefore = Effect.fn("CodeGraph.exportedNamesBefore")(function* (
  root: string,
  branch: string,
) {
  const commit = yield* git(root, ["merge-base", "HEAD", `refs/heads/${branch}`]).pipe(
    Effect.mapBoth({
      onSuccess: (out) => out.trim(),
      onFailure: () => CodeGraphReadFailed.make({ step: "head" }),
    }),
  );
  // Every changed file the commit has: all but the added ones.
  const listed = yield* git(root, [
    "diff",
    "--name-only",
    "-z",
    "--relative",
    "--no-renames",
    "--diff-filter=a",
    commit,
  ]).pipe(Effect.mapError(() => CodeGraphReadFailed.make({ step: "list" })));
  const names = yield* Effect.forEach(
    nulSeparated(listed).filter((file) => isCodeFile(file, { excludeTests: false })),
    (file) =>
      git(root, ["show", `${commit}:./${file}`]).pipe(
        Effect.mapError(() => CodeGraphReadFailed.make({ step: "show" })),
        Effect.flatMap((source) => exportedNames(file, source)),
      ),
    { concurrency: 16 },
  );
  return HashSet.fromIterable(names.flat());
});

/** The commit to read: the Goal HEAD when the Goal branch exists, else the project's HEAD. */
const codeGraphCommit = Effect.fn("CodeGraph.commit")(function* (
  projectRoot: string,
  goalInstanceId: Option.Option<string>,
) {
  const goalHead = yield* Option.match(goalInstanceId, {
    onNone: () => Effect.succeedNone,
    onSome: (goal) =>
      git(projectRoot, [
        "rev-parse",
        "--verify",
        "--quiet",
        `refs/heads/${goalBranchName(goal)}`,
      ]).pipe(
        Effect.map((out) => Option.some(out.trim())),
        Effect.orElseSucceed(() => Option.none<string>()),
      ),
  });
  return yield* Option.match(goalHead, {
    onSome: Effect.succeed,
    onNone: () =>
      git(projectRoot, ["rev-parse", "--verify", "HEAD"]).pipe(
        Effect.mapBoth({
          onSuccess: (out) => out.trim(),
          onFailure: () => CodeGraphReadFailed.make({ step: "head" }),
        }),
      ),
  });
});

const PackageName = Schema.fromJsonString(Schema.Struct({ name: Schema.optional(Schema.String) }));
const packageNameOf = Schema.decodeUnknownOption(PackageName);

/**
 * The Goal-HEAD 코드그래프 of the repository `projectRoot` is in, with repository-relative paths.
 * `goalInstanceId` picks the Goal branch's commit when that branch exists.
 */
export const readCodeGraph = Effect.fn("CodeGraph.read")(function* (
  projectRoot: string,
  goalInstanceId: Option.Option<string>,
  options: CodeGraphOptions = {},
) {
  const commit = yield* codeGraphCommit(projectRoot, goalInstanceId);
  const listed = yield* git(projectRoot, [
    "ls-tree",
    "-r",
    "-z",
    "--full-tree",
    "--name-only",
    commit,
  ]).pipe(Effect.mapError(() => CodeGraphReadFailed.make({ step: "list" })));
  const all = nulSeparated(listed);
  const show = (file: string) =>
    git(projectRoot, ["show", `${commit}:${file}`]).pipe(
      Effect.mapError(() => CodeGraphReadFailed.make({ step: "show" })),
    );
  const manifests = yield* Effect.forEach(
    all.filter((file) => posix.basename(file) === "package.json" && !excludedFolder.test(file)),
    (file) =>
      Effect.map(show(file), (text) =>
        packageNameOf(text).pipe(
          Option.flatMap(({ name }) => Option.fromNullishOr(name)),
          Option.map(
            (name) => [name, posix.dirname(file) === "." ? "" : posix.dirname(file)] as const,
          ),
          Option.toArray,
        ),
      ),
    { concurrency: 16 },
  );
  const resolution: ModuleResolution = {
    files: HashSet.fromIterable(all),
    packages: HashMap.fromIterable(manifests.flat()),
  };
  const modules = yield* Effect.forEach(
    all.filter((file) => isCodeFile(file, options)),
    (file) => Effect.flatMap(show(file), (source) => codeModuleOf(file, source, resolution)),
    { concurrency: 16 },
  );
  return { modules } satisfies CodeGraph;
});
