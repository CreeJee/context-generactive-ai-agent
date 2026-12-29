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
import type { AgentRole } from "../providers/contracts.ts";
import { ProjectCommands } from "../projects/commands.ts";
import { Projects, type Project } from "../projects/projects.ts";
import { Sessions } from "../sessions/sessions.ts";
import { Subagents } from "../subagents/subagents.ts";
import { cutOutside, madeProgress, retriedAfter, RunStore, type StoredRun } from "../loop/store.ts";
import { RunFailureCode } from "../runtime/shown-failure.ts";
import { ApprovedTools } from "../tools/approved.ts";
import { approvalRequiredToolNamesFor } from "../tools/definitions.ts";
import { FileTools } from "../tools/files.ts";
import { MemoryTools, MemoryToolScope } from "../tools/memory.ts";
import { OutsideTools } from "../tools/outside.ts";
import { runTool, type RunTool } from "../tools/run-tool.ts";
import { SkillTools, type SkillToolset } from "../tools/skills.ts";
import type { GoalArtifact, Card } from "../workflow/workflow.ts";
import { referencedRules, type RulePhase, type WorkflowRule } from "../workflow/rules.ts";
import { koreanNames } from "../workflow/prompts.ts";
import { projectWorkflowRules } from "../workflow/sources.ts";
import { cardToolNames } from "../workflow/card-capabilities.ts";
import {
  CardAgent,
  CardAgentResult,
  CardVerdict,
  CardVerifier,
  GoalConflictResolver,
  GoalVerifier,
  ExpectedResultVerifier,
  type CardAgentRun,
  type CardVerification,
  type GoalConflictResolution,
  type GoalVerification,
  type ExpectedResultVerification,
} from "./card-agent.ts";
import { cardToolProject, CardWorktrees, type CardWorktree } from "./worktree.ts";
import { CardFailure, CardYieldReason, VerdictFailure, type AgentFailureCode } from "./failures.ts";
import { fallbackLogged, logFailure } from "../runtime/logged-failures.ts";
import { PlanNodes } from "../workflow/plan-nodes.ts";
import {
  recordAgentAssumption,
  recordCardAssumption,
  type RecordAgentAssumptionInput,
} from "../workflow/question-tools.ts";
import { Workflows } from "../workflow/workflow.ts";
import { providerRetryDelay } from "../workflow/provider-retry.ts";
import { WorkTraceStore, type AttemptHandle } from "../work-trace/store.ts";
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
} from "./card-wiki.ts";
import { cardChangesTextAt } from "./card-changes.ts";
import { InterfaceReview, InterfaceReviewer } from "./interface-reviewer.ts";
import {
  BehavioralSpecResult,
  BehavioralSpecRunner,
  SpecCommand,
} from "./behavioral-spec-runner.ts";

/**
 * Production card agents: each card attempt and each verification is a named session subagent
 * whose file tools and commands are rooted at the card worktree, or at the project itself when its
 * cards run one at a time. The owner commits and integrates a worktree card's work; a command of
 * the agent's that would change git state is refused before it runs (`tools/approved.ts`). The
 * instructions hold for both.
 */

const cardInstructions = [
  "You carry out one card of a Goal board. Your file tools are rooted at the folder this card works in.",
  "- Do the card's work in that folder and nowhere else. Other cards may run at the same time in folders of their own.",
  "- Leave your changes in the files and do not commit, branch, merge or otherwise change git state; the owner handles that after you finish. Commands that change git state are refused here. Read-only git commands (git status, git diff, git log, git show) run at once with run_command.",
  "- Run the checks the card needs (tests, a build, a lint) with the lines of the project's command list: run them with run_command. When the list lacks a check, find its command and add it with edit_project_commands, then run it. The card's verifier reads the same list and runs checks the same way.",
  "- Follow the workflow rules listed with the card, and gather the evidence each one asks for.",
  "- When the card is done, reply with a short report of what you changed and how you checked it against the acceptance criteria.",
  "- If you cannot finish, say exactly what is missing; do not claim the card is done.",
  "- Call yield_card instead of finishing when you should not do the card yourself: MissingPrerequisite when out-of-scope prerequisite work must be done first, TooLarge when the card should be split, RuleUnclear when a rule or decision it depends on is unclear. Put what is needed in its note; your run ends after that step.",
  "- Call record_agent_assumption for a small non-blocking assumption you proceed on (a naming, a default the card leaves open): it is lighter than yield_card RuleUnclear and does not stop the card. Use yield_card RuleUnclear only when the card cannot proceed safely without a decision.",
  `- ${koreanNames}`,
].join("\n");

