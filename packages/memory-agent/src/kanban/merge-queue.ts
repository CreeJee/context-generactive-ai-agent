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
import { AppEvents } from "../events/app-events.ts";
import { findExecutable } from "../runtime/host.ts";
import { BoardAuthor } from "../workflow/card.ts";
import type { GoalArtifact, PlanStep } from "../workflow/contracts.ts";
import {
  OutcomeLedger,
  outcomeStandings,
  OutcomeStatus,
  servingCards,
  servingSteps,
} from "../workflow/outcome-ledger.ts";
import { Workflows } from "../workflow/workflow.ts";
import {
  type CardVerdict,
  CardVerifier,
  GoalConflictResolver,
  GoalVerifier,
  OutcomeVerifier,
} from "./card-agent.ts";
import { CardAttempts, type KanbanGoal } from "./card-attempts.ts";
import { CardHoldReason, VerdictFailure } from "./failures.ts";
import { GoalMergeState, GoalSchedules, mergeCompleted } from "./goal-schedules.ts";
import {
  DecisionAnswer,
  type DecisionAsked,
  DecisionKind,
  DecisionOccasion,
  goalDecisionCardId,
  DecisionScope,
  DeveloperDecisions,
} from "./developer-decision.ts";
import { overlappingBoundaries, ProjectScheduler } from "./scheduler.ts";
import {
  type CardWorktree,
  CardWorktrees,
  type GoalMergeConflict,
  GoalMergeResolution,
  type GoalRef,
  goalsInRepositoryOf,
} from "./worktree.ts";
import { BoardHealth } from "./board-health.ts";
import { LoopStep } from "../runtime/loop-health.ts";
import { fallbackLogged } from "../runtime/logged-failures.ts";
import { Wiki } from "../wiki/wiki.ts";
import { GoalQuestions } from "../questions/questions.ts";
import { preReleaseBriefing, type PreReleaseBriefingView } from "../questions/briefing.ts";

/**
 * The merge queue of the project scheduler (docs/kanban-orchestration.md "브랜치 흐름" 5,
 * "프로젝트 스케줄러"). A Goal whose cards are all done and whose outcomes the verifier judged all
 * met takes the user's branch in, passes the
 * Goal-level check, and then moves the user's branch to the Goal branch. Merges into one branch
 * run one at a time, by the owner. A conflict with the user's branch is
 * resolved by an agent on the Goal branch and checked again; protected branches, and conflicts the
 * agent leaves, go to a person. A checkout with uncommitted changes is waited for, never overwritten.
 *
 * A merged Goal tells the project's other Goals with the same target, which take the change in and
 * verify again only the finished cards it touches. Every step reads the refs again, so running a
 * step twice is safe; the one effect that cannot be checked afterwards, a pull request, is never
 * run again on its own.
 */

/** The decisions the merge queue asks under its own name. */
const queueAuthor = (goalInstanceId: string): BoardAuthor =>
  BoardAuthor.cases.Orchestrator.make({ runId: `kanban-merge:${goalInstanceId}` });

/** How many times the user's branch may move under one merge before the next look tries again. */
const mergeRounds = 3;

/** How many read-only outcome checks share one Goal checkout at the same time. */
const outcomeCheckConcurrency = 4;

/** Whether the verifier judged the outcome: met, or not met and why. */
const outcomeJudged = Match.typeTags<CardVerdict>()({
  Passed: () => true,
  Failed: ({ failure }) => VerdictFailure.guards.Rejected(failure),
});

/** Whether the verdict did not count because the checkout changed while the verifier ran. */
const checkoutEdited = Match.typeTags<CardVerdict>()({
  Passed: () => false,
  Failed: ({ failure }) => VerdictFailure.guards.ChangedWork(failure),
});

/**
 * How many runs the conflict resolver gets in one checkout before a person is asked; the same as a
 * card's conflict rounds (`conflictRoundsBeforePerson` in the orchestrator).
 */
const conflictTries = 3;

const merge = GoalMergeState.cases;

/** Why a person asked for rework at the pre-release review; the planner reads it as the failure. */
const reworkNote = "A person asked for rework at the pre-release review.";

/**
 * Whether the Goal carries a factory briefing (Checkpoint ②): a draft or approved wiki Overlay, a
 * domain question or an agent assumption. A Goal without one keeps the old merge path.
 */
const hasFactoryBriefing = (briefing: PreReleaseBriefingView) =>
  briefing.overlayStatus === "draft" ||
  briefing.overlayStatus === "approved" ||
  briefing.questions.implementedDefaults.length + briefing.questions.answered.length > 0 ||
  briefing.assumptions.length > 0;

interface Changes {
  readonly added: ReadonlyArray<object>;
  readonly modified: ReadonlyArray<object>;
  readonly removed: ReadonlyArray<object>;
}
const changed = (changes: Changes) =>
  changes.added.length + changes.modified.length + changes.removed.length;

