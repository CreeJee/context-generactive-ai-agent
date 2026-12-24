import { Array as Arr } from "effect";

/** How far into a text its closest part is looked for; a search's passages are mostly 1,024 long. */
const searchedCharacters = 8_192;
/** Characters kept before a shared word when the part starts at it, for the words around it. */
const leadIn = 20;

/**
 * What of the question a text is searched for: a Latin word or a number whole, and a Hangul word as
 * its pairs of letters, so that a particle or an ending does not hide the word.
 */
const questionTerms = (question: string) =>
  Arr.dedupe(
    Array.from(question.toLowerCase().matchAll(/[a-z0-9_]{2,}|[가-힣]{2,}/gu), ([word]) =>
      /^[가-힣]/u.test(word)
        ? Array.from(word.slice(1), (letter, index) => `${word[index]}${letter}`)
        : [word],
    ).flat(),
  );

/** Where a line, a sentence or a column starts in the text. */
const partStarts = (text: string) =>
  Array.from(
    text.matchAll(/(?:\n+|[.!?。]\s+|\s{2,})(?=\S)/gu),
    (gap) => gap.index + gap[0].length,
  );

/**
 * Finds the part of a text that shares the most with the question: the window of `characters` that
 * holds the most of the question's terms, a term counting more the fewer of the texts hold it. The
 * window starts at a line, a sentence or a word, and at the text's own start when nothing is
 * shared or the start does as well. Returns the text from there on.
 *
 * The reranker reads a pair's first tokens only, and half of a search's passages are longer. What
 * made a passage a candidate is often past its beginning (docs/memory-search-measurements.md,
 * "rerank 속도").
 */
export const closestPart = ({
  question,
  texts,
}: {
  readonly question: string;
  readonly texts: ReadonlyArray<string>;
}) => {
  const lowered = texts.map((text) => text.slice(0, searchedCharacters).toLowerCase());
  const terms = questionTerms(question).map((term) => ({
    term,
    weight: Math.log(1 + texts.length / (1 + Arr.countBy(lowered, (text) => text.includes(term)))),
  }));
  return (text: string, characters: number) => {
    const searched = text.slice(0, searchedCharacters);
    if (searched.length <= characters) return text;
    const inText = searched.toLowerCase();
    const shared = terms.flatMap(({ term, weight }) => {
      const at = Array.from(inText.matchAll(new RegExp(term, "gu")), (match) => match.index);
      return at.length === 0 ? [] : [{ at, weight, length: term.length }];
    });
    const wordBefore = (at: number) => searched.lastIndexOf(" ", Math.max(0, at - leadIn)) + 1;
    const starts = Arr.dedupe(
      [0, ...partStarts(searched), ...shared.flatMap(({ at }) => at.map(wordBefore))].map((start) =>
        Math.min(start, searched.length - characters),
      ),
    );
    const sharedFrom = (start: number) =>
      shared.reduce(
        (sum, { at, weight, length }) =>
          at.some((each) => each >= start && each + length <= start + characters)
            ? sum + weight
            : sum,
        0,
      );
    const best = starts.reduce(
      (best, start) => {
        const weight = sharedFrom(start);
        return weight > best.weight || (weight === best.weight && start < best.start)
          ? { start, weight }
          : best;
      },
      { start: 0, weight: 0 },
    );
    return text.slice(best.start);
  };
};
