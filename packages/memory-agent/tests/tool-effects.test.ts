import { Effect, HashSet } from "effect";
import { expect } from "vite-plus/test";
import { KanbanTools } from "../src/kanban/tools.ts";
import { recordCardVerdict, yieldCard } from "../src/kanban/subagent-card-agent.ts";
import { ProgressMemos } from "../src/memory/progress-memo.ts";
import { ProjectCommands } from "../src/projects/commands.ts";
import { ProjectVocabularyTerms } from "../src/projects/vocabulary-terms.ts";
import { SessionDispatches } from "../src/sessions/dispatches.ts";
import { Subagents } from "../src/subagents/subagents.ts";
import { ApprovedTools } from "../src/tools/approved.ts";
import { BackgroundTasks } from "../src/tools/background.ts";
import { CodeTools } from "../src/tools/code.ts";
import { approvalRequiredToolNames } from "../src/tools/definitions.ts";
import {
  builtinToolEffects,
  builtinToolWorkFolder,
  readOnlyToolNames,
} from "../src/tools/effects.ts";
import { FileTools } from "../src/tools/files.ts";
import { kagiToolNames } from "../src/tools/kagi.ts";
import { MemoryToolScope, MemoryTools } from "../src/tools/memory.ts";
import { OutsideTools } from "../src/tools/outside.ts";
import { listReportEvidence, readReportItem } from "../src/tools/report-evidence.ts";
import { SkillTools } from "../src/tools/skills.ts";
import { WebTools } from "../src/tools/web-fetch.ts";
import { recordAssumption } from "../src/workflow/question-tools.ts";
import { WorkflowTools } from "../src/workflow/tools.ts";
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
        const outside = (yield* OutsideTools).toolsFor(project);
        const approved = (yield* ApprovedTools).toolsFor(project, session.id);
        const skills = yield* (yield* SkillTools).toolsFor(project, session.id);
        const web = yield* (yield* WebTools).runTools;
        const workflowTools = yield* WorkflowTools;
        const workflow = (["chat", "planning", "running", "completed"] as const).flatMap((phase) =>
          workflowTools.toolsFor(session.id, phase, binding.runId),
        );
        const kanban = (yield* KanbanTools).toolsFor(session.id, binding.runId);
        const background = (yield* BackgroundTasks).toolsFor(session.id);
        const memos = (yield* ProgressMemos).toolFor(binding);
        const commands = (yield* ProjectCommands).toolFor(project.id);
        const terms = (yield* ProjectVocabularyTerms).toolFor(project.id);
        const notify = (yield* SessionDispatches).notifyToolFor({
          projectId: project.id,
          fromSessionId: session.id,
          fromRunId: binding.runId,
          needsApproval: true,
          wake: () => Effect.void,
          left: () => Effect.void,
        });
        const children = yield* (yield* Subagents).toolsFor({
          project,
          sessionId: session.id,
          runId: binding.runId,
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
          ...kanban.map((entry) => entry.tool.name),
          ...background.map((entry) => entry.tool.name),
          memos.tool.name,
          commands.tool.name,
          terms.tool.name,
          notify.tool.name,
          listReportEvidence.name,
          readReportItem.name,
          ...children.tools.map((entry) => entry.tool.name),
          programs.runCode.tool.name,
          ...kagiToolNames,
          recordCardVerdict.name,
          yieldCard.name,
          recordAssumption.name,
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
    "acknowledgements, durable writes, billable and unknown tools are never settled as pure reads",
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
          "get_subagent_reports",
          "wait_subagents",
          "list_report_evidence",
          "read_report_item",
        ].forEach((name) => expect(HashSet.has(readOnlyToolNames, name)).toBe(true));
      }),
  );
});
