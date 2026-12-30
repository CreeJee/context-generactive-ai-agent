import { HashSet } from "effect";

/**
 * What a Goal task's agent and its verifiers can do. The Goal task agent and the verifiers get the
 * same tools, filtered by these names, and the planner reads the same abilities as text, so a Plan
 * only holds Goal tasks their agents can carry out and checks their verifiers can run. Both also get the
 * read-only tools of the project's MCP servers, and a verifier gets record_verification_result on top.
 */
export const goalTaskToolNames = HashSet.fromIterable([
  "list_files",
  "search_files",
  "read_file",
  "write_file",
  "edit_file",
  "delete_file",
  "list_outside_files",
  "read_outside_file",
  "search_outside_file",
  "write_outside_file",
  "delete_outside_file",
  "run_command",
  "edit_project_commands",
  "find_skill",
  "read_skill",
  "read_evidence",
  "read_tool_result",
]);

/** The abilities above as the planner reads them, with what they mean for the Goal tasks it writes. */
export const goalTaskCapabilities = [
  "What Goal task agents and verifiers can do; write only Goal tasks they can carry out and checks they can run:",
  "- A Goal task agent works in a folder of its own. It reads, writes, edits and deletes files there and reads files elsewhere on the computer; writing outside its folder asks first.",
  "- It runs host commands with the user's own rights; nothing confines them. A script that only looks, such as read-only git, runs at once with run_command. Any other command, such as tests, builds or package installs, asks for approval as the permission mode says with run_command. Its commands may not change git state or name paths outside its folder.",
  "- It starts with the project's command list (how the project runs its tests, build and checks) when the project has one, and adds to it with edit_project_commands. A verifier gets the same tools, reads the same list and runs its lines the same way.",
  "- It and a verifier start with the project vocabulary (what words mean in this project) when the project has one. Neither can change it: write a Goal task's text with its words, and save a word the Goal tasks need with edit_vocabulary, once the user confirmed it, before the Plan.",
  "- It finds the project's skills with find_skill and reads them with read_skill, so a Goal task can follow a skill the project already keeps; the catalog is read from the folder the Goal task works in.",
  "- Of the project's MCP servers it calls only the read-only tools. It cannot change an outside service (publish, deploy, post, open pull requests, write through MCP), change git state, or ask the user.",
  "- A verifier has the Goal task agent's tools, runs checks from the project's command list, finds and reads the same skills, and calls the same read-only MCP tools. It does not fix the work it judges: when it changes the work's files, its verdict does not pass.",
  "- Both read a saved memory record of this project by its memory entry id with read_evidence, and page through a long tool result of this conversation with read_tool_result, so a Goal task may point them at a conversation message or tool result as its source. Neither searches memory.",
  "- Keep work that needs anything else (a change to an outside service or git state, credentials, a person's decision or action) out of the Goal tasks. Do it yourself when your tools and the permission mode allow it; otherwise name it in the Plan's risks as left to the user.",
  "- Word each acceptance criterion so a verifier can check it by reading files or running a command of the project's command list. When a check needs a command the list lacks, say in that Goal task that its agent adds it to the list.",
].join("\n");
