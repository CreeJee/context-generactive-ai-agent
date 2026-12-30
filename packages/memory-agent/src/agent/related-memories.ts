import type { Match } from "../memory/search.ts";

/** A related memory's source as the model reads it: the day, the project and the kind of the memory entry. */
export const relatedMemorySource = (match: Match): string =>
  `${match.createdAt.slice(0, 10)} · ${match.projectName} · ${match.kind}`;

/** A related memory's snippet on one line. */
export const relatedMemorySnippet = (match: Match): string => match.snippet.replace(/\s+/g, " ");
