import { Context, Effect, Equal, FileSystem, Layer, Match, Option, Schema } from "effect";
import { EngineDataDirectory } from "../settings/storage-folder.ts";
import {
  projectPathOf,
  resolveProjectExternalFilePath,
  resolveRootPath,
  type ToolRoots,
} from "../files/path-policy.ts";
import { readTextFileEffect, sha256 } from "../files/text.ts";
import { type DisconnectedCall, DisconnectedCallCheck } from "../runs/store.ts";
import { mentionsHidden } from "../secrets/restore.ts";
import {
  DeleteOutsideFileInput,
  deleteOutsideFileSpec,
  WriteOutsideFileInput,
  writeOutsideFileSpec,
} from "../tools/definitions.ts";
import { deleteFileInput, editFileInput, writeFileInput } from "../tools/files.ts";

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
const fileIntent = (call: DisconnectedCall) =>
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
    ? DisconnectedCallCheck.FileHasIntended()
    : Equal.equals(now, intent.old)
      ? DisconnectedCallCheck.FileUnchanged()
      : Option.isSome(intent.intended)
        ? DisconnectedCallCheck.FileOther()
        : DisconnectedCallCheck.NotChecked();

/**
 * What the server can check of a thread's disconnected calls: the files its file calls name. It only reads;
 * it never runs a call again. A command leaves nothing to read, so it stays unchecked.
 *
 * A file call's path is resolved as its tool resolves it in `roots`, the run's root and scope; a
 * path the tool would refuse, an argument that does not decode and a file that cannot be read as
 * text leave the call unchecked.
 */
const make = Effect.gen(function* () {
  const platform = yield* Effect.context<FileSystem.FileSystem>();
  const storage = yield* EngineDataDirectory;
  return {
    /** The check of a thread's disconnected calls, for its runs' tools: see {@link checker}. */
    checkerFor: (options: { readonly roots: ToolRoots }) =>
      checker({ ...options, platform, storageFolder: storage.path }),
  };
});

/** What the server checks of a disconnected call, by reading its files. */
export class DisconnectedCallChecks extends Context.Service<
  DisconnectedCallChecks,
  Effect.Success<typeof make>
>()("memory-agent/agent/disconnected-call-check/DisconnectedCallChecks") {
  static readonly layer = Layer.effect(DisconnectedCallChecks, make);
}

const checker = (options: {
  readonly roots: ToolRoots;
  readonly platform: Context.Context<FileSystem.FileSystem>;
  readonly storageFolder: string;
}) => {
  const { roots, platform } = options;

  /** The file at the intent's path as the server reads it now. */
  const fileNow = Effect.fnUntraced(function* (intent: FileIntent) {
    const inProject = Option.isSome(yield* projectPathOf(roots, intent.path));
    const target =
      intent.outside && !inProject
        ? yield* resolveProjectExternalFilePath(
            roots,
            options.storageFolder,
            intent.path,
            "new-or-file",
          )
        : yield* resolveRootPath(roots, intent.path, "new-or-file");
    return yield* target.stats === undefined
      ? Effect.succeed<FileState>(Option.none())
      : Effect.map(
          readTextFileEffect({ absolute: target.absolute, path: intent.path }),
          (file): FileState => Option.some(file.sha256),
        );
  });

  return (call: DisconnectedCall) =>
    fileIntent(call).pipe(
      Effect.flatMap(
        Option.match({
          onNone: () => Effect.succeed(DisconnectedCallCheck.NotChecked()),
          onSome: (intent) => Effect.map(fileNow(intent), (now) => compared(now, intent)),
        }),
      ),
      Effect.catchTags({
        SchemaError: () => Effect.succeed(DisconnectedCallCheck.NotChecked()),
        PathRejected: () => Effect.succeed(DisconnectedCallCheck.NotChecked()),
        TextFileRejected: () => Effect.succeed(DisconnectedCallCheck.NotChecked()),
      }),
      Effect.provideContext(platform),
    );
};
