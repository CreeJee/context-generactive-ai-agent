import { Context, Effect, Exit, Layer, Schema } from "effect";
import { DurableDeferred, Workflow, WorkflowEngine } from "effect/workflow";
import {
  ExecutionSlotWait,
  ExecutionSlots,
  type ExecutionSaturated,
} from "../runtime/execution-slots.ts";
import { executionSubjects } from "./execution-subjects.ts";
import {
  GoalExecutionStartRefused,
  GoalExecutionError,
  GoalExecutionPayload,
  GoalExecutionSuccess,
  goalExecutionIdempotencyKey,
  type GoalExecutionErrorReason,
  type GoalExecutionPayload as GoalExecutionPayloadType,
} from "./goal-execution-contracts.ts";
import { durableWorkflowEngineLayer, suspendedRetrySchedule } from "../durable-workflows/engine.ts";
import {
  DurableWorkflowStarts,
  DurableWorkflowStorage,
  DurableWorkflowStorageError,
  type DurableWorkflowStartResult,
} from "../durable-workflows/storage.ts";

const goalExecutionWorkflow = "GoalExecution";

/** The durable runtime envelope around one owner-bound Goal SDK run. */
export const GoalExecution = Workflow.make(goalExecutionWorkflow, {
  payload: GoalExecutionPayload,
  success: GoalExecutionSuccess,
  error: GoalExecutionError,
  idempotencyKey: ({ identity }) => goalExecutionIdempotencyKey(identity),
  suspendedRetrySchedule,
});

/**
 * The SDK loop remains an owner-history operation. It completes this wait point exactly once;
 * replaying the workflow body never invokes the model or a tool again.
 */
const GoalExecutionCompletion = DurableDeferred.make("GoalExecution/Completion", {
  success: GoalExecutionSuccess,
  error: GoalExecutionError,
});

const handler = (_payload: GoalExecutionPayloadType) =>
  DurableDeferred.await(GoalExecutionCompletion);

const make = Effect.gen(function* () {
  const engine = yield* WorkflowEngine.WorkflowEngine;
  const workflowStarts = yield* DurableWorkflowStarts;
  const storage = yield* DurableWorkflowStorage;
  const executionSlots = yield* ExecutionSlots;
  const subjects = yield* executionSubjects;
  const provideEngine = <A, E>(effect: Effect.Effect<A, E, WorkflowEngine.WorkflowEngine>) =>
    Effect.provideService(effect, WorkflowEngine.WorkflowEngine, engine);

  const token = (executionId: string) =>
    DurableDeferred.tokenFromExecutionId(GoalExecutionCompletion, {
      workflow: GoalExecution,
      executionId,
    });

  return {
    /** Admitted executions still waiting for how their run ended, as their stored payloads. */
    unfinished: storage
      .pendingExecutions(goalExecutionWorkflow)
      .pipe(
        Effect.flatMap((executions) =>
          Effect.forEach(
            executions,
            (execution) => Schema.decodeUnknownEffect(GoalExecutionPayload)(execution.payload),
            { concurrency: 1 },
          ),
        ),
      ),

    /**
     * Commits the existing owner run binding callback and first durable request together, then
     * dispatches the replay-safe workflow body. A committed request is always re-identifiable.
     */
    admitAndStart: <E>(
      payload: GoalExecutionPayloadType,
      bind: Effect.Effect<void, E>,
    ): Effect.Effect<
      DurableWorkflowStartResult,
      GoalExecutionStartRefused | DurableWorkflowStorageError | ExecutionSaturated | E
    > =>
      executionSlots.run(
        "workflow",
        Effect.gen(function* () {
          const executionId = yield* GoalExecution.executionId(payload);
          const admitted = yield* workflowStarts
            .admit(
              { workflow: GoalExecution, executionId, payload },
              // The subject is written with the binding and the execution, in one transaction.
              Effect.andThen(
                bind,
                subjects
                  .record(executionId, {
                    sessionId: payload.identity.sessionId,
                    runId: payload.identity.runId,
                  })
                  .pipe(
                    Effect.mapError((cause) =>
                      DurableWorkflowStorageError.make({
                        operation: "execution.subject",
                        reason: "database",
                        cause,
                      }),
                    ),
                  ),
              ),
            )
            .pipe(
              Effect.catchIf(
                (error) =>
                  Schema.is(DurableWorkflowStorageError)(error) &&
                  error.reason === "execution_conflict",
                () => Effect.fail(GoalExecutionStartRefused.make({ reason: "owner_mismatch" })),
              ),
            );
          yield* provideEngine(GoalExecution.execute(payload, { discard: true }));
          return admitted;
        }),
        // A request is waiting on this: past half a minute it is told the engine is busy.
        ExecutionSlotWait.upTo({ duration: "30 seconds" }),
      ),

    succeed: (payload: GoalExecutionPayloadType) =>
      Effect.gen(function* () {
        const executionId = yield* GoalExecution.executionId(payload);
        yield* provideEngine(
          DurableDeferred.succeed(GoalExecutionCompletion, {
            token: token(executionId),
            value: GoalExecutionSuccess.make({
              executionId,
              runId: payload.identity.runId,
            }),
          }),
        );
        yield* provideEngine(GoalExecution.execute(payload)).pipe(Effect.result);
      }),

    fail: (payload: GoalExecutionPayloadType, reason: GoalExecutionErrorReason) =>
      Effect.gen(function* () {
        const executionId = yield* GoalExecution.executionId(payload);
        yield* provideEngine(
          DurableDeferred.done(GoalExecutionCompletion, {
            token: token(executionId),
            exit: Exit.fail(
              GoalExecutionError.make({
                executionId,
                reason,
              }),
            ),
          }),
        );
        yield* provideEngine(GoalExecution.execute(payload)).pipe(Effect.result);
      }),
  };
});

export class GoalExecutions extends Context.Service<GoalExecutions, Effect.Success<typeof make>>()(
  "memory-agent/goals/goal-execution/GoalExecutions",
) {}

const goalExecutionServiceLayer = Layer.effect(GoalExecutions, make);
const goalExecutionHandlerLayer = GoalExecution.toLayer(handler);

/** One engine-lifetime graph: durable workflow engine, storage and execution slot, workflow registration and client API. */
export const goalExecutionLayer = Layer.merge(
  goalExecutionServiceLayer,
  goalExecutionHandlerLayer,
).pipe(Layer.provideMerge(durableWorkflowEngineLayer));
