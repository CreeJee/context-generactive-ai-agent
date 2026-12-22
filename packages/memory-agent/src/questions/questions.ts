import { Array as Arr, Clock, Context, DateTime, Effect, Layer, Option, Schema } from "effect";
import { SqlClient, SqlSchema } from "effect/sql";
import {
  AgentAssumption,
  AssumptionNotFound,
  AssumptionRecorder,
  InvalidQuestionDefault,
  QuestionAnswer,
  QuestionNotFound,
  QuestionNotSelfContained,
  StakeholderQuestionInput,
  type StakeholderQuestion,
} from "./contracts.ts";

/**
 * A Goal's stakeholder questions and agent assumptions in the owner's SQLite. A question is put
 * (added at the end, or replaced in place) only when its default names one of its choices and its
 * stakeholder-facing text reads on its own, without code paths, wiki links or commit hashes.
 */

/** Text a non-developer cannot follow: repository paths, code files, wiki links, commit hashes. */
const notSelfContained =
  /\b(?:src|packages)\/|\.(?:ts|tsx)\b|\bwiki:|\[\[[^\]]*\]\]|\b[0-9a-f]{7,40}\b/i;

/** The first stakeholder-facing field of the question that is not self-contained. */
export const selfContainmentProblem = (
  question: StakeholderQuestionInput,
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
  question_json: Schema.fromJsonString(StakeholderQuestionInput),
  answer_json: Schema.NullOr(Schema.fromJsonString(QuestionAnswer)),
});

const AssumptionRow = Schema.Struct({
  assumption_id: Schema.String,
  summary: Schema.String,
  rationale: Schema.String,
  card_id: Schema.NullOr(Schema.String),
  recorded_by: AssumptionRecorder,
  created_at: Schema.String,
});

const ProjectQuestionRow = Schema.Struct({
  goal_instance_id: Schema.String,
  session_id: Schema.NullOr(Schema.String),
  session_title: Schema.NullOr(Schema.String),
  goal_status: Schema.NullOr(Schema.String),
  saved_at: Schema.String,
  question_id: Schema.String,
  position: Schema.Int,
  question_json: Schema.fromJsonString(StakeholderQuestionInput),
  answer_json: Schema.NullOr(Schema.fromJsonString(QuestionAnswer)),
});

const ProjectAssumptionRow = Schema.Struct({
  goal_instance_id: Schema.String,
  session_id: Schema.NullOr(Schema.String),
  session_title: Schema.NullOr(Schema.String),
  assumption_id: Schema.String,
  summary: Schema.String,
  rationale: Schema.String,
  card_id: Schema.NullOr(Schema.String),
  recorded_by: AssumptionRecorder,
  created_at: Schema.String,
});

