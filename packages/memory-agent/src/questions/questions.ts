import { Array as Arr, Clock, Context, DateTime, Effect, Layer, Option, Schema } from "effect";
import { SqlClient, SqlSchema } from "effect/sql";
import {
  AgentAssumption,
  AssumptionNotFound,
  InvalidQuestionDefault,
  QuestionAnswer,
  QuestionNotFound,
  QuestionNotSelfContained,
  DomainQuestionInput,
  type DomainQuestion,
} from "./contracts.ts";

/**
 * A Goal's domain questions and agent assumptions in the owner's SQLite. A question is put
 * (added at the end, or replaced in place) only when its default names one of its choices and its
 * text for whoever answers reads on its own, without code paths, wiki links or commit hashes.
 */

/** Text a non-developer cannot follow: repository paths, code files, wiki links, commit hashes. */
const notSelfContained =
  /\b(?:src|packages)\/|\.(?:ts|tsx)\b|\bwiki:|\[\[[^\]]*\]\]|\b[0-9a-f]{7,40}\b/i;

/** The first field shown to whoever answers the question that is not self-contained. */
const selfContainmentProblem = (
  question: DomainQuestionInput,
): Option.Option<{ readonly field: string; readonly matched: string }> => {
  const fields: ReadonlyArray<readonly [string, string]> = [
    ["recipientRole", question.recipientRole],
    ["question", question.question],
    ["context", question.context],
    ...question.choices.flatMap((choice, index): ReadonlyArray<readonly [string, string]> => [
      [`choices[${index}].label`, choice.label],
      [`choices[${index}].experience`, choice.experience],
      [`choices[${index}].buildCost`, choice.buildCost],
    ]),
    ["defaultRationale", question.defaultRationale],
  ];
  return Arr.findFirst(fields, ([field, text]) =>
    Option.map(Option.fromNullishOr(notSelfContained.exec(text)), (match) => ({
      field,
      matched: match[0],
    })),
  );
};

const QuestionRow = Schema.Struct({
  question_id: Schema.String,
  position: Schema.Int,
  question_json: Schema.fromJsonString(DomainQuestionInput),
  answer_json: Schema.NullOr(Schema.fromJsonString(QuestionAnswer)),
});

const ProjectDomainQuestionRow = Schema.Struct({
  goal_instance_id: Schema.String,
  session_id: Schema.NullOr(Schema.String),
  session_title: Schema.NullOr(Schema.String),
  goal_status: Schema.NullOr(Schema.String),
  saved_at: Schema.String,
  question_id: Schema.String,
  position: Schema.Int,
  question_json: Schema.fromJsonString(DomainQuestionInput),
  answer_json: Schema.NullOr(Schema.fromJsonString(QuestionAnswer)),
});

const ProjectAssumptionRow = Schema.Struct({
  goalInstanceId: Schema.String,
  sessionId: Schema.NullOr(Schema.String),
  sessionTitle: Schema.NullOr(Schema.String),
  assumption: Schema.fromJsonString(AgentAssumption),
});

const ReconcilingAnswer = Schema.Struct({ questionId: Schema.String, choiceId: Schema.String });

const encodeQuestion = Schema.encodeEffect(Schema.fromJsonString(DomainQuestionInput));
const encodeAnswer = Schema.encodeEffect(Schema.fromJsonString(QuestionAnswer));

