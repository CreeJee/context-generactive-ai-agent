import { Context, Effect, FiberHandle, Layer, Schedule, Schema } from "effect";
import { SqlClient, SqlSchema } from "effect/sql";
import { fallbackLogged } from "../runtime/logged-failures.ts";

const ActiveBoardRunRow = Schema.Struct({ active: Schema.Literals([0, 1]) });

/** How often work held back for board runs looks whether they have ended. */
const boardRunCheckEvery = "30 seconds";

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  /**
   * Whether a Goal task agent, verifier or conflict resolver of any Goal's board runs now. A board that
   * is paused or waits for a person has none, however long it stays that way.
   */
  const hasRunningBoardAgents: Effect.Effect<boolean> = SqlSchema.findOne({
    Request: Schema.Void,
    Result: ActiveBoardRunRow,
    execute: () => sql`
      SELECT EXISTS (
        SELECT 1 FROM subagents WHERE status = 'running' AND parent_run_id GLOB 'board:*'
      ) AS active`,
  })().pipe(
    Effect.map(({ active }) => active === 1),
    fallbackLogged("Active board run check failed", () => false),
  );

  const runsEnded = hasRunningBoardAgents.pipe(
    Effect.repeat({ while: (active) => active, schedule: Schedule.spaced(boardRunCheckEvery) }),
  );

  /**
   * Gives the caller the function that runs its embedding work at once, or holds it back until no
   * board run is active, so the embedding model does not take the processor from Goal task builds and
   * tests. Work held back is answered at once and one of it waits for all: what it does covers
   * everything left pending meanwhile. It ends with the caller's scope.
   */
  const afterRuns = Effect.gen(function* () {
    const scope = yield* Effect.scope;
    const waiting = yield* FiberHandle.make();
    return (work: Effect.Effect<void>) =>
      Effect.flatMap(hasRunningBoardAgents, (active) =>
        active
          ? // The work leaves the handle as it starts, so work asked for meanwhile can wait again.
            Effect.asVoid(
              FiberHandle.run(waiting, Effect.andThen(runsEnded, Effect.forkIn(work, scope)), {
                onlyIfMissing: true,
              }),
            )
          : work,
      );
  });

  return { hasRunningBoardAgents, afterRuns };
});

/** Whether board runs are active, for background work that gives way to them. */
export class BoardActivity extends Context.Service<BoardActivity, Effect.Success<typeof make>>()(
  "memory-agent/memory/board-activity/BoardActivity",
) {
  static readonly layer = Layer.effect(BoardActivity, make);
}
