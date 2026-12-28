import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import {
  Array as EffectArray,
  Clock,
  Context,
  Data,
  DateTime,
  Effect,
  Layer,
  Match,
  Option,
  Order,
  Schema,
} from "effect";
import { Digest, SecureRandom } from "effect/crypto";
import { Hex } from "effect/encoding";
import { SqlClient, SqlSchema } from "effect/sql";

/**
 * Skills the app keeps in its own storage, apart from any git checkout (decisions.md "에이전트가
 * 저장한 스킬은 앱 저장소에 후보로 두고, 검토를 통과한 것만 정식 스킬로 올린다 (2026-11-12)"):
 *
 * - A candidate is a skill folder found in the user's checkout; no run sees it before a review
 *   promotes it. Older versions also saved a conversation's own candidates (`session_id`); that
 *   conversation, with its Goal's cards and verifiers, still sees the ones saved then.
 * - A promoted skill passed a review; every run of the project sees it.
 *
 * `git clean`, a stash or a branch switch in the user's folder leaves both as they are.
 */

/** A skill folder's text files by their path inside the folder: SKILL.md, scripts/run.sh, …. */
export const SkillFiles = Schema.Record(Schema.String, Schema.String);
export type SkillFiles = typeof SkillFiles.Type;

/** Found in the user's folder: a skill another agent or the user wrote, or a changed copy. */
const FoundOrigin = Schema.Literals(["outside", "edited"]);
export type FoundOrigin = typeof FoundOrigin.Type;

export type StoredSkill = Data.TaggedEnum<{
  candidate: {
    readonly name: string;
    readonly files: SkillFiles;
    readonly contentSha256: string;
  };
  promoted: {
    readonly name: string;
    readonly files: SkillFiles;
    readonly contentSha256: string;
  };
}>;
export const StoredSkill = Data.taggedEnum<StoredSkill>();

/** A skill a run sees, from the conversation's candidates or the project's promoted skills. */
const VisibleRow = Schema.Struct({
  kind: Schema.Literals(["candidate", "promoted"]),
  name: Schema.String,
  files: Schema.fromJsonString(SkillFiles),
  contentSha256: Schema.String,
});

/** A found candidate no review has read as it is now. */
const UnreviewedRow = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  origin: FoundOrigin,
  files: Schema.fromJsonString(SkillFiles),
  contentSha256: Schema.String,
});
export type UnreviewedCandidate = typeof UnreviewedRow.Type;

/** A skill folder in the user's folder that the app found and keeps as a candidate. */
export interface FoundFolder {
  readonly name: string;
  readonly files: SkillFiles;
}

/** A promoted skill with the content the app last copied to the user's folder. */
const PromotedCopyRow = Schema.Struct({
  name: Schema.String,
  files: Schema.fromJsonString(SkillFiles),
  contentSha256: Schema.String,
  copySha256: Schema.NullOr(Schema.String),
});
export type PromotedCopy = typeof PromotedCopyRow.Type;

/** The folders found now, as the JSON array `syncFound` reads back with json_each. */
const encodeFoundFolders = Schema.encodeEffect(
  Schema.fromJsonString(
    Schema.Array(
      Schema.Struct({
        id: Schema.String,
        name: Schema.String,
        files: Schema.String,
        contentSha256: Schema.String,
      }),
    ),
  ),
);

