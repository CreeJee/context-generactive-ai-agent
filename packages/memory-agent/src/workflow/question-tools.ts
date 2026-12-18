import { Effect, Match, Option, Schema } from "effect";
import { SecureRandom } from "effect/crypto";
import { SqlClient, SqlSchema } from "effect/sql";
import { QuestionAnswerRefused, StakeholderQuestionInput } from "../questions/contracts.ts";
import { GoalQuestions } from "../questions/questions.ts";
import { Workflows } from "./workflow.ts";

/**
 * The planner's stakeholder question tools (read_goal_questions, edit_goal_questions) and the
 * card agent's record_assumption. Their inputs and answers are plain objects keyed by `action` and
 * `error`, never `_tag`; a refusal answers an error code instead of failing the call.
 */

/** The calling conversation's project and Goal, and whether the Goal is finished. */
export interface QuestionToolSession {
  readonly projectId: string;
  readonly goalInstanceId: string | null;
  /** The Goal is completed or its Plan completed or closed: its questions no longer change. */
  readonly finished: boolean;
}

const ProjectRow = Schema.Struct({ project_id: Schema.String });

/** Reads `sessionId`'s project, Goal and whether that Goal is finished. */
export const questionToolSession = Effect.fn("QuestionTools.session")(function* (
  sessionId: string,
) {
  const sql = yield* SqlClient.SqlClient;
  const workflows = yield* Workflows;
  const project = yield* SqlSchema.findOne({
    Request: Schema.String,
    Result: ProjectRow,
    execute: (id) => sql`SELECT project_id FROM sessions WHERE id = ${id}`,
  })(sessionId);
  const state = yield* workflows.get(sessionId);
  return {
    projectId: project.project_id,
    goalInstanceId: yield* workflows.goalInstanceId(sessionId),
    finished:
      state.goal?.status === "completed" ||
      state.plan?.status === "completed" ||
      state.plan?.status === "closed",
  } satisfies QuestionToolSession;
});

const AssumptionText = {
  summary: Schema.String.annotate({ description: "The assumption, in one sentence." }),
  rationale: Schema.String.annotate({ description: "Why it is safe to proceed on it." }),
};

const QuestionEdit = Schema.Union([
  Schema.Struct({ action: Schema.Literal("add"), question: StakeholderQuestionInput }),
  Schema.Struct({ action: Schema.Literal("edit"), question: StakeholderQuestionInput }),
  Schema.Struct({ action: Schema.Literal("delete"), questionId: Schema.String }),
  Schema.Struct({
    action: Schema.Literal("mark_reconciled"),
    questionIds: Schema.optional(Schema.Array(Schema.String)),
    reconciledCardIds: Schema.Array(Schema.String),
  }),
  Schema.Struct({
    action: Schema.Literal("record_assumption"),
    ...AssumptionText,
    cardId: Schema.optional(Schema.String),
  }),
  Schema.Struct({ action: Schema.Literal("delete_assumption"), assumptionId: Schema.String }),
]);
// A flat object at the top: providers refuse a union there.
export const EditGoalQuestionsInput = Schema.Struct({ edit: QuestionEdit });
export type EditGoalQuestionsInput = typeof EditGoalQuestionsInput.Type;

export const RecordAssumptionInput = Schema.Struct(AssumptionText);
export type RecordAssumptionInput = typeof RecordAssumptionInput.Type;

export const readGoalQuestions = {
  name: "read_goal_questions",
  description:
    "Read this Goal's stakeholder questions (each with its number, choices, default and answer: choiceId, note and resolution confirmed_default, applied_pre_merge, reconciling or unapplied_post_merge) and the agent assumptions the planner and card agents recorded.",
  parameters: Schema.Struct({}),
} as const;

export const editGoalQuestions = {
  name: "edit_goal_questions",
  description: `Change this Goal's stakeholder questions or agent assumptions, one edit per call. Send it as edit; edit.action picks the change:
- add: a new question (questionId not yet used); edit: replace a question with the same questionId. Write recipientRole, question, context, choices and defaultRationale for a non-developer: no code paths, wiki links or commit hashes. defaultChoiceId must name one of its choices; the work follows it until the stakeholder answers.
- delete: remove a question by questionId.
- mark_reconciled: after adapting the board to stakeholder answers, mark those questions reconciled (questionIds; every reconciling question when omitted). The cards in reconciledCardIds lose their QuestionReconciling hold.
- record_assumption: a small non-blocking assumption the work proceeds on (summary, rationale, optional cardId); delete_assumption removes one by assumptionId.
Refusals answer an error code: choice_invalid (defaultChoiceId names no choice), QuestionNotSelfContained (field and matched text), question_exists, question_not_found, assumption_not_found, goal_finished, no_goal, board_unavailable.`,
  parameters: EditGoalQuestionsInput,
} as const;

export const recordAssumption = {
  name: "record_assumption",
  description:
    "Record a small non-blocking assumption you proceed on for this card (summary, rationale), such as a naming or default the card leaves open. It does not stop the card; the person reviewing the release reads it. Use yield_card RuleUnclear instead when the card cannot proceed safely without a decision.",
  parameters: RecordAssumptionInput,
} as const;

