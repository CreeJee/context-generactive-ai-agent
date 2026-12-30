import * as Num from "effect/Number";
import { Array as Arr, Context, Effect, FileSystem, Layer, Option } from "effect";
import { SecureRandom } from "effect/crypto";
import { ChildProcessSpawner } from "effect/process";
import { EngineDataDirectory } from "../settings/storage-folder.ts";
import {
  folderMentions,
  isPlainPath,
  mapUserFolderMentions,
  projectPathOf,
  resolveProjectExternalFilePath,
  resolveWorkingDirectory,
  temporaryRoots,
} from "../files/path-policy.ts";
import { canonicalPathEffect, PathRejected, type WithToolScope } from "../files/paths.ts";
import { optionalProperty } from "../optional-property.ts";
import {
  createTextFileEffect,
  deleteTextFileEffect,
  replaceTextFileEffect,
} from "../files/text.ts";
import { userAnswersEveryCall, type PermissionMode } from "../projects/contracts.ts";
import type { Project } from "../projects/projects.ts";
import { homeDirectory, temporaryDirectory } from "../runtime/host-system.ts";
import { gitStateChange, isReadOnlyScriptOn, pathsLeaving } from "../shell/read-only.ts";
import { defaultTimeoutSeconds, maxTimeoutSeconds, runCommand } from "../shell/run.ts";
import { scriptLines } from "../shell/script-text.ts";
import {
  deleteOutsideFileSpec,
  runCommandSpec,
  writeOutsideFileSpec,
  type DeleteOutsideFileInput,
  type RunCommandInput,
  type WriteOutsideFileInput,
} from "./definitions.ts";
import { guardedChange, guardedEffect, ToolFailed } from "./failure.ts";
import { FileTools } from "./files.ts";
import { byPathPlace } from "./outside-project.ts";
import { CallPlan, runTool, type ToolCall } from "./run-tool.ts";

/** One argument quoted for a POSIX shell. */
const quoted = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;

/** The command line that runs exactly this script text, whose `$0` is the tool's name. */
const scriptCommand = (text: string) =>
  ["/bin/sh", "-c", text, runCommandSpec.name].map(quoted).join(" ");

/**
 * A script that is not run, as the model reads it. Nothing ran, so the call changed nothing.
 */
const scriptRefused = (code: string, detail: string) =>
  ToolFailed.make({ code, tag: "ScriptRefused", detail, refused: true });

/**
 * Whether a run_command script runs without anyone being asked: it only looks, so it changes
 * nothing. The script is read as POSIX sh, which a Windows host does not run, so nothing runs
 * unasked there (`isReadOnlyScriptOn`). The project's permission mode is not read: a script that only
 * looks is not asked about in any of them. A mode that asks about every command decides here.
 */
export const runsUnasked = (script: string) => isReadOnlyScriptOn(process.platform, script);

const defaultApprovalMode = (mode: PermissionMode): "prompt" | "reviewed" => {
  if (userAnswersEveryCall(mode)) return "prompt";
  return "reviewed";
};

