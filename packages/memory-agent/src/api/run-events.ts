import { Effect, Stream } from "effect";
import type { RunLog } from "../run-loop/run-log.ts";
import type { RunEvent } from "./chat-api.ts";

const lost = { error: "run_events_unavailable" } as const;

/**
 * A run's events as the API streams them, read from its log after `after`: the chat's own runs
 * (`join`) and its subagents' (`subagentRunEvents`).
 */
export const runEvents = ({ log, after }: { readonly log: RunLog; readonly after: string }) =>
  log.read(after).pipe(
    Stream.tapError((error) => Effect.logWarning("Run log unreadable", { reason: error.reason })),
    Stream.mapError(() => lost),
    Stream.map(({ offset, event }): RunEvent => ({ id: offset, event: "message", data: event })),
  );
