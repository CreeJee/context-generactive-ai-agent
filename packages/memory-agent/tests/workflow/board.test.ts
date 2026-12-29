import { Effect, Schema, Struct } from "effect";
import { expect } from "vite-plus/test";
import { Boards } from "../../src/workflow/board.ts";
import { migrateBoardChanges } from "../../src/workflow/board-changes-migration.ts";
import {
  BoardEdit,
  BoardEditRefused,
  BoardEditResult,
  UserChange,
} from "../../src/workflow/board-edit.ts";
import { BoardAuthor, type CardStatus } from "../../src/workflow/card.ts";
import { PlanDependenciesRejected, PlanDependencyIssue } from "../../src/workflow/plan-schedule.ts";
import { Workflows } from "../../src/workflow/workflow.ts";
import { sqlAll, sqlGet, sqlRun } from "../support/sql.ts";
import { freshSession, testAgent, TestEnv } from "../support/test-env.ts";
import { storedWorkflowState, storeWorkflowState } from "../support/workflow-state.ts";

const goal = {
  statement: "Run a Goal as a board",
  expectedResults: [{ id: "O1", text: "Cards can be edited" }],
  constraints: [],
  nonGoals: [],
  assumptions: [],
  openQuestions: [],
  status: "active" as const,
};

const step = (id: string, dependsOn: readonly string[] = []) => ({
  id,
  title: `Card ${id}`,
  description: id,
  dependsOn,
  acceptanceCriteria: [],
  ruleRefs: [],
  expectedResults: [],
});

const plan = {
  summary: "Board",
  steps: [step("a"), step("b", ["a"])],
  risks: [],
  openQuestions: [],
  status: "ready" as const,
};

const orchestrator = BoardAuthor.cases.Orchestrator.make({ runId: "run-1" });
const user = BoardAuthor.cases.User.make({});

