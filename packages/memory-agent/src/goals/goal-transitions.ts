import { Data, Function as EffectFunction, Match, Option, Result } from "effect";
import type {
  GoalArtifact,
  PlanArtifact,
  VerificationStatus,
  GoalPhaseMove,
  GoalPhase,
  GoalState,
} from "./goal-state.ts";

/** The parts of a Goal its transitions read. */
export interface GoalStanding {
  readonly status: GoalArtifact["status"];
  /** Its recorded verification passed. */
  readonly passed: boolean;
  /** Its recorded verification passed with evidence. */
  readonly proven: boolean;
}

/** The parts of a Plan its transitions read. */
export interface PlanStanding {
  readonly status: PlanArtifact["status"];
  /** It was made for the Goal's current version. */
  readonly current: boolean;
  /** Every Goal task is done. */
  readonly done: boolean;
  /** Every Goal task is done with evidence. */
  readonly proven: boolean;
  readonly verification: VerificationStatus;
  /** Its verification has evidence. */
  readonly evidence: boolean;
  readonly recoveryPhase: "goal" | "plan" | null;
}

/** What decides a session's Goal transitions: its phase, its Goal and its Plan. */
export interface Standing {
  readonly phase: GoalPhase;
  readonly goal: GoalStanding | null;
  readonly plan: PlanStanding | null;
}

/** Whether every Goal task is done, and done with evidence. */
export const progressOfGoalTasks = (goalTasks: PlanArtifact["goalTasks"]) => ({
  done: goalTasks.every((goalTask) => goalTask.status === "done"),
  proven: goalTasks.every((goalTask) => goalTask.status === "done" && goalTask.evidence.length > 0),
});

export const standingOf = (state: GoalState): Standing => ({
  phase: state.phase,
  goal:
    state.goal === null
      ? null
      : {
          status: state.goal.status,
          passed: state.goal.verification.status === "passed",
          proven:
            state.goal.verification.status === "passed" &&
            state.goal.verification.evidence.length > 0,
        },
  plan:
    state.plan === null
      ? null
      : {
          status: state.plan.status,
          current: state.goal?.version === state.plan.goalVersion,
          ...progressOfGoalTasks(state.plan.goalTasks),
          verification: state.plan.verification.status,
          evidence: state.plan.verification.evidence.length > 0,
          recoveryPhase: state.plan.verification.recoveryPhase,
        },
});

/**
 * Where a session's Goal stands, read from its Goal and Plan. The phase rides along: a screen the
 * user opened, or the progress position `reconciledPhase` corrects before a run.
 */
export type GoalTransitionState = Data.TaggedEnum<{
  /** No Goal. A Plan written before any Goal waits for one. */
  NoGoal: { readonly standing: Standing };
  /** A draft or active Goal with no Plan to run: none, a draft, one to approve, or an earlier version's finished one. */
  Planning: { readonly standing: Standing };
  /** An active Goal whose executing Plan was made for it. */
  Running: { readonly standing: Standing };
  /** An executing Plan made for an earlier version of the Goal. A Goal board reclassifies its Goal tasks. */
  GoalChanged: { readonly standing: Standing };
  Paused: { readonly standing: Standing };
  /** Verification found an external block, or the user stopped the Plan before reopening the Goal. */
  Blocked: { readonly standing: Standing };
  /** The Goal failed or the user stopped it. */
  Stopped: { readonly standing: Standing };
  /** The Plan ended without completing the Goal. */
  Closed: { readonly standing: Standing };
  Completed: { readonly standing: Standing };
}>;
export const GoalTransitionState = Data.taggedEnum<GoalTransitionState>();

/** A stored Goal and Plan no transition makes. `repair` turns each into a state. */
export type GoalStateConflict = Data.TaggedEnum<{
  /** R1: the Goal and its Plan finished, yet the phase stays running. */
  GoalCompletedPhaseOpen: { readonly standing: Standing };
  /** R2: the Plan finished for the current Goal version, yet the Goal stays open. */
  PlanCompletedGoalOpen: { readonly standing: Standing };
  /** A draft Goal whose Plan executes for that very version. */
  Unknown: { readonly standing: Standing };
}>;
export const GoalStateConflict = Data.taggedEnum<GoalStateConflict>();

