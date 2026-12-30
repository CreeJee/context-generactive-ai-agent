import { Array as Arr, Context, Effect, HashMap, Iterable, Layer, Option, Schema } from "effect";
import { goalWikiQueries } from "../wiki/goal-history.ts";
import { SqlClient, SqlSchema } from "effect/sql";
import { currentStatesSql } from "./state-rows.ts";
import { goalExecutionOrderSql } from "../goal-board/goal-execution-order.ts";
import { planEnded, UserChange, UserChangeRequestStatus } from "./board-edit-rules.ts";
import { BoardAuthor, type GoalTaskCounts, noGoalTasks } from "./goal-task.ts";
import {
  StoredGoalPhase,
  GoalArtifact,
  type BoardGoalTask,
  type BoardRevision,
  type BoardView,
  type ProjectBoard,
} from "./contracts.ts";
import { ExpectedResultVerdicts, expectedResultStandings } from "./expected-result-verdicts.ts";
import { decodeRevisionPlan, GoalTask, GoalStateStorageError } from "./goal-state.ts";

export type { BoardView, ProjectBoard };

/** The latest revisions whose changes attribute Goal tasks. */
const revisionWindow = 200;
const historyLimit = 30;

/** A revision of the window that changed Goal tasks. */
const ChangeRow = Schema.Struct({
  id: Schema.Int,
  goal_task_ids_json: Schema.fromJsonString(Schema.Array(Schema.String)),
  author_json: Schema.NullOr(Schema.fromJsonString(BoardAuthor)),
  created_at: Schema.String,
});
/** The detail of the last history event a revision covers. */
const DetailRow = Schema.Struct({ id: Schema.Int, detail: Schema.NullOr(Schema.String) });
const ChangeRequestRow = Schema.Struct({
  id: Schema.Int,
  goal_task_id: Schema.String,
  plan_version: Schema.Int,
  change_json: Schema.fromJsonString(UserChange),
  status: UserChangeRequestStatus,
  reason: Schema.NullOr(Schema.String),
  created_at: Schema.String,
});
const ProjectBoardRow = Schema.Struct({
  session_id: Schema.String,
  title: Schema.NullOr(Schema.String),
  plan_json: Schema.NullOr(Schema.String),
  updated_at: Schema.String,
  board_running: Schema.Literals([0, 1]),
  position: Schema.Int,
});

const countedBy = (goalTasks: readonly GoalTask[]): GoalTaskCounts =>
  goalTasks.reduce<GoalTaskCounts>(
    (counts, goalTask) => ({ ...counts, [goalTask.status]: counts[goalTask.status] + 1 }),
    noGoalTasks,
  );

/** Read side of the board: Goal tasks, their authors and the changes waiting for the planner. */
export class Boards extends Context.Service<
  Boards,
  {
    readonly view: (sessionId: string) => Effect.Effect<BoardView, GoalStateStorageError>;
    /** The project's boards: every unarchived conversation with a Plan, running boards first. */
    readonly list: (
      projectId: string,
    ) => Effect.Effect<readonly ProjectBoard[], GoalStateStorageError>;
  }
