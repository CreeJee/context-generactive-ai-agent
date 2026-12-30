import { DatabaseSync } from "node:sqlite";
import { it } from "@effect/vitest";
import { DateTime, Effect, Exit, FileSystem, Layer, Path } from "effect";
import { describe, expect } from "vite-plus/test";
import {
  Database,
  DatabaseSchemaRejectedReason,
  migrateDatabase,
  assertDatabaseSchema,
} from "../src/db/database.ts";
import { migrations } from "../src/db/migrations.ts";
import { currentStatesSql, revisionStateSql } from "../src/goals/state-rows.ts";
import { SqlError } from "effect/sql";
import { withTestPlatform } from "./support/platform.ts";

const databaseFile = Effect.fn("databaseFile")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: "memory-agent-db-" });
  return path.join(directory, "nested", "agent.db");
});

/** The schema boundary itself: the connection the engine's open path migrated, read directly. */
interface RawDatabase {
  readonly sqlite: DatabaseSync;
}

const withDatabase = <A>(file: string, use: (db: RawDatabase) => A) =>
  Effect.scoped(
    Effect.gen(function* () {
      const opened: DatabaseSync[] = [];
      yield* Layer.build(
        Database.layer(file, (file) => {
          const sqlite = new DatabaseSync(file);
          opened.push(sqlite);
          return sqlite;
        }),
      );
      return use({ sqlite: opened[0] });
    }),
  );

// Build a genuinely older schema rather than downgrading user_version on newer tables.
const withPreBindingCheckDatabase = Effect.fn("withPreBindingCheckDatabase")(function* (
  file: string,
  use: (db: RawDatabase) => void,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fs.makeDirectory(path.dirname(file), { recursive: true });
  const sqlite = new DatabaseSync(file);
  const version = migrations.findIndex((step) =>
    step.includes("CREATE TRIGGER workflow_run_bindings_owner_insert"),
  );
  try {
    sqlite.exec("PRAGMA foreign_keys = ON");
    migrations.slice(0, version).forEach((step) => sqlite.exec(step));
    sqlite.exec(`PRAGMA user_version = ${version}`);
    use({ sqlite });
  } finally {
    sqlite.close();
  }
}, Effect.scoped);

const memoryDatabase = Effect.acquireRelease(
  Effect.sync(() => new DatabaseSync(":memory:")),
  (sqlite) => Effect.sync(() => sqlite.close()),
);

function seed(db: RawDatabase, entriesTable = "memory_entries") {
  const now = DateTime.formatIso(DateTime.nowUnsafe());
  db.sqlite
    .prepare(
      "INSERT INTO projects (id, root, name, created_at) VALUES ('p1', '/work/app', 'app', ?)",
    )
    .run(now);
  db.sqlite
    .prepare(
      "INSERT INTO sessions (id, project_id, title, created_at) VALUES ('s1', 'p1', NULL, ?)",
    )
    .run(now);
  const insert = db.sqlite.prepare(
    `INSERT INTO ${entriesTable} (id, project_id, session_id, kind, text, created_at) VALUES (?, 'p1', 's1', ?, ?, ?)`,
  );
  insert.run("n1", "user", "저장소는 SQLite로 결정했다\r\n", now);
  insert.run("n2", "tool_call", '{"path":"README.md"}', now);
}

/** A failed migration's SQLite message. */
const sqliteMessage = (sqlite: DatabaseSync) =>
  Effect.map(Effect.flip(migrateDatabase(sqlite)), (failure) =>
    SqlError.isSqlError(failure) ? String(failure.reason.cause) : failure.message,
  );

