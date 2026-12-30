import {
  Array as Arr,
  Context,
  DateTime,
  Effect,
  FiberMap,
  FileSystem,
  HashMap,
  HashSet,
  Layer,
  Match,
  Option,
  Predicate,
  Ref,
  Schema,
  Stream,
} from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { keyedSerialLimit } from "../concurrency/keyed-limit.ts";
import { ChangeEvents } from "../events/changes.ts";
import { findExecutable } from "../runtime/host.ts";
import { BoardAuthor } from "../goals/goal-task.ts";
import type { GoalArtifact, GoalTask } from "../goals/contracts.ts";
import {
  ExpectedResultVerdicts,
  expectedResultStandings,
  ExpectedResultStatus,
  servingGoalTaskWork,
  servingGoalTasks,
} from "../goals/expected-result-verdicts.ts";
import { GoalStates } from "../goals/goal-state.ts";
import {
  type VerificationResult,
  GoalTaskVerifier,
  GoalConflictResolver,
  GoalVerifier,
  ExpectedResultVerifier,
} from "./goal-task-agent.ts";
import { GoalTaskAttempts, type BoardGoal } from "./goal-task-attempts.ts";
import { GoalTaskPendingReason, VerdictFailure } from "./goal-task-failure-reasons.ts";
import { clearUnverifiedForRetry } from "./unverified.ts";
import {
  GoalMergeState,
  GoalMergeSettingsStore,
  isGoalMergeQueueProcessingFinished,
} from "./goal-merge-settings.ts";
import {
  DecisionAnswer,
  type DecisionAsked,
  DecisionKind,
  DecisionOccasion,
  goalWideDecisionId,
  DecisionScope,
  DeveloperDecisions,
} from "./developer-decision.ts";
import { overlappingBoundaries, GoalScheduler } from "./goal-scheduler.ts";
import {
  type GoalTaskWorktree,
  GoalTaskWorktrees,
  type GoalMergeConflict,
  GoalMergeResolution,
  type GoalRef,
  goalsInRepositoryOf,
} from "./worktree.ts";
import { GoalOrchestrationHealth } from "./goal-orchestration-health.ts";
import { SupervisedStep } from "../runtime/supervised-retry.ts";
import { fallbackLogged } from "../runtime/logged-failures.ts";
import { Wiki } from "../wiki/wiki.ts";
import { DomainQuestions } from "../questions/questions.ts";
import type { GoalMergeBriefingView } from "./contracts.ts";
import { goalMergeBriefing } from "./goal-merge-briefing.ts";

/**
 * The Goal Merge queue of the Goal Scheduler. A Goal whose Goal tasks are all done and whose expected
 * results the verifier judged all met takes the user's branch in, passes the Goal-level
 * verification, and then moves the user's branch to the Goal branch. Merges into one branch run one
 * at a time, by the owner. A conflict with the user's branch is resolved by an agent on the Goal
 * branch and verified again; protected branches, and conflicts the agent leaves, go to a person. A
 * worktree with uncommitted changes is waited for, never overwritten.
 *
 * A merged Goal tells the project's other Goals with the same target, which take the change in and
 * verify again only the finished Goal tasks it touches. Every step reads the refs again, so running a
 * step twice is safe; the one effect that cannot be checked afterwards, a pull request, is never
 * run again on its own.
 */

/** The decisions the Goal Merge queue asks under its own name. */
const queueAuthor = (goalInstanceId: string): BoardAuthor =>
  BoardAuthor.cases.Run.make({ runId: `board-merge:${goalInstanceId}` });

/** How many times the user's branch may move under one merge before the next look tries again. */
const mergeRounds = 3;

/** How many read-only expected result verifications share one Goal worktree at the same time. */
const expectedResultVerificationConcurrency = 4;

/** Whether the verifier judged the expected result: met, or not met and why. */
const expectedResultJudged = Match.typeTags<VerificationResult>()({
  Passed: () => true,
  Failed: ({ failure }) => VerdictFailure.guards.Rejected(failure),
});

/** Whether the verdict did not count because the worktree changed while the verifier ran. */
const worktreeEdited = Match.typeTags<VerificationResult>()({
  Passed: () => false,
  Failed: ({ failure }) => VerdictFailure.guards.ChangedWork(failure),
});

/**
 * How many runs the conflict resolver gets in one worktree before a person is asked; the same as a
 * Goal task's conflict rounds (`conflictRoundsBeforePerson` in Goal orchestration).
 */
const conflictTries = 3;

const merge = GoalMergeState.cases;

/** Why a person asked for rework at the Goal merge review; the planner reads it as the failure. */
const reworkNote = "A person asked for rework at the Goal merge review.";

/**
 * Whether the Goal carries a Goal merge briefing: a draft or approved wiki Overlay, a
 * domain question or an agent assumption. A Goal without one keeps the old merge path.
 */
const hasGoalMergeBriefing = (briefing: GoalMergeBriefingView) =>
  briefing.overlayStatus === "draft" ||
  briefing.overlayStatus === "approved" ||
  briefing.questions.implementedDefaults.length + briefing.questions.answered.length > 0 ||
  briefing.assumptions.length > 0;

interface Changes {
  readonly added: ReadonlyArray<object>;
  readonly modified: ReadonlyArray<object>;
  readonly removed: ReadonlyArray<object>;
}
const changeCount = (changes: Changes) =>
  changes.added.length + changes.modified.length + changes.removed.length;

/** The counts of the Goal 병합 브리핑 a GoalMergeReview request shows. */
const briefingCounts = ({ wikiDiff, questions, assumptions }: GoalMergeBriefingView) => ({
  domainChanges: changeCount(wikiDiff.domainPages) + changeCount(wikiDiff.domainRules),
  adrChanges: changeCount(wikiDiff.adrs) + wikiDiff.adrs.superseded.length,
  vocabularyChanges: changeCount(wikiDiff.vocabularyEntries),
  unansweredDefaults: questions.implementedDefaults.length,
  assumptions: assumptions.length,
});

/**
 * What a Goal's new merge state does to its wiki Overlay: Merged promotes it into Base, Stopped
 * discards it, and every other state (ManualMerge and PullRequestCreated included) leaves it.
 * A wiki failure is logged and does not undo the merge state already stored.
 */
export const followMergeInWiki = (input: {
  readonly goalInstanceId: string;
  readonly state: GoalMergeState | null;
}) =>
  Effect.gen(function* () {
    const wiki = yield* Wiki;
    if (input.state === null) return;
    yield* Match.value(input.state).pipe(
      Match.tag("Merged", () =>
        wiki.promoteOverlay(input.goalInstanceId).pipe(
          Effect.asVoid,
          // A Goal that never wrote to the wiki has nothing to promote.
          Effect.catchTag("OverlayNotFound", () => Effect.void),
        ),
      ),
      Match.tag("Stopped", () => wiki.discardOverlay(input.goalInstanceId)),
      Match.orElse(() => Effect.void),
      fallbackLogged(
        "Wiki Overlay not promoted or discarded after the Goal's merge",
        () => undefined,
      ),
    );
  });

