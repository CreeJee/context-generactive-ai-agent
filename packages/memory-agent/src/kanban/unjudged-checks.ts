import { HashMap, Ref } from "effect";
import type { VerdictFailure } from "./failures.ts";

/** A check that ended without a verdict: the Goal it belongs to and why it has none. */
interface UnjudgedCheck {
  readonly goalInstanceId: string;
  readonly failure: VerdictFailure;
}

/**
 * Forgets the Goal's unjudged checks that `shouldRerun` picks, so the board's next look runs them
 * again. How many it forgot, and how many of the Goal's it left.
 */
export const forgetUnjudgedChecks = <Check extends UnjudgedCheck>(request: {
  readonly unjudged: Ref.Ref<HashMap.HashMap<string, Check>>;
  readonly goalInstanceId: string;
  readonly shouldRerun: (failure: VerdictFailure) => boolean;
}) =>
  Ref.modify(request.unjudged, (found) => {
    const ofGoal = HashMap.filter(
      found,
      (check) => check.goalInstanceId === request.goalInstanceId,
    );
    const picked = HashMap.filter(ofGoal, (check) => request.shouldRerun(check.failure));
    return [
      { rechecked: HashMap.size(picked), left: HashMap.size(ofGoal) - HashMap.size(picked) },
      HashMap.removeMany(found, HashMap.keys(picked)),
    ] as const;
  });
