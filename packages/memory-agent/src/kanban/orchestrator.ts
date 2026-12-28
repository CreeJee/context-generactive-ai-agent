import * as Num from "effect/Number";
import {
  Array as Arr,
  Chunk,
  Clock,
  Context,
  Data,
  Duration,
  Effect,
  Exit,
  Fiber,
  FiberMap,
  HashMap,
  HashSet,
  Iterable,
  Layer,
  Match,
  Option,
  Predicate,
  PubSub,
  Ref,
  Schema,
  Semaphore,
  Stream,
} from "effect";
import { WorkflowEngine } from "effect/workflow";
import { AppEvents } from "../events/app-events.ts";
import { Projects } from "../projects/projects.ts";
import { projectUnder } from "../sessions/contracts.ts";
import { Sessions } from "../sessions/sessions.ts";
import { Wiki } from "../wiki/wiki.ts";
import { GoalQuestions } from "../questions/questions.ts";
import { CardApprovalChange, type BoardEditRefused } from "../workflow/board-edit.ts";
import { BoardAuthor, cardWaitsForNobody, type CardStatus } from "../workflow/card.ts";
import {
  dependenciesDone,
  startsEarly,
  verifyDependencies,
  waitsInVerify,
} from "../workflow/plan-schedule.ts";
import {
  Workflows,
  type GoalArtifact,
  type PlanStep,
  type WorkflowState,
} from "../workflow/workflow.ts";
import { CardVerifier } from "./card-agent.ts";
import { CardApprovalReviewer } from "./card-approval.ts";
import { executionSubjects } from "../workflow/execution-subjects.ts";
import {
  OwnerWorkflowAdmission,
  OwnerWorkflowStorage,
} from "../workflow/owner-workflow-storage.ts";
import { providerRetryDelay } from "../workflow/provider-retry.ts";
import {
  AssignmentHold,
  CardAttempts,
  KanbanStorageFailed,
  KanbanStorageReason,
  type CardAttempt,
  type CardAttemptOutcome,
  type CardLadder,
  plannerStalled,
  type KanbanGoal,
} from "./card-attempts.ts";
import {
  CardAttemptExecution,
  cardQueueName,
  CardRuns,
  type CardRunPayload,
} from "./card-queue.ts";
import { PersistedQueueItems } from "./persisted-queue-store.ts";
import {
  cardWorkspace,
  CardWorktrees,
  WorktreeDisposition,
  type CardRef,
  type CardWorktree,
} from "./worktree.ts";
import {
  DecisionScope,
  type DecisionAsked,
  DecisionKind,
  DecisionOccasion,
  DeveloperDecisions,
  type DecisionAnswer,
  type DeveloperDecisionRequest,
} from "./developer-decision.ts";
import { GoalSchedules, mergeDelivers } from "./goal-schedules.ts";
import { OutcomeLedger, outcomeStandings, OutcomeStatus } from "../workflow/outcome-ledger.ts";
import {
  CardFailure,
  CardHoldReason,
  failureCode,
  failureNote,
  VerdictFailure,
  verdictNeedsUser,
  verdictUnjudged,
  worktreeFailure,
} from "./failures.ts";
import { LoopStep, loopStopped } from "../runtime/loop-health.ts";
import { logFailure } from "../runtime/logged-failures.ts";
import { BoardHealth, type BoardRef } from "./board-health.ts";
import { GoalMerges } from "./merge-queue.ts";
import { overlappingBoundaries, ProjectScheduler } from "./scheduler.ts";
import { CardWorkspaceJanitor } from "./workspace-janitor.ts";
import { boardRunId } from "./board-run.ts";
import { KanbanAttentionReason } from "./attention.ts";

/**
 * The Goal orchestrator loop of a kanban board (docs/kanban-orchestration.md "오케스트레이터
 * 루프"). It is deterministic: it assigns Ready cards, takes up attempt outcomes, verifies and
 * integrates finished cards, and climbs the failure ladder. Judgements it cannot make (replanning,
 * user change requests, a changed Goal) are raised as attention for the orchestrator model, which
 * answers with the board tools in `orchestrator-tools.ts`.
 *
 * Everything it acts on is stored, so a restarted owner continues from the board and the attempt
 * records; nothing it did is replayed.
 */

/** A card the answer to a domain question holds until the planner reconciles it (4-A 재조정). */
const reconciling = (ladder: CardLadder) =>
  ladder.reason !== null && Predicate.isTagged(ladder.reason, "QuestionReconciling");

/**
 * The reasons the loop's own work raises; waking the planner for one is a planner round. A user's
 * change and a changed Goal are the user's, and file overlaps are scheduling.
 */
const plannerRoundReasons: readonly KanbanAttentionReason[] = [
  "replan_requested",
  "outcomes_open",
  "goal_unverified",
  "checks_unjudged",
  "upstream_regressed",
  "card_yielded",
  "question_answered",
];

/**
 * What the loop publishes after it stored a call for the model: whose conversation to wake. The
 * call itself waits in the orchestrator's notifications (sender `board`).
 */
export interface KanbanAttention {
  readonly sessionId: string;
  readonly goalInstanceId: string;
  readonly reasons: readonly KanbanAttentionReason[];
}

export class KanbanStartRefused extends Schema.TaggedError<
  KanbanStartRefused,
  { readonly brand: unique symbol }
>()("KanbanStartRefused", {
  reason: Schema.Literals([
    "goal_missing",
    "plan_not_executing",
    "worktree_unavailable",
    "spec_not_approved",
  ]),
}) {}

/** How a repeated failure of a card is answered, by its place on the ladder. */
export type FailureStep = Data.TaggedEnum<{
  Retry: {};
  Backoff: { readonly delay: Duration.Duration };
  Replan: {};
  DeveloperDecision: {};
}>;
export const FailureStep = Data.taggedEnum<FailureStep>();

/**
 * Retry, then a longer backoff, then a request to replan the card, then a person. The streak
 * counts consecutive failures; a replanned card starts a new streak and goes to a person next time.
 */
const failureStep = (ladder: CardLadder, backoff: Duration.Duration): FailureStep =>
  ladder.failureStreak <= 1
    ? FailureStep.Retry()
    : ladder.failureStreak === 2
      ? FailureStep.Backoff({ delay: backoff })
      : ladder.replans === 0
        ? FailureStep.Replan()
        : FailureStep.DeveloperDecision();

/**
 * Goal branch conflicts a card resolves in its own worktree in a row; the next one goes to a
 * person. The same count as the verification rounds of a Goal branch that keeps moving.
 */
const conflictRoundsBeforePerson = 3;

/** Two cards' expected files overlap when one boundary is the other or lies below it. */
const boundariesOverlap = (left: PlanStep, right: PlanStep) =>
  overlappingBoundaries(left, right).length > 0;

export interface KanbanOrchestratorOptions {
  /** Longest wait between looks at a board when nothing in this process woke it. */
  readonly pollInterval?: Duration.Input;
  /**
   * The same wait for an idle board: none of its attempts runs and no card of it could start
   * without someone else acting first. Changes to it wake it; the interval covers a change that
   * sends no signal.
   */
  readonly idlePollInterval?: Duration.Input;
  /** The wait before a card's second retry. */
  readonly backoff?: Duration.Input;
}

/** What a Goal says about the work as a whole, apart from its outcomes. */
const sameScope = Schema.toEquivalence(
  Schema.Struct({
    statement: Schema.String,
    constraints: Schema.Array(Schema.String),
    nonGoals: Schema.Array(Schema.String),
  }),
);

/**
 * The unfinished cards a Goal change may concern: every one when the statement, constraints or
 * non-goals changed or the earlier Goal is unknown; otherwise those serving an outcome whose text
 * changed or that the Goal dropped. A new outcome concerns no card; the model adds cards for it.
 */
const concernedCards = (
  before: Option.Option<GoalArtifact>,
  after: GoalArtifact,
  steps: readonly PlanStep[],
) => {
  const unfinished = steps.filter((step) => step.status !== "done");
  if (Option.isNone(before) || !sameScope(before.value, after))
    return unfinished.map((step) => step.id);
  const changed = before.value.outcomes
    .filter(
      (outcome) =>
        !after.outcomes.some((next) => next.id === outcome.id && next.text === outcome.text),
    )
    .map((outcome) => outcome.id);
  return unfinished
    .filter((step) => step.outcomes.some((id) => changed.includes(id)))
    .map((step) => step.id);
};

/** Whether a Goal change holds the card until it is classified. */
const holdsCard = (hold: AssignmentHold | null, cardId: string) =>
  hold !== null && (hold.cards === undefined || hold.cards.includes(cardId));

const loopAuthor = (goalInstanceId: string): BoardAuthor =>
  BoardAuthor.cases.Orchestrator.make({ runId: boardRunId(goalInstanceId) });

/** A squash attempt or Goal sync, read as what the loop does next. */
type Integration = Data.TaggedEnum<{
  Integrated: { readonly commit: string | null };
  GoalAdvanced: {};
  Synced: {};
  Conflict: { readonly files: readonly string[] };
  Failed: { readonly failure: CardFailure };
}>;
const Integration = Data.taggedEnum<Integration>();

interface UnjudgedCard {
  readonly goalInstanceId: string;
  readonly cardId: string;
  readonly attempt: string;
  readonly failure: VerdictFailure;
}

type VerifyRound = Data.TaggedEnum<{
  Done: {};
  RetrySync: {};
  Unjudged: { readonly entry: UnjudgedCard };
}>;
const VerifyRound = Data.taggedEnum<VerifyRound>();

const unjudgedCardKey = (goalInstanceId: string, cardId: string) => `${goalInstanceId}\n${cardId}`;

const cardCheckAttempt = (card: PlanStep, generation: number) =>
  JSON.stringify([
    card.id,
    generation,
    card.title,
    card.description,
    card.acceptanceCriteria,
    card.requiredEvidence ?? [],
    card.ruleRefs,
  ]);

