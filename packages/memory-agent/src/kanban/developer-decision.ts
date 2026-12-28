import {
  Array as EffectArray,
  Clock,
  Context,
  Data,
  DateTime,
  Effect,
  Layer,
  Match,
  Option,
  Schema,
} from "effect";
import { SqlClient, type Statement } from "effect/sql";
import { Activity, DurableDeferred, Workflow, WorkflowEngine } from "effect/workflow";
import { AppEvents } from "../events/app-events.ts";
import { KanbanStorageFailed, KanbanStorageReason } from "./card-attempts.ts";
import { BoardAuthor, type CardStatus } from "../workflow/card.ts";
import {
  ownerWorkflowEngineLayer,
  suspendedRetrySchedule,
} from "../workflow/owner-workflow-engine.ts";
import { executionSubjects } from "../workflow/execution-subjects.ts";
import { currentStatesSql } from "../workflow/state-rows.ts";
import {
  OwnerWorkflowAdmission,
  OwnerWorkflowAdmissionResult,
} from "../workflow/owner-workflow-storage.ts";
import { Workflows, WorkflowStorageError } from "../workflow/workflow.ts";
import {
  DecisionAnswer,
  DecisionCloseReason,
  DecisionInboxItem,
  type DecisionState as DecisionStateCases,
  goalDecisionCardId,
  DeveloperDecisionRequest,
  preReleaseChoices,
} from "./contracts.ts";
import {
  DecisionKind,
  DeveloperDecisionPayload,
  developerDecisionWorkflow,
} from "./developer-decision-schema.ts";

export { DecisionKind } from "./developer-decision-schema.ts";
export {
  DecisionAnswer,
  DecisionCloseReason,
  type DecisionInboxItem,
  goalDecisionCardId,
  type DeveloperDecisionRequest,
};

/** The kind's tag, as the card's history and pages name it. */
export const decisionKindName = DecisionKind.match({
  IntegrationConflict: () => "IntegrationConflict" as const,
  ImpactUnclear: () => "ImpactUnclear" as const,
  RetryExhausted: () => "RetryExhausted" as const,
  ProtectedBranchMerge: () => "ProtectedBranchMerge" as const,
  MergeConflict: () => "MergeConflict" as const,
  FileOverlap: () => "FileOverlap" as const,
  SpecCheckRejected: () => "SpecCheckRejected" as const,
  PreReleaseReview: () => "PreReleaseReview" as const,
});

/** Whether a request kind is about one card or the whole Goal. */
const decisionSubject: (kind: DecisionKind) => "card" | "goal" = DecisionKind.match({
  IntegrationConflict: () => "card" as const,
  ImpactUnclear: () => "card" as const,
  RetryExhausted: () => "card" as const,
  FileOverlap: () => "card" as const,
  ProtectedBranchMerge: () => "goal" as const,
  MergeConflict: () => "goal" as const,
  SpecCheckRejected: () => "goal" as const,
  PreReleaseReview: () => "goal" as const,
});

/** The answer's tag; it names the request kind the answer is for. */
const decisionAnswerName = DecisionAnswer.match({
  IntegrationConflict: () => "IntegrationConflict" as const,
  ImpactUnclear: () => "ImpactUnclear" as const,
  RetryExhausted: () => "RetryExhausted" as const,
  ProtectedBranchMerge: () => "ProtectedBranchMerge" as const,
  MergeConflict: () => "MergeConflict" as const,
  FileOverlap: () => "FileOverlap" as const,
  SpecCheckRejected: () => "SpecCheckRejected" as const,
  PreReleaseReview: () => "PreReleaseReview" as const,
});

/**
 * Each choice and the card status it leads to; Goal-level choices move no card. The orchestrator
 * reads the answer itself for what to do next (for example `wait` and `proceed` both make the
 * card ready again).
 */
export const decisionChoices = {
  IntegrationConflict: { resolved: "verify", rework: "ready", stop: "blocked" },
  ImpactUnclear: { continue: "ready", replace: "blocked", stop: "blocked" },
  RetryExhausted: { requeue: "ready", stop: "blocked" },
  ProtectedBranchMerge: { create_pr: null, manual_merge: null },
  MergeConflict: { resolved: null, stop: null },
  FileOverlap: { wait: "ready", proceed: "ready" },
  SpecCheckRejected: { redesign: null, update_wiki: null },
  PreReleaseReview: { merge: null, create_pr: null, manual_merge: null, rework: null },
} as const satisfies {
  readonly [Tag in keyof typeof DecisionAnswer.cases]: Record<
    (typeof DecisionAnswer.cases)[Tag]["to"]["fields"]["choice"]["Type"],
    CardStatus | null
  >;
};

