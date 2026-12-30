import { DateTime, Effect, Layer, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { describe, expect } from "vite-plus/test";
import { it } from "@effect/vitest";
import { Database } from "../src/db/database.ts";
import { ResumeClaim, AgentDelegations } from "../src/agent-delegations/store.ts";
import { sqlAll, sqlGet, sqlRun } from "./support/sql.ts";

const AttemptLineage = Schema.Struct({
  id: Schema.String,
  attempt_number: Schema.Finite,
  chat_run_id: Schema.String,
  status: Schema.String,
  resumed_from_attempt_id: Schema.NullOr(Schema.String),
  superseded_by_attempt_id: Schema.NullOr(Schema.String),
});
const decodeLineage = Schema.decodeUnknownEffect(Schema.Array(AttemptLineage));

const testLayer = () => {
  const database = Database.layer(":memory:");
  return Layer.merge(database, AgentDelegations.layer.pipe(Layer.provide(database)));
};
const run = Effect.fnUntraced(function* <A, E>(
  program: Effect.Effect<A, E, SqlClient.SqlClient | AgentDelegations>,
) {
  const services = yield* Layer.build(testLayer());
  return yield* Effect.provideContext(program, services);
}, Effect.scoped);

const seed = Effect.fnUntraced(function* () {
  const iso = DateTime.formatIso(DateTime.makeUnsafe(0));
  yield* sqlRun(
    "INSERT INTO projects (id, root, name, created_at) VALUES ('p1', '/tmp/p1', 'p1', ?)",
    iso,
  );
  yield* sqlRun(
    "INSERT INTO sessions (id, project_id, title, created_at) VALUES ('s1', 'p1', NULL, ?)",
    iso,
  );
  yield* sqlRun(
    `INSERT INTO subagents
       (id, session_id, name, instructions, status, parent_run_id, last_request, created_at, updated_at)
       VALUES ('agent-1', 's1', 'researcher', 'research', 'interrupted', 'parent-1', 'delegation', 1, 1)`,
  );
});

const interruptedAttempt = Effect.fnUntraced(function* (trace: AgentDelegations["Service"]) {
  const handle = yield* trace.startAttempt({
    sessionId: "s1",
    parentRunId: "parent-1",
    parentToolCallId: "call-1",
    agentId: "agent-1",
    title: "Research",
    request: "Research the code",
    kind: "start",
    threadId: "subagent-agent-1",
  });
  yield* trace.transitionAttempt(handle, "s1", "running", "attempt_started", "Started");
  yield* trace.transitionAttempt(
    handle,
    "s1",
    "interrupted",
    "attempt_interrupted",
    "Server restarted",
  );
  return handle;
});

describe("agent delegation logical resume", () => {
  it.effect(
    "creates a new child run under the same delegation and rejects a duplicate active resume",
    () =>
      run(
        Effect.gen(function* () {
          const trace = yield* AgentDelegations;
          yield* seed();
          const previous = yield* interruptedAttempt(trace);
          const resumed = yield* trace.claimResume({
            sessionId: "s1",
            delegationId: previous.delegationId,
            expectedAttemptId: previous.id,
            parentRunId: "parent-2",
            parentToolCallId: "call-resume-1",
          });
          expect(ResumeClaim.$is("started")(resumed)).toBe(true);
          if (!ResumeClaim.$is("started")(resumed)) return;
          expect(resumed.handle.delegationId).toBe(previous.delegationId);
          expect(resumed.handle.id).not.toBe(previous.id);
          expect(resumed.handle.chatRunId).not.toBe(previous.chatRunId);
          expect(resumed.context).toEqual({ originalRequest: "Research the code" });

          expect(
            yield* trace.claimResume({
              sessionId: "s1",
              delegationId: previous.delegationId,
              expectedAttemptId: previous.id,
              parentRunId: "parent-3",
              parentToolCallId: "call-resume-2",
            }),
          ).toEqual(ResumeClaim.blocked({ reason: "attempt_alive" }));

          expect(
            yield* decodeLineage(
              yield* sqlAll(
                `SELECT id, attempt_number, chat_run_id, status, resumed_from_attempt_id,
                        superseded_by_attempt_id
                 FROM agent_run_attempts WHERE delegation_id = ? ORDER BY attempt_number`,
                previous.delegationId,
              ),
            ),
          ).toEqual([
            {
              id: previous.id,
              attempt_number: 1,
              chat_run_id: previous.chatRunId,
              status: "interrupted",
              resumed_from_attempt_id: null,
              superseded_by_attempt_id: resumed.handle.id,
            },
            {
              id: resumed.handle.id,
              attempt_number: 2,
              chat_run_id: resumed.handle.chatRunId,
              status: "queued",
              resumed_from_attempt_id: previous.id,
              superseded_by_attempt_id: null,
            },
          ]);
        }),
      ),
  );

  it.effect("keeps the delegation's rows after the origin session and agent are deleted", () =>
    run(
      Effect.gen(function* () {
        const trace = yield* AgentDelegations;
        yield* seed();
        const handle = yield* interruptedAttempt(trace);
        yield* sqlRun("DELETE FROM subagents WHERE id = 'agent-1'");
        yield* sqlRun("DELETE FROM sessions WHERE id = 's1'");

        expect(yield* trace.delegations("s1")).toEqual([]);
        expect(
          yield* sqlAll(
            "SELECT id, project_id, origin_session_id, agent_id, agent_name FROM agent_delegations",
          ),
        ).toEqual([
          {
            id: handle.delegationId,
            project_id: "p1",
            origin_session_id: null,
            agent_id: null,
            agent_name: "researcher",
          },
        ]);
        expect(yield* sqlAll("SELECT id, status FROM agent_run_attempts")).toEqual([
          { id: handle.id, status: "interrupted" },
        ]);
        expect(
          yield* sqlGet(
            "SELECT count(*) AS count FROM run_events WHERE delegation_id = ?",
            handle.delegationId,
          ),
        ).not.toEqual({ count: 0 });
      }),
    ),
  );

  it.effect("does not start a retry of an archived delegation", () =>
    run(
      Effect.gen(function* () {
        const trace = yield* AgentDelegations;
        yield* seed();
        const handle = yield* interruptedAttempt(trace);
        yield* sqlRun(
          "UPDATE agent_delegations SET archived_at = 1 WHERE id = ?",
          handle.delegationId,
        );
        expect(
          yield* trace.claimResume({
            sessionId: "s1",
            delegationId: handle.delegationId,
            expectedAttemptId: handle.id,
            parentRunId: "parent-2",
            parentToolCallId: "resume-call",
          }),
        ).toEqual(ResumeClaim.blocked({ reason: "delegation_archived" }));
      }),
    ),
  );

  it.effect("does not start a retry of an archived conversation's delegation", () =>
    run(
      Effect.gen(function* () {
        const trace = yield* AgentDelegations;
        yield* seed();
        const handle = yield* trace.startAttempt({
          sessionId: "s1",
          parentRunId: "parent-1",
          parentToolCallId: "call-1",
          agentId: "agent-1",
          title: "Research",
          request: "Research",
          kind: "start",
          threadId: "subagent-agent-1",
        });
        yield* trace.transitionAttempt(handle, "s1", "running", "attempt_started", "Started");
        yield* trace.transitionAttempt(handle, "s1", "failed", "attempt_failed", "Failed");
        // Archiving waits only for live attempts; a retry claimed after it must not run.
        yield* sqlRun(
          "UPDATE sessions SET archived_at = '1970-01-01T00:00:00.000Z' WHERE id = 's1'",
        );
        expect(
          yield* trace.claimResume({
            sessionId: "s1",
            delegationId: handle.delegationId,
            expectedAttemptId: handle.id,
            parentRunId: "parent-2",
            parentToolCallId: "call-2",
          }),
        ).toEqual(ResumeClaim.blocked({ reason: "origin_archived" }));
      }),
    ),
  );

  it.effect("rejects stale attempt ids and retries a failed attempt without tool calls", () =>
    run(
      Effect.gen(function* () {
        const trace = yield* AgentDelegations;
        yield* seed();
        const handle = yield* trace.startAttempt({
          sessionId: "s1",
          parentRunId: "parent-1",
          parentToolCallId: "call-1",
          agentId: "agent-1",
          title: "Research",
          request: "Research",
          kind: "start",
          threadId: "subagent-agent-1",
        });
        yield* trace.transitionAttempt(handle, "s1", "running", "attempt_started", "Started");
        yield* trace.transitionAttempt(handle, "s1", "failed", "attempt_failed", "Failed");
        const base = {
          sessionId: "s1",
          delegationId: handle.delegationId,
          parentRunId: "parent-2",
          parentToolCallId: "call-2",
        } as const;
        expect(yield* trace.claimResume({ ...base, expectedAttemptId: "stale" })).toEqual(
          ResumeClaim.blocked({ reason: "stale_attempt" }),
        );
        const retried = yield* trace.claimResume({ ...base, expectedAttemptId: handle.id });
        expect(ResumeClaim.$is("started")(retried) && retried.context).toEqual({
          originalRequest: "Research",
        });
      }),
    ),
  );
});
