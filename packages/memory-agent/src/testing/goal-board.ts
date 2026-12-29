import { DomainQuestions } from "../questions/questions.ts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { Context, Effect, FileSystem, Layer, Option, Path, Schedule, type Scope } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { SqlClient } from "effect/sql";
import { GlobalConfig } from "../config/global-config.ts";
import { BoardSettings } from "../config/board-settings.ts";
import { StorageRoot } from "../config/storage-root.ts";
import { Database } from "../db/database.ts";
import { AppEvents } from "../events/app-events.ts";
import { canonicalPathEffect } from "../files/paths.ts";
import { nodePlatformLayer } from "../runtime/node-platform.ts";
import {
  CardAgent,
  CardAgentResult,
  CardVerdict,
  CardVerifier,
  GoalConflictResolver,
  GoalVerifier,
  ExpectedResultVerifier,
  type CardAgentRun,
  type CardVerification,
  type GoalConflictResolution,
  type GoalVerification,
  type ExpectedResultVerification,
} from "../goal-board/card-agent.ts";
import { CardFailure } from "../goal-board/failures.ts";
import { CardApprovalReviewer } from "../goal-board/card-approval.ts";
import { GoalOrder } from "../goal-board/goal-order.ts";
import { GoalSchedules } from "../goal-board/goal-schedules.ts";
import { BoardHealth } from "../goal-board/board-health.ts";
import { GoalMerges } from "../goal-board/merge-queue.ts";
import { ProjectScheduler } from "../goal-board/scheduler.ts";
import { CardAttempts, type CardAttemptKey } from "../goal-board/card-attempts.ts";
import { executionSubjects } from "../workflow/execution-subjects.ts";
import { ExpectedResultLedger } from "../workflow/expected-result-ledger.ts";
import { DeveloperDecisions } from "../goal-board/developer-decision.ts";
import {
  cardAttemptExecutionLayer,
  CardAttemptExecution,
  cardQueueFactoryLayer,
  CardQueueGate,
  cardQueueWorkerLayer,
  CardRuns,
} from "../goal-board/card-queue.ts";
import { gitCardWorktreesLayer } from "../goal-board/git-worktrees.ts";
import { persistedQueueStoreLayer } from "../goal-board/persisted-queue-store.ts";
import { CardWorkspaceJanitor } from "../goal-board/workspace-janitor.ts";
import { CardWorktrees } from "../goal-board/worktree.ts";
import { Projects } from "../projects/projects.ts";
import { Sessions } from "../sessions/sessions.ts";
import { ownerWorkflowEngineLayer } from "../workflow/owner-workflow-engine.ts";
import { StartingRuns, workflowRunBindings } from "../workflow/run-bindings.ts";
import { BoardAuthor } from "../workflow/card.ts";
import { NewGoalResolution, Workflows, type Card, type WritePlan } from "../workflow/workflow.ts";
import { BoardActions } from "../goal-board/board-actions.ts";
import { GoalOrchestration } from "../goal-board/goal-orchestration.ts";
import { boardOps } from "../goal-board/board-ops.ts";

/**
 * Goal board test owners: the card queue, its workflow engine and store over one SQLite file, with
 * scripted card agents. Two owners over the same file stand for an owner before and after a crash.
 */

export const git = (cwd: string, ...args: ReadonlyArray<string>) =>
  ChildProcessSpawner.ChildProcessSpawner.use((spawner) =>
    spawner.string(ChildProcess.make("git", args, { cwd })),
  ).pipe(Effect.map((text) => text.trim()));

/**
 * What every fixture of a test file starts from, made once for the file: a git project holding one
 * commit and an owner database with every migration applied. Each case copies them: making them
 * again took seven git processes and every migration, about 0.2 s a case.
 */
export class BoardTemplate extends Context.Service<
  BoardTemplate,
  { readonly project: string; readonly database: string }
