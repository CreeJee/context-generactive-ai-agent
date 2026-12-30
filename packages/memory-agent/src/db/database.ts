import { Result, Function as EffectFunction } from "effect";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePath from "@effect/platform-node/NodePath";
import { DatabaseSync } from "node:sqlite";
import { Context, Effect, Exit, FileSystem, Layer, Path, Schema, Semaphore } from "effect";
import { Migrator, SqlClient, SqlError } from "effect/sql";
import { migrateTanStackRows } from "../chat-store/tanstack-migration.ts";
import { migrateDeveloperDecisionRows } from "../goal-board/developer-decision-migration.ts";
import { migrateBoardChanges } from "../goals/board-changes-migration.ts";
import {
  boardChangesMigration,
  goalHistoryMigration,
  developerDecisionFactsMigration,
  migrations,
  tanStackRowsMigration,
  typeKeysMigration,
  vocabularyNamesMigration,
} from "./migrations.ts";
import { migrateTypeKeys } from "./type-key-migration.ts";
import { migrateVocabularyNames } from "./vocabulary-names-migration.ts";
import { migrationClient } from "./migration-client.ts";
import { memoryNoteKindsMigration, rebuildMemoryKinds } from "./memory-kinds-migration.ts";
import { sqlClientOver } from "./sql-client.ts";

export class DatabaseOpenError extends Schema.TaggedError<
  DatabaseOpenError,
  { readonly brand: unique symbol }
>()("DatabaseOpenError", { file: Schema.String, cause: Schema.Defect() }) {}

/**
 * Why a connection's schema cannot be used by this build. The startup migration fails with it and
 * the synchronous reader check throws it; `make` carries it as the cause of `DatabaseOpenError`. A
 * failing SQL step fails as its `SqlError`, with SQLite's own error as the cause.
 */
export const DatabaseSchemaRejectedReason = Schema.TaggedUnion({
  /** Migration was asked to run inside a transaction it cannot own. */
  InsideTransaction: {},
  /** The file was written by a newer build. */
  NewerThanBuild: { actual: Schema.Finite, supported: Schema.Finite },
  /** A reader found a schema the owning app has not migrated yet. */
  MigrationPending: { actual: Schema.Finite, supported: Schema.Finite },
  MetadataMismatch: {},
  /** The goal history or memory kinds rebuild changed rows it must preserve. */
  PreservedRowsChanged: {},
  /** The memory kinds rebuild found `nodes` or `edges` defined otherwise than it rewrites. */
  RebuildSchemaUnexpected: {},
  InvalidForeignKeys: {},
});

export class DatabaseSchemaRejected extends Schema.TaggedError<
  DatabaseSchemaRejected,
  { readonly brand: unique symbol }
>()("DatabaseSchemaRejected", { reason: DatabaseSchemaRejectedReason }) {}

const schemaRejection = DatabaseSchemaRejectedReason.cases;
const rejected = (reason: DatabaseSchemaRejected["reason"]) =>
  DatabaseSchemaRejected.make({ reason });

const UserVersion = Schema.Struct({ user_version: Schema.Finite });

/** A schema rejection as it is; anything else SQLite threw, as its `SqlError`. */
const migrationFailure = <C>(cause: C) =>
  Schema.is(DatabaseSchemaRejected)(cause)
    ? cause
    : SqlError.SqlError.make({ reason: SqlError.classifySqliteError(cause) });

/** Synchronous work on the connection, failing with what it threw. */
const attempt = <A>(work: () => A) => Effect.try({ try: work, catch: migrationFailure });

/** Startup-only: run before handing this connection to any service or writer. */
export const migrateDatabase = Effect.fnUntraced(function* (sqlite: DatabaseSync) {
  if (sqlite.isTransaction) return yield* rejected(schemaRejection.InsideTransaction.make({}));
  const foreignKeys = yield* attempt(
    () =>
      EffectFunction.flow(
        Schema.decodeUnknownResult(Schema.Struct({ foreign_keys: Schema.Finite })),
        Result.getOrThrow,
      )(sqlite.prepare("PRAGMA foreign_keys").get()).foreign_keys,
  );
  // Startup owns this connection. FK suspension permits the historical referenced-table rebuild;
  // every pending step and its version cursor commit together, and FK validity is checked before commit.
  yield* attempt(() => sqlite.exec("PRAGMA foreign_keys = OFF"));
  const migrated = yield* Effect.acquireUseRelease(
    attempt(() => sqlite.exec("BEGIN IMMEDIATE")),
    () => migrateInTransaction(sqlite),
    (_, exit) =>
      Exit.isSuccess(exit) ? Effect.void : Effect.orDie(attempt(() => sqlite.exec("ROLLBACK"))),
  ).pipe(
    Effect.ensuring(
      Effect.orDie(
        attempt(() => sqlite.exec(`PRAGMA foreign_keys = ${foreignKeys === 1 ? "ON" : "OFF"}`)),
      ),
    ),
  );
  // What the migrations wrote is still in the log. Left there, SQLite copies it into the file on
  // a later commit, often the import worker's while it holds the engine's connection: hundreds of
  // MB after an upgrade held every query for up to 20 seconds. Copy it now, before anything serves.
  yield* Effect.when(
    attempt(() => sqlite.exec("PRAGMA wal_checkpoint(TRUNCATE)")),
    Effect.succeed(migrated),
  );
});

