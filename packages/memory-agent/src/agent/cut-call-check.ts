import { Context, Effect, Equal, FileSystem, Layer, Match, Option, Schema } from "effect";
import { StorageRoot } from "../config/storage-root.ts";
import {
  projectPathOf,
  resolveOutsideToolPath,
  resolveRootPath,
  type ToolRoots,
} from "../files/path-policy.ts";
import { readTextFileEffect, sha256 } from "../files/text.ts";
import { type CutCall, CutCallCheck } from "../loop/store.ts";
import { mentionsHidden } from "../secrets/restore.ts";
import { type BackgroundTasks, type CallTask, firstResultPage } from "../tools/background.ts";
import { delegateToolName } from "../tools/delegate.ts";
import {
  DeleteOutsideFileInput,
  deleteOutsideFileSpec,
  runCommandSpec,
  WriteOutsideFileInput,
  writeOutsideFileSpec,
} from "../tools/definitions.ts";
import { deleteFileInput, editFileInput, writeFileInput } from "../tools/files.ts";

/** Checks nothing: the cut call is told as unknown. */
export const uncheckedCutCall = (_call: CutCall) => Effect.succeed(CutCallCheck.NotChecked());

/** What a cut call's background task tells; `missing` is what a call with no task tells. */
const byTask = (task: Option.Option<CallTask>, missing: CutCallCheck) =>
  Option.match(task, {
    onNone: () => missing,
    onSome: (found) =>
      Match.value(found).pipe(
        // Another run may still be running it.
        Match.when({ status: "running" }, () => CutCallCheck.NotChecked()),
        Match.when({ status: "interrupted" }, () => CutCallCheck.StoppedByRestart()),
        Match.orElse((ended) =>
          CutCallCheck.Finished({ result: JSON.stringify(firstResultPage(ended)) }),
        ),
      ),
  });

/** A file as the server reads it: the sha256 of its bytes, or none when there is no file. */
type FileState = Option.Option<string>;

/**
 * What a cut file call meant: the file it expected to find, and the one it meant to leave. An edit's
 * result cannot be made again for sure, so it has no `intended`.
 */
interface FileIntent {
  readonly path: string;
  /** Where the call resolves `path`: below the run's root, or, for the outside tools, outside. */
  readonly outside: boolean;
  readonly old: FileState;
  readonly intended: Option.Option<FileState>;
}

const decodeArguments = <S extends Schema.Top & { readonly DecodingServices: never }>(schema: S) =>
  Schema.decodeEffect(Schema.fromJsonString(schema));

/**
 * What a cut write meant. Content with a placeholder of a hidden value is written with the value
 * put back, so the bytes it meant to write are not known.
 */
const writeIntent = (
  input: { readonly path: string; readonly content: string; readonly expectedSha256?: string },
  outside: boolean,
): Option.Option<FileIntent> =>
  mentionsHidden(input.content)
    ? Option.none()
    : Option.some({
        path: input.path,
        outside,
        old: Option.fromNullishOr(input.expectedSha256),
        intended: Option.some(Option.some(sha256(input.content))),
      });

const deleteIntent = (
  input: { readonly path: string; readonly expectedSha256: string },
  outside: boolean,
): Option.Option<FileIntent> =>
  Option.some({
    path: input.path,
    outside,
    old: Option.some(input.expectedSha256),
    intended: Option.some(Option.none()),
  });

/** What a cut file call meant, when its tool is one the server can check. */
const fileIntent = (call: CutCall) =>
  Match.value(call.name).pipe(
    Match.when("write_file", () =>
      Effect.map(decodeArguments(writeFileInput)(call.arguments), (input) =>
        writeIntent(input, false),
      ),
    ),
    Match.when(writeOutsideFileSpec.name, () =>
      Effect.map(decodeArguments(WriteOutsideFileInput)(call.arguments), (input) =>
        writeIntent(input, true),
      ),
    ),
    Match.when("delete_file", () =>
      Effect.map(decodeArguments(deleteFileInput)(call.arguments), (input) =>
        deleteIntent(input, false),
      ),
    ),
    Match.when(deleteOutsideFileSpec.name, () =>
      Effect.map(decodeArguments(DeleteOutsideFileInput)(call.arguments), (input) =>
        deleteIntent(input, true),
      ),
    ),
    Match.when("edit_file", () =>
      Effect.map(decodeArguments(editFileInput)(call.arguments), (input) =>
        Option.map(Option.fromNullishOr(input.expectedSha256), (expected): FileIntent => ({
          path: input.path,
          outside: false,
          old: Option.some(expected),
          intended: Option.none(),
        })),
      ),
    ),
    Match.orElse(() => Effect.succeedNone),
  );

