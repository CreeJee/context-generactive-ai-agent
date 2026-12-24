import { it } from "@effect/vitest";
import { Array as Arr, Effect, Number as Num, Ref } from "effect";
import { describe, expect } from "vite-plus/test";
import {
  lengthBatches,
  PairCut,
  pairTokens,
  type PairTokenizer,
  scoredInBatches,
} from "./pairs.ts";

/** Pairs of the given numbers of tokens. */
const pairsOfLengths = (lengths: ReadonlyArray<number>) =>
  lengths.map((length) => Array.from({ length }, () => 1));

const batchedLengths = (lengths: ReadonlyArray<number>) =>
  lengthBatches(pairsOfLengths(lengths)).map((batch) => batch.map((pair) => pair.length));

describe("lengthBatches", () => {
  it("reads short pairs apart from long ones, every pair once", () => {
    expect(batchedLengths([192, 20, 192, 30, 192, 25, 192, 20])).toEqual([
      [20, 20, 25, 30],
      [192, 192, 192, 192],
    ]);
  });

  it("keeps one batch when a second would cost more than the padding it saves", () => {
    expect(batchedLengths([192, 180, 192, 170])).toEqual([[170, 180, 192, 192]]);
    expect(batchedLengths([40])).toEqual([[40]]);
    expect(batchedLengths([])).toEqual([]);
  });
});

describe("scoredInBatches", () => {
  it.effect("gives each pair its own score, whichever batch it was read in", () =>
    Effect.gen(function* () {
      const pairs = [180, 20, 190, 25, 20, 192].map((length, index) =>
        Array.from({ length }, () => (length === 20 ? 7 : index)),
      );
      const read = yield* Ref.make<ReadonlyArray<number>>([]);
      const scores = yield* scoredInBatches(pairs, (batch) =>
        Effect.as(
          Ref.update(read, Arr.append(batch.length)),
          batch.map((pair) => Num.sumAll(pair)),
        ),
      );
      expect(scores).toEqual(pairs.map((pair) => Num.sumAll(pair)));
      // The two that read the same went once.
      expect(yield* Ref.get(read)).toEqual([2, 3]);
    }),
  );
});

describe("pairTokens", () => {
  /** One token a character, and token 0 around the sides of a pair. */
  const characterTokenizer: PairTokenizer = {
    encode: (text, options) => {
      const ids = Array.from(text, (character) => character.charCodeAt(0));
      const other = Array.from(options?.text_pair ?? "", (character) => character.charCodeAt(0));
      return options?.add_special_tokens === false ? ids : [0, ...ids, 0, ...other, 0];
    },
  };
  const readText = (question: string, text: string) => {
    const [pair] = pairTokens({
      tokenizer: characterTokenizer,
      maxTokens: 120,
      cut: PairCut.cases["closest-part"].make({}),
    })(question, [text]);
    return String.fromCharCode(...pair.slice(question.length + 2));
  };
  const text = `${"The beginning is about other work. ".repeat(10)}Reranking took a second. ${"So is the end. ".repeat(10)}`;

  it("reads the closest part of a text when the question leaves room for one", () => {
    expect(readText("how long is reranking", text)).toContain("Reranking took a second.");
  });

  it("reads the beginning of a text when the question leaves little room", () => {
    const question = "how long is reranking, and what else was slow in that search";
    expect(text.startsWith(readText(question, text))).toBe(true);
  });
});
