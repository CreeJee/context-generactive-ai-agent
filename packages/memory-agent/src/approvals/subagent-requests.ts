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
import { durableWorkflowEngineLayer, suspendedRetrySchedule } from "../durable-workflows/engine.ts";
import { executionSubjects } from "../goals/execution-subjects.ts";
import { DurableWorkflowStorage } from "../durable-workflows/storage.ts";
import { ApprovalRequester, SubagentApprovalRequestView } from "./subagent-request-state.ts";
import { JsonTaggedUnion } from "../json-tagged-union.ts";

const SubagentApprovalRequestPayload = Schema.Struct({
  approvalId: Schema.String,
  sessionId: Schema.String,
  runId: Schema.String,
  requester: ApprovalRequester,
  toolName: Schema.String,
  argumentsJson: Schema.String,
  reason: Schema.String,
  askedBy: SubagentApprovalRequestView.fields.askedBy,
  createdAt: Schema.Finite,
  timeoutMs: Schema.Finite,
});
type SubagentApprovalRequestPayload = typeof SubagentApprovalRequestPayload.Type;

const SubagentApprovalRequestResult = JsonTaggedUnion({
  Answered: { approved: Schema.Boolean },
  TimedOut: {},
});
type SubagentApprovalRequestResult = typeof SubagentApprovalRequestResult.Type;

const subagentApprovalRequestWorkflow = "SubagentApprovalRequestExecution";
export const SubagentApprovalRequestExecution = Workflow.make(subagentApprovalRequestWorkflow, {
  payload: SubagentApprovalRequestPayload,
  success: SubagentApprovalRequestResult,
  idempotencyKey: ({ sessionId, runId, approvalId }) =>
    `${sessionId}\u0000${runId}\u0000${approvalId}`,
  suspendedRetrySchedule,
});

const SubagentApprovalRequestDecision = DurableDeferred.make("SubagentApprovalRequest/Decision", {
  success: Schema.Boolean,
});

const approvalHandler = (payload: SubagentApprovalRequestPayload) =>
  DurableDeferred.raceAll({
    name: "SubagentApprovalRequest/DecisionOrTimeout",
    success: SubagentApprovalRequestResult,
    error: Schema.Never,
    effects: [
      DurableDeferred.await(SubagentApprovalRequestDecision).pipe(
        Effect.map((approved) => SubagentApprovalRequestResult.cases.Answered.make({ approved })),
      ),
      DurableClock.sleep({
        name: "SubagentApprovalRequest/Timeout",
        duration: Duration.millis(payload.timeoutMs),
        inMemoryThreshold: Duration.zero,
      }).pipe(Effect.as(SubagentApprovalRequestResult.cases.TimedOut.make({}))),
    ],
  });

export type SubagentApprovalRequest = Omit<SubagentApprovalRequestView, "id" | "createdAt">;

const payloadView = (payload: SubagentApprovalRequestPayload): SubagentApprovalRequestView => ({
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
    const storage = yield* DurableWorkflowStorage;
    const subjects = yield* executionSubjects;
    const scope = yield* Effect.scope;
    const provideEngine = <A, E>(effect: Effect.Effect<A, E, WorkflowEngine.WorkflowEngine>) =>
      Effect.provideService(effect, WorkflowEngine.WorkflowEngine, engine);

    const find = (sessionId: string, approvalId: string) =>
      Effect.map(
        storage.executionsWith(subagentApprovalRequestWorkflow, { sessionId, approvalId }),
        (executions) =>
          executions.flatMap((execution) => {
            const decoded = Schema.decodeUnknownResult(SubagentApprovalRequestPayload)(
              execution.payload,
            );
            return Result.isSuccess(decoded) ? [{ execution, payload: decoded.success }] : [];
          })[0],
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
        request: SubagentApprovalRequest,
        signal: AbortSignal,
      ): Effect.Effect<Fiber.Fiber<boolean>> =>
        Effect.forkIn(
          signal.aborted
            ? Effect.succeed(false)
            : Effect.gen(function* () {
                const payload: SubagentApprovalRequestPayload = {
                  ...request,
                  approvalId: yield* crypto.uuidV4(),
                  sessionId,
                  runId,
                  createdAt: yield* Clock.currentTimeMillis,
                  timeoutMs,
                };
                const executionId = yield* SubagentApprovalRequestExecution.executionId(payload);
                // Like the engine's own storage, a subject that cannot be written is a defect.
                yield* Effect.orDie(subjects.record(executionId, { sessionId, runId: null }));
                const execute = provideEngine(
                  SubagentApprovalRequestExecution.execute(payload),
                ).pipe(
                  Effect.map(
                    SubagentApprovalRequestResult.match({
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
                  Effect.andThen(
                    provideEngine(SubagentApprovalRequestExecution.interrupt(executionId)),
                  ),
                  Effect.as(false),
                );
                return yield* Effect.raceFirst(execute, cancel);
              }),
          scope,
          { startImmediately: true },
        ),

      /** The conversation's waiting requests, oldest first. */
      pending: (sessionId: string) =>
        Effect.map(storage.pendingExecutions(subagentApprovalRequestWorkflow), (executions) =>
          executions
            .flatMap((execution) => {
              const decoded = Schema.decodeUnknownResult(SubagentApprovalRequestPayload)(
                execution.payload,
              );
              return Result.isSuccess(decoded) && decoded.success.sessionId === sessionId
                ? [payloadView(decoded.success)]
                : [];
            })
            .toSorted((left, right) => left.createdAt - right.createdAt),
        ),

      /** False for a foreign, timed-out or unknown approval. Same-value duplicates are idempotent. */
      answer: (sessionId: string, approvalId: string, approved: boolean) =>
        Effect.gen(function* () {
          const found = yield* find(sessionId, approvalId);
          if (found === undefined) return false;
          const { execution, payload } = found;
          const stored = yield* storage.deferredResult(
            execution.executionId,
            SubagentApprovalRequestDecision.name,
          );
          if (Option.isSome(stored)) {
            const decoded = Schema.decodeUnknownResult(
              Schema.TaggedStruct("Success", { value: Schema.Boolean }),
            )(stored.value);
            return Result.isSuccess(decoded) && decoded.success.value === approved;
          }
          if (execution.status === "completed" || execution.status === "interrupted") return false;
          const token = DurableDeferred.tokenFromExecutionId(SubagentApprovalRequestDecision, {
            workflow: SubagentApprovalRequestExecution,
            executionId: execution.executionId,
          });
          yield* provideEngine(
            DurableDeferred.succeed(SubagentApprovalRequestDecision, { token, value: approved }),
          );
          yield* provideEngine(SubagentApprovalRequestExecution.execute(payload)).pipe(
            Effect.result,
          );
          return true;
        }),
    };
  });

/** Approval requests asked on the page by work that runs inside a tool call. */
export class SubagentApprovalRequests extends Context.Service<
  SubagentApprovalRequests,
  Effect.Success<ReturnType<typeof make>>
>()("memory-agent/approvals/subagent-requests/SubagentApprovalRequests") {
  static readonly layerWith = (options?: { readonly timeoutMs?: number }) => {
    const timeoutMs = options?.timeoutMs ?? Duration.toMillis(Duration.days(1));
    const service = Layer.effect(SubagentApprovalRequests, make(timeoutMs));
    const handler = SubagentApprovalRequestExecution.toLayer(approvalHandler);
    return Layer.merge(service, handler).pipe(
      Layer.provideMerge(durableWorkflowEngineLayer),
      Layer.provide(NodeCrypto.layer),
    );
  };

  static readonly layer = SubagentApprovalRequests.layerWith();
}
