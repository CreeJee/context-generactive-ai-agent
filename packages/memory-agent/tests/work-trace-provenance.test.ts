import { DateTime, Schema, Effect, Layer } from "effect";
import { SqlClient } from "effect/sql";
import { describe, expect } from "vite-plus/test";
import { it } from "@effect/vitest";
import { Database } from "../src/db/database.ts";
import { ArtifactLocator } from "../src/work-trace/contracts.ts";
import { WorkTraceStore } from "../src/work-trace/store.ts";
import { sqlAll, sqlRun } from "./support/sql.ts";
/** A row of a table whose columns are all TEXT or INTEGER. */
const TextRow = Schema.Record(
  Schema.String,
  Schema.NullOr(Schema.Union([Schema.String, Schema.Finite])),
);
const stringifyRows = Schema.encodeUnknownEffect(Schema.fromJsonString(Schema.Array(TextRow)));

const testLayer = () => {
  const database = Database.layer(":memory:");
  return Layer.merge(database, WorkTraceStore.layer.pipe(Layer.provide(database)));
};
const run = Effect.fnUntraced(function* <A, E>(
  program: Effect.Effect<A, E, SqlClient.SqlClient | WorkTraceStore>,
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
  yield* sqlRun(`INSERT INTO subagents
    (id, session_id, name, instructions, status, parent_run_id, last_task, created_at, updated_at)
    VALUES ('agent-1', 's1', 'researcher', 'research', 'interrupted', 'parent-1', 'task', 1, 1)`);
});
const start = (trace: WorkTraceStore["Service"]) =>
  trace.startAttempt({
    sessionId: "s1",
    parentRunId: "parent-1",
    parentToolCallId: "call-1",
    agentId: "agent-1",
    title: "Research",
    request: "Research the code",
    kind: "start",
    threadId: "subagent-agent-1",
  });

describe("Work Trace artifact provenance", () => {
  it.effect("stores typed locators without source payloads and projects them by task", () =>
    run(
      Effect.gen(function* () {
        const trace = yield* WorkTraceStore;
        yield* seed();
        const handle = yield* start(trace);
        const artifact = yield* trace.recordArtifact({
          handle,
          kind: "file",
          locator: ArtifactLocator.cases.file.make({
            path: "reports/result.md",
            sha256: "a".repeat(64),
          }),
          mediaType: "text/markdown",
          verification: "verified",
        });
        expect(yield* trace.taskDetail("s1", handle.taskId)).toEqual(
          expect.objectContaining({
            artifacts: [expect.objectContaining({ id: artifact.id, mediaType: "text/markdown" })],
          }),
        );
        const persisted = yield* stringifyRows(yield* sqlAll("SELECT * FROM work_artifacts"));
        expect(persisted).not.toContain("secret transcript body");
      }),
    ),
  );

  it.effect("keeps provenance rows after origin deletion and rejects unsafe file locators", () =>
    run(
      Effect.gen(function* () {
        const trace = yield* WorkTraceStore;
        yield* seed();
        const handle = yield* start(trace);
        yield* trace.recordArtifact({
          handle,
          kind: "file",
          locator: ArtifactLocator.cases.file.make({
            path: "reports/result.md",
            sha256: "a".repeat(64),
          }),
        });
        expect(
          yield* Effect.flip(
            trace.recordArtifact({
              handle,
              kind: "file",
              locator: ArtifactLocator.cases.file.make({
                path: "../secret",
                sha256: "not-a-digest",
              }),
            }),
          ),
        ).toMatchObject({ reason: "unsafe_file_path" });
        yield* sqlRun("DELETE FROM subagents WHERE id = 'agent-1'");
        yield* sqlRun("DELETE FROM sessions WHERE id = 's1'");
        expect(yield* trace.taskDetail("s1", handle.taskId)).toBeNull();
        expect(yield* sqlAll("SELECT task_id FROM work_artifacts")).toEqual([
          { task_id: handle.taskId },
        ]);
      }),
    ),
  );
});
