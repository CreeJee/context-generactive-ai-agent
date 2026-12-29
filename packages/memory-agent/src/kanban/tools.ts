import { Context, Effect, HashMap, Iterable, Layer, Match, Option, Schema } from "effect";
import type { PlatformError } from "effect/PlatformError";
import type { SqlError } from "effect/sql";
import { eachAction } from "../each-action.ts";
import { AppEvents } from "../events/app-events.ts";
import { runTool, type RunTool } from "../tools/run-tool.ts";
import { CardDraft, CardPatch, cardTransitions, BoardEditRefused } from "../workflow/board-edit.ts";
import type { PlanDependenciesRejected } from "../workflow/plan-schedule.ts";
import {
  type PlanExpectedResultsRejected,
  unknownStepExpectedResultText,
} from "../workflow/step-expected-results.ts";
import {
  ExpectedResultLedger,
  expectedResultStandings,
  ExpectedResultStatus,
  expectedResultStatusWord,
  type ExpectedResultStanding,
} from "../workflow/expected-result-ledger.ts";
import { Workflows, type WorkflowStorageError } from "../workflow/workflow.ts";
import { Boards } from "../workflow/board.ts";
import { BoardAuthor, CardStatus } from "../workflow/card.ts";
import {
  ChangeDecision,
  GoalChangeVerdict,
  KanbanBoardActions,
  type KanbanActionRefused,
} from "./board-actions.ts";
import type { KanbanStorageFailed } from "./card-attempts.ts";
import type { GoalScheduleStorageFailed } from "./goal-schedules.ts";
import type { DeveloperDecisionRefused } from "./developer-decision.ts";
import type { PersistedQueueItemsFailed } from "./persisted-queue-store.ts";
import type { CardWorktreeFailed } from "./worktree.ts";
import type { KanbanAttentionReason } from "./attention.ts";
import type { QuestionAnswerRefused, QuestionNotFound } from "../questions/contracts.ts";

/**
 * The orchestrator model's kanban tools. The loop runs
 * the cards; the model answers what the loop cannot decide: replanning, users' change requests
 * and a changed Goal. Each change is saved with the calling run as its `Orchestrator` author.
 */

const CardId = Schema.String.annotate({
  identifier: "CardId",
  description: "A card id on the board.",
});

/** A card's status by its name in the code, which the board the model reads shows too. */
const ModelCardStatus = Schema.toType(CardStatus);

/*
 * The model writes plain keys (`action`, `verdict`, `decision`), not the app's `_tag`;
 * the handlers turn them into the board actions' tagged unions.
 */

/** The model's verdict on one card against a changed Goal. */
const VerdictInput = Schema.Union([
  Schema.Struct({ verdict: Schema.Literal("continue"), cardId: CardId }),
  Schema.Struct({
    verdict: Schema.Literal("amend"),
    cardId: CardId,
    patch: CardPatch,
    note: Schema.NonEmptyString,
  }),
  Schema.Struct({ verdict: Schema.Literal("stop"), cardId: CardId, reason: Schema.NonEmptyString }),
  Schema.Struct({ verdict: Schema.Literal("replace"), cardId: CardId, card: CardDraft }),
  Schema.Struct({
    verdict: Schema.Literal("needs_decision"),
    cardId: CardId,
    question: Schema.NonEmptyString,
  }),
]).pipe(Schema.toTaggedUnion("verdict"));

const toVerdict = VerdictInput.match({
  continue: ({ cardId }) => GoalChangeVerdict.cases.Continue.make({ cardId }),
  amend: ({ cardId, patch, note }) => GoalChangeVerdict.cases.Amend.make({ cardId, patch, note }),
  stop: ({ cardId, reason }) => GoalChangeVerdict.cases.Stop.make({ cardId, reason }),
  replace: ({ cardId, card }) => GoalChangeVerdict.cases.Replace.make({ cardId, card }),
  needs_decision: ({ cardId, question }) =>
    GoalChangeVerdict.cases.NeedsDecision.make({ cardId, question }),
});

/** Resolving a change request; a rejection carries the reason the user is shown. */
const ResolveChangeRequestInput = Schema.Union([
  Schema.Struct({
    action: Schema.Literal("resolve_change_request"),
    requestId: Schema.Int,
    decision: Schema.Literals(["apply", "reassign"]),
  }),
  Schema.Struct({
    action: Schema.Literal("resolve_change_request"),
    requestId: Schema.Int,
    decision: Schema.Literal("reject"),
    reason: Schema.NonEmptyString,
  }),
]);

