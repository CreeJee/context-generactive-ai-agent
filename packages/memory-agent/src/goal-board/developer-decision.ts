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
import { goalWikiQueries } from "../wiki/goal-history.ts";
import { ChangeEvents } from "../events/changes.ts";
import { BoardStorageFailed, BoardStorageReason } from "./goal-task-attempts.ts";
import { BoardAuthor, type GoalTaskStatus } from "../goals/goal-task.ts";
import { durableWorkflowEngineLayer, suspendedRetrySchedule } from "../durable-workflows/engine.ts";
import { executionSubjects } from "../goals/execution-subjects.ts";
import { DurableWorkflowStarts } from "../durable-workflows/storage.ts";
import { GoalStates, GoalStateStorageError } from "../goals/goal-state.ts";
import { tagOf } from "../runtime/failure-tag.ts";
import {
  DecisionAnswer,
  DecisionCloseReason,
  type DecisionState as DecisionStateCases,
  goalWideDecisionId,
  DeveloperDecisionRequest,
  goalMergeReviewChoices,
} from "./contracts.ts";
import {
  DecisionKind,
  DeveloperDecisionPayload,
  developerDecisionWorkflow,
} from "./developer-decision-schema.ts";

export { DecisionKind } from "./developer-decision-schema.ts";
export { DecisionAnswer, DecisionCloseReason, goalWideDecisionId, type DeveloperDecisionRequest };

/** Whether a request kind is about one Goal task or the whole Goal. */
const decisionSubject: (kind: DecisionKind) => "goalTask" | "goal" = DecisionKind.match({
  IntegrationConflict: () => "goalTask" as const,
  ImpactUnclear: () => "goalTask" as const,
  RetryExhausted: () => "goalTask" as const,
  FileOverlap: () => "goalTask" as const,
  ProtectedBranchMerge: () => "goal" as const,
  MergeConflict: () => "goal" as const,
  SpecVerificationRejected: () => "goal" as const,
  GoalMergeReview: () => "goal" as const,
});

/**
 * Each choice and the Goal task status it leads to; Goal-level choices move no Goal task. Goal orchestration
 * reads the answer itself for what to do next (for example `wait` and `proceed` both make the
 * Goal task ready again).
 */
const decisionChoices = {
  IntegrationConflict: { resolved: "verify", rework: "ready", stop: "blocked" },
  ImpactUnclear: { continue: "ready", replace: "blocked", stop: "blocked" },
  RetryExhausted: { requeue: "ready", stop: "blocked" },
  ProtectedBranchMerge: { create_pr: null, manual_merge: null },
  MergeConflict: { resolved: null, stop: null },
  FileOverlap: { wait: "ready", proceed: "ready" },
  SpecVerificationRejected: { redesign: null, update_wiki: null },
  GoalMergeReview: { merge: null, create_pr: null, manual_merge: null, rework: null },
} as const satisfies {
  readonly [Tag in keyof typeof DecisionAnswer.cases]: Record<
    (typeof DecisionAnswer.cases)[Tag]["to"]["fields"]["choice"]["Type"],
    GoalTaskStatus | null
  >;
};

const answeredGoalTaskStatus: (answer: DecisionAnswer) => GoalTaskStatus | null =
  DecisionAnswer.match({
    IntegrationConflict: ({ choice }) => decisionChoices.IntegrationConflict[choice],
    ImpactUnclear: ({ choice }) => decisionChoices.ImpactUnclear[choice],
    RetryExhausted: ({ choice }) => decisionChoices.RetryExhausted[choice],
    ProtectedBranchMerge: ({ choice }) => decisionChoices.ProtectedBranchMerge[choice],
    MergeConflict: ({ choice }) => decisionChoices.MergeConflict[choice],
    FileOverlap: ({ choice }) => decisionChoices.FileOverlap[choice],
    SpecVerificationRejected: ({ choice }) => decisionChoices.SpecVerificationRejected[choice],
    GoalMergeReview: ({ choice }) => decisionChoices.GoalMergeReview[choice],
  });