/**
 * Ends the planner's QuestionReconciling holds, as the kanban board does for mark_reconciled; a
 * refusal answers its QuestionAnswerRefused reason as the error code.
 */
export type MarkReconciled<E> = (input: {
  readonly questionIds?: ReadonlyArray<string> | undefined;
  readonly reconciledCardIds: ReadonlyArray<string>;
}) => Effect.Effect<
  | { readonly reconciledQuestionIds: ReadonlyArray<string> }
  | { readonly error: QuestionAnswerRefused["reason"] },
  E
>;

const newAssumptionId = Effect.map(
  Effect.flatMap(SecureRandom.SecureRandom, (random) => random.uuidV7()),
  (id) => `assumption-${id}`,
);

/** Records a card agent's assumption for the card it runs. */
export const recordCardAssumption = (
  input: RecordAssumptionInput & {
    readonly projectId: string;
    readonly goalInstanceId: string;
    readonly cardId: string;
  },
) =>
  Effect.gen(function* () {
    const questions = yield* GoalQuestions;
    const saved = yield* questions.recordAssumption(input.projectId, input.goalInstanceId, {
      assumptionId: yield* newAssumptionId,
      summary: input.summary,
      rationale: input.rationale,
      cardId: input.cardId,
      recordedBy: "card_agent",
    });
    return { recorded: true as const, assumptionId: saved.assumptionId };
  });

/** The planner tools' handlers over the calling session. */
export const questionToolHandlers = <E, R, ME>({
  session,
  markReconciled,
}: {
  readonly session: Effect.Effect<QuestionToolSession, E, R>;
  readonly markReconciled: Option.Option<MarkReconciled<ME>>;
}) => {
  const read = () =>
    Effect.gen(function* () {
      const questions = yield* GoalQuestions;
      const { projectId, goalInstanceId } = yield* session;
      if (goalInstanceId === null) return { error: "no_goal" as const };
      return {
        questions: yield* questions.listQuestions(projectId, goalInstanceId),
        assumptions: yield* questions.listAssumptions(projectId, goalInstanceId),
      };
    });

  const edit = ({ edit }: EditGoalQuestionsInput) =>
    Effect.gen(function* () {
      const questions = yield* GoalQuestions;
      const current = yield* session;
      const goal = current.goalInstanceId;
      if (goal === null) return { error: "no_goal" as const };
      if (current.finished) return { error: "goal_finished" as const };
      const { projectId } = current;
      const exists = (questionId: string) =>
        Effect.map(questions.listQuestions(projectId, goal), (all) =>
          all.some((found) => found.questionId === questionId),
        );
      const put = (question: StakeholderQuestionInput) =>
        questions.putQuestion(projectId, goal, question).pipe(
          Effect.as({ saved: true as const, questionId: question.questionId }),
          Effect.catchTags({
            InvalidQuestionDefault: ({ questionId, defaultChoiceId }) =>
              Effect.succeed({ error: "choice_invalid" as const, questionId, defaultChoiceId }),
            QuestionNotSelfContained: ({ questionId, field, matched }) =>
              Effect.succeed({
                error: "QuestionNotSelfContained" as const,
                questionId,
                field,
                matched,
              }),
          }),
        );
      return yield* Match.value(edit).pipe(
        Match.discriminatorsExhaustive("action")({
          add: ({ question }) =>
            Effect.gen(function* () {
              if (yield* exists(question.questionId))
                return { error: "question_exists" as const, questionId: question.questionId };
              return yield* put(question);
            }),
          edit: ({ question }) =>
            Effect.gen(function* () {
              if (!(yield* exists(question.questionId)))
                return { error: "question_not_found" as const, questionId: question.questionId };
              return yield* put(question);
            }),
          delete: ({ questionId }) =>
            questions.deleteQuestion(projectId, goal, questionId).pipe(
              Effect.as({ deleted: true as const, questionId }),
              Effect.catchTag("QuestionNotFound", () =>
                Effect.succeed({ error: "question_not_found" as const, questionId }),
              ),
            ),
          mark_reconciled: ({ questionIds, reconciledCardIds }) =>
            Option.match(markReconciled, {
              onNone: () => Effect.succeed({ error: "board_unavailable" as const }),
              onSome: (mark) => mark({ questionIds, reconciledCardIds }),
            }),
          record_assumption: ({ summary, rationale, cardId }) =>
            Effect.gen(function* () {
              const saved = yield* questions.recordAssumption(projectId, goal, {
                assumptionId: yield* newAssumptionId,
                summary,
                rationale,
                cardId: cardId ?? null,
                recordedBy: "planner",
              });
              return { recorded: true as const, assumptionId: saved.assumptionId };
            }),
          delete_assumption: ({ assumptionId }) =>
            questions.deleteAssumption(projectId, goal, assumptionId).pipe(
              Effect.as({ deleted: true as const, assumptionId }),
              Effect.catchTag("AssumptionNotFound", () =>
                Effect.succeed({ error: "assumption_not_found" as const, assumptionId }),
              ),
            ),
        }),
      );
    });

  return { readGoalQuestions: read, editGoalQuestions: edit };
};