const toDecision = (request: typeof ResolveChangeRequestInput.Type): ChangeDecision =>
  Match.value(request).pipe(
    Match.discriminatorsExhaustive("decision")({
      apply: () => ChangeDecision.cases.Apply.make({}),
      reassign: () => ChangeDecision.cases.Reassign.make({}),
      reject: ({ reason }) => ChangeDecision.cases.Reject.make({ reason }),
    }),
  );

/** One change to the board; the tool description says what each does. */
const KanbanEdit = Schema.Union([
  Schema.Struct({
    action: Schema.Literal("split"),
    cardId: CardId,
    parts: Schema.Array(CardDraft).pipe(Schema.check(Schema.isMinLength(2))),
  }),
  Schema.Struct({
    action: Schema.Literal("merge"),
    cardIds: Schema.Array(CardId).pipe(Schema.check(Schema.isMinLength(2))),
    card: CardDraft,
  }),
  Schema.Struct({
    action: Schema.Literal("mark_reconciled"),
    questionIds: Schema.optional(Schema.Array(Schema.String)),
    reconciledCardIds: Schema.Array(CardId),
  }),
  Schema.Struct({
    action: Schema.Literal("insert_prerequisite"),
    card: CardDraft,
    cardIds: Schema.Array(CardId).pipe(Schema.check(Schema.isMinLength(1))),
  }),
  eachAction({ actions: ["cancel", "requeue"], fields: { cardId: CardId } }),
  Schema.Struct({
    action: Schema.Literal("move"),
    cardId: CardId,
    from: ModelCardStatus,
    to: ModelCardStatus,
  }),
  ...ResolveChangeRequestInput.members,
  Schema.Struct({
    action: Schema.Literal("apply_goal_change"),
    verdicts: Schema.Array(VerdictInput),
  }),
  eachAction({ actions: ["retarget", "reverify"], fields: {} }),
]);
const EditBoardInput = Schema.Struct({ edit: KanbanEdit });
const ReadBoardInput = Schema.Struct({});

/** What a board change can fail with; refusals are answered to the model, the rest fail the call. */
/** A refused move, with the card's status now and the statuses it may move to from there. */
class MoveRefused extends Schema.TaggedError<MoveRefused, { readonly brand: unique symbol }>()(
  "MoveRefused",
  {
    reason: BoardEditRefused.fields.reason,
    status: ModelCardStatus,
    allowed: Schema.Array(ModelCardStatus),
  },
) {}

type ActionFailure =
  | KanbanActionRefused
  | BoardEditRefused
  | MoveRefused
  | DeveloperDecisionRefused
  | PlanDependenciesRejected
  | PlanExpectedResultsRejected
  | KanbanStorageFailed
  | CardWorktreeFailed
  | GoalScheduleStorageFailed
  | PersistedQueueItemsFailed
  | WorkflowStorageError
  | QuestionAnswerRefused
  | QuestionNotFound
  | SqlError.SqlError
  | PlatformError;

const readBoard = {
  name: "read_kanban_board",
  description:
    "Read the kanban board: each card's status and the expected results of the Goal it serves, why the loop stopped it (failures, replan requests, conflicts), users' pending change requests, the cards a changed Goal holds until they are classified (goalChange.cards), the cards you added that wait for approval before they run (awaitingApproval), the status of each expected result of the Goal: unplanned (no card serves it), in_progress (its cards are not done), awaiting_verification (its cards are done and the owner is judging it), met or not_met (the owner's verdict on the Goal branch), the card verifications that ended without a verdict and why (unjudgedCards; needsUser when only the user can unblock one), the expected result verifications that ended without a verdict and why (unjudgedExpectedResults; needsUser when only the user can unblock one), the Goal-level verification of the Goal branch when it ended without a verdict (unjudgedGoal), and the Goal's merge (schedule.merge; VerifyFailed there is the Goal-level verification of the Goal branch's head now).",
  parameters: ReadBoardInput,
} as const;

