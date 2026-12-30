import { Effect, Layer } from "effect";
import { expect } from "vite-plus/test";
import { Wiki } from "../../src/wiki/wiki.ts";
import { GoalStates } from "../../src/goals/goal-state.ts";
import { TestEnv, freshSession, testAgent } from "../support/test-env.ts";
import { sqlGet } from "../support/sql.ts";

const goal = {
  statement: "Lock the spec when the Plan runs",
  expectedResults: [{ id: "O1", text: "The spec is approved" }],
  constraints: [],
  nonGoals: [],
  assumptions: [],
  openQuestions: [],
  status: "active" as const,
};

const plan = {
  summary: "Run one Goal task",
  goalTasks: [
    {
      id: "goalTask",
      title: "Goal task",
      description: "Do it",
      dependsOn: [],
      acceptanceCriteria: ["Done"],
      ruleRefs: [],
      expectedResults: [],
    },
  ],
  risks: [],
  openQuestions: [],
  status: "ready" as const,
};

/** A session with a Goal and a ready Plan; gives its id, project and Goal instance. */
const planned = Effect.gen(function* () {
  const id = yield* freshSession;
  const goalStates = yield* GoalStates;
  yield* goalStates.move(id, "goal");
  yield* goalStates.writeGoal(id, goal);
  yield* goalStates.writePlan(id, plan);
  const row = yield* sqlGet(
    "SELECT goal_instance_id FROM goal_identities WHERE session_id = ?",
    id,
  );
  return { id, project: (yield* TestEnv).project.id, goalId: String(row?.["goal_instance_id"]) };
});

const overlayStatus = (goalId: string) =>
  Effect.map(
    sqlGet("SELECT status FROM wiki_overlays WHERE goal_instance_id = ?", goalId),
    (row) => row?.["status"],
  );

const withWiki = <A, E, R>(effect: Effect.Effect<A, E, R | Wiki>) =>
  Effect.flatMap(Layer.build(Wiki.layer), (context) => Effect.provideContext(effect, context));

const page = { slug: "refund", title: "환불", summary: "환불 요약" };
const vocabularyEntry = {
  koreanName: "환불",
  englishName: "Refund",
  meaning: "환불 뜻",
  forbiddenSynonyms: [],
  provenance: { source: "user" as const, quote: "said so" },
};

testAgent()("GoalStates spec lock", (it) => {
  it.effect("approves a draft spec on run and reopens it when going back to goal", () =>
    Effect.gen(function* () {
      const { id, project, goalId } = yield* planned;
      yield* withWiki(
        Effect.flatMap(Wiki, (wiki) => wiki.overlay.saveDomainPage(project, goalId, page)),
      );
      const goalStates = yield* GoalStates;
      expect((yield* goalStates.move(id, "run")).phase).toBe("running");
      expect(yield* overlayStatus(goalId)).toBe("approved");
      expect((yield* goalStates.move(id, "goal")).phase).toBe("planning");
      expect(yield* overlayStatus(goalId)).toBe("draft");
    }),
  );

  it.effect("refuses a vocabulary-only spec and keeps the phase", () =>
    Effect.gen(function* () {
      const { id, project, goalId } = yield* planned;
      yield* withWiki(
        Effect.flatMap(Wiki, (wiki) =>
          wiki.overlay.saveVocabularyEntry(project, goalId, vocabularyEntry),
        ),
      );
      const goalStates = yield* GoalStates;
      const refused = yield* Effect.flip(goalStates.move(id, "run"));
      expect(refused).toMatchObject({ _tag: "GoalTransitionRefused", reason: "spec_empty" });
      expect((yield* goalStates.get(id)).phase).toBe("planning");
      expect(yield* overlayStatus(goalId)).toBe("draft");
    }),
  );

  it.effect("refuses a rule naming code paths and keeps the phase", () =>
    Effect.gen(function* () {
      const { id, project, goalId } = yield* planned;
      yield* withWiki(
        Effect.flatMap(Wiki, (wiki) =>
          wiki.overlay.saveDomainRule(project, goalId, {
            slug: "refund",
            ruleId: "r1",
            body: "환불은 src/refund.ts 가 처리한다",
            provenance: { source: "user", quote: "q" },
          }),
        ),
      );
      const goalStates = yield* GoalStates;
      const refused = yield* Effect.flip(goalStates.move(id, "run"));
      expect(refused).toMatchObject({ _tag: "GoalTransitionRefused", reason: "spec_impure" });
      expect((yield* goalStates.get(id)).phase).toBe("planning");
    }),
  );

  it.effect("runs a Plan whose Goal has no Overlay", () =>
    Effect.gen(function* () {
      const { id } = yield* planned;
      expect((yield* (yield* GoalStates).move(id, "run")).phase).toBe("running");
    }),
  );
});
