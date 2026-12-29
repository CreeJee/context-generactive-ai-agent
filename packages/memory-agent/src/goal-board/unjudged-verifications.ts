import { HashMap, Ref } from "effect";
import type { VerdictFailure } from "./goal-task-failure-reasons.ts";

/** A verification that ended without a verdict: the Goal it belongs to and why it has none. */
interface UnjudgedVerification {
  readonly goalInstanceId: string;
  readonly failure: VerdictFailure;
}

/**
 * Forgets the Goal's unjudged verifications that `shouldRerun` picks, so the board's next look runs
 * them again. How many it forgot, and how many of the Goal's it left.
 */
export const forgetUnjudgedVerifications = <Verification extends UnjudgedVerification>(request: {
  readonly unjudged: Ref.Ref<HashMap.HashMap<string, Verification>>;
  readonly goalInstanceId: string;
  readonly shouldRerun: (failure: VerdictFailure) => boolean;
}) =>
  Ref.modify(request.unjudged, (found) => {
    const ofGoal = HashMap.filter(
      found,
      (verification) => verification.goalInstanceId === request.goalInstanceId,
    );
    const picked = HashMap.filter(ofGoal, ({ failure }) => request.shouldRerun(failure));
    return [
      { rerun: HashMap.size(picked), left: HashMap.size(ofGoal) - HashMap.size(picked) },
      HashMap.removeMany(found, HashMap.keys(picked)),
    ] as const;
  });