const editBoard = {
  name: "edit_kanban_board",
  description: `Change the kanban board; edit.action picks the change:
  - split: replace a card that is not running with smaller cards. The parts keep its dependencies, and cards that depended on it wait for every part.
  - merge: replace cards that are not running with one card that does all of their work. Cards that depended on any of them depend on the new card.
  - insert_prerequisite: add one card for work that cards stopped with a MissingPrerequisite yield need first. Every card in cardIds must be blocked with a Yielded hold; each comes to depend on the new card, restarts in a fresh agent conversation on a clean worktree from the Goal HEAD (its failure streak kept) and goes to backlog, so it becomes ready once the new card is done. List every card asking for the same work in one call.
  - mark_reconciled: after adapting the board to domain question answers (question_answered), mark those questions reconciled (questionIds; every reconciling question of the Goal when omitted). The cards in reconciledCardIds lose their QuestionReconciling hold; blocked ones go back to ready, or backlog while a dependency is unfinished, keeping their failure streak.
  - cancel: take a card off the board. A running attempt is stopped; the card's work stays on its branch.
  - move: move a card between statuses. Moving a running card stops its attempt. Moving a blocked card back to ready after replanning it starts a new failure streak; the next repeated failure goes to a person. A refused move answers the card's status now and the statuses it may move to.
  - requeue: put a blocked card the queue dead-lettered back on the queue. It continues in its worktree.
  - resolve_change_request: resolve a user's pending change to a running card. decision apply continues the card with the change at once, reassign applies it and restarts the card in a fresh agent conversation, reject keeps the card as it is and records your reason for the user.
  - apply_goal_change: after the Goal changed, give one verdict per card goalChange.cards names (a card without one continues): continue, amend (change the card and tell its agent), stop (block it with a reason), replace (a new card takes its place) or needs_decision (a person decides). Only cards serving a changed or dropped expected result are held, or every unfinished card when the statement, constraints or non-goals changed; the others keep running. The held cards resume once this is saved.
  - reverify: run again the verifications that ended without a verdict: the cards in unjudgedCards, the expected results in unjudgedExpectedResults and the Goal in unjudgedGoal whose needsUser is false. Refused with needs_user when every such verification waits for the user (no verifier model chosen, its account's limit spent or its login refused), or nothing_to_recheck.
  - retarget: make the branch checked out in the project now the Goal's target (the board's schedule.targetBranch) and restart the Goal branch from it, so new cards start from that branch. Only before the Goal has work of its own; refused with not_worktree, merge_started, detached_head, goal_has_work (the Goal branch has commits neither branch holds) or cards_started (branches ctx/card/<goalInstanceId>/* exist, cancelled cards' included).
  A new or changed card names in expectedResults the ids of the current Goal's expected results it serves; an id the Goal does not have refuses the change with plan_expected_results_rejected.`,
  parameters: EditBoardInput,
} as const;

/** An expected result's status as the model reads it: plain keys, the status a word. */
const expectedResultView = ({
  expectedResultId,
  expectedResultText,
  status,
}: ExpectedResultStanding) => ({
  id: expectedResultId,
  text: expectedResultText,
  status: expectedResultStatusWord(status),
  ...ExpectedResultStatus.match(status, {
    Unplanned: () => ({}),
    InProgress: ({ pending }) => ({ pendingCards: pending }),
    AwaitingVerification: ({ stale }) => ({ earlierVerdictStale: stale }),
    Met: ({ summary }) => ({ verdict: summary }),
    NotMet: ({ summary }) => ({ verdict: summary }),
  }),
});

