import { DatabaseSync } from "node:sqlite";
import { it } from "@effect/vitest";
import { Effect } from "effect";
import { describe, expect } from "vite-plus/test";
import { migrations, queuedMessageDeliveryMigration } from "../src/db/migrations.ts";

const database = Effect.acquireRelease(
  Effect.sync(() => new DatabaseSync(":memory:")),
  (db) => Effect.sync(() => db.close()),
);

describe("the queue's delivery", () => {
  it.effect("its step turns the steered flag into the delivery and keeps the rows", () =>
    Effect.gen(function* () {
      const db = yield* database;
      // An app from before the step applied every step before it.
      const index = migrations.indexOf(queuedMessageDeliveryMigration);
      migrations.slice(0, index).forEach((step) => db.exec(step));
      // A message that cut the answer, one that waited for it, and a delivered one that had cut.
      db.exec(`
        INSERT INTO projects (id, root, name, created_at) VALUES ('p', '/tmp/p', 'p', '2026-01-01');
        INSERT INTO sessions (id, project_id, created_at) VALUES ('s', 'p', '2026-01-01');
        INSERT INTO queued_messages (id, session_id, seq, text, state, delivered_via, run_id,
          created_at, updated_at, steered)
        VALUES ('a', 's', 1, 'one', 'waiting', NULL, NULL, 1, 1, 1),
          ('b', 's', 2, 'two', 'waiting', NULL, NULL, 2, 2, 0),
          ('c', 's', 3, 'three', 'delivered', 'next_turn', 'run-1', 3, 3, 1);
      `);

      // Startup runs every step with foreign keys off (migrateDatabase).
      db.exec("PRAGMA foreign_keys = OFF");
      db.exec(queuedMessageDeliveryMigration);
      db.exec("PRAGMA foreign_keys = ON");

      expect(db.prepare("SELECT id, delivery FROM queued_messages ORDER BY seq").all()).toEqual([
        { id: "a", delivery: "interrupt" },
        { id: "b", delivery: "wake" },
        { id: "c", delivery: "interrupt" },
      ]);
      const columns = db
        .prepare("SELECT name FROM pragma_table_info('queued_messages')")
        .all()
        .map((column) => column.name);
      expect(columns).not.toContain("steered");
      expect(columns).toContain("delivery");
      // The table refuses a delivery the user's messages do not have.
      expect(() =>
        db.exec(`INSERT INTO queued_messages (id, session_id, seq, text, state, created_at,
          updated_at, delivery) VALUES ('x', 's', 4, 'x', 'waiting', 4, 4, 'next_run')`),
      ).toThrow(/CHECK constraint failed.*delivery/);
    }),
  );
});
