import { HashSet, Iterable } from "effect";

/** Explicit owner execution contracts, not inferred from prefixes or tool descriptions.
 * Unknown/custom/MCP tools remain effectful. The source registration coverage test requires
 * a decision for every new built-in; changing a contract requires checking the implementation.
 */
export const builtinToolEffects = {
  find_memory: "read",
  read_evidence: "read",
  trace_evidence: "read",
  read_tool_result: "read",
  // Filesystem paging/snapshot caches do not acknowledge or change domain state.
  list_files: "read",
  search_files: "read",
  read_file: "read",
  write_file: "effectful",
  edit_file: "effectful",
  delete_file: "effectful",
  list_outside_files: "read",
  read_outside_file: "read",
  search_outside_file: "read",
  write_outside_file: "effectful",
  delete_outside_file: "effectful",
  save_code_skill: "effectful",
  // A script that only looks still starts a host process and may write temporary folders.
  run_command: "effectful",
  find_skill: "read",
  read_skill: "read",
  // A program may call any of the run's effectful tools.
  run_code: "effectful",
  // Remote calls can incur charges even when the response fails.
  kagi_search: "effectful",
  kagi_extract: "effectful",
  // A remote GET changes no domain state and costs nothing (unlike the billed Kagi calls).
  web_fetch: "read",
  delegate_to_agent: "effectful",
  get_background_result: "read",
  cancel_background_task: "effectful",
  run_subagent: "effectful",
  resume_subagent: "effectful",
  get_subagent_reports: "read",
  // Writes the session's progress memo, a memory record.
  update_memo: "effectful",
  // Report-session evidence tools only perform scoped SELECTs and redaction.
  list_report_evidence: "read",
  read_report_item: "read",
  start_new_goal: "effectful",
  update_goal: "effectful",
  edit_goal: "effectful",
  update_plan: "effectful",
  edit_plan: "effectful",
  close_plan: "effectful",
  // Kanban board reads only SELECT; every board edit saves a change with the run as its author.
  read_kanban_board: "read",
  edit_kanban_board: "effectful",
  // Wiki reads only SELECT and read git; an Overlay edit saves a wiki entry for the Goal.
  read_wiki: "read",
  resolve_plan_graph: "read",
  edit_wiki_overlay: "effectful",
  // A card verifier's verdict decides whether the card is integrated.
  record_card_verdict: "effectful",
  // Content-only handover, but the dispatch row it inserts is durable, so the response settles
  // before it runs; its refusals write nothing and are recorded through `refused`. A wake also
  // starts a run in the other conversation.
  notify_session: "effectful",
  // Changes the project's command list, which later runs read.
  save_project_commands: "effectful",
  // Changes the project's term list, which later runs and cards read.
  save_project_terms: "effectful",
  yield_card: "effectful",
  read_goal_questions: "read",
  edit_goal_questions: "effectful",
  record_assumption: "effectful",
} as const satisfies Record<string, "read" | "effectful">;

/**
 * Whether a built-in's call can change files in the project's work folder, which a point to go back
 * to is taken before (`checkpoints/work-checkpoints.ts`). Every built-in has a row, so a new tool
 * cannot be left out. `changes_when_approval_required` is a tool whose plan exempts harmless calls
 * from approval (`CallPlan.WithoutApproval`): only its other calls change files. A tool that runs an agent or a program
 * counts as changing, for what that may call.
 */
export const builtinToolWorkFolder = {
  find_memory: "keeps",
  read_evidence: "keeps",
  trace_evidence: "keeps",
  read_tool_result: "keeps",
  list_files: "keeps",
  search_files: "keeps",
  read_file: "keeps",
  write_file: "changes",
  edit_file: "changes",
  delete_file: "changes",
  list_outside_files: "keeps",
  read_outside_file: "keeps",
  search_outside_file: "keeps",
  write_outside_file: "changes",
  delete_outside_file: "changes",
  save_code_skill: "changes",
  // A script that only looks is planned without approval (`CallPlan.WithoutApproval`); any other script may write.
  run_command: "changes_when_approval_required",
  find_skill: "keeps",
  read_skill: "keeps",
  run_code: "changes",
  kagi_search: "keeps",
  kagi_extract: "keeps",
  web_fetch: "keeps",
  delegate_to_agent: "changes",
  get_background_result: "keeps",
  cancel_background_task: "keeps",
  run_subagent: "changes",
  resume_subagent: "changes",
  get_subagent_reports: "keeps",
  update_memo: "keeps",
  list_report_evidence: "keeps",
  read_report_item: "keeps",
  start_new_goal: "keeps",
  update_goal: "keeps",
  edit_goal: "keeps",
  update_plan: "keeps",
  edit_plan: "keeps",
  close_plan: "keeps",
  read_kanban_board: "keeps",
  edit_kanban_board: "keeps",
  read_wiki: "keeps",
  resolve_plan_graph: "keeps",
  edit_wiki_overlay: "keeps",
  record_card_verdict: "keeps",
  notify_session: "keeps",
  save_project_commands: "keeps",
  save_project_terms: "keeps",
  yield_card: "keeps",
  read_goal_questions: "keeps",
  edit_goal_questions: "keeps",
  record_assumption: "keeps",
} as const satisfies Record<
  keyof typeof builtinToolEffects,
  "changes" | "changes_when_approval_required" | "keeps"
>;

const workFolderNames = (effect: "changes" | "changes_when_approval_required") =>
  HashSet.fromIterable(
    Iterable.map(
      Iterable.filter(Object.entries(builtinToolWorkFolder), ([, has]) => has === effect),
      ([name]) => name,
    ),
  );
const changing = workFolderNames("changes");
const changingWhenApprovalRequired = workFolderNames("changes_when_approval_required");

/**
 * Whether a call can change the work folder. `requiresApproval` is false when the tool's
 * `CallPlan` exempted a read-only call (`PlannedCall`). MCP tools and other names that are not
 * built-ins do not count.
 */
export const changesWorkFolder = (call: {
  readonly name: string;
  readonly requiresApproval: boolean;
}) =>
  HashSet.has(changing, call.name) ||
  (call.requiresApproval && HashSet.has(changingWhenApprovalRequired, call.name));

/** Built-ins since replaced, whose calls are still in recorded runs and history. */
const retiredToolEffects = {
  // Replaced by get_subagent_reports with one attempt.
  get_subagent_report: "read",
  // Replaced by read_tool_result: a subagent's session is recorded in memory like any other.
  read_subagent_tool_result: "read",
  // Replaced by save_code_skill, which also saves ts skills.
  save_shell_skill: "effectful",
  // Replaced by completion notifications and their follow-up; it only read status.
  wait_subagents: "read",
  // Removed with report adoption and memory promotion; they saved claims and promotions.
  adopt_subagent_reports: "effectful",
  promote_memory_candidate: "effectful",
  use_promoted_memory: "effectful",
} as const satisfies Record<string, "read" | "effectful">;

export const readOnlyToolNames = HashSet.fromIterable(
  Iterable.map(
    Iterable.filter(
      Object.entries({ ...builtinToolEffects, ...retiredToolEffects }),
      ([, effect]) => effect === "read",
    ),
    ([name]) => name,
  ),
);
