import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import {
  Array as Arr,
  Context,
  Effect,
  FileSystem,
  HashMap,
  HashSet,
  Layer,
  Match,
  Option,
  Path,
  Ref,
  Schema,
} from "effect";
import { everyCallMcpTools, McpServers, mcpInstructionsForMode } from "../mcp/servers.ts";
import { Digest, SecureRandom } from "effect/crypto";
import { Hex } from "effect/encoding";
import { ChildProcessSpawner } from "effect/process";
import { ActiveProvider } from "../providers/active-provider.ts";
import type { GoalModelRole } from "../providers/contracts.ts";
import { ProjectCommands } from "../projects/commands.ts";
import { Projects, type Project } from "../projects/projects.ts";
import { Sessions } from "../sessions/sessions.ts";
import { Subagents } from "../subagents/subagents.ts";
import {
  isDisconnectedRun,
  madeProgress,
  retriedAfter,
  RunStore,
  type StoredRun,
} from "../runs/store.ts";
import { RunFailureCode } from "../runtime/shown-failure.ts";
import { ApprovedTools } from "../tools/approved.ts";
import { approvalRequiredToolNamesFor } from "../tools/definitions.ts";
import { FileTools } from "../tools/files.ts";
import { MemoryTools, MemoryToolScope } from "../tools/memory.ts";
import { ProjectExternalFileTools } from "../tools/outside-project.ts";
import { runTool, type RunTool } from "../tools/run-tool.ts";
import { SkillTools, type SkillToolset } from "../tools/skills.ts";
import type { GoalArtifact, GoalTask } from "../goals/goal-state.ts";
import { goalTaskRulesFor, type GoalTaskRulePhase, type GoalTaskRule } from "../goals/rules.ts";
import { koreanNames } from "../goals/prompts.ts";
import { loadProjectRules } from "../goals/rule-files.ts";
import { goalTaskToolNames } from "../goals/goal-task-capabilities.ts";
import {
  GoalTaskAgent,
  GoalTaskAgentResult,
  VerificationResult,
  GoalTaskVerifier,
  GoalConflictResolver,
  GoalVerifier,
  ExpectedResultVerifier,
  type GoalTaskAgentRun,
  type GoalTaskVerification,
  type GoalConflictResolution,
  type GoalVerification,
  type ExpectedResultVerification,
} from "./goal-task-agent.ts";
import { goalTaskToolProject, GoalTaskWorktrees, type GoalTaskWorktree } from "./worktree.ts";
import {
  GoalTaskFailure,
  GoalTaskDecisionRequestReason,
  VerdictFailure,
  type AgentFailureCode,
} from "./goal-task-failure-reasons.ts";
import { fallbackLogged, logFailure } from "../runtime/logged-failures.ts";
import { PlanMemoryNodes } from "../goals/plan-memory-nodes.ts";
import {
  recordAgentAssumption,
  recordGoalTaskAssumption,
  type RecordAgentAssumptionInput,
} from "../goals/question-tools.ts";
import { GoalStates } from "../goals/goal-state.ts";
import { providerRetryDelay } from "../goals/provider-retry.ts";
import { AgentDelegations, type AttemptHandle } from "../agent-delegations/store.ts";
import { boardRunId } from "./board-run.ts";
import { optionalProperty } from "../optional-property.ts";
import type { WikiView } from "../wiki/contracts.ts";
import { Wiki } from "../wiki/wiki.ts";
import { DomainQuestions } from "../questions/questions.ts";
import {
  forbiddenExportsAt,
  forbiddenExportsNote,
  questionContextText,
  wikiContextText,
} from "./goal-task-wiki.ts";
import { goalTaskChangesTextAt } from "./goal-task-changes.ts";
import { WikiRuleVerification, WikiRuleVerifier } from "./wiki-rule-verification.ts";
import {
  BehavioralTestResult,
  BehavioralTestRunner,
  TestCommand,
} from "./behavioral-test-runner.ts";

/**
 * Production Goal task agents: each Goal task attempt and each verification is a named session subagent
 * whose file tools and commands are rooted at the Goal task worktree, or at the project itself when its
 * Goal tasks run one at a time. The owner commits and merges a worktree Goal task's work; a command of
 * the agent's that would change git state is refused before it runs (`tools/approved.ts`). The
 * instructions hold for both.
 */

const goalTaskInstructions = [
  "You carry out one Goal task of a Goal board. Your file tools are rooted at the folder this Goal task works in.",
  "- Do the Goal task's work in that folder and nowhere else. Other Goal tasks may run at the same time in folders of their own.",
  "- Leave your changes in the files and do not commit, branch, merge or otherwise change git state; the owner handles that after you finish. Commands that change git state are refused here. Read-only git commands (git status, git diff, git log, git show) run at once with run_command.",
  "- Run the checks the Goal task needs (tests, a build, a lint) with the lines of the project's command list: run them with run_command. When the list lacks a check, find its command and add it with edit_project_commands, then run it. The Goal task's verifier reads the same list and runs checks the same way.",
  "- Follow the listed Goal Task Rules and gather the evidence each one requires.",
  "- When the Goal task is done, reply with a short report of what you changed and how you checked it against the acceptance criteria.",
  "- If you cannot finish, say exactly what is missing; do not claim the Goal task is done.",
  "- Call request_goal_task_decision instead of finishing when you should not do the Goal task yourself: MissingPrerequisite when out-of-scope prerequisite work must be done first, TooLarge when the Goal task should be split, RuleUnclear when a rule or decision it depends on is unclear. Put what is needed in its note; your run ends after that step.",
  "- Call record_agent_assumption for a small non-blocking assumption you proceed on (a naming, a default the Goal task leaves open): it is lighter than request_goal_task_decision RuleUnclear and does not stop the Goal task. Use request_goal_task_decision RuleUnclear only when the Goal task cannot proceed safely without a decision.",
  `- ${koreanNames}`,
].join("\n");