/** The state `standing` is in, or the conflict it shows. */
export const decodeGoalState = (
  standing: Standing,
): Result.Result<GoalTransitionState, GoalStateConflict> => {
  const { goal, plan } = standing;
  const state = (make: (fields: { readonly standing: Standing }) => GoalTransitionState) =>
    Result.succeed(make({ standing }));
  const conflict = (make: (fields: { readonly standing: Standing }) => GoalStateConflict) =>
    Result.fail(make({ standing }));
  if (goal === null) return state(GoalTransitionState.NoGoal);
  const current = plan?.current === true;
  return Match.value(goal.status).pipe(
    Match.withReturnType<Result.Result<GoalTransitionState, GoalStateConflict>>(),
    Match.when("failed", () => state(GoalTransitionState.Stopped)),
    Match.when("completed", () =>
      standing.phase === "running" &&
      (plan === null || plan.status === "completed" || plan.status === "closed")
        ? conflict(GoalStateConflict.GoalCompletedPhaseOpen)
        : state(GoalTransitionState.Completed),
    ),
    Match.when("paused", () =>
      plan?.status === "closed"
        ? state(GoalTransitionState.Closed)
        : plan?.status === "completed" && current
          ? conflict(GoalStateConflict.PlanCompletedGoalOpen)
          : state(GoalTransitionState.Paused),
    ),
    Match.whenOr("draft", "active", (status) => {
      if (plan === null) return state(GoalTransitionState.Planning);
      return Match.value(plan.status).pipe(
        Match.withReturnType<Result.Result<GoalTransitionState, GoalStateConflict>>(),
        Match.whenOr("draft", "ready", () => state(GoalTransitionState.Planning)),
        Match.when("executing", () => {
          if (!current) return state(GoalTransitionState.GoalChanged);
          if (status === "active") return state(GoalTransitionState.Running);
          return conflict(GoalStateConflict.Unknown);
        }),
        Match.when("blocked", () => state(GoalTransitionState.Blocked)),
        Match.when("closed", () => state(GoalTransitionState.Closed)),
        Match.when("completed", () => {
          if (current && status === "active") {
            return conflict(GoalStateConflict.PlanCompletedGoalOpen);
          }
          return state(GoalTransitionState.Planning);
        }),
        Match.exhaustive,
      );
    }),
    Match.exhaustive,
  );
};

/** The state a conflict is repaired to; the session's automatic runs stop with it. */
export const repair = (conflict: GoalStateConflict): GoalTransitionState =>
  Match.valueTags(conflict, {
    GoalCompletedPhaseOpen: ({ standing }) =>
      GoalTransitionState.Completed({ standing: { ...standing, phase: "completed" } }),
    // The board judges the expected results again and completes the Goal once they are met.
    PlanCompletedGoalOpen: ({ standing }) => {
      const repaired: Standing = {
        ...standing,
        phase: "running",
        plan: standing.plan === null ? null : { ...standing.plan, status: "executing" },
      };
      return standing.goal?.status === "paused"
        ? GoalTransitionState.Paused({ standing: repaired })
        : GoalTransitionState.Running({ standing: repaired });
    },
    // The user approves the Plan again once the Goal is active.
    Unknown: ({ standing }) =>
      GoalTransitionState.Planning({
        standing: {
          ...standing,
          phase: "planning",
          plan: Option.fromNullishOr(standing.plan).pipe(
            Option.map((plan) => ({ ...plan, status: "ready" as const })),
            Option.getOrNull,
          ),
        },
      }),
  });

/** The state of `standing`, with a conflict repaired. */
export const goalTransitionStateOf = (standing: Standing): GoalTransitionState =>
  Result.match(decodeGoalState(standing), { onSuccess: (state) => state, onFailure: repair });

/**
 * Running stays only while an executing, stopped or finished Plan for the current Goal is there.
 * On an active Goal board (`boardRunning`) it also stays while the board sorts its Goal tasks again for a
 * changed Goal, its Plan still made for the earlier version.
 */
