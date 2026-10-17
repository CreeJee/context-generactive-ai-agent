import {
  Clock,
  Context,
  DateTime,
  Effect,
  Function as EffectFunction,
  Layer,
  Option,
  Result,
  Schema,
} from "effect";
import { Activity, DurableDeferred, Workflow, WorkflowEngine } from "effect/workflow";
import { Database } from "../db/database.ts";
import { AppEvents } from "../events/app-events.ts";
import type { BoardEditRefused } from "../workflow/board-edit.ts";
import type { BoardAuthor, CardStatus } from "../workflow/card.ts";
import { ownerWorkflowEngineLayer } from "../workflow/owner-workflow-engine.ts";
import { OwnerWorkflowStorage, type StoredExecution } from "../workflow/owner-workflow-storage.ts";
import { Workflows } from "../workflow/workflow.ts";

/** What a card waits on a person for. The metadata is safe to show: no provider text or paths. */
export const DecisionKind = Schema.Union([
  /**
   * An attempt's run left a tool whose effect is unknown; the person says what really happened.
   * `toolNames` is empty when the run's records do not name the tools.
   */
  Schema.TaggedStruct("UncertainSideEffect", {
    runId: Schema.String,
    toolNames: Schema.Array(Schema.String),
  }),
  /** Integrating the card into the Goal branch conflicted in these files. */
  Schema.TaggedStruct("IntegrationConflict", { files: Schema.Array(Schema.String) }),
  /** A Goal change whose effect on the card the orchestrator could not judge (NeedsDecision). */
  Schema.TaggedStruct("ImpactUnclear", {
    fromGoalVersion: Schema.Int,
    toGoalVersion: Schema.Int,
  }),
  /** Every attempt of the card failed. */
  Schema.TaggedStruct("RetryExhausted", { attempts: Schema.Int }),
  /**
   * The Goal would merge into a protected branch, which is never automatic. A pull request is
   * offered only when the GitHub CLI was found when the Goal asked.
   */
  Schema.TaggedStruct("ProtectedBranchMerge", {
    targetBranch: Schema.String,
    prAvailable: Schema.Boolean,
  }),
  /** Merging the user's branch into the Goal branch conflicted in these files. */
  Schema.TaggedStruct("MergeConflict", {
    targetBranch: Schema.String,
    files: Schema.Array(Schema.String),
  }),
  /**
   * The card's expected files overlap a card another Goal finished but has not merged yet; the
   * scheduler cannot tell which Goal should go first.
   */
  Schema.TaggedStruct("FileOverlap", {
    otherGoalInstanceId: Schema.String,
    otherCardId: Schema.String,
    files: Schema.Array(Schema.String),
  }),
]);
export type DecisionKind = typeof DecisionKind.Type;

/**
 * The card id of Goal-level requests. They are about the Goal's merge into the user's branch, not
 * a card, so they move no card. A worktree card id cannot start with `@`.
 */
export const goalDecisionCardId = "@goal";

/** Whether a request kind is about one card or the whole Goal. */
export const decisionSubject = (kind: DecisionKind): "card" | "goal" => {
  switch (kind._tag) {
    case "UncertainSideEffect":
    case "IntegrationConflict":
    case "ImpactUnclear":
    case "RetryExhausted":
    case "FileOverlap":
      return "card";
    case "ProtectedBranchMerge":
    case "MergeConflict":
      return "goal";
  }
};

/** A person's answer; its tag must be the request's kind. */
export const DecisionAnswer = Schema.Union([
  Schema.TaggedStruct("UncertainSideEffect", {
    choice: Schema.Literals(["continue", "retry", "stop"]),
  }),
  Schema.TaggedStruct("IntegrationConflict", {
    choice: Schema.Literals(["resolved", "rework", "stop"]),
  }),
  Schema.TaggedStruct("ImpactUnclear", {
    choice: Schema.Literals(["continue", "replace", "stop"]),
  }),
  Schema.TaggedStruct("RetryExhausted", { choice: Schema.Literals(["requeue", "stop"]) }),
  Schema.TaggedStruct("ProtectedBranchMerge", {
    choice: Schema.Literals(["create_pr", "manual_merge"]),
  }),
  Schema.TaggedStruct("MergeConflict", { choice: Schema.Literals(["resolved", "stop"]) }),
  Schema.TaggedStruct("FileOverlap", { choice: Schema.Literals(["wait", "proceed"]) }),
]);
export type DecisionAnswer = typeof DecisionAnswer.Type;

