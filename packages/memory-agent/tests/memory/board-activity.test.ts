import { it } from "@effect/vitest";
import { Effect, Layer, Number, Ref } from "effect";
import { TestClock } from "effect/testing";
import { describe, expect } from "vite-plus/test";
import { Database } from "../../src/db/database.ts";
import { BoardActivity } from "../../src/memory/board-activity.ts";
import { sqlExec, sqlRun } from "../support/sql.ts";

const run = Effect.fnUntraced(function* <A, E, R>(effect: Effect.Effect<A, E, R>) {
  const services = yield* Layer.build(
    BoardActivity.layer.pipe(Layer.provideMerge(Database.layer(":memory:"))),
  );
  return yield* Effect.provideContext(effect, services);
});

const goalTaskRun = "board:goal-1:goal-task-1:1";

/** Starts a run of an agent of its own under `parentRunId`. */
const startRun = (id: string, parentRunId: string) =>
  sqlRun(
    `INSERT INTO subagents (id, session_id, status, parent_run_id, last_request, created_at, updated_at)
     VALUES (?, 's1', 'running', ?, 'task', 1, 1)`,
    id,
    parentRunId,
  );
const endRun = (id: string) => sqlRun("UPDATE subagents SET status = 'completed' WHERE id = ?", id);

const seed = sqlExec(`
  INSERT INTO projects (id, root, name, created_at) VALUES ('p1', '/tmp/p1', 'p1', '2026-12-28');
  INSERT INTO sessions (id, project_id, title, created_at) VALUES ('s1', 'p1', NULL, '2026-12-28');
`);

describe("board activity", () => {
  it.effect("counts running board agents only, not agents a chat started", () =>
    run(
      Effect.gen(function* () {
        const { hasRunningBoardAgents: active } = yield* BoardActivity;
        yield* seed;
        yield* startRun("chat-agent", "run-1");
        expect(yield* active).toBe(false);
        yield* startRun("goal-task-agent", goalTaskRun);
        expect(yield* active).toBe(true);
        yield* endRun("goal-task-agent");
        expect(yield* active).toBe(false);
      }),
    ),
  );

  it.effect("runs work at once, or once after the board runs that hold it back", () =>
    run(
      Effect.gen(function* () {
        const done = yield* Ref.make(0);
        const work = Ref.update(done, Number.increment);
        const afterBoardRuns = yield* (yield* BoardActivity).afterRuns;
        yield* seed;
        yield* afterBoardRuns(work);
        expect(yield* Ref.get(done)).toBe(1);

        yield* startRun("goal-task-agent", goalTaskRun);
        yield* afterBoardRuns(work);
        yield* afterBoardRuns(work);
        yield* TestClock.adjust("10 minutes");
        expect(yield* Ref.get(done)).toBe(1);
        yield* endRun("goal-task-agent");
        yield* TestClock.adjust("1 minute");
        expect(yield* Ref.get(done)).toBe(2);

        // The next board run holds work back again.
        yield* startRun("verifier", `board:goal-1:goal-task-1:verify:x`);
        yield* afterBoardRuns(work);
        expect(yield* Ref.get(done)).toBe(2);
        yield* endRun("verifier");
        yield* TestClock.adjust("1 minute");
        expect(yield* Ref.get(done)).toBe(3);
      }),
    ),
  );
});