export const reconciledPhase = ({
  phase,
  goal,
  plan,
  boardRunning,
}: Standing & { readonly boardRunning: boolean }): GoalPhase => {
  if (phase !== "running") return phase;
  if (
    goal !== null &&
    plan !== null &&
    (plan.current || boardRunning) &&
    (plan.status === "executing" || plan.status === "completed" || plan.status === "blocked")
  ) {
    return phase;
  }
  return "planning";
};

/** Something a session's user, model or owner does to its Goal. */
export type GoalEvent = Data.TaggedEnum<{
  /** The user works in plain chat, or plans the Goal. Running is `ExecutionApproved`. */
  Navigated: { readonly to: Exclude<GoalPhaseMove, "run"> };
  /** The user approves the Plan, or continues an executing one. */
  ExecutionApproved: {};
  GoalPaused: {};
  GoalResumed: {};
  GoalStopped: {};
  /** A new version of the Goal; `boardRunning` when an active board runs it. */
  GoalEdited: { readonly status: "draft" | "active"; readonly boardRunning: boolean };
  /** A new version of the Plan, its Goal tasks not started. */
  PlanEdited: {
    readonly status: "draft" | "ready";
    readonly done: boolean;
    readonly proven: boolean;
  };
  PlanClosed: {};
  NewGoalRequested: {};
  NewGoalStarted: { readonly status: "draft" | "active" };
  /** A board change; `closes` when it ends the Plan. The Goal task fields describe the changed Goal tasks. */
  BoardEdited: { readonly closes: boolean; readonly done: boolean; readonly proven: boolean };
  /** The verifier judged every expected result of the Goal met and the owner delivered its work. */
  ExpectedResultsMet: {};
  /** A Goal board sorted its Goal tasks for the Goal's current version; its Plan now follows it. */
  GoalTasksReclassified: {};
}>;
export const GoalEvent = Data.taggedEnum<GoalEvent>();

/** Why each event can be refused. */
export interface GoalRefusals {
  readonly Navigated: never;
  readonly ExecutionApproved: "plan_outdated" | "plan_not_ready" | "goal_terminal";
  readonly GoalPaused: "goal_missing" | "goal_terminal" | "goal_not_active";
  readonly GoalResumed: "goal_missing" | "goal_terminal" | "goal_not_paused";
  readonly GoalStopped: "goal_missing" | "goal_terminal";
  readonly GoalEdited: never;
  readonly PlanEdited: never;
  readonly PlanClosed: "plan_missing" | "plan_closed";
  readonly NewGoalRequested: "goal_missing" | "phase_not_authorized";
  readonly NewGoalStarted: "goal_missing" | "phase_not_authorized";
  readonly BoardEdited: "plan_missing";
  readonly ExpectedResultsMet:
    | "goal_missing"
    | "goal_terminal"
    | "goal_not_active"
    | "plan_not_executing"
    | "goal_tasks_incomplete";
  readonly GoalTasksReclassified:
    | "goal_missing"
    | "goal_terminal"
    | "goal_not_active"
    | "plan_not_executing"
    | "plan_current";
}
export type GoalRefusal = GoalRefusals[keyof GoalRefusals];

/** An event's result: the standing it moves to, or why it was refused. */
export type Transition<Reason> = Moved | ([Reason] extends [never] ? never : Refused<Reason>);
interface Moved {
  readonly _tag: "Moved";
  readonly standing: Standing;
}
interface Refused<Reason> {
  readonly _tag: "Refused";
  readonly reason: Reason;
}

const moved = (standing: Standing): Moved => ({ _tag: "Moved", standing });
const refused = <const Reason extends string>(reason: Reason): Refused<Reason> => ({
  _tag: "Refused",
  reason,
});
const terminal = () => refused("goal_terminal");

type Event<Tag extends GoalEvent["_tag"]> = Extract<GoalEvent, { readonly _tag: Tag }>;
type GoalTransitions = {
  readonly [Tag in GoalEvent["_tag"]]: (
    state: GoalTransitionState,
    event: Event<Tag>,
  ) => Transition<GoalRefusals[Tag]>;
};

