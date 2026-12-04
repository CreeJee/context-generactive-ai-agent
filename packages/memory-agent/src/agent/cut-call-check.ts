import { Effect } from "effect";
import { type CutCall, CutCallCheck } from "../loop/store.ts";

/** Checks nothing: the cut call is told as unknown. */
export const uncheckedCutCall = (_call: CutCall) => Effect.succeed(CutCallCheck.NotChecked());
