import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import { Effect, Layer, Option } from "effect";
import { Tool } from "effect/ai";
import { SecureRandom } from "effect/crypto";
import { describe, expect } from "vite-plus/test";
import { DatabaseSync } from "node:sqlite";
import { sqlExec } from "../support/sql.ts";
import { Database, migrateDatabase } from "../../src/db/database.ts";
import { DomainQuestions } from "../../src/questions/questions.ts";
import { toolParameters } from "../../src/model/tool-schema.ts";
import {
  editDomainQuestions,
  questionToolHandlers,
  readDomainQuestions,
  recordAgentAssumption,
  recordGoalTaskAssumption,
} from "../../src/workflow/question-tools.ts";

const migrated = Effect.acquireRelease(
  Effect.gen(function* () {
    const sqlite = new DatabaseSync(":memory:");
    yield* migrateDatabase(sqlite);
    return sqlite;
  }),
  (sqlite) => Effect.sync(() => sqlite.close()),
);
const testLayer = Layer.mergeAll(
  Layer.provideMerge(DomainQuestions.layer, Database.over(migrated)),
  NodeServices.layer,
  SecureRandom.layerWebCrypto,
);
const withQuestions = <A, E, R>(program: Effect.Effect<A, E, R>) =>
  Effect.flatMap(Layer.build(testLayer), (context) => Effect.provideContext(program, context));

const seed = sqlExec(
  "INSERT INTO projects (id, root, name, created_at) VALUES ('project', '/test', 'test', 'now')",
);

const tools = (finished = false) =>
  questionToolHandlers({
    session: Effect.succeed({ projectId: "project", goalInstanceId: "g1", finished }),
    markReconciled: Option.none(),
  });

const question = (over: Record<string, string> = {}) => ({
  questionId: "q1",
  recipientRole: "운영 담당자",
  origin: "new_spec" as const,
  question: "환불은 언제 처리할까요?",
  context: "고객이 환불을 요청하는 상황입니다.",
  choices: [
    { id: "now", label: "즉시", experience: "바로 돌려받습니다", buildCost: "하루" },
    { id: "later", label: "다음 날", experience: "하루 뒤 돌려받습니다", buildCost: "반나절" },
  ],
  defaultChoiceId: "now",
  defaultRationale: "고객 불만이 적습니다",
  affectedRuleIds: [],
  affectedGoalTaskIds: [],
  ...over,
});

describe("question tools", () => {
  it("sends plain object schemas without _tag to providers", () => {
    [readDomainQuestions, editDomainQuestions, recordAgentAssumption].forEach((spec) => {
      const parameters = toolParameters(
        Tool.make(spec.name, { description: spec.description, parameters: spec.parameters }),
      );
      expect(parameters.type).toBe("object");
      expect(JSON.stringify(parameters)).not.toContain("_tag");
    });
  });

  it.effect("reads back an added question and answers refusals as error codes", () =>
    withQuestions(
      Effect.gen(function* () {
        yield* seed;
        const handlers = tools();
        expect(
          yield* handlers.editDomainQuestions({ edit: { action: "add", question: question() } }),
        ).toEqual({ saved: true, questionId: "q1" });
        expect(
          yield* handlers.editDomainQuestions({ edit: { action: "add", question: question() } }),
        ).toMatchObject({ error: "question_exists" });
        expect(
          yield* handlers.editDomainQuestions({
            edit: { action: "edit", question: question({ defaultChoiceId: "none" }) },
          }),
        ).toMatchObject({ error: "choice_invalid" });
        expect(
          yield* handlers.editDomainQuestions({
            edit: { action: "edit", question: question({ context: "src/a.ts 참고" }) },
          }),
        ).toMatchObject({ error: "QuestionNotSelfContained", field: "context" });
        const read = yield* handlers.readDomainQuestions();
        expect(read).toMatchObject({
          questions: [{ questionId: "q1", number: 1, defaultChoiceId: "now", answer: null }],
          assumptions: [],
        });
        expect(read).toEqual({
          questions: [expect.not.objectContaining({ _tag: expect.anything() })],
          assumptions: [],
        });
        expect(
          yield* tools(true).editDomainQuestions({ edit: { action: "delete", questionId: "q1" } }),
        ).toEqual({ error: "goal_finished" });
      }),
    ),
  );

  it.effect("records planner and Goal task agent assumptions", () =>
    withQuestions(
      Effect.gen(function* () {
        yield* seed;
        const handlers = tools();
        yield* handlers.editDomainQuestions({
          edit: {
            action: "record_agent_assumption",
            summary: "이름은 영어로",
            rationale: "기존 관례",
          },
        });
        const goalTask = yield* recordGoalTaskAssumption({
          projectId: "project",
          goalInstanceId: "g1",
          goalTaskId: "c1",
          summary: "기본 정렬은 최신순",
          rationale: "Goal 태스크가 정하지 않음",
        });
        expect(goalTask).toMatchObject({ recorded: true });
        const read = yield* handlers.readDomainQuestions();
        expect(read).toMatchObject({
          assumptions: expect.arrayContaining([
            expect.objectContaining({ recordedBy: "planner", goalTaskId: null }),
            expect.objectContaining({
              recordedBy: "goal_task_agent",
              goalTaskId: "c1",
              assumptionId: goalTask.assumptionId,
            }),
          ]),
        });
        expect(
          yield* handlers.editDomainQuestions({
            edit: { action: "delete_agent_assumption", assumptionId: goalTask.assumptionId },
          }),
        ).toEqual({ deleted: true, assumptionId: goalTask.assumptionId });
      }),
    ),
  );
});