testAgent()("kanban board", (it) => {
  it.effect("reads Plans saved before cards as cards without rewriting them", () =>
    Effect.gen(function* () {
      const id = yield* freshSession;
      const releasedKeys = { expectedResults: "outcomes" } as const;
      const legacyStep = (cardId: string, dependsOn: readonly string[] = []) =>
        Struct.renameKeys(step(cardId, dependsOn), releasedKeys);
      const legacy = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))({
        phase: "execute",
        goal: {
          ...Struct.renameKeys(goal, releasedKeys),
          version: 1,
          updatedAt: "2026-01-01T00:00:00.000Z",
        },
        plan: {
          version: 1,
          goalVersion: 1,
          summary: "Legacy",
          steps: [
            { ...legacyStep("a"), status: "pending" },
            { ...legacyStep("b", ["a"]), status: "pending" },
            { ...legacyStep("c"), status: "completed", evidence: ["done"] },
            { ...legacyStep("d", ["c"]), status: "pending" },
            { ...legacyStep("e"), status: "in_progress" },
            { ...legacyStep("f"), status: "blocked" },
          ],
          risks: [],
          openQuestions: [],
          status: "executing",
          updatedAt: "2026-01-01T00:00:00.000Z",
        },
        ledger: [],
      });
      yield* storeWorkflowState(id, legacy);

      const view = yield* (yield* Boards).view(id);
      expect(view.cards.map(({ card }) => [card.id, card.status])).toEqual([
        ["a", "ready"],
        ["b", "backlog"],
        ["c", "done"],
        ["d", "ready"],
        ["e", "in_progress"],
        ["f", "blocked"],
      ]);
      expect(yield* storedWorkflowState(id)).toBe(legacy);
      expect(
        yield* sqlGet(
          "SELECT count(*) AS n FROM workflow_state_revisions WHERE session_id = ?",
          id,
        ),
      ).toEqual({ n: 1 });
    }),
  );

  it.effect("records who changed the board on each revision", () =>
    Effect.gen(function* () {
      const id = yield* freshSession;
      const workflows = yield* Workflows;
      yield* workflows.updateGoal(id, goal);
      yield* workflows.updatePlan(id, plan, orchestrator);
      yield* workflows.editBoard(
        id,
        BoardEdit.cases.EditCard.make({
          planVersion: 1,
          cardId: "b",
          patch: { title: "Renamed", risk: "high" },
        }),
        user,
      );

      expect(
        yield* sqlAll(
          `SELECT json_extract(author_json, '$.type') AS tag, json_extract(author_json, '$.runId') AS run
             FROM workflow_state_revisions WHERE session_id = ? ORDER BY id`,
          id,
        ),
      ).toEqual([
        { tag: null, run: null },
        { tag: "Orchestrator", run: "run-1" },
        { tag: "User", run: null },
      ]);
      const view = yield* (yield* Boards).view(id);
      // Cards name expected results by id; the board carries the Goal's text for them, and where
      // each stands: no card here serves O1 yet.
      expect(view.expectedResults).toEqual(
        goal.expectedResults.map((expectedResult) => ({
          ...expectedResult,
          status: { _tag: "Unplanned" },
        })),
      );
      expect(view.history.map((revision) => [revision.author, revision.cardIds])).toEqual([
        [user, ["b"]],
        [orchestrator, ["a", "b"]],
      ]);
      expect(view.cards.map(({ card, lastChange }) => [card.title, lastChange?.author])).toEqual([
        ["Card a", orchestrator],
        ["Renamed", user],
      ]);
    }),
  );

  it.effect("works out the board changes of revisions stored before they were recorded", () =>
    Effect.gen(function* () {
      const id = yield* freshSession;
      const workflows = yield* Workflows;
      yield* workflows.updateGoal(id, goal);
      yield* workflows.updatePlan(id, plan, orchestrator);
      yield* workflows.editBoard(
        id,
        BoardEdit.cases.EditCard.make({ planVersion: 1, cardId: "a", patch: { title: "First" } }),
        user,
      );
      yield* workflows.updatePlan(id, { ...plan, steps: [step("a")] }, orchestrator);
      const boards = yield* Boards;
      const recorded = yield* boards.view(id);
      expect(recorded.history.map((revision) => revision.cardIds)).toEqual([
        ["a", "b"],
        ["a"],
        ["a", "b"],
      ]);

      yield* sqlRun("DELETE FROM workflow_board_changes");
      yield* migrateBoardChanges();
      expect(yield* boards.view(id)).toEqual(recorded);
    }),
  );

  it.effect("stores a user change to an executing card as a request", () =>
    Effect.gen(function* () {
      const id = yield* freshSession;
      const workflows = yield* Workflows;
      yield* workflows.updateGoal(id, goal);
      yield* workflows.updatePlan(id, plan);
      yield* workflows.move(id, "run");
      const executing = yield* workflows.transitionCard(
        id,
        { cardId: "a", from: "ready", to: "in_progress" },
        orchestrator,
      );

      const edit = yield* workflows.editBoard(
        id,
        BoardEdit.cases.EditCard.make({ planVersion: 1, cardId: "a", patch: { title: "Changed" } }),
        user,
      );
      expect(BoardEditResult.$is("Requested")(edit)).toBe(true);
      const view = yield* (yield* Boards).view(id);
      expect(view.plan?.version).toBe(1);
      expect(view.cards[0]?.card).toEqual(executing.plan?.steps[0]);
      expect(view.pendingChanges).toMatchObject([
        {
          cardId: "a",
          status: "pending",
          change: UserChange.cases.Edit.make({ patch: { title: "Changed" } }),
        },
      ]);
    }),
  );

  it.effect("moves card status with its author and refuses a stale or invalid move", () =>
    Effect.gen(function* () {
      const id = yield* freshSession;
      const workflows = yield* Workflows;
      yield* workflows.updateGoal(id, goal);
      yield* workflows.updatePlan(id, plan, orchestrator);
      const move = (cardId: string, from: CardStatus, to: CardStatus) =>
        workflows.transitionCard(id, { cardId, from, to }, orchestrator);

      yield* move("a", "ready", "in_progress");
      yield* move("a", "in_progress", "verify");
      const done = yield* move("a", "verify", "done");
      // b's dependency finished, so it is ready now; the Plan version is unchanged.
      expect(done.plan?.steps.map((step) => [step.id, step.status])).toEqual([
        ["a", "done"],
        ["b", "ready"],
      ]);
      expect(done.plan?.version).toBe(1);

      const refused = yield* Effect.forEach(
        [
          move("b", "backlog", "ready"),
          move("a", "done", "ready"),
          move("missing", "ready", "blocked"),
        ],
        Effect.flip,
        { concurrency: 1 },
      );
      expect(refused).toEqual(
        (["card_status_changed", "card_transition_invalid", "card_missing"] as const).map(
          (reason) => BoardEditRefused.make({ reason }),
        ),
      );

      yield* workflows.transitionCard(
        id,
        { cardId: "b", from: "ready", to: "developer_decision" },
        user,
      );
      const view = yield* (yield* Boards).view(id);
      expect(view.cards.map(({ card, lastChange }) => [card.status, lastChange?.author])).toEqual([
        ["done", orchestrator],
        ["developer_decision", user],
      ]);
    }),
  );

  it.effect("refuses board changes that break dependsOn without saving them", () =>
    Effect.gen(function* () {
      const id = yield* freshSession;
      const workflows = yield* Workflows;
      yield* workflows.updateGoal(id, goal);
      const before = yield* workflows.updatePlan(id, plan);

      const unknown = yield* Effect.flip(
        workflows.editBoard(
          id,
          BoardEdit.cases.EditCard.make({
            planVersion: 1,
            cardId: "a",
            patch: { dependsOn: ["missing"] },
          }),
          user,
        ),
      );
      const cycle = yield* Effect.flip(
        workflows.editBoard(
          id,
          BoardEdit.cases.EditCard.make({
            planVersion: 1,
            cardId: "a",
            patch: { dependsOn: ["b"] },
          }),
          user,
        ),
      );
      const dependedOn = yield* Effect.flip(
        workflows.editBoard(
          id,
          BoardEdit.cases.CancelCard.make({ planVersion: 1, cardId: "a" }),
          user,
        ),
      );
      const issue = PlanDependencyIssue.cases;
      expect([unknown, cycle, dependedOn]).toEqual([
        PlanDependenciesRejected.make({
          issues: [issue.UnknownDependency.make({ stepId: "a", dependsOn: "missing" })],
        }),
        PlanDependenciesRejected.make({
          issues: [issue.DependencyCycle.make({ cycle: ["a", "b", "a"] })],
        }),
        PlanDependenciesRejected.make({
          issues: [issue.UnknownDependency.make({ stepId: "b", dependsOn: "a" })],
        }),
      ]);
      expect((yield* workflows.get(id)).plan).toEqual(before.plan);
    }),
  );

  it.effect("closes a Plan without completing it and takes it off the project's boards", () =>
    Effect.gen(function* () {
      const workflows = yield* Workflows;

      // A person closes an executing Plan: done cards stay, the rest are blocked and released.
      const executing = yield* freshSession;
      yield* workflows.updateGoal(executing, goal);
      yield* workflows.updatePlan(executing, plan, orchestrator);
      yield* workflows.move(executing, "run");
      yield* Effect.forEach(
        [
          ["ready", "in_progress"],
          ["in_progress", "verify"],
          ["verify", "done"],
        ] as const,
        ([from, to]) =>
          workflows.transitionCard(executing, { cardId: "a", from, to }, orchestrator),
        { discard: true, concurrency: 1 },
      );
      yield* workflows.holdCard(executing, { cardId: "b", hold: true }, user);
      const closed = yield* workflows.editBoard(
        executing,
        BoardEdit.cases.ClosePlan.make({ planVersion: 1 }),
        user,
      );
      expect(BoardEditResult.$is("Applied")(closed)).toBe(true);
      const state = yield* workflows.get(executing);
      expect(state.phase).toBe("planning");
      expect(state.plan).toMatchObject({ status: "closed", version: 1 });
      expect(state.plan?.steps.map((step) => [step.id, step.status, step.hold])).toEqual([
        ["a", "done", undefined],
        ["b", "blocked", undefined],
      ]);
      expect(state.ledger.slice(-2).map((event) => event.kind)).toEqual([
        "plan_closed",
        "phase_changed",
      ]);

      // The model closes a Plan still being prepared, giving its reason.
      const ready = yield* freshSession;
      yield* workflows.updateGoal(ready, goal);
      yield* workflows.updatePlan(ready, plan, orchestrator);
      const byModel = yield* workflows.closePlan(
        ready,
        "done in another conversation",
        orchestrator,
      );
      expect(byModel.plan?.status).toBe("closed");
      expect(byModel.ledger.at(-1)).toMatchObject({
        kind: "plan_closed",
        detail: "plan v1 closed: done in another conversation",
      });

      const boards = yield* (yield* Boards).list((yield* TestEnv).project.id);
      const ids = boards.map((board) => board.sessionId);
      expect(ids).not.toContain(executing);
      expect(ids).not.toContain(ready);
      const refused = [
        yield* Effect.flip(
          workflows.editBoard(executing, BoardEdit.cases.ClosePlan.make({ planVersion: 1 }), user),
        ),
        yield* Effect.flip(workflows.closePlan(ready, "again")),
      ];
      expect(refused).toEqual([
        BoardEditRefused.make({ reason: "plan_closed" }),
        BoardEditRefused.make({ reason: "plan_closed" }),
      ]);

      // A closed Plan can still be replanned.
      const replanned = yield* workflows.updatePlan(ready, plan, orchestrator);
      expect(replanned.plan).toMatchObject({ status: "ready", version: 2 });
    }),
  );

  it.effect("lists the project's boards: unarchived conversations with a Plan", () =>
    Effect.gen(function* () {
      const workflows = yield* Workflows;
      const withPlan = yield* freshSession;
      yield* workflows.updateGoal(withPlan, goal);
      yield* workflows.updatePlan(withPlan, plan, orchestrator);
      yield* workflows.transitionCard(
        withPlan,
        { cardId: "a", from: "ready", to: "in_progress" },
        orchestrator,
      );
      const withoutPlan = yield* freshSession;
      yield* workflows.updateGoal(withoutPlan, goal);
      const archived = yield* freshSession;
      yield* workflows.updateGoal(archived, goal);
      yield* workflows.updatePlan(archived, plan, orchestrator);
      yield* sqlRun(
        "UPDATE sessions SET archived_at = ? WHERE id = ?",
        "2026-01-01T00:00:00.000Z",
        archived,
      );

      const boards = yield* (yield* Boards).list((yield* TestEnv).project.id);
      const ids = boards.map((board) => board.sessionId);
      expect(ids).toContain(withPlan);
      expect(ids).not.toContain(withoutPlan);
      expect(ids).not.toContain(archived);
      expect(boards.find((board) => board.sessionId === withPlan)).toMatchObject({
        plan: { version: 1, status: "ready", summary: "Board" },
        counts: { backlog: 1, ready: 0, in_progress: 1, verify: 0, done: 0, blocked: 0 },
        kanbanActive: false,
      });
    }),
  );
});