/** The counts of the 배포 전 브리핑 a PreReleaseReview request shows. */
const briefingCounts = ({ wikiDiff, questions, assumptions }: PreReleaseBriefingView) => ({
  domainChanges: changed(wikiDiff.domainPages) + changed(wikiDiff.domainRules),
  adrChanges: changed(wikiDiff.adrs) + wikiDiff.adrs.superseded.length,
  vocabularyChanges: changed(wikiDiff.vocabularyTerms),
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
const sameSchedule = Schema.toEquivalence(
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
  const schedules = yield* GoalSchedules;
  const worktrees = yield* CardWorktrees;
  const decisions = yield* DeveloperDecisions;
  const goalVerifier = yield* GoalVerifier;
  const conflictResolver = yield* GoalConflictResolver;
  const cardVerifier = yield* CardVerifier;
  const outcomeVerifier = yield* OutcomeVerifier;
  const ledger = yield* OutcomeLedger;
  const workflows = yield* Workflows;
  const attempts = yield* CardAttempts;
  const scheduler = yield* ProjectScheduler;
  const health = yield* BoardHealth;
  const events = yield* AppEvents;
  const wiki = yield* Wiki;
  const questions = yield* GoalQuestions;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const fs = yield* FileSystem.FileSystem;
  const serially = yield* keyedSerialLimit();
  const running = yield* FiberMap.make<string>();
  /**
   * Outcome checks that ended without a verdict (the verifier could not run or recorded none), by
   * Goal and outcome: the check it was and why. A look does not start the same check again at
   * once; the board shows why until the user asks for it again. In memory: a restarted owner
   * tries again.
   */
  const unjudged = yield* Ref.make(
    HashMap.empty<
      string,
      {
        readonly goalInstanceId: string;
        readonly outcomeId: string;
        readonly attempt: string;
        readonly failure: VerdictFailure;
      }
    >(),
  );
  const unjudgedKey = (goalInstanceId: string, outcomeId: string) =>
    `${goalInstanceId}\n${outcomeId}`;

  const goalRef = (goal: KanbanGoal): GoalRef => ({
    projectRoot: goal.projectRoot,
    goalInstanceId: goal.goalInstanceId,
  });
  const setMerge = (goal: KanbanGoal, state: GoalMergeState | null) =>
    schedules.setMerge(goal.goalInstanceId, state).pipe(
      Effect.tap(() =>
        followMergeInWiki({ goalInstanceId: goal.goalInstanceId, state }).pipe(
          Effect.provideService(Wiki, wiki),
        ),
      ),
      Effect.tap(() => events.publishSession(goal.sessionId, "run-state")),
    );

  /**
   * Why the Goal-level check failed at the Goal branch's head now. None when it did not fail, or
   * failed at an earlier head: cards added since moved the branch, and the merge checks it again
   * before it merges. A head that cannot be read keeps the failure.
   */
  const goalCheckFailure = (goal: KanbanGoal, state: GoalMergeState | null) =>
    Predicate.isTagged(state, "VerifyFailed")
      ? worktrees.goalHead(goalRef(goal)).pipe(
          fallbackLogged("Goal head not read for its failed check", () => state.head),
          Effect.map((head) =>
            head === state.head ? Option.some(state.verdict) : Option.none<VerdictFailure>(),
          ),
        )
      : Effect.succeed(Option.none<VerdictFailure>());

  /** Asks a person about the Goal's merge; the same occasion returns the same request. */
  const requestGoal = (goal: KanbanGoal, asked: DecisionAsked) =>
    decisions.request({
      ...asked,
      sessionId: goal.sessionId,
      goalInstanceId: goal.goalInstanceId,
      cardId: goalDecisionCardId,
      author: queueAuthor(goal.goalInstanceId),
    });
  const askGoal = Effect.fnUntraced(function* (goal: KanbanGoal, asked: DecisionAsked) {
    const request = yield* requestGoal(goal, asked);
    yield* setMerge(goal, merge.AwaitingDecision.make({ requestId: request.requestId }));
  });

  /**
   * Conflicts the resolver already tried, by Goal, Goal head and target head. The same conflict
   * goes to a person instead of the resolver again; in memory, so a restarted owner tries once more.
   */
  const triedConflicts = yield* Ref.make(HashSet.empty<string>());

  /**
   * Has an agent resolve a conflicted take-in of the target in a checkout of the Goal branch, up to
   * {@link conflictTries} runs. The Goal branch's new head once the merge is committed. Otherwise a
   * person is asked, or, when the Goal branch moved meanwhile, the next pass starts over.
   */
  const resolveConflict = Effect.fnUntraced(function* (
    goal: KanbanGoal,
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
    const artifact = (yield* workflows.get(goal.sessionId)).goal;
    if (artifact === null || HashSet.has(yield* Ref.get(triedConflicts), key))
      return yield* askPerson;
    yield* Ref.update(triedConflicts, HashSet.add(key));
    yield* setMerge(goal, merge.ResolvingConflict.make({ files: conflict.files }));
    const resolution = yield* Effect.scoped(
      Effect.gen(function* () {
        const { checkout, commit } = yield* worktrees.conflictCheckout(goalRef(goal), conflict);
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
              checkout,
              notes,
            }),
            (outcome) =>
              Match.valueTags(outcome, {
                Failed: () =>
                  Effect.succeed([
                    GoalMergeResolution.Unresolved({ files: conflict.files }),
                    Option.none<readonly string[]>(),
                  ] as const),
                Yielded: () =>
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
  const createPullRequest = Effect.fnUntraced(function* (goal: KanbanGoal, target: string) {
    yield* setMerge(goal, merge.PullRequestPending.make({}));
    const pushed = yield* worktrees
      .pushGoalBranch(goalRef(goal))
      .pipe(Effect.catchTag("CardWorktreeFailed", () => Effect.succeedNone));
    if (Option.isNone(pushed))
      return yield* setMerge(goal, merge.PullRequestFailed.make({ stage: "push" }));
    const gh = yield* findExecutable("gh").pipe(Effect.provideService(FileSystem.FileSystem, fs));
    const statement = (yield* workflows.get(goal.sessionId)).goal?.statement ?? "Kanban Goal";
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
            `Kanban Goal ${goal.goalInstanceId}; every card passed verification and the Goal-level check.`,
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
    goal: KanbanGoal,
    requestId: string,
    target: string,
  ) {
    const request = yield* decisions.get(requestId);
    return yield* Option.match(request, {
      onNone: () => Effect.as(setMerge(goal, null), true),
      onSome: ({ state, kind }) =>
        Match.valueTags(state, {
          Pending: () => Effect.succeed(false),
          // A 4-A answer closes a pending review: the merge starts over and asks a new one.
          Closed: () =>
            DecisionKind.guards.PreReleaseReview(kind)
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
                SpecCheckRejected: ({ choice }) =>
                  Effect.as(followSpecCheckAnswer(goal, kind, choice), false),
                PreReleaseReview: ({ choice }) =>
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
                          yield* schedules.setVerifiedHead(goal.goalInstanceId, null);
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

  /** Records a failed Goal-level check at `head` and wakes the planner. */
  const verifyFailed = (goal: KanbanGoal, head: string, failure: VerdictFailure) =>
    Effect.andThen(
      setMerge(goal, merge.VerifyFailed.make({ head, verdict: failure })),
      scheduler.poke(goal.goalInstanceId),
    );

  /**
   * A failed Goal-level check. A rejection carrying a spec check counts toward the Goal's
   * consecutive spec rejections; the 2nd in a row asks a person instead of the planner. Other
   * failures leave the count.
   */
  const goalCheckFailed = Effect.fnUntraced(function* (
    goal: KanbanGoal,
    head: string,
    failure: VerdictFailure,
  ) {
    const spec = VerdictFailure.guards.Rejected(failure)
      ? Option.fromUndefinedOr(failure.specCheck)
      : Option.none();
    if (Option.isNone(spec)) return yield* verifyFailed(goal, head, failure);
    const rejections = (yield* schedules.specRejections(goal.goalInstanceId)) + 1;
    yield* schedules.setSpecRejections(goal.goalInstanceId, rejections);
    if (rejections < 2) return yield* verifyFailed(goal, head, failure);
    // An answered request dealt with its rejections; asking again is a new occasion.
    const answered = yield* decisions.count(
      DecisionScope.Goal({ sessionId: goal.sessionId, goalInstanceId: goal.goalInstanceId }),
      "SpecCheckRejected",
      "Answered",
    );
    yield* askGoal(goal, {
      occasion: DecisionOccasion.SpecCheckRejected({ answered }),
      kind: DecisionKind.cases.SpecCheckRejected.make({ ...spec.value, rejections }),
    });
  });

  /**
   * Follows a SpecCheckRejected answer: the count starts over and the Goal waits as a failed check
   * for a new Goal branch commit. update_wiki also unlocks the Goal's wiki spec for the change.
   */
  const followSpecCheckAnswer = Effect.fnUntraced(function* (
    goal: KanbanGoal,
    kind: DecisionKind,
    choice: "redesign" | "update_wiki",
  ) {
    yield* schedules.setSpecRejections(goal.goalInstanceId, 0);
    if (choice === "update_wiki") yield* wiki.reopenOverlay(goal.goalInstanceId);
    const note = DecisionKind.guards.SpecCheckRejected(kind)
      ? Option.some(kind)
      : Option.none<typeof DecisionKind.cases.SpecCheckRejected.Type>();
    const failure = Option.match(note, {
      onNone: () => VerdictFailure.cases.Rejected.make({ note: "spec check rejected" }),
      onSome: ({ check, specSummary, extractedSignature, rejectionReason }) =>
        VerdictFailure.cases.Rejected.make({
          note: rejectionReason,
          specCheck: { check, specSummary, extractedSignature, rejectionReason },
        }),
    });
    yield* verifyFailed(goal, yield* worktrees.goalHead(goalRef(goal)), failure);
  });

  /**
   * Locks the Goal's draft wiki Overlay again (after an update_wiki answer reopened it). `draft`
   * says whether it was draft; `refusal` is why it stays draft.
   */
  const relockOverlay = Effect.fnUntraced(function* (goal: KanbanGoal) {
    // A stored Overlay row that does not decode is a defect, not a merge failure.
    const overlay = yield* wiki
      .activeOverlay(goal.projectId, goal.goalInstanceId)
      .pipe(Effect.catchTag("SchemaError", Effect.die));
    if (!Option.exists(overlay, ({ status }) => status === "draft"))
      return { draft: false, refusal: Option.none<string>() };
    const refusal = yield* wiki.approveOverlay(goal.projectId, goal.goalInstanceId).pipe(
      Effect.as(Option.none<string>()),
      Effect.catchTags({
        SchemaError: Effect.die,
        OverlayEmpty: () =>
          Effect.succeedSome("The Goal's wiki spec is empty, so it cannot be locked again."),
        DomainLayerImpure: ({ kind, key, field, matched }) =>
          Effect.succeedSome(
            `The Goal's wiki spec is not locked again: ${kind} ${key} ${field} names "${matched}".`,
          ),
        OverlayNotActive: () =>
          Effect.succeedSome("The Goal's wiki spec is closed, so it cannot be locked again."),
        OverlayNotFound: () =>
          Effect.succeedSome("The Goal has no wiki spec, so it cannot be locked again."),
      }),
    );
    return { draft: true, refusal };
  });

  /** Whether the stored state is a failed Goal-level check carrying a spec check. */
  const specRejected = (state: GoalMergeState | null) =>
    Predicate.isTagged(state, "VerifyFailed") &&
    VerdictFailure.guards.Rejected(state.verdict) &&
    state.verdict.specCheck !== undefined;

  /** Tells the project's other Goals with the same target that it moved, and wakes them. */
  const announceMerge = Effect.fnUntraced(function* (goal: KanbanGoal, target: string) {
    // Every Goal of the repository, whichever checkout it started in, merges into its branches.
    const others = yield* goalsInRepositoryOf(
      worktrees,
      goal,
      yield* attempts.otherActiveWorktreeGoals(goal.goalInstanceId),
    );
    yield* schedules.markUpstreamPending(
      others.map((other) => other.goalInstanceId),
      target,
    );
    yield* scheduler.pokeProject(goal.projectId);
  });

  /** One pass of the Goal's merge from where its stored state stands. */
  const mergeGoal = Effect.fnUntraced(function* (goal: KanbanGoal) {
    const found = yield* schedules.get(goal.goalInstanceId);
    if (Option.isNone(found) || goal.mode !== "worktree") return;
    const schedule = found.value;
    const target = schedule.targetBranch;
    if (target === null) {
      if (schedule.merge === null)
        yield* setMerge(goal, merge.Stopped.make({ reason: "no_target" }));
      return;
    }
    const ref = goalRef(goal);
    const state = schedule.merge;
    const resumes =
      state === null
        ? true
        : yield* Match.value(state).pipe(
            Match.tags({
              // Only a new Goal branch commit, from cards added after the failure, is checked again.
              VerifyFailed: ({ head }) =>
                Effect.map(worktrees.goalHead(ref), (current) => current !== head),
              AwaitingDecision: ({ requestId }) => followDecision(goal, requestId, target),
            }),
            Match.orElse((other) => Effect.succeed(!mergeCompleted(other))),
          );
    if (!resumes) return;
    // An answer waiting for the planner to reconcile it (4-A) holds the Goal before it verifies.
    if (yield* questions.hasReconciling(goal.goalInstanceId)) return;
    // A draft spec is locked before the Goal branch is checked or merged; one that stays draft
    // never merges. Its failure is no spec check rejection and leaves the count.
    const { refusal } = yield* relockOverlay(goal);
    if (Option.isSome(refusal))
      return yield* verifyFailed(
        goal,
        yield* worktrees.goalHead(ref),
        VerdictFailure.cases.Rejected.make({ note: refusal.value }),
      );
    /**
     * One round of the merge, from the head verified so far. None when the round ended the pass;
     * the head verified by then when the target moved before it could advance.
     */
    const round = Effect.fnUntraced(function* (verifiedHead: string | null) {
      const synced = yield* worktrees.mergeTargetIntoGoal(ref, target).pipe(
        Effect.map((sync) => Option.some(sync.head)),
        Effect.catchTag("GoalMergeConflict", (conflict) => resolveConflict(goal, conflict)),
      );
      if (Option.isNone(synced)) return Option.none();
      const head = synced.value;
      if (verifiedHead !== head) {
        yield* setMerge(goal, merge.Verifying.make({ head }));
        const workflow = yield* workflows.get(goal.sessionId);
        const artifact = workflow.goal;
        if (artifact === null) return Option.none();
        const verdict = yield* Effect.scoped(
          Effect.flatMap(worktrees.goalCheckout(ref, head), (checkout) =>
            goalVerifier.verify({
              sessionId: goal.sessionId,
              projectId: goal.projectId,
              goalInstanceId: goal.goalInstanceId,
              goal: artifact,
              cards: workflow.plan?.steps ?? [],
              checkout,
              targetBranch: target,
            }),
          ),
        );
        // An answer that came in during the check (4-A) voids it: the Goal verifies again once
        // the planner reconciles the answer.
        if (yield* questions.hasReconciling(goal.goalInstanceId)) {
          yield* schedules.setVerifiedHead(goal.goalInstanceId, null);
          yield* setMerge(goal, null);
          return Option.none();
        }
        const passed = yield* Match.valueTags(verdict, {
          Failed: ({ failure }) => Effect.as(goalCheckFailed(goal, head, failure), false),
          Passed: () =>
            Effect.as(
              Effect.andThen(
                schedules.setSpecRejections(goal.goalInstanceId, 0),
                schedules.setVerifiedHead(goal.goalInstanceId, head),
              ),
              true,
            ),
        });
        if (!passed) return Option.none();
      }
      // An answer that came in during the check holds the Goal before it is reviewed or merged.
      if (yield* questions.hasReconciling(goal.goalInstanceId)) {
        yield* schedules.setVerifiedHead(goal.goalInstanceId, null);
        yield* setMerge(goal, null);
        return Option.none();
      }
      const protectedBranch = (yield* schedules.protectedBranches(goal.projectId)).includes(target);
      const prAvailable = Effect.map(
        findExecutable("gh").pipe(Effect.provideService(FileSystem.FileSystem, fs)),
        (gh) => gh !== null,
      );
      const briefing = yield* preReleaseBriefing(goal.projectId, goal.goalInstanceId).pipe(
        Effect.provideService(Wiki, wiki),
        Effect.provideService(GoalQuestions, questions),
      );
      if (hasFactoryBriefing(briefing)) {
        // Checkpoint ②: a merge answer for this head goes on; anything else waits for a person.
        // A closed review never answers, so each one closed makes the next ask a new occasion.
        const closed = yield* decisions.count(
          DecisionScope.Goal({ sessionId: goal.sessionId, goalInstanceId: goal.goalInstanceId }),
          "PreReleaseReview",
          "Closed",
        );
        const request = yield* requestGoal(goal, {
          occasion: DecisionOccasion.PreReleaseReview({ head, closed }),
          kind: DecisionKind.cases.PreReleaseReview.make({
            targetBranch: target,
            protectedBranch,
            prAvailable: yield* prAvailable,
            ...briefingCounts(briefing),
          }),
        });
        const approved =
          Predicate.isTagged(request.state, "Answered") &&
          DecisionAnswer.guards.PreReleaseReview(request.state.answer) &&
          request.state.answer.choice === "merge";
        if (!approved) {
          yield* setMerge(goal, merge.AwaitingDecision.make({ requestId: request.requestId }));
          return Option.none();
        }
      } else if (protectedBranch) {
        yield* askGoal(goal, {
          occasion: DecisionOccasion.ProtectedBranchMerge({ head }),
          kind: DecisionKind.cases.ProtectedBranchMerge.make({
            targetBranch: target,
            prAvailable: yield* prAvailable,
          }),
        });
        return Option.none();
      }
      const advanced = yield* worktrees.advanceTarget(ref, target, head);
      const mergeRecorded = yield* Match.valueTags(advanced, {
        Advanced: ({ commit }) =>
          Effect.as(
            Effect.andThen(
              setMerge(goal, merge.Merged.make({ commit })),
              announceMerge(goal, target),
            ),
            true,
          ),
        WorktreeBusy: ({ worktree }) =>
          Effect.as(setMerge(goal, merge.WaitingWorktree.make({ head, worktree })), true),
        TargetMoved: () => Effect.succeed(false),
      });
      return mergeRecorded ? Option.none() : Option.some(head);
    });
    const last = yield* Stream.paginate(schedule.verifiedHead, (verifiedHead) =>
      Effect.map(round(verifiedHead), (next) => [Arr.of(next), next] as const),
    ).pipe(Stream.take(mergeRounds), Stream.runLast);
    // The target moved on in every round.
    yield* Effect.when(
      setMerge(goal, merge.TargetMoving.make({})),
      Effect.succeed(Option.exists(last, Option.isSome)),
    );
  });

  /**
   * Takes in the target another Goal merged into, then verifies again the finished cards whose
   * expected files the change touched (a card without expected files counts as touched). Running
   * cards meet the change when they join the Goal branch. A conflict waits for this Goal's own
   * merge, which asks a person.
   */
  const takeUpstream = Effect.fnUntraced(function* (goal: KanbanGoal) {
    const found = yield* schedules.get(goal.goalInstanceId);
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
      const steps = ((yield* workflows.get(goal.sessionId)).plan?.steps ?? []).filter(
        (step) =>
          step.status === "done" &&
          ((step.boundaries ?? []).length === 0 ||
            overlappingBoundaries(step, { boundaries: files }).length > 0),
      );
      yield* Effect.when(
        Effect.scoped(
          Effect.gen(function* () {
            const checkout = yield* worktrees.goalCheckout(ref, head);
            yield* Effect.forEach(
              steps,
              Effect.fnUntraced(function* (card) {
                const verdict = yield* cardVerifier.verify({
                  sessionId: goal.sessionId,
                  projectId: goal.projectId,
                  goalInstanceId: goal.goalInstanceId,
                  card,
                  worktree: checkout,
                  report: `The Goal branch took in ${target ?? ""} after another Goal merged into it; these files changed: ${files.join(", ")}. Check that this finished card still holds.`,
                  onGoalBranch: true,
                });
                yield* attempts.updateLadder(goal.goalInstanceId, card.id, (current) => ({
                  ...current,
                  reason: Match.valueTags(verdict, {
                    Failed: ({ failure }): CardHoldReason | null =>
                      CardHoldReason.cases.UpstreamRegressed.make({ verdict: failure }),
                    Passed: (): CardHoldReason | null =>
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
        Effect.succeed(steps.length > 0),
      );
    }
    yield* schedules.setUpstreamPending(goal.goalInstanceId, false);
    yield* events.publishSession(goal.sessionId, "run-state");
  });

  interface PreparedOutcome {
    readonly outcome: { readonly id: string; readonly text: string };
    readonly served: ReturnType<typeof servingSteps>["served"];
    readonly cards: ReturnType<typeof servingSteps>["steps"];
    readonly attempt: string;
    readonly key: string;
  }

  /** Runs one read-only outcome verification against `checkout` without recording or cleaning. */
  const verifyOutcome = (
    goal: KanbanGoal,
    artifact: GoalArtifact,
    prepared: PreparedOutcome,
    checkout: CardWorktree,
  ) =>
    outcomeVerifier.verify({
      sessionId: goal.sessionId,
      projectId: goal.projectId,
      goalInstanceId: goal.goalInstanceId,
      goal: artifact,
      outcome: prepared.outcome,
      served: prepared.served,
      cards: prepared.cards,
      checkout,
    });

  /** Records one outcome verdict, or that the outcome's check ended without one. */
  const recordOutcomeVerdict = Effect.fnUntraced(function* (
    goal: KanbanGoal,
    steps: readonly PlanStep[],
    prepared: PreparedOutcome,
    head: string | null,
    verdict: CardVerdict,
  ) {
    const { outcome, attempt, key } = prepared;
    const recorded = (met: boolean, summary: string, evidence: readonly string[]) =>
      Effect.gen(function* () {
        yield* ledger.record(goal.goalInstanceId, {
          outcomeId: outcome.id,
          outcomeText: outcome.text,
          met,
          summary,
          evidence,
          cards: servingCards({ steps, outcomeId: outcome.id }),
          goalHead: head,
          runId: null,
          at: DateTime.formatIso(yield* DateTime.now),
        });
        yield* Ref.update(unjudged, HashMap.remove(key));
        return true;
      });
    return yield* Match.valueTags(verdict, {
      Passed: ({ evidence }) => recorded(true, evidence.join("; "), evidence),
      Failed: ({ failure }) =>
        Predicate.isTagged(failure, "Rejected")
          ? recorded(false, failure.note, [failure.note])
          : Effect.as(
              Effect.andThen(
                Effect.logWarning("Outcome check ended without a verdict").pipe(
                  Effect.annotateLogs({
                    goalInstanceId: goal.goalInstanceId,
                    outcomeId: outcome.id,
                    failure: failure._tag,
                  }),
                ),
                Ref.update(unjudged, (found) =>
                  HashMap.set(found, key, {
                    goalInstanceId: goal.goalInstanceId,
                    outcomeId: outcome.id,
                    attempt,
                    failure,
                  }),
                ),
              ).pipe(
                // The board shows why the outcome waits.
                Effect.andThen(events.publishSession(goal.sessionId, "run-state")),
              ),
              false,
            ),
    });
  });

  const checkOutcomesOnce = Effect.fnUntraced(function* (goal: KanbanGoal) {
    const state = yield* workflows.get(goal.sessionId);
    const artifact = state.goal;
    const steps = state.plan?.steps ?? [];
    const cardRunning = steps.some(
      (step) => step.status === "in_progress" || step.status === "verify",
    );
    if (artifact === null || (goal.mode === "sequential" && cardRunning))
      return { ran: false, recorded: false };
    const awaiting = outcomeStandings({
      outcomes: artifact.outcomes,
      steps,
      latest: yield* ledger.latest(goal.goalInstanceId),
    }).filter((standing) => OutcomeStatus.guards.AwaitingCheck(standing.status));
    if (awaiting.length === 0) return { ran: false, recorded: false };
    const head = goal.mode === "worktree" ? yield* worktrees.goalHead(goalRef(goal)) : null;
    const knownUnjudged = yield* Ref.get(unjudged);
    const pending: readonly PreparedOutcome[] = awaiting.flatMap((standing) => {
      const outcome = { id: standing.outcomeId, text: standing.outcomeText };
      const { served, steps: cards } = servingSteps({ steps, outcomeId: outcome.id });
      const attempt = [goal.goalInstanceId, outcome.id, outcome.text, head ?? ""]
        .concat(cards.map((card) => card.id))
        .join("\n");
      const key = unjudgedKey(goal.goalInstanceId, outcome.id);
      return Option.exists(HashMap.get(knownUnjudged, key), (found) => found.attempt === attempt)
        ? []
        : [{ outcome, served, cards, attempt, key }];
    });
    if (pending.length === 0) return { ran: false, recorded: false };
    /** Checks outcomes and records each judged one at once; the ones left without a verdict. */
    const check = (items: readonly PreparedOutcome[], checkout: CardWorktree) =>
      Effect.map(
        Effect.forEach(
          items,
          (prepared) =>
            Effect.flatMap(verifyOutcome(goal, artifact, prepared, checkout), (verdict) =>
              outcomeJudged(verdict)
                ? Effect.as(recordOutcomeVerdict(goal, steps, prepared, head, verdict), [])
                : Effect.succeed([{ prepared, verdict }]),
            ),
          { concurrency: head === null ? 1 : outcomeCheckConcurrency },
        ),
        Arr.flatten,
      );
    const checkFresh = (items: readonly PreparedOutcome[]) =>
      head === null
        ? check(items, { toolRoot: goal.projectRoot, deniedRoots: [] })
        : Effect.scoped(
            Effect.flatMap(worktrees.goalCheckout(goalRef(goal), head), (checkout) =>
              check(items, checkout),
            ),
          );
    const first = yield* checkFresh(pending);
    // One verifier that edits a shared checkout voids the verdicts of those beside it too, so each
    // of these outcomes is checked again alone in a fresh checkout.
    const shared = head !== null && pending.length > 1;
    const again = yield* Effect.forEach(
      first,
      (entry) =>
        shared && checkoutEdited(entry.verdict)
          ? checkFresh([entry.prepared])
          : Effect.succeed([entry]),
      { concurrency: 1 },
    );
    // Recorded once the checkout is free, so a recheck they are answered with finds it so.
    const unjudgedOutcomes = again.flat();
    yield* Effect.forEach(
      unjudgedOutcomes,
      ({ prepared, verdict }) => recordOutcomeVerdict(goal, steps, prepared, head, verdict),
      { discard: true, concurrency: 1 },
    );
    return { ran: true, recorded: unjudgedOutcomes.length < pending.length };
  });

  /**
   * Judges each outcome of the Goal whose cards are all done and that no verdict holds for. A Goal
   * with worktrees checks them in parallel against one shared checkout at `head`; one without
   * worktrees runs them one at a time in the project between cards. A verdict is recorded as soon as
   * it is given. Drains rechecks cleared while recording before exiting.
   */
  const checkOutcomes = (goal: KanbanGoal) => {
    const drain = (
      anyRecorded: boolean,
    ): Effect.Effect<boolean, Effect.Error<ReturnType<typeof checkOutcomesOnce>>> =>
      Effect.flatMap(checkOutcomesOnce(goal), ({ ran, recorded }) =>
        ran ? drain(anyRecorded || recorded) : Effect.succeed(anyRecorded || recorded),
      );
    return drain(false);
  };

  /**
   * Runs `work` for the Goal beside its loop, once at a time per Goal and per target. The board's
   * look is woken when the step changed the Goal's schedule or stopped. A step that changed nothing
   * (a decision still unanswered, a busy checkout, a failed head not moved) is not: the look would
   * offer the same step again at once. An answer, a card or the poll wakes it instead.
   */
  const runFor = <E extends { readonly _tag: string }>(
    goal: KanbanGoal,
    name: string,
    work: Effect.Effect<void, E>,
    target: string | null,
  ) =>
    FiberMap.run(
      running,
      `${name}:${goal.goalInstanceId}`,
      // The target's lock is per repository: Goals started in different checkouts of one
      // repository merge into the same branch one at a time.
      Effect.flatMap(worktrees.repositoryKey(goal.projectRoot), (repository) =>
        serially(
          `target:${repository}:${target ?? ""}`,
          serially(
            `goal:${goal.goalInstanceId}`,
            Effect.gen(function* () {
              const before = yield* schedules.get(goal.goalInstanceId);
              yield* work;
              return !sameSchedule(before, yield* schedules.get(goal.goalInstanceId));
            }),
          ),
        ),
      ).pipe(
        // The stored merge state stays. A failure is retried; one that outlasts the retries stops
        // the board, and the look after a restart runs the step again.
        health.supervise(goal, "Kanban merge queue step stopped", { name }),
        Effect.flatMap((step) =>
          Effect.when(
            scheduler.poke(goal.goalInstanceId),
            Effect.succeed(
              LoopStep.$match(step, { Continued: ({ value }) => value, Stopped: () => true }),
            ),
          ),
        ),
      ),
      { onlyIfMissing: true },
    );

  // A pull request whose result was never recorded is a person's to check; it is never re-run.
  yield* schedules.markPendingPullRequestsUncertain();

  return {
    /** Starts or continues the merge of a Goal whose cards are done and outcomes all met. */
    offer: Effect.fn("GoalMerges.offer")(function* (goal: KanbanGoal) {
      const schedule = yield* schedules.get(goal.goalInstanceId);
      yield* schedule.pipe(
        Option.filter((found) => !mergeCompleted(found.merge)),
        Option.map((found) => runFor(goal, "merge", mergeGoal(goal), found.targetBranch)),
        Effect.transposeOption,
      );
    }),

    /**
     * Starts judging the Goal's outcomes whose cards are all done, beside its loop and once at a
     * time with its merge steps. The look is woken when a verdict was recorded.
     */
    checkOutcomes: (goal: KanbanGoal) =>
      FiberMap.run(
        running,
        `outcomes:${goal.goalInstanceId}`,
        serially(`goal:${goal.goalInstanceId}`, checkOutcomes(goal)).pipe(
          health.supervise(goal, "Kanban outcome check stopped", { name: "outcomes" }),
          Effect.flatMap((step) =>
            Effect.when(
              scheduler.poke(goal.goalInstanceId),
              Effect.succeed(
                LoopStep.$match(step, { Continued: ({ value }) => value, Stopped: () => true }),
              ),
            ),
          ),
        ),
        { onlyIfMissing: true },
      ),

    /** The Goal's outcomes whose last check ended without a verdict, and why. */
    unjudged: (goalInstanceId: string) =>
      Effect.map(Ref.get(unjudged), (found) =>
        Arr.fromIterable(HashMap.values(found)).flatMap((entry) =>
          entry.goalInstanceId === goalInstanceId
            ? [{ outcomeId: entry.outcomeId, failure: entry.failure }]
            : [],
        ),
      ),

    goalCheckFailure,

    /**
     * Asks again for the Goal's checks that ended without a verdict and that `which` picks: its
     * outcome checks, which the next look starts, and the Goal-level check at the Goal branch's
     * head now, which its merge runs again. How many it asked again for, and how many it left.
     */
    recheck: Effect.fn("GoalMerges.recheck")(function* (
      goal: KanbanGoal,
      which: (failure: VerdictFailure) => boolean,
    ) {
      const asked = (entry: {
        readonly goalInstanceId: string;
        readonly failure: VerdictFailure;
      }) => entry.goalInstanceId === goal.goalInstanceId && which(entry.failure);
      const outcomes = yield* Ref.modify(unjudged, (found) => {
        const mine = Arr.fromIterable(HashMap.values(found)).filter(
          (entry) => entry.goalInstanceId === goal.goalInstanceId,
        );
        return [
          {
            rechecked: Arr.countBy(mine, asked),
            left: Arr.countBy(mine, (entry) => !asked(entry)),
          },
          HashMap.filter(found, (entry) => !asked(entry)),
        ];
      });
      const schedule = yield* schedules.get(goal.goalInstanceId);
      // A rejected Goal check waits for cards that fix it; one without a verdict can run again.
      const unjudgedGoal = Option.filter(
        yield* goalCheckFailure(
          goal,
          Option.getOrNull(Option.map(schedule, (found) => found.merge)),
        ),
        (failure) => !VerdictFailure.guards.Rejected(failure),
      );
      const state = Option.getOrNull(Option.map(schedule, (found) => found.merge));
      // A spec locked again, or a spec check rejection under a locked spec (the wiki changed, not
      // the code), is checked again at the same head.
      const relocked = Predicate.isTagged(state, "VerifyFailed")
        ? yield* Effect.orDie(relockOverlay(goal))
        : { draft: false, refusal: Option.some("") };
      const specAgain = Option.isNone(relocked.refusal) && (relocked.draft || specRejected(state));
      const goalAsked = Option.exists(unjudgedGoal, which) || specAgain;
      if (goalAsked || outcomes.rechecked > 0) {
        if (goalAsked) yield* setMerge(goal, null);
        yield* scheduler.poke(goal.goalInstanceId);
      }
      return {
        rechecked: outcomes.rechecked + (goalAsked ? 1 : 0),
        left: outcomes.left + (Option.isSome(unjudgedGoal) && !goalAsked ? 1 : 0),
      };
    }),

    /**
     * Checks the Goal branch again at its head now after the Goal's wiki spec was locked again:
     * a failed Goal-level check starts over. Other merge states are left.
     */
    reverify: Effect.fn("GoalMerges.reverify")(function* (goalInstanceId: string) {
      const goal = yield* attempts.goal(goalInstanceId);
      if (Option.isNone(goal)) return;
      const schedule = yield* schedules.get(goalInstanceId);
      if (!Option.exists(schedule, (found) => Predicate.isTagged(found.merge, "VerifyFailed")))
        return;
      yield* setMerge(goal.value, null);
      yield* scheduler.poke(goalInstanceId);
    }),

    /** Takes in a target another Goal merged into, when the Goal was told about one. */
    takeUpstream: Effect.fn("GoalMerges.takeUpstream")(function* (goal: KanbanGoal) {
      const schedule = yield* schedules.get(goal.goalInstanceId);
      yield* schedule.pipe(
        Option.filter((found) => found.upstreamPending),
        Option.map((found) => runFor(goal, "upstream", takeUpstream(goal), found.targetBranch)),
        Effect.transposeOption,
      );
    }),
  };
});

/** The merge queue of this owner's kanban Goals. */
export class GoalMerges extends Context.Service<GoalMerges, Effect.Success<typeof make>>()(
  "memory-agent/kanban/merge-queue/GoalMerges",
) {
  static readonly layer = Layer.effect(GoalMerges, make).pipe(
    Layer.provide([Wiki.layer, GoalQuestions.layer]),
  );
}
