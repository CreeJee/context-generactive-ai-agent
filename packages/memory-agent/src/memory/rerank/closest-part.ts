import {
  Array as Arr,
  flow,
  Number as Num,
  Option,
  Order,
  pipe,
  RegExp as Pattern,
  String as Str,
} from "effect";

/** Characters of a text its closest part is looked for in; most passages of a search are 1,024. */
const searchedCharacters = 8_192;

/** What SQLite FTS5's `snippet()` gives a window for what it holds and for where it starts. */
const snippetPoints = { term: 1_000, repeatedTerm: 1, sentenceStart: 100, textStart: 120 } as const;

/** Letters of one term: a run of Chinese, Japanese or Korean is read in pairs, a word in fours. */
const termLetters = { cjk: 2, word: 4 } as const;
const cjkRun = /([\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}ー\p{Script=Hangul}]+)/u;
const chineseLetter = /\p{Script=Han}/u;

const wordSegmenter = new Intl.Segmenter(undefined, { granularity: "word" });
const sentenceSegmenter = new Intl.Segmenter(undefined, { granularity: "sentence" });

/** The overlapping runs of `length` letters in the word, or the word when it has no more. */
const letterRuns = (word: string, length: number) =>
  pipe(Array.from(word), (letters) =>
    letters.length <= length ? [word] : Arr.map(Arr.window(letters, length), Arr.join("")),
  );

const wordsOf = (text: string) =>
  Arr.map(
    Arr.filter(wordSegmenter.segment(text), (segment) => segment.isWordLike === true),
    (word) => word.segment,
  );

/**
 * The text in lower case, every letter where it was: one whose lower case is longer, such as the
 * Turkish `İ`, stays as it is.
 */
const lowerCaseInPlace = (text: string) =>
  pipe(Str.toLowerCase(text), (lowered) =>
    lowered.length === text.length
      ? lowered
      : text.replace(/\p{Lu}/gu, (letter) =>
          pipe(Str.toLowerCase(letter), (lower) =>
            lower.length === letter.length ? lower : letter,
          ),
        ),
  );

/** The question in the terms a text is searched for. */
const questionTerms: (question: string) => ReadonlyArray<string> = flow(
  lowerCaseInPlace,
  Str.split(cjkRun),
  Arr.flatMap((run) =>
    cjkRun.test(run)
      ? letterRuns(run, termLetters.cjk)
      : Arr.flatMap(wordsOf(run), (word) => letterRuns(word, termLetters.word)),
  ),
  // One letter says little, unless it is a Chinese character.
  Arr.filter((term) => term.length > 1 || chineseLetter.test(term)),
  Arr.dedupe,
);

/** A place in a text that holds a term of the question. */
interface TermMatch {
  readonly term: string;
  readonly start: number;
  readonly end: number;
}

const termMatches = (text: string) => (term: string) =>
  Arr.map(
    Arr.fromIterable(text.matchAll(new RegExp(Pattern.escape(term), "gu"))),
    ({ index }): TermMatch => ({ term, start: index, end: index + term.length }),
  );

/** A part of a text the reranker could read, by where it starts. */
interface TextWindow {
  readonly start: number;
  readonly points: number;
}

const matchPoints = (matches: ReadonlyArray<TermMatch>) => {
  const terms = Arr.dedupe(Arr.map(matches, (match) => match.term)).length;
  return terms * snippetPoints.term + (matches.length - terms) * snippetPoints.repeatedTerm;
};

/** Where the sentence that holds `position` starts. */
const sentenceStartOf = (sentences: Intl.Segments, position: number) =>
  Option.match(Option.fromNullishOr(sentences.containing(position)), {
    onNone: () => position,
    onSome: (sentence) => sentence.index,
  });

/**
 * The windows of `characters` that `snippet()` compares for a text: from every match, one moved so
 * that the matches it holds are in its middle, and one from the start of the match's sentence. The
 * text is in its own letters: Unicode ends no sentence before a small one.
 */
const windowsAround = (
  text: string,
  characters: number,
  matches: ReadonlyArray<TermMatch>,
): ReadonlyArray<TextWindow> => {
  const sentences = sentenceSegmenter.segment(text);
  const insideText = Num.clamp({ minimum: 0, maximum: text.length - characters });
  return Arr.flatMap(matches, (match, index) => {
    const matchesFrom = (start: number) =>
      Arr.takeWhile(Arr.drop(matches, index), (following) => following.end <= start + characters);
    const centred = matchesFrom(match.start);
    const centredEnd = Option.match(Arr.last(centred), {
      onNone: () => match.end,
      onSome: (last) => last.end,
    });
    const sentenceStart = sentenceStartOf(sentences, match.start);
    return [
      {
        start: insideText(Math.floor((match.start + centredEnd - characters) / 2)),
        points: matchPoints(centred),
      },
      {
        start: sentenceStart,
        points:
          matchPoints(matchesFrom(sentenceStart)) +
          (sentenceStart === 0 ? snippetPoints.textStart : snippetPoints.sentenceStart),
      },
    ];
  });
};

/**
 * Finds the part of a text that is closest to the question, and returns the text from there on.
 * `characters` is about how much of it will be read. A text that shares nothing with the question
 * is returned whole.
 *
 * The reranker reads a pair's first tokens only, and half of a search's passages are longer. What
 * made a passage a candidate is often past its beginning.
 *
 * Both rules are published ones, so that no language is favoured by numbers of our own. The terms
 * are Unicode's words (UAX #29), Chinese, Japanese and Korean in pairs of letters as Lucene's
 * `CJKBigramFilter` reads them, and other words in runs of four (McNamee and Mayfield, 2004), which
 * match other endings of a word without a stemmer for its language. The part is chosen as SQLite
 * FTS5's `snippet()` chooses one. What they were compared with, over 19 languages:
 * docs/memory-search-measurements.md, "질문과 가까운 부분".
 */
export const closestPart = (question: string) => {
  const terms = questionTerms(question);
  return (text: string, characters: number): string => {
    const searched = Str.takeLeft(text, searchedCharacters);
    if (searched.length <= characters) return text;
    const matches = pipe(
      terms,
      Arr.flatMap(termMatches(lowerCaseInPlace(searched))),
      Arr.sortWith((match) => match.start, Order.Number),
    );
    return Arr.match(windowsAround(searched, characters, matches), {
      onEmpty: () => text,
      onNonEmpty: (windows) =>
        text.slice(
          Arr.max(
            windows,
            Order.mapInput(Order.Number, (window) => window.points),
          ).start,
        ),
    });
  };
};
