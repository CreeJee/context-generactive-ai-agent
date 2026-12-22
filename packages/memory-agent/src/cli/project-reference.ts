import os from "node:os";
import { Effect, FileSystem, Option, Schema } from "effect";
import { Projects } from "../projects/projects.ts";
import { path } from "../runtime/synchronous-path.ts";

/**
 * Which project a CLI read starts from. Another agent calling this CLI knows a working directory,
 * not a project id, so a project is named by id, by path or by name, and otherwise found from the
 * directory the command runs in.
 */

/** A refused command: one tagged code the entry point prints and turns into an exit status. */
export class CliFailure extends Schema.TaggedError<CliFailure, { readonly brand: unique symbol }>()(
  "CliFailure",
  {
    code: Schema.String,
    detail: Schema.Record(Schema.String, Schema.NullOr(Schema.String)),
  },
) {}

/** What a caller that cannot resolve a project should try next. */
export const projectHint =
  "run `projects` to list registered projects, then pass --project-id <id> or --project <root path>";

/**
 * A stored project root is a `realPath`, so a path is compared the same way: `~` expanded, made
 * absolute against the working directory and resolved through its links. A path that does not
 * exist keeps its absolute form, which simply matches no project.
 */
export const canonicalPath = Effect.fn("cli.canonicalPath")(function* (requested: string) {
  const fs = yield* FileSystem.FileSystem;
  const expanded = requested.startsWith("~")
    ? path.join(os.homedir(), requested.slice(1))
    : requested;
  const absolute = path.resolve(expanded);
  return yield* fs.realPath(absolute).pipe(Effect.orElseSucceed(() => absolute));
});

/** Anything that names a place rather than a project: absolute, relative, `~` or with separators. */
export const looksLikePath = (value: string) =>
  value === "." ||
  value === ".." ||
  value.startsWith("/") ||
  value.startsWith("~") ||
  value.startsWith(`.${path.sep}`) ||
  value.startsWith(`..${path.sep}`) ||
  value.includes(path.sep);

/** How a command names the project it reads from. */
export interface ProjectSelection {
  readonly projectId: Option.Option<string>;
  readonly project: Option.Option<string>;
  /** The directory the command runs in, used when neither flag names a project. */
  readonly cwd: string;
}

/**
 * `--project-id` exactly, else `--project` as a root path or a name, else the registered project
 * the working directory sits in. None of those resolving refuses the command: without a project
 * there is no scope that says which memory may be read.
 */
export const resolveProjectId = Effect.fn("cli.resolveProjectId")(function* (
  selection: ProjectSelection,
) {
  // Hidden projects keep their memory and stay searchable, so they stay addressable here.
  const projects = yield* Projects;

  if (Option.isSome(selection.projectId)) {
    const wanted = selection.projectId.value;
    return yield* projects.get(wanted).pipe(
      Effect.map((project) => project.id),
      Effect.catchTag("ProjectNotFound", () =>
        Effect.fail(
          CliFailure.make({
            code: "project_not_found",
            detail: { projectId: wanted, hint: projectHint },
          }),
        ),
      ),
    );
  }

  if (Option.isSome(selection.project)) {
    const reference = selection.project.value;
    if (looksLikePath(reference)) {
      const candidate = yield* canonicalPath(reference);
      // A folder inside a registered project resolves to that project, not its parent.
      const byRoot = yield* projects.deepestContaining(candidate);
      if (Option.isSome(byRoot)) return byRoot.value.id;
      return yield* CliFailure.make({
        code: "project_not_found",
        detail: { project: reference, resolvedPath: candidate, hint: projectHint },
      });
    }
    const byName = yield* projects.findByName(reference);
    if (Option.isSome(byName)) return byName.value.id;
    return yield* CliFailure.make({
      code: "project_not_found",
      detail: { project: reference, hint: projectHint },
    });
  }

  const here = yield* projects.deepestContaining(yield* canonicalPath(selection.cwd));
  if (Option.isSome(here)) return here.value.id;
  return yield* CliFailure.make({
    code: "project_not_found",
    detail: { cwd: selection.cwd, hint: projectHint },
  });
});
