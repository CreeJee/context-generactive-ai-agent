import { Array as Arr, Cause, Clock, DateTime, Effect, FileSystem, Option, Schema } from "effect";
import { SqlClient, SqlSchema } from "effect/sql";
import { failureTags } from "../runtime/logged-failures.ts";
import { path } from "../runtime/synchronous-path.ts";
import { SkillFiles } from "./agent-skills.ts";

/**
 * Stored sh skills that could not be saved as they are any more, removed once when the app starts.
 * A sh skill stays approved for every later run, so one that a newer rule refuses to save would
 * otherwise keep its place in the skill list. SQL cannot read a script, so this is code and not a
 * migration.
 */

/** Why a stored sh skill is removed: the refusal a save of the same script would get now. */
export const RemovalReason = Schema.Literals([
  "runs_arguments",
  "only_looks",
  "builtin_overlap",
  "project_command",
]);
export type RemovalReason = typeof RemovalReason.Type;

/** A removed skill as the backup file keeps it, enough to save it again by hand. */
const RemovedSkill = Schema.Struct({
  table: Schema.Literals(["promoted", "candidate"]),
  projectId: Schema.String,
  name: Schema.String,
  reason: RemovalReason,
  files: SkillFiles,
});
const encodeBackup = Schema.encodeEffect(
  Schema.fromJsonString(
    Schema.Struct({ removedAt: Schema.String, skills: Schema.Array(RemovedSkill) }),
  ),
);

const StoredRow = Schema.Struct({
  id: Schema.String,
  projectId: Schema.String,
  name: Schema.String,
  files: Schema.String,
});
const decodeFiles = Schema.decodeUnknownOption(Schema.fromJsonString(SkillFiles));

/** The folder below the app's storage that keeps what was removed. */
export const removedSkillsFolder = "removed-skills";

/**
 * Removes the promoted skills, and the candidates conversations saved, whose sh script `judgeFor`
 * gives a reason for, in one transaction. What is removed is first written to a file below
 * `storageRoot`; when that fails nothing is removed. Any failure is logged and the app starts all
 * the same. A skill folder found in the user's project is left alone: its row only mirrors the
 * folder, and the next look at the folder would bring it back.
 */
export const removeOutdatedShSkills = Effect.fn("CodeSkills.removeOutdatedShSkills")(function* <
  E,
  R,
>(options: {
  readonly storageRoot: string;
  /** For one project, why a sh script of its skills would be refused if saved now. */
  readonly judgeFor: (
    projectId: string,
  ) => Effect.Effect<(script: string) => Option.Option<RemovalReason>, E, R>;
}) {
  const sql = yield* SqlClient.SqlClient;
  const fs = yield* FileSystem.FileSystem;
  const promoted = SqlSchema.findAll({
    Request: Schema.Void,
    Result: StoredRow,
    execute: () => sql`
        SELECT name AS id, project_id AS projectId, name, files_json AS files
        FROM promoted_skills`,
  });
  const candidates = SqlSchema.findAll({
    Request: Schema.Void,
    Result: StoredRow,
    execute: () => sql`
        SELECT id, project_id AS projectId, name, files_json AS files
        FROM skill_candidates WHERE origin = 'saved'`,
  });
  yield* sql
    .withTransaction(
      Effect.gen(function* () {
        const stored = [
          ...(yield* promoted()).map((row) => ({
            ...row,
            table: "promoted" as const,
            remove: sql`
              DELETE FROM promoted_skills
              WHERE project_id = ${row.projectId} AND name = ${row.name}`,
          })),
          ...(yield* candidates()).map((row) => ({
            ...row,
            table: "candidate" as const,
            remove: sql`DELETE FROM skill_candidates WHERE id = ${row.id}`,
          })),
        ];
        // A skill with a ts program runs that one; its sh file, if any, never runs.
        const shSkills = stored.flatMap((row) =>
          Option.match(decodeFiles(row.files), {
            onNone: () => [],
            onSome: (files) => {
              const script = files["scripts/run.sh"];
              return script === undefined || files["scripts/run.ts"] !== undefined
                ? []
                : [{ ...row, files, script }];
            },
          }),
        );
        const judges = yield* Effect.forEach(
          Arr.dedupe(shSkills.map(({ projectId }) => projectId)),
          (projectId) => Effect.map(options.judgeFor(projectId), (judge) => ({ projectId, judge })),
          { concurrency: 1 },
        );
        const outdated = shSkills.flatMap((skill) =>
          Option.match(
            Option.flatMap(
              Arr.findFirst(judges, ({ projectId }) => projectId === skill.projectId),
              ({ judge }) => judge(skill.script),
            ),
            { onNone: () => [], onSome: (reason) => [{ ...skill, reason }] },
          ),
        );
        if (!Arr.isReadonlyArrayNonEmpty(outdated)) return;
        const removedAt = DateTime.formatIso(DateTime.makeUnsafe(yield* Clock.currentTimeMillis));
        const folder = path.join(options.storageRoot, removedSkillsFolder);
        yield* fs.makeDirectory(folder, { recursive: true });
        yield* fs.writeFileString(
          path.join(folder, `${removedAt.replaceAll(":", "-")}.json`),
          yield* encodeBackup({
            removedAt,
            skills: outdated.map(({ table, projectId, name, reason, files }) => ({
              table,
              projectId,
              name,
              reason,
              files,
            })),
          }),
        );
        yield* Effect.forEach(outdated, ({ remove }) => remove, { discard: true, concurrency: 1 });
        yield* Effect.logInfo("argument_running_skills_removed", {
          count: outdated.length,
          skills: outdated.map(({ table, name, reason }) => `${table}:${name}:${reason}`).join(","),
          backup: removedSkillsFolder,
        });
      }),
    )
    .pipe(
      Effect.catchCauseIf(
        (cause) => !Cause.hasInterrupts(cause),
        (cause) =>
          Effect.logWarning("argument_running_skills_removal_failed", {
            error: failureTags(cause),
          }),
      ),
    );
});
