import { Effect, Match, Option, Schema } from "effect";
import { Tool } from "effect/ai";
import { SecureRandom } from "effect/crypto";
import { SqlClient } from "effect/sql";
import type { BoardEdits, MarkReconciledInput } from "../goal-board/board-edits.ts";
import { DomainQuestionInput } from "../questions/contracts.ts";
import { DomainQuestions } from "../questions/questions.ts";
import { sessionProjectFinder } from "../sessions/session-project.ts";
import { GoalStates } from "./goal-state.ts";

/**
 * The planner's domain question tools (read_domain_questions, edit_domain_questions) and the
 * Goal task agent's record_agent_assumption. Their inputs and answers are plain objects keyed by `action` and
 * `error`, never `_tag`; a refusal answers an error code instead of failing the call.
 */

/** The calling conversation's project and Goal, and whether the Goal is finished. */
export interface QuestionToolSession {
  readonly projectId: string;
  readonly goalInstanceId: string | null;
  /** The Goal is completed or its Plan completed or closed: its questions no longer change. */
  readonly finished: boolean;
}

/** Reads `sessionId`'s project, Goal and whether that Goal is finished. */
export const questionToolSession = Effect.fn("QuestionTools.session")(function* (
  sessionId: string,
) {
  const sql = yield* SqlClient.SqlClient;
  const goalStates = yield* GoalStates;
  const projectId = yield* Effect.flatMap(sessionProjectFinder(sql)(sessionId), Effect.fromOption);
  const state = yield* goalStates.get(sessionId);
  return {
    projectId,
    goalInstanceId: yield* goalStates.goalInstanceId(sessionId),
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
  Schema.Struct({ action: Schema.Literal("add"), question: DomainQuestionInput }),
  Schema.Struct({ action: Schema.Literal("edit"), question: DomainQuestionInput }),
  Schema.Struct({ action: Schema.Literal("delete"), questionId: Schema.String }),
  Schema.Struct({
    action: Schema.Literal("mark_reconciled"),
    questionIds: Schema.optional(Schema.Array(Schema.String)),
    reconciledGoalTaskIds: Schema.Array(Schema.String),
  }),
  Schema.Struct({
    action: Schema.Literal("record_agent_assumption"),
    ...AssumptionText,
    goalTaskId: Schema.optional(Schema.String),
  }),
  Schema.Struct({ action: Schema.Literal("delete_agent_assumption"), assumptionId: Schema.String }),
]);
// A flat object at the top: providers refuse a union there.
export const EditDomainQuestionsInput = Schema.Struct({ edit: QuestionEdit });
export type EditDomainQuestionsInput = typeof EditDomainQuestionsInput.Type;

export const RecordAgentAssumptionInput = Schema.Struct(AssumptionText);
export type RecordAgentAssumptionInput = typeof RecordAgentAssumptionInput.Type;

export const readDomainQuestions = {
  name: "read_domain_questions",
  description:
    "Read this Goal's domain questions (each with its number, choices, default and answer: choiceId, note and resolution confirmed_default, applied_pre_merge, reconciling or unapplied_post_merge, which means the answer was not applied to this Goal and does not imply a completed merge) and the agent assumptions the planner and Goal task agents recorded.",
  parameters: Tool.EmptyParams,
} as const;

export const editDomainQuestions = {
  name: "edit_domain_questions",
  description: `Change this Goal's domain questions or agent assumptions, one edit per call. Send it as edit; edit.action picks the change:
- add: a new question (questionId not yet used); edit: replace a question with the same questionId. Write recipientRole, question, context, choices and defaultRationale for a non-developer: no code paths, wiki links or commit hashes. defaultChoiceId must name one of its choices; the work follows it until the question is answered.
- delete: remove a question by questionId.
- mark_reconciled: after adapting the board to domain question answers, mark those questions reconciled (questionIds; every reconciling question when omitted). The Goal tasks in reconciledGoalTaskIds lose their QuestionReconciling pending reason.
- record_agent_assumption: a small non-blocking assumption the work proceeds on (summary, rationale, optional goalTaskId); delete_agent_assumption removes one by assumptionId.
Refusals answer an error code: choice_invalid (defaultChoiceId names no choice), QuestionNotSelfContained (field and matched text), question_exists, question_not_found, assumption_not_found, goal_finished, no_goal, board_unavailable.`,
  parameters: EditDomainQuestionsInput,
} as const;

export const recordAgentAssumption = {
  name: "record_agent_assumption",
  description:
    "Record a small non-blocking assumption you proceed on for this Goal task (summary, rationale), such as a naming or default the Goal task leaves open. It does not stop the Goal task; the person reviewing the release reads it. Use request_goal_task_decision RuleUnclear instead when the Goal task cannot proceed safely without a decision.",
  parameters: RecordAgentAssumptionInput,
} as const;

/** Ends the planner's QuestionReconciling pending reasons, as the calling session's Goal board does. */
type MarkReconciled = (
  input: Omit<MarkReconciledInput, "sessionId">,
) => ReturnType<BoardEdits["Service"]["markReconciled"]>;

const newAssumptionId = Effect.map(
  Effect.flatMap(SecureRandom.SecureRandom, (random) => random.uuidV7()),
  (id) => `assumption-${id}`,
);

/** Records a Goal task agent's assumption for the Goal task it runs. */
export const recordGoalTaskAssumption = (
  input: RecordAgentAssumptionInput & {
    readonly projectId: string;
    readonly goalInstanceId: string;
    readonly goalTaskId: string;
  },
) =>
  Effect.gen(function* () {
    const questions = yield* DomainQuestions;
    const saved = yield* questions.recordAgentAssumption(input.projectId, input.goalInstanceId, {
      assumptionId: yield* newAssumptionId,
      summary: input.summary,
      rationale: input.rationale,
      goalTaskId: input.goalTaskId,
      recordedBy: "goal_task_agent",
    });
    return { recorded: true as const, assumptionId: saved.assumptionId };
  });

/** The planner tools' handlers over the calling session. */
export const questionToolHandlers = <E, R>({
  session,
  markReconciled,
}: {
  readonly session: Effect.Effect<QuestionToolSession, E, R>;
  readonly markReconciled: Option.Option<MarkReconciled>;
}) => {
  const read = () =>
    Effect.gen(function* () {
      const questions = yield* DomainQuestions;
      const { projectId, goalInstanceId } = yield* session;
      if (goalInstanceId === null) return { error: "no_goal" as const };
      return {
        questions: yield* questions.listQuestions(projectId, goalInstanceId),
        assumptions: yield* questions.listAssumptions(projectId, goalInstanceId),
      };
    });

  const edit = ({ edit }: EditDomainQuestionsInput) =>
    Effect.gen(function* () {
      const questions = yield* DomainQuestions;
      const current = yield* session;
      const goal = current.goalInstanceId;
      if (goal === null) return { error: "no_goal" as const };
      if (current.finished) return { error: "goal_finished" as const };
      const { projectId } = current;
      const exists = (questionId: string) => questions.hasQuestion(projectId, goal, questionId);
      const save = (question: DomainQuestionInput) =>
        questions.saveQuestion(projectId, goal, question).pipe(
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
              return yield* save(question);
            }),
          edit: ({ question }) =>
            Effect.gen(function* () {
              if (!(yield* exists(question.questionId)))
                return { error: "question_not_found" as const, questionId: question.questionId };
              return yield* save(question);
            }),
          delete: ({ questionId }) =>
            questions.deleteQuestion(projectId, goal, questionId).pipe(
              Effect.as({ deleted: true as const, questionId }),
              Effect.catchTag("QuestionNotFound", () =>
                Effect.succeed({ error: "question_not_found" as const, questionId }),
              ),
            ),
          mark_reconciled: ({ questionIds, reconciledGoalTaskIds }) =>
            Option.match(markReconciled, {
              onNone: () => Effect.succeed({ error: "board_unavailable" as const }),
              onSome: (mark) =>
                mark({ questionIds, reconciledGoalTaskIds }).pipe(
                  Effect.catchTag("QuestionAnswerRefused", ({ reason }) =>
                    Effect.succeed({ error: reason }),
                  ),
                ),
            }),
          record_agent_assumption: ({ summary, rationale, goalTaskId }) =>
            Effect.gen(function* () {
              const saved = yield* questions.recordAgentAssumption(projectId, goal, {
                assumptionId: yield* newAssumptionId,
                summary,
                rationale,
                goalTaskId: goalTaskId ?? null,
                recordedBy: "planner",
              });
              return { recorded: true as const, assumptionId: saved.assumptionId };
            }),
          delete_agent_assumption: ({ assumptionId }) =>
            questions.deleteAssumption(projectId, goal, assumptionId).pipe(
              Effect.as({ deleted: true as const, assumptionId }),
              Effect.catchTag("AssumptionNotFound", () =>
                Effect.succeed({ error: "assumption_not_found" as const, assumptionId }),
              ),
            ),
        }),
      );
    });

  return { readDomainQuestions: read, editDomainQuestions: edit };
};
