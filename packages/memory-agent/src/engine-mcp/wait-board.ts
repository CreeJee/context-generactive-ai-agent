import { Duration, Effect, Option, Ref, Stream } from "effect";
import type { AppEventFrame } from "../events/contracts.ts";

/**
 * wait_goal_board: what a Goal's board waits for, and a wait on the conversation's app events
 * until it does. Pure parts (the 깨움 사유 and the fingerprint) are exported for tests; the wait
 * takes its event source as an argument so tests feed a fake stream.
 */

/** The 깨움 사유 a board holds, in priority order. */
export const wakeReasons = [
  "decision",
  "approval",
  "all_held",
  "loop_stopped",
  "planner_stalled",
  "blocked",
  "staged",
  "merged",
  "completed",
  "closed",
] as const;
export type WakeReason = (typeof wakeReasons)[number];

/** The parts of a wait snapshot (the read_goal_board full answer plus the Overlay) a wait reads. */
export interface WaitSnapshot {
  readonly goal: { readonly status: string } | null;
  readonly stageOnly: boolean;
  readonly plan: { readonly version: number; readonly status: string } | null;
  readonly kanbanActive: boolean;
  readonly running: {
    readonly loopStopped: boolean;
    readonly paused: boolean;
    readonly plannerStalled: boolean;
    readonly allHeld: boolean;
    readonly merge: { readonly state: string } | null;
    readonly uncheckedCards?: ReadonlyArray<string>;
    readonly uncheckedOutcomes?: ReadonlyArray<string>;
    readonly goalCheck?: object | null;
  } | null;
  readonly cards: ReadonlyArray<{
    readonly id: string;
    readonly status: string;
    readonly dependsOn?: ReadonlyArray<string>;
    readonly held: boolean;
    readonly awaitingApproval: boolean;
    readonly failures: number;
    readonly notBefore: number | null;
    readonly stop: object | null;
    readonly commitSha: string | null;
  }>;
  readonly decisions: ReadonlyArray<{ readonly request: string }>;
  readonly approvals: ReadonlyArray<{ readonly id: string }>;
  /** The Goal's Overlay status (null without one) and how many page, rule and ADR entries it has. */
  readonly overlay: { readonly status: string | null; readonly specEntries: number };
}

/** Merge states after which the Goal no longer waits on its board. */
const settledMerges: ReadonlyArray<string> = [
  "Merged",
  "ManualMerge",
  "PullRequestCreated",
  "PullRequestFailed",
  "PullRequestUncertain",
];

/** A not-started card the loop may start once any timer ends: unheld, approved, deps done. */
const canRunWhenDue = (snapshot: WaitSnapshot, card: WaitSnapshot["cards"][number]) =>
  (card.status === "ready" || card.status === "backlog") &&
  !card.held &&
  !card.awaitingApproval &&
  (card.dependsOn ?? []).every((id) =>
    snapshot.cards.some((other) => other.id === id && other.status === "done"),
  );

/** A running board that cannot move without a person: nothing runs or can run, a card blocked. */
const isBlocked = (snapshot: WaitSnapshot) => {
  const working = snapshot.cards.some(
    ({ status }) => status === "in_progress" || status === "verify",
  );
  const assignable = snapshot.cards.some(
    (card) => card.notBefore === null && canRunWhenDue(snapshot, card),
  );
  // Only a card the loop will start once its timer ends keeps the board from being blocked.
  const delayed = snapshot.cards.some(
    (card) => card.notBefore !== null && canRunWhenDue(snapshot, card),
  );
  const blocked = snapshot.cards.some(({ status }) => status === "blocked");
  return snapshot.kanbanActive && !working && !assignable && !delayed && blocked;
};

/** The first 깨움 사유 the snapshot holds, in priority order, or null. */
export const wakeReason = (snapshot: WaitSnapshot): WakeReason | null => {
  const running = snapshot.running;
  const holds: Record<WakeReason, boolean> = {
    decision: snapshot.decisions.length > 0,
    approval:
      snapshot.approvals.length > 0 ||
      snapshot.cards.some(({ awaitingApproval }) => awaitingApproval) ||
      (snapshot.overlay.status === "draft" && snapshot.overlay.specEntries > 0),
    all_held: running?.allHeld ?? false,
    loop_stopped: running?.loopStopped ?? false,
    planner_stalled: running?.plannerStalled ?? false,
    blocked: isBlocked(snapshot),
    staged:
      snapshot.stageOnly &&
      snapshot.plan?.status === "ready" &&
      !snapshot.kanbanActive &&
      running === null,
    merged:
      running?.merge !== null &&
      running?.merge !== undefined &&
      settledMerges.includes(running.merge.state),
    completed:
      snapshot.goal?.status === "completed" ||
      snapshot.goal?.status === "failed" ||
      snapshot.plan?.status === "completed",
    closed: snapshot.plan?.status === "closed",
  };
  return wakeReasons.find((reason) => holds[reason]) ?? null;
};

