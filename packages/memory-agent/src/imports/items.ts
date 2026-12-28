import { Data, HashSet } from "effect";
import { Function as EffectFunction } from "effect";
import { Schema } from "effect";
import type { RepositoryEvidence } from "./checkouts.ts";

/**
 * A coding agent whose local transcripts can be migrated into this app's memory.
 * A new tool is one more tag here plus one adapter file next to this one.
 */
export const ImportSourceName = Schema.Literals(["claude-code", "codex"]);
export type ImportSourceName = typeof ImportSourceName.Type;

export type TranscriptItem = Data.TaggedEnum<{
  /** Which conversation a transcript holds and where it was held. */
  session: {
    /** The other tool's own conversation id. */
    readonly externalId: string;
    /** The working directory the conversation ran in; this is what picks the project. */
    readonly cwd: string;
    readonly startedAt: string;
    /** The repository the tool recorded, which places a conversation whose worktree is gone. */
    readonly repository: RepositoryEvidence | null;
    /** The branch the tool recorded; null when none was, or HEAD was detached. */
    readonly branch: string | null;
  };
  /** Something a person or an assistant said, verbatim. */
  message: {
    readonly role: "user" | "assistant";
    /** Unique within the source; the same line read twice must produce the same id. */
    readonly externalId: string;
    readonly at: string;
    readonly text: string;
  };
  tool_call: {
    readonly externalId: string;
    readonly at: string;
    readonly toolName: string;
    readonly toolCallId: string;
    /** The text a `tool_call` node holds: the name followed by the arguments, as `record.ts` writes it. */
    readonly text: string;
    readonly refs: readonly string[];
  };
  tool_result: {
    readonly externalId: string;
    readonly at: string;
    readonly toolCallId: string;
    readonly ok: boolean;
    readonly text: string;
  };
  /** A line that carries no memory: reasoning, telemetry, the other tool's own bookkeeping. */
  ignored: {};
}>;
export const TranscriptItem = Data.taggedEnum<TranscriptItem>();

export type TranscriptStart = Data.TaggedEnum.Value<TranscriptItem, "session">;
export type TranscriptMessage = Data.TaggedEnum.Value<TranscriptItem, "message">;
export type TranscriptToolCall = Data.TaggedEnum.Value<TranscriptItem, "tool_call">;
export type TranscriptToolResult = Data.TaggedEnum.Value<TranscriptItem, "tool_result">;
export type TranscriptNoise = Data.TaggedEnum.Value<TranscriptItem, "ignored">;

/**
 * Reads one JSONL line of a transcript. A line can hold several items (an assistant message with
 * text and two tool calls), and may repeat the `session` item on every line; the caller keeps the
 * first one. An unreadable or uninteresting line is simply no items.
 */
export type TranscriptReader = (line: string) => readonly TranscriptItem[];

/**
 * What a CLI writes into the user's side of a transcript: slash-command envelopes, project
 * instructions, interruption markers, a compaction summary. Attributing these to the person would
 * be wrong in a way that matters, because only user statements may correct or retract a decision.
 */
export interface InjectedText {
  /** An opening tag, with or without attributes: `<environment_context>`, `<command-name>`. */
  readonly tags: HashSet.HashSet<string>;
  /** Text the tool writes with no tag around it, matched from the start. */
  readonly prefixes: readonly string[];
}

/** A recorded branch name; a detached HEAD or an empty value names no branch. */
export const branchOf = (recorded: string | null | undefined) =>
  recorded === undefined || recorded === null || recorded === "" || recorded === "HEAD"
    ? null
    : recorded;

export const isInjectedText: {
  (injected: InjectedText): (text: string) => ReturnType<typeof isInjectedTextBody>;
} & typeof isInjectedTextBody = EffectFunction.dual(2, isInjectedTextBody);
function isInjectedTextBody(text: string, injected: InjectedText): boolean {
  const start = text.trimStart();
  const opening = /^<([a-z_-]+)[\s>/]/u.exec(start);
  return (
    (opening !== null && HashSet.has(injected.tags, opening[1] ?? "")) ||
    injected.prefixes.some((prefix) => start.startsWith(prefix))
  );
}