export const answeredCardStatus: (answer: DecisionAnswer) => CardStatus | null =
  DecisionAnswer.match({
    IntegrationConflict: ({ choice }) => decisionChoices.IntegrationConflict[choice],
    ImpactUnclear: ({ choice }) => decisionChoices.ImpactUnclear[choice],
    RetryExhausted: ({ choice }) => decisionChoices.RetryExhausted[choice],
    ProtectedBranchMerge: ({ choice }) => decisionChoices.ProtectedBranchMerge[choice],
    MergeConflict: ({ choice }) => decisionChoices.MergeConflict[choice],
    FileOverlap: ({ choice }) => decisionChoices.FileOverlap[choice],
    SpecCheckRejected: ({ choice }) => decisionChoices.SpecCheckRejected[choice],
    PreReleaseReview: ({ choice }) => decisionChoices.PreReleaseReview[choice],
  });

/** Where a request stands (`contracts.ts`). */
export type DecisionState = DecisionStateCases;
export const DecisionState = Data.taggedEnum<DecisionState>();

/**
 * What a request asks about, one case per kind. The same occasion of a card is the same request,
 * however its facts changed meanwhile.
 */
export type DecisionOccasion = Data.TaggedEnum<{
  IntegrationConflict: { readonly attemptNo: number; readonly answered: number };
  ImpactUnclear: { readonly fromVersion: number; readonly toVersion: number };
  RetryExhausted: { readonly attemptNo: number };
  ProtectedBranchMerge: { readonly head: string };
  MergeConflict: { readonly goalHead: string; readonly targetHead: string };
  FileOverlap: { readonly otherGoalInstanceId: string };
  SpecCheckRejected: { readonly answered: number };
  /**
   * Keyed by the Goal head, so a rework's new head asks anew, and by the Goal's closed reviews,
   * so a review a 4-A answer closed is asked anew at the same head.
   */
  PreReleaseReview: { readonly head: string; readonly closed: number };
}>;
export const DecisionOccasion = Data.taggedEnum<DecisionOccasion>();

/** The occasion's part of the request's identity, in the form stored requests already use. */
const occasionKey = (occasion: DecisionOccasion) =>
  Match.valueTags(occasion, {
    IntegrationConflict: ({ attemptNo, answered }) =>
      `integration_conflict:${attemptNo}:${answered}`,
    ImpactUnclear: ({ fromVersion, toVersion }) => `impact_unclear:${fromVersion}:${toVersion}`,
    RetryExhausted: ({ attemptNo }) => `retry_exhausted:${attemptNo}`,
    ProtectedBranchMerge: ({ head }) => `protected_branch:${head}`,
    MergeConflict: ({ goalHead, targetHead }) => `merge_conflict:${goalHead}:${targetHead}`,
    FileOverlap: ({ otherGoalInstanceId }) => `file_overlap:${otherGoalInstanceId}`,
    SpecCheckRejected: ({ answered }) => `spec_check_rejected:${answered}`,
    PreReleaseReview: ({ head, closed }) => `pre_release_review:${head}:${closed}`,
  });

/** An occasion and the facts seen at it, both of one kind. */
export type DecisionAsked = {
  readonly [Tag in DecisionKind["_tag"]]: {
    readonly occasion: Extract<DecisionOccasion, { readonly _tag: Tag }>;
    readonly kind: Extract<DecisionKind, { readonly _tag: Tag }>;
  };
}[DecisionKind["_tag"]];

/** What the orchestrator asks. Asking the same occasion again adds changed facts to its request. */
export type DecisionRequestInput = DecisionAsked & {
  readonly sessionId: string;
  readonly goalInstanceId: string;
  readonly cardId: string;
  /** Recorded on the card's move to `developer_decision`. */
  readonly author: BoardAuthor;
};

/** A person's answer, admitted only when it names the request's own session, Goal and card. */
export interface DecisionAnswerInput {
  readonly sessionId: string;
  readonly goalInstanceId: string;
  readonly cardId: string;
  readonly requestId: string;
  /** The facts the person answered; older ones than the latest are refused. */
  readonly factsSeq: number;
  readonly answer: DecisionAnswer;
}

/** Which requests a read, a count or a close is about. */
export type DecisionScope = Data.TaggedEnum<{
  Request: { readonly requestId: string };
  Card: {
    readonly sessionId: string;
    readonly goalInstanceId: string;
    readonly cardId: string;
  };
  Goal: { readonly sessionId: string; readonly goalInstanceId: string };
}>;
export const DecisionScope = Data.taggedEnum<DecisionScope>();