>()("memory-agent/testing/goal-board/BoardTemplate") {
  static readonly layer = Layer.effect(
    BoardTemplate,
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped();
      const project = path.join(home, "project");
      const database = path.join(home, "agent.db");
      yield* fs.makeDirectory(project);
      yield* git(project, "init", "--quiet", "--initial-branch=main");
      yield* git(project, "config", "user.name", "Card Test");
      yield* git(project, "config", "user.email", "card@test.invalid");
      yield* git(project, "config", "commit.gpgsign", "false");
      yield* fs.writeFileString(path.join(project, "a.txt"), "one\n");
      yield* git(project, "add", "a.txt");
      yield* git(project, "commit", "--quiet", "-m", "start");
      // Closing the connection folds the write-ahead log into the file, so the file is all of it.
      yield* Effect.scoped(Layer.build(Database.layer(database)));
      return BoardTemplate.of({ project, database });
    }),
  );
}

/** The services a Goal board test file shares between its cases: Node's and the fixture template. */
export const boardTestLayer = BoardTemplate.layer.pipe(Layer.provideMerge(NodeServices.layer));

/**
 * A temporary home with a git project holding one commit, and where the owner keeps its data; both
 * are copies of the file's `BoardTemplate`.
 */
export const boardFixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const template = yield* BoardTemplate;
  const home = yield* canonicalPathEffect(yield* fs.makeTempDirectoryScoped());
  const project = path.join(home, "project");
  const storage = path.join(home, "storage");
  const database = path.join(storage, "agent.db");
  yield* fs.copy(template.project, project);
  yield* fs.makeDirectory(storage);
  yield* fs.copyFile(template.database, database);
  return {
    home,
    project,
    storage,
    database,
    worktrees: path.join(home, "worktrees"),
  };
});
export type BoardFixture = Effect.Success<typeof boardFixture>;

export const scriptedAgent = (run: (run: CardAgentRun) => Effect.Effect<CardAgentResult>) =>
  Layer.succeed(CardAgent, CardAgent.of({ run }));

/** The owner services the card queue needs, below its workers. */
const cardQueueOwnerBase = (fixture: BoardFixture, cores: number) =>
  cardQueueFactoryLayer.pipe(
    Layer.provideMerge(CardQueueGate.layer),
    Layer.provideMerge(CardWorkspaceJanitor.layer),
    Layer.provideMerge(BoardSettings.layer(cores)),
    Layer.provideMerge(GlobalConfig.layer),
    Layer.provideMerge(ownerWorkflowEngineLayer),
    Layer.provideMerge(persistedQueueStoreLayer({ pollInterval: "50 millis" })),
    Layer.provideMerge(
      Layer.mergeAll(
        Workflows.layer,
        DeveloperDecisions.layer,
        CardAttempts.layer,
        CardRuns.layer,
        GoalOrder.layer,
        GoalSchedules.layer,
        gitCardWorktreesLayer(fixture.worktrees),
        Sessions.layer.pipe(Layer.provideMerge(Projects.layer)),
        AppEvents.layer,
        StartingRuns.layer,
      ),
    ),
    Layer.provideMerge(
      Layer.mergeAll(Database.layer(fixture.database), StorageRoot.layer(fixture.storage)),
    ),
    Layer.provideMerge(nodePlatformLayer),
  );

/** A Goal-level verification that passes every Goal branch. */
const passingGoalVerifier = Layer.succeed(
  GoalVerifier,
  GoalVerifier.of({
    verify: () => Effect.succeed(CardVerdict.Passed({ evidence: ["goal verified"] })),
  }),
);

/** An expected result verification that finds every expected result met. */
const passingExpectedResultVerifier = Layer.succeed(
  ExpectedResultVerifier,
  ExpectedResultVerifier.of({
    verify: (input) =>
      Effect.succeed(
        CardVerdict.Passed({ evidence: [`expected result ${input.expectedResult.id} met`] }),
      ),
  }),
);

/** A conflict resolver without a model: every conflict goes to a person. */
const unavailableConflictResolver = Layer.succeed(
  GoalConflictResolver,
  GoalConflictResolver.of({
    resolve: () =>
      Effect.succeed(
        CardAgentResult.Failed({
          failure: CardFailure.cases.Agent.make({ code: "model_selection_required" }),
        }),
      ),
  }),
);

/** An auto mode reviewer that approves every card. */
const approvingCardReviewer = Layer.succeed(
  CardApprovalReviewer,
  CardApprovalReviewer.of({ review: () => Effect.succeedNone }),
);