describe("Database", () => {
  it.effect(
    "rolls back the entire pending migration path and restores FK enforcement when a later step fails",
    () =>
      Effect.gen(function* () {
        const sqlite = yield* memoryDatabase;
        sqlite.exec("PRAGMA foreign_keys=ON");
        migrations.slice(0, 47).forEach((step) => sqlite.exec(step));
        sqlite.exec(
          "PRAGMA user_version=47; CREATE TABLE owner_read_recoveries(existing_data TEXT)",
        );
        seed({ sqlite }, "nodes");
        const before = sqlite.prepare("SELECT * FROM nodes ORDER BY seq").all();
        expect(yield* sqliteMessage(sqlite)).toMatch(/already exists/);
        expect(sqlite.prepare("PRAGMA user_version").get()).toEqual({ user_version: 47 });
        expect(
          sqlite
            .prepare("SELECT name FROM sqlite_schema WHERE name='owner_workflow_executions'")
            .get(),
        ).toBeUndefined();
        expect(sqlite.prepare("SELECT * FROM nodes ORDER BY seq").all()).toEqual(before);
        expect(sqlite.prepare("PRAGMA foreign_keys").get()).toEqual({ foreign_keys: 1 });
      }),
  );

  it.effect(
    "readers require the actual current DB contract and reject stale, newer or damaged schemas before execution",
    () =>
      Effect.gen(function* () {
        const sqlite = yield* memoryDatabase;
        expect(() => assertDatabaseSchema(sqlite)).toThrow(
          expect.objectContaining({
            reason: DatabaseSchemaRejectedReason.cases.MigrationPending.make({
              actual: 0,
              supported: migrations.length,
            }),
          }),
        );
        yield* migrateDatabase(sqlite);
        expect(assertDatabaseSchema(sqlite)).toBe(migrations.length);
        sqlite.exec(`PRAGMA user_version=${migrations.length + 1}`);
        expect(() => assertDatabaseSchema(sqlite)).toThrow(
          expect.objectContaining({
            reason: DatabaseSchemaRejectedReason.cases.NewerThanBuild.make({
              actual: migrations.length + 1,
              supported: migrations.length,
            }),
          }),
        );
        sqlite.exec(
          `PRAGMA user_version=${migrations.length}; ALTER TABLE durable_workflow_executions RENAME TO missing_executions`,
        );
        expect(() => assertDatabaseSchema(sqlite)).toThrow(/durable_workflow_executions/);
      }),
  );

  it.effect(
    "adds recovery receipts to schema 48 without changing evidence and leaves 48 intact on a failed upgrade",
    () =>
      Effect.gen(function* () {
        const sqlite = yield* memoryDatabase;
        sqlite.exec("PRAGMA foreign_keys=ON");
        migrations.slice(0, 48).forEach((step) => sqlite.exec(step));
        sqlite.exec("PRAGMA user_version=48");
        seed({ sqlite }, "nodes");
        const before = sqlite.prepare("SELECT * FROM nodes ORDER BY seq").all();
        sqlite.exec("PRAGMA query_only=ON");
        expect(yield* sqliteMessage(sqlite)).toMatch(/readonly|read-only/i);
        expect(sqlite.prepare("PRAGMA user_version").get()).toEqual({ user_version: 48 });
        expect(
          sqlite.prepare("SELECT name FROM sqlite_schema WHERE name='owner_read_recoveries'").get(),
        ).toBeUndefined();
        expect(sqlite.prepare("SELECT * FROM nodes ORDER BY seq").all()).toEqual(before);
        sqlite.exec("PRAGMA query_only=OFF");
        yield* migrateDatabase(sqlite);
        expect(sqlite.prepare("PRAGMA user_version").get()).toEqual({
          user_version: migrations.length,
        });
        expect(sqlite.prepare("SELECT * FROM memory_entries ORDER BY seq").all()).toEqual(before);
        expect(sqlite.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
        expect(sqlite.prepare("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
      }),
  );

  it.live("creates the directory, applies every migration once and reopens", () =>
    Effect.gen(function* () {
      const file = yield* databaseFile();
      yield* withDatabase(file, seed);
      const reopened = yield* withDatabase(file, (db) => ({
        version: db.sqlite.prepare("PRAGMA user_version").get(),
        memoryEntries: db.sqlite
          .prepare("SELECT seq, id, text FROM memory_entries ORDER BY seq")
          .all(),
      }));
      expect(reopened.version).toEqual({ user_version: migrations.length });
      // Evidence text survives byte-for-byte, CRLF included.
      expect(reopened.memoryEntries).toEqual([
        { seq: 1, id: "n1", text: "저장소는 SQLite로 결정했다\r\n" },
        { seq: 2, id: "n2", text: '{"path":"README.md"}' },
      ]);
    }).pipe(withTestPlatform),
  );

  it.live("hands over a connection whose log holds none of the migrations it applied", () =>
    Effect.gen(function* () {
      const file = yield* databaseFile();
      // A passive checkpoint reports how many frames the log holds; the migrations wrote many.
      const log = yield* withDatabase(file, (db) =>
        db.sqlite.prepare("PRAGMA wal_checkpoint(PASSIVE)").get(),
      );
      expect(log).toEqual({ busy: 0, log: 0, checkpointed: 0 });
    }).pipe(withTestPlatform),
  );

  it.live(
    "upgrades the 0.0.13 released schema without changing evidence or inventing execution pins",
    () =>
      Effect.gen(function* () {
        // 0.0.13/eeb88ce has 30 migrations; its complete prefix was compared with this tree.
        const releasedVersion = 30;
        const file = yield* databaseFile();
        yield* (yield* FileSystem.FileSystem).makeDirectory((yield* Path.Path).dirname(file), {
          recursive: true,
        });
        const old = new DatabaseSync(file);
        const state =
          '{"phase":"plan","goal":{"version":4},"plan":{"version":7},"ledger":[{"sequence":1,"at":"released","kind":"goal_updated","detail":"kept\\r\\n"}]}';
        try {
          old.exec("PRAGMA foreign_keys = ON");
          migrations.slice(0, releasedVersion).forEach((step) => old.exec(step));
          old.exec(`PRAGMA user_version = ${releasedVersion}`);
          seed({ sqlite: old }, "nodes");
          old.prepare("INSERT INTO session_workflows VALUES ('s1', ?, 'released')").run(state);
        } finally {
          old.close();
        }
        const read = () =>
          withDatabase(file, (db) => ({
            version: db.sqlite.prepare("PRAGMA user_version").get(),
            memoryEntries: db.sqlite
              .prepare("SELECT seq, id, text FROM memory_entries ORDER BY seq")
              .all(),
            state: db.sqlite
              .prepare(`SELECT ${revisionStateSql("r")} AS state FROM ${currentStatesSql}`)
              .get(),
            revisions: db.sqlite
              .prepare(
                "SELECT goal_version, plan_version, provenance, goal_instance_id FROM goal_state_revisions",
              )
              .all(),
            executionPins: db.sqlite
              .prepare("SELECT * FROM workflow_goal_worker_generations")
              .all(),
            dispatches: db.sqlite.prepare("SELECT * FROM workflow_worker_dispatches").all(),
          }));
        const upgraded = yield* read();
        expect(upgraded).toEqual({
          version: { user_version: migrations.length },
          memoryEntries: [
            { seq: 1, id: "n1", text: "저장소는 SQLite로 결정했다\r\n" },
            { seq: 2, id: "n2", text: '{"path":"README.md"}' },
          ],
          // The state reads back as the released version wrote it, with its list under today's name.
          state: { state: state.replace('"ledger":', '"history":') },
          revisions: [
            {
              goal_version: 4,
              plan_version: 7,
              provenance: "legacy_current",
              goal_instance_id: null,
            },
          ],
          executionPins: [],
          dispatches: [],
        });
        expect(yield* read()).toEqual(upgraded);
      }).pipe(withTestPlatform),
  );

  it.live(
    "rejects inconsistent existing Goal/run bindings without upgrading or deleting evidence",
    () =>
      Effect.gen(function* () {
        const file = yield* databaseFile();
        yield* withPreBindingCheckDatabase(file, (db) => {
          seed(db, "nodes");
          const now = DateTime.formatIso(DateTime.nowUnsafe());
          db.sqlite
            .prepare(
              "INSERT INTO sessions (id, project_id, title, created_at) VALUES ('s2', 'p1', NULL, ?)",
            )
            .run(now);
          db.sqlite
            .prepare("INSERT INTO workflow_goal_identities VALUES ('s1', 'goal-s1', ?)")
            .run(now);
          const revision = db.sqlite
            .prepare(`
                      INSERT INTO workflow_state_revisions
            (session_id, state_json, goal_version, plan_version, provenance, created_at, goal_instance_id)
                      VALUES ('s1', '{"phase":"goal","goal":null,"plan":null,"ledger":[]}', 1, NULL, 'recorded', ?, 'goal-s1')
                    `)
            .run(now).lastInsertRowid;
          // Simulate a database written by the previous schema, which had no tuple check.
          db.sqlite.exec(`
        PRAGMA user_version = ${migrations.findIndex((step) => step.includes("CREATE TRIGGER workflow_run_bindings_owner_insert"))};
      `);
          db.sqlite
            .prepare(`
                      INSERT INTO workflow_run_bindings
            (run_id, session_id, goal_instance_id, goal_version, plan_version, workflow_revision_id, created_at)
                      VALUES ('forged', 's2', 'goal-s1', 1, NULL, ?, ?)
                    `)
            .run(revision, now);
        });
        expect(
          Exit.isFailure(
            yield* Effect.exit(
              withDatabase(file, (db) => db.sqlite.prepare("PRAGMA user_version").get()),
            ),
          ),
        ).toBe(true);
        const old = new DatabaseSync(file);
        try {
          expect(old.prepare("PRAGMA user_version").get()).toEqual({
            user_version: migrations.findIndex((step) =>
              step.includes("CREATE TRIGGER workflow_run_bindings_owner_insert"),
            ),
          });
          expect(old.prepare("SELECT run_id FROM workflow_run_bindings").all()).toEqual([
            { run_id: "forged" },
          ]);
          expect(
            old
              .prepare(
                "SELECT name FROM sqlite_master WHERE name = 'workflow_run_bindings_owner_insert'",
              )
              .get(),
          ).toBeUndefined();
        } finally {
          old.close();
        }
      }).pipe(withTestPlatform),
  );

  it.live("upgrades valid earlier bindings and ends their delivery logs", () =>
    Effect.gen(function* () {
      const file = yield* databaseFile();
      yield* withPreBindingCheckDatabase(file, (db) => {
        seed(db, "nodes");
        const now = DateTime.formatIso(DateTime.nowUnsafe());
        db.sqlite
          .prepare("INSERT INTO workflow_goal_identities VALUES ('s1', 'goal-s1', ?)")
          .run(now);
        const revision = db.sqlite
          .prepare(`
          INSERT INTO workflow_state_revisions
            (session_id, state_json, goal_version, plan_version, provenance, created_at, goal_instance_id)
          VALUES ('s1', '{"phase":"goal","goal":null,"plan":null,"ledger":[]}', 1, NULL, 'recorded', ?, 'goal-s1')
                  `)
          .run(now).lastInsertRowid;
        db.sqlite.exec(`
        PRAGMA user_version = ${migrations.findIndex((step) => step.includes("CREATE TRIGGER workflow_run_bindings_owner_insert"))};
      `);
        db.sqlite
          .prepare(`
          INSERT INTO workflow_run_bindings
            (run_id, session_id, goal_instance_id, goal_version, plan_version, workflow_revision_id, created_at)
          VALUES ('old-run', 's1', 'goal-s1', 1, NULL, ?, ?)
                  `)
          .run(revision, now);
        db.sqlite
          .prepare(`
          INSERT INTO workflow_run_events (run_id, event_key, kind, payload_json, created_at)
          VALUES ('old-run', 'chunk:0', 'chunk', ?, ?)
        `)
          .run('{"text":"kept"}', now);
      });
      const reopened = yield* withDatabase(file, (db) => ({
        version: db.sqlite.prepare("PRAGMA user_version").get(),
        bindings: db.sqlite
          .prepare("SELECT run_id, session_id, goal_version FROM goal_run_bindings")
          .all(),
        // The run log step drops the receipts and ends the run's delivery log.
        closures: db.sqlite.prepare("SELECT run_id FROM run_log_closures").all(),
        entries: db.sqlite.prepare("SELECT run_id FROM run_log_entries").all(),
      }));
      expect(reopened).toEqual({
        version: { user_version: migrations.length },
        bindings: [{ run_id: "old-run", session_id: "s1", goal_version: 1 }],
        closures: [{ run_id: "old-run" }],
        entries: [],
      });
    }).pipe(withTestPlatform),
  );

  it.live("keeps memory entries immutable and journals them for the lexical index", () =>
    Effect.gen(function* () {
      yield* withDatabase(yield* databaseFile(), (db) => {
        seed(db);
        expect(() =>
          db.sqlite.prepare("UPDATE memory_entries SET text = 'changed' WHERE id = 'n1'").run(),
        ).toThrow("memory entries are immutable evidence");
        const journaled = db.sqlite
          .prepare(
            "SELECT n.id FROM lexical_changes c JOIN memory_entries n ON n.seq = c.memory_entry_seq WHERE n.id = 'n1'",
          )
          .all();
        expect(journaled).toEqual([{ id: "n1" }]);
      });
    }).pipe(withTestPlatform),
  );

  it.live("rejects memory links to unknown memory entries", () =>
    Effect.gen(function* () {
      yield* withDatabase(yield* databaseFile(), (db) => {
        seed(db);
        const now = DateTime.formatIso(DateTime.nowUnsafe());
        const memoryLink = db.sqlite.prepare(
          "INSERT INTO memory_links VALUES (?, ?, 'calls', 'structure', 1, ?)",
        );
        memoryLink.run("n1", "n2", now);
        expect(() => memoryLink.run("n1", "missing", now)).toThrow(/FOREIGN KEY constraint failed/);
      });
    }).pipe(withTestPlatform),
  );
});
