import { Array as Arr, Effect, HashSet, Iterable, Schema } from "effect";
import { type ExpectedResult, ExpectedResultId, type PlanStep } from "./contracts.ts";

/** A step that names an expected result id the current Goal does not have. */
export const UnknownStepExpectedResult = Schema.Struct({
  stepId: Schema.String,
  expectedResultId: ExpectedResultId,
}).pipe(Schema.encodeKeys({ expectedResultId: "outcomeId" }));
export type UnknownStepExpectedResult = typeof UnknownStepExpectedResult.Type;

/** A Plan change refused because its steps name expected results the current Goal does not have. */
export class PlanExpectedResultsRejected extends Schema.TaggedError<
  PlanExpectedResultsRejected,
  { readonly brand: unique symbol }
>()("PlanExpectedResultsRejected", { unknown: Schema.NonEmptyArray(UnknownStepExpectedResult) }) {}

/** The refusal as the model reads it. */
export const unknownStepExpectedResultText = ({
  stepId,
  expectedResultId,
}: UnknownStepExpectedResult) =>
  `step ${stepId} names expected result ${expectedResultId}, which the current Goal does not have`;

type StepNamingExpectedResults = Pick<PlanStep, "id" | "expectedResults">;

/** Each expected result id a step names that is not one of `expectedResults`, once per step. */
const unknownStepExpectedResults = (
  expectedResults: readonly ExpectedResult[],
  steps: readonly StepNamingExpectedResults[],
): ReadonlyArray<UnknownStepExpectedResult> => {
  const ids = HashSet.fromIterable(
    Iterable.map(expectedResults, (expectedResult) => expectedResult.id),
  );
  return steps.flatMap((step) =>
    Arr.dedupe(step.expectedResults)
      .filter((expectedResultId) => !HashSet.has(ids, expectedResultId))
      .map((expectedResultId) => ({ stepId: step.id, expectedResultId })),
  );
};

/** Plan saves refuse steps that name expected results the current Goal does not have. */
export const validateStepExpectedResults = Effect.fnUntraced(function* (
  expectedResults: readonly ExpectedResult[],
  steps: readonly StepNamingExpectedResults[],
): Effect.fn.Return<void, PlanExpectedResultsRejected> {
  const unknown = unknownStepExpectedResults(expectedResults, steps);
  if (Arr.isReadonlyArrayNonEmpty(unknown))
    return yield* PlanExpectedResultsRejected.make({ unknown });
});