const approve = ({ standing }: { readonly standing: Standing }) => {
  const { goal, plan } = standing;
  if (goal !== null && plan !== null && !plan.current) return refused("plan_outdated");
  if (goal === null || plan === null || (plan.status !== "ready" && plan.status !== "executing"))
    return refused("plan_not_ready");
  return moved({
    phase: "running",
    goal: goal.status === "draft" ? { ...goal, status: "active" } : goal,
    plan: plan.status === "ready" ? { ...plan, status: "executing" } : plan,
  });
};

const withGoal =
  (next: (standing: Standing, goal: GoalStanding) => Moved) =>
  ({ standing }: { readonly standing: Standing }): Transition<"goal_missing"> =>
    standing.goal === null ? refused("goal_missing") : next(standing, standing.goal);

const pause = withGoal((standing, goal) =>
  moved({ ...standing, goal: { ...goal, status: "paused" } }),
);
const phaseAfterLeavingRun = (phase: GoalPhase): GoalPhase => {
  if (phase === "running") return "planning";
  return phase;
};

const phaseAfterGoalEdit = (phase: GoalPhase, boardRunning: boolean): GoalPhase => {
  if ((phase === "running" && !boardRunning) || phase === "completed") return "planning";
  return phase;
};

const resume = withGoal((standing, goal) => {
  const phase: GoalPhase = Option.fromNullishOr(standing.plan).pipe(
    Option.filter((plan) => plan.status === "executing"),
    Option.match({
      onNone: () => "planning",
      onSome: () => "running",
    }),
  );
  return moved({
    ...standing,
    phase,
    goal: { ...goal, status: "active" },
  });
});
const stop = withGoal((standing, goal) =>
  moved({
    ...standing,
    goal: { ...goal, status: "failed" },
    plan:
      standing.plan?.status === "executing"
        ? { ...standing.plan, status: "blocked" }
        : standing.plan,
  }),
);

/** A new Goal version; a Goal board keeps executing and reclassifies its Goal tasks. */
const editGoal =
  ({ status, boardRunning }: Event<"GoalEdited">) =>
  ({ standing }: { readonly standing: Standing }) =>
    moved({
      phase: phaseAfterGoalEdit(standing.phase, boardRunning),
      goal: { status, passed: false, proven: false },
      plan: Option.fromNullishOr(standing.plan).pipe(
        Option.map((plan) => ({ ...plan, current: false })),
        Option.getOrNull,
      ),
    });

const editPlan =
  ({ status, done, proven }: Event<"PlanEdited">) =>
  ({ standing }: { readonly standing: Standing }) =>
    moved({
      phase: phaseAfterLeavingRun(standing.phase),
      goal: standing.goal,
      plan: {
        status,
        current: standing.goal !== null,
        done,
        proven,
        verification: "not_run",
        evidence: false,
        recoveryPhase: null,
      },
    });

const close = ({ standing }: { readonly standing: Standing }) => {
  const { plan } = standing;
  if (plan === null) return refused("plan_missing");
  if (plan.status === "completed" || plan.status === "closed") return refused("plan_closed");
  return moved({
    ...standing,
    phase: phaseAfterLeavingRun(standing.phase),
    plan: { ...plan, status: "closed" },
  });
};

/** A new Goal starts while planning one, or once the current Goal completed. */
const newGoal =
  (status: "draft" | "active" | null) =>
  ({ standing }: { readonly standing: Standing }): Transition<GoalRefusals["NewGoalStarted"]> => {
    const { phase, goal, plan } = standing;
    const started = () => {
      if (status === null) return moved(standing);
      return moved({
        phase: "planning",
        goal: { status, passed: false, proven: false },
        plan: null,
      });
    };
    if (phase === "planning") {
      if (goal === null) return refused("goal_missing");
      return started();
    }
    const closed = goal?.status === "completed" && goal.passed;
    if (
      closed &&
      phase === "completed" &&
      plan?.status === "completed" &&
      plan.verification === "passed"
    )
      return started();
    return refused("phase_not_authorized");
  };