/** Where a request stands (`contracts.ts`). */
export type DecisionState = DecisionStateCases;
export const DecisionState = Data.taggedEnum<DecisionState>();

/** Closing a merge decision makes the next request distinct even at the same head and spec. */
interface MergeDecisionOccasion {
  readonly head: string;
  readonly closed: number;
  readonly specVersion: string;
}

/**
 * What a request asks about, one case per kind. The same occasion of a Goal task is the same request,
 * however its facts changed meanwhile.
 */
export type DecisionOccasion = Data.TaggedEnum<{
  IntegrationConflict: { readonly attemptNo: number; readonly answered: number };
  ImpactUnclear: { readonly fromVersion: number; readonly toVersion: number };
  RetryExhausted: { readonly attemptNo: number };
  ProtectedBranchMerge: MergeDecisionOccasion;
  MergeConflict: { readonly goalHead: string; readonly targetHead: string };
  FileOverlap: { readonly otherGoalInstanceId: string };
  SpecVerificationRejected: { readonly answered: number };
  GoalMergeReview: MergeDecisionOccasion;
}>;
export const DecisionOccasion = Data.taggedEnum<DecisionOccasion>();

/** The occasion's part of the request's identity, in the form stored requests already use. */
const occasionKey = (occasion: DecisionOccasion) =>
  Match.valueTags(occasion, {
    IntegrationConflict: ({ attemptNo, answered }) =>
      `integration_conflict:${attemptNo}:${answered}`,
    ImpactUnclear: ({ fromVersion, toVersion }) => `impact_unclear:${fromVersion}:${toVersion}`,
    RetryExhausted: ({ attemptNo }) => `retry_exhausted:${attemptNo}`,
    ProtectedBranchMerge: ({ head, closed, specVersion }) =>
      `protected_branch:${head}:${closed}:${specVersion}`,
    MergeConflict: ({ goalHead, targetHead }) => `merge_conflict:${goalHead}:${targetHead}`,
    FileOverlap: ({ otherGoalInstanceId }) => `file_overlap:${otherGoalInstanceId}`,
    SpecVerificationRejected: ({ answered }) => `spec_verification_rejected:${answered}`,
    GoalMergeReview: ({ head, closed, specVersion }) =>
      `goal_merge_review:${head}:${closed}:${specVersion}`,
  });

/** An occasion and the facts seen at it, both of one kind. */
export type DecisionAsked = {
  readonly [Tag in DecisionKind["_tag"]]: {
    readonly occasion: Extract<DecisionOccasion, { readonly _tag: Tag }>;
    readonly kind: Extract<DecisionKind, { readonly _tag: Tag }>;
  };
}[DecisionKind["_tag"]];

/** What Goal orchestration asks. Asking the same occasion again adds changed facts to its request. */
export type DeveloperDecisionRequestInput = DecisionAsked & {
  readonly sessionId: string;
  readonly goalInstanceId: string;
  readonly goalTaskId: string;
  /** Recorded on the Goal task's move to `developer_decision`. */
  readonly author: BoardAuthor;
};

/** A person's answer, admitted only when it names the request's own session, Goal and Goal task. */
export interface DecisionAnswerInput {
  readonly sessionId: string;
  readonly goalInstanceId: string;
  readonly goalTaskId: string;
  readonly requestId: string;
  /** The facts the person answered; older ones than the latest are refused. */
  readonly factsSeq: number;
  readonly answer: DecisionAnswer;
}

/** Which requests a read, a count or a close is about. */
export type DecisionScope = Data.TaggedEnum<{
  Request: { readonly requestId: string };
  GoalTask: {
    readonly sessionId: string;
    readonly goalInstanceId: string;
    readonly goalTaskId: string;
  };
  Goal: { readonly sessionId: string; readonly goalInstanceId: string };
}>;
export const DecisionScope = Data.taggedEnum<DecisionScope>();

export class DeveloperDecisionRefused extends Schema.TaggedError<
  DeveloperDecisionRefused,
  { readonly brand: unique symbol }
