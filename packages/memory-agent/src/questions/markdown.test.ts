import { describe, expect, it } from "vite-plus/test";
import type { StakeholderQuestion } from "./contracts.ts";
import { allCopyText, questionBundles } from "./markdown.ts";

const question = (
  questionId: string,
  number: number,
  recipientRole: string,
  answer: StakeholderQuestion["answer"] = null,
): StakeholderQuestion => ({
  questionId,
  number,
  recipientRole,
  origin: "new_spec",
  question: `${questionId} 질문`,
  context: "맥락 설명",
  choices: [
    { id: "now", label: "즉시", experience: "바로 돌려받습니다", buildCost: "하루" },
    { id: "later", label: "다음 날", experience: "하루 뒤 돌려받습니다", buildCost: "반나절" },
  ],
  defaultChoiceId: "now",
  defaultRationale: "불만이 적습니다",
  affectedRuleIds: [],
  affectedCardIds: [],
  answer,
});

const questions = [
  question("q1", 1, "운영"),
  question("q2", 2, "재무", {
    choiceId: "later",
    resolution: "confirmed_default",
    answeredAt: "2026-12-18T00:00:00Z",
  }),
  question("q3", 3, "운영"),
];

describe("questionBundles", () => {
  it("groups by role deterministically with experience, cost and the default", () => {
    const bundles = questionBundles(questions);
    expect(bundles).toEqual(questionBundles(questions));
    expect(allCopyText(questions)).toBe(allCopyText(questions));
    expect(bundles.map(({ recipientRole, questionIds }) => [recipientRole, questionIds])).toEqual([
      ["운영", ["q1", "q3"]],
      ["재무", ["q2"]],
    ]);
    const ops = bundles[0]?.copyText ?? "";
    expect(ops).toContain("사용 경험: 바로 돌려받습니다");
    expect(ops).toContain("만드는 비용: 반나절");
    expect(ops).toContain('기본값 "즉시"(으)로 진행합니다. 이유: 불만이 적습니다');
    expect(bundles[1]?.copyText).toContain('응답 확정 — "다음 날"');
  });
});
