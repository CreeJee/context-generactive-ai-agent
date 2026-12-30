import { Array as Arr, Effect } from "effect";
import { GoalExecutionStates } from "./execution.ts";
import { goalTransitionStateOf, standingOf } from "./goal-transitions.ts";
import { GoalStates } from "./goal-state.ts";

/**
 * The check every start runs before the durable workflow engine resumes a workflow. It repairs sessions an
 * earlier version left in a Goal state no transition makes, stops the automatic runs of those and
 * of sessions whose Goal is not running, and resolves new-Goal requests the restart left accepted.
 */
export const checkGoalStatesAtStart = Effect.gen(function* () {
  const goalStates = yield* GoalStates;
  const execution = yield* GoalExecutionStates;
  const repaired = yield* goalStates.checkAll;
  const pending = [
    ...(yield* execution.readySessions()),
    ...(yield* execution.retryingSessions()).map(({ sessionId }) => sessionId),
  ];
  const halted = yield* Effect.filter(pending, (sessionId) =>
    Effect.map(
      goalStates.get(sessionId),
      (state) => goalTransitionStateOf(standingOf(state))._tag !== "Running",
    ),
  );
  yield* Effect.forEach(Arr.dedupe([...repaired, ...halted]), execution.stopReconciled, {
    discard: true,
    concurrency: 1,
  });
  const resolved = yield* goalStates.resolveAbandonedNewGoalRequests;
  yield* Effect.annotateCurrentSpan({
    repaired: repaired.length,
    halted: halted.length,
    resolved,
  });
}).pipe(
  // A failed check leaves the sessions as an earlier version did; the engine still starts.
  Effect.catchCause((cause) => Effect.logError("Goal state startup check failed", cause)),
  Effect.withSpan("GoalStateStartup.check"),
);