>()("memory-agent/goals/board/Boards") {
  static readonly layer = Layer.effect(
    Boards,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const { specVersion } = goalWikiQueries(sql);
      const expectedResultVerdicts = yield* ExpectedResultVerdicts;
      const currentStates = sql.literal(currentStatesSql);
      const current = SqlSchema.findOneOption({
        Request: Schema.String,
        Result: Schema.Struct({
          plan_json: Schema.NullOr(Schema.String),
          phase: StoredGoalPhase,
          stageOnly: Schema.BooleanFromBit,
          projectId: Schema.String,
          goal_json: Schema.NullOr(Schema.fromJsonString(GoalArtifact)),
          goal_instance_id: Schema.NullOr(Schema.String),
        }),
        execute: (sessionId) =>
          sql`SELECT r.plan_json, r.goal_json, r.phase, w.stage_only AS stageOnly,(SELECT project_id FROM sessions WHERE id=w.session_id) AS projectId, (SELECT g.goal_instance_id
              FROM goal_identities g WHERE g.session_id = w.session_id) AS goal_instance_id
            FROM ${currentStates} WHERE w.session_id = ${sessionId}`,
      });
      // Newest first. The window starts at the oldest of the session's latest revisions.
      const changes = SqlSchema.findAll({
        Request: Schema.String,
        Result: ChangeRow,
        execute: (sessionId) => sql`SELECT c.revision_id AS id, c.goal_task_ids_json, r.author_json,
          r.created_at FROM goal_board_changes c
          JOIN goal_state_revisions r ON r.id = c.revision_id
          WHERE c.session_id = ${sessionId} AND c.revision_id >= coalesce(
            (SELECT id FROM goal_state_revisions WHERE session_id = ${sessionId}
              ORDER BY id DESC LIMIT 1 OFFSET ${revisionWindow - 1}), 0)
          ORDER BY c.revision_id DESC`,
      });
      // The history events stay in SQLite: the board shows only each revision's last one.
      const details = SqlSchema.findAll({
        Request: Schema.NonEmptyArray(Schema.Int),
        Result: DetailRow,
        execute: (ids) => sql`SELECT r.id, (SELECT e.detail FROM goal_history_events e
            WHERE e.session_id = r.session_id AND e.sequence <= r.history_length
            ORDER BY e.sequence DESC LIMIT 1) AS detail
          FROM goal_state_revisions r WHERE r.id IN ${sql.in(ids)}`,
      });
      const pending = SqlSchema.findAll({
        Request: Schema.String,
        Result: ChangeRequestRow,
        execute: (
          sessionId,
        ) => sql`SELECT id, goal_task_id, plan_version, change_json, status, reason,
          created_at FROM board_change_requests
          WHERE session_id = ${sessionId} AND status = 'pending' ORDER BY id`,
      });
      // A board runs when the session's current Goal has an active board row.
      const projectBoards = SqlSchema.findAll({
        Request: Schema.String,
        Result: ProjectBoardRow,
        execute: (projectId) => sql`SELECT w.session_id, session.title, r.plan_json,
          w.updated_at,
          EXISTS(SELECT 1 FROM goal_boards k JOIN goal_identities g
            ON g.goal_instance_id = k.goal_instance_id
            WHERE g.session_id = w.session_id AND k.status = 'active') AS board_running,
          row_number() OVER (ORDER BY ${sql.literal(goalExecutionOrderSql)}) - 1 AS position
          FROM ${currentStates} JOIN sessions session ON session.id = w.session_id
          LEFT JOIN goal_order goal_position
            ON goal_position.project_id = session.project_id AND goal_position.session_id = session.id
          WHERE session.project_id = ${projectId} AND session.archived_at IS NULL
          ORDER BY board_running DESC, w.updated_at DESC`,
      });

      return Boards.of({
        list: (projectId) =>
          Effect.gen(function* () {
            const rows = yield* projectBoards(projectId);
            const boards = yield* Effect.forEach(
              rows,
              (row) =>
                Effect.map(decodeRevisionPlan(row.plan_json), (plan): readonly ProjectBoard[] =>
                  plan === null || planEnded(plan)
                    ? []
                    : [
                        {
                          sessionId: row.session_id,
                          sessionTitle: row.title,
                          plan: {
                            version: plan.version,
                            status: plan.status,
                            summary: plan.summary,
                          },
                          counts: countedBy(plan.goalTasks),
                          boardRunning: row.board_running === 1,
                          updatedAt: row.updated_at,
                          position: row.position,
                          awaitingApproval:
                            row.board_running === 1
                              ? plan.goalTasks.flatMap((goalTask) =>
                                  goalTask.approval === undefined
                                    ? []
                                    : [{ goalTaskId: goalTask.id, title: goalTask.title }],
                                )
                              : [],
                        },
                      ],
                ),
              { concurrency: 1 },
            );
            return boards.flat();
          }).pipe(Effect.mapError((cause) => GoalStateStorageError.make({ cause }))),
        view: (sessionId) =>
          Effect.gen(function* () {
            const row = yield* current(sessionId);
            const plan = Option.isNone(row) ? null : yield* decodeRevisionPlan(row.value.plan_json);
            const changed = yield* changes(sessionId);
            const shown = changed.slice(0, historyLimit);
            const detailOf = yield* Arr.match(shown, {
              onEmpty: () => Effect.succeed(HashMap.empty<number, string | null>()),
              onNonEmpty: (rows) =>
                Effect.map(details(Arr.map(rows, (row) => row.id)), (found) =>
                  HashMap.fromIterable(Iterable.map(found, (row) => [row.id, row.detail])),
                ),
            });
            const history = shown.map((revision): BoardRevision => ({
              revisionId: revision.id,
              at: revision.created_at,
              author: revision.author_json,
              detail: Option.getOrNull(HashMap.get(detailOf, revision.id)) ?? "",
              goalTaskIds: revision.goal_task_ids_json,
            }));
            // Oldest first, so each Goal task keeps its newest change.
            const lastChange = HashMap.fromIterable(
              Iterable.flatMap(
                changed.toReversed(),
                ({ author_json, created_at, goal_task_ids_json }) =>
                  Iterable.map(goal_task_ids_json, (id): [string, BoardGoalTask["lastChange"]] => [
                    id,
                    { author: author_json, at: created_at },
                  ]),
              ),
            );
            const source = Option.getOrNull(row);
            const goal = source?.goal_json;
            const view: BoardView = {
              goalInstanceId: source?.goal_instance_id ?? null,
              goal: goal != null ? { statement: goal.statement, status: goal.status } : null,
              stageOnly: source?.stageOnly ?? false,
              phase: source?.phase ?? "chat",
              ...(source?.goal_instance_id != null &&
                goal != null && {
                  approval: {
                    goalInstanceId: source.goal_instance_id,
                    goalVersion: goal.version,
                    planVersion: plan?.version ?? null,
                    specVersion: yield* specVersion(source.projectId, source.goal_instance_id),
                  },
                }),
              plan:
                plan === null
                  ? null
                  : { version: plan.version, status: plan.status, summary: plan.summary },
              goalTasks: (plan?.goalTasks ?? []).map((goalTask) => ({
                goalTask,
                lastChange: Option.getOrNull(HashMap.get(lastChange, goalTask.id)),
              })),
              expectedResults: yield* Option.match(row, {
                onNone: () => Effect.succeed([]),
                onSome: ({ goal_json, goal_instance_id }) =>
                  Effect.map(
                    goal_instance_id === null
                      ? Effect.succeed([])
                      : expectedResultVerdicts.latest(goal_instance_id),
                    (latest) =>
                      expectedResultStandings({
                        expectedResults: goal_json?.expectedResults ?? [],
                        goalTasks: plan?.goalTasks ?? [],
                        latest,
                      }).map(({ expectedResultId, expectedResultText, status }) => ({
                        id: expectedResultId,
                        text: expectedResultText,
                        status,
                      })),
                  ),
              }),
              history,
              pendingChanges: (yield* pending(sessionId)).map((request) => ({
                id: request.id,
                goalTaskId: request.goal_task_id,
                planVersion: request.plan_version,
                change: request.change_json,
                status: request.status,
                reason: request.reason,
                createdAt: request.created_at,
              })),
            };
            return view;
          }).pipe(
            sql.withTransaction,
            Effect.mapError((cause) => GoalStateStorageError.make({ cause })),
          ),
      });
    }),
  );
}