/**
 * Each choice and the card status it leads to; Goal-level choices move no card. The orchestrator
 * reads the answer itself for what to do next (for example `continue` and `retry` both make the
 * card ready again).
 */
export const decisionChoices = {
  UncertainSideEffect: { continue: "ready", retry: "ready", stop: "blocked" },
  IntegrationConflict: { resolved: "verify", rework: "ready", stop: "blocked" },
  ImpactUnclear: { continue: "ready", replace: "blocked", stop: "blocked" },
  RetryExhausted: { requeue: "ready", stop: "blocked" },
  ProtectedBranchMerge: { create_pr: null, manual_merge: null },
  MergeConflict: { resolved: null, stop: null },
  FileOverlap: { wait: "ready", proceed: "ready" },
} as const satisfies {
  readonly [Tag in DecisionAnswer["_tag"]]: Record<
    Extract<DecisionAnswer, { readonly _tag: Tag }>["choice"],
    CardStatus | null
  >;
};

export const answeredCardStatus = (answer: DecisionAnswer): CardStatus | null => {
  switch (answer._tag) {
    case "UncertainSideEffect":
      return decisionChoices.UncertainSideEffect[answer.choice];
    case "IntegrationConflict":
      return decisionChoices.IntegrationConflict[answer.choice];
    case "ImpactUnclear":
      return decisionChoices.ImpactUnclear[answer.choice];
    case "RetryExhausted":
      return decisionChoices.RetryExhausted[answer.choice];
    case "ProtectedBranchMerge":
      return decisionChoices.ProtectedBranchMerge[answer.choice];
    case "MergeConflict":
      return decisionChoices.MergeConflict[answer.choice];
    case "FileOverlap":
      return decisionChoices.FileOverlap[answer.choice];
  }
};

/** Why a wait ended without an answer. A close is never an answer, and never a refusal. */
export const DecisionCloseReason = Schema.Literals([
  "orchestrator_cancelled",
  "goal_replaced",
  "card_stopped",
]);
export type DecisionCloseReason = typeof DecisionCloseReason.Type;

export type DecisionState =
  | { readonly _tag: "Pending" }
  | { readonly _tag: "Answered"; readonly answer: DecisionAnswer }
  | { readonly _tag: "Closed"; readonly reason: DecisionCloseReason | null };

export interface HumanDecisionRequest {
  readonly requestId: string;
  readonly sessionId: string;
  readonly goalInstanceId: string;
  readonly cardId: string;
  readonly kind: DecisionKind;
  readonly createdAt: number;
  readonly state: DecisionState;
}

/** An unanswered request in a project's inbox, with names to show it by. */
export interface DecisionInboxItem extends HumanDecisionRequest {
  readonly sessionTitle: string | null;
  readonly cardTitle: string;
}

/** What the orchestrator asks. `key` is stable per occasion, so a retried request is the same one. */
export interface DecisionRequestInput {
  readonly sessionId: string;
  readonly goalInstanceId: string;
  readonly cardId: string;
  readonly key: string;
  readonly kind: DecisionKind;
  /** Recorded on the card's move to `human_decision`. */
  readonly author: BoardAuthor;
}

/** A person's answer, admitted only when it names the request's own session, Goal and card. */
export interface DecisionAnswerInput {
  readonly sessionId: string;
  readonly goalInstanceId: string;
  readonly cardId: string;
  readonly requestId: string;
  readonly answer: DecisionAnswer;
}

/** Which open waits a close ends. */
export type DecisionCloseScope =
  | { readonly _tag: "Request"; readonly requestId: string }
  | {
      readonly _tag: "Card";
      readonly sessionId: string;
      readonly goalInstanceId: string;
      readonly cardId: string;
    }
  | { readonly _tag: "Goal"; readonly sessionId: string; readonly goalInstanceId: string };

export class HumanDecisionRefused extends Schema.TaggedError<HumanDecisionRefused>()(
  "HumanDecisionRefused",
  {
    reason: Schema.Literals([
      "card_missing",
      "goal_superseded",
      "request_missing",
      "request_mismatch",
      "request_closed",
      "answer_invalid",
      "answer_conflict",
    ]),
  },
) {}

