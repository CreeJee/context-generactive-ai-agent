import { Schema } from "effect";

/**
 * A Goal's domain questions (도메인 질문) and agent assumptions (에이전트 가정), kept in
 * domain_questions and agent_assumptions apart from the Goal artifact's assumptions and openQuestions.
 */

const QuestionOrigin = Schema.Literals(["new_spec", "legacy_behavior_confirmation"]);
type QuestionOrigin = typeof QuestionOrigin.Type;

/** One answer option: what whoever answers will see happen and what it costs to build. */
const QuestionChoice = Schema.Struct({
  id: Schema.String,
  label: Schema.String,
  experience: Schema.String,
  buildCost: Schema.String,
});
type QuestionChoice = typeof QuestionChoice.Type;

/** How an answer was applied, including whether it needs Goal Task Reconciliation. */
const AnswerResolution = Schema.Literals([
  "confirmed_default",
  "applied_pre_merge",
  "reconciling",
  "unapplied_post_merge",
]);
type AnswerResolution = typeof AnswerResolution.Type;

/** A follow-up Goal proposed for an answer not applied to the current Goal; never started on its own. */
const SuggestedGoal = Schema.Struct({
  statement: Schema.String,
  rationale: Schema.String,
});
type SuggestedGoal = typeof SuggestedGoal.Type;

export const QuestionAnswer = Schema.Struct({
  choiceId: Schema.String,
  note: Schema.optional(Schema.String),
  resolution: AnswerResolution,
  suggestedGoal: Schema.optional(SuggestedGoal),
  answeredAt: Schema.String,
  reconciledGoalTaskIds: Schema.optional(Schema.Array(Schema.String)),
});
export type QuestionAnswer = typeof QuestionAnswer.Type;

/** What the planner writes for a question; position, number and answer are the store's. */
export const DomainQuestionInput = Schema.Struct({
  questionId: Schema.String,
  recipientRole: Schema.String,
  origin: QuestionOrigin,
  question: Schema.String,
  context: Schema.String,
  choices: Schema.Array(QuestionChoice),
  defaultChoiceId: Schema.String,
  defaultRationale: Schema.String,
  affectedRuleIds: Schema.Array(Schema.String),
  affectedGoalTaskIds: Schema.Array(Schema.String),
});
export type DomainQuestionInput = typeof DomainQuestionInput.Type;

/** A stored question; `number` counts from 1 in position order. */
export const DomainQuestion = Schema.Struct({
  ...DomainQuestionInput.fields,
  number: Schema.Int,
  answer: Schema.NullOr(QuestionAnswer),
});
export type DomainQuestion = typeof DomainQuestion.Type;

const AssumptionRecorder = Schema.Literals(["planner", "goal_task_agent"]);
type AssumptionRecorder = typeof AssumptionRecorder.Type;

export const AgentAssumption = Schema.Struct({
  assumptionId: Schema.String,
  summary: Schema.String,
  rationale: Schema.String,
  goalTaskId: Schema.NullOr(Schema.String),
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

/** A field shown to whoever answers names code, a wiki link or a commit, which a non-developer cannot read. */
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
