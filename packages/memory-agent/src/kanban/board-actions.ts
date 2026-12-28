import {
  Array as EffectArray,
  Clock,
  Context,
  DateTime,
  Effect,
  HashSet,
  Iterable,
  Layer,
  Match,
  Option,
  Predicate,
  Schema,
} from "effect";
import { optionalProperty } from "../optional-property.ts";
import {
  BoardEdit,
  BoardEditRefused,
  BoardEditResult,
  CardApprovalChange,
  CardDraft,
  CardPatch,
  UserChange,
  cardTransitions,
  type BoardIntent,
} from "../workflow/board-edit.ts";
import { BoardAuthor, CardStatus } from "../workflow/card.ts";
import { Workflows, type PlanStep } from "../workflow/workflow.ts";
import { boardOps } from "./board-ops.ts";
import { CardAttempts, plannerStalled, type KanbanGoal } from "./card-attempts.ts";
import { CardHoldReason, VerdictFailure, verdictNeedsUser } from "./failures.ts";
import {
  DecisionScope,
  DecisionKind,
  DecisionOccasion,
  DeveloperDecisions,
  type DecisionCloseReason,
} from "./developer-decision.ts";
import { boardAllHeld } from "./all-held.ts";
import { KanbanOrchestrator } from "./orchestrator.ts";
import {
  cardBranchName,
  cardWorkspace,
  CardWorktrees,
  GoalRetarget,
  WorktreeDisposition,
} from "./worktree.ts";
import { Sessions } from "../sessions/sessions.ts";
import { GoalMergeState, GoalSchedules } from "./goal-schedules.ts";
import { GoalQuestions } from "../questions/questions.ts";
import {
  QuestionAnswerRefused,
  QuestionNotFound,
  type QuestionAnswer,
} from "../questions/contracts.ts";
import { suggestedGoalOf } from "../questions/markdown.ts";
import { ProjectScheduler } from "./scheduler.ts";
import { BoardHealth } from "./board-health.ts";
import type {
  CardFolderView,
  KanbanBoardView,
  KanbanCardView,
  KanbanScheduleView,
} from "./contracts.ts";

export type {
  CardFolderView,
  KanbanBoardView,
  KanbanCardView,
  KanbanGoalOption,
  KanbanScheduleView,
} from "./contracts.ts";

/**
 * What the orchestrator model does on a kanban board (docs/kanban-orchestration.md "수정 권한",
 * "식별자와 Goal 변경"): split, merge, cancel and move cards, resolve users' change requests to
 * executing cards, and apply its classification of cards against a changed Goal. Every change is
 * saved with the `Orchestrator` author of the calling run. The deterministic loop picks the board
 * up from there.
 */

export class KanbanActionRefused extends Schema.TaggedError<
  KanbanActionRefused,
  { readonly brand: unique symbol }
>()("KanbanActionRefused", {
  reason: Schema.Literals([
    "not_kanban",
    "card_missing",
    "card_running",
    "request_missing",
    "request_resolved",
    "reassign_needs_edit",
    "no_goal_change",
    "card_not_blocked",
    "card_not_running",
    "reorder_across_columns",
    /** A card waiting for a person's decision stays until it is answered or cancelled. */
    "card_waiting",
    /** Other cards of the Plan depend on it; they would be left waiting for nothing. */
    "card_has_dependents",
    /** The transfer target is this Plan, another project's conversation, or has no Plan. */
    "transfer_target_invalid",
    /** The board runs its cards one at a time in the project; there is no Goal branch to move. */
    "not_worktree",
    /** The Goal's merge into its target has begun; it stays on the branch it is merging into. */
    "merge_started",
    /** The project has no branch checked out to target. */
    "detached_head",
    /** The Goal branch has commits that neither branch holds; moving it would drop them. */
    "goal_has_work",
    /** Card branches of the Goal exist, cancelled cards' included; they started from the old head. */
    "cards_started",
    /** No check of the board ended without a verdict. */
    "nothing_to_recheck",
    /** Every check without a verdict needs a person first: a verifier model, account limit or login. */
    "needs_user",
    /** The card is a part of a part of a split; splitting it again would go past depth 2. */
    "split_too_deep",
  ]),
}) {}

/** How the orchestrator resolves a user's change to an executing card. */
export const ChangeDecision = Schema.TaggedUnion({
  /** Apply it now; a running attempt stops and the card continues with the change at once. */
  Apply: {},
  /** Stop the attempt, apply the change, and reschedule the card in a fresh agent conversation. */
  Reassign: {},
  Reject: { reason: Schema.NonEmptyString },
});
export type ChangeDecision = typeof ChangeDecision.Type;

/** The orchestrator's judgement of one card against a changed Goal. */
export const GoalChangeVerdict = Schema.TaggedUnion({
  Continue: { cardId: Schema.String },
  Amend: {
    cardId: Schema.String,
    patch: CardPatch,
    note: Schema.NonEmptyString,
  },
  Stop: { cardId: Schema.String, reason: Schema.NonEmptyString },
  Replace: { cardId: Schema.String, card: CardDraft },
  NeedsDecision: { cardId: Schema.String, question: Schema.NonEmptyString },
});
export type GoalChangeVerdict = typeof GoalChangeVerdict.Type;

/** A card attempt is running or waiting in the queue while the card is in these columns. */
const running = (card: PlanStep) => card.status === "in_progress" || card.status === "verify";

/**
 * The card as a draft for another Plan: its contract travels, its dependencies and the outcomes it
 * served (ids of this Goal) do not.
 */
const draftOf = (card: PlanStep): CardDraft => ({
  title: card.title,
  description: card.description,
  dependsOn: [],
  acceptanceCriteria: card.acceptanceCriteria,
  ...optionalProperty("boundaries", card.boundaries),
  ...optionalProperty("risk", card.risk),
  ...optionalProperty("requiredEvidence", card.requiredEvidence),
  ...optionalProperty("developerDecision", card.developerDecision),
});

const describePatch = (patch: CardPatch) =>
  Object.entries(patch)
    .map(([field, value]) => `${field}: ${JSON.stringify(value)}`)
    .join("; ");

/** A merge that took the Goal's work out of its hands (병합 후); everything else is before it. */
const postMergeState = GoalMergeState.match({
  Merged: () => true,
  ManualMerge: () => true,
  PullRequestPending: () => true,
  PullRequestCreated: () => true,
  PullRequestUncertain: () => true,
  PullRequestFailed: () => true,
  Stopped: () => false,
  ResolvingConflict: () => false,
  Verifying: () => false,
  VerifyFailed: () => false,
  WaitingWorktree: () => false,
  TargetMoving: () => false,
  AwaitingDecision: () => false,
});

/** The answer to a domain question: the conversation whose Goal asked, and the choice. */
export interface QuestionAnswerInput {
  readonly sessionId: string;
  readonly questionId: string;
  readonly choiceId: string;
  readonly note?: string | undefined;
}

