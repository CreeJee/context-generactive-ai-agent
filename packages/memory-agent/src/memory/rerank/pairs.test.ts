import * as Num from "effect/Number";
import { describe, expect, it } from "vite-plus/test";
import { lengthBatches } from "./pairs.ts";

const pairs = (lengths: ReadonlyArray<number>) =>
  lengths.map((length) => Array.from({ length }, () => 1));

describe("lengthBatches", () => {
  it("reads short pairs apart from long ones, every pair once", () => {
    const batches = lengthBatches(pairs([192, 20, 192, 30, 192, 25, 192, 20]));
    expect(batches.map((batch) => batch.toSorted(Num.Order))).toEqual([
      [1, 3, 5, 7],
      [0, 2, 4, 6],
    ]);
  });

  it("keeps one batch when a second would cost more than the padding it saves", () => {
    expect(lengthBatches(pairs([192, 180, 192, 170])).map((batch) => batch.length)).toEqual([4]);
    expect(lengthBatches(pairs([40])).map((batch) => batch.length)).toEqual([1]);
    expect(lengthBatches([])).toEqual([]);
  });
});
