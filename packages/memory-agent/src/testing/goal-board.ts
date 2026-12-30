import { DomainQuestions } from "../questions/questions.ts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { Context, Effect, FileSystem, Layer, Option, Path, Schedule, type Scope } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { SqlClient } from "effect/sql";
import { GlobalSettings } from "../settings/global.ts";
import { BoardSettings } from "../settings/board-settings.ts";
import { EngineDataDirectory } from "../settings/storage-folder.ts";
import { Database } from "../db/database.ts";
import { ChangeEvents } from "../events/changes.ts";
import { canonicalPathEffect } from "../files/paths.ts";
import { nodePlatformLayer } from "../runtime/node-platform.ts";
import {
  GoalTaskAgent,
  GoalTaskAgentResult,
  VerificationResult,
  GoalTaskVerifier,
  GoalConflictResolver,
  GoalVerifier,
  ExpectedResultVerifier,
  type GoalTaskAgentRun,
  type GoalTaskVerification,
  type GoalConflictResolution,
  type GoalVerification,
  type ExpectedResultVerification,
} from "../goal-board/goal-task-agent.ts";
import { GoalTaskFailure } from "../goal-board/goal-task-failure-reasons.ts";
import { GoalTaskApprovalReviewer } from "../goal-board/goal-task-approval.ts";
import { GoalExecutionOrder } from "../goal-board/goal-execution-order.ts";
import { GoalMergeSettingsStore } from "../goal-board/goal-merge-settings.ts";
import { GoalOrchestrationHealth } from "../goal-board/goal-orchestration-health.ts";
import { GoalMergeQueue } from "../goal-board/goal-merge-queue.ts";
import { GoalScheduler } from "../goal-board/goal-scheduler.ts";
import { GoalTaskAttempts, type GoalTaskAttemptKey } from "../goal-board/goal-task-attempts.ts";
import { executionSubjects } from "../goals/execution-subjects.ts";
import { ExpectedResultVerdicts } from "../goals/expected-result-verdicts.ts";
import { DeveloperDecisions } from "../goal-board/developer-decision.ts";
import {
  goalTaskAttemptExecutionLayer,
  GoalTaskAttemptExecution,
  goalTaskQueueFactoryLayer,
  GoalTaskQueueGate,
  goalTaskQueueWorkerLayer,
  ActiveGoalTaskAgents,
} from "../goal-board/goal-task-queue.ts";
import { gitGoalTaskWorktreesLayer } from "../goal-board/git-worktrees.ts";
import { persistedQueueStoreLayer } from "../goal-board/goal-task-queue-store.ts";
import { GoalTaskWorktreeCleanup } from "../goal-board/worktree-cleanup.ts";
import { GoalTaskWorktrees } from "../goal-board/worktree.ts";
import { Projects } from "../projects/projects.ts";
import { Sessions } from "../sessions/sessions.ts";
import { durableWorkflowEngineLayer } from "../durable-workflows/engine.ts";
import { StartingRuns, goalExecutionBindings } from "../goals/run-bindings.ts";
import { BoardAuthor } from "../goals/goal-task.ts";
import {
  NewGoalResolution,
  GoalStates,
  type GoalTask,
  type WritePlan,
} from "../goals/goal-state.ts";
import { BoardEdits } from "../goal-board/board-edits.ts";
import { GoalOrchestration } from "../goal-board/goal-orchestration.ts";
import { goalOrchestrationEdits } from "../goal-board/goal-orchestration-edits.ts";

/**
 * Goal board test owners: the Goal task queue, its workflow engine and store over one SQLite file, with
 * scripted Goal task agents. Two owners over the same file stand for an owner before and after a crash.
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
      yield* git(project, "config", "user.name", "Goal task Test");
      yield* git(project, "config", "user.email", "goal-task@test.invalid");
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

export const scriptedAgent = (run: (run: GoalTaskAgentRun) => Effect.Effect<GoalTaskAgentResult>) =>
  Layer.succeed(GoalTaskAgent, GoalTaskAgent.of({ run }));

/** The owner services the Goal task queue needs, below its workers. */
const goalTaskQueueOwnerBase = (fixture: BoardFixture, cores: number) =>
  goalTaskQueueFactoryLayer.pipe(
    Layer.provideMerge(GoalTaskQueueGate.layer),
    Layer.provideMerge(GoalTaskWorktreeCleanup.layer),
    Layer.provideMerge(BoardSettings.layer(cores)),
    Layer.provideMerge(GlobalSettings.layer),
    Layer.provideMerge(durableWorkflowEngineLayer),
    Layer.provideMerge(persistedQueueStoreLayer({ pollInterval: "50 millis" })),
    Layer.provideMerge(
      Layer.mergeAll(
        GoalStates.layer,
        DeveloperDecisions.layer,
        GoalTaskAttempts.layer,
        ActiveGoalTaskAgents.layer,
        GoalExecutionOrder.layer,
        GoalMergeSettingsStore.layer,
        gitGoalTaskWorktreesLayer(fixture.worktrees),
        Sessions.layer.pipe(Layer.provideMerge(Projects.layer)),
        ChangeEvents.layer,
        StartingRuns.layer,
      ),
    ),
    Layer.provideMerge(
      Layer.mergeAll(Database.layer(fixture.database), EngineDataDirectory.layer(fixture.storage)),
    ),
    Layer.provideMerge(nodePlatformLayer),
  );

