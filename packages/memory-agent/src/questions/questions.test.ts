import { it } from "@effect/vitest";
import { Effect, Layer } from "effect";
import { describe, expect } from "vite-plus/test";
import { DatabaseSync } from "node:sqlite";
import { sqlExec } from "../../tests/support/sql.ts";
import { Database, migrateDatabase } from "../db/database.ts";
import type { StakeholderQuestionInput } from "./contracts.ts";
import { GoalQuestions } from "./questions.ts";

const migrated = Effect.acquireRelease(
  Effect.gen(function* () {
    const sqlite = new DatabaseSync(":memory:");
    yield* migrateDatabase(sqlite);
    return sqlite;
  }),
  (sqlite) => Effect.sync(() => sqlite.close()),
);
const testLayer = Layer.provideMerge(GoalQuestions.layer, Database.over(migrated));

const withQuestions = <A, E, R>(program: Effect.Effect<A, E, R>) =>
  Effect.flatMap(Layer.build(testLayer), (context) => Effect.provideContext(program, context));

const seed = Effect.gen(function* () {
  yield* sqlExec(
    "INSERT INTO projects (id, root, name, created_at) VALUES ('project', '/test', 'test', 'now')",
  );
  return yield* GoalQuestions;
});

const question = (questionId: string, over: Partial<StakeholderQuestionInput> = {}) =>
  ({
    questionId,
    recipientRole: "운영 담당자",
    origin: "new_spec",
    question: "환불은 언제 처리할까요?",
    context: "고객이 환불을 요청하는 상황입니다.",
    choices: [
      { id: "now", label: "즉시", experience: "바로 돌려받습니다", buildCost: "하루" },
      { id: "later", label: "다음 날", experience: "하루 뒤 돌려받습니다", buildCost: "반나절" },
    ],
    defaultChoiceId: "now",
    defaultRationale: "고객 불만이 적습니다",
    affectedRuleIds: [],
    affectedCardIds: [],
    ...over,
  }) satisfies StakeholderQuestionInput;

describe("GoalQuestions", () => {
  it.effect("refuses a default that names no choice", () =>
    withQuestions(
      Effect.gen(function* () {
        const store = yield* seed;
        const error = yield* Effect.flip(
          store.putQuestion("project", "goal", question("q", { defaultChoiceId: "none" })),
        );
        expect(error._tag).toBe("InvalidQuestionDefault");
      }),
    ),
  );

  it.effect.each([
    ["src/orders.ts 기준", "src/"],
    ["packages/memory-agent 기준", "packages/"],
    ["orders.tsx 화면", ".tsx"],
    ["wiki:order 규칙", "wiki:"],
    ["[[주문]] 규칙", "[[주문]]"],
    ["커밋 3f9a2c1 이후", "3f9a2c1"],
  ])("refuses stakeholder text naming %s", ([context, matched]) =>
    withQuestions(
      Effect.gen(function* () {
        const store = yield* seed;
        const error = yield* Effect.flip(
          store.putQuestion("project", "goal", question("q", { context })),
        );
        expect(error).toMatchObject({
          _tag: "QuestionNotSelfContained",
          field: "context",
          matched,
        });
      }),
    ),
  );

  it.effect("numbers questions from 1 in position order and keeps a replaced one's place", () =>
    withQuestions(
      Effect.gen(function* () {
        const store = yield* seed;
        yield* store.putQuestion("project", "goal", question("b"));
        yield* store.putQuestion("project", "goal", question("a"));
        yield* store.putQuestion("project", "goal", question("b", { question: "바뀐 질문" }));
        const listed = yield* store.listQuestions("project", "goal");
        expect(listed.map(({ questionId, number }) => [questionId, number])).toEqual([
          ["b", 1],
          ["a", 2],
        ]);
        expect(listed[0]?.question).toBe("바뀐 질문");
      }),
    ),
  );
});