const editBoard =
  ({ closes, done, proven }: Event<"BoardEdited">) =>
  ({ standing }: { readonly standing: Standing }) => {
    const { plan } = standing;
    if (plan === null) return refused("plan_missing");
    if (closes) {
      return moved({
        ...standing,
        phase: phaseAfterLeavingRun(standing.phase),
        plan: { ...plan, status: "closed", done, proven },
      });
    }
    return moved({
      ...standing,
      plan: { ...plan, done, proven },
    });
  };

/**
 * The executing Plan made for an earlier version of an active Goal follows the current one, its
 * Goal tasks sorted again. A draft Goal's board waits for the Goal to become active.
 */
const reclassify = ({ standing }: { readonly standing: Standing }) =>
  standing.goal?.status !== "active" || standing.plan === null
    ? refused("goal_not_active")
    : moved({ ...standing, plan: { ...standing.plan, current: true } });

/** The Goal and its Plan complete together; only the expected result verdicts complete them. */
const meet = ({ standing }: { readonly standing: Standing }) =>
  standing.plan === null
    ? refused("plan_not_executing")
    : !standing.plan.done
      ? refused("goal_tasks_incomplete")
      : moved({
          phase: "completed",
          goal: { status: "completed", passed: true, proven: true },
          plan: {
            ...standing.plan,
            status: "completed",
            verification: "passed",
            evidence: true,
            recoveryPhase: null,
          },
        });

/** Every event in every state. A state that is missing from an event is a type error. */
export const goalTransitions: GoalTransitions = {
  Navigated: (state, { to }) => {
    const navigate = ({ standing }: { readonly standing: Standing }) => {
      if (to === "chat") return moved({ ...standing, phase: "chat" });
      return moved({ ...standing, phase: "planning" });
    };
    return Match.valueTags(state, {
      NoGoal: navigate,
      Planning: navigate,
      Running: navigate,
      GoalChanged: navigate,
      Paused: navigate,
      Blocked: navigate,
      Stopped: navigate,
      Closed: navigate,
      Completed: navigate,
    });
  },
  ExecutionApproved: (state) =>
    Match.valueTags(state, {
      NoGoal: approve,
      Planning: approve,
      Running: approve,
      GoalChanged: approve,
      Paused: approve,
      Blocked: approve,
      Closed: approve,
      Stopped: terminal,
      Completed: terminal,
    }),
  GoalPaused: (state) =>
    Match.valueTags(state, {
      NoGoal: () => refused("goal_missing"),
      Planning: pause,
      Running: pause,
      GoalChanged: pause,
      Blocked: pause,
      Closed: pause,
      Paused: () => refused("goal_not_active"),
      Stopped: terminal,
      Completed: terminal,
    }),
  GoalResumed: (state) =>
    Match.valueTags(state, {
      NoGoal: () => refused("goal_missing"),
      Paused: resume,
      Planning: () => refused("goal_not_paused"),
      Running: () => refused("goal_not_paused"),
      GoalChanged: () => refused("goal_not_paused"),
      Blocked: () => refused("goal_not_paused"),
      Closed: () => refused("goal_not_paused"),
      Stopped: terminal,
      Completed: terminal,
    }),
  GoalStopped: (state) =>
    Match.valueTags(state, {
      NoGoal: () => refused("goal_missing"),
      Planning: stop,
      Running: stop,
      GoalChanged: stop,
      Paused: stop,
      Blocked: stop,
      Closed: stop,
      Stopped: terminal,
      Completed: terminal,
    }),
  GoalEdited: (state, event) =>
    Match.valueTags(state, {
      NoGoal: editGoal(event),
      Planning: editGoal(event),
      Running: editGoal(event),
      GoalChanged: editGoal(event),
      Paused: editGoal(event),
      Blocked: editGoal(event),
      Stopped: editGoal(event),
      Closed: editGoal(event),
      Completed: editGoal(event),
    }),
  PlanEdited: (state, event) =>
    Match.valueTags(state, {
      NoGoal: editPlan(event),
      Planning: editPlan(event),
      Running: editPlan(event),
      GoalChanged: editPlan(event),
      Paused: editPlan(event),
      Blocked: editPlan(event),
      Stopped: editPlan(event),
      Closed: editPlan(event),
      Completed: editPlan(event),
    }),
  PlanClosed: (state) =>
    Match.valueTags(state, {
      NoGoal: close,
      Planning: close,
      Running: close,
      GoalChanged: close,
      Paused: close,
      Blocked: close,
      Stopped: close,
      Closed: close,
      Completed: close,
    }),
  NewGoalRequested: (state) =>
    Match.valueTags(state, {
      NoGoal: newGoal(null),
      Planning: newGoal(null),
      Running: newGoal(null),
      GoalChanged: newGoal(null),
      Paused: newGoal(null),
      Blocked: newGoal(null),
      Stopped: newGoal(null),
      Closed: newGoal(null),
      Completed: newGoal(null),
    }),
  NewGoalStarted: (state, { status }) =>
    Match.valueTags(state, {
      NoGoal: newGoal(status),
      Planning: newGoal(status),
      Running: newGoal(status),
      GoalChanged: newGoal(status),
      Paused: newGoal(status),
      Blocked: newGoal(status),
      Stopped: newGoal(status),
      Closed: newGoal(status),
      Completed: newGoal(status),
    }),
  BoardEdited: (state, event) =>
    Match.valueTags(state, {
      NoGoal: editBoard(event),
      Planning: editBoard(event),
      Running: editBoard(event),
      GoalChanged: editBoard(event),
      Paused: editBoard(event),
      Blocked: editBoard(event),
      Stopped: editBoard(event),
      Closed: editBoard(event),
      Completed: editBoard(event),
    }),
  ExpectedResultsMet: (state) =>
    Match.valueTags(state, {
      NoGoal: () => refused("goal_missing"),
      Running: meet,
      GoalChanged: meet,
      Planning: () => refused("plan_not_executing"),
      Blocked: () => refused("plan_not_executing"),
      Closed: () => refused("plan_not_executing"),
      Paused: () => refused("goal_not_active"),
      Stopped: terminal,
      Completed: terminal,
    }),
  GoalTasksReclassified: (state) =>
    Match.valueTags(state, {
      NoGoal: () => refused("goal_missing"),
      GoalChanged: reclassify,
      Running: () => refused("plan_current"),
      Planning: () => refused("plan_not_executing"),
      Blocked: () => refused("plan_not_executing"),
      Closed: () => refused("plan_not_executing"),
      Paused: () => refused("goal_not_active"),
      Stopped: terminal,
      Completed: terminal,
    }),
};

