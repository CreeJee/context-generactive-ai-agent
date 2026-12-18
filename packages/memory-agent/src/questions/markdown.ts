import { Array as Arr } from "effect";
import type { StakeholderQuestion } from "./contracts.ts";

/**
 * Copy-paste text of a Goal's stakeholder questions, one bundle per recipient role. The Korean
 * wording is fixed and deterministic, not a lingui message: the same questions give the same text.
 */

export interface QuestionBundle {
  readonly recipientRole: string;
  readonly questionIds: ReadonlyArray<string>;
  readonly copyText: string;
}

const choiceLabel = (question: StakeholderQuestion, choiceId: string) =>
  question.choices.find(({ id }) => id === choiceId)?.label ?? choiceId;

const questionText = (question: StakeholderQuestion): string => {
  const choices = question.choices.map(
    (choice) =>
      `- ${choice.label}\n  - 사용 경험: ${choice.experience}\n  - 만드는 비용: ${choice.buildCost}`,
  );
  const status =
    question.answer === null
      ? `미응답 — 답을 받기 전까지 기본값 "${choiceLabel(question, question.defaultChoiceId)}"(으)로 진행합니다. 이유: ${question.defaultRationale}`
      : `응답 확정 — "${choiceLabel(question, question.answer.choiceId)}"${
          question.answer.note === undefined ? "" : ` (메모: ${question.answer.note})`
        }`;
  return [
    `${question.number}. ${question.question}`,
    `맥락: ${question.context}`,
    "선택지:",
    ...choices,
    status,
  ].join("\n");
};

const bundleText = (recipientRole: string, questions: ReadonlyArray<StakeholderQuestion>) =>
  [`[${recipientRole}님께 드리는 질문]`, ...questions.map(questionText)].join("\n\n");

/** One bundle per recipient role, in the order each role first appears. */
export const questionBundles = (
  questions: ReadonlyArray<StakeholderQuestion>,
): ReadonlyArray<QuestionBundle> => {
  const roles = Arr.dedupe(questions.map(({ recipientRole }) => recipientRole));
  return roles.map((recipientRole) => {
    const mine = questions.filter((question) => question.recipientRole === recipientRole);
    return {
      recipientRole,
      questionIds: mine.map(({ questionId }) => questionId),
      copyText: bundleText(recipientRole, mine),
    };
  });
};

/** Every bundle's text, separated by a rule. */
export const allCopyText = (questions: ReadonlyArray<StakeholderQuestion>): string =>
  questionBundles(questions)
    .map(({ copyText }) => copyText)
    .join("\n\n---\n\n");

/** A question's state in a card prompt: the default it is built with, or the answer. */
export const questionStatusText = (question: StakeholderQuestion): string =>
  question.answer === null
    ? `미응답 — 기본값(${question.defaultChoiceId})으로 구현`
    : `확정 응답(${question.answer.choiceId})`;

/**
 * The follow-up Goal proposed for an answer that came after the merge (4-A 재조정). It is only
 * suggested: no Goal is made or started from it.
 */
export const suggestedGoalOf = ({
  question,
  choiceId,
}: {
  readonly question: StakeholderQuestion;
  readonly choiceId: string;
}) => {
  const choice = question.choices.find(({ id }) => id === choiceId);
  return {
    statement: `${question.question} — 「${choice?.label ?? choiceId}」(으)로 바꾸기`,
    rationale:
      `병합 뒤에 ${question.recipientRole}의 답이 도착해 이번 Goal에는 반영되지 않았습니다. ${choice?.experience ?? ""}`.trimEnd(),
  };
};
