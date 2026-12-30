/**
 * Blind declarations of the files a Goal changed, read in the Goal's `.goal` worktree: what the
 * wiki rule verification sees instead of the code. Two tiers: the worktree's own `tsc` emits `.d.ts`
 * files; a file it cannot give one for falls back to oxc-parser, which keeps the export statements'
 * signatures and JSDoc and cuts function bodies and value initializers. The JS TypeScript compiler
 * API is not used.
 */
import {
  Array as Arr,
  Effect,
  FileSystem,
  HashMap,
  HashSet,
  Iterable,
  Option,
  Order,
  Schema,
} from "effect";
import type { Comment, Program } from "oxc-parser";
import { CodeParserUnavailable } from "../code-execution/written-strings.ts";
import { requireRuntime } from "../runtime/resources.ts";
import { nulSeparated, runProcess } from "../runtime/run-process.ts";
import { path, posix } from "../runtime/synchronous-path.ts";
import { exportedNames, exportedNamesBefore, hasCheckedExports } from "./code-graph.ts";

/** One changed file's declaration text and the names it exports. */
export interface FileDeclaration {
  /** Repository-relative path, with `/` separators. */
  readonly path: string;
  readonly declaration: string;
  readonly exports: ReadonlyArray<string>;
  /** The exports the file names itself and no changed file had before the change. */
  readonly addedExports: ReadonlyArray<string>;
}

/** git could not list the files the worktree changed against the target branch. */
export class ChangedFilesUnreadable extends Schema.TaggedError<
  ChangedFilesUnreadable,
  { readonly brand: unique symbol }
>()("ChangedFilesUnreadable", { targetBranch: Schema.String }) {}

/** A `.d.ts` is declarations already, and tsc emits none for it. */
const isDeclarationSource = (file: string) => hasCheckedExports(file) && !/\.d\.tsx?$/.test(file);

/**
 * Added or modified source files of `HEAD` against `refs/heads/<targetBranch>`, tests left out. A
 * file that moved and changed counts as added, and so does one that was no such source before, as
 * a test the code takes; a source that only moved declares nothing new.
 */
export const changedSourceFiles = Effect.fn("Declarations.changedSourceFiles")(function* (
  toolRoot: string,
  targetBranch: string,
) {
  const diff = (args: ReadonlyArray<string>) =>
    runProcess({
      command: "git",
      args: [
        "-C",
        toolRoot,
        "diff",
        "--relative",
        "-z",
        ...args,
        `refs/heads/${targetBranch}...HEAD`,
      ],
      maxBuffer: 64 * 1024 * 1024,
    }).pipe(
      Effect.mapBoth({
        onSuccess: ({ stdout }) => nulSeparated(stdout),
        onFailure: () => ChangedFilesUnreadable.make({ targetBranch }),
      }),
    );
  const changed = yield* diff(["--name-only", "--no-renames", "--diff-filter=AM"]);
  // For each moved file a status, its old path and its new one.
  const moved = yield* diff(["--name-status", "--find-renames=100%", "--diff-filter=R"]);
  const onlyMoved = HashSet.fromIterable(
    Iterable.flatMap(Iterable.chunksOf(moved, 3), ([, before, after]) =>
      before !== undefined && after !== undefined && isDeclarationSource(before) ? [after] : [],
    ),
  );
  return changed.filter((file) => isDeclarationSource(file) && !HashSet.has(onlyMoved, file));
});

/** Drops the `//# sourceMappingURL=` lines tsc writes into an emitted `.d.ts`. */
export const withoutSourceMap = (text: string) =>
  text
    .split("\n")
    .filter((line) => !line.trimStart().startsWith("//# sourceMappingURL="))
    .join("\n");

/** The nearest `tsconfig.json` at or above the file's folder, inside the worktree. */
const nearestTsconfig = Effect.fn("Declarations.nearestTsconfig")(function* (
  toolRoot: string,
  file: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const folders = posix
    .dirname(file)
    .split("/")
    .filter((part) => part !== "." && part.length > 0)
    .map((_, index, parts) => parts.slice(0, parts.length - index).join("/"))
    .concat([""]);
  const found = yield* Effect.findFirst(folders, (folder) =>
    fs.exists(path.join(toolRoot, folder, "tsconfig.json")).pipe(Effect.orElseSucceed(() => false)),
  );
  return found;
});

