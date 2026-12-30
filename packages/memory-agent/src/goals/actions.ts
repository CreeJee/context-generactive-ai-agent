import { Data, Function as EffectFunction, Match, Predicate, Schema } from "effect";
import {
  GoalEvent,
  goalTransitionStateOf,
  goalTransitions,
  standingOf,
  type Transition,
} from "./goal-transitions.ts";
import type { GoalActionDecision, GoalActionReason, GoalActions } from "./contracts.ts";
import type { GoalAction, GoalPhaseMove, GoalState } from "./goal-state.ts";

export { GoalActionDecision, GoalActionReason, GoalActions } from "./contracts.ts";

export type GoalActionRequest = Data.TaggedEnum<{
  move: { readonly move: GoalPhaseMove };
  control: { readonly action: GoalAction };
}>;
export const GoalActionRequest = Data.taggedEnum<GoalActionRequest>();

export interface GoalActionContext {
  readonly running?: boolean;
}

/** Shared by snapshots and serialized mutations against the latest durable state. */
const isActionRequest = Predicate.or(
  GoalActionRequest.$is("move"),
  GoalActionRequest.$is("control"),
);
export const evaluateGoalAction: {
  (request: GoalActionRequest): (state: GoalState) => GoalActionDecision;
  (
    request: GoalActionRequest,
    context: GoalActionContext,
  ): (state: GoalState) => GoalActionDecision;
  (state: GoalState, request: GoalActionRequest): GoalActionDecision;
  (state: GoalState, request: GoalActionRequest, context: GoalActionContext): GoalActionDecision;
} = EffectFunction.dual((args) => !isActionRequest(args[0]), evaluateGoalActionBody);
function evaluateGoalActionBody(
  state: GoalState,
  request: GoalActionRequest,
  context: GoalActionContext = {},
): GoalActionDecision {
  if (
    context.running === true &&
    (GoalActionRequest.$is("move")(request) || request.action === "resume")
  )
    return { allowed: false, reason: "run_in_progress" };
  const transitionState = goalTransitionStateOf(standingOf(state));
  const decided = (transition: Transition<GoalActionReason>): GoalActionDecision =>
    transition._tag === "Refused"
      ? { allowed: false, reason: transition.reason }
      : { allowed: true };
  return GoalActionRequest.$match(request, {
    move: ({ move }): GoalActionDecision => {
      if (move !== "run")
        return decided(
          goalTransitions.Navigated(transitionState, GoalEvent.Navigated({ to: move })),
        );
      const approved = decided(
        goalTransitions.ExecutionApproved(transitionState, GoalEvent.ExecutionApproved()),
      );
      return approved.allowed
        ? { allowed: true, intent: state.plan?.status === "executing" ? "continue" : "start" }
        : approved;
    },
    control: ({ action }): GoalActionDecision =>
      decided(
        Match.value(action).pipe(
          Match.when("pause", () =>
            goalTransitions.GoalPaused(transitionState, GoalEvent.GoalPaused()),
          ),
          Match.when("resume", () =>
            goalTransitions.GoalResumed(transitionState, GoalEvent.GoalResumed()),
          ),
          Match.when("stop", () =>
            goalTransitions.GoalStopped(transitionState, GoalEvent.GoalStopped()),
          ),
          Match.exhaustive,
        ),
      ),
  });
}

const isStateInput = Schema.is(Schema.Struct({ phase: Schema.String }));
export const goalActions: {
  (): (state: GoalState) => GoalActions;
  (context: GoalActionContext): (state: GoalState) => GoalActions;
  (state: GoalState): GoalActions;
  (state: GoalState, context: GoalActionContext): GoalActions;
} = EffectFunction.dual((args) => isStateInput(args[0]), goalActionsBody);
function goalActionsBody(state: GoalState, context: GoalActionContext = {}): GoalActions {
  const move = (value: GoalPhaseMove) =>
    evaluateGoalAction(state, GoalActionRequest.move({ move: value }), context);
  const control = (value: GoalAction) =>
    evaluateGoalAction(state, GoalActionRequest.control({ action: value }), context);
  return {
    moves: { chat: move("chat"), goal: move("goal"), run: move("run") },
    controls: { pause: control("pause"), resume: control("resume"), stop: control("stop") },
  };
}