const verifierInstructions = [
  "You verify one finished card of a Goal board. Your tools are rooted at the folder holding the card's work; read its files and run its checks.",
  "- When the message includes the card's changed files and diff against the Goal branch, review that diff directly instead of re-running git status or git diff, reading full files only where surrounding context or truncated parts are needed.",
  "- Check every acceptance criterion, every piece of required evidence and the evidence each listed workflow rule asks for. When a criterion depends on tests or a build, run them with the lines of the project's command list with run_command; when the list lacks a check, find its command, add it with edit_project_commands and run it.",
  "- Do not change the files of the work you judge. When something needs fixing, do not pass the work, and give what must be fixed as the reason. If you change them, your verdict does not pass.",
  "- Call record_card_verdict exactly once with your verdict before your final message.",
  `- ${koreanNames}`,
].join("\n");

const goalVerifierInstructions = [
  "You verify a whole Goal branch after every card of its Goal board was integrated, before it merges into the user's branch. Your tools are rooted at a checkout of that branch; read its files and run its checks.",
  "- Check that the cards together meet the Goal's expected results and constraints. Run the project's tests or builds with the lines of the project's command list with run_command; when the list lacks a check, find its command, add it with edit_project_commands and run it.",
  "- Do not change the files of the work you judge. When something needs fixing, do not pass the work, and give what must be fixed as the reason. If you change them, your verdict does not pass.",
  "- Call record_card_verdict exactly once with your verdict before your final message.",
  `- ${koreanNames}`,
].join("\n");

