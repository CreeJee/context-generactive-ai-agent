/**
 * A Goal state is stored as rows:
 * a revision holds its phase, Goal and Plan and how many of its
 * session's history events it has, and `session_goal_states` names the session's latest revision.
 */

/**
 * The state a revision holds, as the JSON `decodeStoredGoalState` reads. `revision` is the alias of
 * `goal_state_revisions` in the query: an internal constant, never request input.
 */
export const revisionStateSql = (revision: string) => `json_object(
  'phase', ${revision}.phase,
  'goal', json(${revision}.goal_json),
  'plan', json(${revision}.plan_json),
  'history', json((SELECT json_group_array(json_object(
      'sequence', e.sequence, 'at', e.at, 'kind', e.kind, 'detail', e.detail) ORDER BY e.sequence)
    FROM goal_history_events e
    WHERE e.session_id = ${revision}.session_id AND e.sequence <= ${revision}.history_length)))`;

/**
 * The sessions' current states: `session_goal_states` as `w` and its latest revision as `r`, joined
 * for a query that reads `${revisionStateSql("r")}`.
 */
export const currentStatesSql = `session_goal_states w
  JOIN goal_state_revisions r ON r.id = w.revision_id`;
