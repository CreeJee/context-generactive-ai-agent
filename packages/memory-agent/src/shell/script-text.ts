import { Array as Arr, Result } from "effect";

/**
 * A script's lines that say something: trimmed, without blank lines and comments. The script is
 * read as text, not parsed as a shell would, so what a line holds is no safety decision by itself.
 */
export const scriptLines = (script: string): ReadonlyArray<string> =>
  Arr.filterMap(script.split("\n"), (line) => {
    const trimmed = line.trim();
    return trimmed !== "" && !trimmed.startsWith("#") ? Result.succeed(trimmed) : Result.failVoid;
  });