/** What a step can change about a Goal's schedule. */
const sameMergeSettings = Schema.toEquivalence(
  Schema.Option(
    Schema.Struct({
      targetBranch: Schema.NullOr(Schema.String),
      upstreamPending: Schema.Boolean,
      merge: Schema.NullOr(GoalMergeState),
      verifiedHead: Schema.NullOr(Schema.String),
    }),
  ),
);

const make = Effect.gen(function* () {
  const mergeSettingsStore = yield* GoalMergeSettingsStore;
  const worktrees = yield* GoalTaskWorktrees;
  const decisions = yield* DeveloperDecisions;
  const goalVerifier = yield* GoalVerifier;
  const conflictResolver = yield* GoalConflictResolver;
  const goalTaskVerifier = yield* GoalTaskVerifier;
  const expectedResultVerifier = yield* ExpectedResultVerifier;
  const expectedResultVerdicts = yield* ExpectedResultVerdicts;
  const goalStates = yield* GoalStates;
  const attempts = yield* GoalTaskAttempts;
  const scheduler = yield* GoalScheduler;
  const health = yield* GoalOrchestrationHealth;
  const events = yield* ChangeEvents;
  const wiki = yield* Wiki;
  const questions = yield* DomainQuestions;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const fs = yield* FileSystem.FileSystem;
  const serially = yield* keyedSerialLimit();
  const running = yield* FiberMap.make<string>();
  /**
   * Expected result verifications that ended without a result (the verifier could not run or
   * recorded none), by Goal and expected result: the check it was and why. A look does not start
   * the same check again at once; the board shows why until the user asks for it again. In memory:
   * a restarted owner tries again.
   */
  const unverified = yield* Ref.make(
    HashMap.empty<
      string,
      {
        readonly goalInstanceId: string;
        readonly expectedResultId: string;
        readonly attempt: string;
        readonly failure: VerdictFailure;
      }
    >(),
  );
  const unverifiedKey = (goalInstanceId: string, expectedResultId: string) =>
    `${goalInstanceId}\n${expectedResultId}`;

  const goalRef = (goal: BoardGoal): GoalRef => ({
    projectRoot: goal.projectRoot,
    goalInstanceId: goal.goalInstanceId,
  });
  const setMerge = (goal: BoardGoal, state: GoalMergeState | null) =>
    mergeSettingsStore.setMerge(goal.goalInstanceId, state).pipe(
      Effect.tap(() =>
        followMergeInWiki({ goalInstanceId: goal.goalInstanceId, state }).pipe(
          Effect.provideService(Wiki, wiki),
        ),
      ),
      Effect.tap(() => events.publishSession(goal.sessionId, "run-state")),
    );

  /**
   * Why the Goal-level verification failed at the Goal branch's head now. None when it did not
   * fail, or failed at an earlier head: Goal tasks added since moved the branch, and the merge verifies
   * it again before it merges. A head that cannot be read keeps the failure.
   */
  const goalVerificationFailure = (goal: BoardGoal, state: GoalMergeState | null) =>
    Predicate.isTagged(state, "VerifyFailed")
      ? worktrees.goalHead(goalRef(goal)).pipe(
          fallbackLogged("Goal head not read for its failed verification", () => state.head),
          Effect.map((head) =>
            head === state.head ? Option.some(state.verdict) : Option.none<VerdictFailure>(),
          ),
        )
      : Effect.succeed(Option.none<VerdictFailure>());

  /** Asks a person about the Goal's merge; the same occasion returns the same request. */
  const requestGoal = (goal: BoardGoal, asked: DecisionAsked) =>
    decisions.request({
      ...asked,
      sessionId: goal.sessionId,
      goalInstanceId: goal.goalInstanceId,
      goalTaskId: goalWideDecisionId,
      author: queueAuthor(goal.goalInstanceId),
    });
  const askGoal = Effect.fnUntraced(function* (goal: BoardGoal, asked: DecisionAsked) {
    const request = yield* requestGoal(goal, asked);
    yield* setMerge(goal, merge.AwaitingDecision.make({ requestId: request.requestId }));
  });

  /**
   * Conflicts the resolver already tried, by Goal, Goal head and target head. The same conflict
   * goes to a person instead of the resolver again; in memory, so a restarted owner tries once more.
   */
  const triedConflicts = yield* Ref.make(HashSet.empty<string>());

  /**
   * Has an agent resolve a conflicted take-in of the target in a worktree of the Goal branch, up to
   * {@link conflictTries} runs. The Goal branch's new head once the merge is committed. Otherwise a
   * person is asked, or, when the Goal branch moved meanwhile, the next pass starts over.
   */
  const resolveConflict = Effect.fnUntraced(function* (
    goal: BoardGoal,
    conflict: GoalMergeConflict,
  ) {
    const askPerson = Effect.as(
      askGoal(goal, {
        occasion: DecisionOccasion.MergeConflict({
          goalHead: conflict.goalHead,
          targetHead: conflict.targetHead,
        }),
        kind: DecisionKind.cases.MergeConflict.make({
          targetBranch: conflict.targetBranch,
          files: conflict.files,
        }),
      }),
      Option.none<string>(),
    );
    const key = [goal.goalInstanceId, conflict.goalHead, conflict.targetHead].join("\n");
    const artifact = (yield* goalStates.get(goal.sessionId)).goal;
    if (artifact === null || HashSet.has(yield* Ref.get(triedConflicts), key))
      return yield* askPerson;
    yield* Ref.update(triedConflicts, HashSet.add(key));
    yield* setMerge(goal, merge.ResolvingConflict.make({ files: conflict.files }));
    const resolution = yield* Effect.scoped(
      Effect.gen(function* () {
        const { worktree, commit } = yield* worktrees.conflictWorktree(goalRef(goal), conflict);
        /** One run, then the commit; markers left over give the next run its note. */
        const tryOnce = (notes: readonly string[]) =>
          Effect.flatMap(
            conflictResolver.resolve({
              sessionId: goal.sessionId,
              projectId: goal.projectId,
              goalInstanceId: goal.goalInstanceId,
              goal: artifact,
              targetBranch: conflict.targetBranch,
              files: conflict.files,
              worktree,
              notes,
            }),
            (result) =>
              Match.valueTags(result, {
                Failed: () =>
                  Effect.succeed([
                    GoalMergeResolution.Unresolved({ files: conflict.files }),
                    Option.none<readonly string[]>(),
                  ] as const),
                DecisionRequested: () =>
                  Effect.succeed([
                    GoalMergeResolution.Unresolved({ files: conflict.files }),
                    Option.none<readonly string[]>(),
                  ] as const),
                Finished: () =>
                  Effect.map(commit, (result) =>
                    GoalMergeResolution.$match(result, {
                      Unresolved: ({ files }) =>
                        [
                          result,
                          Option.some([
                            `These files still carry conflict markers: ${files.join(", ")}. Resolve them.`,
                          ]),
                        ] as const,
                      Committed: () => [result, Option.none<readonly string[]>()] as const,
                      GoalMoved: () => [result, Option.none<readonly string[]>()] as const,
                    }),
                  ),
              }),
          );
        return yield* Stream.paginate(Arr.empty<string>(), (notes: readonly string[]) =>
          Effect.map(tryOnce(notes), ([result, next]) => [Arr.of(result), next] as const),
        ).pipe(Stream.take(conflictTries), Stream.runLast);
      }),
    );
    return yield* Option.match(resolution, {
      onNone: () => askPerson,
      onSome: GoalMergeResolution.$match({
        Committed: ({ head }) => Effect.succeedSome(head),
        Unresolved: () => askPerson,
        GoalMoved: () => Effect.as(setMerge(goal, null), Option.none<string>()),
      }),
    });
  });

  /** Runs a command once and returns its exit code and output; nothing here repeats it. */
  const runOnce = (command: string, cwd: string, args: ReadonlyArray<string>) =>
    Effect.scoped(
      Effect.gen(function* () {
        const child = yield* spawner.spawn(
          ChildProcess.make(command, args, {
            cwd,
            env: { GIT_TERMINAL_PROMPT: "0", GH_PROMPT_DISABLED: "1" },
            extendEnv: true,
            stdin: "ignore",
            stderr: "ignore",
          }),
        );
        const [stdout, exitCode] = yield* Effect.all(
          [child.stdout.pipe(Stream.decodeText(), Stream.mkString), child.exitCode],
          { concurrency: 2 },
        );
        return { exitCode: Number(exitCode), stdout };
      }),
    ).pipe(Effect.uninterruptible);

  /**
   * Pushes the Goal branch and opens a pull request into the target, as a person chose. The
   * pending state is written first: an owner that stops in between finds it and never retries.
   */
  const createPullRequest = Effect.fnUntraced(function* (goal: BoardGoal, target: string) {
    yield* setMerge(goal, merge.PullRequestPending.make({}));
    const pushed = yield* worktrees
      .pushGoalBranch(goalRef(goal))
      .pipe(Effect.catchTag("GoalTaskWorktreeFailed", () => Effect.succeedNone));
    if (Option.isNone(pushed))
      return yield* setMerge(goal, merge.PullRequestFailed.make({ stage: "push" }));
    const gh = yield* findExecutable("gh").pipe(Effect.provideService(FileSystem.FileSystem, fs));
    const statement = (yield* goalStates.get(goal.sessionId)).goal?.statement ?? "Goal";
    const created =
      gh === null
        ? Option.none<string>()
        : yield* runOnce(gh, goal.projectRoot, [
            "pr",
            "create",
            "--base",
            target,
            "--head",
            pushed.value,
            "--title",
            statement.slice(0, 200),
            "--body",
            `Goal ${goal.goalInstanceId}; every Goal task and the Goal as a whole passed verification.`,
          ]).pipe(
            Effect.map((output) =>
              output.exitCode === 0
                ? Option.fromUndefinedOr(output.stdout.trim().split("\n").at(-1))
                : Option.none<string>(),
            ),
            Effect.catchTag("PlatformError", () => Effect.succeedNone),
          );
    yield* setMerge(
      goal,
      Option.match(created, {
        onNone: (): GoalMergeState => merge.PullRequestFailed.make({ stage: "create" }),
        onSome: (url): GoalMergeState => merge.PullRequestCreated.make({ url }),
      }),
    );
  });

  /**
   * Follows the person's answer to the Goal's open request. Returns whether the merge goes on
   * now; a resolved conflict starts it over from the current refs.
   */
  const followDecision = Effect.fnUntraced(function* (
    goal: BoardGoal,
    requestId: string,
    target: string,
  ) {
    const request = yield* decisions.get(requestId);
    if (
      Option.isSome(request) &&
      (DecisionKind.guards.GoalMergeReview(request.value.kind) ||
        DecisionKind.guards.ProtectedBranchMerge(request.value.kind)) &&
      request.value.kind.specVersion !==
        (yield* wiki.specVersion(goal.projectId, goal.goalInstanceId))
    ) {
      yield* decisions.closeKinds(
        DecisionScope.Goal({ sessionId: goal.sessionId, goalInstanceId: goal.goalInstanceId }),
        ["GoalMergeReview", "ProtectedBranchMerge"],
        "planner_cancelled",
      );
      yield* mergeSettingsStore.setVerifiedHead(goal.goalInstanceId, null);
      yield* setMerge(goal, null);
      return false;
    }
    return yield* Option.match(request, {
      onNone: () => Effect.as(setMerge(goal, null), true),
      onSome: ({ state, kind }) =>
        Match.valueTags(state, {
          Pending: () => Effect.succeed(false),
          // A 4-A answer closes a pending review: the merge starts over and asks a new one.
          Closed: () =>
            DecisionKind.guards.GoalMergeReview(kind)
              ? Effect.as(setMerge(goal, null), true)
              : Effect.as(setMerge(goal, merge.Stopped.make({ reason: "goal_replaced" })), false),
          Answered: ({ answer }) =>
            DecisionAnswer.matchOrElse(
              answer,
              {
                MergeConflict: ({ choice }) =>
                  choice === "resolved"
                    ? Effect.as(setMerge(goal, null), true)
                    : Effect.as(
                        setMerge(goal, merge.Stopped.make({ reason: "conflict_stopped" })),
                        false,
                      ),
                ProtectedBranchMerge: ({ choice }) =>
                  choice === "manual_merge"
                    ? Effect.as(
                        Effect.andThen(
                          setMerge(goal, merge.ManualMerge.make({})),
                          scheduler.pokeProject(goal.projectId),
                        ),
                        false,
                      )
                    : Effect.as(createPullRequest(goal, target), false),
                SpecVerificationRejected: ({ choice }) =>
                  Effect.as(followSpecVerificationAnswer(goal, kind, choice), false),
                GoalMergeReview: ({ choice }) =>
                  Match.value(choice).pipe(
                    // The next round finds the answered request for this head and merges.
                    Match.when("merge", () => Effect.succeed(true)),
                    Match.when("create_pr", () =>
                      Effect.as(createPullRequest(goal, target), false),
                    ),
                    Match.when("manual_merge", () =>
                      Effect.as(
                        Effect.andThen(
                          setMerge(goal, merge.ManualMerge.make({})),
                          scheduler.pokeProject(goal.projectId),
                        ),
                        false,
                      ),
                    ),
                    Match.when("rework", () =>
                      Effect.as(
                        Effect.gen(function* () {
                          yield* mergeSettingsStore.setVerifiedHead(goal.goalInstanceId, null);
                          yield* verifyFailed(
                            goal,
                            yield* worktrees.goalHead(goalRef(goal)),
                            VerdictFailure.cases.Rejected.make({ note: reworkNote }),
                          );
                        }),
                        false,
                      ),
                    ),
                    Match.exhaustive,
                  ),
              },
              () => Effect.succeed(false),
            ),
        }),
    });
  });

  /** Records a failed Goal-level verification at `head` and wakes the planner. */
  const verifyFailed = (goal: BoardGoal, head: string, failure: VerdictFailure) =>
    Effect.andThen(
      setMerge(goal, merge.VerifyFailed.make({ head, verdict: failure })),
      scheduler.poke(goal.goalInstanceId),
    );

  /**
   * A failed Goal-level verification. A rejection carrying a spec verification counts toward the
   * Goal's consecutive spec rejections; the 2nd in a row asks a person instead of the planner.
   * Other failures leave the count.
   */
  const goalVerificationFailed = Effect.fnUntraced(function* (
    goal: BoardGoal,
    head: string,
    failure: VerdictFailure,
  ) {
    const spec = VerdictFailure.guards.Rejected(failure)
      ? Option.fromUndefinedOr(failure.specVerification)
      : Option.none();
    if (Option.isNone(spec)) return yield* verifyFailed(goal, head, failure);
    const rejections = (yield* mergeSettingsStore.specRejections(goal.goalInstanceId)) + 1;
    yield* mergeSettingsStore.setSpecRejections(goal.goalInstanceId, rejections);
    if (rejections < 2) return yield* verifyFailed(goal, head, failure);
    // An answered request dealt with its rejections; asking again is a new occasion.
    const answered = yield* decisions.count(
      DecisionScope.Goal({ sessionId: goal.sessionId, goalInstanceId: goal.goalInstanceId }),
      "SpecVerificationRejected",
      "Answered",
    );
    yield* askGoal(goal, {
      occasion: DecisionOccasion.SpecVerificationRejected({ answered }),
      kind: DecisionKind.cases.SpecVerificationRejected.make({ ...spec.value, rejections }),
    });
  });

  /**
   * Follows a SpecVerificationRejected answer: the count starts over and the Goal waits as a failed
   * verification for a new Goal branch commit. update_wiki also unlocks the Goal's wiki spec for
   * the change.
   */
  const followSpecVerificationAnswer = Effect.fnUntraced(function* (
    goal: BoardGoal,
    kind: DecisionKind,
    choice: "redesign" | "update_wiki",
  ) {
    yield* mergeSettingsStore.setSpecRejections(goal.goalInstanceId, 0);
    if (choice === "update_wiki") yield* wiki.reopenOverlay(goal.goalInstanceId);
    const note = DecisionKind.guards.SpecVerificationRejected(kind)
      ? Option.some(kind)
      : Option.none<typeof DecisionKind.cases.SpecVerificationRejected.Type>();
    const failure = Option.match(note, {
      onNone: () => VerdictFailure.cases.Rejected.make({ note: "spec verification rejected" }),
      onSome: ({ verification, specSummary, extractedSignature, rejectionReason }) =>
        VerdictFailure.cases.Rejected.make({
          note: rejectionReason,
          specVerification: { verification, specSummary, extractedSignature, rejectionReason },
        }),
    });
    yield* verifyFailed(goal, yield* worktrees.goalHead(goalRef(goal)), failure);
  });

  /**
   * Locks the Goal's draft wiki Overlay again (after an update_wiki answer reopened it). `draft`
   * says whether it was draft; `refusal` is why it stays draft.
   */
  const relockOverlay = Effect.fnUntraced(function* (goal: BoardGoal) {
    // A stored Overlay row that does not decode is a defect, not a merge failure.
    const overlay = yield* wiki
      .activeOverlay(goal.projectId, goal.goalInstanceId)
      .pipe(Effect.catchTag("SchemaError", Effect.die));
    if (!Option.exists(overlay, ({ status }) => status === "draft"))
      return { draft: false, waiting: false, refusal: Option.none<string>() };
    const refused = (message: string) =>
      Effect.succeed({ draft: true, waiting: false, refusal: Option.some(message) });
    return yield* wiki.relockForVerification(goal.projectId, goal.goalInstanceId).pipe(
      Effect.map((locked) => ({ draft: true, waiting: !locked, refusal: Option.none<string>() })),
      Effect.catchTags({
        SchemaError: Effect.die,
        OverlayEmpty: () => refused("The Goal's wiki spec is empty, so it cannot be locked again."),
        DomainLayerImpure: ({ kind, key, field, matched }) =>
          refused(
            `The Goal's wiki spec is not locked again: ${kind} ${key} ${field} names "${matched}".`,
          ),
        OverlayNotActive: () =>
          refused("The Goal's wiki spec is closed, so it cannot be locked again."),
        OverlayNotFound: () => refused("The Goal has no wiki spec, so it cannot be locked again."),
      }),
    );
  });

  /** Whether the stored state is a failed Goal-level verification carrying a spec verification. */
  const specRejected = (state: GoalMergeState | null) =>
    Predicate.isTagged(state, "VerifyFailed") &&
    VerdictFailure.guards.Rejected(state.verdict) &&
    state.verdict.specVerification !== undefined;

  /** Tells the project's other Goals with the same target that it moved, and wakes them. */
  const announceMerge = Effect.fnUntraced(function* (goal: BoardGoal, target: string) {
    // Every Goal of the repository, whichever worktree it started in, merges into its branches.
    const others = yield* goalsInRepositoryOf(
      worktrees,
      goal,
      yield* attempts.otherActiveWorktreeGoals(goal.goalInstanceId),
    );
    yield* mergeSettingsStore.markUpstreamPending(
      others.map((other) => other.goalInstanceId),
      target,
    );
    yield* scheduler.pokeProject(goal.projectId);
  });

  /** One pass of the Goal's merge from where its stored state stands. */
  const mergeGoal = Effect.fnUntraced(function* (goal: BoardGoal) {
    const found = yield* mergeSettingsStore.get(goal.goalInstanceId);
    if (Option.isNone(found) || goal.mode !== "worktree") return;
    const mergeSettings = found.value;
    const goalTargetBranch = mergeSettings.targetBranch;
    if (goalTargetBranch === null) {
      if (mergeSettings.merge === null)
        yield* setMerge(goal, merge.Stopped.make({ reason: "no_target" }));
      return;
    }
    const ref = goalRef(goal);
    const state = mergeSettings.merge;
    const resumes =
      state === null
        ? true
        : yield* Match.value(state).pipe(
            Match.tags({
              // Only a new Goal branch commit, from Goal tasks added after the failure, is verified
              // again.
              VerifyFailed: ({ head }) =>
                Effect.map(worktrees.goalHead(ref), (current) => current !== head),
              AwaitingDecision: ({ requestId }) =>
                followDecision(goal, requestId, goalTargetBranch),
            }),
            Match.orElse((other) => Effect.succeed(!isGoalMergeQueueProcessingFinished(other))),
          );
    if (!resumes) return;
    // An answer waiting for the planner to reconcile it (4-A) holds the Goal before it verifies.
    if (yield* questions.hasReconciling(goal.goalInstanceId)) return;
    // A draft spec is locked before the Goal branch is checked or merged; one that stays draft
    // never merges. Its failure is no spec verification rejection and leaves the count.
    const { refusal, waiting } = yield* relockOverlay(goal);
    if (waiting) return;
    if (Option.isSome(refusal))
      return yield* verifyFailed(
        goal,
        yield* worktrees.goalHead(ref),
        VerdictFailure.cases.Rejected.make({ note: refusal.value }),
      );
    /**
     * One round of the merge, from the head verified so far. None when the round ended the pass;
     * the head verified by then when the Goal target branch moved before it could advance.
     */
    const round = Effect.fnUntraced(function* (verifiedHead: string | null) {
      const synced = yield* worktrees.mergeTargetIntoGoal(ref, goalTargetBranch).pipe(
        Effect.map((sync) => Option.some(sync.head)),
        Effect.catchTag("GoalMergeConflict", (conflict) => resolveConflict(goal, conflict)),
      );
      if (Option.isNone(synced)) return Option.none();
      const head = synced.value;
      const specVersion = yield* wiki.specVersion(goal.projectId, goal.goalInstanceId);
      const changedDuringVerification = Effect.gen(function* () {
        if (specVersion === (yield* wiki.specVersion(goal.projectId, goal.goalInstanceId)))
          return false;
        yield* mergeSettingsStore.setVerifiedHead(goal.goalInstanceId, null);
        yield* setMerge(goal, null);
        return true;
      });
      if (verifiedHead !== head || mergeSettings.verifiedSpecVersion !== specVersion) {
        const goalState = yield* goalStates.get(goal.sessionId);
        const artifact = goalState.goal;
        if (artifact === null) return Option.none();
        // A related rule may have changed while the Goal waited for the target branch.
        const standings = expectedResultStandings({
          expectedResults: artifact.expectedResults,
          goalTasks: goalState.plan?.goalTasks ?? [],
          latest: yield* expectedResultVerdicts.latest(goal.goalInstanceId),
        });
        if (!standings.every(({ status }) => ExpectedResultStatus.guards.Met(status)))
          return Option.none();
        yield* setMerge(goal, merge.Verifying.make({ head }));
        const verdict = yield* Effect.scoped(
          Effect.flatMap(worktrees.goalWorktree(ref, head), (worktree) =>
            goalVerifier.verify({
              sessionId: goal.sessionId,
              projectId: goal.projectId,
              goalInstanceId: goal.goalInstanceId,
              goal: artifact,
              goalTasks: goalState.plan?.goalTasks ?? [],
              worktree,
              targetBranch: goalTargetBranch,
            }),
          ),
        );
        if (yield* changedDuringVerification) return Option.none();
        // An answer that came in during the check (4-A) voids it: the Goal verifies again once
        // the planner reconciles the answer.
        if (yield* questions.hasReconciling(goal.goalInstanceId)) {
          yield* mergeSettingsStore.setVerifiedHead(goal.goalInstanceId, null);
          yield* setMerge(goal, null);
          return Option.none();
        }
        const passed = yield* Match.valueTags(verdict, {
          Failed: ({ failure }) => Effect.as(goalVerificationFailed(goal, head, failure), false),
          Passed: () =>
            Effect.as(
              Effect.andThen(
                mergeSettingsStore.setSpecRejections(goal.goalInstanceId, 0),
                mergeSettingsStore.setVerifiedHead(goal.goalInstanceId, head, specVersion),
              ),
              true,
            ),
        });
        if (!passed) return Option.none();
      }
      // An answer that came in during the check holds the Goal before it is reviewed or merged.
      if (yield* questions.hasReconciling(goal.goalInstanceId)) {
        yield* mergeSettingsStore.setVerifiedHead(goal.goalInstanceId, null);
        yield* setMerge(goal, null);
        return Option.none();
      }
      const protectedBranch = (yield* mergeSettingsStore.protectedBranches(
        goal.projectId,
      )).includes(goalTargetBranch);
      const prAvailable = Effect.map(
        findExecutable("gh").pipe(Effect.provideService(FileSystem.FileSystem, fs)),
        (gh) => gh !== null,
      );
      const briefing = yield* goalMergeBriefing(goal.projectId, goal.goalInstanceId).pipe(
        Effect.provideService(Wiki, wiki),
        Effect.provideService(DomainQuestions, questions),
      );
      if (yield* changedDuringVerification) return Option.none();
      // Removing a question or assumption can restore a previous spec at the same head.
      // A closed request for that spec cannot be answered again.
      const closedRequests = (kind: "GoalMergeReview" | "ProtectedBranchMerge") =>
        decisions.count(
          DecisionScope.Goal({ sessionId: goal.sessionId, goalInstanceId: goal.goalInstanceId }),
          kind,
          "Closed",
        );
      if (hasGoalMergeBriefing(briefing)) {
        const closed = yield* closedRequests("GoalMergeReview");
        const request = yield* requestGoal(goal, {
          occasion: DecisionOccasion.GoalMergeReview({ head, closed, specVersion }),
          kind: DecisionKind.cases.GoalMergeReview.make({
            specVersion,
            targetBranch: goalTargetBranch,
            protectedBranch,
            prAvailable: yield* prAvailable,
            ...briefingCounts(briefing),
          }),
        });
        const approved =
          Predicate.isTagged(request.state, "Answered") &&
          DecisionAnswer.guards.GoalMergeReview(request.state.answer) &&
          request.state.answer.choice === "merge";
        if (!approved) {
          yield* setMerge(goal, merge.AwaitingDecision.make({ requestId: request.requestId }));
          return Option.none();
        }
      } else if (protectedBranch) {
        yield* askGoal(goal, {
          occasion: DecisionOccasion.ProtectedBranchMerge({
            head,
            closed: yield* closedRequests("ProtectedBranchMerge"),
            specVersion,
          }),
          kind: DecisionKind.cases.ProtectedBranchMerge.make({
            specVersion,
            targetBranch: goalTargetBranch,
            prAvailable: yield* prAvailable,
          }),
        });
        return Option.none();
      }
      if (yield* changedDuringVerification) return Option.none();
      const advanced = yield* worktrees.advanceTarget(ref, goalTargetBranch, head);
      const mergeRecorded = yield* Match.valueTags(advanced, {
        Advanced: ({ commit }) =>
          Effect.as(
            Effect.andThen(
              setMerge(goal, merge.Merged.make({ commit })),
              announceMerge(goal, goalTargetBranch),
            ),
            true,
          ),
        WorktreeBusy: ({ worktree }) =>
          Effect.as(setMerge(goal, merge.WaitingWorktree.make({ head, worktree })), true),
        TargetMoved: () => Effect.succeed(false),
      });
      return mergeRecorded ? Option.none() : Option.some(head);
    });
    const last = yield* Stream.paginate(mergeSettings.verifiedHead, (verifiedHead) =>
      Effect.map(round(verifiedHead), (next) => [Arr.of(next), next] as const),
    ).pipe(Stream.take(mergeRounds), Stream.runLast);
    // The target moved on in every round.
    yield* Effect.when(
      setMerge(goal, merge.TargetMoving.make({})),
      Effect.succeed(Option.exists(last, Option.isSome)),
    );
  });

  /**
   * Takes in the target another Goal merged into, then verifies again the finished Goal tasks whose
   * expected files the change touched (a Goal task without expected files counts as touched). Running
   * Goal tasks meet the change when they join the Goal branch. A conflict waits for this Goal's own
   * merge, which asks a person.
   */
  const takeUpstream = Effect.fnUntraced(function* (goal: BoardGoal) {
    const found = yield* mergeSettingsStore.get(goal.goalInstanceId);
    if (Option.isNone(found) || !found.value.upstreamPending) return;
    const target = found.value.targetBranch;
    const ref = goalRef(goal);
    const sync =
      target === null
        ? Option.none()
        : yield* worktrees.mergeTargetIntoGoal(ref, target).pipe(
            Effect.asSome,
            Effect.catchTag("GoalMergeConflict", () => Effect.succeedNone),
          );
    if (Option.isSome(sync) && Predicate.isTagged(sync.value, "Merged")) {
      const { head, files } = sync.value;
      const goalTasks = ((yield* goalStates.get(goal.sessionId)).plan?.goalTasks ?? []).filter(
        (goalTask) =>
          goalTask.status === "done" &&
          ((goalTask.boundaries ?? []).length === 0 ||
            overlappingBoundaries(goalTask, { boundaries: files }).length > 0),
      );
      yield* Effect.when(
        Effect.scoped(
          Effect.gen(function* () {
            const worktree = yield* worktrees.goalWorktree(ref, head);
            yield* Effect.forEach(
              goalTasks,
              Effect.fnUntraced(function* (goalTask) {
                const verdict = yield* goalTaskVerifier.verify({
                  sessionId: goal.sessionId,
                  projectId: goal.projectId,
                  goalInstanceId: goal.goalInstanceId,
                  goalTask,
                  worktree: worktree,
                  report: `The Goal branch took in ${target ?? ""} after another Goal merged into it; these files changed: ${files.join(", ")}. Check that this finished Goal task still holds.`,
                  onGoalBranch: true,
                });
                yield* attempts.updateProgress(goal.goalInstanceId, goalTask.id, (current) => ({
                  ...current,
                  reason: Match.valueTags(verdict, {
                    Failed: ({ failure }): GoalTaskPendingReason | null =>
                      GoalTaskPendingReason.cases.UpstreamRegressed.make({ verdict: failure }),
                    Passed: (): GoalTaskPendingReason | null =>
                      Predicate.isTagged(current.reason, "UpstreamRegressed")
                        ? null
                        : current.reason,
                  }),
                }));
              }),
              { discard: true, concurrency: 1 },
            );
          }),
        ),
        Effect.succeed(goalTasks.length > 0),
      );
    }
    yield* mergeSettingsStore.setUpstreamPending(goal.goalInstanceId, false);
    yield* events.publishSession(goal.sessionId, "run-state");
  });

  interface PreparedExpectedResult {
    readonly expectedResult: { readonly id: string; readonly text: string };
    readonly served: ReturnType<typeof servingGoalTasks>["served"];
    readonly goalTasks: ReturnType<typeof servingGoalTasks>["goalTasks"];
    readonly attempt: string;
    readonly key: string;
  }

  /**
   * Runs one read-only expected result verification against `worktree` without recording or
   * cleaning.
   */
  const verifyExpectedResult = (
    goal: BoardGoal,
    artifact: GoalArtifact,
    prepared: PreparedExpectedResult,
    worktree: GoalTaskWorktree,
  ) =>
    expectedResultVerifier.verify({
      sessionId: goal.sessionId,
      projectId: goal.projectId,
      goalInstanceId: goal.goalInstanceId,
      goal: artifact,
      expectedResult: prepared.expectedResult,
      served: prepared.served,
      goalTasks: prepared.goalTasks,
      worktree,
    });

  /** Records one expected result's verdict, or that its verification ended without one. */
  const recordExpectedResultVerdict = Effect.fnUntraced(function* (
    goal: BoardGoal,
    goalTasks: readonly GoalTask[],
    prepared: PreparedExpectedResult,
    head: string | null,
    verdict: VerificationResult,
    specVersion: string,
  ) {
    const { expectedResult, attempt, key } = prepared;
    const recorded = (met: boolean, summary: string, evidence: readonly string[]) =>
      Effect.gen(function* () {
        yield* expectedResultVerdicts.record(
          goal.goalInstanceId,
          {
            expectedResultId: expectedResult.id,
            expectedResultText: expectedResult.text,
            met,
            summary,
            evidence,
            goalTasks: servingGoalTaskWork({ goalTasks, expectedResultId: expectedResult.id }),
            goalHead: head,
            runId: null,
            at: DateTime.formatIso(yield* DateTime.now),
          },
          specVersion,
        );
        yield* Ref.update(unverified, HashMap.remove(key));
        return true;
      });
    return yield* Match.valueTags(verdict, {
      Passed: ({ evidence }) => recorded(true, evidence.join("; "), evidence),
      Failed: ({ failure }) =>
        Predicate.isTagged(failure, "Rejected")
          ? recorded(false, failure.note, [failure.note])
          : Effect.as(
              Effect.andThen(
                Effect.logWarning("Expected result verification ended without a result").pipe(
                  Effect.annotateLogs({
                    goalInstanceId: goal.goalInstanceId,
                    expectedResultId: expectedResult.id,
                    failure: failure._tag,
                  }),
                ),
                Ref.update(unverified, (found) =>
                  HashMap.set(found, key, {
                    goalInstanceId: goal.goalInstanceId,
                    expectedResultId: expectedResult.id,
                    attempt,
                    failure,
                  }),
                ),
              ).pipe(
                // The board shows why the expected result waits.
                Effect.andThen(events.publishSession(goal.sessionId, "run-state")),
              ),
              false,
            ),
    });
  });

  const verifyExpectedResultsOnce = Effect.fnUntraced(function* (goal: BoardGoal) {
    const state = yield* goalStates.get(goal.sessionId);
    const artifact = state.goal;
    const goalTasks = state.plan?.goalTasks ?? [];
    const goalTaskRunning = goalTasks.some(
      (goalTask) => goalTask.status === "in_progress" || goalTask.status === "verify",
    );
    if (artifact === null || (goal.mode === "sequential" && goalTaskRunning))
      return { ran: false, recorded: false };
    const awaiting = expectedResultStandings({
      expectedResults: artifact.expectedResults,
      goalTasks,
      latest: yield* expectedResultVerdicts.latest(goal.goalInstanceId),
    }).filter((standing) => ExpectedResultStatus.guards.AwaitingVerification(standing.status));
    if (awaiting.length === 0) return { ran: false, recorded: false };
    const head = goal.mode === "worktree" ? yield* worktrees.goalHead(goalRef(goal)) : null;
    const specVersion = yield* wiki.specVersion(goal.projectId, goal.goalInstanceId);
    const knownUnverified = yield* Ref.get(unverified);
    const pending: readonly PreparedExpectedResult[] = awaiting.flatMap((standing) => {
      const expectedResult = { id: standing.expectedResultId, text: standing.expectedResultText };
      const { served, goalTasks: serving } = servingGoalTasks({
        goalTasks,
        expectedResultId: expectedResult.id,
      });
      const attempt = [
        goal.goalInstanceId,
        expectedResult.id,
        expectedResult.text,
        head ?? "",
        specVersion,
      ]
        .concat(serving.map((goalTask) => goalTask.id))
        .join("\n");
      const key = unverifiedKey(goal.goalInstanceId, expectedResult.id);
      return Option.exists(HashMap.get(knownUnverified, key), (found) => found.attempt === attempt)
        ? []
        : [{ expectedResult, served, goalTasks: serving, attempt, key }];
    });
    if (pending.length === 0) return { ran: false, recorded: false };
    /** Judges expected results and records each verdict at once; the ones left without one. */
    const verifyIn = (items: readonly PreparedExpectedResult[], worktree: GoalTaskWorktree) =>
      Effect.map(
        Effect.forEach(
          items,
          (prepared) =>
            Effect.flatMap(verifyExpectedResult(goal, artifact, prepared, worktree), (verdict) =>
              expectedResultJudged(verdict)
                ? Effect.as(
                    recordExpectedResultVerdict(
                      goal,
                      goalTasks,
                      prepared,
                      head,
                      verdict,
                      specVersion,
                    ),
                    [],
                  )
                : Effect.succeed([{ prepared, verdict }]),
            ),
          { concurrency: head === null ? 1 : expectedResultVerificationConcurrency },
        ),
        Arr.flatten,
      );
    const verifyFresh = (items: readonly PreparedExpectedResult[]) =>
      head === null
        ? verifyIn(items, { toolRoot: goal.projectRoot, deniedRoots: [] })
        : Effect.scoped(
            Effect.flatMap(worktrees.goalWorktree(goalRef(goal), head), (worktree) =>
              verifyIn(items, worktree),
            ),
          );
    const first = yield* verifyFresh(pending);
    // One verifier that edits a shared worktree voids the verdicts of those beside it too, so each
    // of these expected results is verified again alone in a fresh worktree.
    const shared = head !== null && pending.length > 1;
    const again = yield* Effect.forEach(
      first,
      (entry) =>
        shared && worktreeEdited(entry.verdict)
          ? verifyFresh([entry.prepared])
          : Effect.succeed([entry]),
      { concurrency: 1 },
    );
    // Recorded once the worktree is free, so asking for them again at once finds it so.
    const unverifiedExpectedResults = again.flat();
    yield* Effect.forEach(
      unverifiedExpectedResults,
      ({ prepared, verdict }) =>
        recordExpectedResultVerdict(goal, goalTasks, prepared, head, verdict, specVersion),
      { discard: true, concurrency: 1 },
    );
    return { ran: true, recorded: unverifiedExpectedResults.length < pending.length };
  });

  /**
   * Judges each expected result of the Goal whose Goal tasks are all done and that no verdict holds for.
   * A Goal with worktrees verifies them in parallel against one shared worktree at `head`; one
   * without worktrees verifies them one at a time in the project between Goal tasks. A verdict is
   * recorded as soon as it is given. Those asked for again meanwhile are verified before it ends.
   */
  const verifyExpectedResults = (goal: BoardGoal) => {
    const drain = (
      anyRecorded: boolean,
    ): Effect.Effect<boolean, Effect.Error<ReturnType<typeof verifyExpectedResultsOnce>>> =>
      Effect.flatMap(verifyExpectedResultsOnce(goal), ({ ran, recorded }) =>
        ran ? drain(anyRecorded || recorded) : Effect.succeed(anyRecorded || recorded),
      );
    return drain(false);
  };

  /**
   * Runs `work` for the Goal beside its orchestration, once at a time per Goal and per target. The board's
   * look is woken when the step changed the Goal's schedule or stopped. A step that changed nothing
   * (a decision still unanswered, a busy worktree, a failed head not moved) is not: the look would
   * offer the same step again at once. An answer, a Goal task or the poll wakes it instead.
   */
  const runFor = <E extends { readonly _tag: string }>(
    goal: BoardGoal,
    name: string,
    work: Effect.Effect<void, E>,
    target: string | null,
  ) =>
    FiberMap.run(
      running,
      `${name}:${goal.goalInstanceId}`,
      // The target's lock is per repository: Goals started in different worktrees of one
      // repository merge into the same branch one at a time.
      Effect.flatMap(worktrees.repositoryKey(goal.projectRoot), (repository) =>
        serially(
          `target:${repository}:${target ?? ""}`,
          serially(
            `goal:${goal.goalInstanceId}`,
            Effect.gen(function* () {
              const before = yield* mergeSettingsStore.get(goal.goalInstanceId);
              yield* work;
              return !sameMergeSettings(before, yield* mergeSettingsStore.get(goal.goalInstanceId));
            }),
          ),
        ),
      ).pipe(
        // The stored merge state stays. A failure is retried; one that outlasts the retries stops
        // the board, and the look after a restart runs the step again.
        health.supervise(goal, "Goal Merge queue step stopped", { name }),
        Effect.flatMap((ended) =>
          Effect.when(
            scheduler.poke(goal.goalInstanceId),
            Effect.succeed(
              SupervisedStep.$match(ended, {
                Continued: ({ value }) => value,
                Stopped: () => true,
              }),
            ),
          ),
        ),
      ),
      { onlyIfMissing: true },
    );

  // A pull request whose result was never recorded is a person's to check; it is never re-run.
  yield* mergeSettingsStore.markPendingPullRequestsUncertain();

  return {
    /**
     * Starts or continues the merge of a Goal whose Goal tasks are done and expected results all met.
     */
    offer: Effect.fn("GoalMergeQueue.offer")(function* (goal: BoardGoal) {
      const mergeSettings = yield* mergeSettingsStore.get(goal.goalInstanceId);
      yield* mergeSettings.pipe(
        Option.filter((found) => !isGoalMergeQueueProcessingFinished(found.merge)),
        Option.map((found) => runFor(goal, "merge", mergeGoal(goal), found.targetBranch)),
        Effect.transposeOption,
      );
    }),

    /**
     * Starts judging the Goal's expected results whose Goal tasks are all done, beside its orchestration and once
     * at a time with its merge steps. The look is woken when a verdict was recorded.
     */
    verifyExpectedResults: (goal: BoardGoal) =>
      FiberMap.run(
        running,
        `expectedResults:${goal.goalInstanceId}`,
        serially(`goal:${goal.goalInstanceId}`, verifyExpectedResults(goal)).pipe(
          health.supervise(goal, "Expected result verification stopped", {
            name: "expectedResults",
          }),
          Effect.flatMap((ended) =>
            Effect.when(
              scheduler.poke(goal.goalInstanceId),
              Effect.succeed(
                SupervisedStep.$match(ended, {
                  Continued: ({ value }) => value,
                  Stopped: () => true,
                }),
              ),
            ),
          ),
        ),
        { onlyIfMissing: true },
      ),

    /** The Goal's expected results whose last verification ended without a result, and why. */
    unverified: (goalInstanceId: string) =>
      Effect.map(Ref.get(unverified), (found) =>
        Arr.fromIterable(HashMap.values(found)).flatMap((entry) =>
          entry.goalInstanceId === goalInstanceId
            ? [{ expectedResultId: entry.expectedResultId, failure: entry.failure }]
            : [],
        ),
      ),

    goalVerificationFailure,

    /**
     * Asks again for the Goal's verifications that ended without a result and that `shouldRerun`
     * picks: those of its expected results, which the next look starts, and the Goal-level one at
     * the Goal branch's head now, which its merge runs again. How many it asked again for, and how
     * many it left.
     */
    retryVerification: Effect.fn("GoalMergeQueue.retryVerification")(function* (
      goal: BoardGoal,
      shouldRerun: (failure: VerdictFailure) => boolean,
    ) {
      const expectedResults = yield* clearUnverifiedForRetry({
        unverified,
        goalInstanceId: goal.goalInstanceId,
        shouldRerun,
      });
      const mergeSettings = yield* mergeSettingsStore.get(goal.goalInstanceId);
      // A failed Goal Verification waits for Goal tasks that fix it; one without a verdict can run
      // again.
      const unverifiedGoal = Option.filter(
        yield* goalVerificationFailure(
          goal,
          Option.getOrNull(Option.map(mergeSettings, (found) => found.merge)),
        ),
        (failure) => !VerdictFailure.guards.Rejected(failure),
      );
      const state = Option.getOrNull(Option.map(mergeSettings, (found) => found.merge));
      // A spec locked again, or a spec verification rejection under a locked spec (the wiki
      // changed, not the code), is verified again at the same head.
      const relocked = Predicate.isTagged(state, "VerifyFailed")
        ? yield* Effect.orDie(relockOverlay(goal))
        : { draft: false, waiting: false, refusal: Option.some("") };
      const specAgain =
        !relocked.waiting &&
        Option.isNone(relocked.refusal) &&
        (relocked.draft || specRejected(state));
      const goalAsked = Option.exists(unverifiedGoal, shouldRerun) || specAgain;
      if (goalAsked || expectedResults.rerun > 0) {
        if (goalAsked) yield* setMerge(goal, null);
        yield* scheduler.poke(goal.goalInstanceId);
      }
      return {
        rerun: expectedResults.rerun + (goalAsked ? 1 : 0),
        left: expectedResults.left + (Option.isSome(unverifiedGoal) && !goalAsked ? 1 : 0),
      };
    }),

    /**
     * Verifies the Goal branch again at its head now after the Goal's wiki spec was locked again:
     * a failed Goal-level verification starts over. Other merge states are left.
     */
    reverify: Effect.fn("GoalMergeQueue.reverify")(function* (goalInstanceId: string) {
      const goal = yield* attempts.goal(goalInstanceId);
      if (Option.isNone(goal)) return;
      const mergeSettings = yield* mergeSettingsStore.get(goalInstanceId);
      if (!Option.exists(mergeSettings, (found) => Predicate.isTagged(found.merge, "VerifyFailed")))
        return;
      yield* setMerge(goal.value, null);
      yield* scheduler.poke(goalInstanceId);
    }),

    /** Takes in a target another Goal merged into, when the Goal was told about one. */
    takeUpstream: Effect.fn("GoalMergeQueue.takeUpstream")(function* (goal: BoardGoal) {
      const mergeSettings = yield* mergeSettingsStore.get(goal.goalInstanceId);
      yield* mergeSettings.pipe(
        Option.filter((found) => found.upstreamPending),
        Option.map((found) => runFor(goal, "upstream", takeUpstream(goal), found.targetBranch)),
        Effect.transposeOption,
      );
    }),
  };
});