/** What the file holds now against what the call expected and meant. */
const compared = (now: FileState, intent: FileIntent) =>
  Option.exists(intent.intended, (intended) => Equal.equals(now, intended))
    ? CutCallCheck.FileHasIntended()
    : Equal.equals(now, intent.old)
      ? CutCallCheck.FileUnchanged()
      : Option.isSome(intent.intended)
        ? CutCallCheck.FileOther()
        : CutCallCheck.NotChecked();

/**
 * What the server can check of a thread's cut calls. It only reads records and files; it never
 * runs a call again.
 *
 * `background` is given where the thread's runs start every command and delegation as a background
 * task (they had a background binding), so a call with no task row never started. A run_skill call
 * with no row may have been a ts skill, which runs inline, so it stays unchecked.
 *
 * A file call's path is resolved as its tool resolves it in `roots`, the run's root and fence; a
 * path the tool would refuse, an argument that does not decode and a file that cannot be read as
 * text leave the call unchecked.
 */
const make = Effect.gen(function* () {
  const platform = yield* Effect.context<FileSystem.FileSystem>();
  const storage = yield* StorageRoot;
  return {
    /** The check of a thread's cut calls, for its runs' tools: see {@link checker}. */
    checkerFor: (options: {
      readonly background: Option.Option<BackgroundTasks["Service"]>;
      readonly roots: ToolRoots;
    }) => checker({ ...options, platform, storageRoot: storage.path }),
  };
});

/** What the server checks of a cut call, by reading its records and files. */
export class CutCallChecks extends Context.Service<CutCallChecks, Effect.Success<typeof make>>()(
  "memory-agent/agent/cut-call-check/CutCallChecks",
) {
  static readonly layer = Layer.effect(CutCallChecks, make);
}

const checker = (options: {
  readonly background: Option.Option<BackgroundTasks["Service"]>;
  readonly roots: ToolRoots;
  readonly platform: Context.Context<FileSystem.FileSystem>;
  readonly storageRoot: string;
}) => {
  const { roots, platform } = options;

  /** The file at the intent's path as the server reads it now. */
  const fileNow = Effect.fnUntraced(function* (intent: FileIntent) {
    const inProject = Option.isSome(yield* projectPathOf(roots, intent.path));
    const target =
      intent.outside && !inProject
        ? yield* resolveOutsideToolPath(roots, options.storageRoot, intent.path, "new-or-file")
        : yield* resolveRootPath(roots, intent.path, "new-or-file");
    return yield* target.stats === undefined
      ? Effect.succeed<FileState>(Option.none())
      : Effect.map(
          readTextFileEffect({ absolute: target.absolute, path: intent.path }),
          (file): FileState => Option.some(file.sha256),
        );
  });

  const checkFile = (call: CutCall) =>
    fileIntent(call).pipe(
      Effect.flatMap(
        Option.match({
          onNone: () => Effect.succeed(CutCallCheck.NotChecked()),
          onSome: (intent) => Effect.map(fileNow(intent), (now) => compared(now, intent)),
        }),
      ),
      Effect.catchTags({
        SchemaError: () => Effect.succeed(CutCallCheck.NotChecked()),
        PathRejected: () => Effect.succeed(CutCallCheck.NotChecked()),
        TextFileRejected: () => Effect.succeed(CutCallCheck.NotChecked()),
      }),
      Effect.provideContext(platform),
    );

  const checkCommand = (call: CutCall) =>
    Option.match(options.background, {
      onNone: () => Effect.succeed(CutCallCheck.NotChecked()),
      onSome: (background) => {
        const task = (missing: CutCallCheck) =>
          Effect.map(background.callTask(call), (found) => byTask(found, missing));
        return Match.value(call.name).pipe(
          Match.when(runCommandSpec.name, () => task(CutCallCheck.NotStarted())),
          Match.when(delegateToolName, () => task(CutCallCheck.NotStarted())),
          Match.when("run_skill", () => task(CutCallCheck.NotChecked())),
          Match.orElse(() => Effect.succeed(CutCallCheck.NotChecked())),
        );
      },
    });

  return (call: CutCall) =>
    Match.value(call.name).pipe(
      Match.when(
        (name) => name === runCommandSpec.name || name === delegateToolName || name === "run_skill",
        () => checkCommand(call),
      ),
      Match.orElse(() => checkFile(call)),
    );
};
