import { Context, Data, type Effect, type Option } from "effect";
import type { GoalArtifact, ExpectedResult, GoalTask } from "../goals/goal-state.ts";
import type { ExpectedResultServed } from "../goals/expected-result-verdicts.ts";
import type { BoardStorageFailed } from "./goal-task-attempts.ts";
import type {
  GoalTaskFailure,
  GoalTaskDecisionRequestReason,
  VerdictFailure,
} from "./goal-task-failure-reasons.ts";
import type { GoalTaskWorktree } from "./worktree.ts";

/**
 * The agents a Goal task runs with. The queue handler and Goal orchestration depend on these
 * contracts only; production runs them as session subagents (`goal-task-agent-runner.ts`), tests
 * with scripted fakes.
 */

/** One delivery of a Goal task attempt. */
export interface GoalTaskAgentRun {
  readonly sessionId: string;
  readonly projectId: string;
  readonly goalInstanceId: string;
  readonly goalTask: GoalTask;
  readonly attemptNo: number;
  /**
   * Where the agent's file tools and commands are rooted: the Goal task worktree, or the project itself
   * when the project cannot have worktrees and its Goal tasks run one at a time.
   */
  readonly worktree: GoalTaskWorktree;
  /**
   * The agent run the Goal task's latest delivery in this delivery's generation started, or else its
   * latest delivery's: a Goal task a person reopened for an earlier agent goes back to that agent's
   * conversation. None when the Goal task never ran; otherwise the agent goes on in the same worktree,
   * where the files written earlier already are. `redelivered`: it was this attempt's own earlier
   * delivery, which a restart cut off. `sameGeneration`: it ran in this delivery's agent
   * conversation; a new generation starts a new conversation, which does not go on with it.
   */
  readonly previousRun: Option.Option<{
    readonly subagentRunId: string;
    readonly redelivered: boolean;
    readonly sameGeneration: boolean;
  }>;
  /** Changes Goal orchestration applied to the Goal task since its last run, for the agent to follow. */
  readonly notes: readonly string[];
  /**
   * Names a new agent conversation; it changes when the Goal task is reassigned, and when an attempt
   * failed or its verifier rejected it. A person's message to an earlier agent of the Goal task sets it
   * back to that agent's.
   */
  readonly generation: number;
  /** Called once the agent run has an id and before it can call any tool. */
  readonly register: (run: {
    readonly subagentRunId: string;
    readonly traceAttemptId: string | null;
  }) => Effect.Effect<void, BoardStorageFailed>;
}

export type GoalTaskAgentResult = Data.TaggedEnum<{
  Finished: { readonly report: string };
  Failed: { readonly failure: GoalTaskFailure };
  /** The agent stopped the Goal task with request_goal_task_decision: no verifier, no failure. */
  DecisionRequested: { readonly reason: GoalTaskDecisionRequestReason };
}>;
export const GoalTaskAgentResult = Data.taggedEnum<GoalTaskAgentResult>();

/**
 * Runs one delivery of a Goal task. Interrupting it stops the agent; the run's checkpoint is recorded
 * before the effect ends.
 */
export class GoalTaskAgent extends Context.Service<
  GoalTaskAgent,
  { readonly run: (run: GoalTaskAgentRun) => Effect.Effect<GoalTaskAgentResult> }
>()("memory-agent/goal-board/goal-task-agent/GoalTaskAgent") {}

export interface GoalTaskVerification {
  readonly sessionId: string;
  readonly projectId: string;
  readonly goalInstanceId: string;
  readonly goalTask: GoalTask;
  readonly worktree: GoalTaskWorktree;
  /** What the Goal task's agent reported for the attempt being verified. */
  readonly report: string;
  /**
   * Set when the Goal task's work is on the Goal branch already and `worktree` is the Goal worktree: what
   * the Goal task changed cannot be told from its difference to that branch.
   */
  readonly onGoalBranch?: true;
}

export type VerificationResult = Data.TaggedEnum<{
  Passed: { readonly evidence: readonly string[] };
  Failed: { readonly failure: VerdictFailure };
}>;
export const VerificationResult = Data.taggedEnum<VerificationResult>();

/** Checks a finished Goal task against its acceptance criteria and required evidence. */
export class GoalTaskVerifier extends Context.Service<
  GoalTaskVerifier,
  { readonly verify: (input: GoalTaskVerification) => Effect.Effect<VerificationResult> }
>()("memory-agent/goal-board/goal-task-agent/GoalTaskVerifier") {}

/** The Goal branch as a whole, after every Goal task is in it. */
export interface GoalVerification {
  readonly sessionId: string;
  readonly projectId: string;
  readonly goalInstanceId: string;
  readonly goal: GoalArtifact;
  readonly goalTasks: readonly GoalTask[];
  /** A detached worktree of the Goal branch commit being checked. */
  readonly worktree: GoalTaskWorktree;
  /** The user's branch the Goal merges into; the wiki rule verification compares against it. */
  readonly targetBranch?: string | null;
}

/**
 * Verifies the Goal branch before the Goal merge. Verification runs
 * again for every new Goal branch commit, such as after the user's branch was taken in.
 */
export class GoalVerifier extends Context.Service<
  GoalVerifier,
  { readonly verify: (input: GoalVerification) => Effect.Effect<VerificationResult> }
>()("memory-agent/goal-board/goal-task-agent/GoalVerifier") {}

/** A conflicted take-in of the user's branch, left in a worktree of the Goal branch. */
export interface GoalConflictResolution {
  readonly sessionId: string;
  readonly projectId: string;
  readonly goalInstanceId: string;
  readonly goal: GoalArtifact;
  /** The user's branch whose changes meet the Goal's. */
  readonly targetBranch: string;
  /** Files git left with conflict markers. */
  readonly files: readonly string[];
  /** The worktree holding the unfinished merge. */
  readonly worktree: GoalTaskWorktree;
  /** What the owner found after an earlier try in the same worktree. */
  readonly notes: readonly string[];
}

/**
 * Resolves the conflicts of taking the user's branch into the Goal branch. The owner commits the
 * merge afterwards, and the Goal-level verification runs on it before the user's branch moves.
 */
export class GoalConflictResolver extends Context.Service<
  GoalConflictResolver,
  { readonly resolve: (input: GoalConflictResolution) => Effect.Effect<GoalTaskAgentResult> }
>()("memory-agent/goal-board/goal-task-agent/GoalConflictResolver") {}

/** One expected result of the Goal, once every Goal task serving it is done. */
export interface ExpectedResultVerification {
  readonly sessionId: string;
  readonly projectId: string;
  readonly goalInstanceId: string;
  readonly goal: GoalArtifact;
  readonly expectedResult: ExpectedResult;
  /**
   * Whether the Goal tasks named the expected result, or no Goal task did and they are the whole finished
   * Plan.
   */
  readonly served: ExpectedResultServed;
  /** The Goal tasks that serve the expected result. */
  readonly goalTasks: readonly GoalTask[];
  /** A worktree of the Goal branch, or the project itself for a Goal without worktrees. */
  readonly worktree: GoalTaskWorktree;
}

/**
 * Whether the Goal's work meets one expected result: Passed when it does, Failed with a Rejected
 * note when it checked and found the expected result short. The verdict goes to the expected result
 * verdicts.
 */
export class ExpectedResultVerifier extends Context.Service<
  ExpectedResultVerifier,
  { readonly verify: (input: ExpectedResultVerification) => Effect.Effect<VerificationResult> }
>()("memory-agent/goal-board/goal-task-agent/ExpectedResultVerifier") {}
