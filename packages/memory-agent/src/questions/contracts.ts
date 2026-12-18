import { Schema } from "effect";

/**
 * A Goal's stakeholder questions (이해관계자 질문) and agent assumptions (에이전트 가정), kept in
 * goal_questions and goal_assumptions apart from the Goal artifact's assumptions and openQuestions.
 */

export const QuestionOrigin = Schema.Literals(["new_spec", "legacy_behavior_confirmation"]);
export type QuestionOrigin = typeof QuestionOrigin.Type;

/** One answer option: what the stakeholder will see happen and what it costs to build. */
export const QuestionChoice = Schema.Struct({
  id: Schema.String,
  label: Schema.String,
  experience: Schema.String,
  buildCost: Schema.String,
});
export type QuestionChoice = typeof QuestionChoice.Type;

/** How an answer was taken in (4-A 재조정). */
export const AnswerResolution = Schema.Literals([
  "confirmed_default",
  "applied_pre_merge",
  "reconciling",
  "unapplied_post_merge",
]);
export type AnswerResolution = typeof AnswerResolution.Type;

/** A follow-up Goal proposed for an answer that arrived after the merge; never started on its own. */
export const SuggestedGoal = Schema.Struct({
  statement: Schema.String,
  rationale: Schema.String,
});
export type SuggestedGoal = typeof SuggestedGoal.Type;

export const QuestionAnswer = Schema.Struct({
  choiceId: Schema.String,
  note: Schema.optional(Schema.String),
  resolution: AnswerResolution,
  suggestedGoal: Schema.optional(SuggestedGoal),
  answeredAt: Schema.String,
  reconciledCardIds: Schema.optional(Schema.Array(Schema.String)),
});
export type QuestionAnswer = typeof QuestionAnswer.Type;

/** What the planner writes for a question; position, number and answer are the store's. */
export const StakeholderQuestionInput = Schema.Struct({
  questionId: Schema.String,
  recipientRole: Schema.String,
  origin: QuestionOrigin,
  question: Schema.String,
  context: Schema.String,
  choices: Schema.Array(QuestionChoice),
  defaultChoiceId: Schema.String,
  defaultRationale: Schema.String,
  affectedRuleIds: Schema.Array(Schema.String),
  affectedCardIds: Schema.Array(Schema.String),
});
export type StakeholderQuestionInput = typeof StakeholderQuestionInput.Type;

/** A stored question; `number` counts from 1 in position order. */
export const StakeholderQuestion = Schema.Struct({
  ...StakeholderQuestionInput.fields,
  number: Schema.Int,
  answer: Schema.NullOr(QuestionAnswer),
});
export type StakeholderQuestion = typeof StakeholderQuestion.Type;

export const AssumptionRecorder = Schema.Literals(["planner", "card_agent"]);
export type AssumptionRecorder = typeof AssumptionRecorder.Type;

export const AgentAssumption = Schema.Struct({
  assumptionId: Schema.String,
  summary: Schema.String,
  rationale: Schema.String,
  cardId: Schema.NullOr(Schema.String),
  recordedBy: AssumptionRecorder,
  createdAt: Schema.String,
});
export type AgentAssumption = typeof AgentAssumption.Type;

/** The question's defaultChoiceId names none of its choices. */
export class InvalidQuestionDefault extends Schema.TaggedError<
  InvalidQuestionDefault,
  { readonly brand: unique symbol }
>()("InvalidQuestionDefault", {
  questionId: Schema.String,
  defaultChoiceId: Schema.String,
}) {}

/** A stakeholder-facing field names code, a wiki link or a commit, which a non-developer cannot read. */
export class QuestionNotSelfContained extends Schema.TaggedError<
  QuestionNotSelfContained,
  { readonly brand: unique symbol }
>()("QuestionNotSelfContained", {
  questionId: Schema.String,
  field: Schema.String,
  matched: Schema.String,
}) {}

export class QuestionNotFound extends Schema.TaggedError<
  QuestionNotFound,
  { readonly brand: unique symbol }
>()("QuestionNotFound", {
  goalInstanceId: Schema.String,
  questionId: Schema.String,
}) {}

export class AssumptionNotFound extends Schema.TaggedError<
  AssumptionNotFound,
  { readonly brand: unique symbol }
>()("AssumptionNotFound", {
  goalInstanceId: Schema.String,
  assumptionId: Schema.String,
}) {}

/** An answer the Goal cannot take: its choice is none of the question's, or the conversation has no Goal. */
export class QuestionAnswerRefused extends Schema.TaggedError<
  QuestionAnswerRefused,
  { readonly brand: unique symbol }
>()("QuestionAnswerRefused", {
  reason: Schema.Literals(["choice_invalid", "goal_missing"]),
}) {}