const expectedResultVerifierInstructions = [
  "You check whether one expected result of a Goal is met, now that every card serving it is done. Your tools are rooted at the Goal's work; read its files and run its checks.",
  "- Judge the expected result itself, not only the cards' acceptance criteria: the cards are how the expected result was meant to be reached. When the expected result depends on tests or a build, run them with the lines of the project's command list with run_command; when the list lacks a check, find its command, add it with edit_project_commands and run it.",
  "- Do not change the files of the work you judge. When something needs fixing, do not pass the work, and give what must be fixed as the reason. If you change them, your verdict does not pass.",
  "- Call record_card_verdict exactly once before your final message: passed when the expected result is met, otherwise not passed with what is missing as the reason.",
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

/** Where the MCP servers a card's agent or verifier calls look, beside their own guides. */
const mcpFolderNote =
  "- MCP servers run for the project's main folder or the folder of the Goal's conversation, not the folder you work in: what they return shows that checkout without this card's changes. Check this card's own work with your file tools.";

/**
 * The run id a verifier's or resolver's agent name ends with. Matched whole, so a card whose id
 * starts with another card's verifier name is never taken for one of its runs.
 */
const runIdRest = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

const listed = (title: string, items: readonly string[]) =>
  items.length === 0 ? [] : [`${title}:`, ...items.map((item) => `- ${item}`)];

const cardText = (card: Card) =>
  [
    `Card ${card.id}: ${card.title}`,
    card.description,
    ...listed("Acceptance criteria", card.acceptanceCriteria),
    ...listed("Required evidence", card.requiredEvidence ?? []),
    ...listed("Expected files", card.boundaries ?? []),
  ].join("\n");

/**
 * The Goal a card belongs to, as its agent and its verifier read it: the card alone does not say
 * what the whole work is for, what must hold across every card or what was left out on purpose.
 */
const cardGoalText = (goal: GoalArtifact) =>
  [
    "The Goal this card is part of. It is context: do only this card's work, within these limits.",
    `Goal: ${goal.statement}`,
    ...listed("Constraints", goal.constraints),
    ...listed("Non-goals", goal.nonGoals),
    ...listed("Assumptions", goal.assumptions),
  ].join("\n");

/** The workflow rules a card refers to, with the evidence each asks for; none, nothing. */
const rulesText = (rules: readonly WorkflowRule[]) =>
  listed(
    "Workflow rules for this card",
    rules.map(
      (rule) =>
        `${rule.title}: ${rule.instruction}${rule.requiredEvidence.length === 0 ? "" : ` Evidence: ${rule.requiredEvidence.join("; ")}`}`,
    ),
  ).join("\n");

const CardVerdictInput = Schema.Struct({
  passed: Schema.Boolean,
  evidence: Schema.Array(Schema.String).annotate({
    description: "What you checked and what showed it, one item per criterion.",
  }),
  reason: Schema.optionalKey(
    Schema.String.annotate({ description: "Why the card does not pass yet, when it does not." }),
  ),
});

export const recordCardVerdict = {
  name: "record_card_verdict",
  description: "Record whether the card meets its acceptance criteria and required evidence.",
  parameters: CardVerdictInput,
} as const;

const rejected = (failure: VerdictFailure): CardVerdict => CardVerdict.Failed({ failure });

/** record_card_verdict for one verifier run, and the verdict it recorded. */
export const verdictRecorder = Effect.gen(function* () {
  const verdict = yield* Ref.make(Option.none<CardVerdict>());
  const record = (input: typeof CardVerdictInput.Type) =>
    Effect.as(
      Ref.set(
        verdict,
        Option.some<CardVerdict>(
          input.passed
            ? CardVerdict.Passed({ evidence: input.evidence })
            : rejected(
                VerdictFailure.cases.Rejected.make({
                  note: input.reason ?? input.evidence.join("; "),
                }),
              ),
        ),
      ),
      { recorded: true },
    );
  return {
    verdict: Ref.get(verdict),
    runTool: runTool({ ...recordCardVerdict, handler: record }),
  };
});

export const yieldCard = {
  name: "yield_card",
  description:
    "Stop this card without finishing it, with why: MissingPrerequisite (out-of-scope prerequisite work must be done first), TooLarge (the card should be split) or RuleUnclear (a rule or decision is unclear). Your run ends after this step.",
  // A flat object: providers refuse a union at the top of a tool's parameters.
  parameters: Schema.Struct({
    reason: Schema.Literals(["MissingPrerequisite", "TooLarge", "RuleUnclear"]),
    note: Schema.String.annotate({
      description: "What is needed or unclear, for the planner and a person to act on.",
    }),
  }),
} as const;

/** yield_card for one card agent run, and the reason it recorded. */
const yieldRecorder = Effect.gen(function* () {
  const reason = yield* Ref.make(Option.none<CardYieldReason>());
  return {
    reason: Ref.get(reason),
    runTool: runTool({
      ...yieldCard,
      handler: (input: typeof yieldCard.parameters.Type) =>
        Effect.as(
          Ref.set(
            reason,
            Option.some(CardYieldReason.cases[input.reason].make({ note: input.note })),
          ),
          { yielded: true },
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
  const outsideTools = yield* OutsideTools;
  const memoryTools = yield* MemoryTools;
  const approvedTools = yield* ApprovedTools;
  const mcpServers = yield* McpServers;
  const skillTools = yield* SkillTools;
  const crypto = yield* SecureRandom.SecureRandom;
  const digest = yield* Digest.Digest;
  const worktrees = yield* CardWorktrees;
  const workflows = yield* Workflows;
  const planNodes = yield* PlanNodes;
  const workTrace = yield* WorkTraceStore;
  const ruleContext = yield* Effect.context<FileSystem.FileSystem | Path.Path>();
  const wiki = yield* Wiki;
  const domainQuestions = yield* DomainQuestions;
  const interfaceReviewer = yield* InterfaceReviewer;
  const specRunner = yield* BehavioralSpecRunner;
  const checkContext = yield* Effect.context<
    FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner
  >();

  /** The Goal's effective wiki view; none when it cannot be read, which the logs say. */
  const cardWiki = (projectId: string, goalInstanceId: string) =>
    wiki.readGoalView(projectId, goalInstanceId).pipe(
      Effect.asSome,
      Effect.catch((error) => Effect.as(logFailure("Card wiki unread")(error), Option.none())),
    );
  const wikiText = Option.match({ onNone: () => "", onSome: wikiContextText });
  /** The Goal's domain questions as prompt text; "" when there are none or they cannot be read. */
  const cardQuestions = (projectId: string, goalInstanceId: string) =>
    domainQuestions.listQuestions(projectId, goalInstanceId).pipe(
      Effect.map(questionContextText),
      fallbackLogged("Card questions unread", () => ""),
    );

  /**
   * The rules `card` refers to that guide `phase`. The project's rule file is read from its own
   * folder, not the card's worktree, which lacks a file git does not track. Without them the card
   * still runs.
   */
  const cardRules = (projectId: string, card: Card, phase: RulePhase) =>
    projects.get(projectId).pipe(
      Effect.flatMap(projectWorkflowRules),
      Effect.provideContext(ruleContext),
      Effect.map(({ rules }) =>
        rulesText(referencedRules({ refs: card.ruleRefs, projectRules: rules, phase })),
      ),
      fallbackLogged("Card workflow rules unread", () => ""),
    );

  /**
   * The memory tools of the card's project, reading tool results of the Goal's conversation and its
   * card sessions; the name lists keep only `read_evidence` and `read_tool_result`.
   */
  const evidenceTools = (projectId: string, sessionId: string) =>
    memoryTools.toolsFor({ projectId, sessionId }, MemoryToolScope.Project());

  /**
   * The memory node of the Plan version the session runs as an attempt starts: where a card
   * session's work comes from. A running card cannot be edited, so it is the version the card
   * follows. None when there is no Plan or it could not be recorded.
   */
  const planOrigin = (sessionId: string) =>
    workflows.get(sessionId).pipe(
      Effect.flatMap((state) =>
        Option.match(Option.fromNullishOr(state.plan), {
          onNone: () => Effect.succeedNone,
          onSome: (plan) =>
            Effect.map(
              planNodes.forVersion(sessionId, plan.version),
              Option.map((node) => node.id),
            ),
        }),
      ),
      fallbackLogged("Card Plan version not recorded", Option.none<string>),
    );

  /** The session's Goal as a card reads it; without one, or unread, the card still runs. */
  const cardGoal = (sessionId: string) =>
    workflows.get(sessionId).pipe(
      Effect.map((state) => (state.goal === null ? "" : cardGoalText(state.goal))),
      fallbackLogged("Card Goal unread", () => ""),
    );

  /**
   * The MCP tools of a card of the Goal's conversation `sessionId`: the read-only tools of the
   * project's trusted servers, and every tool of the servers an editor attached to that
   * conversation (decided 2026-12-06). Both run for `home`, the conversation's folder, not the
   * card's. Each call asks first as the permission mode says, as in the chat
   * (`everyCallMcpTools`). A server that fails to start is left out, as in the chat.
   */
  const cardMcp = (home: Project, sessionId: string) =>
    Effect.map(mcpServers.cardRunTools(home, sessionId), (mcp) => ({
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

  /** The session's project as the card's tools see it, and the model the role runs on. */
  const cardSetting = Effect.fnUntraced(function* (
    sessionId: string,
    projectId: string,
    worktree: CardWorktree,
    role: AgentRole,
  ) {
    // The card works under the permission mode of the Goal's conversation, and its copy stands
    // for that conversation's folder (the scope's `userRoot`), where the Goal started.
    const session = yield* sessions.get(sessionId);
    const project = yield* sessions.projectForRun(yield* projects.get(projectId), session);
    const selection = yield* active.selectedFor(role, session.model);
    const carded = cardToolProject(project, worktree);
    // Skills as the chat offers them: find_skill and read_skill over the catalog of the card's folder.
    const skills: SkillToolset = yield* skillTools.toolsFor(carded, sessionId);
    return {
      project: carded,
      mcp: yield* cardMcp(project, sessionId),
      skills,
      selection: Option.fromNullishOr(selection),
    };
  });

  const failed = (code: AgentFailureCode): CardAgentResult =>
    CardAgentResult.Failed({ failure: CardFailure.cases.Agent.make({ code }) });
  const unavailable = <E extends { readonly _tag: string }>(error: E) =>
    Effect.as(logFailure("Goal board card agent unavailable")(error), failed("unavailable"));
  /** How a working subagent's run ended, as the board reads it. */
  const endedAs = (result: Effect.Success<ReturnType<Subagents["Service"]["runAttempt"]>>) =>
    Option.match(Option.fromNullishOr(result), {
      onNone: () => failed("not_started"),
      onSome: (ended) =>
        Match.value(ended).pipe(
          Match.discriminatorsExhaustive("status")({
            completed: ({ answer }) => CardAgentResult.Finished({ report: answer }),
            failed: () => failed("failed"),
            cancelled: () => failed("cancelled"),
            interrupted: () => failed("cancelled"),
          }),
        ),
    });
  /**
   * A failed card run that something outside cut off after it got somewhere runs again off the
   * ladder; one that went on
   * with a cut run and saved no step, and every other failure, climbs it.
   */
  const failedRun = (stored: Option.Option<StoredRun>): CardAgentResult =>
    stored.pipe(
      Option.filter((run) => cutOutside(run) && madeProgress(run)),
      Option.flatMap((run) => decodeRunFailureCode(run.error?.code)),
      Option.match({
        onNone: () => failed("failed"),
        onSome: (code) =>
          CardAgentResult.Failed({ failure: CardFailure.cases.CutOff.make({ code }) }),
      }),
    );
  /** How a card's working agent ended, read with the record of its run. */
  const cardEndedAs = (
    result: Effect.Success<ReturnType<Subagents["Service"]["runAttempt"]>>,
    runId: Option.Option<string>,
  ) =>
    result?.status === "failed"
      ? Effect.map(
          Option.match(runId, {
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
   * Work Trace, which leaves it as the failed run left it. Unread, it is not.
   */
  const stillWanted = (sessionId: string, goalInstanceId: string) => (ran: AttemptHandle) =>
    Effect.all(
      [workflows.goalInstanceId(sessionId), workTrace.statusOfTask(sessionId, ran.taskId)],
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
   * is a run of its own: `attempt` gets whether it goes on with a cut try. The last try's result
   * is the result.
   */
  const whileCutOff = <A, E, R>(
    attempt: (continuesCut: boolean) => Effect.Effect<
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
      continuesCut: boolean,
    ): Effect.Effect<A, E | Effect.Error<ReturnType<typeof runStore.run>>, R> =>
      Effect.gen(function* () {
        const { ended, ran, recorded } = yield* attempt(continuesCut);
        if (recorded) return ended;
        const cut = yield* Option.match(ran, {
          onNone: () => Effect.succeedNone,
          onSome: (handle) =>
            Effect.map(runStore.run(handle.chatRunId), (stored) =>
              Option.as(Option.filter(stored, retriedAfter), handle),
            ),
        });
        if (Option.isNone(cut)) return ended;
        yield* Effect.sleep(yield* providerRetryDelay);
        // Read after the wait: a Goal stopped or replaced meanwhile, or a stopped task, ends here.
        return (yield* goesOn(cut.value)) ? yield* go(true) : ended;
      });
    return go(false);
  };
  /** The tools a card agent and a verifier get in `project`: the ones the planner was told. */
  const workTools = (
    project: Project,
    projectId: string,
    sessionId: string,
    mcp: { readonly tools: readonly RunTool[] },
    skills: SkillToolset,
  ) => [
    ...allowed(cardToolNames)([
      ...fileTools.toolsFor(project),
      ...outsideTools.toolsFor(project),
      ...approvedTools.toolsFor(project, "reviewed"),
      ...evidenceTools(projectId, sessionId),
      ...skills.tools,
      projectCommands.toolFor(projectId),
    ]),
    ...mcp.tools,
  ];
  const agent = CardAgent.of({
    run: Effect.fnUntraced(
      function* (run: CardAgentRun) {
        const { project, mcp, skills, selection } = yield* cardSetting(
          run.sessionId,
          run.projectId,
          run.worktree,
          "executor",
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
              onSome: ({ runId, redelivered, sameGeneration }) =>
                Effect.map(
                  runStore.run(runId),
                  Option.map((stored) => ({ stored, redelivered, sameGeneration })),
                ),
            });
            // A restart cut this attempt's earlier delivery off. One that went on with a cut run
            // in this conversation and saved no step is not run again: the card climbs its ladder.
            if (
              Option.exists(
                previous,
                ({ stored, redelivered, sameGeneration }) =>
                  sameGeneration && redelivered && !madeProgress(stored),
              )
            )
              return failed("failed");
            const ranId = yield* Ref.make(Option.none<string>());
            const message = [
              ...Option.match(run.previousRun, {
                onNone: () => [],
                onSome: ({ sameGeneration }) => [
                  sameGeneration
                    ? "You worked on this card before. Your earlier changes are already in your folder: check what is there before you change anything, and do not redo work that is done."
                    : "You worked on this card before, in an earlier conversation that is not shown here. Your earlier changes are already in your folder: read the files and the git history to see what is done before you change anything, and do not redo work that is done.",
                ],
              }),
              ...listed("Since your last run", run.notes),
              yield* cardGoal(run.sessionId),
              cardText(run.card),
              yield* cardRules(run.projectId, run.card, "execute"),
              wikiText(yield* cardWiki(run.projectId, run.goalInstanceId)),
              yield* cardQuestions(run.projectId, run.goalInstanceId),
            ]
              .filter((part) => part !== "")
              .join("\n\n");
            const origin = yield* planOrigin(run.sessionId);
            const yielded = yield* yieldRecorder;
            const result = yield* subagents.runAttempt(
              {
                project,
                sessionId: run.sessionId,
                origin: Effect.succeed(origin),
                runId: boardRunId(run.goalInstanceId, run.card.id, run.attemptNo),
                selection: chosen,
                tools: [
                  ...workTools(project, run.projectId, run.sessionId, mcp, skills),
                  yielded.runTool,
                  runTool({
                    ...recordAgentAssumption,
                    handler: (input: RecordAgentAssumptionInput) =>
                      recordCardAssumption({
                        ...input,
                        projectId: run.projectId,
                        goalInstanceId: run.goalInstanceId,
                        cardId: run.card.id,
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
                // The step that called yield_card is the run's last.
                finishAfterStep: Effect.map(yielded.reason, Option.isSome),
              },
              {
                agent: `card-${run.card.id}-g${run.generation}`,
                message,
                instructions: cardInstructions,
                // A new generation's thread tells the calls the card's earlier ones were cut with.
                role: { prefix: `card-${run.card.id}-g`, rest: /^\d+$/u },
                // It goes on with a run a restart or a failure on the way cut off, only in the same
                // conversation: a new generation's first run starts a new one.
                continuesCut: Option.exists(
                  previous,
                  ({ stored, redelivered, sameGeneration }) =>
                    sameGeneration && (redelivered || cutOutside(stored)),
                ),
              },
              (handle) =>
                Effect.andThen(
                  Ref.set(ranId, Option.some(handle.chatRunId)),
                  run.register({ runId: handle.chatRunId, traceAttemptId: handle.id }),
                ),
            );
            // A yield stands before any other ending: the card stops without failing.
            return yield* Option.match(yield* yielded.reason, {
              onSome: (reason) => Effect.succeed(CardAgentResult.Yielded({ reason })),
              onNone: () => Effect.flatMap(Ref.get(ranId), (id) => cardEndedAs(result, id)),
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
      // The card run's tool calls join this span's trace.
      Effect.withSpan("CardAgent.run"),
    ),
  });

  /**
   * The tracked files of the checkout at `root` that differ from its HEAD, each with a digest of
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
   * One verifier run that must record a verdict, and does not pass work it changed. A try cut off
   * from outside before it recorded one runs again after a short wait while it gets somewhere; the
   * caller sees only the last try's verdict.
   */
  const runVerifier = Effect.fnUntraced(
    function* (input: {
      readonly sessionId: string;
      readonly projectId: string;
      /** The Goal the verification is for; a try is not run again once the session runs another. */
      readonly goalInstanceId: string;
      readonly worktree: CardWorktree;
      /** Each verification is its own run: Work Trace refuses a second invocation under one run. */
      readonly runPrefix: string;
      /**
       * Each verification also gets its own agent, named this plus the run's id. A named agent keeps
       * its conversation, so a reused verifier saw its earlier verdict and judged again without
       * recording one, while each run's recorder starts empty.
       */
      readonly agent: string;
      readonly message: string;
      readonly instructions: string;
    }) {
      const { project, mcp, skills, selection } = yield* cardSetting(
        input.sessionId,
        input.projectId,
        input.worktree,
        "verifier",
      );
      const verified = (chosen: Option.Option.Value<typeof selection>) =>
        Effect.gen(function* () {
          const origin = yield* planOrigin(input.sessionId);
          // Read before the first try and after the last: a cut try's changes count too.
          const before = yield* trackedStateAt(project.root);
          // Each try is its own run, agent and recorder.
          const attempt = (continuesCut: boolean) =>
            Effect.gen(function* () {
              const id = yield* crypto.uuidV7();
              const recorder = yield* verdictRecorder;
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
                  runId: `${input.runPrefix}:${id}`,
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
                  continuesCut,
                },
                (handle) => Ref.set(ran, Option.some(handle)),
              );
              const verdict = yield* recorder.verdict;
              const handle = yield* Ref.get(ran);
              return {
                ended: { result, verdict, handle },
                ran: handle,
                recorded: Option.isSome(verdict),
              };
            });
          const { result, verdict, handle } = yield* whileCutOff(
            attempt,
            stillWanted(input.sessionId, input.goalInstanceId),
          );
          const after = yield* trackedStateAt(project.root);
          // The card's work was committed before this run, so what the verifier changed would not
          // be integrated: a verdict that passes it would pass something else than what merges.
          const changed = Option.match(Option.all([before, after]), {
            onNone: () => [],
            onSome: ([was, now]) => changedBetween(was, now),
          });
          return Arr.isReadonlyArrayNonEmpty(changed)
            ? rejected(VerdictFailure.cases.ChangedWork.make({ files: changed }))
            : Option.isSome(verdict)
              ? verdict.value
              : result?.status === "completed"
                ? rejected(VerdictFailure.cases.NoVerdict.make({}))
                : rejected(
                    VerdictFailure.cases.NotFinished.make(
                      optionalProperty("code", Option.getOrUndefined(yield* endedWith(handle))),
                    ),
                  );
        });
      return yield* Option.match(selection, {
        onNone: () =>
          Effect.succeed(rejected(VerdictFailure.cases.ModelSelectionRequired.make({}))),
        onSome: verified,
      });
    },
    Effect.catch((error) =>
      Effect.as(
        logFailure("Card verifier unavailable")(error),
        rejected(VerdictFailure.cases.Unavailable.make({})),
      ),
    ),
    // The verifier run's tool calls join this span's trace.
    Effect.withSpan("CardAgent.verify"),
  );

  /**
   * The 어휘 export 검사: changed exports that use a forbidden synonym fail the card without a
   * verifier run. When git or the parser cannot tell, the logs say so and the verifier runs.
   */
  const forbiddenExports = (input: CardVerification, view: Option.Option<WikiView>) =>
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

  /** What the card changed; "" for a card already on the Goal branch, whose report names the cause. */
  const cardChanges = (input: CardVerification) =>
    input.onGoalBranch === true
      ? Effect.succeed("")
      : cardChangesTextAt(
          input.worktree.toolRoot,
          input.goalInstanceId,
          input.card.boundaries,
        ).pipe(
          Effect.provideContext(checkContext),
          Effect.catch((error) => Effect.as(logFailure("Card diff summary skipped")(error), "")),
        );

  const verifyCardWithAgent = Effect.fnUntraced(function* (
    input: CardVerification,
    context: {
      readonly goal: string;
      readonly rules: string;
      readonly view: Option.Option<WikiView>;
      readonly questions: string;
    },
  ) {
    const changes = yield* cardChanges(input);
    return yield* runVerifier({
      sessionId: input.sessionId,
      projectId: input.projectId,
      goalInstanceId: input.goalInstanceId,
      worktree: input.worktree,
      runPrefix: boardRunId(input.goalInstanceId, input.card.id, "verify"),
      agent: `card-${input.card.id}-verify`,
      message: [
        context.goal,
        cardText(input.card),
        context.rules,
        wikiText(context.view),
        context.questions,
        changes,
        `The card's agent reported:\n${input.report}`,
      ]
        .filter((part) => part !== "")
        .join("\n\n"),
      instructions: verifierInstructions,
    });
  });

  const verify = (input: CardVerification) =>
    Effect.flatMap(
      Effect.all(
        [
          cardGoal(input.sessionId),
          cardRules(input.projectId, input.card, "verify"),
          cardWiki(input.projectId, input.goalInstanceId),
          cardQuestions(input.projectId, input.goalInstanceId),
        ],
        { concurrency: 1 },
      ),
      ([goal, rules, view, questions]) =>
        Effect.flatMap(forbiddenExports(input, view), (forbidden) =>
          Arr.isReadonlyArrayNonEmpty(forbidden)
            ? Effect.succeed(
                rejected(
                  VerdictFailure.cases.Rejected.make({ note: forbiddenExportsNote(forbidden) }),
                ),
              )
            : verifyCardWithAgent(input, { goal, rules, view, questions }),
        ),
    );

  /**
   * The Goal verification in order: the blind interface review, then the behavioral specs, then the
   * verifier subagent. A stage that does not pass ends the check; the later ones do not run.
   */
  const verifyGoal = (input: GoalVerification) =>
    Effect.flatMap(cardWiki(input.projectId, input.goalInstanceId), (view) =>
      Effect.flatMap(reviewInterface(input, view), (reviewed) =>
        Option.match(reviewed, {
          onSome: (verdict) => Effect.succeed(verdict),
          onNone: () =>
            Effect.flatMap(runSpecs(input, view), (specs) =>
              Option.match(specs, {
                onSome: (verdict) => Effect.succeed(verdict),
                onNone: () => runGoalVerifier(input, view),
              }),
            ),
        }),
      ),
    );

  /** The interface review's failing verdict; none when it passed or has no target to compare. */
  const reviewInterface = (input: GoalVerification, view: Option.Option<WikiView>) =>
    Option.match(Option.all({ view, target: Option.fromNullishOr(input.targetBranch) }), {
      onNone: () => Effect.succeed(Option.none<CardVerdict>()),
      onSome: ({ view: found, target }) =>
        Effect.map(
          interfaceReviewer.review({
            checkout: input.checkout.toolRoot,
            targetBranch: target,
            view: found,
          }),
          (review) =>
            InterfaceReview.$match(review, {
              Passed: () => Option.none<CardVerdict>(),
              NotPassed: ({ failure }) => Option.some(rejected(failure)),
            }),
        ),
    });

  /** The behavioral specs' failing verdict; none when every spec of the view passed. */
  const runSpecs = (input: GoalVerification, view: Option.Option<WikiView>) =>
    Option.match(view, {
      onNone: () => Effect.succeed(Option.none<CardVerdict>()),
      onSome: (found) =>
        Effect.map(specRunner.run({ checkout: input.checkout.toolRoot, view: found }), (result) =>
          BehavioralSpecResult.$match(result, {
            Passed: () => Option.none<CardVerdict>(),
            Rejected: ({ specVerification }) =>
              Option.some(
                rejected(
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
      worktree: input.checkout,
      runPrefix: boardRunId(input.goalInstanceId, "goal", "verify"),
      agent: "goal-verify",
      message: [
        `Goal: ${input.goal.statement}`,
        ...listed(
          "Expected results",
          input.goal.expectedResults.map(({ id, text }) => `${id}: ${text}`),
        ),
        ...listed("Constraints", input.goal.constraints),
        ...listed(
          "Cards integrated into the Goal branch",
          input.cards.map((card) => `${card.id}: ${card.title}`),
        ),
        ...[wikiText(view)].filter((part) => part !== ""),
      ].join("\n"),
      instructions: goalVerifierInstructions,
    });

  const verifyExpectedResult = (input: ExpectedResultVerification) =>
    Effect.flatMap(cardWiki(input.projectId, input.goalInstanceId), (view) =>
      runVerifier({
        sessionId: input.sessionId,
        projectId: input.projectId,
        goalInstanceId: input.goalInstanceId,
        worktree: input.checkout,
        runPrefix: boardRunId(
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
            ? "Cards that served it:"
            : "No card named this expected result. Judge it against the work of every card of the Goal, all of them done:",
          ...input.cards.map(cardText),
          ...[wikiText(view)].filter((part) => part !== ""),
        ].join("\n\n"),
        instructions: expectedResultVerifierInstructions,
      }),
    );

  /**
   * One run of its own per try: the checkout is the same, and the notes say what is left. A run cut
   * off from outside runs again after a short wait while it gets somewhere; the caller sees only
   * how the last one ended.
   */
  const resolveConflict = Effect.fnUntraced(
    function* (input: GoalConflictResolution) {
      const { project, mcp, skills, selection } = yield* cardSetting(
        input.sessionId,
        input.projectId,
        input.checkout,
        "executor",
      );
      const resolved = (chosen: Option.Option.Value<typeof selection>) =>
        Effect.gen(function* () {
          const origin = yield* planOrigin(input.sessionId);
          const attempt = (continuesCut: boolean) =>
            Effect.gen(function* () {
              const id = yield* crypto.uuidV7();
              const ran = yield* Ref.make(Option.none<AttemptHandle>());
              const result = yield* subagents.runAttempt(
                {
                  project,
                  sessionId: input.sessionId,
                  origin: Effect.succeed(origin),
                  runId: `${boardRunId(input.goalInstanceId, "goal", "merge")}:${id}`,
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
                  continuesCut,
                },
                (handle) => Ref.set(ran, Option.some(handle)),
              );
              return { ended: result, ran: yield* Ref.get(ran), recorded: false };
            });
          return endedAs(
            yield* whileCutOff(attempt, stillWanted(input.sessionId, input.goalInstanceId)),
          );
        });
      return yield* Option.match(selection, {
        onNone: () => Effect.succeed(failed("model_selection_required")),
        onSome: resolved,
      });
    },
    Effect.catch(unavailable),
    // The resolver run's tool calls join this span's trace.
    Effect.withSpan("CardAgent.resolveGoalConflict"),
  );

  return {
    agent,
    verifier: CardVerifier.of({ verify }),
    goalVerifier: GoalVerifier.of({ verify: verifyGoal }),
    expectedResultVerifier: ExpectedResultVerifier.of({ verify: verifyExpectedResult }),
    conflictResolver: GoalConflictResolver.of({ resolve: resolveConflict }),
  };
});

/** Card agents and verifiers that run as session subagents in the card worktrees. */
export const subagentCardAgentsLayer = Layer.effectContext(
  Effect.map(make, ({ agent, verifier, goalVerifier, expectedResultVerifier, conflictResolver }) =>
    Context.make(CardAgent, agent).pipe(
      Context.add(CardVerifier, verifier),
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
      InterfaceReviewer.layer,
      BehavioralSpecRunner.layer.pipe(Layer.provide(SpecCommand.layer)),
    ),
  ),
);
