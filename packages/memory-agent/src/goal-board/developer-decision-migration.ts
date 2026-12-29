import { Array as Arr, Effect, Result, Schema } from "effect";
import { SqlClient, SqlSchema } from "effect/sql";
import { legacyMoves, moveTagsInText } from "../db/type-key-migration.ts";
import { decisionWithCurrentNames } from "../db/vocabulary-names-migration.ts";
import { DecisionKind } from "./developer-decision-schema.ts";

/** The workflow's name when this step runs; a later step renames it. */
const workflowName = "HumanDecisionExecution";
const ExecutionRow = Schema.Struct({ execution_id: Schema.String, payload_json: Schema.String });
/** A request's identity as it is stored when this step runs; a later step renames `cardId`. */
const Payload = Schema.Struct({
  sessionId: Schema.String,
  goalInstanceId: Schema.String,
  cardId: Schema.String,
  key: Schema.String,
});
/** The payload 0.0.17 stored, with the facts and the time it asked. */
const LegacyPayload = Schema.Struct({
  ...Payload.fields,
  kind: DecisionKind,
  createdAt: Schema.Finite,
});
const decodeLegacyText = Schema.decodeUnknownResult(Schema.fromJsonString(LegacyPayload));
/** The 0.0.17 payload named its kind's case under `_tag`, and has names a later step changes. */
const decodeLegacy = (text: string) =>
  decodeLegacyText(decisionWithCurrentNames(moveTagsInText(legacyMoves.decisionKind)(text)));
const encodePayload = Schema.encodeEffect(Schema.fromJsonString(Payload));
const encodeKind = Schema.encodeEffect(Schema.fromJsonString(DecisionKind));

/**
 * Moves the developer decision requests 0.0.17 stored to the split form, answered and closed ones
 * too: their history reads through the same decoder. The facts in the payload become the request's
 * first `human_decision_facts` row and the time it asked its `created_at`. The payload is encoded
 * again as the app encodes it, so asking the same occasion again matches it. A row it cannot decode
 * keeps its facts in the payload; the app already skips those.
 */
export const migrateDeveloperDecisionRows = Effect.fn("DeveloperDecisions.migrateRows")(
  function* () {
    const sql = yield* SqlClient.SqlClient;
    const executions = SqlSchema.findAll({
      Request: Schema.Void,
      Result: ExecutionRow,
      execute: () => sql`SELECT execution_id, payload_json FROM owner_workflow_executions
      WHERE workflow_name = ${workflowName} ORDER BY execution_id`,
    });
    const moved = yield* Effect.forEach(
      yield* executions(),
      (row) =>
        Result.match(decodeLegacy(row.payload_json), {
          onFailure: () => Effect.succeed(false),
          onSuccess: ({ kind, createdAt, ...payload }) =>
            Effect.gen(function* () {
              yield* sql`INSERT INTO human_decision_facts (execution_id, seq, kind_json, observed_at)
            VALUES (${row.execution_id}, 1, ${yield* encodeKind(kind)}, ${createdAt})`;
              yield* sql`UPDATE owner_workflow_executions
            SET payload_json = ${yield* encodePayload(payload)}, created_at = coalesce(created_at, ${createdAt})
            WHERE execution_id = ${row.execution_id}`;
              return true;
            }),
        }),
      { concurrency: 1 },
    );
    const skipped = Arr.countBy(moved, (done) => !done);
    yield* Effect.when(
      Effect.logWarning("Developer decision requests left in the 0.0.17 form", { skipped }),
      Effect.succeed(skipped > 0),
    );
  },
);