/**
 * An owner with Goal orchestration, the project scheduler, the merge queue and the board
 * actions; looks happen every 50ms.
 */
export const boardOwner = (owner: {
  readonly fixture: BoardFixture;
  readonly agent: Layer.Layer<CardAgent>;
  readonly verifier: Layer.Layer<CardVerifier>;
  readonly goalVerifier?: Layer.Layer<GoalVerifier>;
  readonly expectedResultVerifier?: Layer.Layer<ExpectedResultVerifier>;
  readonly conflictResolver?: Layer.Layer<GoalConflictResolver>;
  readonly cardReviewer?: Layer.Layer<CardApprovalReviewer>;
  readonly cores?: number;
}) =>
  BoardActions.layer.pipe(
    Layer.provideMerge(
      GoalOrchestration.layer({ pollInterval: "50 millis", backoff: "50 millis" }),
    ),
    Layer.provideMerge(owner.cardReviewer ?? approvingCardReviewer),
    Layer.provideMerge(GoalMerges.layer),
    Layer.provideMerge(BoardHealth.layer),
    Layer.provideMerge(ProjectScheduler.layer),
    Layer.provideMerge(owner.verifier),
    Layer.provideMerge(owner.goalVerifier ?? passingGoalVerifier),
    Layer.provideMerge(owner.expectedResultVerifier ?? passingExpectedResultVerifier),
    Layer.provideMerge(owner.conflictResolver ?? unavailableConflictResolver),
    Layer.provideMerge(ExpectedResultLedger.layer),
    Layer.provideMerge(DomainQuestions.layer),
    Layer.provideMerge(cardQueueOwner(owner)),
  );

export type BoardOwner = Layer.Success<ReturnType<typeof boardOwner>>;

/**
 * Opens a board owner in `scope` with a scripted agent and verifiers; returns how to run effects
 * in it. Verifiers pass unless told otherwise.
 */
export const openBoardOwner = Effect.fnUntraced(function* (
  fixture: BoardFixture,
  scope: Scope.Scope,
  options: {
    readonly agent: (run: CardAgentRun) => Effect.Effect<CardAgentResult>;
    readonly verify?: (input: CardVerification) => Effect.Effect<CardVerdict>;
    readonly verifyGoal?: (input: GoalVerification) => Effect.Effect<CardVerdict>;
    readonly verifyExpectedResult?: (
      input: ExpectedResultVerification,
    ) => Effect.Effect<CardVerdict>;
    /** Resolves a conflict with the user's branch; without it every conflict goes to a person. */
    readonly resolveConflict?: (input: GoalConflictResolution) => Effect.Effect<CardAgentResult>;
    /** The auto mode review of cards the planner added; approves them unless told otherwise. */
    readonly reviewCards?: CardApprovalReviewer["Service"]["review"];
    readonly cores?: number;
  },
) {
  return yield* Effect.map(
    Layer.buildWithScope(
      boardOwner({
        fixture,
        agent: scriptedAgent(options.agent),
        verifier: Layer.succeed(
          CardVerifier,
          CardVerifier.of({
            verify:
              options.verify ??
              ((input) =>
                Effect.succeed(CardVerdict.Passed({ evidence: [`verified ${input.card.id}`] }))),
          }),
        ),
        goalVerifier: Layer.succeed(
          GoalVerifier,
          GoalVerifier.of({
            verify:
              options.verifyGoal ??
              (() => Effect.succeed(CardVerdict.Passed({ evidence: ["goal verified"] }))),
          }),
        ),
        expectedResultVerifier: Layer.succeed(
          ExpectedResultVerifier,
          ExpectedResultVerifier.of({
            verify:
              options.verifyExpectedResult ??
              ((input) =>
                Effect.succeed(
                  CardVerdict.Passed({
                    evidence: [`expected result ${input.expectedResult.id} met`],
                  }),
                )),
          }),
        ),
        conflictResolver:
          options.resolveConflict === undefined
            ? unavailableConflictResolver
            : Layer.succeed(
                GoalConflictResolver,
                GoalConflictResolver.of({ resolve: options.resolveConflict }),
              ),
        cardReviewer: Layer.succeed(
          CardApprovalReviewer,
          CardApprovalReviewer.of({ review: options.reviewCards ?? (() => Effect.succeedNone) }),
        ),
        cores: options.cores ?? 2,
      }),
      scope,
    ),
    (context) =>
      <A, E>(effect: Effect.Effect<A, E, BoardOwner>) =>
        Effect.provideContext(effect, context),
  );
});