/** `event` in `state`, whichever event it is. */
export const transition: {
  (event: GoalEvent): (state: GoalTransitionState) => Transition<GoalRefusal>;
  (state: GoalTransitionState, event: GoalEvent): Transition<GoalRefusal>;
} = EffectFunction.dual(
  2,
  (state: GoalTransitionState, event: GoalEvent): Transition<GoalRefusal> =>
    Match.valueTags(event, {
      Navigated: (value) => goalTransitions.Navigated(state, value),
      ExecutionApproved: (value) => goalTransitions.ExecutionApproved(state, value),
      GoalPaused: (value) => goalTransitions.GoalPaused(state, value),
      GoalResumed: (value) => goalTransitions.GoalResumed(state, value),
      GoalStopped: (value) => goalTransitions.GoalStopped(state, value),
      GoalEdited: (value) => goalTransitions.GoalEdited(state, value),
      PlanEdited: (value) => goalTransitions.PlanEdited(state, value),
      PlanClosed: (value) => goalTransitions.PlanClosed(state, value),
      NewGoalRequested: (value) => goalTransitions.NewGoalRequested(state, value),
      NewGoalStarted: (value) => goalTransitions.NewGoalStarted(state, value),
      BoardEdited: (value) => goalTransitions.BoardEdited(state, value),
      ExpectedResultsMet: (value) => goalTransitions.ExpectedResultsMet(state, value),
      GoalTasksReclassified: (value) => goalTransitions.GoalTasksReclassified(state, value),
    }),
);