const make = Effect.gen(function* () {
  const events = yield* AppEvents;
  const boards = yield* Boards;
  const workflows = yield* Workflows;
  const ledger = yield* ExpectedResultLedger;
  const runtime = yield* Effect.context<KanbanBoardActions | Boards>();

  /** The tools' calls in `sessionId`, each change saved as the run `runId`'s. */
  const callsFor = (sessionId: string, runId: string) => {
    const author: BoardAuthor = BoardAuthor.cases.Orchestrator.make({ runId });
    /**
     * Runs a board change and tells pages the board moved. A refusal changed nothing: it is the
     * call's answer and tells no one.
     */
    const change = <A>(
      effect: (actions: KanbanBoardActions["Service"]) => Effect.Effect<A, ActionFailure>,
    ) =>
      Effect.flatMap(KanbanBoardActions, effect).pipe(
        Effect.tap(() => events.publishSession(sessionId, "run-state")),
        Effect.catchTags({
          KanbanActionRefused: (refused) =>
            Effect.succeed({ error: "kanban_action_refused" as const, reason: refused.reason }),
          BoardEditRefused: (refused) =>
            Effect.succeed({ error: "board_edit_refused" as const, reason: refused.reason }),
          MoveRefused: ({ reason, status, allowed }) =>
            Effect.succeed({ error: "board_edit_refused" as const, reason, status, allowed }),
          DeveloperDecisionRefused: (refused) =>
            Effect.succeed({
              error: "developer_decision_refused" as const,
              reason: refused.reason,
            }),
          PlanDependenciesRejected: () =>
            Effect.succeed({ error: "plan_dependencies_rejected" as const }),
          QuestionAnswerRefused: (refused) =>
            Effect.succeed({ error: "question_answer_refused" as const, reason: refused.reason }),
          QuestionNotFound: ({ questionId }) =>
            Effect.succeed({ error: "question_not_found" as const, questionId }),
          PlanExpectedResultsRejected: (rejected) =>
            Effect.succeed({
              error: "plan_expected_results_rejected" as const,
              issues: rejected.unknown.map(unknownStepExpectedResultText),
            }),
        }),
        Effect.provideContext(runtime),
      );
    /** A refused move answered with the card's status now and where it may go from there. */
    const refusedMove = (cardId: string) => (refused: BoardEditRefused) =>
      Effect.flatMap(boards.view(sessionId), (board) => {
        const status = board.cards.find(({ card }) => card.id === cardId)?.card.status;
        return Effect.fail(
          status === undefined
            ? refused
            : MoveRefused.make({
                reason: refused.reason,
                status,
                allowed: cardTransitions[status],
              }),
        );
      });

    return {
      readBoard: () =>
        Effect.gen(function* () {
          return yield* Option.match(yield* (yield* KanbanBoardActions).view(sessionId), {
            onNone: () => Effect.succeed({ error: "not_kanban" as const }),
            onSome: (view) =>
              Effect.gen(function* () {
                const board = yield* boards.view(sessionId);
                const state = yield* workflows.get(sessionId);
                const titles = HashMap.fromIterable(
                  Iterable.map(board.cards, ({ card }) => [card.id, card]),
                );
                const expectedResults = expectedResultStandings({
                  expectedResults: state.goal?.expectedResults ?? [],
                  steps: state.plan?.steps ?? [],
                  latest: yield* ledger.latest(view.goalInstanceId),
                });
                return {
                  ...view,
                  cards: view.cards.map((card) => {
                    const found = Option.getOrUndefined(HashMap.get(titles, card.cardId));
                    return {
                      ...card,
                      title: found?.title ?? "",
                      dependsOn: found?.dependsOn ?? [],
                      expectedResults: found?.expectedResults ?? [],
                      awaitingApproval: found?.approval !== undefined,
                    };
                  }),
                  pendingChanges: board.pendingChanges,
                  expectedResults: expectedResults.map(expectedResultView),
                };
              }),
          });
        }).pipe(Effect.provideContext(runtime)),

      editBoard: ({ edit }: typeof EditBoardInput.Type) =>
        change((actions) =>
          Match.value(edit).pipe(
            Match.discriminatorsExhaustive("action")({
              split: ({ cardId, parts }) => actions.splitCard(sessionId, cardId, parts, author),
              merge: ({ cardIds, card }) => actions.mergeCards(sessionId, cardIds, card, author),
              insert_prerequisite: ({ card, cardIds }) =>
                actions.insertPrerequisite(sessionId, card, cardIds, author),
              mark_reconciled: ({ questionIds, reconciledCardIds }) =>
                actions.markReconciled({ sessionId, questionIds, reconciledCardIds }, author),
              cancel: ({ cardId }) => actions.cancelCard(sessionId, cardId, author),
              move: ({ cardId, from, to }) =>
                actions
                  .moveCard(sessionId, { cardId, from, to }, author)
                  .pipe(Effect.catchTag("BoardEditRefused", refusedMove(cardId))),
              requeue: ({ cardId }) =>
                Effect.map(actions.requeueCard(sessionId, cardId, author), (requeued) => ({
                  requeued,
                })),
              resolve_change_request: (request) =>
                actions.resolveChangeRequest(
                  sessionId,
                  request.requestId,
                  toDecision(request),
                  author,
                ),
              apply_goal_change: ({ verdicts }) =>
                actions.applyGoalChange(sessionId, verdicts.map(toVerdict), author),
              retarget: () => actions.retarget(sessionId),
              reverify: () => actions.rerunUnjudgedVerifications(sessionId),
            }),
          ),
        ),
    };
  };

  return {
    /** The board tools of a run in `sessionId`. */
    toolsFor(sessionId: string, runId: string): RunTool[] {
      const calls = callsFor(sessionId, runId);
      return [
        runTool({ ...readBoard, handler: calls.readBoard }),
        runTool({ ...editBoard, handler: calls.editBoard }),
      ];
    },
  };
});

