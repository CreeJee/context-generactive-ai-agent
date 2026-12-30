import { Effect, Schema } from "effect";
import { expect } from "vite-plus/test";
import { SqlClient } from "effect/sql";
import { AgentDelegations } from "../src/agent-delegations/store.ts";
import { TestEnv, testAgent } from "./support/test-env.ts";

const QueryPlanRow = Schema.Struct({ detail: Schema.String });
const planDetails = (rows: readonly unknown[]) =>
  Schema.decodeUnknownEffect(Schema.Array(QueryPlanRow))(rows).pipe(
    Effect.map((decoded) => decoded.map((row) => row.detail).join("\n")),
  );

testAgent()("agent delegation release limits", (it) => {
  it.effect(
    "reads all of a conversation's 1,000 delegations through its index",
    () =>
      Effect.gen(function* () {
        const { session } = yield* TestEnv;
        const sql = yield* SqlClient.SqlClient;
        const trace = yield* AgentDelegations;
        yield* sql`INSERT INTO subagents
          (id, session_id, name, instructions, status, parent_run_id, last_request, created_at, updated_at)
          VALUES ('scale-agent', ${session.id}, 'scale-agent', 'test', 'running', 'scale-parent',
            'test', 1, 1)`;

        yield* Effect.forEach(
          Array.from({ length: 1_000 }, (_, index) => index),
          (index) =>
            trace.startAttempt({
              sessionId: session.id,
              parentRunId: "scale-parent",
              parentToolCallId: `scale-call-${index}`,
              agentId: "scale-agent",
              title: `Task ${index}`,
              request: "Read many delegations",
              kind: "start",
              threadId: `scale-thread-${index}`,
            }),
          { discard: true, concurrency: 1 },
        ).pipe(sql.withTransaction);

        const taskPlan = yield* planDetails(
          yield* sql`EXPLAIN QUERY PLAN SELECT * FROM agent_delegations
            WHERE origin_session_id = ${session.id} ORDER BY created_at, id`,
        );
        expect(taskPlan).toContain("agent_delegations_origin_session");
        expect(yield* trace.delegations(session.id)).toHaveLength(1_000);
      }),
    10_000,
  );
});
