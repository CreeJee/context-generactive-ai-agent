import { Effect, MutableHashMap, Option, Schema } from "effect";
import { SqlClient, SqlSchema } from "effect/sql";
import { legacyMoves, moveTagsInText } from "../db/type-key-migration.ts";
import { planWithCurrentNames } from "../db/vocabulary-names-migration.ts";
import { boardChange, revisionGoalTasks } from "./goal-state.ts";

const SessionRow = Schema.Struct({ session_id: Schema.String });
const RevisionRow = Schema.Struct({ id: Schema.Int, plan_json: Schema.NullOr(Schema.String) });

/**
 * Revisions this step reads name a Goal task's author under `_tag`, as releases up to 0.2.0 wrote,
 * and have names that a later step changes, as the table it writes does.
 */
const legacyPlan = (json: string | null) =>
  json === null ? null : planWithCurrentNames(moveTagsInText(legacyMoves.boardAuthor)(json));

/** A session's revisions so far: the Goal tasks of the latest one it could read, and those it could not. */
interface Walk {
  readonly goalTasks: MutableHashMap.MutableHashMap<string, string>;
  readonly unreadable: number;
}

/**
 * Works out the Goal tasks every stored revision changed from the revision before it, session by
 * session in revision order, as saving a new revision does. A revision whose Plan it cannot read
 * records no change, and the next one is compared with the latest one it could read; the board
 * failed to show such a revision before as well.
 */
export const migrateBoardChanges = Effect.fn("GoalStates.migrateBoardChanges")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const sessions = SqlSchema.findAll({
    Request: Schema.Void,
    Result: SessionRow,
    execute: () => sql`SELECT DISTINCT session_id FROM workflow_state_revisions`,
  });
  const revisions = SqlSchema.findAll({
    Request: Schema.String,
    Result: RevisionRow,
    execute: (sessionId) => sql`SELECT id, plan_json FROM workflow_state_revisions
      WHERE session_id = ${sessionId} ORDER BY id`,
  });
  const record = (revisionId: number, sessionId: string, change: Option.Option<string>) =>
    Option.match(change, {
      onNone: () => Effect.void,
      onSome: (json) =>
        Effect.asVoid(sql`INSERT INTO workflow_board_changes
          (revision_id, session_id, card_ids_json) VALUES (${revisionId}, ${sessionId}, ${json})`),
    });
  const walks = yield* Effect.forEach(
    yield* sessions(),
    ({ session_id }) =>
      Effect.flatMap(revisions(session_id), (rows) =>
        Effect.reduce(
          rows,
          (): Walk => ({ goalTasks: MutableHashMap.empty(), unreadable: 0 }),
          (walk, row) =>
            Effect.matchEffect(revisionGoalTasks(legacyPlan(row.plan_json)), {
              onFailure: () => Effect.succeed({ ...walk, unreadable: walk.unreadable + 1 }),
              onSuccess: (goalTasks) =>
                boardChange({ before: walk.goalTasks, after: goalTasks }).pipe(
                  Effect.flatMap((change) => record(row.id, session_id, change)),
                  Effect.as({ ...walk, goalTasks }),
                ),
            }),
        ),
      ),
    { concurrency: 1 },
  );
  const unreadable = walks.reduce((total, walk) => total + walk.unreadable, 0);
  yield* Effect.when(
    Effect.logWarning("Goal state revisions whose Plan could not be read", { unreadable }),
    Effect.succeed(unreadable > 0),
  );
});