/** Waits until the board's cards satisfy `ready`, checking as the test's own fiber. */
export const waitForCards = Effect.fn("waitForCards")(function* (
  sessionId: string,
  ready: (cards: ReadonlyArray<Card>) => boolean,
) {
  const workflows = yield* Workflows;
  return yield* workflows.get(sessionId).pipe(
    Effect.map((state) => state.plan?.cards ?? []),
    Effect.repeat({ until: ready, schedule: Schedule.spaced("10 millis") }),
    Effect.timeout("15 seconds"),
  );
});

/** Waits until the attempt's result is stored, checking as the test's own fiber. */
export const attemptResult = Effect.fn("attemptResult")(function* (key: CardAttemptKey) {
  const attempts = yield* CardAttempts;
  const result = yield* attempts
    .attempt(key)
    .pipe(
      Effect.map(Option.flatMapNullishOr((attempt) => attempt.result)),
      Effect.repeat({ until: Option.isSome, schedule: Schedule.spaced("10 millis") }),
      Effect.timeout("15 seconds"),
    );
  return Option.getOrThrow(result);
});

/** One owner process: base services, the card queue workers and the attempt workflow. */
export const cardQueueOwner = (owner: {
  readonly fixture: BoardFixture;
  readonly agent: Layer.Layer<CardAgent>;
  /** Two cores make the default concurrency one card at a time. */
  readonly cores?: number;
}) =>
  Layer.mergeAll(cardQueueWorkerLayer, cardAttemptExecutionLayer).pipe(
    Layer.provideMerge(owner.agent),
    Layer.provideMerge(cardQueueOwnerBase(owner.fixture, owner.cores ?? 2)),
  );

/**
 * A card serving the fixture Goal's one expected result: a board whose cards are done reaches its
 * Goal.
 */
export const card = (id: string): WritePlan["cards"][number] => ({
  id,
  title: `Card ${id}`,
  description: `Do ${id}`,
  dependsOn: [],
  acceptanceCriteria: [`${id} works`],
  ruleRefs: [],
  expectedResults: ["O1"],
});

export const goalInput = {
  statement: "Run cards",
  expectedResults: [{ id: "O1", text: "Cards are done" }],
  constraints: [],
  nonGoals: [],
  assumptions: [],
  openQuestions: [],
  status: "active" as const,
};

/** A session of the fixture's project executing a Plan of the given cards. */
export const executingPlan = Effect.fn("executingPlan")(function* (
  fixture: BoardFixture,
  cards: WritePlan["cards"],
  boundaries: Readonly<Record<string, readonly string[]>> = {},
) {
  const project = yield* (yield* Projects).add(fixture.project);
  return yield* executingSession(project.id, cards, boundaries);
});

/**
 * Another session of an existing project executing a Plan of the given cards. `boundaries` gives
 * cards their expected files by card id. `worktreePath` starts the conversation in that linked
 * worktree of the project's repository instead of the project's folder.
 */
export const executingSession = Effect.fn("executingSession")(function* (
  projectId: string,
  cards: WritePlan["cards"],
  boundaries: Readonly<Record<string, readonly string[]>> = {},
  worktreePath: string | null = null,
) {
  const project = { id: projectId };
  const session = yield* (yield* Sessions).create(project.id, null, null, null, worktreePath);
  const workflows = yield* Workflows;
  yield* workflows.writeGoal(session.id, goalInput);
  yield* workflows.writePlan(session.id, {
    summary: "Cards",
    cards,
    risks: [],
    openQuestions: [],
    status: "ready",
  });
  const ops = boardOps(workflows);
  yield* Effect.forEach(
    Object.entries(boundaries),
    ([cardId, files]) =>
      ops.editCard(session.id, cardId, { boundaries: files }, BoardAuthor.cases.User.make({})),
    { discard: true, concurrency: 1 },
  );
  yield* workflows.move(session.id, "run");
  const goalInstanceId = Option.getOrThrow(
    Option.fromNullishOr(yield* workflows.goalInstanceId(session.id)),
  );
  return { sessionId: session.id, projectId: project.id, goalInstanceId };
});