const verifierInstructions = [
  "You verify one finished Goal task of a Goal board. Your tools are rooted at the folder holding the Goal task's work; read its files and run its checks.",
  "- When the message includes the Goal task's changed files and diff against the Goal branch, review that diff directly instead of re-running git status or git diff, reading full files only where surrounding context or truncated parts are needed.",
  "- Check every acceptance criterion, every piece of required evidence and the evidence each listed Goal Task Rule requires. When a criterion depends on tests or a build, run them with the lines of the project's command list with run_command; when the list lacks a check, find its command, add it with edit_project_commands and run it.",
  "- Do not change the files of the work you judge. When something needs fixing, do not pass the work, and give what must be fixed as the reason. Changing them invalidates the verification result.",
  "- Call record_verification_result exactly once before your final message. Set passed to true for a pass, or false for a failure and explain why.",
  `- ${koreanNames}`,
].join("\n");

const goalVerifierInstructions = [
  "Verify the Goal branch after all Goal task merges and before the Goal merge into the Goal target branch. Your tools are rooted at a worktree of that branch; read its files and run its checks.",
  "- Check that the Goal tasks together meet the Goal's expected results and constraints. Run the project's tests or builds with the lines of the project's command list with run_command; when the list lacks a check, find its command, add it with edit_project_commands and run it.",
  "- Do not change the files of the work you judge. When something needs fixing, do not pass the work, and give what must be fixed as the reason. Changing them invalidates the verification result.",
  "- Call record_verification_result exactly once before your final message. Set passed to true for a pass, or false for a failure and explain why.",
  `- ${koreanNames}`,
].join("\n");

const expectedResultVerifierInstructions = [
  "You check whether one expected result of a Goal is met, now that every Goal task serving it is done. Your tools are rooted at the Goal's work; read its files and run its checks.",
  "- Judge the expected result itself, not only the Goal tasks' acceptance criteria: the Goal tasks are how the expected result was meant to be reached. When the expected result depends on tests or a build, run them with the lines of the project's command list with run_command; when the list lacks a check, find its command, add it with edit_project_commands and run it.",
  "- Do not change the files of the work you judge. When something needs fixing, do not pass the work, and give what must be fixed as the reason. Changing them invalidates the verification result.",
  "- Call record_verification_result exactly once before your final message: passed when the expected result is met, otherwise not passed with what is missing as the reason.",
  `- ${koreanNames}`,
].join("\n");

const conflictResolverInstructions = [
  "You resolve merge conflicts on the Goal branch of a Goal board. The user's branch was merged into the Goal branch in the folder your tools are rooted at, and git stopped on conflicts in the listed files.",
  "- Resolve every conflict block (the lines between <<<<<<<, ======= and >>>>>>>) so the Goal's work and the user's branch's changes both stay. When they cannot both stay, keep what the user's branch does and adapt the Goal's change to it.",
  "- Remove every conflict marker, and change only what the resolution needs.",
  "- Do not commit, abort the merge or otherwise change git state; the owner commits the merge after you finish. Commands that change git state are refused here. Read-only git commands (git status, git diff, git log, git show) run at once with run_command.",
  "- When the project's command list has checks (tests, a build, a lint) that cover the files you changed, run them with run_command.",
  "- Reply with a short report of how you resolved each file. If you cannot resolve one, say why; do not claim it is resolved.",
].join("\n");

/** Where the MCP servers a Goal task's agent or verifier calls look, beside their own guides. */
const mcpFolderNote =
  "- MCP servers run for the project's main folder or the folder of the Goal's conversation, not the folder you work in: what they return shows that worktree without this Goal task's changes. Check this Goal task's own work with your file tools.";

/**
 * The run id a verifier's or resolver's agent name ends with. Matched whole, so a Goal task whose id
 * starts with another Goal task's verifier name is never taken for one of its runs.
 */
const runIdRest = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

const listed = (title: string, items: readonly string[]) =>
  items.length === 0 ? [] : [`${title}:`, ...items.map((item) => `- ${item}`)];

const goalTaskText = (goalTask: GoalTask) =>
  [
    `Goal task ${goalTask.id}: ${goalTask.title}`,
    goalTask.description,
    ...listed("Acceptance criteria", goalTask.acceptanceCriteria),
    ...listed("Required evidence", goalTask.requiredEvidence ?? []),
    ...listed("Expected files", goalTask.boundaries ?? []),
  ].join("\n");

/**
 * The Goal a Goal task belongs to, as its agent and its verifier read it: the Goal task alone does not say
 * what the whole work is for, what must hold across every Goal task or what was left out on purpose.
 */
const goalOfGoalTaskText = (goal: GoalArtifact) =>
  [
    "The Goal this Goal task is part of. It is context: do only this Goal task's work, within these limits.",
    `Goal: ${goal.statement}`,
    ...listed("Constraints", goal.constraints),
    ...listed("Non-goals", goal.nonGoals),
    ...listed("Assumptions", goal.assumptions),
  ].join("\n");

const goalTaskRulesText = (rules: readonly GoalTaskRule[]) =>
  listed(
    "Goal Task Rules",
    rules.map(
      (rule) =>
        `${rule.title}: ${rule.instruction}${rule.requiredEvidence.length === 0 ? "" : ` Evidence: ${rule.requiredEvidence.join("; ")}`}`,
    ),
  ).join("\n");

const VerificationResultInput = Schema.Struct({
  passed: Schema.Boolean,
  evidence: Schema.Array(Schema.String).annotate({
    description: "What you checked and what showed it, one item per criterion.",
  }),
  reason: Schema.optionalKey(
    Schema.String.annotate({
      description: "What failed verification and why.",
    }),
  ),
});

export const recordVerificationResult = {
  name: "record_verification_result",
  description:
    "Record the verification result for the assigned Goal task, expected result or whole Goal. Include evidence for a pass or a reason for a failure.",
  parameters: VerificationResultInput,
} as const;

const failedVerification = (failure: VerdictFailure): VerificationResult =>
  VerificationResult.Failed({ failure });