/** The owner's Goal Merge queue. */
export class GoalMergeQueue extends Context.Service<GoalMergeQueue, Effect.Success<typeof make>>()(
  "memory-agent/goal-board/goal-merge-queue/GoalMergeQueue",
) {
  static readonly layer = Layer.effect(GoalMergeQueue, make).pipe(
    Layer.provide([Wiki.layer, DomainQuestions.layer]),
  );
}

/**
 * Locks the Goal's spec (`Wiki.approveOverlay`) and has the Goal Merge queue, when this owner runs one,
 * verify the Goal branch again at its head now. The planner's tool and the MCP tool both approve
 * through this, so a merge that waits on the spec goes on whichever of them locked it.
 */
export const approveSpec = Effect.fn("GoalMergeQueue.approveSpec")(function* ({
  projectId,
  goalInstanceId,
  specVersion,
}: {
  readonly projectId: string;
  readonly goalInstanceId: string;
  readonly specVersion: string | undefined;
}) {
  const wiki = yield* Wiki;
  const status = yield* wiki.changeSpec(
    projectId,
    goalInstanceId,
    specVersion !== undefined ? { goalInstanceId, specVersion } : undefined,
    "approve",
  );
  const approved = { status };
  const goalMergeQueue = yield* Effect.serviceOption(GoalMergeQueue);
  yield* Option.match(goalMergeQueue, {
    onNone: () => Effect.void,
    onSome: (found) => found.reverify(goalInstanceId),
  });
  return approved;
});