const make = Effect.gen(function* () {
  const storage = yield* EngineDataDirectory;
  const files = yield* FileTools;
  const fileSystem = yield* FileSystem.FileSystem;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const platform = yield* Effect.context<FileSystem.FileSystem | SecureRandom.SecureRandom>();

  /**
   * An outside write or delete whose path lands in the project does only what write_file or
   * delete_file does, which asks nothing: it runs with the project-relative path, so it cannot
   * reach outside the project when it runs even if the path changed since. Under `supervised`
   * those tools ask, so this call asks as it was given.
   */
  const projectChange =
    (project: WithToolScope<Project>) =>
    <P extends { readonly path: string }>(params: P) =>
      projectPathOf(project, params.path).pipe(
        Effect.map(
          Option.match({
            onSome: (below) => {
              if (project.permissionMode === "supervised") return CallPlan.AsGiven<P>();
              return CallPlan.WithoutApproval({ params: { ...params, path: below } });
            },
            onNone: () => CallPlan.AsGiven<P>(),
          }),
        ),
        Effect.orElseSucceed(() => CallPlan.AsGiven<P>()),
        Effect.provideContext(platform),
      );

  /** The approved tools' calls for `project`, each failing with what the model reads. */
  const callsFor = (project: WithToolScope<Project>) => {
    /**
     * What a script of a run the board started may not do, if this script does it. A Goal task's
     * agent, a verifier and a conflict resolver work in their own folder and leave git to the
     * owner, and nothing else holds a script to that, so a script that names a path outside the
     * folder, or runs a git command that is not read-only, is not run. Both checks read only the
     * script's text.
     */
    const goalTaskRefusal = Effect.fnUntraced(function* (
      script: string,
      cwd: string,
      readInUserFolder: ReadonlyArray<string>,
    ) {
      if (project.toolScope?.boardRun !== true || isReadOnlyScriptOn(process.platform, script))
        return Option.none<ToolFailed>();
      const temporary = yield* temporaryDirectory;
      const realTemporary = yield* temporaryRoots.pipe(Effect.orElseSucceed(() => []));
      // The working directory is a real path, so the folder counts under its real path too.
      const realRoot = yield* canonicalPathEffect(project.root).pipe(
        Effect.orElseSucceed(() => project.root),
      );
      // Paths the script reads in the user's folder, which the Goal task's copy does not have.
      const checked = readInUserFolder
        .toSorted((left, right) => right.length - left.length)
        .reduce((rest, spelling) => rest.replaceAll(spelling, "."), script);
      const leaving = pathsLeaving(checked, {
        cwd,
        roots: Arr.dedupe([project.root, realRoot, "/tmp", temporary, ...realTemporary]),
        home: yield* homeDirectory,
        rootEntries: yield* Effect.option(fileSystem.readDirectory("/")),
      });
      // A path is looked at first: `git -C ../.. status` is refused for where it goes.
      return Option.orElse(
        Option.map(Arr.head(leaving), (outside) =>
          scriptRefused(
            "outside_goal_task_folder",
            `This script names a path outside this Goal task's folder (${outside}). A Goal task's commands change only its own folder: use paths inside it.`,
          ),
        ),
        () =>
          Option.map(gitStateChange(script), (command) =>
            scriptRefused(
              "git_state",
              `This Goal task's commands may not change git state (commit, branch, reset, checkout, stash, worktree, push, tag, merge, rebase…), and this one may: ${command}. The owner does that after you finish. Leave your changes in the files. To look at another commit, use git show <rev>:<path>, or copy its files out: base=$(mktemp -d) && git archive <rev> | tar -x -C "$base" && echo "$base"`,
            ),
          ),
      );
    });

    /**
     * Runs one script with the user's own rights, and gives back its output. Interrupting the call
     * stops the command.
     */
    const runScript = (
      { script: text, workdir, timeoutSeconds }: typeof RunCommandInput.Type,
      { showOutput }: ToolCall,
    ) =>
      Effect.gen(function* () {
        const directory = yield* resolveWorkingDirectory(
          project,
          storage.path,
          workdir ?? ".",
        ).pipe(Effect.provideContext(platform));
        // In a Goal task, a script that names the user's project folder runs with that folder written
        // as the Goal task's own copy, as the file tools read such a path (`path-policy.ts`), except
        // where it names a file only the user's folder has (`.env`, `node_modules`), which it
        // reads there. Only those paths of the approved text change. When the copy's path cannot
        // take their place in a script, the script would work in the user's folder, so it is
        // not run.
        const userFolder = (yield* folderMentions(project, text).pipe(
          Effect.provideContext(platform),
        )).filter(({ folder }) => folder === "user");
        const spellings = Arr.dedupe(userFolder.map(({ spelling }) => spelling)).join(", ");
        const named = Option.liftPredicate(userFolder, Arr.isReadonlyArrayNonEmpty);
        const mapsFolder = Option.isSome(named) && isPlainPath(project.root);
        yield* Option.isSome(named) && !mapsFolder
          ? Effect.fail(
              scriptRefused(
                "user_folder_path",
                `This script names the user's project folder by its absolute path (${spellings}). This run works in a Goal task's own copy of the project, whose path cannot replace it in the script, so the script may read the user's folder instead of this copy. Run it again with paths relative to the working directory.`,
              ),
            )
          : Effect.void;
        const script = yield* mapsFolder
          ? mapUserFolderMentions(project, text, userFolder, project.root).pipe(
              Effect.provideContext(platform),
            )
          : Effect.succeed({ text, mapped: [], readInUserFolder: [] });
        yield* Option.match(
          yield* goalTaskRefusal(script.text, directory.absolute, script.readInUserFolder).pipe(
            Effect.provideContext(platform),
          ),
          { onNone: () => Effect.void, onSome: Effect.fail },
        );
        const scriptNotes = [
          ...(Arr.isReadonlyArrayNonEmpty(script.mapped)
            ? [
                `This script names the user's project folder (${spellings}). This run works in a Goal task's own copy of the project, so the script ran with that folder as ${project.root}.`,
              ]
            : []),
          ...(Arr.isReadonlyArrayNonEmpty(script.readInUserFolder)
            ? [
                `This Goal task's copy of the project does not have these paths, because git does not track them (like .env or node_modules), so the script read them in the user's project folder: ${script.readInUserFolder.join(", ")}.`,
              ]
            : []),
        ];
        const mapped = {
          ...optionalProperty(
            "pathMapped",
            Option.getOrUndefined(
              Option.map(
                Option.liftPredicate(
                  [...Option.toArray(directory.mappedNote), ...scriptNotes],
                  Arr.isReadonlyArrayNonEmpty,
                ),
                (notes) => notes.join(" "),
              ),
            ),
          ),
        };
        const seconds = Num.clamp(timeoutSeconds ?? defaultTimeoutSeconds, {
          minimum: 1,
          maximum: maxTimeoutSeconds,
        });
        const result = yield* runCommand({
          command: scriptCommand(script.text),
          cwd: directory.absolute,
          timeoutSeconds: seconds,
          env: process.env,
          onOutput: showOutput,
        }).pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        );
        return {
          workdir: directory.relative,
          ...mapped,
          ...result,
          command: scriptLines(text)[0] ?? "sh",
        };
      });

    return {
      runCommand: (input: typeof RunCommandInput.Type, call: ToolCall) =>
        guardedEffect(runCommandSpec.name, runScript(input, call)),

      /**
       * A path in the project is written as write_file writes it; its call needed no approval
       * (`projectChange`). One outside the project was approved for this exact path.
       */
      writeOutsideFile: ({ path, content, expectedSha256 }: typeof WriteOutsideFileInput.Type) =>
        byPathPlace(
          project,
          path,
          "write_file",
          files
            .callsFor(project)
            .writeFile({ path, content, ...optionalProperty("expectedSha256", expectedSha256) }),
          guardedChange(
            path,
            Effect.gen(function* () {
              const target = yield* resolveProjectExternalFilePath(
                project,
                storage.path,
                path,
                "new-or-file",
              );
              // Without a hash the file must be new; with one it replaces the file it names.
              return yield* Option.match(Option.fromNullishOr(expectedSha256), {
                onNone: () =>
                  Effect.map(
                    createTextFileEffect({ absolute: target.absolute, path, text: content }),
                    (created) => ({ path: target.absolute, created: true, ...created }),
                  ),
                onSome: (expected) =>
                  Effect.succeed(target).pipe(
                    Effect.filterOrFail(
                      (existing) => existing.stats !== undefined,
                      () => PathRejected.make({ path, reason: "not_found" }),
                    ),
                    Effect.andThen(
                      replaceTextFileEffect({
                        absolute: target.absolute,
                        path,
                        expectedSha256: expected,
                        text: content,
                      }),
                    ),
                    Effect.map((replaced) => ({
                      path: target.absolute,
                      created: false,
                      ...replaced,
                    })),
                  ),
              });
            }).pipe(Effect.provideContext(platform)),
          ),
        ).pipe(Effect.provideContext(platform)),

      /** A path in the project is deleted as delete_file deletes it, like {@link writeOutsideFile}. */
      deleteOutsideFile: ({ path, expectedSha256 }: typeof DeleteOutsideFileInput.Type) =>
        byPathPlace(
          project,
          path,
          "delete_file",
          files.callsFor(project).deleteFile({ path, expectedSha256 }),
          guardedChange(
            path,
            Effect.gen(function* () {
              const target = yield* resolveProjectExternalFilePath(
                project,
                storage.path,
                path,
                "file",
              );
              const removed = yield* deleteTextFileEffect({
                absolute: target.absolute,
                path,
                expectedSha256,
              });
              return { path: target.absolute, deleted: true, ...removed };
            }).pipe(Effect.provideContext(platform)),
          ),
        ).pipe(Effect.provideContext(platform)),
    };
  };

  return {
    /**
     * The tools that require approval. With `prompt` approval (`ask` mode) they carry
     * `needsApproval`, which the loop asks the user about; with `reviewed` (`auto`/`full` modes,
     * subagents) the loop's review decides each call, or full mode lets it proceed. Permission mode
     * never lifts path, credential or `.git` rules. They run on the loop's fiber, so their spans
     * join the run's trace.
     */
    toolsFor: (
      project: WithToolScope<Project>,
      approval: "prompt" | "reviewed" = defaultApprovalMode(project.permissionMode),
    ) => {
      const calls = callsFor(project);
      const needsApproval = approval === "prompt";
      return [
        runTool({
          ...runCommandSpec,
          needsApproval,
          plan: (input) => {
            if (runsUnasked(input.script)) {
              return Effect.succeed(CallPlan.WithoutApproval({ params: input }));
            }
            return Effect.succeed(CallPlan.AsGiven<typeof input>());
          },
          handler: calls.runCommand,
        }),
        runTool({
          ...writeOutsideFileSpec,
          needsApproval,
          deferred: true,
          plan: projectChange(project),
          handler: calls.writeOutsideFile,
        }),
        runTool({
          ...deleteOutsideFileSpec,
          needsApproval,
          deferred: true,
          plan: projectChange(project),
          handler: calls.deleteOutsideFile,
        }),
      ];
    },
  };
});

/** Commands and outside writes: the tools whose calls the user or a review approves. */
export class ApprovedTools extends Context.Service<ApprovedTools, Effect.Success<typeof make>>()(
  "memory-agent/tools/approved/ApprovedTools",
) {
  static readonly layer = Layer.effect(ApprovedTools, make);
}
