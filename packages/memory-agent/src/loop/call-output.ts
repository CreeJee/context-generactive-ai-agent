import { Array as Arr, HashMap, Option, Schema } from "effect";
import type { AgUiEvent } from "./chunks.ts";

/** What a running call printed so far, told while it runs; its result replaces it. */
export const callOutputEvent = "memory-agent.call-output";
export const CallOutput = Schema.Struct({ toolCallId: Schema.String, text: Schema.String });

const decodeCallOutput = Schema.decodeUnknownOption(CallOutput);

/** The call whose output so far `event` tells, if it tells one. */
const callTold = (event: AgUiEvent) =>
  event.type === "CUSTOM" && event.name === callOutputEvent
    ? Option.map(decodeCallOutput(event.value), ({ toolCallId }) => toolCallId)
    : Option.none();

/** Where a run's log keeps the latest output told of each call. */
export type ToldOutputs = HashMap.HashMap<string, number>;

/**
 * The outputs that `written`, the events a log just kept and where, stand in for: each tells all
 * a page shows of its call, so a log that keeps the earlier ones grows by up to
 * {@link maxCallOutput} characters four times a second for nothing.
 */
export const replacedOutputs = ({
  told,
  written,
}: {
  readonly told: ToldOutputs;
  readonly written: ReadonlyArray<{ readonly event: AgUiEvent; readonly at: number }>;
}) => {
  const [toldAfter, earlier] = Arr.mapAccum(written, told, (before, { event, at }) =>
    Option.match(callTold(event), {
      onNone: () => [before, Option.none<number>()] as const,
      onSome: (toolCallId) =>
        [HashMap.set(before, toolCallId, at), HashMap.get(before, toolCallId)] as const,
    }),
  );
  return { told: toldAfter, replaced: Arr.getSomes(earlier) };
};

/** Most of a running call's output one event tells, in characters. */
const maxCallOutput = 4_000;

/** The latest whole lines of `text` that one event tells: one cut in half could hide half a secret. */
export const latestOutput = (text: string) => {
  const latest = text.slice(-maxCallOutput);
  return latest.length === text.length ? text : latest.replace(/^[^\r\n]*[\r\n]?/, "");
};
