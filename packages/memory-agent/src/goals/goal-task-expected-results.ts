import { Array as Arr, Effect, HashSet, Iterable, Schema } from "effect";
import { type ExpectedResult, ExpectedResultId, type GoalTask } from "./contracts.ts";

/** A Goal task that names an expected result id the current Goal does not have. */
export const UnknownGoalTaskExpectedResult = Schema.Struct({
  goalTaskId: Schema.String,
  expectedResultId: ExpectedResultId,
});
export type UnknownGoalTaskExpectedResult = typeof UnknownGoalTaskExpectedResult.Type;

/** A Plan change refused because its Goal tasks name expected results the current Goal does not have. */
export class PlanExpectedResultsRejected extends Schema.TaggedError<
  PlanExpectedResultsRejected,
  { readonly brand: unique symbol }
>()("PlanExpectedResultsRejected", {
  unknown: Schema.NonEmptyArray(UnknownGoalTaskExpectedResult),
}) {}

/** The refusal as the model reads it. */
export const unknownGoalTaskExpectedResultText = ({
  goalTaskId,
  expectedResultId,
}: UnknownGoalTaskExpectedResult) =>
  `Goal task ${goalTaskId} names expected result ${expectedResultId}, which the current Goal does not have`;

type GoalTaskNamingExpectedResults = Pick<GoalTask, "id" | "expectedResults">;

/** Each expected result id a Goal task names that is not one of `expectedResults`, once per Goal task. */
const unknownGoalTaskExpectedResults = (
  expectedResults: readonly ExpectedResult[],
  goalTasks: readonly GoalTaskNamingExpectedResults[],
): ReadonlyArray<UnknownGoalTaskExpectedResult> => {
  const ids = HashSet.fromIterable(
    Iterable.map(expectedResults, (expectedResult) => expectedResult.id),
  );
  return goalTasks.flatMap((goalTask) =>
    Arr.dedupe(goalTask.expectedResults)
      .filter((expectedResultId) => !HashSet.has(ids, expectedResultId))
      .map((expectedResultId) => ({ goalTaskId: goalTask.id, expectedResultId })),
  );
};

/** Plan saves refuse Goal tasks that name expected results the current Goal does not have. */
export const validateGoalTaskExpectedResults = Effect.fnUntraced(function* (
  expectedResults: readonly ExpectedResult[],
  goalTasks: readonly GoalTaskNamingExpectedResults[],
): Effect.fn.Return<void, PlanExpectedResultsRejected> {
  const unknown = unknownGoalTaskExpectedResults(expectedResults, goalTasks);
  if (Arr.isReadonlyArrayNonEmpty(unknown))
    return yield* PlanExpectedResultsRejected.make({ unknown });
});
