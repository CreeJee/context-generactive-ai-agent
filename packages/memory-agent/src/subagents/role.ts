import { HashSet } from "effect";
import type { RunTool } from "../tools/run-tool.ts";

const parentToolNames = HashSet.fromIterable([
  "start_new_goal",
  "write_goal",
  "edit_goal",
  "write_plan",
  "edit_plan",
  "close_plan",
  "read_wiki",
  "edit_wiki_overlay",
  "read_plan_code_dependency_analysis",
  "read_domain_questions",
  "edit_domain_questions",
  // A child keeps a memo of its own session instead.
  "edit_memo",
]);

/** Children report local progress; the parent owns session planning and final adoption. */
export const childRunTools = (tools: ReadonlyArray<RunTool>) =>
  tools.filter(({ tool }) => !HashSet.has(parentToolNames, tool.name));