const encodeQuestion = Schema.encodeEffect(Schema.fromJsonString(StakeholderQuestionInput));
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
      SELECT question_id, position, question_json, answer_json FROM goal_questions
      WHERE project_id = ${projectId} AND goal_instance_id = ${goalInstanceId}
      ORDER BY position, question_id`,
  });

  const questionStored = SqlSchema.findOne({
    Request: Schema.Struct({ ...GoalKey.fields, questionId: Schema.String }),
    Result: Schema.Struct({ stored: Schema.BooleanFromBit }),
    execute: ({ projectId, goalInstanceId, questionId }) => sql`
      SELECT EXISTS (SELECT 1 FROM goal_questions
        WHERE project_id = ${projectId} AND goal_instance_id = ${goalInstanceId}
          AND question_id = ${questionId}) AS "stored"`,
  });
  /** Whether the Goal has a question with this id. */
  const hasQuestion = Effect.fn("GoalQuestions.hasQuestion")(function* (
    projectId: string,
    goalInstanceId: string,
    questionId: string,
  ) {
    return (yield* questionStored({ projectId, goalInstanceId, questionId })).stored;
  });

  /** The Goal's questions in position order, numbered from 1. */
  const listQuestions = Effect.fn("GoalQuestions.listQuestions")(function* (
    projectId: string,
    goalInstanceId: string,
  ) {
    const rows = yield* questionRows({ projectId, goalInstanceId });
    return rows.map((row, index): StakeholderQuestion => ({
      ...row.question_json,
      number: index + 1,
      answer: row.answer_json,
    }));
  });

  /** Adds the question at the end, or replaces the one with its id in place, keeping its answer. */
  const putQuestion = Effect.fn("GoalQuestions.putQuestion")(function* (
    projectId: string,
    goalInstanceId: string,
    question: StakeholderQuestionInput,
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
        INSERT INTO goal_questions (project_id, goal_instance_id, question_id, position,
          recipient_role, origin, question_json, answer_json, saved_at)
        VALUES (${projectId}, ${goalInstanceId}, ${question.questionId},
          (SELECT COALESCE(MAX(position), 0) + 1 FROM goal_questions
            WHERE project_id = ${projectId} AND goal_instance_id = ${goalInstanceId}),
          ${question.recipientRole}, ${question.origin}, ${json}, NULL, ${savedAt})
        ON CONFLICT (project_id, goal_instance_id, question_id) DO UPDATE SET
          recipient_role = excluded.recipient_role, origin = excluded.origin,
          question_json = excluded.question_json, saved_at = excluded.saved_at`;
  }, sql.withTransaction);

  const deleteQuestion = Effect.fn("GoalQuestions.deleteQuestion")(function* (
    projectId: string,
    goalInstanceId: string,
    questionId: string,
  ) {
    const deleted = yield* sql<{ readonly question_id: string }>`
        DELETE FROM goal_questions WHERE project_id = ${projectId}
          AND goal_instance_id = ${goalInstanceId} AND question_id = ${questionId}
        RETURNING question_id`;
    if (deleted.length === 0) return yield* QuestionNotFound.make({ goalInstanceId, questionId });
  }, sql.withTransaction);

  /** Stores (or clears, with null) a question's answer; the answer flow decides what it holds. */
  const saveAnswer = Effect.fn("GoalQuestions.saveAnswer")(function* (
    projectId: string,
    goalInstanceId: string,
    questionId: string,
    answer: QuestionAnswer | null,
  ) {
    const json = answer === null ? null : yield* encodeAnswer(answer);
    const savedAt = yield* isoNow;
    const updated = yield* sql<{ readonly question_id: string }>`
        UPDATE goal_questions SET answer_json = ${json}, saved_at = ${savedAt}
        WHERE project_id = ${projectId} AND goal_instance_id = ${goalInstanceId}
          AND question_id = ${questionId}
        RETURNING question_id`;
    if (updated.length === 0) return yield* QuestionNotFound.make({ goalInstanceId, questionId });
  }, sql.withTransaction);

  /** Records the assumption, replacing one with the same id. */
  const recordAssumption = Effect.fn("GoalQuestions.recordAssumption")(function* (
    projectId: string,
    goalInstanceId: string,
    assumption: AgentAssumptionInput,
  ) {
    const createdAt = yield* isoNow;
    yield* sql`
      INSERT INTO goal_assumptions (project_id, goal_instance_id, assumption_id, summary,
        rationale, card_id, recorded_by, created_at)
      VALUES (${projectId}, ${goalInstanceId}, ${assumption.assumptionId}, ${assumption.summary},
        ${assumption.rationale}, ${assumption.cardId}, ${assumption.recordedBy}, ${createdAt})
      ON CONFLICT (project_id, goal_instance_id, assumption_id) DO UPDATE SET
        summary = excluded.summary, rationale = excluded.rationale, card_id = excluded.card_id,
        recorded_by = excluded.recorded_by`;
    return { ...assumption, createdAt } satisfies AgentAssumption;
  });

  const deleteAssumption = Effect.fn("GoalQuestions.deleteAssumption")(function* (
    projectId: string,
    goalInstanceId: string,
    assumptionId: string,
  ) {
    const deleted = yield* sql<{ readonly assumption_id: string }>`
      DELETE FROM goal_assumptions WHERE project_id = ${projectId}
        AND goal_instance_id = ${goalInstanceId} AND assumption_id = ${assumptionId}
      RETURNING assumption_id`;
    if (deleted.length === 0) {
      return yield* AssumptionNotFound.make({ goalInstanceId, assumptionId });
    }
  });

  const assumptionRows = SqlSchema.findAll({
    Request: GoalKey,
    Result: AssumptionRow,
    execute: ({ projectId, goalInstanceId }) => sql`
      SELECT assumption_id, summary, rationale, card_id, recorded_by, created_at
      FROM goal_assumptions
      WHERE project_id = ${projectId} AND goal_instance_id = ${goalInstanceId}
      ORDER BY created_at, assumption_id`,
  });

  const listAssumptions = Effect.fn("GoalQuestions.listAssumptions")(function* (
    projectId: string,
    goalInstanceId: string,
  ) {
    const rows = yield* assumptionRows({ projectId, goalInstanceId });
    return rows.map((row): AgentAssumption => ({
      assumptionId: row.assumption_id,
      summary: row.summary,
      rationale: row.rationale,
      cardId: row.card_id,
      recordedBy: row.recorded_by,
      createdAt: row.created_at,
    }));
  });

  /** The Goal's answers that wait for the planner to reconcile them (4-A 재조정), oldest first. */
  const reconcilingAnswers = Effect.fn("GoalQuestions.reconcilingAnswers")(function* (
    goalInstanceId: string,
  ) {
    const rows = yield* sql<{ readonly question_id: string; readonly choice_id: string }>`
      SELECT question_id, json_extract(answer_json, '$.choiceId') AS choice_id
      FROM goal_questions WHERE goal_instance_id = ${goalInstanceId}
        AND json_extract(answer_json, '$.resolution') = 'reconciling'
      ORDER BY question_id`;
    return rows.map((row) => ({ questionId: row.question_id, choiceId: row.choice_id }));
  });

  /**
   * Whether an answer of the Goal still waits for the planner to reconcile it. While one does,
   * the Goal does not verify, ask for its pre-release review or merge.
   */
  const reconcilingExists = SqlSchema.findOne({
    Request: Schema.String,
    Result: Schema.Struct({ waiting: Schema.BooleanFromBit }),
    execute: (goalInstanceId) => sql`
      SELECT EXISTS (SELECT 1 FROM goal_questions question
        WHERE question.goal_instance_id = ${goalInstanceId}
          AND json_extract(question.answer_json, '$.resolution') = 'reconciling') AS waiting`,
  });
  const hasReconciling = (goalInstanceId: string) =>
    Effect.map(reconcilingExists(goalInstanceId), (row) => row.waiting);

  const projectQuestionRows = SqlSchema.findAll({
    Request: Schema.String,
    Result: ProjectQuestionRow,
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
      FROM goal_questions q
      LEFT JOIN workflow_goal_instances g ON g.goal_instance_id = q.goal_instance_id
      LEFT JOIN kanban_goals k ON k.goal_instance_id = q.goal_instance_id
      LEFT JOIN sessions s ON s.id = g.session_id
      WHERE q.project_id = ${projectId}
      ORDER BY q.saved_at DESC, q.goal_instance_id, q.position, q.question_id`,
  });

  const projectAssumptionRows = SqlSchema.findAll({
    Request: Schema.String,
    Result: ProjectAssumptionRow,
    execute: (projectId) => sql`
      SELECT a.goal_instance_id,
        g.session_id AS session_id,
        s.title AS session_title,
        a.assumption_id,
        a.summary,
        a.rationale,
        a.card_id,
        a.recorded_by,
        a.created_at
      FROM goal_assumptions a
      LEFT JOIN workflow_goal_instances g ON g.goal_instance_id = a.goal_instance_id
      LEFT JOIN sessions s ON s.id = g.session_id
      WHERE a.project_id = ${projectId}
      ORDER BY a.created_at DESC, a.goal_instance_id, a.assumption_id`,
  });

  /** Every stakeholder question recorded across the project's Goals, newest saved first. */
  const listProjectQuestions = Effect.fn("GoalQuestions.listProjectQuestions")(function* (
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
      } satisfies StakeholderQuestion,
    }));
  });

  /** Every agent assumption recorded across the project's Goals, newest first. */
  const listProjectAssumptions = Effect.fn("GoalQuestions.listProjectAssumptions")(function* (
    projectId: string,
  ) {
    const rows = yield* projectAssumptionRows(projectId);
    return rows.map((row) => ({
      goalInstanceId: row.goal_instance_id,
      sessionId: row.session_id,
      sessionTitle: row.session_title,
      assumption: {
        assumptionId: row.assumption_id,
        summary: row.summary,
        rationale: row.rationale,
        cardId: row.card_id,
        recordedBy: row.recorded_by,
        createdAt: row.created_at,
      } satisfies AgentAssumption,
    }));
  });

  return {
    listQuestions,
    hasQuestion,
    listProjectQuestions,
    hasReconciling,
    reconcilingAnswers,
    putQuestion,
    deleteQuestion,
    saveAnswer,
    recordAssumption,
    deleteAssumption,
    listAssumptions,
    listProjectAssumptions,
  };
});

/** Each Goal's stakeholder questions and agent assumptions, in the owner's `SqlClient`. */
export class GoalQuestions extends Context.Service<GoalQuestions, Effect.Success<typeof make>>()(
  "memory-agent/questions/questions/GoalQuestions",
) {
  static readonly layer = Layer.effect(GoalQuestions, make);
}
