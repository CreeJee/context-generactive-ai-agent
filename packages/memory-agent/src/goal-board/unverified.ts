import { HashMap, Ref } from "effect";
import type { VerdictFailure } from "./goal-task-failure-reasons.ts";

/** A verification that ended without a result: the Goal it belongs to and why it has none. */
interface Unverified {
  readonly goalInstanceId: string;
  readonly failure: VerdictFailure;
}

/** Remove only the selected items so the next board pass retries their verification. */
export const clearUnverifiedForRetry = <Verification extends Unverified>(request: {
  readonly unverified: Ref.Ref<HashMap.HashMap<string, Verification>>;
  readonly goalInstanceId: string;
  readonly shouldRerun: (failure: VerdictFailure) => boolean;
}) =>
  Ref.modify(request.unverified, (found) => {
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
