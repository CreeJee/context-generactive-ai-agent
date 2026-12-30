import { Context, Effect, Layer, Predicate, Ref } from "effect";
import { ChangeEvents } from "../events/changes.ts";
import {
  healthyRetry,
  retryStopped,
  sameRetryHealth,
  superviseRetry,
  type SupervisedRetryHealth,
} from "../runtime/supervised-retry.ts";

/** The board a step of Goal orchestration belongs to. */
export interface BoardRef {
  readonly sessionId: string;
  readonly goalInstanceId: string;
}

const make = Effect.gen(function* () {
  const events = yield* ChangeEvents;
  // In memory: a restarted owner starts every board's orchestration again, healthy.
  const health = yield* Ref.make<Readonly<Record<string, SupervisedRetryHealth>>>({});

  const changed = (board: BoardRef, isChanged: boolean) =>
    Effect.asVoid(
      Effect.when(events.publishSession(board.sessionId, "run-state"), Effect.succeed(isChanged)),
    );

  const get = (goalInstanceId: string) =>
    Effect.map(Ref.get(health), (all) => all[goalInstanceId] ?? healthyRetry);

  /**
   * Records the health one of the board's steps reports. A stopped board keeps its health until it
   * is restarted, so a step of it ending meanwhile cannot hide why it stopped.
   */
  const set = (board: BoardRef, next: SupervisedRetryHealth) =>
    Ref.modify(health, (all): [boolean, Readonly<Record<string, SupervisedRetryHealth>>] => {
      const current = all[board.goalInstanceId] ?? healthyRetry;
      return retryStopped(current) || sameRetryHealth(current, next)
        ? [false, all]
        : [true, { ...all, [board.goalInstanceId]: next }];
    }).pipe(Effect.flatMap((isChanged) => changed(board, isChanged)));

  return {
    get,

    /** Clears a stopped board's health so its orchestration can run again. */
    restart: (board: BoardRef) =>
      Ref.modify(health, (all): [boolean, Readonly<Record<string, SupervisedRetryHealth>>] => {
        const { [board.goalInstanceId]: previous, ...rest } = all;
        return [previous !== undefined && !Predicate.isTagged(previous, "Healthy"), rest];
      }).pipe(Effect.flatMap((isChanged) => changed(board, isChanged))),

    /** Runs one step of Goal orchestration, or of a step beside it, under the supervised retry policy. */
    supervise: (board: BoardRef, message: string, annotations: Readonly<Record<string, string>>) =>
      superviseRetry({
        message,
        annotations: { goalInstanceId: board.goalInstanceId, ...annotations },
        setHealth: (next) => set(board, next),
      }),
  };
});

/**
 * How each Goal's orchestration stands (decided 2026-10-18): it and the integration
 * and merge steps beside it report here, and the board view shows it. A stopped board waits for a
 * person to restart it.
 */
export class GoalOrchestrationHealth extends Context.Service<
  GoalOrchestrationHealth,
  Effect.Success<typeof make>
>()("memory-agent/goal-board/goal-orchestration-health/GoalOrchestrationHealth") {
  static readonly layer = Layer.effect(GoalOrchestrationHealth, make);
}