/** A Goal-level verification that passes every Goal branch. */
const passingGoalVerifier = Layer.succeed(
  GoalVerifier,
  GoalVerifier.of({
    verify: () => Effect.succeed(VerificationResult.Passed({ evidence: ["goal verified"] })),
  }),
);

/** An expected result verification that finds every expected result met. */
const passingExpectedResultVerifier = Layer.succeed(
  ExpectedResultVerifier,
  ExpectedResultVerifier.of({
    verify: (input) =>
      Effect.succeed(
        VerificationResult.Passed({ evidence: [`expected result ${input.expectedResult.id} met`] }),
      ),
  }),
);

/** A conflict resolver without a model: every conflict goes to a person. */
const unavailableConflictResolver = Layer.succeed(
  GoalConflictResolver,
  GoalConflictResolver.of({
    resolve: () =>
      Effect.succeed(
        GoalTaskAgentResult.Failed({
          failure: GoalTaskFailure.cases.Agent.make({ code: "model_selection_required" }),
        }),
      ),
  }),
);

/** An auto mode reviewer that approves every Goal task. */
const approvingGoalTaskReviewer = Layer.succeed(
  GoalTaskApprovalReviewer,
  GoalTaskApprovalReviewer.of({ review: () => Effect.succeedNone }),
);

/**
 * An owner with Goal orchestration, the Goal Scheduler, the Goal Merge queue and the board
 * actions; looks happen every 50ms.
 */