/**
 * Every pending step, its version cursor and the schema check, inside the startup transaction.
 * Returns whether any step was applied.
 */
const migrateInTransaction = Effect.fnUntraced(function* (sqlite: DatabaseSync) {
  // Read the authority only after taking the migration lock: another starter may have completed it.
  const applied = yield* attempt(() => databaseSchemaVersion(sqlite));
  if (applied > migrations.length)
    return yield* rejected(
      schemaRejection.NewerThanBuild.make({ actual: applied, supported: migrations.length }),
    );
  const snapshot = () =>
    goalHistoryMigration.preservedTables.map((table) =>
      JSON.stringify(sqlite.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all(), (_key, value) =>
        Schema.is(Schema.BigInt)(value) ? value.toString() : value,
      ),
    );
  const recorded = yield* attempt(() => {
    // Adopt the released user_version cursor without replaying historical SQL. Metadata adoption,
    // pending migrations and the original cursor all roll back together on startup failure.
    const hasMetadata =
      sqlite
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'effect_sql_migrations'",
        )
        .get() !== undefined;
    sqlite.exec(`CREATE TABLE IF NOT EXISTS effect_sql_migrations (
      migration_id INTEGER PRIMARY KEY NOT NULL,
      created_at datetime NOT NULL DEFAULT current_timestamp,
      name VARCHAR(255) NOT NULL
    )`);
    const adopt = sqlite.prepare(
      "INSERT OR IGNORE INTO effect_sql_migrations (migration_id,name) VALUES (?,?)",
    );
    if (!hasMetadata)
      Array.from({ length: applied }, (_, index) => index + 1).forEach((version) =>
        adopt.run(version, `schema_${version}`),
      );
    return sqlite
      .prepare("SELECT migration_id FROM effect_sql_migrations ORDER BY migration_id")
      .all();
  });
  if (recorded.length !== applied || recorded.some((row, index) => row.migration_id !== index + 1))
    return yield* rejected(schemaRejection.MetadataMismatch.make({}));
  const loader = Effect.succeed(
    migrations.map(
      (step, index) =>
        [
          index + 1,
          `schema_${index + 1}`,
          // The Migrator turns a step's failure into a generic defect; dying keeps the reason
          // as the defect itself, so `migrateDatabase` fails with it unchanged.
          Effect.succeed(
            Effect.gen(function* () {
              const rebuild = index + 1 === goalHistoryMigration.version;
              const before = rebuild ? snapshot() : [];
              yield* Effect.sync(() => sqlite.exec(step));
              if (rebuild) {
                const after = snapshot();
                if (before.some((rows, table) => rows !== after[table]))
                  return yield* Effect.die(rejected(schemaRejection.PreservedRowsChanged.make({})));
                if (sqlite.prepare("PRAGMA foreign_key_check").all().length !== 0)
                  return yield* Effect.die(rejected(schemaRejection.InvalidForeignKeys.make({})));
              }
              if (step === memoryNoteKindsMigration) {
                const failure = rebuildMemoryKinds(sqlite);
                if (failure === "SchemaUnexpected")
                  return yield* Effect.die(
                    rejected(schemaRejection.RebuildSchemaUnexpected.make({})),
                  );
                if (failure === "RowsChanged")
                  return yield* Effect.die(rejected(schemaRejection.PreservedRowsChanged.make({})));
                if (sqlite.prepare("PRAGMA foreign_key_check").all().length !== 0)
                  return yield* Effect.die(rejected(schemaRejection.InvalidForeignKeys.make({})));
              }
            }).pipe(
              Effect.andThen(
                migrateTanStackRows().pipe(
                  Effect.orDie,
                  Effect.when(Effect.succeed(step === tanStackRowsMigration)),
                ),
              ),
              Effect.andThen(
                migrateDeveloperDecisionRows().pipe(
                  Effect.orDie,
                  Effect.when(Effect.succeed(step === developerDecisionFactsMigration)),
                ),
              ),
              Effect.andThen(
                migrateBoardChanges().pipe(
                  Effect.orDie,
                  Effect.when(Effect.succeed(step === boardChangesMigration)),
                ),
              ),
              Effect.andThen(
                migrateTypeKeys().pipe(
                  Effect.orDie,
                  Effect.when(Effect.succeed(step === typeKeysMigration)),
                ),
              ),
              Effect.andThen(
                migrateVocabularyNames().pipe(
                  Effect.orDie,
                  Effect.when(Effect.succeed(step === vocabularyNamesMigration)),
                ),
              ),
              Effect.andThen(Effect.sync(() => sqlite.exec(`PRAGMA user_version = ${index + 1}`))),
            ),
          ),
        ] as const,
    ),
  );
  yield* Migrator.make({})({ loader }).pipe(
    Effect.provideServiceEffect(SqlClient.SqlClient, migrationClient(sqlite)),
    Effect.catchDefect((defect) => Effect.fail(migrationFailure(defect))),
  );
  if (applied < migrations.length) {
    const foreignKeyErrors = yield* attempt(() => sqlite.prepare("PRAGMA foreign_key_check").all());
    if (foreignKeyErrors.length !== 0)
      return yield* rejected(schemaRejection.InvalidForeignKeys.make({}));
  }
  yield* attempt(() => {
    assertDatabaseSchema(sqlite);
    sqlite.exec("COMMIT");
  });
  return applied < migrations.length;
});

