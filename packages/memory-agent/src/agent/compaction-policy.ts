/**
 * How far the conversation gets, in percent of the size it is compacted at, before its earlier
 * part is summarized after a run. Below it the conversation is sent as it was said
 * (docs/decisions.md, 2026-12-23).
 */
export const defaultSummaryStartPercent = 50;
/** Latest user statements always sent in their original form. */
export const recentRawUserStatements = 2;
/** How long a session's summary gets, in characters. */
export const summaryCharacters = 6_000;
/** How much of what is summarized at once the summarizer reads, in characters. */
export const summaryInputCharacters = 60_000;
/** How much of one user message is carried where the message itself is not sent, in characters. */
export const userMessageCharacters = 3_000;
/** Maximum memory leads added after compaction omitted original content. */
export const retrievalLeadLimit = 5;
/** Estimated-token ceiling for the variable retrieval appendix. */
export const retrievalTokenLimit = 600;
/**
 * The most the first request of a run holds in all once the provider let the conversation's latest
 * request go: it writes the whole request to its cache anew then, so a smaller one costs less.
 * Claude Code and t3code compact an idle conversation from the same size.
 */
export const idleInputTokens = 200_000;
/**
 * An MCP result longer than this, in characters, is sent as its start, its end and an outline,
 * with where to read or search the rest (docs/decisions.md, 2026-12-08).
 */
export const mcpPreviewCharacters = 20_000;
/** Latest steps of the run in progress always sent, never left out; their outputs may be cleared. */
export const recentRawSteps = 10;
/**
 * Summaries that fail in a row before a run stops asking for them. A timeout or a dropped
 * connection passes, so one failure does not end them; a summary made resets the count.
 */
export const summaryFailureLimit = 3;