export class DeveloperDecisionRefused extends Schema.TaggedError<
  DeveloperDecisionRefused,
  { readonly brand: unique symbol }
>()("DeveloperDecisionRefused", {
  reason: Schema.Literals([
    "card_missing",
    "goal_superseded",
    "request_missing",
    "request_mismatch",
    "request_closed",
    "answer_invalid",
    "answer_conflict",
    "facts_changed",
  ]),
}) {}

const DeveloperDecisionExecution = Workflow.make(developerDecisionWorkflow, {
  payload: DeveloperDecisionPayload,
  success: Schema.Struct({ answer: DecisionAnswer, applied: Schema.Boolean }),
  error: WorkflowStorageError,
  idempotencyKey: ({ sessionId, goalInstanceId, cardId, key }) =>
    [sessionId, goalInstanceId, cardId, key].join("\u0000"),
  suspendedRetrySchedule,
});

const DecisionAnswered = DurableDeferred.make("HumanDecision/Answer", { success: DecisionAnswer });

/**
 * Moves the answered card as the user. A card that left `developer_decision`, or a Goal that was
 * replaced meanwhile, keeps the answer but moves nothing; a Goal-level answer has no card.
 */
const applyAnswer = (payload: DeveloperDecisionPayload, answer: DecisionAnswer) =>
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
          from: "developer_decision",
          to,
          detail: `card ${payload.cardId} decided: ${answer.choice}`,
        },
        BoardAuthor.cases.User.make({}),
      )
      .pipe(
        Effect.as(true),
        Effect.catchTag("BoardEditRefused", () => Effect.succeed(false)),
      );
  });

const decisionHandler = (payload: DeveloperDecisionPayload) =>
  Effect.gen(function* () {
    const answer = yield* DurableDeferred.await(DecisionAnswered);
    const applied = yield* Activity.make({
      name: "HumanDecision/ApplyAnswer",
      success: Schema.Boolean,
      error: WorkflowStorageError,
      execute: applyAnswer(payload, answer),
    });
    return { answer, applied };
  });

const encodeKind = Schema.encodeEffect(Schema.fromJsonString(DecisionKind));

/** A stored request and the payload key its execution is identified by. */
const StoredRequest = Schema.Struct({ key: Schema.String, request: DeveloperDecisionRequest });
/** An answered request and its answer. */
const AnsweredRequest = Schema.Struct({
  request: DeveloperDecisionRequest,
  answer: DecisionAnswer,
});
/** The one row an aggregate query returns, its JSON under `value`. */
const AggregateRow = Schema.Tuple([Schema.Struct({ value: Schema.String })]);
const CountRow = Schema.Tuple([Schema.Struct({ count: Schema.Int })]);
const OverlapChoiceRow = Schema.Struct({ choice: Schema.Literals(["wait", "proceed"]) });
const RequestIdRow = Schema.Struct({ requestId: Schema.String });

/** An answer must be for the request's kind; a pull request needs the GitHub CLI. */
const answerFits = (kind: DecisionKind, answer: DecisionAnswer) =>
  DecisionKind.matchOrElse(
    kind,
    {
      ProtectedBranchMerge: ({ prAvailable }) =>
        DecisionAnswer.guards.ProtectedBranchMerge(answer) &&
        (answer.choice !== "create_pr" || prAvailable),
      PreReleaseReview: (facts) =>
        DecisionAnswer.guards.PreReleaseReview(answer) &&
        preReleaseChoices(facts).includes(answer.choice),
    },
    (other) => DecisionAnswer.guards[decisionKindName(other)](answer),
  );

const sameAnswer = (left: DecisionAnswer, right: DecisionAnswer) =>
  DecisionAnswer.guards[decisionAnswerName(left)](right) && left.choice === right.choice;

