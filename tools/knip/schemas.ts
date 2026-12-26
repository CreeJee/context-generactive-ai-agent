// Knip preprocessor that keeps unused-export checks quiet for Effect schemas
// and RPC definitions (`~effect/Schema/Schema`, `~effect/rpc/Rpc`) and limits
// export checks to the workspaces listed in `exportWorkspaces`.
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodePath from "@effect/platform-node/NodePath";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  Array as Arr,
  Effect,
  FileSystem,
  HashMap,
  HashSet,
  ManagedRuntime,
  Option,
  Path,
  Schema,
} from "effect";
import * as Digest from "effect/crypto/Digest";
import type { Preprocessor } from "knip";
// Knip's Effect Schema check needs the legacy TS 6 compiler API, removed in TS 7.
import ts from "typescript-legacy";

const contractTypeIds: ReadonlyArray<string> = ["~effect/Schema/Schema", "~effect/rpc/Rpc"];

const pathRuntime = ManagedRuntime.make(NodePath.layer);
const syncPath = pathRuntime.runSync(Path.Path);

const repoPath = (cwd: string, file: string) =>
  syncPath.relative(cwd, syncPath.resolve(cwd, file)).split(syncPath.sep).join("/");

const registry = ts.createDocumentRegistry();

class KnipSchemaError extends Schema.TaggedError<
  KnipSchemaError,
  { readonly brand: unique symbol }
>()("KnipSchemaError", {
  message: Schema.String,
}) {}

interface TsProject {
  readonly cwd: string;
  readonly configPath: string | undefined;
  readonly files: ReadonlyArray<readonly [string, ReadonlyArray<string>]>;
}

const readParsedConfig = (configPath: string) =>
  Effect.suspend(() => {
    const errors: Array<string> = [];
    const config = ts.getParsedCommandLineOfConfigFile(
      configPath,
      {},
      {
        ...ts.sys,
        onUnRecoverableConfigFileDiagnostic: (diagnostic) => {
          errors.splice(
            errors.length,
            0,
            ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n"),
          );
        },
      },
    );
    const diagnosticMessages = [
      ...errors,
      ...(config?.errors ?? []).map((diagnostic) =>
        ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n"),
      ),
    ];
    return diagnosticMessages.length > 0
      ? Effect.fail(KnipSchemaError.make({ message: diagnosticMessages.join("\n") }))
      : Effect.succeed(config);
  });

const findSchemas = Effect.fn("knipSchemas.findSchemas")(function* ({
  cwd,
  configPath,
  files,
}: TsProject) {
  const config = configPath !== undefined ? yield* readParsedConfig(configPath) : undefined;
  const options: ts.CompilerOptions = {
    module: ts.ModuleKind.NodeNext,
    allowJs: true,
    ...config?.options,
    noEmit: true,
  };
  const host = ts.createCompilerHost(options);
  const key = registry.getKeyForCompilationSettings(options);
  host.getSourceFile = (fileName, languageVersionOrOptions) => {
    const text = host.readFile(fileName);
    if (text === undefined) return undefined;
    // SAFETY: ts.sys.resolvePath returns a normalized absolute path accepted as ts.Path.
    const resolvedPath = ts.sys.resolvePath(fileName) as ts.Path;
    return registry.acquireDocumentWithKey(
      fileName,
      resolvedPath,
      options,
      key,
      ts.ScriptSnapshot.fromString(text),
      "1",
      undefined,
      languageVersionOrOptions,
    );
  };
  const program = ts.createProgram(
    files.map(([file]) => syncPath.resolve(cwd, file)),
    options,
    host,
  );
  const checker = program.getTypeChecker();
  const sources = program
    .getSourceFiles()
    .filter((source) => !source.fileName.includes("/node_modules/"))
    .map((source) => repoPath(cwd, source.fileName));

  const checked = files.flatMap(
    ([filePath, names]): ReadonlyArray<readonly [string, ReadonlyArray<string>]> => {
      const source = program.getSourceFile(syncPath.resolve(cwd, filePath));
      const module = source !== undefined ? checker.getSymbolAtLocation(source) : undefined;
      if (source === undefined || module === undefined) return [];
      const schemas = checker
        .getExportsOfModule(module)
        .filter((symbol) => names.includes(symbol.name))
        .flatMap((symbol) => {
          const exported =
            (symbol.flags & ts.SymbolFlags.Alias) !== 0 ? checker.getAliasedSymbol(symbol) : symbol;
          const target =
            (exported.flags & ts.SymbolFlags.Value) !== 0
              ? exported
              : checker.resolveName(symbol.name, source, ts.SymbolFlags.Value, false);
          if (target === undefined) return [];
          const type = checker.getTypeOfSymbolAtLocation(target, target.valueDeclaration ?? source);
          const isContract = contractTypeIds.some((id) => {
            const marker = type.getProperty(id);
            if (marker === undefined) return false;
            const markerType = checker.getTypeOfSymbolAtLocation(marker, source);
            return markerType.isStringLiteral() && markerType.value === id;
          });
          return isContract ? [symbol.name] : [];
        });
      return [[filePath, schemas]];
    },
  );

  return { sources, files: checked };
});