const make = (options: KanbanOrchestratorOptions) =>
  Effect.gen(function* () {
    const attempts = yield* CardAttempts;
    const workflows = yield* Workflows;
    const worktrees = yield* CardWorktrees;
    const verifier = yield* CardVerifier;
    const runs = yield* CardRuns;
    const items = yield* PersistedQueueItems;
    const sessions = yield* Sessions;
    const projects = yield* Projects;
    const wiki = yield* Wiki;
    const questions = yield* GoalQuestions;
    const engine = yield* WorkflowEngine.WorkflowEngine;
    const executions = yield* OwnerWorkflowStorage;
    const admission = yield* OwnerWorkflowAdmission;
    const subjects = yield* executionSubjects;
    const events = yield* AppEvents;
    const decisions = yield* DeveloperDecisions;
    const scheduler = yield* ProjectScheduler;
    const merges = yield* GoalMerges;
    const schedules = yield* GoalSchedules;
    const ledger = yield* OutcomeLedger;
    const health = yield* BoardHealth;
    const janitor = yield* CardWorkspaceJanitor;
    const reviewer = yield* CardApprovalReviewer;
    const pollInterval = Duration.fromInputUnsafe(options.pollInterval ?? Duration.seconds(5));
    const idlePollInterval = Duration.fromInputUnsafe(
      options.idlePollInterval ?? Duration.minutes(1),
    );
    const backoff = Duration.fromInputUnsafe(options.backoff ?? Duration.minutes(2));
    const orchestratorScope = yield* Effect.scope;
    const loops = yield* FiberMap.make<string>();
    const integrations = yield* FiberMap.make<string>();
    const unjudgedCards = yield* Ref.make(HashMap.empty<string, UnjudgedCard>());
    // One auto mode review of a board's waiting cards at a time; it runs beside the loop.
    const approvals = yield* FiberMap.make<string>();
    const pokes = yield* PubSub.unbounded<string>();
    const attention = yield* PubSub.unbounded<KanbanAttention>();
    // Looks at boards and requeues take turns, so neither acts on a dead letter the other is
    // handling. Neither waits on an agent or verifier inside it.
    const looking = yield* Semaphore.make(1);
    // The scheduler wakes boards whose share of the slots, dependencies or merges changed.
    yield* scheduler.wakeups.pipe(
      Stream.runForEach((goalInstanceId) => PubSub.publish(pokes, goalInstanceId)),
      Effect.forkScoped,
    );

    const cardRef = (goal: KanbanGoal, cardId: string): CardRef => ({
      projectRoot: goal.projectRoot,
      goalInstanceId: goal.goalInstanceId,
      cardId,
    });
    const workspace = (goal: KanbanGoal) => cardWorkspace(worktrees, goal.mode);
    const stepOf = (state: WorkflowState, cardId: string) =>
      Option.fromUndefinedOr(state.plan?.steps.find((step) => step.id === cardId));

    /**
     * Moves a card the loop saw in `from`. A card someone moved meanwhile stays where they put it;
     * the next look at the board continues from there.
     */
    const move = (
      goal: KanbanGoal,
      cardId: string,
      from: CardStatus,
      to: CardStatus,
      detail: string,
    ) =>
      workflows
        .transitionCard(
          goal.sessionId,
          { cardId, from, to, detail },
          loopAuthor(goal.goalInstanceId),
        )
        .pipe(
          Effect.tap(() => events.publishSession(goal.sessionId, "run-state")),
          Effect.as(true),
          Effect.catchTag("BoardEditRefused", (refused: BoardEditRefused) =>
            Match.value(refused.reason).pipe(
              Match.whenOr("card_status_changed", "card_missing", () => Effect.succeed(false)),
              Match.orElse(() => Effect.fail(refused)),
            ),
          ),
        );

    /** The card's latest attempt, the one whose outcome the loop is acting on. */
    const latestAttempt = (goal: KanbanGoal, cardId: string) =>
      Effect.map(attempts.nextAttemptNo(goal.goalInstanceId, cardId), Num.decrement);

    const latestReport = Effect.fnUntraced(function* (goal: KanbanGoal, cardId: string) {
      const attemptNo = yield* latestAttempt(goal, cardId);
      if (attemptNo < 1) return "";
      const found = yield* attempts.attempt({
        goalInstanceId: goal.goalInstanceId,
        cardId,
        attemptNo,
      });
      return Option.match(
        Option.flatMapNullishOr(found, (attempt) => attempt.outcome),
        {
          onNone: () => "",
          onSome: (outcome) => (Predicate.isTagged(outcome, "Completed") ? outcome.report : ""),
        },
      );
    });

    /**
     * Asks a person about a card the loop saw in `from`; the request moves the card to
     * `developer_decision`. Taking up the same occasion again returns the existing request instead of
     * asking twice. A card someone moved meanwhile stays put.
     */
    const askPerson = Effect.fnUntraced(function* (
      goal: KanbanGoal,
      cardId: string,
      from: CardStatus,
      asked: DecisionAsked,
    ) {
      yield* Effect.when(
        decisions
          .request({
            ...asked,
            sessionId: goal.sessionId,
            goalInstanceId: goal.goalInstanceId,
            cardId,
            author: loopAuthor(goal.goalInstanceId),
          })
          .pipe(
            Effect.catchTags({
              DeveloperDecisionRefused: (refused) =>
                Match.value(refused.reason).pipe(
                  Match.whenOr("goal_superseded", "card_missing", () => Effect.void),
                  Match.orElse(() => Effect.fail(refused)),
                ),
              BoardEditRefused: (refused) =>
                Match.value(refused.reason).pipe(
                  Match.whenOr("card_status_changed", "card_missing", () => Effect.void),
                  Match.orElse(() => Effect.fail(refused)),
                ),
            }),
          ),
        Effect.map(workflows.get(goal.sessionId), (state) =>
          Option.exists(
            stepOf(state, cardId),
            (step) => step.status === from || step.status === "developer_decision",
          ),
        ),
      );
    });

    /** Offers the card's next attempt with the Goal and Plan versions it runs against. */
    const offer = Effect.fnUntraced(function* (
      goal: KanbanGoal,
      state: WorkflowState,
      card: PlanStep,
    ) {
      const attemptNo = yield* attempts.nextAttemptNo(goal.goalInstanceId, card.id);
      const ladder = yield* attempts.updateLadder(
        goal.goalInstanceId,
        card.id,
        (current) => current,
      );
      const payload = {
        sessionId: goal.sessionId,
        goalInstanceId: goal.goalInstanceId,
        cardId: card.id,
        attemptNo,
        goalVersion: state.goal?.version ?? goal.goalVersion,
        planVersion: state.plan?.version ?? 0,
        notes: ladder.notes,
      };
      yield* attempts.open(payload);
      yield* attempts.updateLadder(goal.goalInstanceId, card.id, (current) => ({
        ...current,
        notBefore: null,
        reason: null,
      }));
      // The notes travel in the payload and leave the ladder only once an agent run that is told
      // them registers (`CardAttempts.registerRun`): an attempt that ends before keeps them.
      yield* start(payload);
    });

    /**
     * Starts an opened attempt's workflow; one already started is not offered again. Its id is the
     * attempt's, so a started one is found whatever notes the card holds now: offered with the
     * card's later notes, it would be refused as another execution under the same id, and the
     * owner would not start. The engine resumes a started one itself.
     *
     * The execution is admitted here, with its subject, before the engine runs it: the engine
     * takes a refused admission as a defect, while here it is a storage failure of the attempt.
     */
    const start = Effect.fnUntraced(function* (payload: CardRunPayload) {
      const notStarted = yield* Effect.gen(function* () {
        const executionId = yield* CardAttemptExecution.executionId(payload);
        const notStarted = Option.isNone(yield* executions.execution(executionId));
        yield* admission
          .admit(
            { workflow: CardAttemptExecution, executionId, payload },
            subjects.record(executionId, { sessionId: payload.sessionId, runId: null }),
          )
          .pipe(Effect.when(Effect.succeed(notStarted)));
        return notStarted;
      }).pipe(
        Effect.mapError((cause) =>
          KanbanStorageFailed.make({
            operation: "attempt",
            reason: KanbanStorageReason.cases.Storage.make({}),
            cause,
          }),
        ),
      );
      yield* CardAttemptExecution.execute(payload, { discard: true }).pipe(
        Effect.when(Effect.succeed(notStarted)),
        Effect.provideService(WorkflowEngine.WorkflowEngine, engine),
      );
    });

    /**
     * A failed attempt or verification climbs the card's ladder, and the card's next attempt starts
     * a new agent conversation. An agent something outside cut off after it got somewhere does
     * not: the card is delivered again after a short wait and goes on in the same conversation
     * (decisions.md "끊긴 실행은 사람에게 묻지 않고 이어 간다", 2026-12-04).
     */
    const failCard = Effect.fnUntraced(function* (
      goal: KanbanGoal,
      cardId: string,
      from: CardStatus,
      failure: CardFailure,
    ) {
      const code = failureCode(failure);
      if (CardFailure.guards.CutOff(failure)) {
        const retryAt =
          (yield* Clock.currentTimeMillis) + Duration.toMillis(yield* providerRetryDelay);
        yield* attempts.updateLadder(goal.goalInstanceId, cardId, (current) => ({
          ...current,
          notBefore: retryAt,
          reason: CardHoldReason.cases.RetryBackoff.make({ failure }),
        }));
        return yield* move(
          goal,
          cardId,
          from,
          "ready",
          `card ${cardId} cut off (${code}); running again`,
        );
      }
      // A verifier's reason goes to the card's next attempt, which otherwise would not know it.
      // That attempt starts a new conversation: in the old one, a model took its own progress memo
      // for the task and kept checking it instead of doing the fix (decisions.md "반려되거나 실패한
      // 카드는 새 대화에서 다시 시작한다", 2026-12-06).
      const ladder = yield* attempts.updateLadder(goal.goalInstanceId, cardId, (current) => ({
        ...current,
        failureStreak: current.failureStreak + 1,
        generation: current.generation + 1,
        notes: [...current.notes, ...failureNote(failure)],
      }));
      const step = failureStep(ladder, backoff);
      const now = yield* Clock.currentTimeMillis;
      yield* Match.valueTags(step, {
        Retry: () => move(goal, cardId, from, "ready", `card ${cardId} failed (${code}); retrying`),
        Backoff: ({ delay }) =>
          Effect.andThen(
            attempts.updateLadder(goal.goalInstanceId, cardId, (current) => ({
              ...current,
              notBefore: now + Duration.toMillis(delay),
              reason: CardHoldReason.cases.RetryBackoff.make({ failure }),
            })),
            move(goal, cardId, from, "ready", `card ${cardId} failed again (${code}); waiting`),
          ),
        Replan: () =>
          Effect.andThen(
            attempts.updateLadder(goal.goalInstanceId, cardId, (current) => ({
              ...current,
              reason: CardHoldReason.cases.ReplanRequested.make({ failure }),
            })),
            move(goal, cardId, from, "blocked", `card ${cardId} keeps failing (${code}); replan`),
          ),
        DeveloperDecision: () =>
          Effect.gen(function* () {
            yield* attempts.updateLadder(goal.goalInstanceId, cardId, (current) => ({
              ...current,
              reason: CardHoldReason.cases.RepeatedFailure.make({ failure }),
            }));
            const attemptNo = yield* latestAttempt(goal, cardId);
            yield* askPerson(goal, cardId, from, {
              occasion: DecisionOccasion.RetryExhausted({ attemptNo }),
              kind: DecisionKind.cases.RetryExhausted.make({ attempts: attemptNo }),
            });
          }),
      });
    });

    const squash = (goal: KanbanGoal, card: PlanStep) =>
      workspace(goal)
        .squashIntoGoal(cardRef(goal, card.id), card.title)
        .pipe(
          Effect.map((result) =>
            Match.valueTags(result, {
              Integrated: ({ commit }): Integration => Integration.Integrated({ commit }),
              AlreadyIntegrated: ({ commit }): Integration => Integration.Integrated({ commit }),
              NoChanges: (): Integration => Integration.Integrated({ commit: null }),
            }),
          ),
          Effect.catchReason(
            "CardWorktreeFailed",
            "GoalAdvanced",
            () => Effect.succeed<Integration>(Integration.GoalAdvanced()),
            (_, failure) =>
              Effect.succeed<Integration>(
                Integration.Failed({ failure: worktreeFailure(failure) }),
              ),
          ),
        );
    const sync = (goal: KanbanGoal, card: PlanStep) =>
      workspace(goal)
        .syncWithGoal(cardRef(goal, card.id))
        .pipe(
          Effect.as<Integration>(Integration.Synced()),
          Effect.catchTags({
            CardIntegrationConflict: (conflict) =>
              Effect.succeed<Integration>(Integration.Conflict({ files: conflict.files })),
            CardWorktreeFailed: (failure) =>
              Effect.succeed<Integration>(
                Integration.Failed({ failure: worktreeFailure(failure) }),
              ),
          }),
        );

    /** A card that keeps conflicting goes to a person, with the last merge left in its worktree. */
    const askAboutConflict = Effect.fnUntraced(function* (
      goal: KanbanGoal,
      card: PlanStep,
      files: readonly string[],
    ) {
      yield* attempts.updateLadder(goal.goalInstanceId, card.id, (current) => ({
        ...current,
        reason: CardHoldReason.cases.MergeConflict.make({ files }),
      }));
      const attemptNo = yield* latestAttempt(goal, card.id);
      // A person who answered sends the card on; a conflict after that is a new occasion.
      const answered = yield* decisions.count(
        DecisionScope.Card({
          sessionId: goal.sessionId,
          goalInstanceId: goal.goalInstanceId,
          cardId: card.id,
        }),
        "IntegrationConflict",
        "Answered",
      );
      yield* askPerson(goal, card.id, "verify", {
        occasion: DecisionOccasion.IntegrationConflict({ attemptNo, answered }),
        kind: DecisionKind.cases.IntegrationConflict.make({ files }),
      });
    });

    /**
     * The card's next attempt resolves the merge the sync left in its worktree; a note tells its
     * agent which files conflict. The owner commits the resolved merge when the attempt finishes.
     */
    const resolveInWorktree = Effect.fnUntraced(function* (
      goal: KanbanGoal,
      card: PlanStep,
      files: readonly string[],
    ) {
      const listed = files.join(", ");
      yield* attempts.updateLadder(goal.goalInstanceId, card.id, (current) => ({
        ...current,
        conflictRounds: current.conflictRounds + 1,
        notes: [
          ...current.notes,
          `The Goal branch changed while you worked. It is now being merged into your worktree and conflicts in ${listed}. Resolve the conflict markers in those files so that both your change and the Goal branch's are kept, then check that the card's work still holds. Do not commit or abort the merge; the owner commits it.`,
        ],
      }));
      yield* move(
        goal,
        card.id,
        "verify",
        "ready",
        `card ${card.id} conflicts with the Goal branch in ${listed}; resolving it in the card`,
      );
    });

    /** A conflicting card resolves the merge itself, until it has done so too often in a row. */
    const resolveConflict = Effect.fnUntraced(function* (
      goal: KanbanGoal,
      card: PlanStep,
      files: readonly string[],
    ) {
      const ladder = yield* attempts.ladder(goal.goalInstanceId, card.id);
      return yield* ladder.conflictRounds < conflictRoundsBeforePerson
        ? resolveInWorktree(goal, card, files)
        : askAboutConflict(goal, card, files);
    });

    const clearUnjudgedCard = (goalInstanceId: string, cardId: string) =>
      Ref.update(unjudgedCards, HashMap.remove(unjudgedCardKey(goalInstanceId, cardId)));

    const clearGoalUnjudgedCards = (goalInstanceId: string) =>
      Ref.update(
        unjudgedCards,
        HashMap.filter((entry) => entry.goalInstanceId !== goalInstanceId),
      );

    const pruneUnjudgedCards = (
      goalInstanceId: string,
      steps: readonly PlanStep[],
      ladderOf: (cardId: string) => CardLadder,
    ) =>
      Ref.modify(unjudgedCards, (found) => {
        const byId = HashMap.fromIterable(Iterable.map(steps, (step) => [step.id, step] as const));
        const next = HashMap.filter(found, (entry) =>
          entry.goalInstanceId !== goalInstanceId
            ? true
            : Option.exists(
                HashMap.get(byId, entry.cardId),
                (step) =>
                  step.status === "verify" &&
                  entry.attempt === cardCheckAttempt(step, ladderOf(step.id).generation),
              ),
        );
        const active = Arr.fromIterable(HashMap.values(next)).filter(
          (entry) => entry.goalInstanceId === goalInstanceId,
        );
        return [active, next] as const;
      });

    const recheckCards = (goalInstanceId: string, which: (failure: VerdictFailure) => boolean) => {
      const asked = (entry: UnjudgedCard) =>
        entry.goalInstanceId === goalInstanceId && which(entry.failure);
      return Ref.modify(unjudgedCards, (found) => {
        const mine = Arr.fromIterable(HashMap.values(found)).filter(
          (entry) => entry.goalInstanceId === goalInstanceId,
        );
        return [
          {
            rechecked: Arr.countBy(mine, asked),
            left: Arr.countBy(mine, (entry) => !asked(entry)),
          },
          HashMap.filter(found, (entry) => !asked(entry)),
        ] as const;
      });
    };

    const recordUnjudgedCard = Effect.fnUntraced(function* (goal: KanbanGoal, entry: UnjudgedCard) {
      const steps = (yield* workflows.get(goal.sessionId)).plan?.steps ?? [];
      const step = steps.find((candidate) => candidate.id === entry.cardId);
      if (step === undefined || step.status !== "verify") return;
      const ladder = yield* attempts.ladder(goal.goalInstanceId, entry.cardId);
      if (cardCheckAttempt(step, ladder.generation) !== entry.attempt) return;
      yield* Ref.update(
        unjudgedCards,
        HashMap.set(unjudgedCardKey(entry.goalInstanceId, entry.cardId), entry),
      );
    });

    /** Verifies a finished card and puts it on the Goal branch, syncing when the Goal moved. */
    const verifyAndIntegrate = Effect.fnUntraced(function* (
      goal: KanbanGoal,
      cardId: string,
      report: string,
    ) {
      const reportedBy = yield* latestAttempt(goal, cardId);
      /**
       * The card while it is still in verify with the work of the attempt that reported, and no
       * changed Goal holds integration. A changed Goal pauses integration at this boundary; the
       * card is verified again after the cards are classified against it. A card that ran again
       * meanwhile has other work, and the loop's next look verifies that.
       */
      const verifying = Effect.gen(function* () {
        const steps = (yield* workflows.get(goal.sessionId)).plan?.steps ?? [];
        const card = steps.find((step) => step.id === cardId);
        const held = Option.exists(yield* attempts.goal(goal.goalInstanceId), (current) =>
          holdsCard(current.hold, cardId),
        );
        return card?.status === "verify" &&
          !held &&
          dependenciesDone(steps)(card) &&
          (yield* latestAttempt(goal, cardId)) === reportedBy
          ? card
          : undefined;
      });
      /** Moves an integrated card to done, cleans up its worktree and clears its failure streak. */
      const completeIntegration = Effect.fnUntraced(function* (
        commit: string | null,
        evidence: readonly string[],
      ) {
        yield* Effect.when(
          workspace(goal).cleanup(cardRef(goal, cardId), WorktreeDisposition.Done()),
          move(
            goal,
            cardId,
            "verify",
            "done",
            `card ${cardId} integrated${commit === null ? " (no changes)" : ` as ${commit}`}; evidence: ${evidence.join("; ")}`,
          ),
        );
        yield* attempts.updateLadder(goal.goalInstanceId, cardId, (current) => ({
          ...current,
          failureStreak: 0,
          conflictRounds: 0,
          reason: null,
          commitSha: commit ?? current.commitSha,
        }));
        yield* clearUnjudgedCard(goal.goalInstanceId, cardId);
        return true;
      });
      /** Puts a verified card on the Goal branch. True once the card ends; false asks for another round. */
      const integrate = Effect.fnUntraced(function* (card: PlanStep, evidence: readonly string[]) {
        const squashed = yield* squash(goal, card);
        return yield* Match.valueTags(squashed, {
          Integrated: ({ commit }) => completeIntegration(commit, evidence),
          Synced: () => Effect.succeed(false),
          GoalAdvanced: () => Effect.succeed(false),
          Conflict: ({ files }) =>
            Effect.andThen(
              clearUnjudgedCard(goal.goalInstanceId, cardId),
              Effect.as(resolveConflict(goal, card, files), true),
            ),
          Failed: ({ failure }) =>
            Effect.andThen(
              clearUnjudgedCard(goal.goalInstanceId, cardId),
              Effect.as(failCard(goal, cardId, "verify", failure), true),
            ),
        });
      });
      const finishFailure = Effect.fnUntraced(function* (failure: VerdictFailure) {
        yield* clearUnjudgedCard(goal.goalInstanceId, cardId);
        yield* failCard(
          goal,
          cardId,
          "verify",
          CardFailure.cases.Verification.make({ verdict: failure }),
        );
        return VerifyRound.Done();
      });
      const holdUnjudgedCard = Effect.fnUntraced(function* (
        card: PlanStep,
        failure: VerdictFailure,
      ) {
        const ladder = yield* attempts.ladder(goal.goalInstanceId, cardId);
        yield* Effect.logWarning("Card check ended without a verdict").pipe(
          Effect.annotateLogs({
            goalInstanceId: goal.goalInstanceId,
            cardId,
            failure: failure._tag,
          }),
        );
        const entry: UnjudgedCard = {
          goalInstanceId: goal.goalInstanceId,
          cardId,
          attempt: cardCheckAttempt(card, ladder.generation),
          failure,
        };
        yield* recordUnjudgedCard(goal, entry);
        return VerifyRound.Unjudged({ entry });
      });
      /** Syncs with the Goal branch and verifies the card once. */
      const verifyIn = Effect.fnUntraced(function* (card: PlanStep, worktree: CardWorktree) {
        const synced = yield* sync(goal, card);
        if (!Predicate.isTagged(synced, "Synced"))
          return yield* Match.valueTags(synced, {
            Conflict: ({ files }) =>
              Effect.andThen(
                clearUnjudgedCard(goal.goalInstanceId, cardId),
                Effect.as(resolveConflict(goal, card, files), VerifyRound.Done()),
              ),
            Failed: ({ failure }) =>
              Effect.andThen(
                clearUnjudgedCard(goal.goalInstanceId, cardId),
                Effect.as(failCard(goal, cardId, "verify", failure), VerifyRound.Done()),
              ),
            Synced: () => Effect.succeed(VerifyRound.Done()),
            Integrated: () => Effect.succeed(VerifyRound.Done()),
            GoalAdvanced: () => Effect.succeed(VerifyRound.Done()),
          });
        const current = yield* verifying;
        if (current === undefined) return VerifyRound.Done();
        const verdict = yield* verifier.verify({
          sessionId: goal.sessionId,
          projectId: goal.projectId,
          goalInstanceId: goal.goalInstanceId,
          card: current,
          worktree,
          report,
        });
        yield* workspace(goal)
          .cleanAfterVerify(cardRef(goal, cardId))
          .pipe(Effect.catch(logFailure("Card worktree was not cleaned after verification")));
        // A card amended or held while it was verified: the verdict is about work that no longer
        // counts, so nothing joins the Goal branch on it.
        const stillVerifying = yield* verifying;
        if (stillVerifying === undefined) return VerifyRound.Done();
        return yield* Match.valueTags(verdict, {
          Failed: ({ failure }) =>
            verdictUnjudged(failure)
              ? holdUnjudgedCard(stillVerifying, failure)
              : finishFailure(failure),
          Passed: ({ evidence }) =>
            Effect.map(integrate(stillVerifying, evidence), (done) =>
              done ? VerifyRound.Done() : VerifyRound.RetrySync(),
            ),
        });
      });
      /** One round; finishes once the card moves on, holds unjudged, or leaves verify. */
      const round = Effect.flatMap(verifying, (card) =>
        card === undefined
          ? Effect.succeed(VerifyRound.Done())
          : // A card whose worktree is gone is not verified anywhere else; it fails, and its next
            // attempt leases the worktree again.
            workspace(goal)
              .present(cardRef(goal, cardId))
              .pipe(
                Effect.matchEffect({
                  onFailure: (failure) =>
                    Effect.andThen(
                      clearUnjudgedCard(goal.goalInstanceId, cardId),
                      Effect.as(
                        failCard(goal, cardId, "verify", worktreeFailure(failure)),
                        VerifyRound.Done(),
                      ),
                    ),
                  onSuccess: (worktree) => verifyIn(card, worktree),
                }),
              ),
      );
      // Each round verifies the card as it now is; a sync with a moved Goal branch needs another.
      const outcome = yield* round.pipe(
        Effect.repeat({ until: (result) => !VerifyRound.$is("RetrySync")(result), times: 2 }),
      );
      if (VerifyRound.$is("RetrySync")(outcome)) {
        yield* clearUnjudgedCard(goal.goalInstanceId, cardId);
        yield* failCard(goal, cardId, "verify", CardFailure.cases.GoalBranchKeptMoving.make({}));
      }
      return VerifyRound.$is("Unjudged")(outcome) ? Option.some(outcome.entry) : Option.none();
    });

    /** Runs a card's verification and integration once, beside the loop. */
    const startIntegration = Effect.fnUntraced(function* (
      goal: KanbanGoal,
      cardId: string,
      report: string,
    ) {
      const key = `${goal.goalInstanceId}:${cardId}`;
      if (yield* FiberMap.has(integrations, key)) return;
      const fiber = yield* FiberMap.run(
        integrations,
        key,
        verifyAndIntegrate(goal, cardId, report).pipe(
          // The card stays in verify. A failure that outlasts the retries stops the board, and the
          // look after a restart starts the integration again.
          health.supervise(goal, "Kanban card integration stopped", { cardId }),
        ),
        { onlyIfMissing: true },
      );
      yield* Fiber.await(fiber).pipe(
        Effect.flatMap((exit) =>
          Exit.isSuccess(exit) &&
          LoopStep.$is("Continued")(exit.value) &&
          Option.isSome(exit.value.value)
            ? events.publishSession(goal.sessionId, "run-state")
            : Effect.void,
        ),
        Effect.ensuring(PubSub.publish(pokes, goal.goalInstanceId)),
        Effect.forkIn(orchestratorScope),
      );
    });

    /** Takes up one recorded outcome. */
    const takeUp = Effect.fnUntraced(function* (
      goal: KanbanGoal,
      state: WorkflowState,
      attempt: CardAttempt,
      outcome: CardAttemptOutcome,
    ) {
      const card = stepOf(state, attempt.cardId);
      return yield* Match.valueTags(outcome, {
        Superseded: () => Effect.succeed(true),
        // Whoever stopped the attempt already moved the card. A card taken off the board keeps
        // its work on the card branch.
        Stopped: () =>
          Effect.as(
            Option.isNone(card)
              ? workspace(goal).cleanup(
                  cardRef(goal, attempt.cardId),
                  WorktreeDisposition.Cancelled(),
                )
              : Effect.void,
            true,
          ),
        Failed: ({ failure }) =>
          Effect.as(failCard(goal, attempt.cardId, "in_progress", failure), true),
        // No failure penalty: the streak, generation and worktree stay; the planner is woken.
        Yielded: ({ reason }) =>
          Effect.as(
            Effect.andThen(
              attempts.updateLadder(goal.goalInstanceId, attempt.cardId, (current) => ({
                ...current,
                reason: CardHoldReason.cases.Yielded.make({ reason }),
              })),
              move(
                goal,
                attempt.cardId,
                "in_progress",
                "blocked",
                `card ${attempt.cardId} yielded (${reason._tag})`,
              ),
            ),
            true,
          ),
        // The card goes back to waiting, and starts again once its dependencies are done.
        DependenciesUnmet: () =>
          Effect.as(
            move(
              goal,
              attempt.cardId,
              "in_progress",
              "ready",
              `card ${attempt.cardId} waits for its dependencies; their work in verify is not there to start on`,
            ),
            true,
          ),
        // Work done against an earlier Goal waits until the cards are classified against it.
        Completed: ({ report }) =>
          holdsCard(goal.hold, attempt.cardId)
            ? Effect.succeed(false)
            : Effect.gen(function* () {
                const moved = yield* move(
                  goal,
                  attempt.cardId,
                  "in_progress",
                  "verify",
                  `card ${attempt.cardId} finished`,
                );
                if (!moved) return true;
                const latestSteps = (yield* workflows.get(goal.sessionId)).plan?.steps ?? [];
                const current = latestSteps.find((step) => step.id === attempt.cardId);
                if (current !== undefined && dependenciesDone(latestSteps)(current))
                  yield* startIntegration(goal, attempt.cardId, report);
                return true;
              }),
      });
    });

    /**
     * What an answer asks beyond the card's move, which the answer already made as the user: a
     * fresh failure streak, a note for the next attempt, or a replan request.
     */
    const followAnswer = (
      goal: KanbanGoal,
      request: DeveloperDecisionRequest,
      answer: DecisionAnswer,
    ) => {
      const resume = (note: string | null) =>
        attempts.updateLadder(goal.goalInstanceId, request.cardId, (current) => ({
          ...current,
          reason: null,
          notes: note === null ? current.notes : [...current.notes, note],
        }));
      return Match.valueTags(answer, {
        RetryExhausted: ({ choice }) =>
          Match.value(choice).pipe(
            Match.when("requeue", () =>
              attempts.updateLadder(goal.goalInstanceId, request.cardId, (current) => ({
                ...current,
                failureStreak: 0,
                notBefore: null,
                reason: null,
              })),
            ),
            Match.when("stop", () => Effect.void),
            Match.exhaustive,
          ),
        IntegrationConflict: ({ choice }) => {
          // After a person's answer the card's next conflict is its own to resolve again.
          const resumeConflicted = (note: string | null) =>
            Effect.andThen(
              resume(note),
              attempts.updateLadder(goal.goalInstanceId, request.cardId, (current) => ({
                ...current,
                conflictRounds: 0,
              })),
            );
          return Match.value(choice).pipe(
            // The card is in verify again. The person's resolution is committed as the merge,
            // and the loop verifies and integrates it; markers left over go back to the card.
            Match.when("resolved", () =>
              Effect.andThen(
                resumeConflicted(null),
                workspace(goal)
                  .commitWork(
                    cardRef(goal, request.cardId),
                    "Conflicts with the Goal branch resolved by a person",
                  )
                  .pipe(
                    Effect.catchTag("CardWorktreeFailed", (failure) =>
                      failCard(goal, request.cardId, "verify", worktreeFailure(failure)),
                    ),
                  ),
              ),
            ),
            Match.when("rework", () =>
              resumeConflicted(
                "A person asked to rework this card because it conflicted with the Goal branch. If a merge of the Goal branch is still in progress in your worktree, resolve its conflicts; otherwise re-apply the card's change on the current Goal branch.",
              ),
            ),
            Match.when("stop", () => Effect.void),
            Match.exhaustive,
          );
        },
        ImpactUnclear: ({ choice }) =>
          Match.value(choice).pipe(
            Match.when("continue", () => resume(null)),
            // The orchestrator model replaces the card, as for any replan request.
            Match.when("replace", () =>
              attempts.updateLadder(goal.goalInstanceId, request.cardId, (current) => ({
                ...current,
                reason: CardHoldReason.cases.ReplanRequested.make({ failure: null }),
              })),
            ),
            Match.when("stop", () => Effect.void),
            Match.exhaustive,
          ),
        // The answer moved the card back to ready; the assignment reads the choice from the request.
        FileOverlap: () => resume(null),
        // Goal-level answers are the merge queue's to follow.
        ProtectedBranchMerge: () => Effect.void,
        MergeConflict: () => Effect.void,
        SpecCheckRejected: () => Effect.void,
        PreReleaseReview: () => Effect.void,
      });
    };

    /** Follows each answered request of the board once, before cards are assigned. */
    const followAnswers = Effect.fnUntraced(function* (goal: KanbanGoal) {
      yield* Effect.forEach(
        yield* decisions.unfollowedAnswers(goal.sessionId, goal.goalInstanceId),
        ({ request, answer }) =>
          Effect.andThen(
            followAnswer(goal, request, answer),
            attempts.markDecisionFollowed(request),
          ),
        { discard: true, concurrency: 1 },
      );
    });

    /** Turns dead-lettered attempts of the Goal into blocked cards a person or the model requeues. */
    const blockDeadLetters = Effect.fnUntraced(function* (goal: KanbanGoal) {
      const dead = yield* attempts.deadLetteredOfGoal(cardQueueName, goal.goalInstanceId);
      yield* Effect.forEach(
        dead,
        (item) =>
          Effect.when(
            attempts
              .updateLadder(goal.goalInstanceId, item.cardId, (current) => ({
                ...current,
                reason: CardHoldReason.cases.DeadLettered.make({}),
              }))
              .pipe(
                Effect.andThen(
                  move(
                    goal,
                    item.cardId,
                    "in_progress",
                    "blocked",
                    `card ${item.cardId} was dead-lettered; requeue it from the board`,
                  ),
                ),
                Effect.andThen(attempts.markHandled(item)),
              ),
            Effect.map(
              attempts.attempt(item),
              Option.exists((attempt) => !attempt.handled),
            ),
          ),
        { discard: true, concurrency: 1 },
      );
    });

    /**
     * Stops a board: its running cards and integrations stop, the board is stopped so its loop
     * ends at the next look, and its people's waits close with the cards.
     */
    const halt = Effect.fnUntraced(function* (goal: KanbanGoal, steps: readonly PlanStep[]) {
      const { goalInstanceId } = goal;
      yield* Effect.forEach(
        steps,
        (step) =>
          Effect.andThen(
            runs.stop(goalInstanceId, step.id),
            FiberMap.remove(integrations, `${goalInstanceId}:${step.id}`),
          ),
        { discard: true, concurrency: 1 },
      );
      yield* clearGoalUnjudgedCards(goalInstanceId);
      yield* attempts.stopGoal(goalInstanceId);
      yield* decisions.close(
        DecisionScope.Goal({ sessionId: goal.sessionId, goalInstanceId }),
        "card_stopped",
      );
      yield* scheduler.forget(goalInstanceId);
      yield* scheduler.clearNotices(goalInstanceId);
    });

    /**
     * A Goal changed since its cards were classified holds the cards the change may concern until
     * they are classified again. A change that concerns no card only records the new version.
     */
    const holdAssignment = Effect.fnUntraced(function* (
      goal: KanbanGoal,
      after: GoalArtifact,
      steps: readonly PlanStep[],
    ) {
      const before = yield* workflows.goalAt(goal.sessionId, goal.goalVersion);
      const cards = concernedCards(before, after, steps);
      if (cards.length === 0) {
        yield* attempts.setHold(goal.goalInstanceId, null, after.version);
        return { ...goal, goalVersion: after.version };
      }
      const hold = AssignmentHold.make({
        fromVersion: goal.goalVersion,
        toVersion: after.version,
        cards,
      });
      yield* attempts.setHold(goal.goalInstanceId, hold, goal.goalVersion);
      return { ...goal, hold };
    });

    /**
     * Whether a waiting card starts before its dependencies are done. One whose latest attempt
     * found their work not there to start on waits until they are done.
     */
    const startingEarly = Effect.fnUntraced(function* (
      goal: KanbanGoal,
      steps: readonly PlanStep[],
    ) {
      const early = startsEarly(steps);
      const unmet = yield* attempts.dependenciesUnmet(goal.goalInstanceId);
      return (step: PlanStep) =>
        goal.mode === "worktree" && early(step) && !HashSet.has(unmet, step.id);
    });

    /** The board's cards that may start now, in the order they start. */
    const assignable = Effect.fnUntraced(function* (
      goal: KanbanGoal,
      steps: readonly PlanStep[],
      ladderOf: (cardId: string) => CardLadder,
      early: (step: PlanStep) => boolean,
    ) {
      const busy = HashSet.fromIterable(
        Iterable.map(yield* attempts.pending(goal.goalInstanceId), (attempt) => attempt.cardId),
      );
      const now = yield* Clock.currentTimeMillis;
      const waiting = waitsInVerify(steps);
      const working = steps.filter(
        (step) => HashSet.has(busy, step.id) || (step.status === "verify" && !waiting(step)),
      );
      // A card a person or a restart left in_progress without an attempt continues first. A card a
      // Goal change holds waits until it is classified.
      const orphans = steps.filter(
        (step) =>
          step.status === "in_progress" &&
          !HashSet.has(busy, step.id) &&
          !holdsCard(goal.hold, step.id) &&
          !reconciling(ladderOf(step.id)),
      );
      const dependenciesInVerify = verifyDependencies(steps);
      const ready = steps.filter(
        (step) =>
          (step.status === "ready" || early(step)) &&
          !holdsCard(goal.hold, step.id) &&
          !reconciling(ladderOf(step.id)) &&
          !HashSet.has(busy, step.id) &&
          (ladderOf(step.id).notBefore ?? 0) <= now,
      );
      // A Chunk adds a planned card without copying the ones before it.
      const planned = yield* Effect.reduce(
        [...orphans, ...ready],
        (): Chunk.Chunk<PlanStep> => Chunk.empty(),
        (planned, step) => {
          const buildsOn = HashSet.fromIterable(dependenciesInVerify(step));
          // Expected files that overlap a working card wait for it, except a dependency in verify
          // whose committed work this card builds on.
          const blockedByOverlap = [working, planned].some((cards) =>
            Iterable.some(
              cards,
              (other) =>
                other.id !== step.id &&
                !HashSet.has(buildsOn, other.id) &&
                boundariesOverlap(step, other),
            ),
          );
          return blockedByOverlap
            ? Effect.succeed(planned)
            : Effect.flatMap(scheduler.crossGoalOverlap(goal, step), (overlap) =>
                Match.valueTags(overlap, {
                  None: () => Effect.succeed(Chunk.append(planned, step)),
                  // Another Goal's running card goes first; both boards hear about it.
                  Running: (running) =>
                    Effect.as(scheduler.notice(goal.goalInstanceId, step.id, running), planned),
                  Waiting: () => Effect.succeed(planned),
                  // Another Goal finished these files but has not merged: a person picks the order.
                  Unmerged: ({ otherGoalInstanceId, otherCardId, files }) =>
                    Effect.as(
                      askPerson(goal, step.id, step.status, {
                        occasion: DecisionOccasion.FileOverlap({ otherGoalInstanceId }),
                        kind: DecisionKind.cases.FileOverlap.make({
                          otherGoalInstanceId,
                          otherCardId,
                          files,
                        }),
                      }),
                      planned,
                    ),
                }),
              );
        },
      );
      return Chunk.toReadonlyArray(planned);
    });

    /**
     * Decides the cards the planner added that wait for approval, as the project's permission mode
     * says when the look happens: full approves them, ask leaves them to the user, auto has its
     * reviewer judge the ones not reviewed yet and leaves the rest to the user with the reason.
     * The cards wait in backlog meanwhile; the cards already approved keep running.
     */
    const resolveApprovals = Effect.fnUntraced(function* (goal: KanbanGoal, state: WorkflowState) {
      const waiting = (state.plan?.steps ?? []).filter(
        (step) => step.approval !== undefined && step.approval.review === undefined,
      );
      if (waiting.length === 0 || state.goal === null) return;
      const goalArtifact = state.goal;
      // The Goal's conversation says under which permission mode its cards are approved.
      const found = yield* Effect.all(
        [projects.get(goal.projectId), sessions.get(goal.sessionId)],
        { concurrency: 1 },
      ).pipe(Effect.option);
      if (Option.isNone(found)) return;
      const project = projectUnder(...found.value);
      // A card cancelled or approved since the read refuses the batch; the next look decides the rest.
      const applyApproval = (change: CardApprovalChange) =>
        workflows
          .resolveCardApproval(
            goal.sessionId,
            waiting.map((step) => step.id),
            change,
            loopAuthor(goal.goalInstanceId),
          )
          .pipe(Effect.catchTag("BoardEditRefused", () => Effect.void));
      yield* Match.value(project.permissionMode).pipe(
        Match.when("full", () => applyApproval(CardApprovalChange.Approve())),
        Match.whenOr("ask", "supervised", () => Effect.void),
        Match.when("auto", () =>
          FiberMap.run(
            approvals,
            goal.goalInstanceId,
            reviewer
              .review({ project, sessionId: goal.sessionId, goal: goalArtifact, cards: waiting })
              .pipe(
                Effect.flatMap(
                  Option.match({
                    onNone: () => applyApproval(CardApprovalChange.Approve()),
                    onSome: (review) => applyApproval(CardApprovalChange.Review({ review })),
                  }),
                ),
                Effect.andThen(PubSub.publish(pokes, goal.goalInstanceId)),
                // Undecided cards are reviewed again at the next look.
                Effect.catchCause((cause) =>
                  Effect.logWarning("Card approval review was not recorded", cause),
                ),
              ),
            { onlyIfMissing: true },
          ),
        ),
        Match.exhaustive,
      );
    });

    /**
     * One look at a board: take up outcomes, then assign what may run. It ends `idle` when no
     * attempt of the board is running and no card of it could start: its cards wait for a person,
     * the planner, a check or merge beside the loop, or another Goal, and those wake it.
     */
    const tick = Effect.fnUntraced(function* (goalInstanceId: string) {
      const found = yield* attempts.goal(goalInstanceId);
      if (Option.isNone(found) || !found.value.active) return "stopped" as const;
      const stored = found.value;
      if ((yield* workflows.goalInstanceId(stored.sessionId)) !== goalInstanceId) {
        // A new Goal took over the session; this board's items complete as Superseded and its
        // people's waits close.
        yield* clearGoalUnjudgedCards(goalInstanceId);
        yield* attempts.stopGoal(goalInstanceId);
        yield* decisions.closeSuperseded(stored.sessionId);
        yield* scheduler.forget(goalInstanceId);
        yield* scheduler.clearNotices(goalInstanceId);
        yield* janitor.cleanupEndedGoal(stored);
        return "stopped" as const;
      }
      const before = yield* workflows.get(stored.sessionId);
      if (before.plan?.status === "closed" || before.goal?.status === "failed") {
        // A closed Plan, or a Goal the user stopped, runs no card again: its running cards stop,
        // its board stops and its people's waits close with the cards.
        yield* halt(stored, before.plan?.steps ?? []);
        // Not in `halt`: a conversation being deleted halts its boards too and keeps the disk.
        yield* janitor.cleanupEndedGoal(stored);
        return "stopped" as const;
      }
      const goal: KanbanGoal =
        before.goal !== null && before.goal.version > stored.goalVersion && stored.hold === null
          ? yield* holdAssignment(stored, before.goal, before.plan?.steps ?? [])
          : stored;
      // Cards sorted for the Goal's version, with no card held: the Plan follows that version.
      yield* Effect.when(
        workflows.cardsReclassified(
          goal.sessionId,
          goal.goalVersion,
          loopAuthor(goal.goalInstanceId),
        ),
        Effect.succeed(
          goal.hold === null &&
            before.plan !== null &&
            before.plan.goalVersion !== goal.goalVersion,
        ),
      );

      yield* blockDeadLetters(goal);
      const pending = yield* attempts.pending(goalInstanceId);
      const outcomes = pending.flatMap((attempt) =>
        attempt.outcome === null ? [] : [{ attempt, outcome: attempt.outcome }],
      );
      yield* Effect.forEach(
        outcomes,
        ({ attempt, outcome }) =>
          Effect.when(attempts.markHandled(attempt), takeUp(goal, before, attempt, outcome)),
        { discard: true, concurrency: 1 },
      );

      yield* resolveApprovals(goal, before);
      const state = yield* workflows.get(goal.sessionId);
      // After reading the board: an answer is stored before it moves its card, so every card an
      // answer moved in this board is followed before it can be assigned.
      yield* followAnswers(goal);
      const steps = state.plan?.steps ?? [];
      const ladderOf = yield* attempts.ladders(goalInstanceId);
      const replanning = steps
        .filter(
          (step) =>
            step.status === "blocked" &&
            Predicate.isTagged(ladderOf(step.id).reason, "ReplanRequested"),
        )
        .map((step) => step.id);
      const requests = yield* attempts.pendingChangeRequests(goal.sessionId);
      const allDone = steps.length > 0 && steps.every((step) => step.status === "done");
      const standings = outcomeStandings({
        outcomes: state.goal?.outcomes ?? [],
        steps,
        latest: yield* ledger.latest(goalInstanceId),
      });
      // The Goal is reached when every card is done and the verifier judged every outcome met.
      const reached =
        allDone && standings.every((standing) => OutcomeStatus.guards.Met(standing.status));
      // An outcome has no card (a new one, or the Plan missed it) or its done cards were judged not
      // met: the model adds cards.
      const outcomesOpen = standings.some(
        (standing) =>
          OutcomeStatus.guards.Unplanned(standing.status) ||
          OutcomeStatus.guards.NotMet(standing.status),
      );

      // Cards in verify that no integration is working on (after a restart, or a person moved
      // them there) are verified again, unless their last check ended without a verdict and waits
      // for a recheck. A held Goal verifies none until its cards are classified: the integration
      // would end at once and wake the board for another look, over and over.
      const activeUnjudgedCards = yield* pruneUnjudgedCards(goalInstanceId, steps, ladderOf);
      const unjudgedCardIds = HashSet.fromIterable(
        Iterable.map(activeUnjudgedCards, (entry) => entry.cardId),
      );
      const readyToVerify = steps.filter(
        (step) =>
          !holdsCard(goal.hold, step.id) &&
          !HashSet.has(unjudgedCardIds, step.id) &&
          step.status === "verify" &&
          dependenciesDone(steps)(step),
      );
      yield* Effect.forEach(
        readyToVerify,
        (step) =>
          Effect.gen(function* () {
            if (yield* FiberMap.has(integrations, `${goalInstanceId}:${step.id}`)) return;
            yield* startIntegration(goal, step.id, yield* latestReport(goal, step.id));
          }),
        { discard: true, concurrency: 1 },
      );

      const executing = state.phase === "running" && state.plan?.status === "executing";
      // A paused Goal starts no card; the cards it runs finish.
      const paused = state.goal?.status === "paused";
      // A Goal waiting for another Goal's merge takes no slots; its cards stay where they are.
      const waitingOn = yield* scheduler.waitingOn(goalInstanceId);
      yield* scheduler.reviewNotices(goalInstanceId);
      const early = yield* startingEarly(goal, steps);
      const planned =
        executing && !paused && waitingOn.length === 0
          ? yield* assignable(goal, steps, ladderOf, early)
          : [];
      // Every look reports the cards it could start; the scheduler picks the project's next ones.
      const granted = yield* scheduler.grant(goal, planned);
      yield* Effect.forEach(
        granted,
        (step) =>
          Effect.when(
            offer(goal, state, step),
            step.status === "in_progress"
              ? Effect.succeed(true)
              : move(goal, step.id, step.status, "in_progress", `card ${step.id} assigned`),
          ),
        { discard: true, concurrency: 1 },
      );

      // The Goal is reached: the merge queue takes it into its target branch.
      const schedule = yield* schedules.get(goalInstanceId);
      const readyToMerge = executing && goal.hold === null && reached;
      if (readyToMerge) yield* merges.offer(goal);
      // Its work delivered, or run in the project itself, the Goal and its Plan complete.
      const goalCompleted =
        readyToMerge &&
        (goal.mode === "sequential" ||
          Option.exists(schedule, (found) => mergeDelivers(found.merge)));
      yield* Effect.when(
        workflows.completeFromOutcomes(
          goal.sessionId,
          {
            goalVersion: state.goal?.version ?? -1,
            planVersion: state.plan?.version ?? -1,
            met: standings.flatMap(({ outcomeId, status }) =>
              OutcomeStatus.guards.Met(status) ? [{ outcomeId, summary: status.summary }] : [],
            ),
          },
          loopAuthor(goalInstanceId),
        ),
        Effect.succeed(goalCompleted),
      );
      yield* Effect.when(
        worktrees
          .removeGoalFolder(goal)
          .pipe(Effect.catchTag("CardWorktreeFailed", logFailure("Goal folder was not removed"))),
        Effect.succeed(goalCompleted && goal.mode === "worktree"),
      );
      // An outcome whose cards are all done is judged on the Goal's work.
      yield* Effect.when(
        merges.checkOutcomes(goal),
        Effect.succeed(executing && goal.hold === null),
      );
      yield* Effect.when(
        merges.takeUpstream(goal),
        Effect.succeed(Option.exists(schedule, (found) => found.upstreamPending)),
      );
      const notices = yield* scheduler.notices(goalInstanceId);
      // The Goal-level check counts at the Goal branch's head now; an earlier head's failure is
      // checked again at merge, after the cards added since.
      const goalCheck = yield* merges.goalCheckFailure(
        goal,
        Option.getOrNull(Option.map(schedule, (found) => found.merge)),
      );
      const unjudged = yield* merges.unjudged(goalInstanceId);
      const reconcilingAnswers = (yield* questions.reconcilingAnswers(goalInstanceId)).map(
        (answer) => `${answer.questionId}=${answer.choiceId}`,
      );
      const raised = {
        goal_changed: goal.hold !== null,
        replan_requested: replanning.length > 0,
        change_requested: requests > 0,
        outcomes_open: executing && outcomesOpen,
        file_overlap: notices.length > 0,
        goal_unverified: Option.exists(goalCheck, VerdictFailure.guards.Rejected),
        checks_unjudged:
          activeUnjudgedCards.length > 0 ||
          unjudged.length > 0 ||
          Option.exists(goalCheck, (failure) => !VerdictFailure.guards.Rejected(failure)),
        upstream_regressed: steps.some(
          (step) =>
            step.status === "done" &&
            Predicate.isTagged(ladderOf(step.id).reason, "UpstreamRegressed"),
        ),
        card_yielded: steps.some(
          (step) =>
            step.status === "blocked" && Predicate.isTagged(ladderOf(step.id).reason, "Yielded"),
        ),
        question_answered: reconcilingAnswers.length > 0,
      } as const satisfies Record<KanbanAttentionReason, boolean>;
      // A paused Goal wakes no planner; the model hears about the board once it resumes.
      const reasons = paused
        ? []
        : KanbanAttentionReason.literals.filter((reason) => raised[reason]);
      const met = Arr.countBy(standings, (standing) => OutcomeStatus.guards.Met(standing.status));
      // A newly met outcome is progress: the planner rounds count again from zero.
      const counted =
        met > goal.planner.met
          ? { rounds: 0, met }
          : { rounds: goal.planner.rounds, met: goal.planner.met };

      // The model hears about a situation once; a later look finding the same one stays quiet.
      // The Goal's row keeps the situation, so a restarted owner stays quiet about it too.
      const unjudgedSummary = [
        ...activeUnjudgedCards.map(
          (entry) => `card:${entry.cardId}:${verdictNeedsUser(entry.failure) ? "user" : "retry"}`,
        ),
        ...unjudged.map(
          (entry) =>
            `outcome:${entry.outcomeId}:${verdictNeedsUser(entry.failure) ? "user" : "retry"}`,
        ),
        ...goalCheck.pipe(
          Option.filter((failure) => !VerdictFailure.guards.Rejected(failure)),
          Option.map((failure) => `goal:${verdictNeedsUser(failure) ? "user" : "retry"}`),
          Option.toArray,
        ),
      ].join(",");
      const baseSituation = [
        reasons.join(","),
        goal.hold?.toVersion ?? "",
        replanning.join(","),
        requests,
        notices.join(","),
        reconcilingAnswers.join(","),
      ].join("|");
      const situation =
        unjudgedSummary === "" ? baseSituation : `${baseSituation}|${unjudgedSummary}`;
      const changed = goal.planner.situation !== situation;
      const announcing = reasons.length > 0 && changed;
      const round = announcing && reasons.some((reason) => plannerRoundReasons.includes(reason));
      const planner = {
        ...(round ? { rounds: counted.rounds + 1, met } : counted),
        situation,
      };
      // Past the limit the loop's own reasons wait for the user; theirs still wake the planner.
      const told = plannerStalled(planner)
        ? reasons.filter((reason) => !plannerRoundReasons.includes(reason))
        : reasons;
      // A changed situation replaces the call that waits for the model with what the board needs
      // now; with nothing to tell, no call waits.
      yield* Effect.when(
        attempts.recordPlanner(goal, planner, changed ? Option.some(told) : Option.none()),
        Effect.succeed(
          changed || planner.rounds !== goal.planner.rounds || planner.met !== goal.planner.met,
        ),
      );
      // The call is stored: the conversation is woken to take it up.
      if (announcing && told.length > 0)
        yield* PubSub.publish(attention, {
          sessionId: goal.sessionId,
          goalInstanceId,
          reasons: told,
        });
      // The board shows that it stopped waking the planner.
      yield* Effect.when(
        events.publishSession(goal.sessionId, "run-state"),
        Effect.succeed(plannerStalled(planner) !== plannerStalled(goal.planner)),
      );
      // A card that waits only for a free slot, a working card or its retry delay starts without
      // anyone waking the board, so the board keeps looking for it.
      const startable =
        executing &&
        !paused &&
        waitingOn.length === 0 &&
        steps.some(
          (step) =>
            (step.status === "ready" || step.status === "in_progress" || early(step)) &&
            cardWaitsForNobody(step) &&
            !holdsCard(goal.hold, step.id),
        );
      return startable || pending.some((attempt) => attempt.outcome === null)
        ? ("running" as const)
        : ("idle" as const);
    });

    /**
     * The board's loop: a look after every recorded outcome, poke, change to the board's
     * conversation, or poll interval; an idle board's interval is `idlePollInterval`. A look that
     * fails is retried with backoff (`loopRetrySchedule`); the board and records are unchanged by
     * it. When the retries run out or a defect happens, here or in an integration or merge step
     * beside the loop, the loop stops and the board shows why until a person restarts it.
     */
    const loop = (board: BoardRef) =>
      Effect.scoped(
        Effect.gen(function* () {
          const { goalInstanceId } = board;
          const wakeups = yield* PubSub.subscribe(pokes);
          yield* attempts.recordedOutcomes(goalInstanceId).pipe(
            Stream.runForEach(() => PubSub.publish(pokes, goalInstanceId)),
            Effect.forkScoped,
          );
          // A person or the model changed the conversation's Goal, Plan, cards or decisions.
          yield* Stream.unwrap(events.sessionStream(board.sessionId)).pipe(
            Stream.filter((frame) => frame.event === "changed" && frame.data.topic === "run-state"),
            Stream.runForEach(() => PubSub.publish(pokes, goalInstanceId)),
            Effect.forkScoped,
          );
          /** One look, then a wait for the next reason to look; true once the loop stops. */
          const look = Effect.gen(function* () {
            if (loopStopped(yield* health.get(goalInstanceId))) return true;
            const step = yield* looking
              .withPermits(1)(tick(goalInstanceId))
              .pipe(health.supervise(board, "Kanban board look failed", {}));
            const found = Match.valueTags(step, {
              Stopped: () => "stopped" as const,
              Continued: ({ value }) => value,
            });
            // Pokes that queued up meanwhile all come before the next look: it covers them all.
            yield* Effect.when(
              PubSub.takeAll(wakeups).pipe(
                Effect.repeat({ until: (woken) => woken.includes(goalInstanceId) }),
                Effect.timeoutOption(found === "idle" ? idlePollInterval : pollInterval),
              ),
              Effect.succeed(found !== "stopped"),
            );
            return found === "stopped";
          });
          yield* look.pipe(Effect.repeat({ until: (stopped) => stopped }));
        }),
      );

    const run = (board: BoardRef) =>
      FiberMap.run(loops, board.goalInstanceId, loop(board), { onlyIfMissing: true });

    /**
     * Offers attempts whose workflow never started, with the notes the card holds; a started one
     * is not offered again. The notes stay for the card's next attempt.
     */
    const recover = Effect.fnUntraced(function* (goal: KanbanGoal) {
      yield* Effect.forEach(
        (yield* attempts.pending(goal.goalInstanceId)).filter(
          (attempt) => attempt.outcome === null,
        ),
        Effect.fnUntraced(function* (attempt) {
          const { notes } = yield* attempts.ladder(attempt.goalInstanceId, attempt.cardId);
          yield* start({
            sessionId: attempt.sessionId,
            goalInstanceId: attempt.goalInstanceId,
            cardId: attempt.cardId,
            attemptNo: attempt.attemptNo,
            goalVersion: attempt.goalVersion,
            planVersion: attempt.planVersion,
            notes,
          });
        }),
        { discard: true, concurrency: 1 },
      );
    });

    // Each board recovers in its own loop: one that cannot stops that board, not the owner, which
    // otherwise failed to start and every request with it.
    yield* Effect.forEach(
      yield* attempts.activeGoals,
      (goal) =>
        FiberMap.run(
          loops,
          goal.goalInstanceId,
          recover(goal).pipe(
            health.supervise(goal, "Kanban attempt recovery failed", {}),
            Effect.andThen(loop(goal)),
          ),
          { onlyIfMissing: true },
        ),
      { discard: true, concurrency: 1 },
    );

    return {
      /**
       * Runs the session's current Goal as a kanban board. The Plan must be executing. A project
       * that cannot have worktrees runs its cards one at a time in the project itself.
       */
      start: Effect.fn("KanbanOrchestrator.start")(function* (sessionId: string) {
        const goalInstanceId = yield* workflows.goalInstanceId(sessionId);
        const state = yield* workflows.get(sessionId);
        if (goalInstanceId === null || state.goal === null)
          return yield* KanbanStartRefused.make({ reason: "goal_missing" });
        if (state.phase !== "running" || state.plan?.status !== "executing")
          return yield* KanbanStartRefused.make({ reason: "plan_not_executing" });
        const session = yield* sessions.get(sessionId);
        // The Goal runs for its conversation's folder: the project's, or the worktree of the
        // project's repository the conversation was started in. Its branch starts at that
        // folder's HEAD and merges into the branch checked out there.
        const project = yield* sessions.projectForRun(
          yield* projects.get(session.projectId),
          session,
        );
        // A Goal whose spec Overlay is still a draft runs no board until the spec is approved.
        const overlay = yield* wiki.activeOverlay(project.id, goalInstanceId);
        if (Option.exists(overlay, ({ status }) => status === "draft"))
          return yield* KanbanStartRefused.make({ reason: "spec_not_approved" });
        const mode = yield* worktrees
          .prepareGoal({ projectRoot: project.root, goalInstanceId })
          .pipe(
            Effect.as("worktree" as const),
            Effect.catchReason(
              "CardWorktreeFailed",
              "SequentialRequired",
              () => Effect.succeed("sequential" as const),
              () => Effect.fail(KanbanStartRefused.make({ reason: "worktree_unavailable" })),
            ),
          );
        // The Goal merges into the branch the user had checked out when its board started.
        const targetBranch =
          mode === "worktree"
            ? Option.getOrNull(
                yield* worktrees
                  .currentBranch(project.root)
                  .pipe(
                    Effect.catchTag("CardWorktreeFailed", () =>
                      Effect.succeed(Option.none<string>()),
                    ),
                  ),
              )
            : null;
        yield* schedules.register({ goalInstanceId, targetBranch });
        yield* attempts.registerGoal({
          goalInstanceId,
          projectRoot: project.root,
          mode,
          goalVersion: state.goal.version,
        });
        yield* run({ sessionId, goalInstanceId });
        // A board already running looks now instead of at its next interval.
        yield* PubSub.publish(pokes, goalInstanceId);
        return { goalInstanceId, mode };
      }),

      /** Runs a board's loop again after it stopped on exhausted retries or a defect. */
      restart: (board: BoardRef) => Effect.andThen(health.restart(board), run(board)),

      /** Wakes a board's loop now, after a change the loop should see. */
      poke: (goalInstanceId: string) => PubSub.publish(pokes, goalInstanceId),

      /**
       * The user spoke to the planner: the board counts its planner rounds again from zero and
       * tells the planner what it held back, if the board had stopped waking it.
       */
      resumePlanner: Effect.fn("KanbanOrchestrator.resumePlanner")(function* (sessionId: string) {
        const goalInstanceId = yield* workflows.goalInstanceId(sessionId);
        if (goalInstanceId === null) return;
        // Between looks: a look in progress read the stalled rounds and would record the situation
        // as told again after this cleared it, so the next look would stay quiet.
        const reset = yield* looking.withPermits(1)(
          Effect.gen(function* () {
            const found = yield* attempts.goal(goalInstanceId);
            if (Option.isNone(found) || !found.value.active || found.value.planner.rounds === 0)
              return false;
            yield* attempts.recordPlanner(
              found.value,
              { ...found.value.planner, rounds: 0, situation: null },
              Option.none(),
            );
            return true;
          }),
        );
        if (!reset) return;
        yield* events.publishSession(sessionId, "run-state");
        yield* PubSub.publish(pokes, goalInstanceId);
      }),

      /**
       * A planner run told about the board's replan requests ended: a card it left blocked waits
       * for the user, and the board says so. The planner is not woken for it again until the user
       * speaks.
       */
      replanUnanswered: Effect.fn("KanbanOrchestrator.replanUnanswered")(function* (
        sessionId: string,
      ) {
        const goalInstanceId = yield* workflows.goalInstanceId(sessionId);
        if (goalInstanceId === null) return;
        const steps = (yield* workflows.get(sessionId)).plan?.steps ?? [];
        const ladderOf = yield* attempts.ladders(goalInstanceId);
        const left = steps.filter((step) => {
          const { reason } = ladderOf(step.id);
          return (
            step.status === "blocked" &&
            Predicate.isTagged(reason, "ReplanRequested") &&
            reason.awaitingUser !== true
          );
        });
        yield* Effect.forEach(
          left,
          (step) =>
            attempts.updateLadder(goalInstanceId, step.id, (current) => ({
              ...current,
              reason: Predicate.isTagged(current.reason, "ReplanRequested")
                ? { ...current.reason, awaitingUser: true }
                : current.reason,
            })),
          { discard: true, concurrency: 1 },
        );
        yield* Effect.when(
          events.publishSession(sessionId, "run-state"),
          Effect.succeed(left.length > 0),
        );
      }),

      /** The board's cards whose last verification ended without a verdict, and why. */
      unjudgedCards: (goalInstanceId: string) =>
        Effect.map(Ref.get(unjudgedCards), (found) =>
          Arr.fromIterable(HashMap.values(found)).flatMap((entry) =>
            entry.goalInstanceId === goalInstanceId
              ? [{ cardId: entry.cardId, failure: entry.failure }]
              : [],
          ),
        ),

      /** The board's outcomes whose last check ended without a verdict, and why. */
      unjudgedOutcomes: (goalInstanceId: string) => merges.unjudged(goalInstanceId),

      /**
       * Why the board's Goal-level check failed at the Goal branch's head now; none when it did
       * not, or failed at an earlier head that the merge checks again.
       */
      goalCheckFailure: merges.goalCheckFailure,

      /**
       * Asks again for the board's checks that ended without a verdict and that `which` picks
       * (card checks, outcome checks and the Goal-level check); the board looks now and starts
       * them. How many it asked again for, and how many it left.
       */
      recheck: Effect.fn("KanbanOrchestrator.recheck")(function* (
        goal: KanbanGoal,
        which: (failure: VerdictFailure) => boolean,
      ) {
        const cardsAsked = yield* recheckCards(goal.goalInstanceId, which);
        const mergesAsked = yield* merges.recheck(goal, which);
        const asked = {
          rechecked: cardsAsked.rechecked + mergesAsked.rechecked,
          left: cardsAsked.left + mergesAsked.left,
        };
        if (cardsAsked.rechecked > 0) yield* events.publishSession(goal.sessionId, "run-state");
        if (asked.rechecked > 0) yield* PubSub.publish(pokes, goal.goalInstanceId);
        return asked;
      }),

      /**
       * The user asks again for every check of the session's board that ended without a verdict,
       * once they changed what kept it from one, such as the verifier's model or account.
       */
      recheckChecks: Effect.fn("KanbanOrchestrator.recheckChecks")(function* (sessionId: string) {
        const goalInstanceId = yield* workflows.goalInstanceId(sessionId);
        if (goalInstanceId === null) return;
        const goal = yield* attempts.goal(goalInstanceId);
        if (Option.isNone(goal)) return;
        const cardsAsked = yield* recheckCards(goalInstanceId, () => true);
        yield* merges.recheck(goal.value, () => true);
        if (cardsAsked.rechecked > 0) yield* events.publishSession(sessionId, "run-state");
        yield* PubSub.publish(pokes, goalInstanceId);
      }),

      /** Why boards need the orchestrator model, as their loops find out. */
      attention: Stream.fromPubSub(attention),

      /** Stops a card's running attempt; its delivery completes as Stopped. */
      stopAttempt: (goalInstanceId: string, cardId: string) => runs.stop(goalInstanceId, cardId),

      /** Runs a change of the board while no look runs, so none starts a card in the middle of it. */
      betweenLooks: looking.withPermits(1),

      /**
       * Puts the in_progress cards of the conversation's boards back to ready and stops their
       * agents, as the user's stop of the chat asks. Their deliveries end as Stopped, so no
       * failure is counted. Verifications go on. No look runs meanwhile.
       */
      stopCards: Effect.fn("KanbanOrchestrator.stopCards")(function* (sessionId: string) {
        const goals = yield* attempts.activeGoalsOfSession(sessionId);
        const steps = (yield* workflows.get(sessionId)).plan?.steps ?? [];
        yield* Effect.forEach(
          goals,
          (goal) =>
            Effect.forEach(
              steps.filter((step) => step.status === "in_progress"),
              (step) =>
                move(
                  goal,
                  step.id,
                  "in_progress",
                  "ready",
                  `card ${step.id} stopped by the user's stop`,
                ).pipe(Effect.andThen(runs.stop(goal.goalInstanceId, step.id))),
              { discard: true, concurrency: 1 },
            ),
          { discard: true, concurrency: 1 },
        );
      }, looking.withPermits(1)),

      /**
       * Stops the conversation's running boards before it is deleted, as a closed Plan stops them.
       * No look runs meanwhile, so none starts a card after its board stopped.
       */
      stopSession: Effect.fn("KanbanOrchestrator.stopSession")(function* (sessionId: string) {
        const goals = yield* attempts.activeGoalsOfSession(sessionId);
        const steps = (yield* workflows.get(sessionId)).plan?.steps ?? [];
        yield* Effect.forEach(goals, (goal) => halt(goal, steps), {
          discard: true,
          concurrency: 1,
        });
      }, looking.withPermits(1)),

      /**
       * Puts a blocked card whose attempt was dead-lettered back on the queue: the same item with
       * a fresh delivery, continuing in the card's worktree.
       */
      requeue: Effect.fn("KanbanOrchestrator.requeue")(function* (
        sessionId: string,
        cardId: string,
        author: BoardAuthor,
      ) {
        const goalInstanceId = yield* workflows.goalInstanceId(sessionId);
        if (goalInstanceId === null) return false;
        const dead = yield* attempts.lastDeadLetteredOfCard(cardQueueName, goalInstanceId, cardId);
        if (Option.isNone(dead)) return false;
        const item = dead.value;
        yield* attempts.updateLadder(item.goalInstanceId, cardId, (current) => ({
          ...current,
          reason: null,
        }));
        yield* attempts.reopen(item);
        yield* workflows.transitionCard(
          sessionId,
          { cardId, from: "blocked", to: "ready", detail: `card ${cardId} requeued` },
          author,
        );
        yield* workflows.transitionCard(
          sessionId,
          { cardId, from: "ready", to: "in_progress", detail: `card ${cardId} continues` },
          author,
        );
        yield* items.requeue(cardQueueName, item.itemId);
        yield* PubSub.publish(pokes, item.goalInstanceId);
        return true;
      }, looking.withPermits(1)),
    };
  });

/** The kanban Goal orchestrator loops of this owner. */
export class KanbanOrchestrator extends Context.Service<
  KanbanOrchestrator,
  Effect.Success<ReturnType<typeof make>>
>()("memory-agent/kanban/orchestrator/KanbanOrchestrator") {
  static readonly layer = (options: KanbanOrchestratorOptions = {}) =>
    Layer.effect(KanbanOrchestrator, make(options)).pipe(
      Layer.provide([Wiki.layer, GoalQuestions.layer]),
    );
}