>()("DeveloperDecisionRefused", {
  reason: Schema.Literals([
    "goal_task_missing",
    "goal_superseded",
    "request_missing",
    "request_mismatch",
    "request_closed",
    "answer_invalid",
    "answer_conflict",
    "facts_changed",
  ]),
}) {}

export const DeveloperDecisionExecution = Workflow.make(developerDecisionWorkflow, {
  payload: DeveloperDecisionPayload,
  success: Schema.Struct({ answer: DecisionAnswer, applied: Schema.Boolean }),
  error: GoalStateStorageError,
  idempotencyKey: ({ sessionId, goalInstanceId, goalTaskId, key }) =>
    [sessionId, goalInstanceId, goalTaskId, key].join("\u0000"),
  suspendedRetrySchedule,
});

const DecisionAnswered = DurableDeferred.make("DeveloperDecision/Answer", {
  success: DecisionAnswer,
});

/**
 * Moves the answered Goal task as the user. A Goal task that left `developer_decision`, or a Goal that was
 * replaced meanwhile, keeps the answer but moves nothing; a Goal-level answer has no Goal task.
 */
const applyAnswer = (payload: DeveloperDecisionPayload, answer: DecisionAnswer) =>
  Effect.gen(function* () {
    const goalStates = yield* GoalStates;
    const to = answeredGoalTaskStatus(answer);
    if (
      to === null ||
      (yield* goalStates.goalInstanceId(payload.sessionId)) !== payload.goalInstanceId
    )
      return false;
    return yield* goalStates
      .transitionGoalTask(
        payload.sessionId,
        {
          goalTaskId: payload.goalTaskId,
          from: "developer_decision",
          to,
          detail: `Goal task ${payload.goalTaskId} decided: ${answer.choice}`,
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
      name: "DeveloperDecision/ApplyAnswer",
      success: Schema.Boolean,
      error: GoalStateStorageError,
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
      GoalMergeReview: (facts) =>
        DecisionAnswer.guards.GoalMergeReview(answer) &&
        goalMergeReviewChoices(facts).includes(answer.choice),
    },
    (other) => tagOf(other) === tagOf(answer),
  );

const sameAnswer = (left: DecisionAnswer, right: DecisionAnswer) =>
  tagOf(left) === tagOf(right) && left.choice === right.choice;

const make = Effect.gen(function* () {
  const engine = yield* WorkflowEngine.WorkflowEngine;
  const workflowStarts = yield* DurableWorkflowStarts;
  const goalStates = yield* GoalStates;
  const sql = yield* SqlClient.SqlClient;
  const { specVersion } = goalWikiQueries(sql);
  const subjects = yield* executionSubjects;
  // Requests ride on board changes, so pages refresh them with the board.
  const events = yield* ChangeEvents;
  const provideEngine = <A, E>(effect: Effect.Effect<A, E, WorkflowEngine.WorkflowEngine>) =>
    Effect.provideService(effect, WorkflowEngine.WorkflowEngine, engine);
  const storageFailed = <C>(cause: C) =>
    BoardStorageFailed.make({
      operation: "decision",
      reason: BoardStorageReason.cases.Storage.make({}),
      cause,
    });
  const mapStoreFailure = <A, E>(effect: Effect.Effect<A, E>) =>
    Effect.mapError(effect, storageFailed);
  /** A request or answer this owner just stored is not there to read back. */
  const missing = BoardStorageFailed.make({
    operation: "decision",
    reason: BoardStorageReason.cases.Missing.make({}),
  });
  const decoded =
    <S extends Schema.Top & { readonly DecodingServices: never }>(schema: S) =>
    <A, E>(query: Effect.Effect<ReadonlyArray<A>, E>) =>
      mapStoreFailure(Effect.flatMap(query, Schema.decodeUnknownEffect(Schema.Array(schema))));
  /** Decodes the JSON an aggregate query builds, such as an array with one element per request. */
  const aggregated =
    <S extends Schema.Top & { readonly DecodingServices: never }>(schema: S) =>
    <A, E>(query: Effect.Effect<ReadonlyArray<A>, E>) =>
      mapStoreFailure(
        Effect.flatMap(query, Schema.decodeUnknownEffect(AggregateRow)).pipe(
          Effect.flatMap(([row]) => Schema.decodeEffect(Schema.fromJsonString(schema))(row.value)),
        ),
      );

  /**
   * Every stored request as one row `request`: its identity from the payload, its latest facts,
   * and where it stands. A stored answer decides over a close, and an interrupt with no recorded
   * reason is a close too.
   */
  const developerDecisionRequests = sql`(
    SELECT e.execution_id AS request_id,
      e.payload_json ->> '$.sessionId' AS session_id,
      e.payload_json ->> '$.goalInstanceId' AS goal_instance_id,
      e.payload_json ->> '$.goalTaskId' AS goal_task_id,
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
    FROM durable_workflow_executions e
    JOIN developer_decision_facts facts ON facts.execution_id = e.execution_id
      AND facts.seq = (SELECT max(latest.seq) FROM developer_decision_facts latest
        WHERE latest.execution_id = e.execution_id)
    LEFT JOIN durable_workflow_deferreds answer ON answer.execution_id = e.execution_id
      AND answer.deferred_name = ${DecisionAnswered.name}
      AND answer.exit_json ->> '$._tag' = 'Success'
    LEFT JOIN developer_decision_closures closure ON closure.execution_id = e.execution_id
    WHERE e.workflow_name = ${developerDecisionWorkflow}) request`;
  /** A `request` row as the `DeveloperDecisionRequest` JSON. */
  const requestJson = sql.literal(`json_object(
    'requestId', request.request_id,
    'sessionId', request.session_id,
    'goalInstanceId', request.goal_instance_id,
    'goalTaskId', request.goal_task_id,
    'kind', json(request.kind_json),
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
  const currentGoal = sql.literal(`EXISTS (SELECT 1 FROM goal_identities identity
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
      GoalTask: ({ sessionId, goalInstanceId, goalTaskId }): Condition =>
        sql`request.session_id = ${sessionId} AND request.goal_instance_id = ${goalInstanceId}
          AND request.goal_task_id = ${goalTaskId}`,
      Goal: ({ sessionId, goalInstanceId }): Condition =>
        sql`request.session_id = ${sessionId} AND request.goal_instance_id = ${goalInstanceId}`,
    });
  const ofKind = (kinds: EffectArray.NonEmptyReadonlyArray<DecisionKind["_tag"]>): Condition =>
    sql`request.kind_json ->> '$.type' IN ${sql.in(kinds)}`;

  const requestsWhere = (conditions: ReadonlyArray<Condition>, order: Condition) =>
    sql`SELECT json_group_array(json_object('key', request.key, 'request', json(${requestJson}))
        ORDER BY ${order}) AS value
      FROM ${developerDecisionRequests} WHERE ${sql.and(conditions)}`.pipe(
      aggregated(Schema.Array(StoredRequest)),
    );
  const countWhere = (conditions: ReadonlyArray<Condition>) =>
    mapStoreFailure(
      Effect.flatMap(
        sql`SELECT count(*) AS count FROM ${developerDecisionRequests} WHERE ${sql.and(conditions)}`,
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
      FROM ${developerDecisionRequests} WHERE ${sql.and(conditions)}`.pipe(
      aggregated(Schema.Array(DeveloperDecisionRequest)),
    );

  /**
   * Adds the facts seen at an occasion again to its open request when they changed. An answered
   * or closed request keeps its facts: the answer was for that occasion. Returns whether it added
   * them.
   */
  const appendFacts = (requestId: string, kind: DecisionKind) =>
    Effect.gen(function* () {
      const json = yield* mapStoreFailure(encodeKind(kind));
      const now = yield* Clock.currentTimeMillis;
      const added = yield* mapStoreFailure(sql`
        INSERT INTO developer_decision_facts (execution_id, seq, kind_json, observed_at)
        SELECT request.request_id, request.facts_seq + 1, ${json}, ${now} FROM ${developerDecisionRequests}
        WHERE request.request_id = ${requestId} AND request.state = 'Pending'
          AND request.kind_json IS NOT ${json}
        RETURNING execution_id`);
      return added.length > 0;
    });
  const insertFacts = (executionId: string, seq: number, json: string) =>
    Effect.flatMap(
      Clock.currentTimeMillis,
      (now) => sql`INSERT INTO developer_decision_facts (execution_id, seq, kind_json, observed_at)
        VALUES (${executionId}, ${seq}, ${json}, ${now})`,
    );

  const pointer = (sessionId: string) => goalStates.goalInstanceId(sessionId);

  /** Records why, then interrupts. A restart finishes a close whose interrupt did not happen. */
  const closeOne = (
    request: Pick<DeveloperDecisionRequest, "requestId" | "sessionId">,
    reason: DecisionCloseReason,
  ) =>
    Effect.gen(function* () {
      const now = DateTime.formatIso(DateTime.makeUnsafe(yield* Clock.currentTimeMillis));
      yield* mapStoreFailure(sql`INSERT OR IGNORE INTO developer_decision_closures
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
    SELECT e.execution_id AS "requestId" FROM durable_workflow_executions e
    JOIN developer_decision_closures closure ON closure.execution_id = e.execution_id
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
     * Moves the Goal task to `developer_decision` and starts a durable wait for the answer. A request with
     * the same session, Goal, Goal task and occasion is the existing one, whatever its state; facts
     * that changed since are added to it while it waits.
     */
    request: (input: DeveloperDecisionRequestInput) =>
      Effect.gen(function* () {
        const payload: DeveloperDecisionPayload = {
          sessionId: input.sessionId,
          goalInstanceId: input.goalInstanceId,
          goalTaskId: input.goalTaskId,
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
              Effect.succeed(input.goalTaskId !== goalWideDecisionId),
            ),
          ),
          Match.when("goalTask", () =>
            goalStates.get(input.sessionId).pipe(
              Effect.flatMap((state) =>
                Effect.fromOption(
                  Option.fromUndefinedOr(
                    state.plan?.goalTasks.find((goalTask) => goalTask.id === input.goalTaskId),
                  ),
                  () => DeveloperDecisionRefused.make({ reason: "goal_task_missing" }),
                ),
              ),
              // The Goal task moves first: a wait never exists for a Goal task Goal orchestration still runs.
              Effect.flatMap((goalTask) =>
                Effect.when(
                  goalStates.transitionGoalTask(
                    input.sessionId,
                    {
                      goalTaskId: input.goalTaskId,
                      from: goalTask.status,
                      to: "developer_decision",
                      detail: `Goal task ${input.goalTaskId} waits for a decision: ${tagOf(input.kind)}`,
                    },
                    input.author,
                  ),
                  Effect.succeed(goalTask.status !== "developer_decision"),
                ),
              ),
            ),
          ),
          Match.exhaustive,
        );
        const json = yield* mapStoreFailure(encodeKind(input.kind));
        const admitted = yield* mapStoreFailure(
          workflowStarts.admit(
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
          Effect.succeed(admitted === "existing"),
        );
        yield* provideEngine(DeveloperDecisionExecution.execute(payload, { discard: true }));
        yield* events.publishSession(input.sessionId, "run-state");
        return (yield* readStored(requestId)).request;
      }),

    /**
     * Completes the wait with a person's answer and moves the Goal task. The same answer again is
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
          request.goalTaskId !== input.goalTaskId
        )
          return yield* DeveloperDecisionRefused.make({ reason: "request_mismatch" });
        yield* Effect.when(
          Effect.fail(DeveloperDecisionRefused.make({ reason: "answer_invalid" })),
          Effect.succeed(!answerFits(request.kind, input.answer)),
        );
        const payload: DeveloperDecisionPayload = {
          sessionId: request.sessionId,
          goalInstanceId: request.goalInstanceId,
          goalTaskId: request.goalTaskId,
          key,
        };
        const followStoredAnswer = Effect.gen(function* () {
          const answer = yield* storedAnswer(input.requestId);
          yield* Effect.when(
            Effect.fail(DeveloperDecisionRefused.make({ reason: "answer_conflict" })),
            Effect.succeed(!sameAnswer(answer, input.answer)),
          );
          // Joins the run, so the Goal task has moved when the answer returns. A failed move stays a
          // failure: the answer is stored, but the Goal task did not leave developer_decision.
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
          if (
            DecisionKind.guards.GoalMergeReview(request.kind) ||
            DecisionKind.guards.ProtectedBranchMerge(request.kind)
          ) {
            const project = yield* mapStoreFailure(
              sql<{
                readonly project_id: string;
              }>`SELECT project_id FROM sessions WHERE id=${input.sessionId}`,
            );
            const id = project[0]?.project_id;
            if (
              id === undefined ||
              request.kind.specVersion === undefined ||
              request.kind.specVersion !==
                (yield* mapStoreFailure(specVersion(id, request.goalInstanceId)))
            )
              return yield* DeveloperDecisionRefused.make({ reason: "facts_changed" });
          }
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

    /** A request in any state, for Goal orchestration to read the answer after the Goal task moved. */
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
     * The Goal's answered requests whose follow-up Goal orchestration has not done yet, oldest
     * first, with their answers.
     */
    unfollowedAnswers: (sessionId: string, goalInstanceId: string) =>
      sql`SELECT json_group_array(json_object('request', json(${requestJson}),
          'answer', json(request.answer_json)) ORDER BY ${oldestFirst}) AS value
        FROM ${developerDecisionRequests}
        WHERE ${sql.and([
          inScope(DecisionScope.Goal({ sessionId, goalInstanceId })),
          answered,
          sql`NOT EXISTS (SELECT 1 FROM applied_developer_decisions applied
            WHERE applied.request_id = request.request_id)`,
        ])}`.pipe(aggregated(Schema.Array(AnsweredRequest))),

    /**
     * What a person chose for the Goal task's newest answered file overlap with another Goal; none
     * when nobody chose yet.
     */
    overlapChoice: (scope: DecisionScope, otherGoalInstanceId: string) =>
      sql`SELECT request.answer_json ->> '$.choice' AS choice FROM ${developerDecisionRequests}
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

    /** A Goal task's requests in any state, newest first. */
    forGoalTask: (sessionId: string, goalInstanceId: string, goalTaskId: string) =>
      requestsOf(
        [inScope(DecisionScope.GoalTask({ sessionId, goalInstanceId, goalTaskId }))],
        newestFirst,
      ),

    /** A Goal instance's requests in any state, newest first. */
    forGoal: (sessionId: string, goalInstanceId: string) =>
      requestsOf([inScope(DecisionScope.Goal({ sessionId, goalInstanceId }))], newestFirst),

    /** Unanswered requests of the session's current Goal, oldest first. */
    pending: (sessionId: string) =>
      requestsOf([openRequest, sql`request.session_id = ${sessionId}`, currentGoal], oldestFirst),
  };
});

/**
 * Durable `developer_decision` waits of Goal tasks. Each wait is an Effect Workflow whose answer is a
 * schema-typed DurableDeferred, so a restart resumes it; a close interrupts it.
 */
export class DeveloperDecisions extends Context.Service<
  DeveloperDecisions,
  Effect.Success<typeof make>
>()("memory-agent/goal-board/developer-decision/DeveloperDecisions") {
  static readonly layer = Layer.merge(
    Layer.effect(DeveloperDecisions, make),
    DeveloperDecisionExecution.toLayer(decisionHandler),
  ).pipe(
    Layer.provide([GoalStates.layer, ChangeEvents.layer]),
    Layer.provideMerge(durableWorkflowEngineLayer),
  );
}