/** Board tools of a session whose Goal runs as a kanban board. */
export class KanbanTools extends Context.Service<KanbanTools, Effect.Success<typeof make>>()(
  "memory-agent/kanban/tools/KanbanTools",
) {
  static readonly layer = Layer.effect(KanbanTools, make);
}

export const kanbanInstructions = `This Goal runs as a kanban board. The owner's loop assigns ready cards to card agents in separate git worktrees, verifies each finished card and squashes it into the Goal branch; you do not execute cards or mark their progress yourself.
Your part is what the loop cannot decide. Read the board with read_kanban_board, then change it with edit_kanban_board:
- A blocked card with a replan request: split, merge or cancel it, or change its fields with edit_plan, then move it back to ready.
- A user's change request to a running card: resolve_change_request (apply, reassign, or reject with a reason).
- A changed Goal: apply_goal_change for the cards it holds; they wait for it. A new expected result holds no card: add cards for it.
- A blocked card with a Yielded hold: its agent stopped it with yield_card. Read the reason and note: MissingPrerequisite needs a card for the missing work: give the cards whose notes ask for the same work one insert_prerequisite call listing them all, never one card each. TooLarge needs a split, RuleUnclear needs a decision or a question to the user.
- Cards with a QuestionReconciling hold: a domain question answer changed a choice they were built on. Adapt the board to the new choice (edit, add or split cards; never reopen done cards: add cards instead), then mark_reconciled with the question ids and the cards that may continue.
- A blocked card whose deliveries ran out: requeue once the cause is understood.
- The user asks the board to target the branch they now have checked out: retarget.
- An expected result of the Goal that is unplanned or not_met: add cards that serve it (their expectedResults name its id), reading a not_met verdict for what is missing.
- A verification that ended without a verdict (unjudgedCards, unjudgedExpectedResults, unjudgedGoal) is not work that failed: do not add cards for it or re-run the card. reverify it once when its failure is passing, such as the provider failing or limiting requests. When needsUser is set, or reverify is refused with needs_user, tell the user what to change (the verifier's model or account in settings) and that they can verify again from the board.
Cards you add while the board runs wait for approval (awaitingApproval) before the loop assigns them: the project's permission mode decides who approves them (the user in ask, a reviewer model in auto, nobody in full). The cards already approved keep running meanwhile; do not add the same cards again.
The verifier judges each expected result once its cards are done. When every expected result is met the owner merges the Goal branch and completes the Goal and its Plan; you never record their completion.
Cards in developer_decision wait for a person; do not move them yourself unless the user tells you to.`;

const reasonText = {
  goal_changed:
    "The Goal changed: classify the cards it holds with edit_kanban_board apply_goal_change.",
  replan_requested: "A card keeps failing and asks to be replanned.",
  change_requested:
    "A user asked to change a running card: resolve it with resolve_change_request.",
  expected_results_open:
    "An expected result of the Goal is unplanned or not_met: add cards that serve it.",
  file_overlap:
    "A card's expected files overlap a running card of another Goal; the later card waits. Reorder or split cards if waiting is not right.",
  goal_unverified:
    "The Goal-level verification rejected the Goal branch: add or replan cards to fix it; the merge is verified again once they are done.",
  verifications_unjudged:
    "The verification of a card, an expected result or the Goal ended without a verdict: reverify it if its failure is passing, or tell the user what to change; do not add cards for it or re-run the card.",
  upstream_regressed:
    "Another Goal merged into this Goal's target and a finished card no longer passes: add cards to fix it.",
  card_yielded:
    "A card agent stopped its card with yield_card: read each yielded card's reason and note on the board. MissingPrerequisite: merge the requests that ask for the same work into one insert_prerequisite call listing every such card. TooLarge: split the card. RuleUnclear: decide or ask the user.",
  question_answered:
    "A domain question was answered with a choice other than the one the work followed, before the merge. The cards it affects wait with a QuestionReconciling hold (running ones were stopped without a failure; done cards stay done). Change, add or split cards for the new choice, then call edit_kanban_board mark_reconciled with the question ids and the cards that may continue; the Goal does not verify or merge until then.",
} as const satisfies { readonly [Reason in KanbanAttentionReason]: string };

/** The automatic follow-up prompt when the loop needs the model. */
export const kanbanAttentionPrompt = (reasons: readonly KanbanAttentionReason[]) =>
  [
    "This is an automatic kanban board follow-up, not a new user request or approval. Read the board with read_kanban_board and handle:",
    ...reasons.map((reason) => `- ${reasonText[reason]}`),
  ].join("\n");