/**
 * A session executing a Plan of the given cards, registered as a Goal board in worktrees
 * without Goal orchestration. Returns the session and its Goal instance.
 */
export const executingBoard = Effect.fn("executingBoard")(function* (
  fixture: BoardFixture,
  cards: WritePlan["cards"],
) {
  const { sessionId, projectId, goalInstanceId } = yield* executingPlan(fixture, cards);
  yield* (yield* CardWorktrees).prepareGoal({ projectRoot: fixture.project, goalInstanceId });
  yield* (yield* CardAttempts).registerGoal({
    goalInstanceId,
    projectRoot: fixture.project,
    mode: "worktree",
    goalVersion: 1,
  });
  return { sessionId, projectId, goalInstanceId };
});

/** Moves a card to in_progress and offers its next attempt, as Goal orchestration does. */
export const assignCard = Effect.fn("assignCard")(function* (
  board: { readonly sessionId: string; readonly goalInstanceId: string },
  cardId: string,
  notes: readonly string[] = [],
) {
  const workflows = yield* Workflows;
  const attempts = yield* CardAttempts;
  const state = yield* workflows.transitionCard(
    board.sessionId,
    { cardId, from: "ready", to: "in_progress" },
    BoardAuthor.cases.Run.make({ runId: "test" }),
  );
  const attemptNo = yield* attempts.nextAttemptNo(board.goalInstanceId, cardId);
  const payload = {
    sessionId: board.sessionId,
    goalInstanceId: board.goalInstanceId,
    cardId,
    attemptNo,
    goalVersion: state.goal?.version ?? 1,
    planVersion: state.plan?.version ?? 1,
    notes,
  };
  yield* attempts.open(payload);
  const subjects = yield* executionSubjects;
  yield* subjects.record(yield* CardAttemptExecution.executionId(payload), {
    sessionId: board.sessionId,
    runId: null,
  });
  yield* CardAttemptExecution.execute(payload, { discard: true });
  return payload;
});

/**
 * Takes the session back to Plan and replaces its Goal the way a chat run does: the bound run asks
 * for a new Goal, and the owner applies it once the run completed. Nothing else of the session may
 * be running. Returns the new Goal instance.
 */
export const replaceGoal = Effect.fn("replaceGoal")(function* (sessionId: string) {
  const sql = yield* SqlClient.SqlClient;
  const workflows = yield* Workflows;
  const runId = `${sessionId}:new-goal`;
  yield* workflows.move(sessionId, "goal");
  const [revision] = yield* sql<{ readonly id: number | null }>`SELECT MAX(id) AS id
    FROM workflow_state_revisions WHERE session_id = ${sessionId}`;
  yield* (yield* workflowRunBindings).bind(sessionId, runId, Number(revision?.id));
  yield* sql`INSERT INTO chat_runs (run_id, thread_id, status, started_at)
    VALUES (${runId}, ${sessionId}, 'running', 0)`;
  yield* workflows.requestNewGoal(sessionId, runId, {
    action: "new_independent_goal",
    previousGoalInstanceId: yield* workflows.goalInstanceId(sessionId),
    reason: "Another task",
    goal: { ...goalInput, statement: "Run other cards" },
  });
  yield* sql`UPDATE chat_runs SET status = 'completed' WHERE run_id = ${runId}`;
  yield* (yield* StartingRuns).leave(runId);
  const resolution = yield* workflows.resolveNewGoalRequest(sessionId, runId);
  if (!NewGoalResolution.$is("applied")(resolution))
    return yield* Effect.die(`the new Goal was not applied: ${resolution._tag}`);
  return resolution.goalInstanceId;
});

/** Records an agent run row the way a chat run of the card would leave it. */
export const chatRun = Effect.fn("chatRun")(function* (
  runId: string,
  status: "running" | "failed" | "completed",
) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO chat_runs (run_id, thread_id, status, started_at)
    VALUES (${runId}, 'card', ${status}, 0)
    ON CONFLICT(run_id) DO UPDATE SET status = excluded.status`;
});