const PreprocessorOptions = Schema.Struct({
  exportWorkspaces: Schema.optional(Schema.Array(Schema.String)),
  verdicts: Schema.optional(Schema.String),
});
const decodeOptions = Schema.decodeEffect(Schema.fromJsonString(PreprocessorOptions));

const Verdict = Schema.Struct({
  sources: Schema.Record(Schema.String, Schema.String),
  files: Schema.Record(Schema.String, Schema.Record(Schema.String, Schema.Boolean)),
});
type Verdict = typeof Verdict.Type;

const VerdictsJson = Schema.fromJsonString(Schema.Array(Verdict));
const decodeVerdicts = Schema.decodeEffect(VerdictsJson);
const encodeVerdicts = Schema.encodeEffect(VerdictsJson);

const EXPORT_CATEGORIES = [
  "exports",
  "nsExports",
  "types",
  "nsTypes",
  "enumMembers",
  "namespaceMembers",
  "duplicates",
] as const;

const SCHEMA_CATEGORIES = ["exports", "nsExports", "duplicates"] as const;

const collectProjects = (options: Parameters<Preprocessor>[0]) =>
  SCHEMA_CATEGORIES.flatMap((category) =>
    Object.entries(options.issues[category]).flatMap(([filePath, issues]) => {
      const entries = Object.values(issues);
      if (entries.length === 0) return [];
      const configPath = ts.findConfigFile(
        syncPath.dirname(syncPath.resolve(options.cwd, filePath)),
        (candidate) => ts.sys.fileExists(candidate),
      );
      const names = entries.flatMap((issue) =>
        (issue.symbols ?? [{ symbol: issue.symbol }]).map(({ symbol }) => symbol),
      );
      return names.map((name) => ({ configPath, filePath, name }));
    }),
  ).reduce((projects, { configPath, filePath, name }) => {
    const key = configPath ?? "";
    const files = Option.getOrElse(HashMap.get(projects, key), () =>
      HashMap.empty<string, HashSet.HashSet<string>>(),
    );
    const names = Option.getOrElse(HashMap.get(files, filePath), () => HashSet.empty<string>());
    return HashMap.set(projects, key, HashMap.set(files, filePath, HashSet.add(names, name)));
  }, HashMap.empty<string, HashMap.HashMap<string, HashSet.HashSet<string>>>());

const filterExportWorkspaces = (
  options: Parameters<Preprocessor>[0],
  exportWorkspaces: ReadonlyArray<string>,
) => {
  EXPORT_CATEGORIES.forEach((category) => {
    Object.entries(options.issues[category]).forEach(([filePath, issues]) => {
      const file = repoPath(options.cwd, filePath);
      if (exportWorkspaces.some((dir) => file.startsWith(`${dir}/`))) return;
      options.counters[category] -= Object.keys(issues).length;
      delete options.issues[category][filePath];
    });
  });
};

const withoutFiles = (
  files: Readonly<Record<string, Readonly<Record<string, boolean>>>>,
  removed: ReadonlyArray<string>,
) => Object.fromEntries(Object.entries(files).filter(([key]) => !removed.includes(key)));