export const boardOwner = (owner: {
  readonly fixture: BoardFixture;
  readonly agent: Layer.Layer<GoalTaskAgent>;
  readonly verifier: Layer.Layer<GoalTaskVerifier>;
  readonly goalVerifier?: Layer.Layer<GoalVerifier>;
  readonly expectedResultVerifier?: Layer.Layer<ExpectedResultVerifier>;
  readonly conflictResolver?: Layer.Layer<GoalConflictResolver>;
  readonly goalTaskReviewer?: Layer.Layer<GoalTaskApprovalReviewer>;
  readonly cores?: number;
}) =>
  BoardEdits.layer.pipe(
    Layer.provideMerge(
      GoalOrchestration.layer({ pollInterval: "50 millis", backoff: "50 millis" }),
    ),
    Layer.provideMerge(owner.goalTaskReviewer ?? approvingGoalTaskReviewer),
    Layer.provideMerge(GoalMergeQueue.layer),
    Layer.provideMerge(GoalOrchestrationHealth.layer),
    Layer.provideMerge(GoalScheduler.layer),
    Layer.provideMerge(owner.verifier),
    Layer.provideMerge(owner.goalVerifier ?? passingGoalVerifier),
    Layer.provideMerge(owner.expectedResultVerifier ?? passingExpectedResultVerifier),
    Layer.provideMerge(owner.conflictResolver ?? unavailableConflictResolver),
    Layer.provideMerge(ExpectedResultVerdicts.layer),
    Layer.provideMerge(DomainQuestions.layer),
    Layer.provideMerge(goalTaskQueueOwner(owner)),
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
    readonly agent: (run: GoalTaskAgentRun) => Effect.Effect<GoalTaskAgentResult>;
    readonly verify?: (input: GoalTaskVerification) => Effect.Effect<VerificationResult>;
    readonly verifyGoal?: (input: GoalVerification) => Effect.Effect<VerificationResult>;
    readonly verifyExpectedResult?: (
      input: ExpectedResultVerification,
    ) => Effect.Effect<VerificationResult>;
    /** Resolves a conflict with the user's branch; without it every conflict goes to a person. */
    readonly resolveConflict?: (
      input: GoalConflictResolution,
    ) => Effect.Effect<GoalTaskAgentResult>;
    /** The auto mode review of Goal tasks the planner added; approves them unless told otherwise. */
    readonly reviewGoalTasks?: GoalTaskApprovalReviewer["Service"]["review"];
    readonly cores?: number;
  },
) {
  return yield* Effect.map(
    Layer.buildWithScope(
      boardOwner({
        fixture,
        agent: scriptedAgent(options.agent),
        verifier: Layer.succeed(
          GoalTaskVerifier,
          GoalTaskVerifier.of({
            verify:
              options.verify ??
              ((input) =>
                Effect.succeed(
                  VerificationResult.Passed({ evidence: [`verified ${input.goalTask.id}`] }),
                )),
          }),
        ),
        goalVerifier: Layer.succeed(
          GoalVerifier,
          GoalVerifier.of({
            verify:
              options.verifyGoal ??
              (() => Effect.succeed(VerificationResult.Passed({ evidence: ["goal verified"] }))),
          }),
        ),
        expectedResultVerifier: Layer.succeed(
          ExpectedResultVerifier,
          ExpectedResultVerifier.of({
            verify:
              options.verifyExpectedResult ??
              ((input) =>
                Effect.succeed(
                  VerificationResult.Passed({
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
        goalTaskReviewer: Layer.succeed(
          GoalTaskApprovalReviewer,
          GoalTaskApprovalReviewer.of({
            review: options.reviewGoalTasks ?? (() => Effect.succeedNone),
          }),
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

/** Waits until the board's Goal tasks satisfy `ready`, checking as the test's own fiber. */
export const waitForGoalTasks = Effect.fn("waitForGoalTasks")(function* (
  sessionId: string,
  ready: (goalTasks: ReadonlyArray<GoalTask>) => boolean,
) {
  const goalStates = yield* GoalStates;
  return yield* goalStates.get(sessionId).pipe(
    Effect.map((state) => state.plan?.goalTasks ?? []),
    Effect.repeat({ until: ready, schedule: Schedule.spaced("10 millis") }),
    Effect.timeout("15 seconds"),
  );
});

/** Waits until the attempt's result is stored, checking as the test's own fiber. */
export const attemptResult = Effect.fn("attemptResult")(function* (key: GoalTaskAttemptKey) {
  const attempts = yield* GoalTaskAttempts;
  const result = yield* attempts
    .attempt(key)
    .pipe(
      Effect.map(Option.flatMapNullishOr((attempt) => attempt.result)),
      Effect.repeat({ until: Option.isSome, schedule: Schedule.spaced("10 millis") }),
      Effect.timeout("15 seconds"),
    );
  return Option.getOrThrow(result);
});

/** One owner process: base services, the Goal task queue workers and the attempt workflow. */
export const goalTaskQueueOwner = (owner: {
  readonly fixture: BoardFixture;
  readonly agent: Layer.Layer<GoalTaskAgent>;
  /** Two cores make the default concurrency one Goal task at a time. */
  readonly cores?: number;
}) =>
  Layer.mergeAll(goalTaskQueueWorkerLayer, goalTaskAttemptExecutionLayer).pipe(
    Layer.provideMerge(owner.agent),
    Layer.provideMerge(goalTaskQueueOwnerBase(owner.fixture, owner.cores ?? 2)),
  );

/**
 * A Goal task serving the fixture Goal's one expected result: a board whose Goal tasks are done reaches its
 * Goal.
 */
export const goalTask = (id: string): WritePlan["goalTasks"][number] => ({
  id,
  title: `Goal task ${id}`,
  description: `Do ${id}`,
  dependsOn: [],
  acceptanceCriteria: [`${id} works`],
  ruleRefs: [],
  expectedResults: ["O1"],
});

export const goalInput = {
  statement: "Run Goal tasks",
  expectedResults: [{ id: "O1", text: "Goal tasks are done" }],
  constraints: [],
  nonGoals: [],
  assumptions: [],
  openQuestions: [],
  status: "active" as const,
};

/** A session of the fixture's project executing a Plan of the given Goal tasks. */
export const executingPlan = Effect.fn("executingPlan")(function* (
  fixture: BoardFixture,
  goalTasks: WritePlan["goalTasks"],
  boundaries: Readonly<Record<string, readonly string[]>> = {},
) {
  const project = yield* (yield* Projects).add(fixture.project);
  return yield* executingSession(project.id, goalTasks, boundaries);
});

/**
 * Another session of an existing project executing a Plan of the given Goal tasks. `boundaries` gives
 * Goal tasks their expected files by Goal task id. `worktreePath` starts the conversation in that linked
 * worktree of the project's repository instead of the project's folder.
 */
export const executingSession = Effect.fn("executingSession")(function* (
  projectId: string,
  goalTasks: WritePlan["goalTasks"],
  boundaries: Readonly<Record<string, readonly string[]>> = {},
  worktreePath: string | null = null,
) {
  const project = { id: projectId };
  const session = yield* (yield* Sessions).create(project.id, null, null, null, worktreePath);
  const goalStates = yield* GoalStates;
  yield* goalStates.writeGoal(session.id, goalInput);
  yield* goalStates.writePlan(session.id, {
    summary: "Goal tasks",
    goalTasks,
    risks: [],
    openQuestions: [],
    status: "ready",
  });
  const goalTaskEdits = goalOrchestrationEdits(goalStates);
  yield* Effect.forEach(
    Object.entries(boundaries),
    ([goalTaskId, files]) =>
      goalTaskEdits.editGoalTask(
        session.id,
        goalTaskId,
        { boundaries: files },
        BoardAuthor.cases.User.make({}),
      ),
    { discard: true, concurrency: 1 },
  );
  yield* goalStates.move(session.id, "run");
  const goalInstanceId = Option.getOrThrow(
    Option.fromNullishOr(yield* goalStates.goalInstanceId(session.id)),
  );
  return { sessionId: session.id, projectId: project.id, goalInstanceId };
});

/**
 * A session executing a Plan of the given Goal tasks, registered as a Goal board in worktrees
 * without Goal orchestration. Returns the session and its Goal instance.
 */
export const executingBoard = Effect.fn("executingBoard")(function* (
  fixture: BoardFixture,
  goalTasks: WritePlan["goalTasks"],
) {
  const { sessionId, projectId, goalInstanceId } = yield* executingPlan(fixture, goalTasks);
  yield* (yield* GoalTaskWorktrees).prepareGoal({ projectRoot: fixture.project, goalInstanceId });
  yield* (yield* GoalTaskAttempts).registerGoal({
    goalInstanceId,
    projectRoot: fixture.project,
    mode: "worktree",
    goalVersion: 1,
  });
  return { sessionId, projectId, goalInstanceId };
});

/** Moves a Goal task to in_progress and offers its next attempt, as Goal orchestration does. */
export const assignGoalTask = Effect.fn("assignGoalTask")(function* (
  board: { readonly sessionId: string; readonly goalInstanceId: string },
  goalTaskId: string,
  notes: readonly string[] = [],
) {
  const goalStates = yield* GoalStates;
  const attempts = yield* GoalTaskAttempts;
  const state = yield* goalStates.transitionGoalTask(
    board.sessionId,
    { goalTaskId, from: "ready", to: "in_progress" },
    BoardAuthor.cases.Run.make({ runId: "test" }),
  );
  const attemptNo = yield* attempts.nextAttemptNo(board.goalInstanceId, goalTaskId);
  const payload = {
    sessionId: board.sessionId,
    goalInstanceId: board.goalInstanceId,
    goalTaskId,
    attemptNo,
    goalVersion: state.goal?.version ?? 1,
    planVersion: state.plan?.version ?? 1,
    notes,
  };
  yield* attempts.open(payload);
  const subjects = yield* executionSubjects;
  yield* subjects.record(yield* GoalTaskAttemptExecution.executionId(payload), {
    sessionId: board.sessionId,
    runId: null,
  });
  yield* GoalTaskAttemptExecution.execute(payload, { discard: true });
  return payload;
});

/**
 * Takes the session back to Plan and replaces its Goal the way a chat run does: the bound run asks
 * for a new Goal, and the owner applies it once the run completed. Nothing else of the session may
 * be running. Returns the new Goal instance.
 */
export const replaceGoal = Effect.fn("replaceGoal")(function* (sessionId: string) {
  const sql = yield* SqlClient.SqlClient;
  const goalStates = yield* GoalStates;
  const runId = `${sessionId}:new-goal`;
  yield* goalStates.move(sessionId, "goal");
  const [revision] = yield* sql<{ readonly id: number | null }>`SELECT MAX(id) AS id
    FROM goal_state_revisions WHERE session_id = ${sessionId}`;
  yield* (yield* goalExecutionBindings).bind(sessionId, runId, Number(revision?.id));
  yield* sql`INSERT INTO chat_runs (run_id, thread_id, status, started_at)
    VALUES (${runId}, ${sessionId}, 'running', 0)`;
  yield* goalStates.requestNewGoal(sessionId, runId, {
    action: "new_independent_goal",
    previousGoalInstanceId: yield* goalStates.goalInstanceId(sessionId),
    reason: "Another task",
    goal: { ...goalInput, statement: "Run other Goal tasks" },
  });
  yield* sql`UPDATE chat_runs SET status = 'completed' WHERE run_id = ${runId}`;
  yield* (yield* StartingRuns).leave(runId);
  const resolution = yield* goalStates.resolveNewGoalRequest(sessionId, runId);
  if (!NewGoalResolution.$is("applied")(resolution))
    return yield* Effect.die(`the new Goal was not applied: ${resolution._tag}`);
  return resolution.goalInstanceId;
});

/** Records an agent run row the way a chat run of the Goal task would leave it. */
export const chatRun = Effect.fn("chatRun")(function* (
  runId: string,
  status: "running" | "failed" | "completed",
) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO chat_runs (run_id, thread_id, status, started_at)
    VALUES (${runId}, 'Goal task', ${status}, 0)
    ON CONFLICT(run_id) DO UPDATE SET status = excluded.status`;
});
