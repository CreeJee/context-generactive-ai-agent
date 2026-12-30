import { Array as Arr, Context, Effect, Layer, Order, Schema, Struct } from "effect";
import { goalWikiQueries } from "../wiki/goal-history.ts";
import { SqlClient, SqlSchema } from "effect/sql";
import {
  type ExpectedResult,
  ExpectedResultId,
  ExpectedResultStatus,
  type GoalTask,
  GoalTaskWork,
} from "./contracts.ts";

export { ExpectedResultStatus } from "./contracts.ts";
import { GoalStateStorageError } from "./goal-state.ts";

/**
 * One judgment of whether the Goal branch meets an expected result, made once every Goal task serving it
 * was done. It holds while the expected result keeps `expectedResultText` and its Goal tasks keep the
 * work in `goalTasks`.
 */
export const ExpectedResultVerdict = Schema.Struct({
  expectedResultId: ExpectedResultId,
  expectedResultText: Schema.String,
  met: Schema.Boolean,
  summary: Schema.String,
  evidence: Schema.Array(Schema.String),
  goalTasks: Schema.Array(GoalTaskWork),
  /** The Goal branch commit that was checked; null when no branch was checked out. */
  goalHead: Schema.NullOr(Schema.String),
  runId: Schema.NullOr(Schema.String),
  at: Schema.String,
});
export type ExpectedResultVerdict = typeof ExpectedResultVerdict.Type;

/** An expected result status as the model reads it: one plain word. */
export const expectedResultStatusWord = ExpectedResultStatus.match({
  Unplanned: () => "unplanned" as const,
  InProgress: () => "in_progress" as const,
  AwaitingVerification: () => "awaiting_verification" as const,
  Met: () => "met" as const,
  NotMet: () => "not_met" as const,
});

export const ExpectedResultStanding = Schema.Struct({
  expectedResultId: ExpectedResultId,
  expectedResultText: Schema.String,
  status: ExpectedResultStatus,
});
export type ExpectedResultStanding = typeof ExpectedResultStanding.Type;

const byId = Order.mapInput(Order.String, (goalTask: GoalTaskWork) => goalTask.id);
const sameWork = Schema.toEquivalence(Schema.Array(GoalTaskWork));
const workOf = (goalTasks: readonly GoalTaskWork[]) =>
  Arr.sort(
    goalTasks.map(({ id, title, description, dependsOn, acceptanceCriteria, ruleRefs }) => ({
      id,
      title,
      description,
      dependsOn,
      acceptanceCriteria,
      ruleRefs,
    })),
    byId,
  );

/**
 * Which work an expected result's verdict judges: the Goal tasks that name it, or the whole finished
 * Plan.
 */
export type ExpectedResultServed = "named" | "whole_plan";

/**
 * The Goal tasks that serve an expected result: every Goal task that names it. An expected result no Goal task
 * names is served by the whole Plan once every Goal task is done, and is judged on all of its work:
 * Plans saved before Goal tasks named their expected results name none, and a planner may miss one the
 * other Goal tasks reached.
 */
export const servingGoalTasks = (input: {
  readonly goalTasks: readonly GoalTask[];
  readonly expectedResultId: string;
}): { readonly served: ExpectedResultServed; readonly goalTasks: readonly GoalTask[] } => {
  const naming = input.goalTasks.filter((goalTask) =>
    goalTask.expectedResults.includes(input.expectedResultId),
  );
  const wholePlan =
    naming.length === 0 &&
    input.goalTasks.length > 0 &&
    input.goalTasks.every((goalTask) => goalTask.status === "done");
  return wholePlan
    ? { served: "whole_plan", goalTasks: input.goalTasks }
    : { served: "named", goalTasks: naming };
};

/** The Goal tasks an expected result's verdict judges, by id. */
export const servingGoalTaskWork = (input: {
  readonly goalTasks: readonly GoalTask[];
  readonly expectedResultId: string;
}) => workOf(servingGoalTasks(input).goalTasks);

/**
 * Each expected result of the Goal with its status, from the Plan's Goal tasks and each expected
 * result's latest verdict.
 */
export const expectedResultStandings = ({
  expectedResults,
  goalTasks,
  latest,
}: {
  readonly expectedResults: readonly ExpectedResult[];
  readonly goalTasks: readonly GoalTask[];
  readonly latest: readonly ExpectedResultVerdict[];
}): ReadonlyArray<ExpectedResultStanding> =>
  expectedResults.map(({ id, text }) => {
    const serving = servingGoalTasks({ goalTasks, expectedResultId: id }).goalTasks;
    const pending = serving
      .filter((goalTask) => goalTask.status !== "done")
      .map((goalTask) => goalTask.id);
    const verdict = latest.find((candidate) => candidate.expectedResultId === id);
    const holds =
      verdict !== undefined &&
      verdict.expectedResultText === text &&
      sameWork(workOf(verdict.goalTasks), workOf(serving));
    const status: ExpectedResultStatus =
      serving.length === 0
        ? ExpectedResultStatus.cases.Unplanned.make({})
        : pending.length > 0
          ? ExpectedResultStatus.cases.InProgress.make({ pending })
          : !holds
            ? ExpectedResultStatus.cases.AwaitingVerification.make({ stale: verdict !== undefined })
            : verdict.met
              ? ExpectedResultStatus.cases.Met.make({ summary: verdict.summary })
              : ExpectedResultStatus.cases.NotMet.make({ summary: verdict.summary });
    return { expectedResultId: id, expectedResultText: text, status };
  });

