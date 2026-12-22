import { Schema } from "effect";

/** What a running call printed so far, told while it runs; its result replaces it. */
export const callOutputEvent = "memory-agent.call-output";
export const CallOutput = Schema.Struct({ toolCallId: Schema.String, text: Schema.String });

/** Most of a running call's output one event tells, in characters. */
const maxCallOutput = 4_000;

/** The latest lines of `text` that one event tells. */
export const latestOutput = (text: string) => {
  const latest = text.slice(-maxCallOutput);
  return latest.length === text.length ? text : latest.slice(latest.indexOf("\n") + 1);
};
