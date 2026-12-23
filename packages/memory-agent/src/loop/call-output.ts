import { Schema } from "effect";

/** What a running call printed so far, told while it runs; its result replaces it. */
export const callOutputEvent = "memory-agent.call-output";
export const CallOutput = Schema.Struct({ toolCallId: Schema.String, text: Schema.String });

/** Most of a running call's output one event tells, in characters. */
const maxCallOutput = 4_000;

/** The latest whole lines of `text` that one event tells: one cut in half could hide half a secret. */
export const latestOutput = (text: string) => {
  const latest = text.slice(-maxCallOutput);
  return latest.length === text.length ? text : latest.replace(/^[^\r\n]*[\r\n]?/, "");
};