const make = Effect.gen(function* () {
  const engine = yield* WorkflowEngine.WorkflowEngine;
  const admission = yield* OwnerWorkflowAdmission;
  const workflows = yield* Workflows;
  const sql = yield* SqlClient.SqlClient;
  const subjects = yield* executionSubjects;
  // Requests ride on board changes, so pages refresh them with the board.
  const events = yield* AppEvents;
  const provideEngine = <A, E>(effect: Effect.Effect<A, E, WorkflowEngine.WorkflowEngine>) =>
    Effect.provideService(effect, WorkflowEngine.WorkflowEngine, engine);
  const storageFailed = <C>(cause: C) =>
    KanbanStorageFailed.make({
      operation: "decision",
      reason: KanbanStorageReason.cases.Storage.make({}),
      cause,
    });
  const stored = <A, E>(effect: Effect.Effect<A, E>) => Effect.mapError(effect, storageFailed);
  /** A request or answer this owner just stored is not there to read back. */
  const missing = KanbanStorageFailed.make({
    operation: "decision",
    reason: KanbanStorageReason.cases.Missing.make({}),
  });
  const decoded =
    <S extends Schema.Top & { readonly DecodingServices: never }>(schema: S) =>
    <A, E>(query: Effect.Effect<ReadonlyArray<A>, E>) =>
      stored(Effect.flatMap(query, Schema.decodeUnknownEffect(Schema.Array(schema))));
  /** Decodes the JSON an aggregate query builds, such as an array with one element per request. */
  const aggregated =
    <S extends Schema.Top & { readonly DecodingServices: never }>(schema: S) =>
    <A, E>(query: Effect.Effect<ReadonlyArray<A>, E>) =>
      stored(
        Effect.flatMap(query, Schema.decodeUnknownEffect(AggregateRow)).pipe(
          Effect.flatMap(([row]) => Schema.decodeEffect(Schema.fromJsonString(schema))(row.value)),
        ),
      );

  /**
   * Every stored request as one row `request`: its identity from the payload, its latest facts,
   * and where it stands. A stored answer decides over a close, and an interrupt with no recorded
   * reason is a close too.
   */
  const decisionRequests = sql`(
    SELECT e.execution_id AS request_id,
      e.payload_json ->> '$.sessionId' AS session_id,
      e.payload_json ->> '$.goalInstanceId' AS goal_instance_id,
      e.payload_json ->> '$.cardId' AS card_id,
      e.payload_json ->> '$.key' AS key,
      e.status AS execution_status,
      facts.seq AS facts_seq,
      facts.kind_json,
      coalesce(e.created_at, facts.observed_at) AS created_at,
      CASE
        WHEN answer.execution_id IS NOT NULL THEN 'Answered'
        WHEN closure.execution_id IS NOT NULL OR e.status = 'interrupted' THEN 'Closed'
        ELSE 'Pending'
      END AS state,
      answer.exit_json -> '$.value' AS answer_json,
      closure.reason AS close_reason
    FROM owner_workflow_executions e
    JOIN human_decision_facts facts ON facts.execution_id = e.execution_id
      AND facts.seq = (SELECT max(latest.seq) FROM human_decision_facts latest
        WHERE latest.execution_id = e.execution_id)
    LEFT JOIN owner_workflow_deferreds answer ON answer.execution_id = e.execution_id
      AND answer.deferred_name = ${DecisionAnswered.name}
      AND answer.exit_json ->> '$._tag' = 'Success'
    LEFT JOIN human_decision_closures closure ON closure.execution_id = e.execution_id
    WHERE e.workflow_name = ${developerDecisionWorkflow}) request`;
  /** A `request` row as the `DeveloperDecisionRequest` JSON. */
  const requestJson = sql.literal(`json_object(
    'requestId', request.request_id,
    'sessionId', request.session_id,
    'goalInstanceId', request.goal_instance_id,
    'cardId', request.card_id,
    'kind', json(CASE
      WHEN request.kind_json ->> '$.type' = 'PreReleaseReview'
        AND json_type(request.kind_json, '$.vocabularyChanges') IS NULL
        AND json_type(request.kind_json, '$.glossaryChanges') IS NOT NULL
      THEN json_remove(
        json_set(request.kind_json, '$.vocabularyChanges', request.kind_json -> '$.glossaryChanges'),
        '$.glossaryChanges'
      )
      ELSE request.kind_json
    END),
    'factsSeq', request.facts_seq,
    'factsChanged', json(CASE WHEN request.facts_seq > 1 THEN 'true' ELSE 'false' END),
    'createdAt', request.created_at,
    'state', json(CASE request.state
      WHEN 'Answered' THEN json_object('type', 'Answered', 'answer', json(request.answer_json))
      WHEN 'Closed' THEN json_object('type', 'Closed', 'reason', request.close_reason)
      ELSE json_object('type', 'Pending')
    END))`);
  /** Waits that are still open: not answered, not closed, and not interrupted. */
  const openRequest = sql.literal(
    `request.state = 'Pending' AND request.execution_status IN ('running', 'suspended')`,
  );
  /** The request's Goal is still its session's current Goal. */
  const currentGoal = sql.literal(`EXISTS (SELECT 1 FROM workflow_goal_identities identity
    WHERE identity.session_id = request.session_id
      AND identity.goal_instance_id = request.goal_instance_id)`);
  const replacedGoal: Condition = sql`NOT ${currentGoal}`;
  const answered = sql.literal(`request.state = 'Answered'`);
  const oldestFirst = sql.literal(`request.created_at, request.request_id`);
  const newestFirst = sql.literal(`request.created_at DESC, request.request_id`);
  type Condition = Statement.Fragment;
  const inScope = (scope: DecisionScope): Condition =>
    DecisionScope.$match(scope, {
      Request: ({ requestId }): Condition => sql`request.request_id = ${requestId}`,
      Card: ({ sessionId, goalInstanceId, cardId }): Condition =>
        sql`request.session_id = ${sessionId} AND request.goal_instance_id = ${goalInstanceId}
          AND request.card_id = ${cardId}`,
      Goal: ({ sessionId, goalInstanceId }): Condition =>
        sql`request.session_id = ${sessionId} AND request.goal_instance_id = ${goalInstanceId}`,
    });
  const ofKind = (kinds: EffectArray.NonEmptyReadonlyArray<DecisionKind["_tag"]>): Condition =>
    sql`request.kind_json ->> '$.type' IN ${sql.in(kinds)}`;

  const requestsWhere = (conditions: ReadonlyArray<Condition>, order: Condition) =>
    sql`SELECT json_group_array(json_object('key', request.key, 'request', json(${requestJson}))
        ORDER BY ${order}) AS value
      FROM ${decisionRequests} WHERE ${sql.and(conditions)}`.pipe(
      aggregated(Schema.Array(StoredRequest)),
    );
  const countWhere = (conditions: ReadonlyArray<Condition>) =>
    stored(
      Effect.flatMap(
        sql`SELECT count(*) AS count FROM ${decisionRequests} WHERE ${sql.and(conditions)}`,
        Schema.decodeUnknownEffect(CountRow),
      ),
    ).pipe(Effect.map(([row]) => row.count));
  const read = (requestId: string) =>
    Effect.map(
      requestsWhere([inScope(DecisionScope.Request({ requestId }))], newestFirst),
      EffectArray.head,
    );
  /** A request this owner just stored or answered, which must be there to read back. */
  const readStored = (requestId: string) =>
    Effect.flatMap(read(requestId), (found) => Effect.fromOption(found, () => missing));
  /** The answer stored for a request, which must be there once its deferred completed. */
  const storedAnswer = (requestId: string) =>
    Effect.flatMap(readStored(requestId), ({ request }) =>
      Match.valueTags(request.state, {
        Answered: ({ answer }) => Effect.succeed(answer),
        Pending: () => Effect.fail(missing),
        Closed: () => Effect.fail(missing),
      }),
    );
  const requestsOf = (conditions: ReadonlyArray<Condition>, order: Condition) =>
    sql`SELECT json_group_array(json(${requestJson}) ORDER BY ${order}) AS value
      FROM ${decisionRequests} WHERE ${sql.and(conditions)}`.pipe(
      aggregated(Schema.Array(DeveloperDecisionRequest)),
    );

  /**
   * Adds the facts seen at an occasion again to its open request when they changed. An answered
   * or closed request keeps its facts: the answer was for that occasion. Returns whether it added
   * them.
   */
  const appendFacts = (requestId: string, kind: DecisionKind) =>
    Effect.gen(function* () {
      const json = yield* stored(encodeKind(kind));
      const now = yield* Clock.currentTimeMillis;
      const added = yield* stored(sql`
        INSERT INTO human_decision_facts (execution_id, seq, kind_json, observed_at)
        SELECT request.request_id, request.facts_seq + 1, ${json}, ${now} FROM ${decisionRequests}
        WHERE request.request_id = ${requestId} AND request.state = 'Pending'
          AND request.kind_json IS NOT ${json}
        RETURNING execution_id`);
      return added.length > 0;
    });
  const insertFacts = (executionId: string, seq: number, json: string) =>
    Effect.flatMap(
      Clock.currentTimeMillis,
      (now) => sql`INSERT INTO human_decision_facts (execution_id, seq, kind_json, observed_at)
        VALUES (${executionId}, ${seq}, ${json}, ${now})`,
    );

  const pointer = (sessionId: string) => workflows.goalInstanceId(sessionId);

  /** Records why, then interrupts. A restart finishes a close whose interrupt did not happen. */
  const closeOne = (
    request: Pick<DeveloperDecisionRequest, "requestId" | "sessionId">,
    reason: DecisionCloseReason,
  ) =>
    Effect.gen(function* () {
      const now = DateTime.formatIso(DateTime.makeUnsafe(yield* Clock.currentTimeMillis));
      yield* stored(sql`INSERT OR IGNORE INTO human_decision_closures
        (execution_id, reason, closed_at) VALUES (${request.requestId}, ${reason}, ${now})`);
      yield* provideEngine(DeveloperDecisionExecution.interrupt(request.requestId));
      yield* events.publishSession(request.sessionId, "run-state");
    });

  /** Closes the open waits that meet every condition. Returns how many it closed. */
  const closeWhere = (conditions: ReadonlyArray<Condition>, reason: DecisionCloseReason) =>
    Effect.gen(function* () {
      const targets = yield* requestsOf([openRequest, ...conditions], oldestFirst);
      yield* Effect.forEach(targets, (request) => closeOne(request, reason), {
        discard: true,
        concurrency: 1,
      });
      return targets.length;
    });

  const closeSuperseded = (sessionId: string) =>
    closeWhere([sql`request.session_id = ${sessionId}`, replacedGoal], "goal_replaced");

  // Finish closes that a crash interrupted, and close waits whose Goal was replaced meanwhile.
  const unfinishedCloses = yield* sql`
    SELECT e.execution_id AS "requestId" FROM owner_workflow_executions e
    JOIN human_decision_closures closure ON closure.execution_id = e.execution_id
    WHERE e.workflow_name = ${developerDecisionWorkflow} AND e.status IN ('running', 'suspended')
    ORDER BY e.execution_id`.pipe(decoded(RequestIdRow));
  yield* Effect.forEach(
    unfinishedCloses,
    ({ requestId }) => provideEngine(DeveloperDecisionExecution.interrupt(requestId)),
    { discard: true, concurrency: 1 },
  );
  yield* closeWhere([replacedGoal], "goal_replaced");

  return {
    /**
     * Moves the card to `developer_decision` and starts a durable wait for the answer. A request with
     * the same session, Goal, card and occasion is the existing one, whatever its state; facts
     * that changed since are added to it while it waits.
     */
    request: (input: DecisionRequestInput) =>
      Effect.gen(function* () {
        const payload: DeveloperDecisionPayload = {
          sessionId: input.sessionId,
          goalInstanceId: input.goalInstanceId,
          cardId: input.cardId,
          key: occasionKey(input.occasion),
        };
        const requestId = yield* DeveloperDecisionExecution.executionId(payload);
        const changed = (added: boolean) =>
          Effect.when(events.publishSession(input.sessionId, "run-state"), Effect.succeed(added));
        if (Option.isSome(yield* read(requestId))) {
          yield* changed(yield* appendFacts(requestId, input.kind));
          return (yield* readStored(requestId)).request;
        }
        yield* Effect.when(
          Effect.fail(DeveloperDecisionRefused.make({ reason: "goal_superseded" })),
          Effect.map(pointer(input.sessionId), (current) => current !== input.goalInstanceId),
        );
        yield* Match.value(decisionSubject(input.kind)).pipe(
          Match.when("goal", () =>
            Effect.when(
              Effect.fail(DeveloperDecisionRefused.make({ reason: "request_mismatch" })),
              Effect.succeed(input.cardId !== goalDecisionCardId),
            ),
          ),
          Match.when("card", () =>
            workflows.get(input.sessionId).pipe(
              Effect.flatMap((state) =>
                Effect.fromOption(
                  Option.fromUndefinedOr(
                    state.plan?.steps.find((step) => step.id === input.cardId),
                  ),
                  () => DeveloperDecisionRefused.make({ reason: "card_missing" }),
                ),
              ),
              // The card moves first: a wait never exists for a card the orchestrator still runs.
              Effect.flatMap((card) =>
                Effect.when(
                  workflows.transitionCard(
                    input.sessionId,
                    {
                      cardId: input.cardId,
                      from: card.status,
                      to: "developer_decision",
                      detail: `card ${input.cardId} waits for a decision: ${decisionKindName(input.kind)}`,
                    },
                    input.author,
                  ),
                  Effect.succeed(card.status !== "developer_decision"),
                ),
              ),
            ),
          ),
          Match.exhaustive,
        );
        const json = yield* stored(encodeKind(input.kind));
        const admitted = yield* stored(
          admission.admit(
            { workflow: DeveloperDecisionExecution, executionId: requestId, payload },
            insertFacts(requestId, 1, json).pipe(
              Effect.andThen(
                subjects.record(requestId, { sessionId: payload.sessionId, runId: null }),
              ),
            ),
          ),
        );
        // A concurrent request for the same occasion admitted first; these facts join it.
        yield* Effect.when(
          appendFacts(requestId, input.kind),
          Effect.succeed(OwnerWorkflowAdmissionResult.$is("existing")(admitted)),
        );
        yield* provideEngine(DeveloperDecisionExecution.execute(payload, { discard: true }));
        yield* events.publishSession(input.sessionId, "run-state");
        return (yield* readStored(requestId)).request;
      }),

    /**
     * Completes the wait with a person's answer and moves the card. The same answer again is
     * accepted; a different one is refused. Closed requests, other Goals' requests and answers to
     * facts that changed since are refused.
     */
    answer: (input: DecisionAnswerInput) =>
      Effect.gen(function* () {
        const { key, request } = yield* Effect.flatMap(read(input.requestId), (found) =>
          Effect.fromOption(found, () =>
            DeveloperDecisionRefused.make({ reason: "request_missing" }),
          ),
        );
        if (
          request.sessionId !== input.sessionId ||
          request.goalInstanceId !== input.goalInstanceId ||
          request.cardId !== input.cardId
        )
          return yield* DeveloperDecisionRefused.make({ reason: "request_mismatch" });
        yield* Effect.when(
          Effect.fail(DeveloperDecisionRefused.make({ reason: "answer_invalid" })),
          Effect.succeed(!answerFits(request.kind, input.answer)),
        );
        const payload: DeveloperDecisionPayload = {
          sessionId: request.sessionId,
          goalInstanceId: request.goalInstanceId,
          cardId: request.cardId,
          key,
        };
        const followStoredAnswer = Effect.gen(function* () {
          const answer = yield* storedAnswer(input.requestId);
          yield* Effect.when(
            Effect.fail(DeveloperDecisionRefused.make({ reason: "answer_conflict" })),
            Effect.succeed(!sameAnswer(answer, input.answer)),
          );
          // Joins the run, so the card has moved when the answer returns. A failed move stays a
          // failure: the answer is stored, but the card did not leave developer_decision.
          yield* provideEngine(DeveloperDecisionExecution.execute(payload));
          return (yield* readStored(input.requestId)).request;
        });
        const admit = Effect.gen(function* () {
          // Compared without a lock: facts added between this and the answer are one step newer.
          yield* Effect.when(
            Effect.fail(DeveloperDecisionRefused.make({ reason: "facts_changed" })),
            Effect.succeed(input.factsSeq !== request.factsSeq),
          );
          yield* Effect.when(
            Effect.andThen(
              closeOne(input, "goal_replaced"),
              Effect.fail(DeveloperDecisionRefused.make({ reason: "goal_superseded" })),
            ),
            Effect.map(pointer(input.sessionId), (current) => current !== request.goalInstanceId),
          );
          const token = DurableDeferred.tokenFromExecutionId(DecisionAnswered, {
            workflow: DeveloperDecisionExecution,
            executionId: request.requestId,
          });
          yield* provideEngine(
            DurableDeferred.succeed(DecisionAnswered, { token, value: input.answer }),
          );
          // Two different answers may race; the stored one decides, and the other is a conflict.
          const answered = yield* followStoredAnswer;
          yield* events.publishSession(input.sessionId, "run-state");
          return answered;
        });
        return yield* Match.valueTags(request.state, {
          Answered: () => followStoredAnswer,
          Closed: () => Effect.fail(DeveloperDecisionRefused.make({ reason: "request_closed" })),
          Pending: () => admit,
        });
      }),

    /** Ends the scope's open waits without an answer. Returns how many it closed. */
    close: (scope: DecisionScope, reason: DecisionCloseReason) =>
      closeWhere([inScope(scope)], reason),

    /** Ends the scope's open waits of these kinds without an answer. Returns how many it closed. */
    closeKinds: (
      scope: DecisionScope,
      kinds: EffectArray.NonEmptyReadonlyArray<DecisionKind["_tag"]>,
      reason: DecisionCloseReason,
    ) => closeWhere([inScope(scope), ofKind(kinds)], reason),

    /** Closes the session's open waits whose Goal is no longer the session's current one. */
    closeSuperseded,

    /** A request in any state, for the orchestrator to read the answer after the card moved. */
    get: (requestId: string) =>
      Effect.map(
        read(requestId),
        Option.map((found) => found.request),
      ),

    /** How many of the scope's waits are still open. */
    countOpen: (scope: DecisionScope) => countWhere([openRequest, inScope(scope)]),

    /** How many of the scope's requests of one kind stand where `state` says. */
    count: (scope: DecisionScope, kind: DecisionKind["_tag"], state: DecisionState["_tag"]) =>
      countWhere([inScope(scope), ofKind([kind]), sql`request.state = ${state}`]),

    /**
     * The Goal's answered requests whose follow-up the orchestrator loop has not done yet, oldest
     * first, with their answers.
     */
    unfollowedAnswers: (sessionId: string, goalInstanceId: string) =>
      sql`SELECT json_group_array(json_object('request', json(${requestJson}),
          'answer', json(request.answer_json)) ORDER BY ${oldestFirst}) AS value
        FROM ${decisionRequests}
        WHERE ${sql.and([
          inScope(DecisionScope.Goal({ sessionId, goalInstanceId })),
          answered,
          sql`NOT EXISTS (SELECT 1 FROM kanban_decision_followups followup
            WHERE followup.request_id = request.request_id)`,
        ])}`.pipe(aggregated(Schema.Array(AnsweredRequest))),

    /**
     * What a person chose for the card's newest answered file overlap with another Goal; none
     * when nobody chose yet.
     */
    overlapChoice: (scope: DecisionScope, otherGoalInstanceId: string) =>
      sql`SELECT request.answer_json ->> '$.choice' AS choice FROM ${decisionRequests}
        WHERE ${sql.and([
          inScope(scope),
          ofKind(["FileOverlap"]),
          answered,
          sql`request.kind_json ->> '$.otherGoalInstanceId' = ${otherGoalInstanceId}`,
          sql`request.answer_json ->> '$.type' = 'FileOverlap'`,
        ])}
        ORDER BY ${newestFirst} LIMIT 1`.pipe(
        decoded(OverlapChoiceRow),
        Effect.map((rows) => Option.map(EffectArray.head(rows), (row) => row.choice)),
      ),

    /** A card's requests in any state, newest first. */
    forCard: (sessionId: string, goalInstanceId: string, cardId: string) =>
      requestsOf([inScope(DecisionScope.Card({ sessionId, goalInstanceId, cardId }))], newestFirst),

    /** A Goal instance's requests in any state, newest first. */
    forGoal: (sessionId: string, goalInstanceId: string) =>
      requestsOf([inScope(DecisionScope.Goal({ sessionId, goalInstanceId }))], newestFirst),

    /** Unanswered requests of the session's current Goal, oldest first. */
    pending: (sessionId: string) =>
      requestsOf([openRequest, sql`request.session_id = ${sessionId}`, currentGoal], oldestFirst),

    /**
     * Unanswered requests across the project's conversations and their current Goals, oldest
     * first, with the conversation's title and the card's title.
     */
    inbox: (projectId: string) =>
      sql`SELECT json_group_array(json(json_set(${requestJson},
          '$.sessionTitle', session.title,
          '$.cardTitle', coalesce(
            (SELECT step.value ->> '$.title'
              FROM ${sql.literal(currentStatesSql)}, json_each(r.plan_json, '$.steps') step
              WHERE w.session_id = request.session_id AND step.value ->> '$.id' = request.card_id),
            CASE WHEN request.card_id = ${goalDecisionCardId} THEN 'Goal' ELSE request.card_id END
          ))) ORDER BY ${oldestFirst}) AS value
        FROM ${decisionRequests}
        JOIN sessions session ON session.id = request.session_id
        WHERE ${sql.and([
          openRequest,
          currentGoal,
          sql`session.project_id = ${projectId}`,
          sql`session.parent_session_id IS NULL`,
        ])}`.pipe(aggregated(Schema.Array(DecisionInboxItem))),
  };
});

/**
 * Durable `developer_decision` waits of kanban cards. Each wait is an Effect Workflow whose answer is a
 * schema-typed DurableDeferred, so a restart resumes it; a close interrupts it.
 */
export class DeveloperDecisions extends Context.Service<
  DeveloperDecisions,
  Effect.Success<typeof make>
>()("memory-agent/kanban/developer-decision/DeveloperDecisions") {
  static readonly layer = Layer.merge(
    Layer.effect(DeveloperDecisions, make),
    DeveloperDecisionExecution.toLayer(decisionHandler),
  ).pipe(
    Layer.provide([Workflows.layer, AppEvents.layer]),
    Layer.provideMerge(ownerWorkflowEngineLayer),
  );
}