/** The planner's word that it reconciled answers with the cards it lists. */
export interface MarkReconciledInput {
  readonly sessionId: string;
  /** The questions it reconciled; all of the Goal's reconciling questions when absent. */
  readonly questionIds?: ReadonlyArray<string> | undefined;
  readonly reconciledCardIds: ReadonlyArray<string>;
}

const make = Effect.gen(function* () {
  const workflows = yield* Workflows;
  const ops = boardOps(workflows);
  const attempts = yield* CardAttempts;
  const orchestrator = yield* KanbanOrchestrator;
  const worktrees = yield* CardWorktrees;
  const decisions = yield* DeveloperDecisions;
  const schedules = yield* GoalSchedules;
  const scheduler = yield* ProjectScheduler;
  const sessions = yield* Sessions;
  const health = yield* BoardHealth;
  const questions = yield* GoalQuestions;
  /** Stores an answer; an answer this service built always encodes, so a SchemaError is a defect. */
  const storeAnswer = (
    projectId: string,
    goalInstanceId: string,
    questionId: string,
    answer: QuestionAnswer,
  ) =>
    questions
      .saveAnswer(projectId, goalInstanceId, questionId, answer)
      .pipe(Effect.catchTag("SchemaError", Effect.die));
  /** The Goal's questions; a stored row that does not decode is a defect. */
  const questionsOf = (projectId: string, goalInstanceId: string) =>
    questions
      .listQuestions(projectId, goalInstanceId)
      .pipe(Effect.catchTag("SchemaError", Effect.die));
  /** The project of a conversation that answers; one that is gone has no Goal to answer. */
  const projectOf = (sessionId: string) =>
    sessions.get(sessionId).pipe(
      Effect.map((session) => session.projectId),
      Effect.catchTags({
        SchemaError: Effect.die,
        SessionNotFound: () => Effect.fail(QuestionAnswerRefused.make({ reason: "goal_missing" })),
      }),
    );
  const isoNow = Effect.map(Clock.currentTimeMillis, (millis) =>
    DateTime.formatIso(DateTime.makeUnsafe(millis)),
  );

  const refuse = (reason: KanbanActionRefused["reason"]) => KanbanActionRefused.make({ reason });

  /** The Goal's schedule with the project's other kanban Goals it may wait for. */
  const scheduleView = Effect.fnUntraced(function* (goal: KanbanGoal) {
    const found = yield* schedules.get(goal.goalInstanceId);
    if (Option.isNone(found)) return null;
    const schedule = found.value;
    return {
      targetBranch: schedule.targetBranch,
      dependsOn: yield* schedules.dependenciesOf(goal.goalInstanceId),
      waitingOn: yield* scheduler.waitingOn(goal.goalInstanceId),
      // A Goal-level check that failed at an earlier head no longer stands: the merge checks the
      // Goal branch again after the cards added since.
      merge:
        Predicate.isTagged(schedule.merge, "VerifyFailed") &&
        Option.isNone(yield* orchestrator.goalCheckFailure(goal, schedule.merge))
          ? null
          : schedule.merge,
      upstreamPending: schedule.upstreamPending,
      otherGoals: yield* schedules.otherGoalsOf(goal.goalInstanceId, schedule.projectId),
    } satisfies KanbanScheduleView;
  });

  /** The board the session's current Goal instance runs, with the card the call is about. */
  const board = Effect.fnUntraced(function* (sessionId: string) {
    const goalInstanceId = yield* workflows.goalInstanceId(sessionId);
    const goal = goalInstanceId === null ? Option.none() : yield* attempts.goal(goalInstanceId);
    return yield* Effect.fromOption(Option.filter(goal, (found) => found.active)).pipe(
      Effect.mapError(() => refuse("not_kanban")),
    );
  });
  /** The board when the session's Goal runs as one; storage failures still fail. */
  const kanbanOf = (sessionId: string) =>
    board(sessionId).pipe(
      Effect.asSome,
      // `board` refuses only with `not_kanban`.
      Effect.catchTag("KanbanActionRefused", () => Effect.succeedNone),
    );
  const cardOf = Effect.fnUntraced(function* (sessionId: string, cardId: string) {
    const step = (yield* workflows.get(sessionId)).plan?.steps.find((card) => card.id === cardId);
    return yield* Effect.fromOption(Option.fromUndefinedOr(step)).pipe(
      Effect.mapError(() => refuse("card_missing")),
    );
  });
  const idle = Effect.fnUntraced(function* (sessionId: string, cardId: string) {
    const card = yield* cardOf(sessionId, cardId);
    return yield* running(card) ? Effect.fail(refuse("card_running")) : Effect.succeed(card);
  });
  /** Ends the cards' open waits for a person; closing is not an answer, so nothing moves. */
  const closeDecisions = (
    goal: KanbanGoal,
    cardIds: readonly string[],
    reason: DecisionCloseReason,
  ) =>
    Effect.forEach(
      cardIds,
      (cardId) =>
        decisions.close(
          DecisionScope.Card({
            sessionId: goal.sessionId,
            goalInstanceId: goal.goalInstanceId,
            cardId,
          }),
          reason,
        ),
      { discard: true, concurrency: 1 },
    );
  /** Takes a card that is not running off the board, keeping its earlier work on its branch. */
  const retire = Effect.fnUntraced(function* (goal: KanbanGoal, cardIds: readonly string[]) {
    yield* closeDecisions(goal, cardIds, "card_stopped");
    yield* Effect.forEach(
      cardIds,
      (cardId) =>
        cardWorkspace(worktrees, goal.mode).cleanup(
          { projectRoot: goal.projectRoot, goalInstanceId: goal.goalInstanceId, cardId },
          WorktreeDisposition.Cancelled(),
        ),
      { discard: true, concurrency: 1 },
    );
  });
  /**
   * Stops a running card's attempt and puts it where the loop continues it. The attempt's
   * delivery completes as Stopped; the card is assigned again once it has.
   */
  const interrupt = Effect.fnUntraced(function* (
    goal: KanbanGoal,
    card: PlanStep,
    to: CardStatus,
    detail: string,
    author: BoardAuthor,
  ) {
    yield* workflows.transitionCard(
      goal.sessionId,
      { cardId: card.id, from: card.status, to, detail },
      author,
    );
    yield* orchestrator.stopAttempt(goal.goalInstanceId, card.id);
  });
  const note = (goal: KanbanGoal, cardId: string, text: string, generation = 0) =>
    attempts.updateLadder(goal.goalInstanceId, cardId, (current) => ({
      ...current,
      generation: current.generation + generation,
      notes: [...current.notes, text],
    }));

  /** Applies a card change; a running card stops and continues with it. */
  const amend = Effect.fnUntraced(function* (
    goal: KanbanGoal,
    card: PlanStep,
    patch: CardPatch,
    text: string,
    author: BoardAuthor,
    fresh: boolean,
  ) {
    yield* ops.editCard(goal.sessionId, card.id, patch, author);
    yield* note(goal, card.id, text, fresh ? 1 : 0);
    yield* Effect.when(
      interrupt(
        goal,
        card,
        card.status === "verify" ? "in_progress" : "ready",
        `card ${card.id} changed: ${text}`,
        author,
      ),
      Effect.succeed(running(card)),
    );
  });

  /** A card its agent stopped with yield_card because other work must be done first. */
  const waitsForPrerequisite = (reason: CardHoldReason | null) =>
    reason !== null &&
    Predicate.isTagged(reason, "Yielded") &&
    Predicate.isTagged(reason.reason, "MissingPrerequisite");
  /**
   * Restarts a card held for a missing prerequisite: a new agent conversation (generation + 1)
   * with its failure streak kept, and a clean worktree from the Goal HEAD; the stopped worktree's
   * work stays reachable from a snapshot ref.
   */
  const restartAfterPrerequisite = Effect.fnUntraced(function* (goal: KanbanGoal, cardId: string) {
    const before = yield* attempts.ladder(goal.goalInstanceId, cardId);
    const note =
      goal.mode === "worktree"
        ? "Your prerequisite card is done. This card restarted from the Goal HEAD in a fresh worktree; earlier unfinished work did not carry over."
        : "Your prerequisite card is done. This card restarted in a new conversation; the files from the earlier attempt are still in the project.";
    yield* attempts.updateLadder(goal.goalInstanceId, cardId, (current) => ({
      ...current,
      generation: current.generation + 1,
      notBefore: null,
      reason: null,
      notes: [...current.notes, note],
    }));
    yield* cardWorkspace(worktrees, goal.mode).cleanup(
      { projectRoot: goal.projectRoot, goalInstanceId: goal.goalInstanceId, cardId },
      WorktreeDisposition.Restarted({ generation: before.generation }),
    );
  });

  /**
   * Moves a card. Moving a running card stops its attempt. A blocked or waiting card moved back
   * to ready starts a new failure streak, and counts as replanned when it was waiting for that.
   */
  const moveCard = Effect.fn("KanbanBoardActions.moveCard")(function* (
    sessionId: string,
    move: { readonly cardId: string; readonly from: CardStatus; readonly to: CardStatus },
    author: BoardAuthor,
  ) {
    const goal = yield* board(sessionId);
    const card = yield* cardOf(sessionId, move.cardId);
    const detail = `card ${move.cardId} ${move.from} -> ${move.to}`;
    const held = (yield* attempts.ladder(goal.goalInstanceId, move.cardId)).reason;
    // Moving a waiting card decides for the person; their wait ends unanswered.
    if (card.status === "developer_decision" && move.to !== "developer_decision")
      yield* closeDecisions(goal, [card.id], "orchestrator_cancelled");
    const resumed = move.to === "ready" || move.to === "backlog";
    const allowed: readonly CardStatus[] = cardTransitions[move.from];
    // Restart before the move: once the card is in backlog/ready the loop may start it in its old
    // conversation or worktree. A refused move fails in transitionCard before any restart.
    const restartsFirst =
      resumed &&
      waitsForPrerequisite(held) &&
      !running(card) &&
      card.status === move.from &&
      allowed.includes(move.to);
    if (restartsFirst) yield* restartAfterPrerequisite(goal, move.cardId);
    yield* running(card) && card.status === move.from
      ? interrupt(goal, card, move.to, detail, author)
      : workflows.transitionCard(sessionId, { ...move, detail }, author);
    if (restartsFirst) yield* Effect.void;
    else if (resumed && waitsForPrerequisite(held))
      yield* restartAfterPrerequisite(goal, move.cardId);
    else if (resumed)
      yield* attempts.updateLadder(goal.goalInstanceId, move.cardId, (current) => ({
        ...current,
        failureStreak: 0,
        notBefore: null,
        replans: current.replans + (Predicate.isTagged(current.reason, "ReplanRequested") ? 1 : 0),
        reason: null,
      }));
    yield* orchestrator.poke(goal.goalInstanceId);
  });

  return {
    /** Replaces a card that is not running with smaller cards; its dependents wait for all of them. */
    splitCard: Effect.fn("KanbanBoardActions.splitCard")(function* (
      sessionId: string,
      cardId: string,
      parts: readonly CardDraft[],
      author: BoardAuthor,
    ) {
      const goal = yield* board(sessionId);
      const card = yield* idle(sessionId, cardId);
      const splitDepth = (card.splitDepth ?? 0) + 1;
      if (splitDepth > 2) return yield* refuse("split_too_deep");
      const added = EffectArray.getSomes(
        yield* Effect.forEach(
          parts,
          (part) =>
            Effect.map(
              ops.addCard(
                sessionId,
                { ...part, dependsOn: [...card.dependsOn, ...part.dependsOn], splitDepth },
                author,
              ),
              Option.map((saved) => saved.id),
            ),
          { concurrency: 1 },
        ),
      );
      yield* ops.replaceCards(sessionId, [cardId], added, author);
      yield* retire(goal, [cardId]);
      yield* orchestrator.poke(goal.goalInstanceId);
      return { cardIds: added };
    }),

    /** Replaces cards that are not running with one card that does all of them. */
    mergeCards: Effect.fn("KanbanBoardActions.mergeCards")(function* (
      sessionId: string,
      cardIds: readonly string[],
      merged: CardDraft,
      author: BoardAuthor,
    ) {
      const goal = yield* board(sessionId);
      const cards = yield* Effect.forEach(cardIds, (cardId) => idle(sessionId, cardId), {
        concurrency: 1,
      });
      const ids = HashSet.fromIterable(cardIds);
      const dependsOn = EffectArray.dedupe([
        ...cards.flatMap((card) => card.dependsOn),
        ...merged.dependsOn,
      ]).filter((id) => !HashSet.has(ids, id));
      const saved = yield* ops.addCard(sessionId, { ...merged, dependsOn }, author);
      const added = Option.map(saved, (card) => card.id);
      yield* ops.replaceCards(sessionId, cardIds, Option.toArray(added), author);
      yield* retire(goal, cardIds);
      yield* orchestrator.poke(goal.goalInstanceId);
      return { cardId: Option.getOrNull(added) };
    }),

    /**
     * Adds one prerequisite card for cards their agents stopped with yield_card: each listed card
     * depends on it, restarts (generation + 1, failure streak kept, clean worktree) and goes to
     * backlog, so it becomes ready once the prerequisite is done.
     */
    insertPrerequisite: Effect.fn("KanbanBoardActions.insertPrerequisite")(function* (
      sessionId: string,
      card: CardDraft,
      cardIds: readonly string[],
      author: BoardAuthor,
    ) {
      const goal = yield* board(sessionId);
      const applyPrerequisite = Effect.gen(function* () {
        const yielded = yield* Effect.forEach(
          cardIds,
          (cardId) =>
            Effect.flatMap(cardOf(sessionId, cardId), (found) =>
              Effect.flatMap(attempts.ladder(goal.goalInstanceId, cardId), (ladder) =>
                found.status === "blocked" &&
                ladder.reason !== null &&
                Predicate.isTagged(ladder.reason, "Yielded")
                  ? Effect.succeed(found)
                  : Effect.fail(refuse("card_not_blocked")),
              ),
            ),
          { concurrency: 1 },
        );
        const addedId = Option.map(yield* ops.addCard(sessionId, card, author), (step) => step.id);
        yield* Effect.forEach(
          yielded,
          Effect.fnUntraced(function* (step) {
            yield* Option.match(addedId, {
              onNone: () => Effect.void,
              onSome: (id) =>
                Effect.asVoid(
                  ops.editCard(
                    sessionId,
                    step.id,
                    { dependsOn: EffectArray.dedupe([...step.dependsOn, id]) },
                    author,
                  ),
                ),
            });
            yield* restartAfterPrerequisite(goal, step.id);
            yield* workflows.transitionCard(
              sessionId,
              {
                cardId: step.id,
                from: "blocked",
                to: "backlog",
                detail: `card ${step.id} blocked -> backlog after its prerequisite was added`,
              },
              author,
            );
          }),
          { discard: true, concurrency: 1 },
        );
        return addedId;
      });
      // Hold looks until the prerequisite is wired and every yielded card is back in backlog.
      const added = yield* orchestrator.betweenLooks(applyPrerequisite);
      yield* orchestrator.poke(goal.goalInstanceId);
      return { cardId: Option.getOrNull(added) };
    }),

    /** Takes a card off the board, stopping its attempt; its work stays on the card branch. */
    cancelCard: Effect.fn("KanbanBoardActions.cancelCard")(function* (
      sessionId: string,
      cardId: string,
      author: BoardAuthor,
    ) {
      const goal = yield* board(sessionId);
      const card = yield* cardOf(sessionId, cardId);
      yield* ops.cancelCard(sessionId, cardId, author);
      yield* closeDecisions(goal, [cardId], "card_stopped");
      // A running attempt ends as Stopped and the loop then cleans up the worktree.
      yield* running(card)
        ? orchestrator.stopAttempt(goal.goalInstanceId, cardId)
        : retire(goal, [cardId]);
      yield* orchestrator.poke(goal.goalInstanceId);
    }),

    moveCard,

    /**
     * Reopens a card for a person's message to an agent that worked on it (decisions.md "t3code
     * 보드 패널(4단계)의 동작을 정한다" 1): the card's next attempt goes on in that agent's
     * conversation (`generation`) and is told the message (`note`). A running attempt stops, a
     * card in verify goes back to work, a blocked or waiting card goes back to ready with a new
     * failure streak, and a card in backlog takes the message when it runs. Gives the card's status
     * after, or none when it cannot reopen: its board does not run, the card left the Plan, or it
     * is done and its work joined the Goal.
     */
    reopenForMessage: Effect.fn("KanbanBoardActions.reopenForMessage")(function* (
      sessionId: string,
      reopen: {
        readonly goalInstanceId: string;
        readonly cardId: string;
        readonly generation: number;
        readonly note: string;
      },
      author: BoardAuthor,
    ) {
      const goal = Option.filter(
        yield* kanbanOf(sessionId),
        (found) => found.goalInstanceId === reopen.goalInstanceId,
      );
      const card = Option.filter(
        Option.fromUndefinedOr(
          (yield* workflows.get(sessionId)).plan?.steps.find((step) => step.id === reopen.cardId),
        ),
        (found) => found.status !== "done",
      );
      if (Option.isNone(goal) || Option.isNone(card)) return Option.none<CardStatus>();
      const detail = `card ${reopen.cardId} reopened for a person's message to its agent`;
      const restart = attempts.updateLadder(
        goal.value.goalInstanceId,
        reopen.cardId,
        (current) => ({
          ...current,
          failureStreak: 0,
          notBefore: null,
          reason: null,
        }),
      );
      yield* attempts.updateLadder(goal.value.goalInstanceId, reopen.cardId, (current) => ({
        ...current,
        generation: reopen.generation,
        notes: [...current.notes, reopen.note],
      }));
      yield* Match.value(card.value.status).pipe(
        Match.when("in_progress", () =>
          Effect.andThen(restart, interrupt(goal.value, card.value, "ready", detail, author)),
        ),
        // As an amended card does: it goes on before the cards that wait to start.
        Match.when("verify", () =>
          Effect.andThen(restart, interrupt(goal.value, card.value, "in_progress", detail, author)),
        ),
        Match.whenOr("blocked", "developer_decision", (from) =>
          moveCard(sessionId, { cardId: reopen.cardId, from, to: "ready" }, author),
        ),
        Match.when("ready", () => restart),
        Match.orElse(() => Effect.void),
      );
      yield* orchestrator.poke(goal.value.goalInstanceId);
      return Option.some((yield* cardOf(sessionId, reopen.cardId)).status);
    }),

    /**
     * Carries out what a person meant by dragging a card; the owner decides the card's status.
     * Reordering, change requests and cancelling work on any board. Requeueing needs the kanban
     * loop that assigns cards; holding needs it too once the Plan executes. An intent the card's
     * state does not fit is refused.
     */
    applyIntent: Effect.fn("KanbanBoardActions.applyIntent")(function* (
      sessionId: string,
      intent: BoardIntent,
      author: BoardAuthor,
    ) {
      const card = yield* cardOf(sessionId, intent.cardId);
      const planVersion = (yield* workflows.get(sessionId)).plan?.version ?? 0;
      const kanban = yield* kanbanOf(sessionId);
      const poke = Option.match(kanban, {
        onNone: () => Effect.void,
        onSome: (goal) => orchestrator.poke(goal.goalInstanceId),
      });
      const applied = Effect.map(workflows.get(sessionId), (state): BoardEditResult =>
        BoardEditResult.Applied({ state }),
      );
      /**
       * Holding works on the kanban board, and before it on a draft or ready Plan: there only
       * backlog/ready cards hold, as planCardHold keeps.
       */
      const hold = Effect.fnUntraced(function* (hold: boolean) {
        const planStatus = (yield* workflows.get(sessionId)).plan?.status;
        yield* Option.isNone(kanban) && (planStatus === "draft" || planStatus === "ready")
          ? Effect.void
          : board(sessionId);
        yield* workflows.holdCard(sessionId, { cardId: card.id, hold }, author);
        // A held card waits for the person, not a retry timer: drop its backoff so allHeld holds.
        yield* hold && Option.isSome(kanban)
          ? attempts.updateLadder(kanban.value.goalInstanceId, card.id, (current) => ({
              ...current,
              notBefore: null,
              reason: Predicate.isTagged(current.reason, "RetryBackoff") ? null : current.reason,
            }))
          : Effect.void;
        yield* poke;
        return yield* applied;
      });
      /**
       * Moves the card to another conversation's Plan of the same project. Only a card that is not
       * started, or blocked, goes: it is added there first (so a refused add leaves this Plan as
       * it was), then cancelled here, which keeps its earlier work on its card branch.
       */
      const transfer = Effect.fnUntraced(function* (toSessionId: string, at: string | null) {
        const refuseWhen = (reason: KanbanActionRefused["reason"], refused: boolean) =>
          Effect.when(Effect.fail(refuse(reason)), Effect.succeed(refused));
        yield* refuseWhen("transfer_target_invalid", toSessionId === sessionId);
        yield* refuseWhen("card_running", running(card));
        yield* refuseWhen("card_waiting", card.status === "developer_decision");
        yield* Effect.when(
          Effect.fail(BoardEditRefused.make({ reason: "card_finished" })),
          Effect.succeed(card.status === "done"),
        );
        const steps = (yield* workflows.get(sessionId)).plan?.steps ?? [];
        yield* refuseWhen(
          "card_has_dependents",
          steps.some((step) => step.id !== card.id && step.dependsOn.includes(card.id)),
        );
        // Two reads, not `Effect.all` over a tuple: that contextual type loses the error types.
        const source = yield* sessions.get(sessionId);
        const target = yield* sessions.get(toSessionId).pipe(
          Effect.asSome,
          Effect.catchTag("SessionNotFound", () => Effect.succeedNone),
        );
        if (Option.isNone(target) || target.value.projectId !== source.projectId)
          return yield* refuse("transfer_target_invalid");
        const targetPlan = (yield* workflows.get(toSessionId)).plan;
        if (targetPlan === null) return yield* refuse("transfer_target_invalid");
        const before = at === null ? -1 : targetPlan.steps.findIndex((step) => step.id === at);
        const added = { planVersion: targetPlan.version, card: draftOf(card) };
        yield* workflows.editBoard(
          toSessionId,
          BoardEdit.cases.AddCard.make(before < 0 ? added : { ...added, index: before }),
          author,
        );
        yield* ops.cancelCard(sessionId, card.id, author);
        yield* Option.match(kanban, {
          onNone: () => Effect.void,
          onSome: (goal) => retire(goal, [card.id]),
        });
        yield* poke;
        const targetKanban = yield* kanbanOf(toSessionId);
        yield* Option.match(targetKanban, {
          onNone: () => Effect.void,
          onSome: (goal) => orchestrator.poke(goal.goalInstanceId),
        });
        return yield* applied;
      });
      return yield* Match.valueTags(intent, {
        /** The card takes the place of `at` in its own Plan: cards are ordered inside their Goal. */
        Reorder: Effect.fnUntraced(function* ({ at }) {
          const steps = (yield* workflows.get(sessionId)).plan?.steps ?? [];
          const index = steps.findIndex((step) => step.id === at);
          const target = yield* Effect.fromOption(Option.fromUndefinedOr(steps[index]), () =>
            refuse("card_missing"),
          );
          yield* Effect.when(
            Effect.fail(refuse("reorder_across_columns")),
            Effect.succeed(target.status !== card.status),
          );
          const result = yield* workflows.editBoard(
            sessionId,
            BoardEdit.cases.MoveCard.make({ planVersion, cardId: card.id, index }),
            author,
          );
          yield* poke;
          return result;
        }),
        Requeue: Effect.fnUntraced(function* () {
          yield* board(sessionId);
          yield* Effect.when(
            Effect.fail(refuse("card_not_blocked")),
            Effect.succeed(card.status !== "blocked"),
          );
          // A dead-lettered attempt continues as the same queue item; any other blocked card
          // starts a new failure streak from ready.
          yield* Effect.when(
            moveCard(sessionId, { cardId: card.id, from: "blocked", to: "ready" }, author),
            Effect.map(orchestrator.requeue(sessionId, card.id, author), (requeued) => !requeued),
          );
          return yield* applied;
        }),
        Hold: () => hold(true),
        Release: () => hold(false),
        Approve: Effect.fnUntraced(function* () {
          yield* board(sessionId);
          yield* workflows.resolveCardApproval(
            sessionId,
            [card.id],
            CardApprovalChange.Approve(),
            author,
          );
          yield* poke;
          return yield* applied;
        }),
        ChangeRequest: ({ patch }) =>
          card.status !== "in_progress"
            ? Effect.fail(refuse("card_not_running"))
            : workflows.editBoard(
                sessionId,
                BoardEdit.cases.EditCard.make({ planVersion, cardId: card.id, patch }),
                author,
              ),
        Cancel: Effect.fnUntraced(function* () {
          const result = yield* workflows.editBoard(
            sessionId,
            BoardEdit.cases.CancelCard.make({ planVersion, cardId: card.id }),
            author,
          );
          // A stopped card's decision is closed, not answered: nobody refused it.
          if (Predicate.isTagged(result, "Applied") && Option.isSome(kanban))
            yield* closeDecisions(kanban.value, [card.id], "card_stopped");
          yield* poke;
          return result;
        }),
        Transfer: ({ toSessionId, at }) => transfer(toSessionId, at),
      });
    }),

    /** Resolves a user's pending change to an executing card and records the decision. */
    resolveChangeRequest: Effect.fn("KanbanBoardActions.resolveChangeRequest")(function* (
      sessionId: string,
      requestId: number,
      decision: ChangeDecision,
      author: BoardAuthor,
    ) {
      const goal = yield* board(sessionId);
      const request = yield* Effect.fromOption(
        yield* attempts.changeRequest(sessionId, requestId),
      ).pipe(Effect.mapError(() => refuse("request_missing")));
      yield* Effect.when(
        Effect.fail(refuse("request_resolved")),
        Effect.succeed(request.status !== "pending"),
      );
      const change: UserChange = request.change_json;
      const recordResolution = (
        status: "applied" | "reassigned" | "rejected",
        reason: string | null,
      ) => attempts.resolveChangeRequest(requestId, { status, reason });
      const apply = Effect.fnUntraced(function* (fresh: boolean) {
        yield* UserChange.match(change, {
          Cancel: () =>
            fresh
              ? Effect.fail(refuse("reassign_needs_edit"))
              : Effect.gen(function* () {
                  const card = yield* cardOf(sessionId, request.card_id);
                  yield* ops.cancelCard(sessionId, card.id, author);
                  yield* closeDecisions(goal, [card.id], "card_stopped");
                  yield* running(card)
                    ? orchestrator.stopAttempt(goal.goalInstanceId, card.id)
                    : retire(goal, [card.id]);
                }),
          Edit: ({ patch }) =>
            Effect.flatMap(cardOf(sessionId, request.card_id), (card) =>
              amend(
                goal,
                card,
                patch,
                `The user changed this card (${describePatch(patch)}).`,
                author,
                fresh,
              ),
            ),
        });
        yield* recordResolution(fresh ? "reassigned" : "applied", null);
        yield* orchestrator.poke(goal.goalInstanceId);
        return { status: fresh ? ("reassigned" as const) : ("applied" as const) };
      });
      return yield* Match.valueTags(decision, {
        Reject: ({ reason }) =>
          Effect.as(recordResolution("rejected", reason), { status: "rejected" as const }),
        Apply: () => apply(false),
        Reassign: () => apply(true),
      });
    }),

    /**
     * Applies the orchestrator's verdicts on every card against the changed Goal, then lets cards
     * be assigned again. A card without a verdict continues.
     */
    applyGoalChange: Effect.fn("KanbanBoardActions.applyGoalChange")(function* (
      sessionId: string,
      verdicts: readonly GoalChangeVerdict[],
      author: BoardAuthor,
    ) {
      const goal = yield* board(sessionId);
      const hold = yield* Effect.fromOption(Option.fromNullishOr(goal.hold), () =>
        refuse("no_goal_change"),
      );
      yield* Effect.forEach(
        verdicts,
        Effect.fnUntraced(function* (verdict) {
          const card = yield* cardOf(sessionId, verdict.cardId);
          yield* Match.valueTags(verdict, {
            Continue: () => Effect.void,
            Amend: ({ patch, note }) => amend(goal, card, patch, note, author, false),
            Stop: ({ reason }) =>
              Effect.gen(function* () {
                yield* attempts.updateLadder(goal.goalInstanceId, card.id, (current) => ({
                  ...current,
                  reason: CardHoldReason.cases.GoalChanged.make({ note: reason }),
                }));
                yield* closeDecisions(goal, [card.id], "card_stopped");
                if (running(card))
                  return yield* interrupt(
                    goal,
                    card,
                    "blocked",
                    `card ${card.id} stopped: ${reason}`,
                    author,
                  );
                if (card.status === "blocked" || card.status === "done") return;
                return yield* workflows.transitionCard(
                  sessionId,
                  {
                    cardId: card.id,
                    from: card.status,
                    to: "blocked",
                    detail: `card ${card.id} stopped: ${reason}`,
                  },
                  author,
                );
              }),
            Replace: ({ card: draft }) =>
              Effect.gen(function* () {
                yield* closeDecisions(goal, [card.id], "card_stopped");
                const replacement = yield* ops.addCard(sessionId, draft, author);
                yield* ops.replaceCards(
                  sessionId,
                  [card.id],
                  Option.toArray(Option.map(replacement, (added) => added.id)),
                  author,
                );
                // The replaced card's branch stays for the new card to consult.
                yield* running(card)
                  ? orchestrator.stopAttempt(goal.goalInstanceId, card.id)
                  : retire(goal, [card.id]);
              }),
            NeedsDecision: ({ question }) =>
              Effect.gen(function* () {
                yield* attempts.updateLadder(goal.goalInstanceId, card.id, (current) => ({
                  ...current,
                  reason: CardHoldReason.cases.GoalChanged.make({ note: question }),
                }));
                if (card.status === "done") return;
                // The request moves the card first, so a running attempt then ends as Stopped. One
                // Goal change asks about a card once.
                yield* decisions.request({
                  sessionId,
                  goalInstanceId: goal.goalInstanceId,
                  cardId: card.id,
                  occasion: DecisionOccasion.ImpactUnclear({
                    fromVersion: hold.fromVersion,
                    toVersion: hold.toVersion,
                  }),
                  kind: DecisionKind.cases.ImpactUnclear.make({
                    fromGoalVersion: hold.fromVersion,
                    toGoalVersion: hold.toVersion,
                  }),
                  author,
                });
                yield* Effect.when(
                  orchestrator.stopAttempt(goal.goalInstanceId, card.id),
                  Effect.succeed(running(card)),
                );
              }),
          });
        }),
        { discard: true, concurrency: 1 },
      );
      yield* attempts.setHold(goal.goalInstanceId, null, hold.toVersion);
      yield* orchestrator.poke(goal.goalInstanceId);
      return { goalVersion: hold.toVersion };
    }),

    /**
     * The session's kanban board as the loop sees it: why it stopped each card. None when the
     * session's Goal does not run as a board.
     */
    view: Effect.fn("KanbanBoardActions.view")(function* (sessionId: string) {
      const goal = yield* kanbanOf(sessionId);
      if (Option.isNone(goal)) return Option.none<KanbanBoardView>();
      const { goalInstanceId, mode, hold } = goal.value;
      const state = yield* workflows.get(sessionId);
      const steps = state.plan?.steps ?? [];
      const ladderOf = yield* attempts.ladders(goalInstanceId);
      const cards = steps.map((card): KanbanCardView => {
        const ladder = ladderOf(card.id);
        return {
          cardId: card.id,
          status: card.status,
          reason: ladder.reason,
          failures: ladder.failureStreak,
          replans: ladder.replans,
          conflictRounds: ladder.conflictRounds,
          notBefore: ladder.notBefore,
          commitSha: ladder.commitSha,
        };
      });
      const schedule = yield* scheduleView(goal.value);
      // The schedule keeps only a Goal-level check of the Goal branch's head now.
      const goalCheck = schedule?.merge ?? null;
      const loop = yield* health.get(goalInstanceId);
      const goalPaused = state.goal?.status === "paused";
      const openDecisions = yield* decisions.countOpen(
        DecisionScope.Goal({ sessionId, goalInstanceId }),
      );
      const allHeld = boardAllHeld({
        active: state.plan?.status === "executing",
        goalPaused,
        loop,
        goalChange: hold,
        openDecisions,
        cards: steps.map((step) => ({ ...step, notBefore: ladderOf(step.id).notBefore })),
      });
      return Option.some<KanbanBoardView>({
        goalInstanceId,
        mode,
        goalChange: hold,
        cards,
        schedule,
        loop,
        plannerStalled: plannerStalled(goal.value.planner),
        goalPaused,
        allHeld,
        unjudgedCards: (yield* orchestrator.unjudgedCards(goalInstanceId)).map((unjudged) => ({
          ...unjudged,
          needsUser: verdictNeedsUser(unjudged.failure),
        })),
        unjudgedOutcomes: (yield* orchestrator.unjudgedOutcomes(goalInstanceId)).map(
          (unjudged) => ({ ...unjudged, needsUser: verdictNeedsUser(unjudged.failure) }),
        ),
        goalCheck:
          Predicate.isTagged(goalCheck, "VerifyFailed") &&
          !VerdictFailure.guards.Rejected(goalCheck.verdict)
            ? { failure: goalCheck.verdict, needsUser: verdictNeedsUser(goalCheck.verdict) }
            : null,
      });
    }),

    /**
     * Where the card's work is on disk now. None when the session's Goal does not run as a board,
     * or the card has no folder: it has not started, or it finished and the folder was removed.
     */
    cardFolder: Effect.fn("KanbanBoardActions.cardFolder")(function* (
      sessionId: string,
      cardId: string,
    ) {
      const goal = yield* kanbanOf(sessionId);
      if (Option.isNone(goal)) return Option.none<CardFolderView>();
      const { projectRoot, goalInstanceId, mode } = goal.value;
      const branch = mode === "worktree" ? cardBranchName(goalInstanceId, cardId) : null;
      return yield* cardWorkspace(worktrees, mode)
        .present({ projectRoot, goalInstanceId, cardId })
        .pipe(
          Effect.map((worktree) =>
            Option.some<CardFolderView>({ folder: worktree.toolRoot, branch }),
          ),
          // Whatever kept the folder from being found, there is none to point the person at.
          Effect.catchTag("CardWorktreeFailed", () => Effect.succeedNone),
        );
    }),

    /**
     * Sets the Goals of the project this Goal waits for; it takes no slots until they merge. An
     * empty list lifts the wait. A cycle is refused.
     */
    setDependencies: Effect.fn("KanbanBoardActions.setDependencies")(function* (
      sessionId: string,
      dependsOn: readonly string[],
    ) {
      const goal = yield* board(sessionId);
      return yield* scheduler.setDependencies(goal.goalInstanceId, dependsOn);
    }),

    /**
     * Makes the branch checked out in the project now the Goal's target and starts the Goal branch
     * over from it, so new cards see that branch. Only before the Goal has work of its own; see
     * `CardWorktrees.retargetGoal`.
     */
    retarget: Effect.fn("KanbanBoardActions.retarget")(function* (sessionId: string) {
      const goal = yield* board(sessionId);
      if (goal.mode !== "worktree") return yield* refuse("not_worktree");
      const schedule = yield* Effect.flatMap(
        schedules.get(goal.goalInstanceId),
        Option.match({ onNone: () => Effect.fail(refuse("not_kanban")), onSome: Effect.succeed }),
      );
      if (schedule.merge !== null) return yield* refuse("merge_started");
      const branch = yield* Effect.flatMap(
        worktrees.currentBranch(goal.projectRoot),
        Option.match({
          onNone: () => Effect.fail(refuse("detached_head")),
          onSome: Effect.succeed,
        }),
      );
      const goalHead = yield* worktrees
        .retargetGoal(
          { projectRoot: goal.projectRoot, goalInstanceId: goal.goalInstanceId },
          schedule.targetBranch,
          branch,
        )
        .pipe(
          Effect.flatMap(
            GoalRetarget.$match({
              Moved: ({ head }) => Effect.succeed(head),
              GoalHasWork: () => Effect.fail(refuse("goal_has_work")),
              CardsStarted: () => Effect.fail(refuse("cards_started")),
            }),
          ),
        );
      yield* schedules.setTargetBranch(goal.goalInstanceId, branch);
      yield* orchestrator.poke(goal.goalInstanceId);
      return { targetBranch: branch, goalHead };
    }),

    /**
     * The planner asks again for the board's checks that ended without a verdict, the card
     * checks, outcome checks and the Goal-level check, except those only a person can unblock
     * (`verdictNeedsUser`): checking them again as they are would fail the same way.
     */
    recheck: Effect.fn("KanbanBoardActions.recheck")(function* (sessionId: string) {
      yield* board(sessionId);
      const { rechecked, left } = yield* orchestrator.rerunUnjudgedChecks(
        sessionId,
        (failure) => !verdictNeedsUser(failure),
      );
      if (rechecked > 0) return { rechecked };
      return yield* refuse(left > 0 ? "needs_user" : "nothing_to_recheck");
    }),

    /** Runs the board's loop again after it stopped on exhausted retries or a defect. */
    restartLoop: Effect.fn("KanbanBoardActions.restartLoop")(function* (sessionId: string) {
      const goal = yield* board(sessionId);
      yield* orchestrator.restart({ sessionId, goalInstanceId: goal.goalInstanceId });
    }),

    /**
     * Takes the answer to a domain question (4-A 재조정). The same choice as the one the work follows only
     * updates the note. A different one after the merge is kept as unapplied with a suggested
     * Goal; before the merge it applies at once while no affected card started, and otherwise
     * holds the affected cards (QuestionReconciling, no failure penalty), closes the Goal's open
     * merge reviews and wakes the planner with question_answered.
     */
    answerQuestion: Effect.fn("KanbanBoardActions.answerQuestion")(function* (
      input: QuestionAnswerInput,
    ) {
      const goalInstanceId = yield* workflows.goalInstanceId(input.sessionId);
      if (goalInstanceId === null)
        return yield* QuestionAnswerRefused.make({ reason: "goal_missing" });
      const projectId = yield* projectOf(input.sessionId);
      const question = (yield* questionsOf(projectId, goalInstanceId)).find(
        (found) => found.questionId === input.questionId,
      );
      if (question === undefined)
        return yield* QuestionNotFound.make({ goalInstanceId, questionId: input.questionId });
      if (!question.choices.some(({ id }) => id === input.choiceId))
        return yield* QuestionAnswerRefused.make({ reason: "choice_invalid" });
      const previous = question.answer;
      const answeredAt = yield* isoNow;
      const note = input.note ?? previous?.note;
      const save = (answer: QuestionAnswer) =>
        Effect.as(storeAnswer(projectId, goalInstanceId, question.questionId, answer), answer);
      const effectiveBefore = previous?.choiceId ?? question.defaultChoiceId;
      // The note never decides: the same choice only updates it.
      if (input.choiceId === effectiveBefore)
        return yield* save({
          ...previous,
          choiceId: input.choiceId,
          ...optionalProperty("note", note),
          resolution: previous?.resolution ?? "confirmed_default",
          answeredAt,
        });
      const answered = { choiceId: input.choiceId, ...optionalProperty("note", note), answeredAt };
      const state = yield* workflows.get(input.sessionId);
      const merge = Option.getOrNull(
        Option.map(yield* schedules.get(goalInstanceId), (found) => found.merge),
      );
      const postMerge =
        (merge !== null && postMergeState(merge)) ||
        state.goal?.status === "completed" ||
        state.plan?.status === "completed" ||
        state.plan?.status === "closed";
      // Merged work and completed Goals stay as they are; a follow-up Goal is only suggested.
      if (postMerge)
        return yield* save({
          ...answered,
          resolution: "unapplied_post_merge",
          suggestedGoal: suggestedGoalOf({ question, choiceId: input.choiceId }),
        });
      const steps = state.plan?.steps ?? [];
      const affected = steps.filter((step) =>
        question.affectedCardIds.length > 0
          ? question.affectedCardIds.includes(step.id)
          : step.status !== "done",
      );
      const kanban = yield* kanbanOf(input.sessionId);
      const started = affected.some(
        (step) =>
          step.status === "in_progress" || step.status === "verify" || step.status === "done",
      );
      if (Option.isNone(kanban) && !started)
        return yield* save({ ...answered, resolution: "applied_pre_merge" });
      const saved = yield* save({ ...answered, resolution: "reconciling" });
      if (Option.isNone(kanban)) return saved;
      const goal = kanban.value;
      const author = BoardAuthor.cases.User.make({});
      // Done cards stay done; the planner adds cards for what the answer changes in them.
      const unfinished = affected.filter((step) => step.status !== "done");
      const holdCards = Effect.forEach(
        unfinished,
        (step) =>
          attempts.updateLadder(goalInstanceId, step.id, (current) => ({
            ...current,
            reason: CardHoldReason.cases.QuestionReconciling.make({
              questionIds: EffectArray.dedupe([
                ...(current.reason !== null &&
                CardHoldReason.guards.QuestionReconciling(current.reason)
                  ? current.reason.questionIds
                  : []),
                question.questionId,
              ]),
            }),
          })),
        { discard: true, concurrency: 1 },
      );
      const stopRunningCards = Effect.forEach(
        unfinished,
        (step) =>
          // Read again: the loop may have started the card since the answer read the board.
          Effect.flatMap(cardOf(goal.sessionId, step.id), (card) =>
            // Its delivery ends as Stopped: no failure, and the generation stays.
            Effect.when(
              interrupt(
                goal,
                card,
                "blocked",
                `card ${card.id} waits for question ${question.questionId} to be reconciled`,
                author,
              ),
              Effect.succeed(running(card)),
            ),
          ).pipe(
            // A verification may move its card between the read and the stop.
            Effect.retry({
              times: 3,
              while: (error) =>
                Predicate.isTagged(error, "BoardEditRefused") &&
                error.reason === "card_status_changed",
            }),
            // Taken off the board meanwhile: nothing of it runs.
            Effect.catchTag("KanbanActionRefused", () => Effect.void),
          ),
        { discard: true, concurrency: 1 },
      );
      // A stopped card frees a slot. A look in between would give it to a card not held yet, which
      // would work on the old answer.
      yield* orchestrator.betweenLooks(Effect.andThen(holdCards, stopRunningCards));
      // The Goal's merge reviews were about work the answer changes.
      yield* decisions.closeKinds(
        DecisionScope.Goal({ sessionId: goal.sessionId, goalInstanceId }),
        ["PreReleaseReview", "ProtectedBranchMerge"],
        "orchestrator_cancelled",
      );
      yield* schedules.setVerifiedHead(goalInstanceId, null);
      if (merge !== null && GoalMergeState.guards.AwaitingDecision(merge))
        yield* schedules.setMerge(goalInstanceId, null);
      yield* orchestrator.poke(goalInstanceId);
      return saved;
    }),

    /**
     * The planner reconciled answers: they count as applied before the merge, the listed cards'
     * QuestionReconciling holds end, and blocked ones go back to ready (backlog while a
     * dependency is unfinished) with their failure streak kept.
     */
    markReconciled: Effect.fn("KanbanBoardActions.markReconciled")(function* (
      input: MarkReconciledInput,
      author: BoardAuthor,
    ) {
      const goalInstanceId = yield* workflows.goalInstanceId(input.sessionId);
      if (goalInstanceId === null)
        return yield* QuestionAnswerRefused.make({ reason: "goal_missing" });
      const projectId = yield* projectOf(input.sessionId);
      const reconciling = (yield* questionsOf(projectId, goalInstanceId)).filter(
        (question) =>
          question.answer?.resolution === "reconciling" &&
          (input.questionIds === undefined || input.questionIds.includes(question.questionId)),
      );
      yield* Effect.forEach(
        reconciling,
        (question) =>
          question.answer === null
            ? Effect.void
            : storeAnswer(projectId, goalInstanceId, question.questionId, {
                ...question.answer,
                resolution: "applied_pre_merge",
                reconciledCardIds: input.reconciledCardIds,
              }),
        { discard: true, concurrency: 1 },
      );
      const stillReconcilingIds = HashSet.fromIterable(
        Iterable.map(
          Iterable.filter(
            yield* questionsOf(projectId, goalInstanceId),
            (question) => question.answer?.resolution === "reconciling",
          ),
          (question) => question.questionId,
        ),
      );
      const steps = (yield* workflows.get(input.sessionId)).plan?.steps ?? [];
      yield* Effect.forEach(
        steps,
        Effect.fnUntraced(function* (step) {
          const ladder = yield* attempts.ladder(goalInstanceId, step.id);
          if (ladder.reason === null || !CardHoldReason.guards.QuestionReconciling(ladder.reason))
            return;
          const remaining = ladder.reason.questionIds.filter((id) =>
            HashSet.has(stillReconcilingIds, id),
          );
          if (remaining.length > 0) {
            if (remaining.length === ladder.reason.questionIds.length) return;
            yield* attempts.updateLadder(goalInstanceId, step.id, (current) => ({
              ...current,
              reason: CardHoldReason.cases.QuestionReconciling.make({ questionIds: remaining }),
            }));
            return;
          }
          yield* attempts.updateLadder(goalInstanceId, step.id, (current) => ({
            ...current,
            reason: null,
          }));
          if (step.status !== "blocked") return;
          const waiting = step.dependsOn.some(
            (id) => steps.find((other) => other.id === id)?.status !== "done",
          );
          yield* workflows.transitionCard(
            input.sessionId,
            {
              cardId: step.id,
              from: "blocked",
              to: waiting ? "backlog" : "ready",
              detail: `card ${step.id} reconciled with the domain question's answer`,
            },
            author,
          );
        }),
        { discard: true, concurrency: 1 },
      );
      yield* orchestrator.poke(goalInstanceId);
      return { reconciledQuestionIds: reconciling.map((question) => question.questionId) };
    }),

    /** Puts a dead-lettered card back on the queue. */
    requeueCard: (sessionId: string, cardId: string, author: BoardAuthor) =>
      orchestrator.requeue(sessionId, cardId, author),
  };
});

/** Board actions of the kanban orchestrator. */
export class KanbanBoardActions extends Context.Service<
  KanbanBoardActions,
  Effect.Success<typeof make>
>()("memory-agent/kanban/board-actions/KanbanBoardActions") {
  static readonly layer = Layer.effect(KanbanBoardActions, make).pipe(
    Layer.provide(GoalQuestions.layer),
  );
}