/** Records the result of one verifier run. */
export const verificationRecorder = Effect.gen(function* () {
  const result = yield* Ref.make(Option.none<VerificationResult>());
  const record = (input: typeof VerificationResultInput.Type) =>
    Effect.as(
      Ref.set(
        result,
        Option.some<VerificationResult>(
          input.passed
            ? VerificationResult.Passed({ evidence: input.evidence })
            : failedVerification(
                VerdictFailure.cases.Rejected.make({
                  note: input.reason ?? input.evidence.join("; "),
                }),
              ),
        ),
      ),
      { recorded: true },
    );
  return {
    result: Ref.get(result),
    runTool: runTool({ ...recordVerificationResult, handler: record }),
  };
});

export const requestGoalTaskDecision = {
  name: "request_goal_task_decision",
  description:
    "Stop this Goal task without finishing it, with why: MissingPrerequisite (out-of-scope prerequisite work must be done first), TooLarge (the Goal task should be split) or RuleUnclear (a rule or decision is unclear). Your run ends after this step.",
  // A flat object: providers refuse a union at the top of a tool's parameters.
  parameters: Schema.Struct({
    reason: Schema.Literals(["MissingPrerequisite", "TooLarge", "RuleUnclear"]),
    note: Schema.String.annotate({
      description: "What is needed or unclear, for the planner and a person to act on.",
    }),
  }),
} as const;

/** request_goal_task_decision for one Goal task agent run, and the reason it recorded. */
const decisionRequestRecorder = Effect.gen(function* () {
  const reason = yield* Ref.make(Option.none<GoalTaskDecisionRequestReason>());
  return {
    reason: Ref.get(reason),
    runTool: runTool({
      ...requestGoalTaskDecision,
      handler: (input: typeof requestGoalTaskDecision.parameters.Type) =>
        Effect.as(
          Ref.set(
            reason,
            Option.some(
              GoalTaskDecisionRequestReason.cases[input.reason].make({ note: input.note }),
            ),
          ),
          { requested: true },
        ),
    }),
  };
});

/** Only the tools `names` lists, which the planner was told the agent has. */
const allowed = (names: HashSet.HashSet<string>) => (tools: readonly RunTool[]) =>
  tools.filter(({ tool }) => HashSet.has(names, tool.name));

const decodeRunFailureCode = Schema.decodeUnknownOption(RunFailureCode);

