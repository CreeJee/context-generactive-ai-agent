/**
 * How far the conversation gets, in percent of the size it is compacted at, before its earlier
 * turns are summarized after a run. Below it the conversation is sent as it was said
 * (docs/decisions.md, 2026-12-23).
 */
export const defaultSummaryStartPercent = 50;
/** Latest user turns always sent in their original form. */
export const recentRawUserTurns = 2;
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
 * The most a subagent's request holds in all, as the provider counts it, before its oldest
 * messages give way (docs/decisions.md, 2026-12-08).
 */
export const subagentInputTokens = 120_000;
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