const declarationName = (file: string) => file.replace(/\.tsx?$/, ".d.ts");

/** Tier 1: `.d.ts` texts of one tsconfig project's files, by repository path. */
const tscDeclarations = Effect.fn("Declarations.tsc")(function* (
  toolRoot: string,
  tsc: string,
  tsconfigFolder: string,
  files: ReadonlyArray<string>,
) {
  const fs = yield* FileSystem.FileSystem;
  const outDir = yield* fs.makeTempDirectoryScoped();
  yield* runProcess({
    command: tsc,
    args: [
      "-p",
      path.join(toolRoot, tsconfigFolder, "tsconfig.json"),
      "--noEmit",
      "false",
      "--declaration",
      "true",
      "--emitDeclarationOnly",
      "true",
      "--declarationMap",
      "false",
      "--rootDir",
      toolRoot,
      "--outDir",
      outDir,
    ],
    cwd: path.join(toolRoot, tsconfigFolder),
    maxBuffer: 64 * 1024 * 1024,
    timeout: 5 * 60 * 1000,
  }).pipe(Effect.ignore);
  // With --rootDir at the worktree root, each file's .d.ts sits at its own repository path.
  const found = yield* Effect.forEach(
    files,
    (file) =>
      fs.readFileString(path.join(outDir, declarationName(file))).pipe(
        Effect.map((text) => Option.some([file, withoutSourceMap(text)] as const)),
        Effect.orElseSucceed(() => Option.none<readonly [string, string]>()),
      ),
    { concurrency: 1 },
  );
  return Arr.getSomes(found);
}, Effect.scoped);

interface Span {
  readonly start: number;
  readonly end: number;
  readonly text: string;
}

const exportStatements = HashSet.make(
  "ExportNamedDeclaration",
  "ExportDefaultDeclaration",
  "ExportAllDeclaration",
  "TSExportAssignment",
);

/** Top-level type declarations kept even when not exported: exported signatures may use them. */
const localTypeStatements = HashSet.make("TSInterfaceDeclaration", "TSTypeAliasDeclaration");

const defaultDeclarations = HashSet.make(
  "FunctionDeclaration",
  "ClassDeclaration",
  "TSInterfaceDeclaration",
);

const functionValues = HashSet.make("ArrowFunctionExpression", "FunctionExpression");

/** The JSDoc block that ends right before `start`, with only white space between. */
const jsDocBefore = (source: string, comments: ReadonlyArray<Comment>, start: number) =>
  Arr.findLast(
    comments,
    (comment) =>
      comment.type === "Block" &&
      comment.value.startsWith("*") &&
      comment.end <= start &&
      source.slice(comment.end, start).trim().length === 0,
  ).pipe(Option.map((comment) => source.slice(comment.start, comment.end)));

/** Spans to cut from the program: function bodies and value initializers, outermost only. */
const cutsOf = (program: Program, Visitor: typeof import("oxc-parser").Visitor) => {
  const cuts: Array<Span> = [];
  const cutBody = (body: { readonly start: number; readonly end: number } | null) => {
    if (body !== null) cuts.push({ start: body.start, end: body.end, text: ";" });
  };
  const cutPropertyValue = (node: {
    readonly key: { readonly end: number };
    readonly optional?: boolean | null;
    readonly typeAnnotation?: { readonly end: number } | null;
    readonly value: { readonly end: number } | null;
  }) => {
    if (node.value !== null) {
      cuts.push({
        start: node.typeAnnotation?.end ?? node.key.end + (node.optional === true ? 1 : 0),
        end: node.value.end,
        text: "",
      });
    }
  };
  new Visitor({
    FunctionDeclaration: (node) => cutBody(node.body),
    FunctionExpression: (node) => cutBody(node.body),
    ArrowFunctionExpression: (node) => {
      cuts.push({ start: node.body.start, end: node.body.end, text: "…" });
    },
    VariableDeclarator: (node) => {
      if (node.init !== null && !HashSet.has(functionValues, node.init.type)) {
        cuts.push({ start: node.id.end, end: node.init.end, text: "" });
      }
    },
    PropertyDefinition: cutPropertyValue,
    AccessorProperty: cutPropertyValue,
    StaticBlock: (node) => {
      cuts.push({ start: node.start, end: node.end, text: "" });
    },
    AssignmentPattern: (node) => {
      cuts.push({ start: node.left.end, end: node.right.end, text: "" });
    },
    ExportDefaultDeclaration: (node) => {
      if (!HashSet.has(defaultDeclarations, node.declaration.type)) {
        cuts.push({ start: node.declaration.start, end: node.declaration.end, text: "…" });
      }
    },
    TSExportAssignment: (node) => {
      cuts.push({ start: node.expression.start, end: node.expression.end, text: "…" });
    },
  }).visit(program);
  return Arr.sort(
    cuts.filter(
      (cut) =>
        !cuts.some((other) => other !== cut && other.start <= cut.start && cut.end <= other.end),
    ),
    Order.mapInput(Order.Number, (cut: Span) => cut.start),
  );
};

