import { describe, expect, it } from "@effect/vitest";
import { withNamedSkillsRead } from "./skill-mentions.ts";

const skills = ["review", "review-old", "release-notes"];
const read = (name: string) => `"${name}" skill을 read_skill로 읽고 그 지침을 따르십시오.`;

describe("withNamedSkillsRead", () => {
  it("reads each named skill once, in the order the message names them", () => {
    const text = "$release-notes 정리하고 $review 해 주세요. 다시 $release-notes";
    expect(withNamedSkillsRead({ text, skills })).toBe(
      [read("release-notes"), read("review"), "", text].join("\n"),
    );
  });

  it("takes the longest name a word starts with, and a name followed by more of a name is not it", () => {
    expect(withNamedSkillsRead({ text: "$review-old 써 주세요", skills })).toBe(
      [read("review-old"), "", "$review-old 써 주세요"].join("\n"),
    );
    expect(withNamedSkillsRead({ text: "$reviewer 불러 주세요", skills })).toBe(
      "$reviewer 불러 주세요",
    );
  });

  it("a name may end a sentence or carry a Korean particle", () => {
    expect(withNamedSkillsRead({ text: "($review), $release-notes를 써서", skills })).toBe(
      [read("review"), read("release-notes"), "", "($review), $release-notes를 써서"].join("\n"),
    );
  });

  it("a message naming none of the skills stays as it is", () => {
    for (const text of ["echo $HOME", "price$review", "review 해 주세요"])
      expect(withNamedSkillsRead({ text, skills })).toBe(text);
  });
});
