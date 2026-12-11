import {
  Cause,
  Clock,
  Context,
  Duration,
  Effect,
  type Fiber,
  Layer,
  Option,
  Result,
  Schema,
} from "effect";
import { SecureRandom } from "effect/crypto";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { DurableClock, DurableDeferred, Workflow, WorkflowEngine } from "effect/workflow";
import {
  ownerWorkflowEngineLayer,
  suspendedRetrySchedule,
} from "../workflow/owner-workflow-engine.ts";
import { executionSubjects } from "../workflow/execution-subjects.ts";
import { OwnerWorkflowStorage } from "../workflow/owner-workflow-storage.ts";
import { ApprovalRequester, type RelayedApprovalView } from "./relayed-state.ts";
import { JsonTaggedUnion } from "../json-tagged-union.ts";

const RelayedApprovalPayload = Schema.Struct({
  approvalId: Schema.String,
  sessionId: Schema.String,
  runId: Schema.String,
  requester: ApprovalRequester,
  toolName: Schema.String,
  argumentsJson: Schema.String,
  reason: Schema.String,
  askedBy: Schema.Literals(["review", "every_call", "agent"]),
  createdAt: Schema.Finite,
  timeoutMs: Schema.Finite,
});
type RelayedApprovalPayload = typeof RelayedApprovalPayload.Type;

const RelayedApprovalOutcome = JsonTaggedUnion({
  Answered: { approved: Schema.Boolean },
  TimedOut: {},
});
type RelayedApprovalOutcome = typeof RelayedApprovalOutcome.Type;

const relayedApprovalWorkflow = "RelayedApprovalExecution";
const RelayedApprovalExecution = Workflow.make(relayedApprovalWorkflow, {
  payload: RelayedApprovalPayload,
  success: RelayedApprovalOutcome,
  idempotencyKey: ({ sessionId, runId, approvalId }) =>
    `${sessionId}\u0000${runId}\u0000${approvalId}`,
  suspendedRetrySchedule,
});

const RelayedApprovalDecision = DurableDeferred.make("RelayedApproval/Decision", {
  success: Schema.Boolean,
});

const approvalHandler = (payload: RelayedApprovalPayload) =>
  DurableDeferred.raceAll({
    name: "RelayedApproval/DecisionOrTimeout",
    success: RelayedApprovalOutcome,
    error: Schema.Never,
    effects: [
      DurableDeferred.await(RelayedApprovalDecision).pipe(
        Effect.map((approved) => RelayedApprovalOutcome.cases.Answered.make({ approved })),
      ),
      DurableClock.sleep({
        name: "RelayedApproval/Timeout",
        duration: Duration.millis(payload.timeoutMs),
        inMemoryThreshold: Duration.zero,
      }).pipe(Effect.as(RelayedApprovalOutcome.cases.TimedOut.make({}))),
    ],
  });

export type RelayedRequest = Omit<RelayedApprovalView, "id" | "createdAt">;

const payloadView = (payload: RelayedApprovalPayload): RelayedApprovalView => ({
  id: payload.approvalId,
  requester: payload.requester,
  toolName: payload.toolName,
  argumentsJson: payload.argumentsJson,
  reason: payload.reason,
  askedBy: payload.askedBy,
  createdAt: payload.createdAt,
});

