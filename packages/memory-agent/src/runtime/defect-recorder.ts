import { Cause, Context, Effect } from "effect";

/** A defect an owner recorded instead of letting it end the process. */
export interface DefectEvent<E = Cause.UnknownError["cause"]> {
  /** What the owner was doing, as its log message names it. */
  readonly message: string;
  readonly annotations: Readonly<Record<string, string>>;
  readonly cause: Cause.Cause<E>;
}

/** A defect this process recorded lately, by its fingerprint; never its message or stack. */
export interface RecentDefect {
  readonly tag: string;
  readonly location: string;
  readonly count: number;
  /** Epoch milliseconds of the latest one. */
  readonly lastAt: number;
}

/**
 * Where `logDefect` hands every defect it logs. Nothing is sent until the engine provides the Discord
 * reporter (`problem-reports/defect-reports.ts`); tests and the import worker keep the default. `recent`
 * feeds the evidence bundle of a user's report.
 */
export const DefectRecorder = Context.Reference<{
  readonly report: <E>(event: DefectEvent<E>) => Effect.Effect<void>;
  readonly recent: Effect.Effect<readonly RecentDefect[]>;
}>("memory-agent/runtime/defect-recorder/DefectRecorder", {
  defaultValue: () => ({ report: () => Effect.void, recent: Effect.succeed([]) }),
});