/** What a waiter compares to see that the board changed. */
export const boardFingerprint = (snapshot: WaitSnapshot): string =>
  JSON.stringify({
    plan: snapshot.plan === null ? null : [snapshot.plan.version, snapshot.plan.status],
    goal: snapshot.goal?.status ?? null,
    kanbanActive: snapshot.kanbanActive,
    stageOnly: snapshot.stageOnly,
    cards: snapshot.cards.map((card) => [
      card.id,
      card.status,
      card.held,
      card.awaitingApproval,
      card.failures,
      card.notBefore,
      card.stop,
      card.commitSha,
    ]),
    decisions: snapshot.decisions.map(({ request }) => request),
    approvals: snapshot.approvals.map(({ id }) => id),
    overlay: snapshot.overlay.status,
    running:
      snapshot.running === null
        ? null
        : [
            snapshot.running.loopStopped,
            snapshot.running.paused,
            snapshot.running.plannerStalled,
            snapshot.running.allHeld,
            snapshot.running.merge,
            snapshot.running.uncheckedCards ?? [],
            snapshot.running.uncheckedOutcomes ?? [],
            snapshot.running.goalCheck ?? null,
          ],
  });

/** The session topics whose change may move the board. */
const boardTopics: ReadonlyArray<string> = ["all", "run-state", "relayed-approvals"];

/** A frame that asks for a fresh read: the subscription's start, or a board-moving change. */
const readsAgain = (frame: AppEventFrame) =>
  frame.event === "ready" || (frame.event === "changed" && boardTopics.includes(frame.data.topic));

export interface WaitAnswer<S> {
  readonly reason: WakeReason | "changed" | "timeout";
  readonly timedOut: boolean;
  readonly snapshot: S;
}

/**
 * Waits on the conversation's events until the board holds a 깨움 사유 (or, with
 * `waitForChange`, until its fingerprint moves), or `timeoutMs` passes. The stream must start with
 * its `ready` frame (AppEvents does): the first read happens then, so no change is lost between
 * reading and subscribing. The stream ends with the wait, on answer, timeout or interruption.
 */
export const waitForBoard = Effect.fnUntraced(function* <S extends WaitSnapshot, E, R>(options: {
  readonly events: Effect.Effect<Stream.Stream<AppEventFrame>>;
  readonly read: Effect.Effect<S, E, R>;
  readonly timeoutMs: number;
  readonly waitForChange: boolean;
}) {
  const baseline = yield* Ref.make(Option.none<string>());
  const settle = (snapshot: S) =>
    Ref.modify(baseline, (seen): [Option.Option<WaitAnswer<S>>, Option.Option<string>] => {
      const fingerprint = boardFingerprint(snapshot);
      const reason = wakeReason(snapshot);
      const changed = Option.match(seen, {
        onNone: () => false,
        onSome: (first) => first !== fingerprint,
      });
      const answer: Option.Option<WaitAnswer<S>> = options.waitForChange
        ? changed
          ? Option.some({ reason: reason ?? "changed", timedOut: false, snapshot })
          : Option.none()
        : reason === null
          ? Option.none()
          : Option.some({ reason, timedOut: false, snapshot });
      return [answer, Option.orElse(seen, () => Option.some(fingerprint))];
    });
  const events = yield* options.events;
  const found = yield* events.pipe(
    Stream.filter(readsAgain),
    Stream.mapEffect(() => Effect.flatMap(options.read, settle)),
    Stream.filter(Option.isSome),
    Stream.runHead,
    Effect.map(Option.flatten),
    Effect.timeoutOption(Duration.millis(options.timeoutMs)),
    Effect.map(Option.flatten),
  );
  return yield* Option.match(found, {
    onSome: (answer) => Effect.succeed(answer),
    onNone: () =>
      Effect.map(options.read, (snapshot): WaitAnswer<S> => ({
        reason: "timeout",
        timedOut: true,
        snapshot,
      })),
  });
});