const byPath = Order.mapInput(Order.String, (entry: readonly [string, string]) => entry[0]);
const encodeEntries = Schema.encodeEffect(
  Schema.fromJsonString(Schema.Array(Schema.Tuple([Schema.String, Schema.String]))),
);
const encodeFiles = Schema.encodeEffect(Schema.fromJsonString(SkillFiles));

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const digest = yield* Digest.Digest;
  const random = yield* SecureRandom.SecureRandom;

  const now = Effect.map(Clock.currentTimeMillis, (millis) =>
    DateTime.formatIso(DateTime.makeUnsafe(millis)),
  );

  /** The same files always hash the same: paths in order, each with its text. */
  const contentSha256 = Effect.fnUntraced(function* (files: SkillFiles) {
    const entries = EffectArray.sort(Object.entries(files), byPath);
    const text = yield* encodeEntries(entries);
    return Hex.encode(yield* digest.digest(Digest.sha256, new TextEncoder().encode(text)));
  });

  // Without a conversation no candidate matches `session_id = NULL`, so only promoted skills show.
  const selectVisible = SqlSchema.findAll({
    Request: Schema.Struct({ projectId: Schema.String, sessionId: Schema.NullOr(Schema.String) }),
    Result: VisibleRow,
    execute: ({ projectId, sessionId }) => sql`
      SELECT 'candidate' AS "kind", candidate.name AS "name", candidate.files_json AS "files",
        candidate.content_sha256 AS "contentSha256"
      FROM skill_candidates candidate
      WHERE candidate.project_id = ${projectId} AND candidate.session_id = ${sessionId}
      UNION ALL
      SELECT 'promoted', promoted.name, promoted.files_json, promoted.content_sha256
      FROM promoted_skills promoted
      WHERE promoted.project_id = ${projectId} AND NOT EXISTS (
        SELECT 1 FROM skill_candidates candidate
        WHERE candidate.project_id = promoted.project_id
          AND candidate.session_id = ${sessionId} AND candidate.name = promoted.name)
      ORDER BY "name"`,
  });
  const selectUnreviewedFound = SqlSchema.findAll({
    Request: Schema.String,
    Result: UnreviewedRow,
    execute: (projectId) => sql`
      SELECT id, name, origin, files_json AS files, content_sha256 AS contentSha256
      FROM skill_candidates
      WHERE project_id = ${projectId} AND session_id IS NULL
        AND reviewed_sha256 IS NOT content_sha256
      ORDER BY name`,
  });

  const selectPromotedCopies = SqlSchema.findAll({
    Request: Schema.String,
    Result: PromotedCopyRow,
    execute: (projectId) => sql`
      SELECT name, files_json AS files, content_sha256 AS contentSha256, copy_sha256 AS copySha256
      FROM promoted_skills WHERE project_id = ${projectId} ORDER BY name`,
  });
  const upsertPromoted = SqlSchema.findOne({
    Request: Schema.Struct({
      projectId: Schema.String,
      name: Schema.String,
      files: Schema.String,
      contentSha256: Schema.String,
      reason: Schema.String,
      at: Schema.String,
    }),
    Result: Schema.Struct({ copy_sha256: Schema.NullOr(Schema.String) }),
    execute: (row) => sql`
      INSERT INTO promoted_skills
        (project_id, name, files_json, content_sha256, reason, promoted_at)
      VALUES (${row.projectId}, ${row.name}, ${row.files}, ${row.contentSha256}, ${row.reason},
        ${row.at})
      ON CONFLICT (project_id, name) DO UPDATE SET files_json = excluded.files_json,
        content_sha256 = excluded.content_sha256, reason = excluded.reason,
        promoted_at = excluded.promoted_at
      RETURNING copy_sha256`,
  });

  return {
    contentSha256,

    /**
     * The skills a run sees: the conversation's candidates, then the promoted skills their names
     * leave. Without a conversation (the settings page), only the promoted ones.
     */
    visible: Effect.fn("AgentSkills.visible")(function* (
      projectId: string,
      sessionId: string | undefined,
    ) {
      const skills = yield* selectVisible({ projectId, sessionId: sessionId ?? null });
      return skills.map((skill): StoredSkill =>
        Match.value(skill.kind).pipe(
          Match.when("candidate", () =>
            StoredSkill.candidate({
              name: skill.name,
              files: skill.files,
              contentSha256: skill.contentSha256,
            }),
          ),
          Match.when("promoted", () =>
            StoredSkill.promoted({
              name: skill.name,
              files: skill.files,
              contentSha256: skill.contentSha256,
            }),
          ),
          Match.exhaustive,
        ),
      );
    }),

    /** The skill folders found in the user's folder that no review has read as they are now. */
    unreviewedFound: (projectId: string) => selectUnreviewedFound(projectId),

    /** The project's promoted skills with what the app last copied to the user's folder. */
    promotedCopies: (projectId: string) => selectPromotedCopies(projectId),

    /**
     * Makes the project's found candidates of `origin` the folders found now: one gone, or changed
     * since, leaves with its review, and one new or changed comes in unreviewed.
     */
    syncFound: Effect.fn("AgentSkills.syncFound")(function* (
      projectId: string,
      origin: FoundOrigin,
      found: ReadonlyArray<FoundFolder>,
    ) {
      const at = yield* now;
      const folders = yield* encodeFoundFolders(
        yield* Effect.forEach(
          found,
          (folder) =>
            Effect.all(
              {
                id: random.uuidV7(),
                name: Effect.succeed(folder.name),
                files: encodeFiles(folder.files),
                contentSha256: contentSha256(folder.files),
              },
              { concurrency: 1 },
            ),
          { concurrency: 1 },
        ),
      );
      yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* sql`
            DELETE FROM skill_candidates
            WHERE project_id = ${projectId} AND session_id IS NULL AND origin = ${origin}
              AND NOT EXISTS (
                SELECT 1 FROM json_each(${folders}) folder
                WHERE json_extract(folder.value, '$.name') = skill_candidates.name
                  AND json_extract(folder.value, '$.contentSha256')
                    = skill_candidates.content_sha256)`;
          yield* sql`
            INSERT OR IGNORE INTO skill_candidates
              (id, project_id, name, session_id, origin, files_json, content_sha256, created_at,
                updated_at)
            SELECT json_extract(folder.value, '$.id'), ${projectId},
              json_extract(folder.value, '$.name'), NULL, ${origin},
              json_extract(folder.value, '$.files'), json_extract(folder.value, '$.contentSha256'),
              ${at}, ${at}
            FROM json_each(${folders}) folder ORDER BY folder.key`;
        }),
      );
    }),

    /** Keeps a candidate as it is, with the review's reason, unless it changed meanwhile. */
    keep: (candidate: UnreviewedCandidate, reason: string) =>
      Effect.flatMap(now, (at) =>
        Effect.asVoid(sql`
          UPDATE skill_candidates SET reviewed_sha256 = ${candidate.contentSha256},
            kept_reason = ${reason}, reviewed_at = ${at}
          WHERE id = ${candidate.id} AND content_sha256 = ${candidate.contentSha256}`),
      ),

    /**
     * Moves a candidate to the project's promoted skills, replacing a promoted one of its name,
     * unless it changed meanwhile. When it moved, returns the content the app last copied to the
     * user's folder for that name, if it copied one.
     */
    promote: Effect.fn("AgentSkills.promote")(function* (
      projectId: string,
      candidate: UnreviewedCandidate,
      reason: string,
    ) {
      const at = yield* now;
      const files = yield* encodeFiles(candidate.files);
      return yield* sql.withTransaction(
        Effect.gen(function* () {
          const moved = yield* sql`
            DELETE FROM skill_candidates
            WHERE id = ${candidate.id} AND content_sha256 = ${candidate.contentSha256}
            RETURNING id`;
          if (moved.length === 0) return Option.none<Option.Option<string>>();
          const copied = yield* upsertPromoted({
            projectId,
            name: candidate.name,
            files,
            contentSha256: candidate.contentSha256,
            reason,
            at,
          });
          return Option.some(Option.fromNullishOr(copied.copy_sha256));
        }),
      );
    }),

    /** Notes the content the app wrote to the user's folder for a promoted skill. */
    copied: (projectId: string, name: string, contentSha256: string) =>
      Effect.asVoid(sql`
        UPDATE promoted_skills SET copy_sha256 = ${contentSha256}
        WHERE project_id = ${projectId} AND name = ${name}`),
  };
});

export class AgentSkills extends Context.Service<AgentSkills, Effect.Success<typeof make>>()(
  "memory-agent/skills/agent-skills/AgentSkills",
) {
  static readonly layer = Layer.effect(AgentSkills, make).pipe(Layer.provide(NodeCrypto.layer));
}
