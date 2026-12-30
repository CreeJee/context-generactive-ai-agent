import { Effect, HashSet } from "effect";
import { expect } from "vite-plus/test";
import { BoardTools } from "../src/goal-board/tools.ts";
import {
  recordVerificationResult,
  requestGoalTaskDecision,
} from "../src/goal-board/goal-task-agent-runner.ts";
import { AgentProgressMemos } from "../src/memory/progress-memo.ts";
import { ProjectCommands } from "../src/projects/commands.ts";
import { ProjectVocabulary } from "../src/projects/project-vocabulary.ts";
import { Subagents } from "../src/subagents/subagents.ts";
import { ApprovedTools } from "../src/tools/approved.ts";
import { CodeTools } from "../src/tools/code.ts";
import { approvalRequiredToolNames } from "../src/tools/definitions.ts";
import {
  builtinToolEffects,
  builtinToolWorkFolder,
  readOnlyToolNames,
} from "../src/tools/effects.ts";
import { FileTools } from "../src/tools/files.ts";

import { MemoryToolScope, MemoryTools } from "../src/tools/memory.ts";
import { ProjectExternalFileTools } from "../src/tools/outside-project.ts";
import { SkillTools } from "../src/tools/skills.ts";
import { WebTools } from "../src/tools/web-page.ts";
import { recordAgentAssumption } from "../src/goals/question-tools.ts";
import { GoalTools } from "../src/goals/tools.ts";
import { TestEnv, testAgent } from "./support/test-env.ts";

const unclassified = (names: readonly string[]) =>
  names.filter((name) => !Object.hasOwn(builtinToolEffects, name));

testAgent()("builtin tool effects", (it) => {
  it.effect(
    "every live runtime built-in tool has an explicit owner effect and work-folder decision",
    () =>
      Effect.gen(function* () {
        const { project, session } = yield* TestEnv;
        const binding = {
          projectId: project.id,
          sessionId: session.id,
          runId: "tool-effects-run",
        };
        const memory = (yield* MemoryTools).toolsFor(
          binding,
          MemoryToolScope.Project(),
          Effect.succeed([]),
        );
        const files = (yield* FileTools).toolsFor(project);
        const outside = (yield* ProjectExternalFileTools).toolsFor(project);
        const approved = (yield* ApprovedTools).toolsFor(project);
        const skills = yield* (yield* SkillTools).toolsFor(project, session.id);
        const web = yield* (yield* WebTools).runTools;
        const goalTools = yield* GoalTools;
        const workflow = (["chat", "planning", "running", "completed"] as const).flatMap((phase) =>
          goalTools.toolsFor(session.id, phase, binding.runId),
        );
        const boardTools = (yield* BoardTools).toolsFor(session.id, binding.runId);
        const memos = (yield* AgentProgressMemos).toolFor(binding);
        const commands = (yield* ProjectCommands).toolFor(project.id);
        const editVocabulary = (yield* ProjectVocabulary).toolFor(project.id);
        const children = yield* (yield* Subagents).toolsFor({
          project,
          sessionId: session.id,
          parentRunId: binding.runId,
          selection: { provider: "openai", model: "fast-1", reasoningEffort: "low" },
          abortSignal: yield* Effect.abortSignal,
          tools: [],
          systemPrompts: [],
          approvalTools: HashSet.empty(),
        });
        const programs = (yield* CodeTools).forRunTools([], {
          asking: HashSet.empty(),
          needsApproval: false,
        });

        const registered = HashSet.fromIterable<string>([
          ...memory.map((entry) => entry.tool.name),
          ...files.map((entry) => entry.tool.name),
          ...outside.map((entry) => entry.tool.name),
          ...approved.map((entry) => entry.tool.name),
          ...skills.tools.map((entry) => entry.tool.name),
          ...web.map((entry) => entry.tool.name),
          ...workflow.map((entry) => entry.tool.name),
          ...boardTools.map((entry) => entry.tool.name),
          memos.tool.name,
          commands.tool.name,
          editVocabulary.tool.name,
          ...children.tools.map((entry) => entry.tool.name),
          programs.runCode.tool.name,
          "kagi_search",
          "kagi_extract",
          recordVerificationResult.name,
          requestGoalTaskDecision.name,
          recordAgentAssumption.name,
        ]);

        const registeredList = Array.from(registered);
        expect(unclassified(registeredList)).toEqual([]);
        expect(
          Object.keys(builtinToolEffects).filter((name) => !HashSet.has(registered, name)),
        ).toEqual([]);
        expect(
          Object.keys(builtinToolWorkFolder).filter((name) => !HashSet.has(registered, name)),
        ).toEqual([]);
        expect(unclassified([...registeredList, "new_unclassified_tool"])).toEqual([
          "new_unclassified_tool",
        ]);
        for (const name of approvalRequiredToolNames) {
          expect(Object.hasOwn(builtinToolEffects, name)).toBe(true);
          expect(
            Object.entries(builtinToolEffects).find(([toolName]) => toolName === name)?.[1],
          ).toBe("effectful");
        }
      }),
  );

  it.effect(
    "acknowledgements, durable writes, billable and unknown tools are never treated as pure reads",
    () =>
      Effect.sync(() => {
        [
          "kagi_search",
          "kagi_extract",
          "cancel_background_task",
          "adopt_subagent_reports",
          "use_promoted_memory",
          "mcp_server__read_sounding_tool",
          "new_tool",
        ].forEach((name) => expect(HashSet.has(readOnlyToolNames, name)).toBe(false));
        [
          "find_memory",
          "get_background_result",
          "get_subagent_report",
          "read_subagent_reports",
          "wait_subagents",
          "list_report_evidence",
          "read_report_item",
        ].forEach((name) => expect(HashSet.has(readOnlyToolNames, name)).toBe(true));
      }),
  );
});
