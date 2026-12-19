import { DatabaseSync } from "node:sqlite";
import { it } from "@effect/vitest";
import { Effect } from "effect";
import { expect } from "vite-plus/test";
import { migrateDatabase } from "../../src/db/database.ts";
import { migrations, specRejectionsMigration } from "../../src/db/migrations.ts";

it.effect("an existing kanban Goal counts 0 spec rejections and never a negative count", () =>
  Effect.gen(function* () {
    const db = yield* Effect.acquireRelease(
      Effect.sync(() => new DatabaseSync(":memory:")),
      (db) => Effect.sync(() => db.close()),
    );
    const index = migrations.indexOf(specRejectionsMigration);
    expect(index).toBeGreaterThanOrEqual(0);
    migrations.slice(0, index).forEach((step) => db.exec(step));
    db.exec(`PRAGMA user_version = ${index}`);
    db.exec(`
      INSERT INTO projects (id, root, name, created_at) VALUES ('p', '/test', 'test', 'old');
      INSERT INTO sessions (id, project_id, created_at) VALUES ('s', 'p', 'old');
      INSERT INTO workflow_goal_instances (goal_instance_id, session_id, created_at)
        VALUES ('g', 's', 'old');
      INSERT INTO kanban_goals
        (goal_instance_id, project_root, mode, goal_version, hold_json, status, created_at, updated_at)
        VALUES ('g', '/test', 'worktree', 1, NULL, 'active', 1, 1);
    `);

    yield* migrateDatabase(db);

    expect(db.prepare("SELECT spec_rejections FROM kanban_goals").all()).toEqual([
      { spec_rejections: 0 },
    ]);
    expect(() => db.exec("UPDATE kanban_goals SET spec_rejections = -1")).toThrow(/CHECK/);
    expect(db.prepare("PRAGMA user_version").get()).toEqual({ user_version: migrations.length });
  }),
);