const StoredVerdict = Schema.Struct({
  expectedResultId: ExpectedResultId,
  expectedResultText: Schema.String,
  met: Schema.BooleanFromBit,
  summary: Schema.String,
  evidence: Schema.fromJsonString(Schema.Array(Schema.String)),
  goalTasks: Schema.fromJsonString(Schema.Array(GoalTaskWork)),
  goalHead: Schema.NullOr(Schema.String),
  runId: Schema.NullOr(Schema.String),
  at: Schema.String,
});

/** The expected result verdicts of each Goal instance; a verdict is added, never changed. */
export class ExpectedResultVerdicts extends Context.Service<
  ExpectedResultVerdicts,
  {
    readonly record: (
      goalInstanceId: string,
      verdict: ExpectedResultVerdict,
      specVersion?: string,
    ) => Effect.Effect<void, GoalStateStorageError>;
    /** Each expected result's latest verdict. */
    readonly latest: (
      goalInstanceId: string,
    ) => Effect.Effect<ReadonlyArray<ExpectedResultVerdict>, GoalStateStorageError>;
  }
>()("memory-agent/goals/expected-result-verdicts/ExpectedResultVerdicts") {
  static readonly layer = Layer.effect(
    ExpectedResultVerdicts,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const history = goalWikiQueries(sql);
      const insert = SqlSchema.void({
        Request: Schema.Struct({
          goalInstanceId: Schema.String,
          verdict: StoredVerdict,
          specVersion: Schema.NullOr(Schema.String),
        }),
        execute: ({ goalInstanceId, verdict, specVersion }) =>
          sql`INSERT INTO expected_result_verdicts (goal_instance_id, expected_result_id, expected_result_text, met,
              summary, evidence_json, goal_tasks_json, goal_head, run_id, at, spec_version)
            VALUES (${goalInstanceId}, ${verdict.expectedResultId}, ${verdict.expectedResultText}, ${verdict.met},
              ${verdict.summary}, ${verdict.evidence}, ${verdict.goalTasks}, ${verdict.goalHead},
              ${verdict.runId}, ${verdict.at}, ${specVersion})`,
      });
      const latest = SqlSchema.findAll({
        Request: Schema.String,
        Result: Schema.Struct({
          ...StoredVerdict.fields,
          specVersion: Schema.NullOr(Schema.String),
        }),
        execute: (goalInstanceId) =>
          sql`SELECT expected_result_id AS "expectedResultId", expected_result_text AS "expectedResultText", met,
              summary, evidence_json AS evidence, goal_tasks_json AS "goalTasks", goal_head AS "goalHead",
              run_id AS "runId", at, spec_version AS "specVersion"
            FROM expected_result_verdicts verdict
            WHERE goal_instance_id = ${goalInstanceId}
              AND id = (SELECT max(id) FROM expected_result_verdicts latest
                WHERE latest.goal_instance_id = verdict.goal_instance_id
                  AND latest.expected_result_id = verdict.expected_result_id)
            ORDER BY expected_result_id`,
      });
      const stored = <C>(cause: C) => GoalStateStorageError.make({ cause });
      return {
        record: (goalInstanceId, verdict, specVersion) =>
          insert({
            goalInstanceId,
            specVersion: specVersion ?? null,
            verdict: Struct.evolve(verdict, { goalTasks: workOf }),
          }).pipe(Effect.mapError(stored)),
        latest: (goalInstanceId) =>
          Effect.gen(function* () {
            const rows = yield* latest(goalInstanceId);
            if (rows.length === 0) return [];
            // Completed Goals keep their evidence, including a manual merge with an approved Overlay.
            // Compare stamped verdicts even after the last question or assumption was removed.
            const versioned = rows.some(({ specVersion }) => specVersion !== null);
            const current = yield* sql<{ readonly project_id: string }>`
              SELECT s.project_id FROM goal_identities g JOIN sessions s ON g.session_id=s.id
              JOIN session_goal_states w ON w.session_id=g.session_id
              JOIN goal_state_revisions r ON r.id=w.revision_id
              LEFT JOIN wiki_overlays o ON o.project_id=s.project_id AND o.goal_instance_id=g.goal_instance_id
              WHERE g.goal_instance_id=${goalInstanceId} AND r.phase <> 'completed'
                AND (o.status IN ('draft','approved') OR (o.status IS NULL AND (
                  ${versioned ? 1 : 0}
                  OR EXISTS (SELECT 1 FROM domain_questions q WHERE q.project_id=s.project_id
                    AND q.goal_instance_id=g.goal_instance_id)
                  OR EXISTS (SELECT 1 FROM agent_assumptions a WHERE a.project_id=s.project_id
                    AND a.goal_instance_id=g.goal_instance_id))))`;
            const project = current[0]?.project_id;
            const version =
              project === undefined ? null : yield* history.specVersion(project, goalInstanceId);
            return rows.flatMap(({ specVersion, ...verdict }) =>
              version === null || version === specVersion ? [verdict] : [],
            );
          }).pipe(sql.withTransaction, Effect.mapError(stored)),
      };
    }),
  );
}
