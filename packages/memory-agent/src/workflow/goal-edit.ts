import { Effect, Match, Schema } from "effect";
import { actionUnion, eachAction } from "../each-action.ts";
import { ExpectedResult, GoalQuestion, ExpectedResultId, type GoalArtifact } from "./contracts.ts";
import type { UpdateGoal } from "./workflow.ts";

/** The Goal's plain text lists an edit can change item by item. */
const GoalList = Schema.Literals(["constraints", "nonGoals", "assumptions"]).annotate({
  identifier: "GoalList",
  description: "Which list of the Goal the item is in.",
});
type GoalList = typeof GoalList.Type;

const Text = Schema.String.pipe(Schema.check(Schema.isTrimmed(), Schema.isMinLength(1))).annotate({
  identifier: "GoalText",
});

/**
 * One small change to the current Goal; `action` picks it. A change names what it touches by id
 * (expected results, questions) or by exact text (list items), so the rest of the Goal is not
 * resent.
 */
const GoalEdit = actionUnion([
  Schema.Struct({ action: Schema.Literal("set_statement"), statement: Text }),
  Schema.Struct({
    action: Schema.Literal("set_status"),
    status: Schema.Literals(["draft", "active"]),
  }),
  Schema.Struct({ action: Schema.Literal("add_expected_result"), expectedResult: ExpectedResult }),
  Schema.Struct({
    action: Schema.Literal("edit_expected_result"),
    expectedResultId: ExpectedResultId,
    text: Text,
  }),
  Schema.Struct({
    action: Schema.Literal("remove_expected_result"),
    expectedResultId: ExpectedResultId,
  }),
  eachAction({ actions: ["add_item", "remove_item"], fields: { list: GoalList, text: Text } }),
  Schema.Struct({ action: Schema.Literal("edit_item"), list: GoalList, text: Text, newText: Text }),
  Schema.Struct({ action: Schema.Literal("add_question"), question: GoalQuestion }),
  Schema.Struct({
    action: Schema.Literal("edit_question"),
    questionId: Schema.String,
    question: Schema.optionalKey(Text),
    blocking: Schema.optionalKey(Schema.Boolean),
  }),
  Schema.Struct({ action: Schema.Literal("remove_question"), questionId: Schema.String }),
]);
type GoalEdit = typeof GoalEdit.Type;

/** Changes to the Goal version the model read, applied in order and saved as its next version. */
export const EditGoal = Schema.Struct({
  goalVersion: Schema.Int,
  edits: Schema.Array(GoalEdit).pipe(Schema.check(Schema.isMinLength(1))),
});
export type EditGoal = typeof EditGoal.Type;

export class GoalEditRefused extends Schema.TaggedError<
  GoalEditRefused,
  { readonly brand: unique symbol }
>()("GoalEditRefused", {
  reason: Schema.Literals([
    "goal_missing",
    "goal_version_conflict",
    "expected_result_missing",
    "expected_result_exists",
    "item_missing",
    "item_exists",
    "question_missing",
    "question_exists",
  ]),
  /** The 0-based position of the refused edit in the call; none when the call itself was refused. */
  edit: Schema.NullOr(Schema.Int),
}) {}

/**
 * The Goal `edits` make of `goal`, as a whole Goal to save. A refused edit saves none of the call's
 * edits. A Goal that was neither draft nor active becomes active unless an edit sets its status.
 */
export const applyGoalEdits = Effect.fnUntraced(function* (
  goal: GoalArtifact | null,
  input: EditGoal,
): Effect.fn.Return<UpdateGoal, GoalEditRefused> {
  if (goal === null) return yield* GoalEditRefused.make({ reason: "goal_missing", edit: null });
  if (goal.version !== input.goalVersion)
    return yield* GoalEditRefused.make({ reason: "goal_version_conflict", edit: null });
  const start: UpdateGoal = {
    statement: goal.statement,
    expectedResults: goal.expectedResults,
    constraints: goal.constraints,
    nonGoals: goal.nonGoals,
    assumptions: goal.assumptions,
    openQuestions: goal.openQuestions,
    status: goal.status === "draft" ? "draft" : "active",
  };
  return yield* Effect.reduce(
    input.edits.map((edit, index) => ({ edit, index })),
    () => start,
    (draft, { edit, index }) => applyGoalEdit(draft, edit, index),
  );
});