/** Tier 2: the export statements of `source` with their JSDoc, bodies and initializers cut. */
const fallbackDeclaration = Effect.fn("Declarations.fallback")(function* (
  file: string,
  source: string,
) {
  const { parseSync, Visitor } = yield* requireRuntime("oxc-parser").pipe(
    Effect.mapError(() => CodeParserUnavailable.make({})),
  );
  const parsed = parseSync(file, source, { sourceType: "module" });
  const cuts = cutsOf(parsed.program, Visitor);
  return parsed.program.body
    .filter(
      (statement) =>
        HashSet.has(exportStatements, statement.type) ||
        HashSet.has(localTypeStatements, statement.type),
    )
    .map((statement) => {
      const kept = Arr.reduce(
        cuts.filter((cut) => statement.start <= cut.start && cut.end <= statement.end),
        { text: "", at: statement.start },
        ({ text, at }, cut) => ({
          text: text + source.slice(at, cut.start) + cut.text,
          at: cut.end,
        }),
      );
      const body = kept.text + source.slice(kept.at, statement.end);
      return Option.match(jsDocBefore(source, parsed.comments, statement.start), {
        onNone: () => body,
        onSome: (doc) => `${doc}\n${body}`,
      });
    })
    .join("\n\n");
});

/**
 * Declarations of the source files `HEAD` of the worktree at `toolRoot` added or changed against
 * `refs/heads/<targetBranch>`: tsc's `.d.ts` where the worktree has a tsconfig and its own tsc,
 * else the oxc-parser cut. A tsc that exits non-zero still gives the files it wrote.
 */
export const extractDeclarations = Effect.fn("Declarations.extract")(function* (
  toolRoot: string,
  targetBranch: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const files = yield* changedSourceFiles(toolRoot, targetBranch);
  const grouped = yield* Effect.forEach(
    files,
    (file) => Effect.map(nearestTsconfig(toolRoot, file), (folder) => [folder, file] as const),
    { concurrency: 1 },
  );
  const projects = Arr.groupBy(
    grouped.flatMap(([folder, file]) =>
      Option.match(folder, { onNone: () => [], onSome: (found) => [[found, file] as const] }),
    ),
    ([folder]) => folder,
  );
  const emitted = yield* Effect.forEach(
    Object.entries(projects),
    ([folder, members]) =>
      Effect.flatMap(
        Effect.findFirst(
          [
            path.join(toolRoot, folder, "node_modules", ".bin", "tsc"),
            path.join(toolRoot, "node_modules", ".bin", "tsc"),
          ],
          (candidate) => fs.exists(candidate).pipe(Effect.orElseSucceed(() => false)),
        ),
        (tsc) =>
          Option.match(tsc, {
            onNone: () => Effect.succeed<ReadonlyArray<readonly [string, string]>>([]),
            onSome: (found) =>
              tscDeclarations(
                toolRoot,
                found,
                folder,
                members.map(([, file]) => file),
              ),
          }),
      ),
    { concurrency: 1 },
  );
  const byFile = HashMap.fromIterable(emitted.flat());
  const before = yield* exportedNamesBefore(toolRoot, targetBranch);
  return yield* Effect.forEach(
    files,
    (file) =>
      Effect.gen(function* () {
        const source = yield* fs.readFileString(path.join(toolRoot, file));
        const declaration = yield* Option.match(HashMap.get(byFile, file), {
          onSome: Effect.succeed,
          onNone: () => fallbackDeclaration(file, source),
        });
        const { exports, given } = yield* exportedNames(file, source);
        return {
          path: file,
          declaration,
          exports,
          addedExports: given.filter((name) => !HashSet.has(before, name)),
        } satisfies FileDeclaration;
      }),
    { concurrency: 1 },
  );
});