/** What a caller records as an assumption; the store stamps createdAt. */
export type AgentAssumptionInput = Omit<AgentAssumption, "createdAt">;

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const isoNow = Effect.map(Clock.currentTimeMillis, (millis) =>
    DateTime.formatIso(DateTime.makeUnsafe(millis)),
  );
  const GoalKey = Schema.Struct({ projectId: Schema.String, goalInstanceId: Schema.String });

  const questionRows = SqlSchema.findAll({
    Request: GoalKey,
    Result: QuestionRow,
    execute: ({ projectId, goalInstanceId }) => sql`
      SELECT question_id, position, question_json, answer_json FROM domain_questions
      WHERE project_id = ${projectId} AND goal_instance_id = ${goalInstanceId}
      ORDER BY position, question_id`,
  });

  const questionStored = SqlSchema.findOne({
    Request: Schema.Struct({ ...GoalKey.fields, questionId: Schema.String }),
    Result: Schema.Struct({ stored: Schema.BooleanFromBit }),
    execute: ({ projectId, goalInstanceId, questionId }) => sql`
      SELECT EXISTS (SELECT 1 FROM domain_questions
        WHERE project_id = ${projectId} AND goal_instance_id = ${goalInstanceId}
          AND question_id = ${questionId}) AS "stored"`,
  });
  /** Whether the Goal has a question with this id. */
  const hasQuestion = Effect.fn("DomainQuestions.hasQuestion")(function* (
    projectId: string,
    goalInstanceId: string,
    questionId: string,
  ) {
    return (yield* questionStored({ projectId, goalInstanceId, questionId })).stored;
  });

  /** The Goal's questions in position order, numbered from 1. */
  const listQuestions = Effect.fn("DomainQuestions.listQuestions")(function* (
    projectId: string,
    goalInstanceId: string,
  ) {
    const rows = yield* questionRows({ projectId, goalInstanceId });
    return rows.map((row, index): DomainQuestion => ({
      ...row.question_json,
      number: index + 1,
      answer: row.answer_json,
    }));
  });

  /** Adds the question at the end, or replaces the one with its id in place, keeping its answer. */
  const saveQuestion = Effect.fn("DomainQuestions.saveQuestion")(function* (
    projectId: string,
    goalInstanceId: string,
    question: DomainQuestionInput,
  ) {
    if (!question.choices.some(({ id }) => id === question.defaultChoiceId)) {
      return yield* InvalidQuestionDefault.make({
        questionId: question.questionId,
        defaultChoiceId: question.defaultChoiceId,
      });
    }
    const problem = selfContainmentProblem(question);
    if (Option.isSome(problem)) {
      return yield* QuestionNotSelfContained.make({
        questionId: question.questionId,
        ...problem.value,
      });
    }
    const json = yield* encodeQuestion(question);
    const savedAt = yield* isoNow;
    yield* sql`
        INSERT INTO domain_questions (project_id, goal_instance_id, question_id, position,
          recipient_role, origin, question_json, answer_json, saved_at)
        VALUES (${projectId}, ${goalInstanceId}, ${question.questionId},
          (SELECT COALESCE(MAX(position), 0) + 1 FROM domain_questions
            WHERE project_id = ${projectId} AND goal_instance_id = ${goalInstanceId}),
          ${question.recipientRole}, ${question.origin}, ${json}, NULL, ${savedAt})
        ON CONFLICT (project_id, goal_instance_id, question_id) DO UPDATE SET
          recipient_role = excluded.recipient_role, origin = excluded.origin,
          question_json = excluded.question_json, saved_at = excluded.saved_at`;
  }, sql.withTransaction);

  const deleteQuestion = Effect.fn("DomainQuestions.deleteQuestion")(function* (
    projectId: string,
    goalInstanceId: string,
    questionId: string,
  ) {
    const deleted = yield* sql<{ readonly question_id: string }>`
        DELETE FROM domain_questions WHERE project_id = ${projectId}
          AND goal_instance_id = ${goalInstanceId} AND question_id = ${questionId}
        RETURNING question_id`;
    if (deleted.length === 0) return yield* QuestionNotFound.make({ goalInstanceId, questionId });
  }, sql.withTransaction);

  /** Stores (or clears, with null) a question's answer; the answer flow decides what it holds. */
  const saveAnswer = Effect.fn("DomainQuestions.saveAnswer")(function* (
    projectId: string,
    goalInstanceId: string,
    questionId: string,
    answer: QuestionAnswer | null,
  ) {
    const json = answer === null ? null : yield* encodeAnswer(answer);
    const savedAt = yield* isoNow;
    const updated = yield* sql<{ readonly question_id: string }>`
        UPDATE domain_questions SET answer_json = ${json}, saved_at = ${savedAt}
        WHERE project_id = ${projectId} AND goal_instance_id = ${goalInstanceId}
          AND question_id = ${questionId}
        RETURNING question_id`;
    if (updated.length === 0) return yield* QuestionNotFound.make({ goalInstanceId, questionId });
  }, sql.withTransaction);

  /** Records the assumption, replacing one with the same id. */
  const recordAgentAssumption = Effect.fn("DomainQuestions.recordAgentAssumption")(function* (
    projectId: string,
    goalInstanceId: string,
    assumption: AgentAssumptionInput,
  ) {
    const createdAt = yield* isoNow;
    yield* sql`
      INSERT INTO agent_assumptions (project_id, goal_instance_id, assumption_id, summary,
        rationale, goal_task_id, recorded_by, created_at)
      VALUES (${projectId}, ${goalInstanceId}, ${assumption.assumptionId}, ${assumption.summary},
        ${assumption.rationale}, ${assumption.goalTaskId}, ${assumption.recordedBy}, ${createdAt})
      ON CONFLICT (project_id, goal_instance_id, assumption_id) DO UPDATE SET
        summary = excluded.summary, rationale = excluded.rationale, goal_task_id = excluded.goal_task_id,
        recorded_by = excluded.recorded_by`;
    return { ...assumption, createdAt } satisfies AgentAssumption;
  });

  const deleteAssumption = Effect.fn("DomainQuestions.deleteAssumption")(function* (
    projectId: string,
    goalInstanceId: string,
    assumptionId: string,
  ) {
    const deleted = yield* sql<{ readonly assumption_id: string }>`
      DELETE FROM agent_assumptions WHERE project_id = ${projectId}
        AND goal_instance_id = ${goalInstanceId} AND assumption_id = ${assumptionId}
      RETURNING assumption_id`;
    if (deleted.length === 0) {
      return yield* AssumptionNotFound.make({ goalInstanceId, assumptionId });
    }
  });

  const assumptionRows = SqlSchema.findAll({
    Request: GoalKey,
    Result: AgentAssumption,
    execute: ({ projectId, goalInstanceId }) => sql`
      SELECT assumption_id AS "assumptionId", summary, rationale, goal_task_id AS "goalTaskId",
        recorded_by AS "recordedBy", created_at AS "createdAt"
      FROM agent_assumptions
      WHERE project_id = ${projectId} AND goal_instance_id = ${goalInstanceId}
      ORDER BY created_at, assumption_id`,
  });

  const listAssumptions = Effect.fn("DomainQuestions.listAssumptions")(function* (
    projectId: string,
    goalInstanceId: string,
  ) {
    return yield* assumptionRows({ projectId, goalInstanceId });
  });

  const reconcilingAnswerRows = SqlSchema.findAll({
    Request: Schema.String,
    Result: ReconcilingAnswer,
    execute: (goalInstanceId) => sql`
      SELECT question_id AS "questionId", json_extract(answer_json, '$.choiceId') AS "choiceId"
      FROM domain_questions WHERE goal_instance_id = ${goalInstanceId}
        AND json_extract(answer_json, '$.resolution') = 'reconciling'
      ORDER BY question_id`,
  });

  /** The Goal's answers that wait for the planner to reconcile them (4-A 재조정), oldest first. */
  const reconcilingAnswers = Effect.fn("DomainQuestions.reconcilingAnswers")(function* (
    goalInstanceId: string,
  ) {
    return yield* reconcilingAnswerRows(goalInstanceId);
  });

  /**
   * Whether an answer of the Goal still waits for the planner to reconcile it. While one does,
   * the Goal does not verify, ask for its pre-release review or merge.
   */
  const reconcilingExists = SqlSchema.findOne({
    Request: Schema.String,
    Result: Schema.Struct({ waiting: Schema.BooleanFromBit }),
    execute: (goalInstanceId) => sql`
      SELECT EXISTS (SELECT 1 FROM domain_questions question
        WHERE question.goal_instance_id = ${goalInstanceId}
          AND json_extract(question.answer_json, '$.resolution') = 'reconciling') AS waiting`,
  });
  const hasReconciling = (goalInstanceId: string) =>
    Effect.map(reconcilingExists(goalInstanceId), (row) => row.waiting);

  const projectQuestionRows = SqlSchema.findAll({
    Request: Schema.String,
    Result: ProjectDomainQuestionRow,
    execute: (projectId) => sql`
      SELECT q.goal_instance_id,
        g.session_id AS session_id,
        s.title AS session_title,
        k.status AS goal_status,
        q.saved_at,
        q.question_id,
        q.position,
        q.question_json,
        q.answer_json
      FROM domain_questions q
      LEFT JOIN workflow_goal_instances g ON g.goal_instance_id = q.goal_instance_id
      LEFT JOIN goal_boards k ON k.goal_instance_id = q.goal_instance_id
      LEFT JOIN sessions s ON s.id = g.session_id
      WHERE q.project_id = ${projectId}
      ORDER BY q.saved_at DESC, q.goal_instance_id, q.position, q.question_id`,
  });

  const projectAssumptionRows = SqlSchema.findAll({
    Request: Schema.String,
    Result: ProjectAssumptionRow,
    execute: (projectId) => sql`
      SELECT assumption.goal_instance_id AS "goalInstanceId",
        goal.session_id AS "sessionId",
        session.title AS "sessionTitle",
        json_object('assumptionId', assumption.assumption_id, 'summary', assumption.summary,
          'rationale', assumption.rationale, 'goalTaskId', assumption.goal_task_id,
          'recordedBy', assumption.recorded_by, 'createdAt', assumption.created_at) AS assumption
      FROM agent_assumptions assumption
      LEFT JOIN workflow_goal_instances goal ON goal.goal_instance_id = assumption.goal_instance_id
      LEFT JOIN sessions session ON session.id = goal.session_id
      WHERE assumption.project_id = ${projectId}
      ORDER BY assumption.created_at DESC, assumption.goal_instance_id, assumption.assumption_id`,
  });

  /** Every domain question recorded across the project's Goals, newest saved first. */
  const listProjectQuestions = Effect.fn("DomainQuestions.listProjectQuestions")(function* (
    projectId: string,
  ) {
    const rows = yield* projectQuestionRows(projectId);
    return rows.map((row) => ({
      goalInstanceId: row.goal_instance_id,
      sessionId: row.session_id,
      sessionTitle: row.session_title,
      goalStatus: row.goal_status,
      savedAt: row.saved_at,
      question: {
        ...row.question_json,
        number: row.position,
        answer: row.answer_json,
      } satisfies DomainQuestion,
    }));
  });

  /** Every agent assumption recorded across the project's Goals, newest first. */
  const listProjectAssumptions = Effect.fn("DomainQuestions.listProjectAssumptions")(function* (
    projectId: string,
  ) {
    return yield* projectAssumptionRows(projectId);
  });

  return {
    listQuestions,
    hasQuestion,
    listProjectQuestions,
    hasReconciling,
    reconcilingAnswers,
    saveQuestion,
    deleteQuestion,
    saveAnswer,
    recordAgentAssumption,
    deleteAssumption,
    listAssumptions,
    listProjectAssumptions,
  };
});

/** Each Goal's domain questions and agent assumptions, in the owner's `SqlClient`. */
export class DomainQuestions extends Context.Service<
  DomainQuestions,
  Effect.Success<typeof make>
>()("memory-agent/questions/questions/DomainQuestions") {
  static readonly layer = Layer.effect(DomainQuestions, make);
}