const make = (timeoutMs: number) =>
  Effect.gen(function* () {
    const engine = yield* WorkflowEngine.WorkflowEngine;
    const crypto = yield* SecureRandom.SecureRandom;
    const storage = yield* OwnerWorkflowStorage;
    const subjects = yield* executionSubjects;
    const scope = yield* Effect.scope;
    const provideEngine = <A, E>(effect: Effect.Effect<A, E, WorkflowEngine.WorkflowEngine>) =>
      Effect.provideService(effect, WorkflowEngine.WorkflowEngine, engine);

    const find = (sessionId: string, approvalId: string) =>
      Effect.map(
        storage.executionsWith(relayedApprovalWorkflow, { sessionId, approvalId }),
        (executions) =>
          executions.flatMap((execution) => {
            const decoded = Schema.decodeUnknownResult(RelayedApprovalPayload)(execution.payload);
            return Result.isSuccess(decoded) ? [{ execution, payload: decoded.success }] : [];
          })[0],
      );

    const pendingOf = (sessionIds: ReadonlyArray<string>) =>
      Effect.map(storage.pendingExecutions(relayedApprovalWorkflow), (executions) =>
        executions
          .flatMap((execution) => {
            const decoded = Schema.decodeUnknownResult(RelayedApprovalPayload)(execution.payload);
            return Result.isSuccess(decoded) && sessionIds.includes(decoded.success.sessionId)
              ? [{ sessionId: decoded.success.sessionId, approval: payloadView(decoded.success) }]
              : [];
          })
          .toSorted((left, right) => left.approval.createdAt - right.approval.createdAt),
      );

    return {
      /**
       * Persists the approval wait as an Effect Workflow execution. Owner cancellation interrupts
       * that execution; process/layer restart without cancellation preserves the pending race.
       * The wait belongs to this service, not the caller: interrupting the caller leaves it to
       * `signal`. Join the fiber for the answer.
       */
      ask: (
        sessionId: string,
        runId: string,
        request: RelayedRequest,
        signal: AbortSignal,
      ): Effect.Effect<Fiber.Fiber<boolean>> =>
        Effect.forkIn(
          signal.aborted
            ? Effect.succeed(false)
            : Effect.gen(function* () {
                const payload: RelayedApprovalPayload = {
                  ...request,
                  approvalId: yield* crypto.uuidV4(),
                  sessionId,
                  runId,
                  createdAt: yield* Clock.currentTimeMillis,
                  timeoutMs,
                };
                const executionId = yield* RelayedApprovalExecution.executionId(payload);
                // Like the engine's own storage, a subject that cannot be written is a defect.
                yield* Effect.orDie(subjects.record(executionId, { sessionId, runId: null }));
                const execute = provideEngine(RelayedApprovalExecution.execute(payload)).pipe(
                  Effect.map(
                    RelayedApprovalOutcome.match({
                      Answered: ({ approved }) => approved,
                      TimedOut: () => false,
                    }),
                  ),
                  Effect.catchCauseIf(Cause.hasInterrupts, () => Effect.succeed(false)),
                );
                const cancel = Effect.callback<void>((resume) => {
                  const onAbort = () => resume(Effect.void);
                  signal.addEventListener("abort", onAbort, { once: true });
                  // An abort that came while the execution id was hashed fired its event already.
                  if (signal.aborted) onAbort();
                  return Effect.sync(() => signal.removeEventListener("abort", onAbort));
                }).pipe(
                  Effect.andThen(provideEngine(RelayedApprovalExecution.interrupt(executionId))),
                  Effect.as(false),
                );
                return yield* Effect.raceFirst(execute, cancel);
              }),
          scope,
          { startImmediately: true },
        ),

      pending: (sessionId: string) =>
        Effect.map(pendingOf([sessionId]), (requests) =>
          requests.map((request) => request.approval),
        ),

      /** The waiting requests of these conversations, oldest first, each with its conversation. */
      pendingOf,

      /** False for a foreign, timed-out or unknown approval. Same-value duplicates are idempotent. */
      answer: (sessionId: string, approvalId: string, approved: boolean) =>
        Effect.gen(function* () {
          const found = yield* find(sessionId, approvalId);
          if (found === undefined) return false;
          const { execution, payload } = found;
          const stored = yield* storage.deferredResult(
            execution.executionId,
            RelayedApprovalDecision.name,
          );
          if (Option.isSome(stored)) {
            const decoded = Schema.decodeUnknownResult(
              Schema.TaggedStruct("Success", { value: Schema.Boolean }),
            )(stored.value);
            return Result.isSuccess(decoded) && decoded.success.value === approved;
          }
          if (execution.status === "completed" || execution.status === "interrupted") return false;
          const token = DurableDeferred.tokenFromExecutionId(RelayedApprovalDecision, {
            workflow: RelayedApprovalExecution,
            executionId: execution.executionId,
          });
          yield* provideEngine(
            DurableDeferred.succeed(RelayedApprovalDecision, { token, value: approved }),
          );
          yield* provideEngine(RelayedApprovalExecution.execute(payload)).pipe(Effect.result);
          return true;
        }),
    };
  });

/** Approval requests relayed to the page from work that runs inside a tool call. */
export class RelayedApprovals extends Context.Service<
  RelayedApprovals,
  Effect.Success<ReturnType<typeof make>>
>()("memory-agent/approvals/relayed/RelayedApprovals") {
  static readonly layerWith = (options?: { readonly timeoutMs?: number }) => {
    const timeoutMs = options?.timeoutMs ?? Duration.toMillis(Duration.days(1));
    const service = Layer.effect(RelayedApprovals, make(timeoutMs));
    const handler = RelayedApprovalExecution.toLayer(approvalHandler);
    return Layer.merge(service, handler).pipe(
      Layer.provideMerge(ownerWorkflowEngineLayer),
      Layer.provide(NodeCrypto.layer),
    );
  };

  static readonly layer = RelayedApprovals.layerWith();
}