const HumanDecisionPayload = Schema.Struct({
  sessionId: Schema.String,
  goalInstanceId: Schema.String,
  cardId: Schema.String,
  key: Schema.String,
  kind: DecisionKind,
  createdAt: Schema.Finite,
});
type HumanDecisionPayload = typeof HumanDecisionPayload.Type;

const HumanDecisionExecution = Workflow.make("HumanDecisionExecution", {
  payload: HumanDecisionPayload,
  success: Schema.Struct({ answer: DecisionAnswer, applied: Schema.Boolean }),
  idempotencyKey: ({ sessionId, goalInstanceId, cardId, key }) =>
    [sessionId, goalInstanceId, cardId, key].join("\u0000"),
});

const DecisionAnswered = DurableDeferred.make("HumanDecision/Answer", { success: DecisionAnswer });

/**
 * Moves the answered card as the user. A card that left `human_decision`, or a Goal that was
 * replaced meanwhile, keeps the answer but moves nothing; a Goal-level answer has no card.
 */
const applyAnswer = (payload: HumanDecisionPayload, answer: DecisionAnswer) =>
  Effect.gen(function* () {
    const workflows = yield* Workflows;
    const to = answeredCardStatus(answer);
    if (
      to === null ||
      (yield* workflows.goalInstanceId(payload.sessionId)) !== payload.goalInstanceId
    )
      return false;
    return yield* workflows
      .transitionCard(
        payload.sessionId,
        {
          cardId: payload.cardId,
          from: "human_decision",
          to,
          detail: `card ${payload.cardId} decided: ${answer.choice}`,
        },
        { _tag: "User" },
      )
      .pipe(
        Effect.as(true),
        Effect.catchTag("BoardEditRefused", () => Effect.succeed(false)),
      );
  });

const decisionHandler = (payload: HumanDecisionPayload) =>
  Effect.gen(function* () {
    const answer = yield* DurableDeferred.await(DecisionAnswered);
    const applied = yield* Activity.make({
      name: "HumanDecision/ApplyAnswer",
      success: Schema.Boolean,
      execute: applyAnswer(payload, answer),
    });
    return { answer, applied };
  });

const StoredAnswer = Schema.TaggedStruct("Success", { value: DecisionAnswer });
const ClosureRow = Schema.Struct({ reason: DecisionCloseReason });
const SessionRow = Schema.Struct({ id: Schema.String, title: Schema.NullOr(Schema.String) });
// Synchronous codecs at the native SQLite boundary; rows were written by this owner.
const decodeClosure = EffectFunction.flow(
  Schema.decodeUnknownResult(Schema.UndefinedOr(ClosureRow)),
  Result.getOrThrow,
);
const decodeSessions = EffectFunction.flow(
  Schema.decodeUnknownResult(Schema.Array(SessionRow)),
  Result.getOrThrow,
);

/** An answer must be for the request's kind; a pull request needs the GitHub CLI. */
const answerFits = (kind: DecisionKind, answer: DecisionAnswer) => {
  switch (kind._tag) {
    case "ProtectedBranchMerge":
      return (
        answer._tag === "ProtectedBranchMerge" &&
        (answer.choice !== "create_pr" || kind.prAvailable)
      );
    default:
      return kind._tag === answer._tag;
  }
};

const sameAnswer = (left: DecisionAnswer, right: DecisionAnswer) =>
  left._tag === right._tag && left.choice === right.choice;

