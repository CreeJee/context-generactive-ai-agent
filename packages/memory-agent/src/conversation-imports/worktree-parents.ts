import { Schema } from "effect";
import { SqlClient, SqlSchema } from "effect/sql";

/**
 * Every registered root, hidden ones included, with the folders it was seen making worktrees in
 * on earlier passes: what `ProjectWorktrees.forRoots` places folders against.
 */
export const readKnownRoots = (sql: SqlClient.SqlClient) =>
  SqlSchema.findAll({
    Request: Schema.Void,
    Result: Schema.Struct({
      root: Schema.String,
      worktreeParents: Schema.fromJsonString(Schema.Array(Schema.String)),
    }),
    execute: () => sql`
      SELECT project.root,
        (SELECT json_group_array(worktree_parent.parent) FROM worktree_parents worktree_parent
          WHERE worktree_parent.project_id = project.id) AS "worktreeParents"
      FROM projects project ORDER BY project.created_at, project.id`,
  });

/** Keeps the folders git showed each registered root making worktrees in. */
export const keepWorktreeParents = (sql: SqlClient.SqlClient) =>
  SqlSchema.void({
    Request: Schema.fromJsonString(
      Schema.Array(Schema.Struct({ root: Schema.String, parents: Schema.Array(Schema.String) })),
    ),
    // `WHERE true` keeps SQLite from reading ON CONFLICT as the join's ON.
    execute: (seen) => sql`
      INSERT INTO worktree_parents (project_id, parent)
      SELECT project.id, parent.value
      FROM json_each(${seen}) worktree
      JOIN projects project ON project.root = json_extract(worktree.value, '$.root')
      JOIN json_each(worktree.value, '$.parents') parent
      WHERE true
      ON CONFLICT DO NOTHING`,
  });