const make = Effect.gen(function* () {
  const subagents = yield* Subagents;
  const runStore = yield* RunStore;
  const sessions = yield* Sessions;
  const projects = yield* Projects;
  const projectCommands = yield* ProjectCommands;
  const active = yield* ActiveProvider;
  const fileTools = yield* FileTools;
  const outsideTools = yield* ProjectExternalFileTools;
  const memoryTools = yield* MemoryTools;
  const approvedTools = yield* ApprovedTools;
  const mcpServers = yield* McpServers;
  const skillTools = yield* SkillTools;
  const crypto = yield* SecureRandom.SecureRandom;
  const digest = yield* Digest.Digest;
  const worktrees = yield* GoalTaskWorktrees;
  const goalStates = yield* GoalStates;
  const planMemoryNodes = yield* PlanMemoryNodes;
  const agentDelegations = yield* AgentDelegations;
  const ruleContext = yield* Effect.context<FileSystem.FileSystem | Path.Path>();
  const wiki = yield* Wiki;
  const domainQuestions = yield* DomainQuestions;
  const wikiRuleVerifier = yield* WikiRuleVerifier;
  const behavioralTestRunner = yield* BehavioralTestRunner;
  const checkContext = yield* Effect.context<
    FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner
  >();

  /** The Goal's effective wiki view; none when it cannot be read, which the logs say. */
  const goalTaskWiki = (projectId: string, goalInstanceId: string) =>
    wiki.readGoalView(projectId, goalInstanceId).pipe(
      Effect.asSome,
      Effect.catch((error) => Effect.as(logFailure("Goal task wiki unread")(error), Option.none())),
    );
  const wikiText = Option.match({ onNone: () => "", onSome: wikiContextText });
  /** The Goal's domain questions as prompt text; "" when there are none or they cannot be read. */
  const goalTaskQuestions = (projectId: string, goalInstanceId: string) =>
    domainQuestions.listQuestions(projectId, goalInstanceId).pipe(
      Effect.map(questionContextText),
      fallbackLogged("Goal task questions unread", () => ""),
    );

  /**
   * The rules `goalTask` refers to that guide `phase`. The project's rule file is read from its own
   * folder, not the Goal task's worktree, which lacks a file git does not track. Without them the Goal task
   * still runs.
   */
  const goalTaskRules = (projectId: string, goalTask: GoalTask, phase: GoalTaskRulePhase) =>
    projects.get(projectId).pipe(
      Effect.flatMap(loadProjectRules),
      Effect.provideContext(ruleContext),
      Effect.map(({ rules }) =>
        goalTaskRulesText(
          goalTaskRulesFor({ refs: goalTask.ruleRefs, projectRules: rules, phase }),
        ),
      ),
      fallbackLogged("Goal Task Rules unread", () => ""),
    );

  /**
   * The memory tools of the Goal task's project, reading tool results of the Goal's conversation and its
   * Goal task sessions; the name lists keep only `read_evidence` and `read_tool_result`.
   */
  const evidenceTools = (projectId: string, sessionId: string) =>
    memoryTools.toolsFor({ projectId, sessionId }, MemoryToolScope.Project());

  /**
   * The memory node of the Plan version the session runs as an attempt starts: where a Goal task
   * session's work comes from. A running Goal task cannot be edited, so it is the version the Goal task
   * follows. None when there is no Plan or it could not be recorded.
   */
  const planOrigin = (sessionId: string) =>
    goalStates.get(sessionId).pipe(
      Effect.flatMap((state) =>
        Option.match(Option.fromNullishOr(state.plan), {
          onNone: () => Effect.succeedNone,
          onSome: (plan) =>
            Effect.map(
              planMemoryNodes.forVersion(sessionId, plan.version),
              Option.map((memoryNode) => memoryNode.id),
            ),
        }),
      ),
      fallbackLogged("Goal task Plan version not recorded", Option.none<string>),
    );

  /** The session's Goal as a Goal task reads it; without one, or unread, the Goal task still runs. */
  const goalOfGoalTask = (sessionId: string) =>
    goalStates.get(sessionId).pipe(
      Effect.map((state) => (state.goal === null ? "" : goalOfGoalTaskText(state.goal))),
      fallbackLogged("Goal task Goal unread", () => ""),
    );

  /**
   * The MCP tools of a Goal task of the Goal's conversation `sessionId`: the read-only tools of the
   * project's trusted servers, and every tool of the servers an editor attached to that
   * conversation (decided 2026-12-06). Both run for `home`, the conversation's folder, not the
   * Goal task's. Each call asks first as the permission mode says, as in the chat
   * (`everyCallMcpTools`). A server that fails to start is left out, as in the chat.
   */
  const goalTaskMcp = (home: Project, sessionId: string) =>
    Effect.map(mcpServers.goalTaskAgentTools(home, sessionId), (mcp) => ({
      tools: mcp.tools,
      approvalTools: HashSet.union(
        approvalRequiredToolNamesFor(home.permissionMode),
        HashSet.fromIterable(everyCallMcpTools(home.permissionMode, mcp)),
      ),
      systemPrompts:
        mcp.tools.length === 0
          ? []
          : [`${mcpInstructionsForMode(home.permissionMode, mcp.guides)}\n${mcpFolderNote}`],
    }));

  /** The session's project as the Goal task's tools see it, and the model the role runs on. */
  const goalTaskSetting = Effect.fnUntraced(function* (
    sessionId: string,
    projectId: string,
    worktree: GoalTaskWorktree,
    role: GoalModelRole,
  ) {
    // The Goal task works under the permission mode of the Goal's conversation, and its copy stands
    // for that conversation's folder (the scope's `userRoot`), where the Goal started.
    const session = yield* sessions.get(sessionId);
    const project = yield* sessions.projectForRun(yield* projects.get(projectId), session);
    const selection = yield* active.selectedFor(role, session.model);
    const taskToolProject = goalTaskToolProject(project, worktree);
    // Skills as the chat offers them: find_skill and read_skill over the catalog of the Goal task's folder.
    const skills: SkillToolset = yield* skillTools.toolsFor(taskToolProject, sessionId);
    return {
      project: taskToolProject,
      mcp: yield* goalTaskMcp(project, sessionId),
      skills,
      selection: Option.fromNullishOr(selection),
    };
  });

  const failed = (code: AgentFailureCode): GoalTaskAgentResult =>
    GoalTaskAgentResult.Failed({ failure: GoalTaskFailure.cases.Agent.make({ code }) });
  const unavailable = <E extends { readonly _tag: string }>(error: E) =>
    Effect.as(logFailure("Goal task agent unavailable")(error), failed("unavailable"));
  /** How a working subagent's run ended, as the board reads it. */
  const endedAs = (result: Effect.Success<ReturnType<Subagents["Service"]["runAttempt"]>>) =>
    Option.match(Option.fromNullishOr(result), {
      onNone: () => failed("not_started"),
      onSome: (ended) =>
        Match.value(ended).pipe(
          Match.discriminatorsExhaustive("status")({
            completed: ({ answer }) => GoalTaskAgentResult.Finished({ report: answer }),
            failed: () => failed("failed"),
            cancelled: () => failed("cancelled"),
            interrupted: () => failed("cancelled"),
          }),
        ),
    });
  /**
   * A disconnected attempt can continue from saved progress. Without any progress,
   * the normal Goal task retry policy applies.
   */
  const failedRun = (stored: Option.Option<StoredRun>): GoalTaskAgentResult =>
    stored.pipe(
      Option.filter((run) => isDisconnectedRun(run) && madeProgress(run)),
      Option.flatMap((run) => decodeRunFailureCode(run.error?.code)),
      Option.match({
        onNone: () => failed("failed"),
        onSome: (code) =>
          GoalTaskAgentResult.Failed({
            failure: GoalTaskFailure.cases.Disconnected.make({ code }),
          }),
      }),
    );
  /** How a Goal task's working agent ended, read with the record of its run. */
  const goalTaskEndedAs = (
    result: Effect.Success<ReturnType<Subagents["Service"]["runAttempt"]>>,
    subagentRunId: Option.Option<string>,
  ) =>
    result?.status === "failed"
      ? Effect.map(
          Option.match(subagentRunId, {
            onNone: () => Effect.succeed(Option.none<StoredRun>()),
            onSome: runStore.run,
          }),
          failedRun,
        )
      : Effect.succeed(endedAs(result));
  /**
   * The `RUN_ERROR` code a verifier's last try ended with: why it did not finish, such as a spent
   * account limit or a refused login, so the board and the planner can say who has to act.
   * Unread, there is none.
   */
  const endedWith = (handle: Option.Option<AttemptHandle>) =>
    Option.match(handle, {
      onNone: () => Effect.succeedNone,
      onSome: ({ chatRunId }) =>
        runStore.run(chatRunId).pipe(
          Effect.map(Option.flatMap((run) => decodeRunFailureCode(run.error?.code))),
          fallbackLogged("Verifier failure code not read", () => Option.none<RunFailureCode>()),
        ),
    });
  /**
   * Whether a verifier or resolver try cut off from outside is still wanted after its wait: the
   * session still runs the same Goal, and the person did not stop or remove the try's task in
   * agent delegation, which leaves it as the failed run left it. Unread, it is not.
   */
  const stillWanted = (sessionId: string, goalInstanceId: string) => (ran: AttemptHandle) =>
    Effect.all(
      [
        goalStates.goalInstanceId(sessionId),
        agentDelegations.statusOfDelegation(sessionId, ran.delegationId),
      ],
      { concurrency: 1 },
    ).pipe(
      Effect.map(
        ([current, status]) =>
          current === goalInstanceId && Option.contains(status, "failed" as const),
      ),
      fallbackLogged("Cut verifier or resolver not run again", () => false),
    );
  /**
   * Runs one verifier or resolver try, and again after a short wait while something outside cuts
   * it off and it gets somewhere. Each try
   * is a run of its own: `attempt` gets whether it goes on with a disconnected try. The last try's result
   * is the result.
   */
  const retryWhileDisconnected = <A, E, R>(
    attempt: (resumesDisconnected: boolean) => Effect.Effect<
      {
        readonly ended: A;
        readonly ran: Option.Option<AttemptHandle>;
        readonly recorded: boolean;
      },
      E,
      R
    >,
    goesOn: (ran: AttemptHandle) => Effect.Effect<boolean>,
  ) => {
    const go = (
      resumesDisconnected: boolean,
    ): Effect.Effect<A, E | Effect.Error<ReturnType<typeof runStore.run>>, R> =>
      Effect.gen(function* () {
        const { ended, ran, recorded } = yield* attempt(resumesDisconnected);
        if (recorded) return ended;
        const disconnected = yield* Option.match(ran, {
          onNone: () => Effect.succeedNone,
          onSome: (handle) =>
            Effect.map(runStore.run(handle.chatRunId), (stored) =>
              Option.as(Option.filter(stored, retriedAfter), handle),
            ),
        });
        if (Option.isNone(disconnected)) return ended;
        yield* Effect.sleep(yield* providerRetryDelay);
        // Read after the wait: a Goal stopped or replaced meanwhile, or a stopped task, ends here.
        return (yield* goesOn(disconnected.value)) ? yield* go(true) : ended;
      });
    return go(false);
  };
  /** The tools a Goal task agent and a verifier get in `project`: the ones the planner was told. */
  const workTools = (
    project: Project,
    projectId: string,
    sessionId: string,
    mcp: { readonly tools: readonly RunTool[] },
    skills: SkillToolset,
  ) => [
    ...allowed(goalTaskToolNames)([
      ...fileTools.toolsFor(project),
      ...outsideTools.toolsFor(project),
      ...approvedTools.toolsFor(project, "reviewed"),
      ...evidenceTools(projectId, sessionId),
      ...skills.tools,
      projectCommands.toolFor(projectId),
    ]),
    ...mcp.tools,
  ];
  const agent = GoalTaskAgent.of({
    run: Effect.fnUntraced(
      function* (run: GoalTaskAgentRun) {
        const { project, mcp, skills, selection } = yield* goalTaskSetting(
          run.sessionId,
          run.projectId,
          run.worktree,
          "goalTaskAgent",
        );
        const attempt = (chosen: Option.Option.Value<typeof selection>) =>
          Effect.gen(function* () {
            const previous = yield* Option.match(run.previousRun, {
              onNone: () =>
                Effect.succeed(
                  Option.none<{
                    stored: StoredRun;
                    redelivered: boolean;
                    sameGeneration: boolean;
                  }>(),
                ),
              onSome: ({ subagentRunId, redelivered, sameGeneration }) =>
                Effect.map(
                  runStore.run(subagentRunId),
                  Option.map((stored) => ({ stored, redelivered, sameGeneration })),
                ),
            });
            // A restart cut this attempt's earlier delivery off. One that went on with a disconnected run
            // in this conversation and saved no step is not run again: the failure counts.
            if (
              Option.exists(
                previous,
                ({ stored, redelivered, sameGeneration }) =>
                  sameGeneration && redelivered && !madeProgress(stored),
              )
            )
              return failed("failed");
            const currentSubagentRunId = yield* Ref.make(Option.none<string>());
            const message = [
              ...Option.match(run.previousRun, {
                onNone: () => [],
                onSome: ({ sameGeneration }) => [
                  sameGeneration
                    ? "You worked on this Goal task before. Your earlier changes are already in your folder: check what is there before you change anything, and do not redo work that is done."
                    : "You worked on this Goal task before, in an earlier conversation that is not shown here. Your earlier changes are already in your folder: read the files and the git history to see what is done before you change anything, and do not redo work that is done.",
                ],
              }),
              ...listed("Since your last run", run.notes),
              yield* goalOfGoalTask(run.sessionId),
              goalTaskText(run.goalTask),
              yield* goalTaskRules(run.projectId, run.goalTask, "execute"),
              wikiText(yield* goalTaskWiki(run.projectId, run.goalInstanceId)),
              yield* goalTaskQuestions(run.projectId, run.goalInstanceId),
            ]
              .filter((part) => part !== "")
              .join("\n\n");
            const origin = yield* planOrigin(run.sessionId);
            const decisionRequest = yield* decisionRequestRecorder;
            const result = yield* subagents.runAttempt(
              {
                project,
                sessionId: run.sessionId,
                origin: Effect.succeed(origin),
                parentRunId: boardRunId(run.goalInstanceId, run.goalTask.id, run.attemptNo),
                selection: chosen,
                tools: [
                  ...workTools(project, run.projectId, run.sessionId, mcp, skills),
                  decisionRequest.runTool,
                  runTool({
                    ...recordAgentAssumption,
                    handler: (input: RecordAgentAssumptionInput) =>
                      recordGoalTaskAssumption({
                        ...input,
                        projectId: run.projectId,
                        goalInstanceId: run.goalInstanceId,
                        goalTaskId: run.goalTask.id,
                      }).pipe(
                        Effect.provideService(DomainQuestions, domainQuestions),
                        Effect.provideService(SecureRandom.SecureRandom, crypto),
                      ),
                  }),
                ],
                systemPrompts: [
                  ...mcp.systemPrompts,
                  ...(skills.instructions === null ? [] : [skills.instructions]),
                ],
                approvalTools: mcp.approvalTools,
                // The step that called request_goal_task_decision is the run's last.
                finishAfterStep: Effect.map(decisionRequest.reason, Option.isSome),
              },
              {
                agent: `goal-task-${run.goalTask.id}-g${run.generation}`,
                message,
                instructions: goalTaskInstructions,
                // A new generation's thread tells the calls the Goal task's earlier ones were cut with.
                role: { prefix: `goal-task-${run.goalTask.id}-g`, rest: /^\d+$/u },
                // It goes on with a run a restart or a failure on the way cut off, only in the same
                // conversation: a new generation's first run starts a new one.
                resumesDisconnected: Option.exists(
                  previous,
                  ({ stored, redelivered, sameGeneration }) =>
                    sameGeneration && (redelivered || isDisconnectedRun(stored)),
                ),
              },
              (handle) =>
                Effect.andThen(
                  Ref.set(currentSubagentRunId, Option.some(handle.chatRunId)),
                  run.register({ subagentRunId: handle.chatRunId, traceAttemptId: handle.id }),
                ),
            );
            // A decision request stands before any other ending: the Goal task stops without failing.
            return yield* Option.match(yield* decisionRequest.reason, {
              onSome: (reason) => Effect.succeed(GoalTaskAgentResult.DecisionRequested({ reason })),
              onNone: () =>
                Effect.flatMap(Ref.get(currentSubagentRunId), (id) => goalTaskEndedAs(result, id)),
            });
          });
        return yield* Option.match(selection, {
          onNone: () => Effect.succeed(failed("model_selection_required")),
          onSome: attempt,
        });
        // Its session, project or run records failed; the error stays in the logs only.
      },
      // A database failure is named with its kind (lock, constraint, ...), never its statement.
      Effect.catch(unavailable),
      // The Goal task agent's tool calls join this span's trace.
      Effect.withSpan("GoalTaskAgent.run"),
    ),
  });

  /**
   * The tracked files of the worktree at `root` that differ from its HEAD, each with a digest of
   * its change; none when git could not tell, which the logs say.
   */
  const trackedStateAt = (root: string) =>
    worktrees.trackedChanges(root).pipe(
      Effect.flatMap(
        Effect.forEach(
          ({ file, diff }) =>
            Effect.map(
              digest.digest(Digest.sha256, new TextEncoder().encode(diff)),
              (hash) => [file, Hex.encode(hash)] as const,
            ),
          { concurrency: 1 },
        ),
      ),
      Effect.asSome,
      Effect.catch((error) =>
        Effect.as(logFailure("Verifier's tracked changes unread")(error), Option.none()),
      ),
    );

  /** The files whose change differs between two readings, in either one. */
  const changedBetween = (
    before: readonly (readonly [string, string])[],
    after: readonly (readonly [string, string])[],
  ) => {
    const was = HashMap.fromIterable(before);
    const now = HashMap.fromIterable(after);
    return Arr.dedupe([...before, ...after].map(([file]) => file)).filter(
      (file) =>
        Option.getOrUndefined(HashMap.get(was, file)) !==
        Option.getOrUndefined(HashMap.get(now, file)),
    );
  };

  /**
   * One verifier run that must record a result, and does not pass work it changed. A try cut off
   * from outside before it recorded one runs again after a short wait while it gets somewhere; the
   * caller sees only the last try's result.
   */
  const runVerifier = Effect.fnUntraced(
    function* (input: {
      readonly sessionId: string;
      readonly projectId: string;
      /** The Goal the verification is for; a try is not run again once the session runs another. */
      readonly goalInstanceId: string;
      readonly worktree: GoalTaskWorktree;
      /** Each verification is its own run: agent delegation refuses a second invocation under one run. */
      readonly parentRunIdPrefix: string;
      /**
       * Each verification also gets its own agent, named this plus the run's id. A named agent keeps
       * its conversation, so a reused verifier saw its earlier result and judged again without
       * recording one, while each run's recorder starts empty.
       */
      readonly agent: string;
      readonly message: string;
      readonly instructions: string;
    }) {
      const { project, mcp, skills, selection } = yield* goalTaskSetting(
        input.sessionId,
        input.projectId,
        input.worktree,
        "verifier",
      );
      const verified = (chosen: Option.Option.Value<typeof selection>) =>
        Effect.gen(function* () {
          const origin = yield* planOrigin(input.sessionId);
          // Read before the first try and after the last: a disconnected try's changes count too.
          const before = yield* trackedStateAt(project.root);
          // Each try is its own run, agent and recorder.
          const attempt = (resumesDisconnected: boolean) =>
            Effect.gen(function* () {
              const id = yield* crypto.uuidV7();
              const recorder = yield* verificationRecorder;
              const ran = yield* Ref.make(Option.none<AttemptHandle>());
              const tools: RunTool[] = [
                ...workTools(project, input.projectId, input.sessionId, mcp, skills),
                recorder.runTool,
              ];
              const result = yield* subagents.runAttempt(
                {
                  project,
                  sessionId: input.sessionId,
                  origin: Effect.succeed(origin),
                  parentRunId: `${input.parentRunIdPrefix}:${id}`,
                  selection: chosen,
                  tools,
                  systemPrompts: [
                    ...mcp.systemPrompts,
                    ...(skills.instructions === null ? [] : [skills.instructions]),
                  ],
                  approvalTools: mcp.approvalTools,
                },
                {
                  agent: `${input.agent}-${id}`,
                  message: input.message,
                  instructions: input.instructions,
                  role: { prefix: `${input.agent}-`, rest: runIdRest },
                  resumesDisconnected,
                },
                (handle) => Ref.set(ran, Option.some(handle)),
              );
              const verification = yield* recorder.result;
              const handle = yield* Ref.get(ran);
              return {
                ended: { result, verification, handle },
                ran: handle,
                recorded: Option.isSome(verification),
              };
            });
          const { result, verification, handle } = yield* retryWhileDisconnected(
            attempt,
            stillWanted(input.sessionId, input.goalInstanceId),
          );
          const after = yield* trackedStateAt(project.root);
          // The Goal task's work was committed before this run, so what the verifier changed would not
          // be merged: a passing result would pass something else than what merges.
          const changed = Option.match(Option.all([before, after]), {
            onNone: () => [],
            onSome: ([was, now]) => changedBetween(was, now),
          });
          return Arr.isReadonlyArrayNonEmpty(changed)
            ? failedVerification(VerdictFailure.cases.ChangedWork.make({ files: changed }))
            : Option.isSome(verification)
              ? verification.value
              : result?.status === "completed"
                ? failedVerification(VerdictFailure.cases.NoVerdict.make({}))
                : failedVerification(
                    VerdictFailure.cases.NotFinished.make(
                      optionalProperty("code", Option.getOrUndefined(yield* endedWith(handle))),
                    ),
                  );
        });
      return yield* Option.match(selection, {
        onNone: () =>
          Effect.succeed(failedVerification(VerdictFailure.cases.ModelSelectionRequired.make({}))),
        onSome: verified,
      });
    },
    Effect.catch((error) =>
      Effect.as(
        logFailure("Goal task verifier unavailable")(error),
        failedVerification(VerdictFailure.cases.Unavailable.make({})),
      ),
    ),
    // The verifier run's tool calls join this span's trace.
    Effect.withSpan("GoalTaskAgent.verify"),
  );

  /**
   * The 어휘 export 검사: changed exports that use a forbidden synonym fail the Goal task without a
   * verifier run. When git or the parser cannot tell, the logs say so and the verifier runs.
   */
  const forbiddenExports = (input: GoalTaskVerification, view: Option.Option<WikiView>) =>
    Option.match(view, {
      onNone: () => Effect.succeed([]),
      onSome: ({ vocabularyEntries }) =>
        forbiddenExportsAt(
          input.worktree.toolRoot,
          input.goalInstanceId,
          vocabularyEntries.map(({ value }) => value),
        ).pipe(
          Effect.provideContext(checkContext),
          Effect.catch((error) =>
            Effect.as(logFailure("Vocabulary export check skipped")(error), []),
          ),
        ),
    });

  /** What the Goal task changed; "" for a Goal task already on the Goal branch, whose report names the cause. */
  const goalTaskChanges = (input: GoalTaskVerification) =>
    input.onGoalBranch === true
      ? Effect.succeed("")
      : goalTaskChangesTextAt(
          input.worktree.toolRoot,
          input.goalInstanceId,
          input.goalTask.boundaries,
        ).pipe(
          Effect.provideContext(checkContext),
          Effect.catch((error) =>
            Effect.as(logFailure("Goal task diff summary skipped")(error), ""),
          ),
        );

  const verifyGoalTaskWithAgent = Effect.fnUntraced(function* (
    input: GoalTaskVerification,
    context: {
      readonly goal: string;
      readonly rules: string;
      readonly view: Option.Option<WikiView>;
      readonly questions: string;
    },
  ) {
    const changes = yield* goalTaskChanges(input);
    return yield* runVerifier({
      sessionId: input.sessionId,
      projectId: input.projectId,
      goalInstanceId: input.goalInstanceId,
      worktree: input.worktree,
      parentRunIdPrefix: boardRunId(input.goalInstanceId, input.goalTask.id, "verify"),
      agent: `goal-task-${input.goalTask.id}-verify`,
      message: [
        context.goal,
        goalTaskText(input.goalTask),
        context.rules,
        wikiText(context.view),
        context.questions,
        changes,
        `The Goal task's agent reported:\n${input.report}`,
      ]
        .filter((part) => part !== "")
        .join("\n\n"),
      instructions: verifierInstructions,
    });
  });

  const verify = (input: GoalTaskVerification) =>
    Effect.flatMap(
      Effect.all(
        [
          goalOfGoalTask(input.sessionId),
          goalTaskRules(input.projectId, input.goalTask, "verify"),
          goalTaskWiki(input.projectId, input.goalInstanceId),
          goalTaskQuestions(input.projectId, input.goalInstanceId),
        ],
        { concurrency: 1 },
      ),
      ([goal, rules, view, questions]) =>
        Effect.flatMap(forbiddenExports(input, view), (forbidden) =>
          Arr.isReadonlyArrayNonEmpty(forbidden)
            ? Effect.succeed(
                failedVerification(
                  VerdictFailure.cases.Rejected.make({ note: forbiddenExportsNote(forbidden) }),
                ),
              )
            : verifyGoalTaskWithAgent(input, { goal, rules, view, questions }),
        ),
    );

  /**
   * Goal Verification runs in this order: the blind wiki rule verification, then the behavioral tests, then the
   * verifier subagent. A stage that does not pass ends the check; the later ones do not run.
   */
  const verifyGoal = (input: GoalVerification) =>
    Effect.flatMap(goalTaskWiki(input.projectId, input.goalInstanceId), (view) =>
      Effect.flatMap(reviewInterface(input, view), (reviewed) =>
        Option.match(reviewed, {
          onSome: (result) => Effect.succeed(result),
          onNone: () =>
            Effect.flatMap(runBehavioralTests(input, view), (specs) =>
              Option.match(specs, {
                onSome: (result) => Effect.succeed(result),
                onNone: () => runGoalVerifier(input, view),
              }),
            ),
        }),
      ),
    );

  /** The wiki rule verification's failure; none when it passed or has no target to compare. */
  const reviewInterface = (input: GoalVerification, view: Option.Option<WikiView>) =>
    Option.match(Option.all({ view, target: Option.fromNullishOr(input.targetBranch) }), {
      onNone: () => Effect.succeed(Option.none<VerificationResult>()),
      onSome: ({ view: found, target }) =>
        Effect.map(
          wikiRuleVerifier.review({
            worktree: input.worktree.toolRoot,
            targetBranch: target,
            view: found,
          }),
          (review) =>
            WikiRuleVerification.$match(review, {
              Passed: () => Option.none<VerificationResult>(),
              NotPassed: ({ failure }) => Option.some(failedVerification(failure)),
            }),
        ),
    });

  /** The behavioral tests' failure; none when every spec of the view passed. */
  const runBehavioralTests = (input: GoalVerification, view: Option.Option<WikiView>) =>
    Option.match(view, {
      onNone: () => Effect.succeed(Option.none<VerificationResult>()),
      onSome: (found) =>
        Effect.map(
          behavioralTestRunner.run({ worktree: input.worktree.toolRoot, view: found }),
          (result) =>
            BehavioralTestResult.$match(result, {
              Passed: () => Option.none<VerificationResult>(),
              Rejected: ({ specVerification }) =>
                Option.some(
                  failedVerification(
                    VerdictFailure.cases.Rejected.make({
                      note: specVerification.rejectionReason,
                      specVerification,
                    }),
                  ),
                ),
            }),
        ),
    });

  const runGoalVerifier = (input: GoalVerification, view: Option.Option<WikiView>) =>
    runVerifier({
      sessionId: input.sessionId,
      projectId: input.projectId,
      goalInstanceId: input.goalInstanceId,
      worktree: input.worktree,
      parentRunIdPrefix: boardRunId(input.goalInstanceId, "goal", "verify"),
      agent: "goal-verify",
      message: [
        `Goal: ${input.goal.statement}`,
        ...listed(
          "Expected results",
          input.goal.expectedResults.map(({ id, text }) => `${id}: ${text}`),
        ),
        ...listed("Constraints", input.goal.constraints),
        ...listed(
          "Goal tasks merged into the Goal branch",
          input.goalTasks.map((goalTask) => `${goalTask.id}: ${goalTask.title}`),
        ),
        ...[wikiText(view)].filter((part) => part !== ""),
      ].join("\n"),
      instructions: goalVerifierInstructions,
    });

  const verifyExpectedResult = (input: ExpectedResultVerification) =>
    Effect.flatMap(goalTaskWiki(input.projectId, input.goalInstanceId), (view) =>
      runVerifier({
        sessionId: input.sessionId,
        projectId: input.projectId,
        goalInstanceId: input.goalInstanceId,
        worktree: input.worktree,
        parentRunIdPrefix: boardRunId(
          input.goalInstanceId,
          "expected-result",
          input.expectedResult.id,
          "verify",
        ),
        agent: `expected-result-${input.expectedResult.id}-verify`,
        message: [
          `Goal: ${input.goal.statement}`,
          `Expected result to check: ${input.expectedResult.id}: ${input.expectedResult.text}`,
          ...listed("Constraints", input.goal.constraints),
          input.served === "named"
            ? "Goal tasks that served it:"
            : "No Goal task named this expected result. Judge it against the work of every Goal task of the Goal, all of them done:",
          ...input.goalTasks.map(goalTaskText),
          ...[wikiText(view)].filter((part) => part !== ""),
        ].join("\n\n"),
        instructions: expectedResultVerifierInstructions,
      }),
    );

  /**
   * One run of its own per try: the worktree is the same, and the notes say what is left. A run cut
   * off from outside runs again after a short wait while it gets somewhere; the caller sees only
   * how the last one ended.
   */
  const resolveConflict = Effect.fnUntraced(
    function* (input: GoalConflictResolution) {
      const { project, mcp, skills, selection } = yield* goalTaskSetting(
        input.sessionId,
        input.projectId,
        input.worktree,
        "goalTaskAgent",
      );
      const resolved = (chosen: Option.Option.Value<typeof selection>) =>
        Effect.gen(function* () {
          const origin = yield* planOrigin(input.sessionId);
          const attempt = (resumesDisconnected: boolean) =>
            Effect.gen(function* () {
              const id = yield* crypto.uuidV7();
              const ran = yield* Ref.make(Option.none<AttemptHandle>());
              const result = yield* subagents.runAttempt(
                {
                  project,
                  sessionId: input.sessionId,
                  origin: Effect.succeed(origin),
                  parentRunId: `${boardRunId(input.goalInstanceId, "goal", "merge")}:${id}`,
                  selection: chosen,
                  tools: workTools(project, input.projectId, input.sessionId, mcp, skills),
                  systemPrompts: [
                    ...mcp.systemPrompts,
                    ...(skills.instructions === null ? [] : [skills.instructions]),
                  ],
                  approvalTools: mcp.approvalTools,
                },
                {
                  agent: `goal-merge-${id}`,
                  role: { prefix: "goal-merge-", rest: runIdRest },
                  message: [
                    `Goal: ${input.goal.statement}`,
                    `The user's branch ${input.targetBranch} was merged into the Goal branch and stopped on conflicts.`,
                    ...listed("Conflicted files", input.files),
                    ...listed("Since the last try", input.notes),
                  ].join("\n"),
                  instructions: conflictResolverInstructions,
                  resumesDisconnected,
                },
                (handle) => Ref.set(ran, Option.some(handle)),
              );
              return { ended: result, ran: yield* Ref.get(ran), recorded: false };
            });
          return endedAs(
            yield* retryWhileDisconnected(
              attempt,
              stillWanted(input.sessionId, input.goalInstanceId),
            ),
          );
        });
      return yield* Option.match(selection, {
        onNone: () => Effect.succeed(failed("model_selection_required")),
        onSome: resolved,
      });
    },
    Effect.catch(unavailable),
    // The resolver run's tool calls join this span's trace.
    Effect.withSpan("GoalTaskAgent.resolveGoalConflict"),
  );

  return {
    agent,
    verifier: GoalTaskVerifier.of({ verify }),
    goalVerifier: GoalVerifier.of({ verify: verifyGoal }),
    expectedResultVerifier: ExpectedResultVerifier.of({ verify: verifyExpectedResult }),
    conflictResolver: GoalConflictResolver.of({ resolve: resolveConflict }),
  };
});

/** Goal task agents and verifiers that run as session subagents in the Goal task worktrees. */
export const subagentGoalTaskAgentsLayer = Layer.effectContext(
  Effect.map(make, ({ agent, verifier, goalVerifier, expectedResultVerifier, conflictResolver }) =>
    Context.make(GoalTaskAgent, agent).pipe(
      Context.add(GoalTaskVerifier, verifier),
      Context.add(GoalVerifier, goalVerifier),
      Context.add(ExpectedResultVerifier, expectedResultVerifier),
      Context.add(GoalConflictResolver, conflictResolver),
    ),
  ),
).pipe(
  Layer.provide(
    Layer.mergeAll(
      NodeCrypto.layer,
      Wiki.layer,
      DomainQuestions.layer,
      WikiRuleVerifier.layer,
      BehavioralTestRunner.layer.pipe(Layer.provide(TestCommand.layer)),
    ),
  ),
);