const dropSchemas = Effect.fn("knipSchemas.dropSchemas")(function* (
  options: Parameters<Preprocessor>[0],
) {
  const fs = yield* FileSystem.FileSystem;
  const digest = yield* Digest.Digest;
  const parsedOptions =
    options.preprocessorOptions.length > 0 ? yield* decodeOptions(options.preprocessorOptions) : {};

  if (parsedOptions.exportWorkspaces !== undefined) {
    filterExportWorkspaces(options, parsedOptions.exportWorkspaces);
  }

  const projects = collectProjects(options);
  const stored =
    parsedOptions.verdicts !== undefined && parsedOptions.verdicts.length > 0
      ? yield* fs.readFileString(parsedOptions.verdicts).pipe(
          Effect.flatMap(decodeVerdicts),
          Effect.orElseSucceed((): ReadonlyArray<Verdict> => []),
        )
      : [];

  const hashFiles = (files: ReadonlyArray<string>) =>
    Effect.forEach(
      Arr.dedupe(files),
      (file) =>
        fs.readFile(syncPath.resolve(options.cwd, file)).pipe(
          Effect.flatMap((bytes) => digest.digestHex(Digest.sha256, bytes)),
          Effect.orElseSucceed(() => "missing"),
          Effect.map((hash) => [file, hash] as const),
        ),
      { concurrency: 32 },
    ).pipe(Effect.map(HashMap.fromIterable));

  const storedHashes = yield* hashFiles(stored.flatMap((verdict) => Object.keys(verdict.sources)));
  const validStored = stored.filter((verdict) =>
    Object.entries(verdict.sources).every(
      ([file, hash]) => Option.getOrUndefined(HashMap.get(storedHashes, file)) === hash,
    ),
  );

  const partition = Array.from(HashMap.entries(projects)).map(([configKey, files]) => {
    const configPath = configKey.length > 0 ? configKey : undefined;
    const entries = Array.from(HashMap.entries(files)).map(([filePath, nameSet]) => {
      const names = Array.from(nameSet);
      const key = repoPath(options.cwd, filePath);
      const known = Arr.findFirst(validStored, (verdict) => {
        const record = Object.hasOwn(verdict.files, key) ? verdict.files[key] : undefined;
        return record !== undefined && names.every((name) => Object.hasOwn(record, name));
      }).pipe(Option.map((verdict) => verdict.files[key]));
      return Option.match(known, {
        onNone: () => ({
          cached: Option.none<readonly [string, ReadonlyArray<string>]>(),
          pending: Option.some({ filePath, names }),
        }),
        onSome: (record) => ({
          cached: Option.some([filePath, names.filter((name) => record[name])] as const),
          pending: Option.none<{
            readonly filePath: string;
            readonly names: ReadonlyArray<string>;
          }>(),
        }),
      });
    });
    const pendingFiles = Arr.getSomes(entries.map((entry) => entry.pending)).map(
      ({ filePath, names }) => [filePath, names] as const,
    );
    return {
      cached: Arr.getSomes(entries.map((entry) => entry.cached)),
      project:
        pendingFiles.length > 0
          ? Option.some<TsProject>({ cwd: options.cwd, configPath, files: pendingFiles })
          : Option.none<TsProject>(),
    };
  });

  const cachedSchemas = partition.flatMap((part) => part.cached);
  const pendingProjects = Arr.getSomes(partition.map((part) => part.project));

  const results =
    pendingProjects.length > 0
      ? yield* Effect.forEach(pendingProjects, findSchemas, { concurrency: 1 })
      : [];

  const freshHashes =
    results.length > 0
      ? yield* hashFiles(results.flatMap((result) => result.sources))
      : HashMap.empty<string, string>();
  const allHashes = HashMap.union(storedHashes, freshHashes);

  const requestedByFile = HashMap.fromIterable(pendingProjects.flatMap((project) => project.files));
  const updatedKeys = pendingProjects.flatMap((project) =>
    project.files.map(([filePath]) => repoPath(options.cwd, filePath)),
  );
  const newVerdicts: ReadonlyArray<Verdict> = results.map((result) => ({
    sources: Object.fromEntries(
      result.sources.map((file) => [
        file,
        Option.getOrElse(HashMap.get(allHashes, file), () => "missing"),
      ]),
    ),
    files: Object.fromEntries(
      result.files.map(([filePath, found]) => {
        const key = repoPath(options.cwd, filePath);
        const requested = Option.getOrElse(HashMap.get(requestedByFile, filePath), () => []);
        return [key, Object.fromEntries(requested.map((name) => [name, found.includes(name)]))];
      }),
    ),
  }));

  const keptVerdicts: ReadonlyArray<Verdict> = [
    ...validStored.map((verdict) => ({
      sources: verdict.sources,
      files: withoutFiles(verdict.files, updatedKeys),
    })),
    ...newVerdicts,
  ].filter((verdict) => Object.keys(verdict.files).length > 0);

  if (
    parsedOptions.verdicts !== undefined &&
    parsedOptions.verdicts.length > 0 &&
    (pendingProjects.length > 0 || keptVerdicts.length !== stored.length)
  ) {
    const verdictsPath = parsedOptions.verdicts;
    yield* Effect.gen(function* () {
      const directory = syncPath.dirname(verdictsPath);
      yield* fs.makeDirectory(directory, { recursive: true });
      const temp = syncPath.join(yield* fs.makeTempDirectoryScoped({ directory }), "schemas.json");
      yield* fs.writeFileString(temp, yield* encodeVerdicts(keptVerdicts));
      yield* fs.rename(temp, verdictsPath);
    }).pipe(Effect.scoped, Effect.ignore);
  }

  const allSchemas = [...cachedSchemas, ...results.flatMap((result) => result.files)];
  allSchemas.forEach(([filePath, names]) => {
    SCHEMA_CATEGORIES.forEach((category) => {
      const issues = options.issues[category][filePath];
      if (!Object.hasOwn(options.issues[category], filePath)) return;
      Object.entries(issues).forEach(([key, issue]) => {
        const symbols = issue.symbols ?? [{ symbol: issue.symbol }];
        if (symbols.length > 0 && symbols.every(({ symbol }) => names.includes(symbol))) {
          delete issues[key];
          options.counters[category]--;
        }
      });
      if (Object.keys(issues).length === 0) delete options.issues[category][filePath];
    });
  });

  return options;
});

const preprocess = (options: Parameters<Preprocessor>[0]) =>
  Effect.runPromise(
    dropSchemas(options).pipe(Effect.provide([NodeServices.layer, NodeCrypto.layer])),
  );

export default preprocess;