const make = Effect.gen(function* () {
  const engine = yield* WorkflowEngine.WorkflowEngine;
  const storage = yield* OwnerWorkflowStorage;
  const workflows = yield* Workflows;
  const { sqlite } = yield* Database;
  // Requests ride on board changes, so pages refresh them with the board.
  const events = yield* AppEvents;
  const provideEngine = <A, E>(effect: Effect.Effect<A, E, WorkflowEngine.WorkflowEngine>) =>
    Effect.provideService(effect, WorkflowEngine.WorkflowEngine, engine);

  const closure = sqlite.prepare(
    "SELECT reason FROM human_decision_closures WHERE execution_id = ?",
  );
  const recordClosure = sqlite.prepare(
    "INSERT OR IGNORE INTO human_decision_closures (execution_id, reason, closed_at) VALUES (?, ?, ?)",
  );
  const projectSessions = sqlite.prepare("SELECT id, title FROM sessions WHERE project_id = ?");

  const decoded = (execution: StoredExecution) =>
    execution.workflowName === HumanDecisionExecution._tag
      ? Result.getSuccess(Schema.decodeUnknownResult(HumanDecisionPayload)(execution.payload))
      : Option.none();

  const storedAnswer = (executionId: string) =>
    Option.flatMap(storage.deferredResult(executionId, DecisionAnswered.name), (stored) =>
      Option.map(
        Result.getSuccess(Schema.decodeUnknownResult(StoredAnswer)(stored)),
        (exit) => exit.value,
      ),
    );

  const stateOf = (execution: StoredExecution): DecisionState => {
    const answer = storedAnswer(execution.executionId);
    if (Option.isSome(answer)) return { _tag: "Answered", answer: answer.value };
    const closed = decodeClosure(closure.get(execution.executionId));
    if (closed !== undefined) return { _tag: "Closed", reason: closed.reason };
    return execution.status === "interrupted"
      ? { _tag: "Closed", reason: null }
      : { _tag: "Pending" };
  };

  const view = (
    execution: StoredExecution,
    payload: HumanDecisionPayload,
  ): HumanDecisionRequest => ({
    requestId: execution.executionId,
    sessionId: payload.sessionId,
    goalInstanceId: payload.goalInstanceId,
    cardId: payload.cardId,
    kind: payload.kind,
    createdAt: payload.createdAt,
    state: stateOf(execution),
  });

  const read = (requestId: string) =>
    Option.flatMap(storage.execution(requestId), (execution) =>
      Option.map(decoded(execution), (payload) => ({ execution, payload })),
    );

  /** Waits that are still open: not answered and not closed. */
  const open = () =>
    storage.pendingExecutions(HumanDecisionExecution._tag).flatMap((execution) =>
      Option.match(decoded(execution), {
        onNone: () => [],
        onSome: (payload) => {
          const request = view(execution, payload);
          return request.state._tag === "Pending" ? [request] : [];
        },
      }),
    );

  /** A Goal instance's requests in any state, newest first. */
  const ofGoal = (sessionId: string, goalInstanceId: string) =>
    storage
      .workflowExecutions(HumanDecisionExecution._tag)
      .flatMap((execution) =>
        Option.match(decoded(execution), {
          onNone: () => [],
          onSome: (payload) =>
            payload.sessionId === sessionId && payload.goalInstanceId === goalInstanceId
              ? [view(execution, payload)]
              : [],
        }),
      )
      .sort((left, right) => right.createdAt - left.createdAt);

  const pointer = (sessionId: string) => workflows.goalInstanceId(sessionId);

  /** Records why, then interrupts. A restart finishes a close whose interrupt did not happen. */
  const closeOne = (
    request: Pick<HumanDecisionRequest, "requestId" | "sessionId">,
    reason: DecisionCloseReason,
  ) =>
    Effect.gen(function* () {
      const now = DateTime.formatIso(DateTime.makeUnsafe(yield* Clock.currentTimeMillis));
      recordClosure.run(request.requestId, reason, now);
      yield* provideEngine(HumanDecisionExecution.interrupt(request.requestId));
      events.publishSession(request.sessionId, "run-state");
    });

  const closeWhere = (
    matches: (request: HumanDecisionRequest) => boolean,
    reason: DecisionCloseReason,
  ) =>
    Effect.gen(function* () {
      const targets = open().filter(matches);
      yield* Effect.forEach(targets, (request) => closeOne(request, reason), {
        discard: true,
      });
      return targets.length;
    });

  const closeSuperseded = (sessionId: string) =>
    Effect.gen(function* () {
      const current = yield* pointer(sessionId);
      return yield* closeWhere(
        (request) => request.sessionId === sessionId && request.goalInstanceId !== current,
        "goal_replaced",
      );
    });

  /** Open requests of the session's current Goal, oldest first. */
  const pendingOf = (sessionIds: ReadonlySet<string>) =>
    Effect.gen(function* () {
      const requests = open().filter((request) => sessionIds.has(request.sessionId));
      const current = new Map<string, string | null>();
      for (const sessionId of new Set(requests.map((request) => request.sessionId)))
        current.set(sessionId, yield* pointer(sessionId));
      return requests
        .filter((request) => current.get(request.sessionId) === request.goalInstanceId)
        .sort((left, right) => left.createdAt - right.createdAt);
    });

  // Finish closes that a crash interrupted, and close waits whose Goal was replaced meanwhile.
  yield* Effect.forEach(
    storage.pendingExecutions(HumanDecisionExecution._tag),
    (execution) =>
      decodeClosure(closure.get(execution.executionId)) === undefined
        ? Effect.void
        : provideEngine(HumanDecisionExecution.interrupt(execution.executionId)),
    { discard: true },
  );
  yield* Effect.forEach(new Set(open().map((request) => request.sessionId)), closeSuperseded, {
    discard: true,
  });

  return {
    /**
     * Moves the card to `human_decision` and starts a durable wait for the answer. A request with
     * the same session, Goal, card and key is the existing one, whatever its state.
     */
    request: (
      input: DecisionRequestInput,
    ): Effect.Effect<HumanDecisionRequest, HumanDecisionRefused | BoardEditRefused> =>
      Effect.gen(function* () {
        const payload: HumanDecisionPayload = {
          sessionId: input.sessionId,
          goalInstanceId: input.goalInstanceId,
          cardId: input.cardId,
          key: input.key,
          kind: input.kind,
          createdAt: yield* Clock.currentTimeMillis,
        };
        const requestId = yield* HumanDecisionExecution.executionId(payload);
        const existing = read(requestId);
        if (Option.isSome(existing)) return view(existing.value.execution, existing.value.payload);
        if ((yield* pointer(input.sessionId)) !== input.goalInstanceId)
          return yield* HumanDecisionRefused.make({ reason: "goal_superseded" });
        switch (decisionSubject(input.kind)) {
          case "goal":
            if (input.cardId !== goalDecisionCardId)
              return yield* HumanDecisionRefused.make({ reason: "request_mismatch" });
            break;
          case "card": {
            const card = (yield* workflows.get(input.sessionId)).plan?.steps.find(
              (step) => step.id === input.cardId,
            );
            if (card === undefined)
              return yield* HumanDecisionRefused.make({ reason: "card_missing" });
            // The card moves first: a wait never exists for a card the orchestrator still runs.
            if (card.status !== "human_decision")
              yield* workflows.transitionCard(
                input.sessionId,
                {
                  cardId: input.cardId,
                  from: card.status,
                  to: "human_decision",
                  detail: `card ${input.cardId} waits for a decision: ${input.kind._tag}`,
                },
                input.author,
              );
          }
        }
        yield* provideEngine(HumanDecisionExecution.execute(payload, { discard: true }));
        events.publishSession(input.sessionId, "run-state");
        // A concurrent request with the same key may have admitted first; its payload wins.
        return yield* Option.match(read(requestId), {
          onNone: () => Effect.die(new Error("human decision was not admitted")),
          onSome: ({ execution, payload: stored }) => Effect.succeed(view(execution, stored)),
        });
      }),

    /**
     * Completes the wait with a person's answer and moves the card. The same answer again is
     * accepted; a different one is refused. Closed requests and other Goals' requests are refused.
     */
    answer: (input: DecisionAnswerInput) =>
      Effect.gen(function* () {
        const found = read(input.requestId);
        if (Option.isNone(found))
          return yield* HumanDecisionRefused.make({ reason: "request_missing" });
        const { execution, payload } = found.value;
        if (
          payload.sessionId !== input.sessionId ||
          payload.goalInstanceId !== input.goalInstanceId ||
          payload.cardId !== input.cardId
        )
          return yield* HumanDecisionRefused.make({ reason: "request_mismatch" });
        if (!answerFits(payload.kind, input.answer))
          return yield* HumanDecisionRefused.make({ reason: "answer_invalid" });
        const settle = Effect.gen(function* () {
          const stored = storedAnswer(execution.executionId);
          if (Option.isNone(stored)) return yield* Effect.die(new Error("answer not stored"));
          if (!sameAnswer(stored.value, input.answer))
            return yield* HumanDecisionRefused.make({ reason: "answer_conflict" });
          // Joins the run, so the card has moved when the answer returns.
          yield* provideEngine(HumanDecisionExecution.execute(payload)).pipe(Effect.ignore);
          return yield* Option.match(read(input.requestId), {
            onNone: () => Effect.die(new Error("human decision disappeared")),
            onSome: (current) => Effect.succeed(view(current.execution, current.payload)),
          });
        });
        const state = stateOf(execution);
        switch (state._tag) {
          case "Answered":
            return yield* settle;
          case "Closed":
            return yield* HumanDecisionRefused.make({ reason: "request_closed" });
          case "Pending":
            break;
        }
        if ((yield* pointer(input.sessionId)) !== payload.goalInstanceId) {
          yield* closeOne(input, "goal_replaced");
          return yield* HumanDecisionRefused.make({ reason: "goal_superseded" });
        }
        const token = DurableDeferred.tokenFromExecutionId(DecisionAnswered, {
          workflow: HumanDecisionExecution,
          executionId: execution.executionId,
        });
        yield* provideEngine(
          DurableDeferred.succeed(DecisionAnswered, { token, value: input.answer }),
        );
        // Two different answers may race; the stored one decides, and the other is a conflict.
        const settled = yield* settle;
        events.publishSession(input.sessionId, "run-state");
        return settled;
      }),

    /** Ends open waits without an answer. Returns how many it closed. */
    close: (scope: DecisionCloseScope, reason: DecisionCloseReason) => {
      switch (scope._tag) {
        case "Request":
          return closeWhere((request) => request.requestId === scope.requestId, reason);
        case "Card":
          return closeWhere(
            (request) =>
              request.sessionId === scope.sessionId &&
              request.goalInstanceId === scope.goalInstanceId &&
              request.cardId === scope.cardId,
            reason,
          );
        case "Goal":
          return closeWhere(
            (request) =>
              request.sessionId === scope.sessionId &&
              request.goalInstanceId === scope.goalInstanceId,
            reason,
          );
      }
    },

    /** Closes the session's open waits whose Goal is no longer the session's current one. */
    closeSuperseded,

    /** A request in any state, for the orchestrator to read the answer after the card moved. */
    get: (requestId: string) =>
      Effect.sync(() =>
        Option.map(read(requestId), ({ execution, payload }) => view(execution, payload)),
      ),

    /** A card's requests in any state, newest first. */
    forCard: (sessionId: string, goalInstanceId: string, cardId: string) =>
      Effect.sync(() =>
        ofGoal(sessionId, goalInstanceId).filter((request) => request.cardId === cardId),
      ),

    /** A Goal instance's requests in any state, newest first, for the loop to take up answers. */
    forGoal: (sessionId: string, goalInstanceId: string) =>
      Effect.sync(() => ofGoal(sessionId, goalInstanceId)),

    /** Unanswered requests of the session's current Goal, oldest first. */
    pending: (sessionId: string) => pendingOf(new Set([sessionId])),

    /** Unanswered requests across the project's sessions and their current Goals, oldest first. */
    inbox: (projectId: string) =>
      Effect.gen(function* () {
        const sessions = decodeSessions(projectSessions.all(projectId));
        const titles = new Map(sessions.map((session) => [session.id, session.title]));
        const requests = yield* pendingOf(new Set(titles.keys()));
        const cardTitles = new Map<string, Map<string, string>>();
        for (const sessionId of new Set(requests.map((request) => request.sessionId))) {
          const steps = (yield* workflows.get(sessionId)).plan?.steps ?? [];
          cardTitles.set(sessionId, new Map(steps.map((step) => [step.id, step.title])));
        }
        return requests.map((request): DecisionInboxItem => ({
          ...request,
          sessionTitle: titles.get(request.sessionId) ?? null,
          cardTitle:
            cardTitles.get(request.sessionId)?.get(request.cardId) ??
            (request.cardId === goalDecisionCardId ? "Goal" : request.cardId),
        }));
      }),
  };
});

/**
 * Durable `human_decision` waits of kanban cards. Each wait is an Effect Workflow whose answer is a
 * schema-typed DurableDeferred, so a restart resumes it; a close interrupts it.
 */
export class HumanDecisions extends Context.Service<HumanDecisions, Effect.Success<typeof make>>()(
  "memory-agent/kanban/human-decision/HumanDecisions",
) {
  static readonly layer = Layer.merge(
    Layer.effect(HumanDecisions, make),
    HumanDecisionExecution.toLayer(decisionHandler),
  ).pipe(
    Layer.provide([Workflows.layer, AppEvents.layer]),
    Layer.provideMerge(ownerWorkflowEngineLayer),
  );
}