const databaseSchemaVersion = (sqlite: DatabaseSync) =>
  EffectFunction.flow(
    Schema.decodeUnknownResult(UserVersion),
    Result.getOrThrow,
  )(sqlite.prepare("PRAGMA user_version").get()).user_version;

/** Read-only worker entry: the owner migrates; readers never assume a cached schema version. */
export function assertDatabaseSchema(sqlite: DatabaseSync) {
  const actual = databaseSchemaVersion(sqlite);
  if (actual > migrations.length)
    return Effect.runSync(
      Effect.fail(
        rejected(schemaRejection.NewerThanBuild.make({ actual, supported: migrations.length })),
      ),
    );
  if (actual < migrations.length)
    return Effect.runSync(
      Effect.fail(
        rejected(schemaRejection.MigrationPending.make({ actual, supported: migrations.length })),
      ),
    );
  // A version cursor cannot make a missing runtime contract safe; detect damage before execution.
  sqlite.prepare("SELECT run_id,thread_id,status FROM chat_runs LIMIT 0");
  sqlite.prepare(
    "SELECT run_id,goal_state_revision_id,goal_instance_id FROM goal_run_bindings LIMIT 0",
  );
  sqlite.prepare(
    "SELECT execution_id,created_at,updated_at FROM durable_workflow_executions LIMIT 0",
  );
  sqlite.prepare("SELECT id,seq,project_id,session_id,kind,text FROM memory_entries LIMIT 0");
  return actual;
}

const make = Effect.fn("Database.make")(function* (
  file: string,
  open: (file: string) => DatabaseSync,
) {
  if (file !== ":memory:") {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    yield* fs
      .makeDirectory(path.dirname(file), { recursive: true, mode: 0o700 })
      .pipe(Effect.mapError((cause) => DatabaseOpenError.make({ file, cause })));
  }
  const openFailed = <C>(cause: C) => DatabaseOpenError.make({ file, cause });
  return yield* Effect.acquireRelease(
    Effect.try({ try: () => open(file), catch: openFailed }),
    (sqlite) => Effect.sync(() => sqlite.close()),
  ).pipe(
    Effect.tap((sqlite) =>
      Effect.try({
        try: () => {
          // A new file returns its free pages a little at a time (`FreePages`). This only takes
          // effect before the first table, and before WAL is set; an existing file keeps its mode.
          sqlite.exec("PRAGMA auto_vacuum = INCREMENTAL");
          sqlite.exec("PRAGMA journal_mode = WAL");
          // In WAL, NORMAL syncs at checkpoints instead of every commit: a process crash keeps every
          // commit, a power loss may drop the last few. FULL fsyncs each streamed run log event.
          sqlite.exec("PRAGMA synchronous = NORMAL");
          sqlite.exec("PRAGMA foreign_keys = ON");
          // For the migrations below, before anything serves; the client then waits out locks
          // between attempts instead (`sqlClientOver`).
          sqlite.exec("PRAGMA busy_timeout = 5000");
          // Up to 64 MiB of pages instead of 2: updating the trigram index reads and rewrites many of
          // them, and a bulk write took a fifth less time.
          sqlite.exec("PRAGMA cache_size = -65536");
        },
        catch: openFailed,
      }).pipe(Effect.andThen(Effect.mapError(migrateDatabase(sqlite), openFailed))),
    ),
    Effect.flatMap(connectionContext),
  );
});

/**
 * `SqlClient` over one open, migrated connection. The caller owns the connection; the engine's layer
 * opens it, and tests pass the connection a fixture made. Every statement and transaction leases
 * the connection, so no code reaches it except through the client.
 */
export const connectionContext = Effect.fn("Database.connectionContext")(function* (
  sqlite: DatabaseSync,
) {
  return Context.make(SqlClient.SqlClient, yield* sqlClientOver(sqlite, yield* Semaphore.make(1)));
});

/** The single local SQLite database shared by every memory-agent module, as its `SqlClient`. */
export const Database = {
  layer: (file: string, open: (file: string) => DatabaseSync = (file) => new DatabaseSync(file)) =>
    Layer.effectContext(make(file, open)).pipe(
      Layer.provide(Layer.merge(NodeFileSystem.layer, NodePath.layer)),
    ),

  /** Over a connection the caller opened and migrated, as fixtures do. */
  over: <E, R>(sqlite: Effect.Effect<DatabaseSync, E, R>) =>
    Layer.effectContext(Effect.flatMap(sqlite, connectionContext)),
};
