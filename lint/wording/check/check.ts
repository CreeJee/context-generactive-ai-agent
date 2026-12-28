import { Array as Arr, Effect, Record as Rec, RegExp as Re, Result } from "effect";
import { Function as EffectFunction } from "effect";

import type { Message } from "./messages.ts";
import { Morphemes } from "./morphemes.ts";
import {
  finalEndingTag,
  phraseRules,
  preferredSpellings,
  registers,
  sentenceStopTags,
} from "../policy.ts";
import type { PreferredSpelling, Mood } from "../policy.ts";

/** One rule a piece of wording breaks, and what to write instead. */
export interface Violation {
  readonly rule: string;
  readonly message: string;
}

/** A violation in one message, and where the message is. */
export type Finding<Place extends Message = Message> = Violation & Place;

/** The part of a Kiwi token the ending check reads. */
export interface Morpheme {
  readonly str: string;
  readonly tag: string;
}

/** Banned phrases in `text`. */
export function phraseViolations(text: string): ReadonlyArray<Violation> {
  return Arr.filterMap(Rec.toEntries(phraseRules), ([rule, { pattern, message }]) =>
    pattern.test(text) ? Result.succeed({ rule, message }) : Result.failVoid,
  );
}

const latinWord = /^[\p{Script=Latin}\d\s-]+$/u;

/** Whether `text` contains `term`; a Latin term matches whole words only, ignoring case. */
function mentions(text: string, term: string): boolean {
  return latinWord.test(term)
    ? new RegExp(
        `(?<![\\p{Script=Latin}\\d])${Re.escape(term)}(?![\\p{Script=Latin}\\d])`,
        "iu",
      ).test(text)
    : text.includes(term);
}

/** Spellings in `text` that have a preferred one. */
export const spellingViolations: {
  (
    entries: Readonly<Record<string, PreferredSpelling>>,
  ): (text: string) => ReturnType<typeof spellingViolationsBody>;
} & typeof spellingViolationsBody = EffectFunction.dual(2, spellingViolationsBody);
function spellingViolationsBody(
  text: string,
  entries: Readonly<Record<string, PreferredSpelling>>,
): ReadonlyArray<Violation> {
  return Arr.flatMap(Rec.values(entries), ({ use, avoid }) =>
    Arr.filterMap(avoid, (term) =>
      mentions(text, term)
        ? Result.succeed({ rule: "spelling", message: `'${term}' 대신 '${use}'로 쓰세요.` })
        : Result.failVoid,
    ),
  );
}

/** The ending that closes one sentence, and whether that sentence asks. */
interface SentenceEnding {
  readonly form: string;
  readonly mood: Mood;
}

/**
 * Endings that close a sentence: final endings, and a connective ending right before a full stop,
 * question mark or ellipsis, or at the very end (Kiwi reads `저장 중입니다…` with a connective
 * `ᆸ니다`). A comma, a Latin word or a number after a connective ending continues the sentence
 * (`승인하고, …`, `로그인하거나 OpenAI …`), except a 해요체 ending, which Kiwi also tags as
 * connective before a comma (`저장했어요, …`). A sentence asks when a question mark follows or
 * the ending itself is interrogative (`~까`, `~까요`).
 */
function sentenceEndings(morphemes: ReadonlyArray<Morpheme>): ReadonlyArray<SentenceEnding> {
  return Arr.filterMap(morphemes, (morpheme, index) => {
    const next = morphemes[index + 1];
    const closes =
      morpheme.tag === finalEndingTag ||
      (morpheme.tag.startsWith("EC") &&
        (next === undefined ||
          Arr.contains(sentenceStopTags, next.tag) ||
          morpheme.str.endsWith("요")));
    const asks = next?.str === "?" || morpheme.str.includes("까");
    return closes
      ? Result.succeed({ form: morpheme.str, mood: asks ? "question" : "statement" })
      : Result.failVoid;
  });
}

/**
 * Sentences whose ending is outside the register of their mood, and labels (wording with no
 * sentence ending) that end with a full stop.
 */
export const endingViolations: {
  (morphemes: ReadonlyArray<Morpheme>): (text: string) => ReturnType<typeof endingViolationsBody>;
} & typeof endingViolationsBody = EffectFunction.dual(2, endingViolationsBody);
function endingViolationsBody(
  text: string,
  morphemes: ReadonlyArray<Morpheme>,
): ReadonlyArray<Violation> {
  const endings = sentenceEndings(morphemes);
  if (Arr.isReadonlyArrayEmpty(endings)) {
    return text.trimEnd().endsWith(".")
      ? [{ rule: "label-period", message: "문장이 아닌 라벨은 마침표 없이 끝내세요." }]
      : [];
  }
  return Arr.filterMap(endings, ({ form, mood }) =>
    registers[mood].allows(form)
      ? Result.failVoid
      : Result.succeed({
          rule: "register",
          message: `'${form}'로 끝나요. ${mood === "question" ? "질문은" : "문장은"} ${registers[mood].expected}로 끝내세요.`,
        }),
  );
}

/** Every violation in each of `messages`, carrying the message's place along. */
export const checkMessages = Effect.fnUntraced(function* <Place extends Message>(
  messages: ReadonlyArray<Place>,
) {
  const morphemes = yield* Morphemes;
  return Arr.flatMap(messages, (message): ReadonlyArray<Finding<Place>> =>
    Arr.map(
      [
        ...phraseViolations(message.text),
        ...spellingViolations(message.text, preferredSpellings),
        ...endingViolations(message.text, morphemes.tokenize(message.text)),
      ],
      (violation) => ({ ...violation, ...message }),
    ),
  );
});