const applyGoalEdit = (
  draft: UpdateGoal,
  edit: GoalEdit,
  index: number,
): Effect.Effect<UpdateGoal, GoalEditRefused> => {
  const refuse = (reason: GoalEditRefused["reason"]) =>
    Effect.fail(GoalEditRefused.make({ reason, edit: index }));
  const hasExpectedResult = (id: string) =>
    draft.expectedResults.some((expectedResult) => expectedResult.id === id);
  const hasQuestion = (id: string) => draft.openQuestions.some((question) => question.id === id);
  const hasItem = (list: GoalList, text: string) => draft[list].includes(text);
  return Match.value(edit).pipe(
    Match.discriminatorsExhaustive("action")({
      set_statement: ({ statement }) => Effect.succeed({ ...draft, statement }),
      set_status: ({ status }) => Effect.succeed({ ...draft, status }),
      add_expected_result: ({ expectedResult }) =>
        hasExpectedResult(expectedResult.id)
          ? refuse("expected_result_exists")
          : Effect.succeed({
              ...draft,
              expectedResults: [...draft.expectedResults, expectedResult],
            }),
      edit_expected_result: ({ expectedResultId, text }) =>
        hasExpectedResult(expectedResultId)
          ? Effect.succeed({
              ...draft,
              expectedResults: draft.expectedResults.map((expectedResult) =>
                expectedResult.id === expectedResultId
                  ? { ...expectedResult, text }
                  : expectedResult,
              ),
            })
          : refuse("expected_result_missing"),
      remove_expected_result: ({ expectedResultId }) =>
        hasExpectedResult(expectedResultId)
          ? Effect.succeed({
              ...draft,
              expectedResults: draft.expectedResults.filter(
                (expectedResult) => expectedResult.id !== expectedResultId,
              ),
            })
          : refuse("expected_result_missing"),
      add_item: ({ list, text }) =>
        hasItem(list, text)
          ? refuse("item_exists")
          : Effect.succeed({ ...draft, [list]: [...draft[list], text] }),
      edit_item: ({ list, text, newText }) =>
        !hasItem(list, text)
          ? refuse("item_missing")
          : text !== newText && hasItem(list, newText)
            ? refuse("item_exists")
            : Effect.succeed({
                ...draft,
                [list]: draft[list].map((item) => (item === text ? newText : item)),
              }),
      remove_item: ({ list, text }) =>
        hasItem(list, text)
          ? Effect.succeed({ ...draft, [list]: draft[list].filter((item) => item !== text) })
          : refuse("item_missing"),
      add_question: ({ question }) =>
        hasQuestion(question.id)
          ? refuse("question_exists")
          : Effect.succeed({ ...draft, openQuestions: [...draft.openQuestions, question] }),
      edit_question: ({ questionId, question, blocking }) =>
        hasQuestion(questionId)
          ? Effect.succeed({
              ...draft,
              openQuestions: draft.openQuestions.map((open) =>
                open.id === questionId
                  ? {
                      ...open,
                      question: question ?? open.question,
                      blocking: blocking ?? open.blocking,
                    }
                  : open,
              ),
            })
          : refuse("question_missing"),
      remove_question: ({ questionId }) =>
        hasQuestion(questionId)
          ? Effect.succeed({
              ...draft,
              openQuestions: draft.openQuestions.filter((open) => open.id !== questionId),
            })
          : refuse("question_missing"),
    }),
  );
};
