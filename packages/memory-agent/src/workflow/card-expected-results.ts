import { Array as Arr, Effect, HashSet, Iterable, Schema } from "effect";
import { type ExpectedResult, ExpectedResultId, type Card } from "./contracts.ts";

/** A card that names an expected result id the current Goal does not have. */
export const UnknownCardExpectedResult = Schema.Struct({
  cardId: Schema.String,
  expectedResultId: ExpectedResultId,
});
export type UnknownCardExpectedResult = typeof UnknownCardExpectedResult.Type;

/** A Plan change refused because its cards name expected results the current Goal does not have. */
export class PlanExpectedResultsRejected extends Schema.TaggedError<
  PlanExpectedResultsRejected,
  { readonly brand: unique symbol }
>()("PlanExpectedResultsRejected", { unknown: Schema.NonEmptyArray(UnknownCardExpectedResult) }) {}

/** The refusal as the model reads it. */
export const unknownCardExpectedResultText = ({
  cardId,
  expectedResultId,
}: UnknownCardExpectedResult) =>
  `card ${cardId} names expected result ${expectedResultId}, which the current Goal does not have`;

type CardNamingExpectedResults = Pick<Card, "id" | "expectedResults">;

/** Each expected result id a card names that is not one of `expectedResults`, once per card. */
const unknownCardExpectedResults = (
  expectedResults: readonly ExpectedResult[],
  cards: readonly CardNamingExpectedResults[],
): ReadonlyArray<UnknownCardExpectedResult> => {
  const ids = HashSet.fromIterable(
    Iterable.map(expectedResults, (expectedResult) => expectedResult.id),
  );
  return cards.flatMap((card) =>
    Arr.dedupe(card.expectedResults)
      .filter((expectedResultId) => !HashSet.has(ids, expectedResultId))
      .map((expectedResultId) => ({ cardId: card.id, expectedResultId })),
  );
};

/** Plan saves refuse cards that name expected results the current Goal does not have. */
export const validateCardExpectedResults = Effect.fnUntraced(function* (
  expectedResults: readonly ExpectedResult[],
  cards: readonly CardNamingExpectedResults[],
): Effect.fn.Return<void, PlanExpectedResultsRejected> {
  const unknown = unknownCardExpectedResults(expectedResults, cards);
  if (Arr.isReadonlyArrayNonEmpty(unknown))
    return yield* PlanExpectedResultsRejected.make({ unknown });
});
