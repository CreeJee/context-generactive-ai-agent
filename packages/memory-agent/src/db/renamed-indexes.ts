import { Effect, HashMap, Option, Schema } from "effect";
import { SqlClient, SqlSchema } from "effect/sql";

/**
 * The indexes and triggers `vocabularyNamesMigration` left with their old names. SQLite follows a
 * renamed table or column inside them, but cannot rename one: each is dropped and made again from
 * the text SQLite keeps of it.
 */
const names = HashMap.make(
  ["edges_to", "memory_links_to"],
  ["imported_nodes_node", "imported_memory_entries_memory_entry"],
  ["interpretations_kind_node", "interpretations_kind_memory_entry"],
  ["interpretations_node", "interpretations_memory_entry"],
  ["lexical_changes_node", "lexical_changes_memory_entry"],
  ["node_refs_ref", "memory_entry_refs_ref"],
  ["node_vector_chunks_embedder", "memory_entry_vector_chunks_embedder"],
  ["nodes_embeddable", "memory_entries_embeddable"],
  ["nodes_meaningful_kind", "memory_entries_meaningful_kind"],
  ["nodes_project", "memory_entries_project"],
  ["nodes_session", "memory_entries_session"],
  ["nodes_tool_call_call", "memory_entries_tool_call_call"],
  ["nodes_tool_result_call", "memory_entries_tool_result_call"],
  ["nodes_topic_label", "memory_entries_topic_label"],
  ["oauth_profiles_one_selected", "accounts_one_selected"],
  ["oauth_profiles_provider", "accounts_provider"],
  ["owner_workflow_clocks_pending", "durable_workflow_clocks_pending"],
  ["owner_workflow_executions_parent", "durable_workflow_executions_parent"],
  ["agent_invocations_task", "agent_invocations_delegation"],
  ["agent_run_attempts_id_task", "agent_run_attempts_id_delegation"],
  ["agent_run_attempts_task", "agent_run_attempts_delegation"],
  ["run_events_task_cursor", "run_events_delegation_cursor"],
  ["work_artifacts_attempt", "agent_delegation_artifacts_attempt"],
  ["work_artifacts_task", "agent_delegation_artifacts_delegation"],
  ["work_tasks_lifecycle", "agent_delegations_lifecycle"],
  ["work_tasks_origin_session", "agent_delegations_origin_session"],
  ["work_tasks_parent", "agent_delegations_parent"],
  ["work_tasks_parent_call", "agent_delegations_parent_call"],
  ["work_tasks_project", "agent_delegations_project"],
  ["workflow_board_changes_session", "goal_board_changes_session"],
  ["workflow_execution_subjects_run", "durable_workflow_subjects_run"],
  ["workflow_execution_subjects_session", "durable_workflow_subjects_session"],
  ["workflow_executions_state", "goal_executions_state"],
  ["workflow_new_goal_requests_one_pending", "new_goal_requests_one_pending"],
  ["workflow_run_bindings_session", "goal_run_bindings_session"],
  ["workflow_run_log_entries_run", "run_log_entries_run"],
  ["workflow_revisions_goal", "goal_state_revisions_goal"],
  ["workflow_state_revisions_session", "goal_state_revisions_session"],
  ["node_vector_chunks_removal", "memory_entry_vector_chunks_removal"],
  ["node_vectors_remove_chunks", "memory_entry_vectors_remove_chunks"],
  ["nodes_lexical_delete", "memory_entries_lexical_delete"],
  ["nodes_lexical_insert", "memory_entries_lexical_insert"],
  ["nodes_lexical_update", "memory_entries_lexical_update"],
  ["workflow_goal_identity_catalog", "goal_identity_catalog"],
  ["workflow_goal_identity_owner_update", "goal_identity_owner_update"],
  ["workflow_goal_instances_no_delete", "goal_instances_no_delete"],
  ["workflow_goal_instances_no_update", "goal_instances_no_update"],
  ["workflow_run_bindings_no_update", "goal_run_bindings_no_update"],
  ["workflow_run_bindings_owner_insert", "goal_run_bindings_owner_insert"],
);

const Definition = Schema.Struct({ name: Schema.String, type: Schema.String, sql: Schema.String });

/** Runs after the SQL of `vocabularyNamesMigration` named the tables and the columns. */
export const renameIndexesAndTriggers = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const definitions = yield* SqlSchema.findAll({
    Request: Schema.Void,
    Result: Definition,
    execute: () => sql`SELECT name, type, sql FROM sqlite_schema
      WHERE type IN ('index', 'trigger') AND ${sql.in("name", [...HashMap.keys(names)])}`,
  })();
  yield* Effect.forEach(
    definitions,
    ({ name, type, sql: definition }) =>
      Effect.andThen(
        sql`DROP ${sql.literal(type)} ${sql(name)}`,
        // The name comes first in the text, before the table it is on.
        sql.unsafe(
          definition.replace(
            new RegExp(`\\b${name}\\b`),
            Option.getOrElse(HashMap.get(names, name), () => name),
          ),
        ),
      ),
    { discard: true, concurrency: 1 },
  );
});
