import { Effect } from "effect";
import { expect } from "vite-plus/test";
import { BoardActions } from "../../src/goal-board/board-actions.ts";
import { BoardIntent } from "../../src/workflow/board-edit.ts";
import { BoardAuthor } from "../../src/workflow/card.ts";
import { Workflows } from "../../src/workflow/workflow.ts";
import { freshSession, testAgent } from "../support/test-env.ts";

const goal = {
  statement: "Run a Goal as a board",
  expectedResults: [{ id: "O1", text: "Cards can move between boards" }],
  constraints: [],
  nonGoals: [],
  assumptions: [],
  openQuestions: [],
  status: "active" as const,
};

const card = (id: string, dependsOn: readonly string[] = [], risk?: "low" | "medium" | "high") => {
  const card = {
    id,
    title: `Card ${id}`,
    description: id,
    dependsOn,
    acceptanceCriteria: [`${id} done`],
    ruleRefs: [],
    expectedResults: [],
  };
  return risk === undefined ? card : { ...card, risk };
};

const plan = (ids: ReadonlyArray<ReturnType<typeof card>>) => ({
  summary: "Board",
  cards: ids,
  risks: [],
  openQuestions: [],
  status: "ready" as const,
});

const plannerRun = BoardAuthor.cases.Run.make({ runId: "run-1" });
const user = BoardAuthor.cases.User.make({});

testAgent()("card transfer between boards", (it) => {
  it.effect("moves a card to another conversation's Plan without its dependencies", () =>
    Effect.gen(function* () {
      const workflows = yield* Workflows;
      const actions = yield* BoardActions;
      const from = yield* freshSession;
      const to = yield* freshSession;
      yield* workflows.writeGoal(from, goal);
      yield* workflows.writePlan(from, plan([card("a"), card("b", ["a"], "high")]), plannerRun);
      yield* workflows.writeGoal(to, goal);
      yield* workflows.writePlan(to, plan([card("x"), card("y")]), plannerRun);

      const refused = (intent: BoardIntent) =>
        actions.applyIntent(from, intent, user).pipe(
          Effect.as(null),
          Effect.catchTags({
            BoardActionRefused: (error) => Effect.succeed(error.reason),
            BoardEditRefused: (error) => Effect.succeed(error.reason),
          }),
        );
      // b waits for a, so a cannot leave; a Plan cannot receive its own card.
      expect(
        yield* refused(BoardIntent.cases.Transfer.make({ cardId: "a", toSessionId: to, at: null })),
      ).toBe("card_has_dependents");
      expect(
        yield* refused(
          BoardIntent.cases.Transfer.make({ cardId: "b", toSessionId: from, at: null }),
        ),
      ).toBe("transfer_target_invalid");

      yield* actions.applyIntent(
        from,
        BoardIntent.cases.Transfer.make({ cardId: "b", toSessionId: to, at: "y" }),
        user,
      );
      const left = (yield* workflows.get(from)).plan?.cards ?? [];
      expect(left.map((card) => card.id)).toEqual(["a"]);
      const arrived = (yield* workflows.get(to)).plan?.cards ?? [];
      expect(arrived.map((card) => card.title)).toEqual(["Card x", "Card b", "Card y"]);
      const moved = arrived[1];
      // The card gets the target Plan's own id, keeps its contract and starts unblocked.
      expect(moved?.id).not.toBe("b");
      expect(moved?.dependsOn).toEqual([]);
      expect(moved?.risk).toBe("high");
      expect(moved?.acceptanceCriteria).toEqual(["b done"]);
      expect(moved?.status).toBe("ready");
    }),
  );
});
