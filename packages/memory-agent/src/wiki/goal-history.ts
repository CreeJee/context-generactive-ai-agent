import { Effect, Schema } from "effect";
import { type SqlClient, SqlSchema } from "effect/sql";
import { sha256 } from "../runtime/synchronous-crypto.ts";
import { GoalWikiHistory } from "./contracts.ts";

export const goalWikiQueries = (sql: SqlClient.SqlClient) => {
  const key = Schema.Struct({ projectId: Schema.String, goalInstanceId: Schema.String });

  // Keep the actual entries, including deletion and no-op writes. Promotion can remove
  // entries, and a later read of Base cannot reconstruct what a person approved.
  const snapshot = (projectId: string, goal: string) => sql`
    WITH own AS (
      SELECT kind, entry_key, entry FROM wiki_overlay_entries
      WHERE project_id = ${projectId} AND goal_instance_id = ${goal}
    ), domains AS (
      SELECT json_extract(coalesce(own.entry,b.entry), '$.slug') AS slug
      FROM own LEFT JOIN wiki_base_entries b ON b.project_id = ${projectId}
        AND b.kind = own.kind AND b.entry_key = own.entry_key
      WHERE own.kind IN ('domain_rule','domain_page')
      UNION SELECT d.value FROM own, json_each(own.entry, '$.relatedDomainSlugs') d
    ), entries AS (
      SELECT own.kind, own.entry_key, b.entry AS old, own.entry AS value, 0 AS dependency
      FROM own LEFT JOIN wiki_base_entries b ON b.project_id = ${projectId}
        AND b.kind = own.kind AND b.entry_key = own.entry_key
      UNION ALL
      SELECT b.kind, b.entry_key, b.entry, b.entry, 1 FROM wiki_base_entries b
      WHERE b.project_id = ${projectId} AND b.kind = 'domain_rule'
        AND (json_extract(b.entry,'$.slug') IN (SELECT slug FROM domains)
          OR EXISTS(SELECT 1 FROM domain_questions q, json_each(q.question_json, '$.affectedRuleIds') ref
             WHERE q.project_id=${projectId} AND q.goal_instance_id=${goal}
               AND ref.value IN (b.entry_key,json_extract(b.entry,'$.ruleId'))))
        AND NOT EXISTS (SELECT 1 FROM own WHERE own.kind=b.kind AND own.entry_key=b.entry_key)
    )
    SELECT (SELECT json_group_array(json_object('id',assumption_id,'summary',summary,'rationale',rationale,'goalTaskId',goal_task_id,'recordedBy',recorded_by) ORDER BY assumption_id)
      FROM agent_assumptions WHERE project_id=${projectId} AND goal_instance_id=${goal}) AS assumptions,
      (SELECT json_group_array(json_object('kind',kind,'key',entry_key,'before',old,
      'after',value,'dependency',json(iif(dependency,'true','false'))) ORDER BY kind, entry_key)
      FROM entries) AS entries,
      (SELECT json_group_array(json_object('id',question_id,'question',json(question_json),
        'answer',json(answer_json)) ORDER BY question_id)
        FROM domain_questions WHERE project_id=${projectId} AND goal_instance_id=${goal}) AS questions`;

  const specVersion = Effect.fn("Wiki.specVersion")(function* (projectId: string, goal: string) {
    const rows = yield* sql<{ readonly version: string }>`
      SELECT json_array(${goal}, entries, questions,
        assumptions,
        (SELECT max(id) FROM wiki_goal_history WHERE project_id=${projectId} AND goal_instance_id=${goal}),
        (SELECT status FROM wiki_overlays WHERE project_id=${projectId} AND goal_instance_id=${goal})
      ) AS version FROM (${snapshot(projectId, goal)})`;
    return sha256(rows[0].version);
  });

  const record = (
    projectId: string,
    goal: string,
    action: typeof GoalWikiHistory.Type.action,
    recordedAt: string,
  ) => sql`
    INSERT INTO wiki_goal_history
      (project_id,goal_instance_id,revision_id,action,base_revision,entries,questions,assumptions,commits,recorded_at)
    SELECT ${projectId},${goal},
      (SELECT max(id) FROM goal_state_revisions WHERE goal_instance_id=${goal}),${action},
      coalesce((SELECT base_revision FROM wiki_base_revisions WHERE project_id=${projectId}),0) + ${action === "promoted" ? 1 : 0},
      entries,questions,assumptions,
      (SELECT json_group_array(t.commit_sha ORDER BY t.goal_task_id) FROM goal_tasks t
        WHERE t.goal_instance_id=${goal} AND t.commit_sha IS NOT NULL AND ${action}='promoted'),
      ${recordedAt}
    FROM (${snapshot(projectId, goal)}) WHERE EXISTS (
      SELECT 1 FROM wiki_overlays WHERE project_id=${projectId} AND goal_instance_id=${goal}
        AND origin='goal' AND status IN ('draft','approved'))`;

  const read = SqlSchema.findAll({
    Request: key,
    Result: Schema.Struct({
      ...GoalWikiHistory.fields,
      entries: Schema.fromJsonString(GoalWikiHistory.fields.entries),
      questions: Schema.fromJsonString(GoalWikiHistory.fields.questions),
      assumptions: Schema.fromJsonString(GoalWikiHistory.fields.assumptions),
      commits: Schema.fromJsonString(GoalWikiHistory.fields.commits),
    }),
    execute: ({ projectId, goalInstanceId }) => sql`
      SELECT h.id,h.revision_id AS revisionId,h.action,h.recorded_at AS recordedAt,
        h.base_revision AS baseRevision,
        json_extract(r.goal_json,'$.statement') AS statement, r.plan_version AS planVersion,
        h.commits,
        (SELECT json_group_array(CAST(a.value AS TEXT) ORDER BY a.key) FROM json_each(h.assumptions) a) AS assumptions,
        (SELECT json_group_array(json_set(e.value,'$.current',b.entry) ORDER BY e.key)
          FROM json_each(h.entries) e LEFT JOIN wiki_base_entries b
          ON b.project_id=h.project_id AND b.kind=e.value->>'kind' AND b.entry_key=e.value->>'key'
        ) AS entries,
        (SELECT json_group_array(CAST(q.value AS TEXT) ORDER BY q.key) FROM json_each(h.questions) q) AS questions
      FROM wiki_goal_history h LEFT JOIN goal_state_revisions r ON r.id=h.revision_id AND r.goal_instance_id=h.goal_instance_id WHERE h.project_id=${projectId} AND h.goal_instance_id=${goalInstanceId}
      ORDER BY h.id DESC`,
  });
  const sources = SqlSchema.findAll({
    Request: Schema.String,
    Result: Schema.Struct({
      goalInstanceId: Schema.String,
      statement: Schema.NullOr(Schema.String),
      recordedAt: Schema.String,
    }),
    execute: (projectId) => sql`
      SELECT h.goal_instance_id AS goalInstanceId, json_extract(r.goal_json,'$.statement') AS statement,
        h.recorded_at AS recordedAt
      FROM wiki_goal_history h LEFT JOIN goal_state_revisions r ON r.id=h.revision_id AND r.goal_instance_id=h.goal_instance_id
      WHERE h.project_id=${projectId} AND h.action='promoted' ORDER BY h.id DESC LIMIT 12`,
  });
  const changedRules = (projectId: string, goal: string) =>
    sql<{ readonly key: string }>`
    WITH approved AS (
      SELECT entries FROM wiki_goal_history WHERE project_id=${projectId} AND goal_instance_id=${goal}
        AND action='approved' ORDER BY id DESC LIMIT 1
    ), prior AS (
      SELECT e.value->>'key' AS name,e.value->>'before' AS value FROM approved, json_each(approved.entries) e
        WHERE e.value->>'kind'='domain_rule'
    ), present AS (
      SELECT e.value->>'key' AS name,e.value->>'before' AS value FROM (${snapshot(projectId, goal)}) s, json_each(s.entries) e
        WHERE e.value->>'kind'='domain_rule'
    )
    SELECT coalesce(prior.name,present.name) AS key FROM prior FULL JOIN present USING(name)
      WHERE prior.value IS NOT present.value AND EXISTS(SELECT 1 FROM approved)
        AND EXISTS (SELECT 1 FROM wiki_overlays WHERE project_id=${projectId} AND goal_instance_id=${goal} AND status='approved')
      ORDER BY key`.pipe(Effect.map((rows) => rows.map((row) => row.key)));
  return { specVersion, record, read, sources, changedRules };
};
