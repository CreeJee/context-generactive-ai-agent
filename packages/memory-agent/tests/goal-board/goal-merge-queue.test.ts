import * as Num from "effect/Number";
import {
  Array as Arr,
  Context,
  Deferred,
  Effect,
  FileSystem,
  Layer,
  Match,
  Option,
  Path,
  Predicate,
  Ref,
  Schedule,
} from "effect";
import type { ChildProcessSpawner } from "effect/process";
import { expect } from "vite-plus/test";
import { layer } from "@effect/vitest";
import {
  goalTask,
  executingPlan,
  executingSession,
  git,
  boardFixture,
  boardTestLayer,
  openBoardOwner,
  waitForGoalTasks,
  type BoardFixture,
} from "../../src/testing/goal-board.ts";
import {
  GoalTaskAgentResult,
  VerificationResult,
  type GoalTaskAgentRun,
  type GoalConflictResolution,
} from "../../src/goal-board/goal-task-agent.ts";
import {
  GoalMergeState,
  GoalMergeSettingsStore,
} from "../../src/goal-board/goal-merge-settings.ts";
import {
  DecisionAnswer,
  DecisionKind,
  goalWideDecisionId,
  DeveloperDecisions,
} from "../../src/goal-board/developer-decision.ts";
import { GoalOrchestration } from "../../src/goal-board/goal-orchestration.ts";
import { Projects } from "../../src/projects/projects.ts";
import { GoalStates } from "../../src/goals/goal-state.ts";
import { Wiki } from "../../src/wiki/wiki.ts";
import { VerdictFailure } from "../../src/goal-board/goal-task-failure-reasons.ts";
import { followMergeInWiki, GoalMergeQueue } from "../../src/goal-board/goal-merge-queue.ts";
import { goalMergeReviewChoices } from "../../src/goal-board/contracts.ts";
import { DomainQuestions } from "../../src/questions/questions.ts";
import { BoardEdits } from "../../src/goal-board/board-edits.ts";
import { BoardAuthor } from "../../src/goals/goal-task.ts";
import { SqlClient } from "effect/sql";

const finished: GoalTaskAgentResult = GoalTaskAgentResult.Finished({ report: "done" });
const passed: VerificationResult = VerificationResult.Passed({ evidence: ["checked"] });

// These tests run real git repositories and worktrees; beside other test files they pass 5s.
const gitTimeout = { timeout: 30_000 };

const eventually = <A, E, R>(check: Effect.Effect<A, E, R>, done: (value: A) => boolean) =>
  check.pipe(
    Effect.repeat({ until: done, schedule: Schedule.spaced("20 millis") }),
    Effect.timeout("15 seconds"),
  );

/** Writes a file in the Goal task's worktree, as the Goal task's agent would. */
const writer = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  return (agent: GoalTaskAgentRun, file: string, text: string) =>
    Effect.gen(function* () {
      const target = path.join(agent.worktree.toolRoot, file);
      yield* fs.makeDirectory(path.dirname(target), { recursive: true });
      yield* fs.writeFileString(target, text);
    }).pipe(Effect.orDie);
});

/** Commits a file on the user's checked-out main branch, as the user would. */
const userCommit = (fixture: BoardFixture, file: string, text: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    yield* fs.writeFileString(path.join(fixture.project, file), text);
    yield* git(fixture.project, "add", file);
    yield* git(fixture.project, "commit", "--quiet", "-m", `user ${file}`);
    return yield* git(fixture.project, "rev-parse", "HEAD");
  });

/** Reads a worktree's HEAD from inside a verifier, with the test's memory node services. */
const headReader = Effect.map(
  Effect.context<ChildProcessSpawner.ChildProcessSpawner>(),
  (context) => (folder: string) =>
    git(folder, "rev-parse", "HEAD").pipe(Effect.provideContext(context), Effect.orDie),
);

const mergeOf = (goalInstanceId: string) =>
  Effect.map(
    GoalMergeSettingsStore.use((mergeSettingsStore) => mergeSettingsStore.get(goalInstanceId)),
    (found): GoalMergeState | null => Option.getOrNull(Option.map(found, (s) => s.merge)),
  );

/** Opens the Goal's wiki Overlay with one domain page, as a Goal that changed the wiki would. */
const ownWiki = Effect.map(Layer.build(Wiki.layer), (context) => Context.get(context, Wiki));

const openOverlay = (projectId: string, goalInstanceId: string) =>
  Effect.scoped(
    Effect.flatMap(ownWiki, (wiki) =>
      wiki.overlay.saveDomainPage(projectId, goalInstanceId, {
        slug: "order",
        title: "주문",
        summary: "",
      }),
    ),
  );

/** Locks the Overlay as approved, as GoalStates.move("run") does before a Goal starts. */
const approveOverlay = (projectId: string, goalInstanceId: string) =>
  Effect.scoped(Effect.flatMap(ownWiki, (wiki) => wiki.approveOverlay(projectId, goalInstanceId)));

const overlayStatus = (projectId: string, goalInstanceId: string) =>
  Effect.scoped(
    Effect.flatMap(ownWiki, (wiki) =>
      Effect.all(
        {
          active: Effect.map(wiki.activeOverlay(projectId, goalInstanceId), Option.isSome),
          baseRevision: wiki.readBaseRevision(projectId),
        },
        { concurrency: 1 },
      ),
    ),
  );

/** The board owner leaves the question store out; the tests write it. */
const withQuestions = <A, E, R>(program: Effect.Effect<A, E, R>) =>
  DomainQuestions.layer.pipe(
    Layer.build,
    Effect.flatMap((context) => Effect.provideContext(program, context)),
    Effect.scoped,
  );

const goalMergeReviewsOf = (sessionId: string, goalInstanceId: string) =>
  Effect.map(
    DeveloperDecisions.use((decisions) => decisions.forGoal(sessionId, goalInstanceId)),
    (all) => all.filter((request) => DecisionKind.guards.GoalMergeReview(request.kind)),
  );

/** Waits for the Goal's GoalMergeReview, answers it with `choice` and wakes the Goal. */
const answerGoalMergeReview = (
  board: { readonly sessionId: string; readonly goalInstanceId: string },
  choice: (typeof DecisionAnswer.cases.GoalMergeReview.Type)["choice"],
) =>
  Effect.gen(function* () {
    const decisions = yield* DeveloperDecisions;
    const pending = yield* eventually(decisions.pending(board.sessionId), (found) =>
      found.some((request) => DecisionKind.guards.GoalMergeReview(request.kind)),
    );
    const request = pending.find((found) => DecisionKind.guards.GoalMergeReview(found.kind));
    if (request === undefined) return yield* Effect.die("no GoalMergeReview");
    yield* decisions.answer({
      ...request,
      answer: DecisionAnswer.cases.GoalMergeReview.make({ choice }),
    });
    yield* (yield* GoalOrchestration).poke(board.goalInstanceId);
    return request;
  });

const offered = (kind: DecisionKind | undefined) =>
  DecisionKind.guards.GoalMergeReview(kind) ? goalMergeReviewChoices(kind) : [];

/** The board's planner requests that wait in the conversation, with their reasons. */
const waitingCalls = (sessionId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return yield* sql<{ readonly reasons: string }>`
      SELECT json_extract(payload, '$.reasons') AS reasons FROM model_notices
      WHERE session_id = ${sessionId} AND sender = 'board' AND state = 'waiting'`.pipe(
      Effect.orDie,
    );
  });

const refundQuestion = {
  questionId: "q",
  recipientRole: "운영",
  origin: "new_spec",
  question: "환불은 언제 처리할까요?",
  context: "고객이 환불을 요청하는 상황입니다.",
  choices: [
    { id: "now", label: "즉시", experience: "바로", buildCost: "하루" },
    { id: "later", label: "다음 날", experience: "하루 뒤", buildCost: "반나절" },
  ],
  defaultChoiceId: "now",
  defaultRationale: "불만이 적습니다",
  affectedRuleIds: [],
  affectedGoalTaskIds: [],
} as const;

const mergeIs =
  (tag: keyof typeof GoalMergeState.cases) =>
  (state: GoalMergeState | null): boolean =>
    GoalMergeState.guards[tag](state);

layer(boardTestLayer, { excludeTestServices: true })((it) => {
  it.effect(
    "takes in a user branch that moved during the Goal Verification and verifies again",
    () =>
      Effect.gen(function* () {
        const fixture = yield* boardFixture;
        const write = yield* writer;
        const entered = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const heads = yield* Ref.make<ReadonlyArray<string>>([]);
        const headOf = yield* headReader;
        const run = yield* openBoardOwner(fixture, yield* Effect.scope, {
          agent: (agent) => Effect.as(write(agent, "a1.txt", "a1\n"), finished),
          verifyGoal: (input) =>
            Effect.gen(function* () {
              const head = yield* headOf(input.worktree.toolRoot);
              const seen = yield* Ref.getAndUpdate(heads, (list) => [...list, head]);
              if (seen.length === 0) {
                yield* Deferred.succeed(entered, undefined);
                yield* Deferred.await(release);
              }
              return passed;
            }),
        });
        const goal = yield* run(
          Effect.gen(function* () {
            const board = yield* executingPlan(fixture, [goalTask("a1")]);
            yield* (yield* GoalMergeSettingsStore).setProtectedBranches(board.projectId, []);
            yield* openOverlay(board.projectId, board.goalInstanceId);
            yield* approveOverlay(board.projectId, board.goalInstanceId);
            const before = yield* overlayStatus(board.projectId, board.goalInstanceId);
            yield* (yield* GoalOrchestration).start(board.sessionId);
            yield* Deferred.await(entered);
            const user = yield* userCommit(fixture, "user.txt", "user\n");
            yield* Deferred.succeed(release, undefined);
            // A wiki Goal stops for its Goal merge review before an unprotected merge.
            const review = yield* answerGoalMergeReview(board, "merge");
            expect(offered(review.kind)).toEqual(["merge", "rework"]);
            // Taking in the user's commit makes a new Goal head, which is reviewed anew.
            yield* eventually(
              goalMergeReviewsOf(board.sessionId, board.goalInstanceId),
              (found) => found.length === 2,
            );
            yield* answerGoalMergeReview(board, "merge");
            yield* eventually(mergeOf(board.goalInstanceId), mergeIs("Merged"));
            // Later passes at the same head do not ask again.
            yield* (yield* GoalOrchestration).poke(board.goalInstanceId);
            yield* (yield* GoalOrchestration).poke(board.goalInstanceId);
            yield* Effect.sleep("300 millis");
            expect(yield* goalMergeReviewsOf(board.sessionId, board.goalInstanceId)).toHaveLength(
              2,
            );
            // Merged promotes the Goal's Overlay into Base.
            expect(yield* overlayStatus(board.projectId, board.goalInstanceId)).toEqual({
              active: false,
              baseRevision: before.baseRevision + 1,
            });
            return { goalInstanceId: board.goalInstanceId, user };
          }),
        );
        const checked = yield* Ref.get(heads);
        expect(checked).toHaveLength(2);
        // The second check saw the user's commit, and that is what main now points at.
        yield* git(fixture.project, "merge-base", "--is-ancestor", goal.user, checked[1] ?? "");
        expect(yield* git(fixture.project, "rev-parse", "main")).toBe(checked[1]);
        expect(yield* git(fixture.project, "show", "main:a1.txt")).toBe("a1");
      }),
    gitTimeout,
  );

  it.effect(
    "has an agent resolve a conflict with the user's branch, then checks and merges the result",
    () =>
      Effect.gen(function* () {
        const fixture = yield* boardFixture;
        const write = yield* writer;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const gate = yield* Deferred.make<void>();
        const started = yield* Deferred.make<void>();
        const asked = yield* Ref.make(Arr.empty<GoalConflictResolution>());
        const checked = yield* Ref.make(Arr.empty<string>());
        const readHead = yield* headReader;
        const run = yield* openBoardOwner(fixture, yield* Effect.scope, {
          agent: (agent) =>
            Effect.gen(function* () {
              yield* Deferred.succeed(started, undefined);
              yield* Deferred.await(gate);
              yield* write(agent, "a.txt", "goalTask\n");
              return finished;
            }),
          resolveConflict: (input) =>
            Effect.gen(function* () {
              yield* Ref.update(asked, Arr.append(input));
              yield* fs
                .writeFileString(path.join(input.worktree.toolRoot, "a.txt"), "goalTask\nuser\n")
                .pipe(Effect.orDie);
              return finished;
            }),
          verifyGoal: (input) =>
            Effect.gen(function* () {
              yield* Ref.update(checked, Arr.append(yield* readHead(input.worktree.toolRoot)));
              return passed;
            }),
        });
        yield* run(
          Effect.gen(function* () {
            const board = yield* executingPlan(fixture, [goalTask("a1")]);
            yield* (yield* GoalMergeSettingsStore).setProtectedBranches(board.projectId, []);
            yield* (yield* GoalOrchestration).start(board.sessionId);
            yield* Deferred.await(started);
            const user = yield* userCommit(fixture, "a.txt", "user\n");
            yield* Deferred.succeed(gate, undefined);
            yield* eventually(mergeOf(board.goalInstanceId), mergeIs("Merged"));
            expect(yield* (yield* DeveloperDecisions).pending(board.sessionId)).toEqual([]);
            // The resolved merge holds the user's commit, was checked, and is what main is now.
            const main = yield* git(fixture.project, "rev-parse", "main");
            yield* git(fixture.project, "merge-base", "--is-ancestor", user, main);
            expect(yield* Ref.get(checked)).toContain(main);
            expect(yield* git(fixture.project, "show", "main:a.txt")).toBe("goalTask\nuser");
          }),
        );
        const [resolution, ...more] = yield* Ref.get(asked);
        expect(more).toEqual([]);
        expect(resolution).toMatchObject({ targetBranch: "main", files: ["a.txt"], notes: [] });
      }),
    gitTimeout,
  );

  it.effect(
    "gives the agent three tries and then asks a person when conflict markers remain",
    () =>
      Effect.gen(function* () {
        const fixture = yield* boardFixture;
        const write = yield* writer;
        const gate = yield* Deferred.make<void>();
        const started = yield* Deferred.make<void>();
        const notes = yield* Ref.make(Arr.empty<ReadonlyArray<string>>());
        const run = yield* openBoardOwner(fixture, yield* Effect.scope, {
          agent: (agent) =>
            Effect.gen(function* () {
              yield* Deferred.succeed(started, undefined);
              yield* Deferred.await(gate);
              yield* write(agent, "a.txt", "goalTask\n");
              return finished;
            }),
          // Reports done without touching the markers.
          resolveConflict: (input) =>
            Effect.as(Ref.update(notes, Arr.append(input.notes)), finished),
        });
        yield* run(
          Effect.gen(function* () {
            const board = yield* executingPlan(fixture, [goalTask("a1")]);
            yield* (yield* GoalMergeSettingsStore).setProtectedBranches(board.projectId, []);
            yield* (yield* GoalOrchestration).start(board.sessionId);
            yield* Deferred.await(started);
            const user = yield* userCommit(fixture, "a.txt", "user\n");
            yield* Deferred.succeed(gate, undefined);
            const [request] = yield* eventually(
              (yield* DeveloperDecisions).pending(board.sessionId),
              (pending) => pending.length > 0,
            );
            expect(request?.kind).toMatchObject({ _tag: "MergeConflict", files: ["a.txt"] });
            yield* eventually(
              mergeOf(board.goalInstanceId),
              GoalMergeState.guards.AwaitingDecision,
            );
            // The unresolved merge was never committed: the Goal branch does not hold main.
            expect(yield* git(fixture.project, "rev-parse", "main")).toBe(user);
            expect(
              yield* git(fixture.project, "merge-base", user, `ctx/goal/${board.goalInstanceId}`),
            ).not.toBe(user);
          }),
        );
        const tries = yield* Ref.get(notes);
        expect(tries).toHaveLength(3);
        expect(tries[0]).toEqual([]);
        expect(tries[1]?.[0]).toContain("a.txt");
      }),
    gitTimeout,
  );

  it.effect(
    "asks a person when the agent cannot resolve a conflict with the user's branch",
    () =>
      Effect.gen(function* () {
        const fixture = yield* boardFixture;
        const write = yield* writer;
        const gate = yield* Deferred.make<void>();
        const started = yield* Deferred.make<void>();
        const run = yield* openBoardOwner(fixture, yield* Effect.scope, {
          agent: (agent) =>
            Effect.gen(function* () {
              yield* Deferred.succeed(started, undefined);
              yield* Deferred.await(gate);
              yield* write(agent, "a.txt", "goalTask\n");
              return finished;
            }),
        });
        yield* run(
          Effect.gen(function* () {
            const board = yield* executingPlan(fixture, [goalTask("a1")]);
            yield* (yield* GoalMergeSettingsStore).setProtectedBranches(board.projectId, []);
            yield* (yield* GoalOrchestration).start(board.sessionId);
            yield* Deferred.await(started);
            const user = yield* userCommit(fixture, "a.txt", "user\n");
            yield* Deferred.succeed(gate, undefined);
            const [request] = yield* eventually(
              (yield* DeveloperDecisions).pending(board.sessionId),
              (pending) => pending.length > 0,
            );
            expect(request).toMatchObject({
              goalTaskId: goalWideDecisionId,
              kind: DecisionKind.cases.MergeConflict.make({
                targetBranch: "main",
                files: ["a.txt"],
              }),
            });
            // The merge records its wait once the request returns, after the request shows.
            yield* eventually(
              mergeOf(board.goalInstanceId),
              GoalMergeState.guards.AwaitingDecision,
            );
            expect(yield* git(fixture.project, "rev-parse", "main")).toBe(user);
          }),
        );
      }),
    gitTimeout,
  );

  it.effect(
    "asks a person before merging into a protected branch",
    () =>
      Effect.gen(function* () {
        const fixture = yield* boardFixture;
        const write = yield* writer;
        const run = yield* openBoardOwner(fixture, yield* Effect.scope, {
          agent: (agent) => Effect.as(write(agent, "a1.txt", "a1\n"), finished),
        });
        const before = yield* git(fixture.project, "rev-parse", "main");
        yield* run(
          Effect.gen(function* () {
            const decisions = yield* DeveloperDecisions;
            // main is protected unless the project says otherwise.
            const board = yield* executingPlan(fixture, [goalTask("a1")]);
            yield* (yield* GoalOrchestration).start(board.sessionId);
            const [request] = yield* eventually(
              decisions.pending(board.sessionId),
              (pending) => pending.length > 0,
            );
            // A Goal without a factory briefing keeps the ProtectedBranchMerge question.
            expect(DecisionKind.guards.ProtectedBranchMerge(request?.kind)).toBe(true);
            expect(request?.kind).toMatchObject({ targetBranch: "main" });
            if (request === undefined) return;
            yield* decisions.answer({
              ...request,
              answer: DecisionAnswer.cases.ProtectedBranchMerge.make({ choice: "manual_merge" }),
            });
            yield* (yield* GoalOrchestration).poke(board.goalInstanceId);
            yield* eventually(mergeOf(board.goalInstanceId), mergeIs("ManualMerge"));
          }),
        );
        expect(yield* git(fixture.project, "rev-parse", "main")).toBe(before);
      }),
    gitTimeout,
  );

  it.effect(
    "verifies a new assumption before accepting a protected branch decision at the same head",
    () =>
      Effect.gen(function* () {
        const fixture = yield* boardFixture;
        const write = yield* writer;
        const expectedChecks = yield* Ref.make(0);
        const run = yield* openBoardOwner(fixture, yield* Effect.scope, {
          agent: (agent) => Effect.as(write(agent, "a1.txt", "a1\n"), finished),
          verifyExpectedResult: () => Effect.as(Ref.update(expectedChecks, Num.increment), passed),
        });
        yield* run(
          Effect.gen(function* () {
            const decisions = yield* DeveloperDecisions;
            const board = yield* executingPlan(fixture, [goalTask("a1")]);
            const orchestration = yield* GoalOrchestration;
            yield* orchestration.start(board.sessionId);
            const [request] = yield* eventually(decisions.pending(board.sessionId), (pending) =>
              pending.some(({ kind }) => DecisionKind.guards.ProtectedBranchMerge(kind)),
            );
            yield* (yield* DomainQuestions).recordAgentAssumption(
              board.projectId,
              board.goalInstanceId,
              {
                assumptionId: "period",
                summary: "Refunds take one day",
                rationale: "Default",
                goalTaskId: null,
                recordedBy: "planner",
              },
            );
            const refused = yield* Effect.flip(
              decisions.answer({
                ...request,
                answer: DecisionAnswer.cases.ProtectedBranchMerge.make({ choice: "manual_merge" }),
              }),
            );
            expect(refused).toMatchObject({ reason: "facts_changed" });
            yield* orchestration.poke(board.goalInstanceId);
            const review = yield* answerGoalMergeReview(board, "manual_merge");
            expect(review.kind).toMatchObject({ assumptions: 1 });
            expect(yield* Ref.get(expectedChecks)).toBe(2);
            yield* eventually(mergeOf(board.goalInstanceId), mergeIs("ManualMerge"));
          }).pipe(withQuestions),
        );
      }),
    gitTimeout,
  );

  it.effect(
    "asks only the Goal merge review, not ProtectedBranchMerge, for a wiki Goal into a protected branch",
    () =>
      Effect.gen(function* () {
        const fixture = yield* boardFixture;
        const write = yield* writer;
        const run = yield* openBoardOwner(fixture, yield* Effect.scope, {
          agent: (agent) => Effect.as(write(agent, "a1.txt", "a1\n"), finished),
        });
        const before = yield* git(fixture.project, "rev-parse", "main");
        yield* run(
          Effect.gen(function* () {
            const board = yield* executingPlan(fixture, [goalTask("a1")]);
            yield* openOverlay(board.projectId, board.goalInstanceId);
            yield* approveOverlay(board.projectId, board.goalInstanceId);
            const wikiBefore = yield* overlayStatus(board.projectId, board.goalInstanceId);
            yield* (yield* GoalOrchestration).start(board.sessionId);
            const review = yield* answerGoalMergeReview(board, "manual_merge");
            expect(review.kind).toMatchObject({
              targetBranch: "main",
              protectedBranch: true,
              domainChanges: 1,
            });
            expect([
              ["create_pr", "manual_merge", "rework"],
              ["manual_merge", "rework"],
            ]).toContainEqual(offered(review.kind));
            yield* eventually(mergeOf(board.goalInstanceId), mergeIs("ManualMerge"));
            const asked = yield* (yield* DeveloperDecisions).forGoal(
              board.sessionId,
              board.goalInstanceId,
            );
            expect(asked.map((request) => request.kind._tag)).toEqual(["GoalMergeReview"]);
            // A manual merge is not confirmed: the Overlay stays active and Base unchanged.
            expect(yield* overlayStatus(board.projectId, board.goalInstanceId)).toEqual(wikiBefore);
          }),
        );
        expect(yield* git(fixture.project, "rev-parse", "main")).toBe(before);
      }),
    gitTimeout,
  );

  it.effect(
    "records a rework answer as a failed Goal Verification and forgets the verified head",
    () =>
      Effect.gen(function* () {
        const fixture = yield* boardFixture;
        const write = yield* writer;
        const run = yield* openBoardOwner(fixture, yield* Effect.scope, {
          agent: (agent) => Effect.as(write(agent, "a1.txt", "a1\n"), finished),
        });
        const before = yield* git(fixture.project, "rev-parse", "main");
        yield* run(
          Effect.gen(function* () {
            const mergeSettingsStore = yield* GoalMergeSettingsStore;
            const board = yield* executingPlan(fixture, [goalTask("a1")]);
            yield* mergeSettingsStore.setProtectedBranches(board.projectId, []);
            // An agent assumption alone makes a factory briefing.
            yield* (yield* DomainQuestions).recordAgentAssumption(
              board.projectId,
              board.goalInstanceId,
              {
                assumptionId: "as1",
                summary: "환불은 하루 안에 처리한다",
                rationale: "기본값",
                goalTaskId: null,
                recordedBy: "planner",
              },
            );
            yield* (yield* GoalOrchestration).start(board.sessionId);
            const review = yield* answerGoalMergeReview(board, "rework");
            expect(review.kind).toMatchObject({ assumptions: 1, protectedBranch: false });
            const state = yield* eventually(mergeOf(board.goalInstanceId), mergeIs("VerifyFailed"));
            expect(
              GoalMergeState.guards.VerifyFailed(state) &&
                VerdictFailure.guards.Rejected(state.verdict) &&
                state.verdict.note.includes("rework"),
            ).toBe(true);
            const goalHead = yield* git(
              fixture.project,
              "rev-parse",
              `ctx/goal/${board.goalInstanceId}`,
            );
            expect(GoalMergeState.guards.VerifyFailed(state) && state.head).toBe(goalHead);
            const schedule = yield* mergeSettingsStore.get(board.goalInstanceId);
            expect(Option.map(schedule, (found) => found.verifiedHead)).toEqual(Option.some(null));
            // The failed Goal Verification wakes the planner.
            const calls = yield* eventually(waitingCalls(board.sessionId), (rows) =>
              rows.some((row) => row.reasons.includes("goal_verification_failed")),
            );
            expect(calls.some((row) => row.reasons.includes("goal_verification_failed"))).toBe(
              true,
            );
          }).pipe(withQuestions),
        );
        expect(yield* git(fixture.project, "rev-parse", "main")).toBe(before);
      }),
    gitTimeout,
  );

  it.effect(
    "rejects an old Goal merge review and verifies the same commit again when a related rule changes",
    () =>
      Effect.gen(function* () {
        const fixture = yield* boardFixture;
        const write = yield* writer;
        const checks = yield* Ref.make(0);
        const expectedChecks = yield* Ref.make(0);
        const executions = yield* Ref.make(0);
        const run = yield* openBoardOwner(fixture, yield* Effect.scope, {
          agent: (agent) =>
            Effect.andThen(
              Ref.update(executions, Num.increment),
              Effect.as(write(agent, "a1.txt", "a1\n"), finished),
            ),
          verifyGoal: () => Effect.as(Ref.update(checks, Num.increment), passed),
          verifyExpectedResult: () => Effect.as(Ref.update(expectedChecks, Num.increment), passed),
        });
        yield* run(
          Effect.gen(function* () {
            const board = yield* executingPlan(fixture, [goalTask("a1")]);
            const goal = board.goalInstanceId;
            const wiki = yield* ownWiki;
            const period = (id: string, body: string) =>
              Effect.andThen(
                wiki.overlay.saveDomainRule(board.projectId, id, {
                  slug: "order",
                  ruleId: "period",
                  body,
                  provenance: { source: "user", quote: body },
                }),
                wiki.promoteOverlay(id),
              );
            yield* (yield* GoalMergeSettingsStore).setProtectedBranches(board.projectId, []);
            yield* period("prior", "7 days");
            yield* openOverlay(board.projectId, goal);
            yield* approveOverlay(board.projectId, goal);
            const orchestration = yield* GoalOrchestration;
            const state = yield* (yield* GoalStates).get(board.sessionId);
            const approval = {
              goalInstanceId: goal,
              goalVersion: state.goal?.version ?? -1,
              planVersion: state.plan?.version ?? null,
              specVersion: yield* wiki.specVersion(board.projectId, goal),
            };
            const start = orchestration.start(board.sessionId, approval);
            yield* Effect.all([start, start], { concurrency: 2 });
            const reviews = goalMergeReviewsOf(board.sessionId, goal);
            const [first] = yield* eventually(reviews, (found) => found.length === 1);
            const head = yield* git(fixture.project, "rev-parse", `ctx/goal/${goal}`);
            yield* period("other", "14 days");
            const decisions = yield* DeveloperDecisions;
            const answer = yield* Effect.flip(
              decisions.answer({
                ...first,
                answer: DecisionAnswer.cases.GoalMergeReview.make({ choice: "merge" }),
              }),
            );
            expect(answer).toMatchObject({ reason: "facts_changed" });
            yield* orchestration.poke(goal);
            yield* eventually(reviews, (found) => found.length === 2);
            expect(yield* Ref.get(checks)).toBe(2);
            expect(yield* Ref.get(expectedChecks)).toBe(2);
            expect(yield* Ref.get(executions)).toBe(1);
            expect(yield* git(fixture.project, "rev-parse", `ctx/goal/${goal}`)).toBe(head);
            yield* answerGoalMergeReview(board, "merge");
            yield* eventually(mergeOf(goal), mergeIs("Merged"));
            const history = yield* wiki.readGoalHistory({
              projectId: board.projectId,
              goalInstanceId: goal,
            });
            expect(history[0]).toMatchObject({ action: "promoted", baseRevision: 3 });
            expect(history[0]?.commits).toHaveLength(1);
          }).pipe(Effect.scoped),
        );
      }),
    gitTimeout,
  );

  it.effect(
    "asks a new Goal merge review at the same head after a 4-A answer closed the pending one",
    () =>
      Effect.gen(function* () {
        const fixture = yield* boardFixture;
        const write = yield* writer;
        const run = yield* openBoardOwner(fixture, yield* Effect.scope, {
          agent: (agent) => Effect.as(write(agent, "a1.txt", "a1\n"), finished),
        });
        yield* run(
          Effect.gen(function* () {
            const board = yield* executingPlan(fixture, [goalTask("a1")]);
            const goal = board.goalInstanceId;
            yield* (yield* GoalMergeSettingsStore).setProtectedBranches(board.projectId, []);
            yield* openOverlay(board.projectId, goal);
            yield* approveOverlay(board.projectId, goal);
            const before = yield* overlayStatus(board.projectId, goal);
            yield* (yield* DomainQuestions).saveQuestion(board.projectId, goal, refundQuestion);
            yield* (yield* GoalOrchestration).start(board.sessionId);
            yield* eventually(goalMergeReviewsOf(board.sessionId, goal), (found) =>
              found.some((request) => Predicate.isTagged(request.state, "Pending")),
            );
            const head = yield* git(fixture.project, "rev-parse", `ctx/goal/${goal}`);
            const boardEdits = yield* BoardEdits;
            expect(
              yield* boardEdits.answerQuestion({
                sessionId: board.sessionId,
                questionId: "q",
                choiceId: "later",
              }),
            ).toMatchObject({ resolution: "reconciling" });
            // Reconciled with no new Goal-branch commit: the head stays the same.
            yield* boardEdits.markReconciled(
              { sessionId: board.sessionId, reconciledGoalTaskIds: [] },
              BoardAuthor.cases.Run.make({ runId: "planner-run" }),
            );
            yield* (yield* GoalOrchestration).poke(goal);
            const reviews = yield* eventually(goalMergeReviewsOf(board.sessionId, goal), (found) =>
              found.some((request) => Predicate.isTagged(request.state, "Pending")),
            );
            expect(reviews.map((request) => request.state._tag).toSorted()).toEqual([
              "Closed",
              "Pending",
            ]);
            expect(yield* git(fixture.project, "rev-parse", `ctx/goal/${goal}`)).toBe(head);
            yield* answerGoalMergeReview(board, "merge");
            yield* eventually(mergeOf(goal), mergeIs("Merged"));
            expect(yield* overlayStatus(board.projectId, goal)).toEqual({
              active: false,
              baseRevision: before.baseRevision + 1,
            });
          }).pipe(withQuestions),
        );
      }),
    gitTimeout,
  );

  it.effect(
    "neither checks, reviews nor merges a Goal while an answer waits to be reconciled",
    () =>
      Effect.gen(function* () {
        const fixture = yield* boardFixture;
        const write = yield* writer;
        const calls = yield* Ref.make(0);
        const run = yield* openBoardOwner(fixture, yield* Effect.scope, {
          agent: (agent) => Effect.as(write(agent, "a1.txt", "a1\n"), finished),
          verifyGoal: () => Effect.as(Ref.update(calls, Num.increment), passed),
        });
        const before = yield* git(fixture.project, "rev-parse", "main");
        yield* run(
          Effect.gen(function* () {
            const store = yield* DomainQuestions;
            const board = yield* executingPlan(fixture, [goalTask("a1")]);
            const goal = board.goalInstanceId;
            yield* (yield* GoalMergeSettingsStore).setProtectedBranches(board.projectId, []);
            yield* store.saveQuestion(board.projectId, goal, {
              questionId: "q",
              recipientRole: "운영",
              origin: "new_spec",
              question: "환불은 언제 처리할까요?",
              context: "고객이 환불을 요청하는 상황입니다.",
              choices: [
                { id: "now", label: "즉시", experience: "바로", buildCost: "하루" },
                { id: "later", label: "다음 날", experience: "하루 뒤", buildCost: "반나절" },
              ],
              defaultChoiceId: "now",
              defaultRationale: "불만이 적습니다",
              affectedRuleIds: [],
              affectedGoalTaskIds: [],
            });
            const answer = (resolution: "reconciling" | "applied_pre_merge") =>
              store.saveAnswer(board.projectId, goal, "q", {
                choiceId: "later",
                resolution,
                answeredAt: "2026-12-18T00:00:00.000Z",
              });
            yield* answer("reconciling");
            yield* (yield* GoalOrchestration).start(board.sessionId);
            yield* waitForGoalTasks(board.sessionId, (goalTasks) =>
              goalTasks.every((goalTask) => goalTask.status === "done"),
            );
            yield* (yield* GoalOrchestration).poke(goal);
            yield* Effect.sleep("1 second");
            expect(yield* Ref.get(calls)).toBe(0);
            expect(yield* mergeOf(goal)).toBeNull();
            expect(yield* goalMergeReviewsOf(board.sessionId, goal)).toEqual([]);
            // Once reconciled, the Goal goes on to its check and Goal merge review.
            yield* answer("applied_pre_merge");
            yield* (yield* GoalOrchestration).poke(goal);
            yield* answerGoalMergeReview(board, "merge");
            yield* eventually(mergeOf(goal), mergeIs("Merged"));
            yield* (yield* GoalOrchestration).poke(goal);
            yield* Effect.sleep("300 millis");
            expect(yield* goalMergeReviewsOf(board.sessionId, goal)).toHaveLength(1);
            expect(yield* Ref.get(calls)).toBe(1);
          }).pipe(withQuestions),
        );
        expect(yield* git(fixture.project, "rev-parse", "main")).not.toBe(before);
      }),
    gitTimeout,
  );

  it.effect(
    "waits while the user's worktree has uncommitted changes and merges once it is clean",
    () =>
      Effect.gen(function* () {
        const fixture = yield* boardFixture;
        const fs = yield* FileSystem.FileSystem;
        const write = yield* writer;
        const gate = yield* Deferred.make<void>();
        const started = yield* Deferred.make<void>();
        const run = yield* openBoardOwner(fixture, yield* Effect.scope, {
          agent: (agent) =>
            Effect.gen(function* () {
              yield* Deferred.succeed(started, undefined);
              yield* Deferred.await(gate);
              yield* write(agent, "a1.txt", "a1\n");
              return finished;
            }),
        });
        const before = yield* git(fixture.project, "rev-parse", "main");
        yield* run(
          Effect.gen(function* () {
            const board = yield* executingPlan(fixture, [goalTask("a1")]);
            yield* (yield* GoalMergeSettingsStore).setProtectedBranches(board.projectId, []);
            yield* (yield* GoalOrchestration).start(board.sessionId);
            yield* Deferred.await(started);
            yield* fs.writeFileString(`${fixture.project}/a.txt`, "unsaved work\n");
            yield* Deferred.succeed(gate, undefined);
            yield* eventually(mergeOf(board.goalInstanceId), mergeIs("WaitingWorktree"));
            expect(yield* git(fixture.project, "rev-parse", "main")).toBe(before);
            expect(yield* fs.readFileString(`${fixture.project}/a.txt`)).toBe("unsaved work\n");
            // The user puts the change away; the next look merges.
            yield* git(fixture.project, "checkout", "--", "a.txt");
            yield* eventually(mergeOf(board.goalInstanceId), mergeIs("Merged"));
          }),
        );
        expect(yield* git(fixture.project, "show", "main:a1.txt")).toBe("a1");
      }),
    gitTimeout,
  );

  it.effect(
    "merges Goals into the same branch one at a time",
    () =>
      Effect.gen(function* () {
        const fixture = yield* boardFixture;
        const write = yield* writer;
        const entered = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const checks = yield* Ref.make<
          ReadonlyArray<{ readonly goal: string; readonly head: string }>
        >([]);
        const headOf = yield* headReader;
        const run = yield* openBoardOwner(fixture, yield* Effect.scope, {
          cores: 4,
          agent: (agent) =>
            Effect.as(write(agent, `${agent.goalTask.id}.txt`, `${agent.goalTask.id}\n`), finished),
          verifyGoal: (input) =>
            Effect.gen(function* () {
              const head = yield* headOf(input.worktree.toolRoot);
              const seen = yield* Ref.getAndUpdate(checks, (list) => [
                ...list,
                { goal: input.goalInstanceId, head },
              ]);
              if (seen.length === 0) {
                yield* Deferred.succeed(entered, undefined);
                yield* Deferred.await(release);
              }
              return passed;
            }),
        });
        yield* run(
          Effect.gen(function* () {
            const goalOrchestration = yield* GoalOrchestration;
            const goalA = yield* executingPlan(fixture, [goalTask("a1")]);
            yield* (yield* GoalMergeSettingsStore).setProtectedBranches(goalA.projectId, []);
            const goalB = yield* executingSession(goalA.projectId, [goalTask("b1")]);
            yield* goalOrchestration.start(goalA.sessionId);
            yield* goalOrchestration.start(goalB.sessionId);
            yield* Deferred.await(entered);
            // While the first merge is checked, the other Goal finishes but does not start its own.
            const [first] = yield* Ref.get(checks);
            const [other, otherSession] =
              first?.goal === goalA.goalInstanceId
                ? [goalB.goalInstanceId, goalB.sessionId]
                : [goalA.goalInstanceId, goalA.sessionId];
            yield* waitForGoalTasks(otherSession, (goalTasks) =>
              goalTasks.every((goalTask) => goalTask.status === "done"),
            );
            expect(yield* Ref.get(checks)).toHaveLength(1);
            yield* Deferred.succeed(release, undefined);
            yield* eventually(mergeOf(other), mergeIs("Merged"));
            expect(GoalMergeState.guards.Merged(yield* mergeOf(first?.goal ?? ""))).toBe(true);
          }),
        );
        const [first, second] = yield* Ref.get(checks);
        // The second Goal was checked with the first one's merge already taken in.
        yield* git(
          fixture.project,
          "merge-base",
          "--is-ancestor",
          first?.head ?? "",
          second?.head ?? "",
        );
        expect(yield* git(fixture.project, "show", "main:a1.txt")).toBe("a1");
        expect(yield* git(fixture.project, "show", "main:b1.txt")).toBe("b1");
      }),
    gitTimeout,
  );

  it.effect(
    "after another Goal merges, verifies again only the finished Goal tasks its change touched",
    () =>
      Effect.gen(function* () {
        const fixture = yield* boardFixture;
        const write = yield* writer;
        const gateA = yield* Deferred.make<void>();
        const reverified = yield* Ref.make<ReadonlyArray<string>>([]);
        const run = yield* openBoardOwner(fixture, yield* Effect.scope, {
          cores: 8,
          agent: (agent) =>
            Match.value(agent.goalTask.id).pipe(
              Match.when("a1", () =>
                Effect.gen(function* () {
                  yield* Deferred.await(gateA);
                  yield* write(agent, "shared/x.txt", "a\n");
                  return finished;
                }),
              ),
              // Keeps Goal B from merging while it takes the change in.
              Match.when("b3", () => Effect.never),
              Match.orElse(() =>
                Effect.as(
                  write(agent, `${agent.goalTask.id}.txt`, `${agent.goalTask.id}\n`),
                  finished,
                ),
              ),
            ),
          verify: (input) =>
            Effect.as(
              input.report.includes("took in")
                ? Ref.update(reverified, (list) => [...list, input.goalTask.id])
                : Effect.void,
              passed,
            ),
        });
        yield* run(
          Effect.gen(function* () {
            const goalOrchestration = yield* GoalOrchestration;
            const goalA = yield* executingPlan(fixture, [goalTask("a1")]);
            yield* (yield* GoalMergeSettingsStore).setProtectedBranches(goalA.projectId, []);
            const goalB = yield* executingSession(
              goalA.projectId,
              [goalTask("b1"), goalTask("b2"), goalTask("b3")],
              { b1: ["shared/"], b2: ["other/"] },
            );
            yield* goalOrchestration.start(goalA.sessionId);
            yield* goalOrchestration.start(goalB.sessionId);
            yield* waitForGoalTasks(
              goalB.sessionId,
              (goalTasks) => Arr.countBy(goalTasks, (goalTask) => goalTask.status === "done") === 2,
            );
            yield* Deferred.succeed(gateA, undefined);
            yield* eventually(mergeOf(goalA.goalInstanceId), mergeIs("Merged"));
            yield* eventually(Ref.get(reverified), (list) => list.length > 0);
            yield* eventually(
              Effect.map(
                GoalMergeSettingsStore.use((mergeSettingsStore) =>
                  mergeSettingsStore.get(goalB.goalInstanceId),
                ),
                (found) => Option.exists(found, (s) => !s.upstreamPending),
              ),
              (done) => done,
            );
          }),
        );
        expect(yield* Ref.get(reverified)).toEqual(["b1"]);
      }),
    gitTimeout,
  );

  it.effect(
    "starts the Goal of a conversation in a linked worktree from that worktree and merges into its branch",
    () =>
      Effect.gen(function* () {
        const fixture = yield* boardFixture;
        const write = yield* writer;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        // A thread's folder: a linked worktree on its own branch, one commit ahead of main.
        const thread = path.join(fixture.home, "thread");
        yield* git(fixture.project, "worktree", "add", "--quiet", "-b", "thread", thread);
        yield* fs.writeFileString(path.join(thread, "thread.txt"), "thread\n");
        yield* git(thread, "add", "thread.txt");
        yield* git(thread, "commit", "--quiet", "-m", "thread work");
        const mainHead = yield* git(fixture.project, "rev-parse", "main");
        const seen = yield* Ref.make(
          Arr.empty<{ readonly denied: readonly string[]; readonly hasThreadWork: boolean }>(),
        );
        const run = yield* openBoardOwner(fixture, yield* Effect.scope, {
          agent: (agent) =>
            Effect.gen(function* () {
              const hasThreadWork = yield* fs
                .exists(path.join(agent.worktree.toolRoot, "thread.txt"))
                .pipe(Effect.orDie);
              yield* Ref.update(
                seen,
                Arr.append({ denied: agent.worktree.deniedRoots, hasThreadWork }),
              );
              yield* write(agent, "a1.txt", "a1\n");
              return finished;
            }),
        });
        yield* run(
          Effect.gen(function* () {
            const project = yield* (yield* Projects).add(fixture.project);
            yield* (yield* GoalMergeSettingsStore).setProtectedBranches(project.id, []);
            const board = yield* executingSession(project.id, [goalTask("a1")], {}, thread);
            yield* (yield* GoalOrchestration).start(board.sessionId);
            yield* eventually(mergeOf(board.goalInstanceId), mergeIs("Merged"));
            const schedule = yield* (yield* GoalMergeSettingsStore).get(board.goalInstanceId);
            expect(Option.map(schedule, (found) => found.targetBranch)).toEqual(
              Option.some("thread"),
            );
          }),
        );
        // The Goal task's copy came from the thread's branch, and it may write into neither worktree.
        const [agent] = yield* Ref.get(seen);
        expect(agent?.hasThreadWork).toBe(true);
        expect(agent?.denied).toEqual(expect.arrayContaining([thread, fixture.project]));
        // The thread's branch and worktree have the Goal task's work; main and its worktree do not.
        expect(yield* git(thread, "show", "thread:a1.txt")).toBe("a1");
        expect(yield* fs.readFileString(path.join(thread, "a1.txt"))).toBe("a1\n");
        expect(yield* git(fixture.project, "rev-parse", "main")).toBe(mainHead);
        expect(yield* fs.exists(path.join(fixture.project, "a1.txt"))).toBe(false);
      }),
    gitTimeout,
  );

  it.effect(
    "merges Goals started in different worktrees of one repository into the same branch one at a time",
    () =>
      Effect.gen(function* () {
        const fixture = yield* boardFixture;
        const write = yield* writer;
        const path = yield* Path.Path;
        const thread = path.join(fixture.home, "thread");
        yield* git(fixture.project, "worktree", "add", "--quiet", "-b", "thread", thread);
        const entered = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const checks = yield* Ref.make(Arr.empty<string>());
        const run = yield* openBoardOwner(fixture, yield* Effect.scope, {
          cores: 4,
          agent: (agent) =>
            Effect.as(write(agent, `${agent.goalTask.id}.txt`, `${agent.goalTask.id}\n`), finished),
          verifyGoal: (input) =>
            Effect.gen(function* () {
              const before = yield* Ref.getAndUpdate(checks, Arr.append(input.goalInstanceId));
              if (before.length === 0) {
                yield* Deferred.succeed(entered, undefined);
                yield* Deferred.await(release);
              }
              return passed;
            }),
        });
        yield* run(
          Effect.gen(function* () {
            const goalOrchestration = yield* GoalOrchestration;
            const project = yield* (yield* Projects).add(fixture.project);
            yield* (yield* GoalMergeSettingsStore).setProtectedBranches(project.id, []);
            // Goal A starts in the worktree while `thread` is checked out there. The branch then
            // moves to the main worktree, where Goal B starts: two folders, one target branch.
            const goalA = yield* executingSession(project.id, [goalTask("a1")], {}, thread);
            const goalB = yield* executingSession(project.id, [goalTask("b1")]);
            yield* goalOrchestration.start(goalA.sessionId);
            yield* git(thread, "checkout", "--quiet", "--detach");
            yield* git(fixture.project, "checkout", "--quiet", "thread");
            yield* goalOrchestration.start(goalB.sessionId);
            yield* Deferred.await(entered);
            const [first] = yield* Ref.get(checks);
            const [other, otherSession] =
              first === goalA.goalInstanceId
                ? [goalB.goalInstanceId, goalB.sessionId]
                : [goalA.goalInstanceId, goalA.sessionId];
            yield* waitForGoalTasks(otherSession, (goalTasks) =>
              goalTasks.every((goalTask) => goalTask.status === "done"),
            );
            // The other Goal's Goal tasks are done, but its merge waits for the first one's.
            yield* Effect.sleep("300 millis");
            expect(yield* Ref.get(checks)).toHaveLength(1);
            yield* Deferred.succeed(release, undefined);
            yield* eventually(mergeOf(other), mergeIs("Merged"));
            expect(GoalMergeState.guards.Merged(yield* mergeOf(first ?? ""))).toBe(true);
          }),
        );
        expect(yield* git(fixture.project, "show", "thread:a1.txt")).toBe("a1");
        expect(yield* git(fixture.project, "show", "thread:b1.txt")).toBe("b1");
      }),
    gitTimeout,
  );

  it.effect("keeps the wiki Overlay on PullRequestCreated and discards it on Stopped", () =>
    Effect.gen(function* () {
      const fixture = yield* boardFixture;
      const run = yield* openBoardOwner(fixture, yield* Effect.scope, {
        agent: () => Effect.succeed(finished),
      });
      yield* run(
        Effect.gen(function* () {
          const board = yield* executingPlan(fixture, [goalTask("a1")]);
          const goal = board.goalInstanceId;
          yield* openOverlay(board.projectId, goal);
          const before = yield* overlayStatus(board.projectId, goal);
          const follow = (state: GoalMergeState) =>
            followMergeInWiki({ goalInstanceId: goal, state }).pipe(
              Effect.provideServiceEffect(Wiki, ownWiki),
              Effect.scoped,
            );

          yield* follow(GoalMergeState.cases.PullRequestCreated.make({ url: "https://pr" }));
          expect(yield* overlayStatus(board.projectId, goal)).toEqual(before);
          yield* follow(GoalMergeState.cases.Stopped.make({ reason: "goal_replaced" }));
          expect(yield* overlayStatus(board.projectId, goal)).toEqual({ ...before, active: false });
        }),
      );
    }),
  );

  it.effect(
    "asks a person on the 2nd spec verification rejection in a row and follows the answer",
    () =>
      Effect.gen(function* () {
        const fixture = yield* boardFixture;
        const write = yield* writer;
        const specRejected = VerificationResult.Failed({
          failure: VerdictFailure.cases.Rejected.make({
            note: "signature differs",
            specVerification: {
              verification: "wiki_rule",
              specSummary: "orders are placed once",
              extractedSignature: "export declare const place: () => void;",
              rejectionReason: "signature differs",
            },
          }),
        });
        const verdicts = yield* Ref.make<ReadonlyArray<VerificationResult>>([specRejected]);
        const calls = yield* Ref.make(0);
        const run = yield* openBoardOwner(fixture, yield* Effect.scope, {
          agent: (agent) => Effect.as(write(agent, "a1.txt", "a1\n"), finished),
          verifyGoal: () =>
            Effect.andThen(
              Ref.update(calls, Num.increment),
              Ref.modify(verdicts, ([next, ...rest]) => [next ?? passed, rest]),
            ),
        });
        yield* run(
          Effect.gen(function* () {
            const mergeSettingsStore = yield* GoalMergeSettingsStore;
            const decisions = yield* DeveloperDecisions;
            const goalOrchestration = yield* GoalOrchestration;
            const board = yield* executingPlan(fixture, [goalTask("a1")]);
            const goal = board.goalInstanceId;
            yield* mergeSettingsStore.setProtectedBranches(board.projectId, []);
            yield* openOverlay(board.projectId, goal);
            yield* approveOverlay(board.projectId, goal);
            const rejections = mergeSettingsStore.specRejections(goal);
            const checked = (count: number) =>
              eventually(
                Effect.all([Ref.get(calls), mergeOf(goal)], { concurrency: 1 }),
                ([seen, state]) => seen >= count && state !== null && !mergeIs("Verifying")(state),
              );
            /** Verifies the Goal branch again with `verdict`, as a new Goal branch commit would. */
            const checkAgain = (verdict: VerificationResult) =>
              Effect.gen(function* () {
                const count = (yield* Ref.get(calls)) + 1;
                yield* Ref.set(verdicts, [verdict]);
                yield* mergeSettingsStore.setMerge(goal, null);
                yield* goalOrchestration.poke(goal);
                return yield* checked(count);
              });
            const pendingSpec = eventually(decisions.pending(board.sessionId), (pending) =>
              pending.some((request) => DecisionKind.guards.SpecVerificationRejected(request.kind)),
            );

            yield* goalOrchestration.start(board.sessionId);
            yield* checked(1);
            // 1st: the planner's goal_verification_failed, no person.
            expect(mergeIs("VerifyFailed")(yield* mergeOf(goal))).toBe(true);
            expect(yield* rejections).toBe(1);
            // No verdict and a rejection without a spec verification leave the count.
            yield* checkAgain(
              VerificationResult.Failed({ failure: VerdictFailure.cases.NoVerdict.make({}) }),
            );
            yield* checkAgain(
              VerificationResult.Failed({
                failure: VerdictFailure.cases.Rejected.make({ note: "no" }),
              }),
            );
            expect(yield* rejections).toBe(1);
            // 2nd in a row: a Goal-level request, in the existing AwaitingDecision state.
            const [first] = yield* checkAgain(specRejected).pipe(Effect.andThen(pendingSpec));
            expect(first?.goalTaskId).toBe(goalWideDecisionId);
            expect(first?.kind).toMatchObject({ verification: "wiki_rule", rejections: 2 });
            expect(mergeIs("AwaitingDecision")(yield* mergeOf(goal))).toBe(true);
            if (first === undefined) return;
            yield* decisions.answer({
              ...first,
              answer: DecisionAnswer.cases.SpecVerificationRejected.make({ choice: "redesign" }),
            });
            yield* goalOrchestration.poke(goal);
            yield* eventually(mergeOf(goal), mergeIs("VerifyFailed"));
            expect(yield* rejections).toBe(0);
            // Two more in a row ask again, as a new request.
            yield* checkAgain(specRejected);
            const [second] = yield* checkAgain(specRejected).pipe(Effect.andThen(pendingSpec));
            expect(second?.requestId).not.toBe(first.requestId);
            if (second === undefined) return;
            yield* decisions.answer({
              ...second,
              answer: DecisionAnswer.cases.SpecVerificationRejected.make({ choice: "update_wiki" }),
            });
            yield* goalOrchestration.poke(goal);
            yield* eventually(mergeOf(goal), mergeIs("VerifyFailed"));
            expect(yield* rejections).toBe(0);
            const overlay = yield* Effect.scoped(
              Effect.flatMap(ownWiki, (wiki) => wiki.activeOverlay(board.projectId, goal)),
            );
            expect(Option.map(overlay, ({ status }) => status)).toEqual(Option.some("draft"));
            // A pass starts the count over.
            yield* checkAgain(specRejected);
            expect(yield* rejections).toBe(1);
            yield* checkAgain(passed);
            expect(yield* rejections).toBe(0);
          }),
        );
      }),
    gitTimeout,
  );

  it.effect(
    "checks the same Goal head again once the spec is locked again after update_wiki",
    () =>
      Effect.gen(function* () {
        const fixture = yield* boardFixture;
        const write = yield* writer;
        const headOf = yield* headReader;
        const specRejected = VerificationResult.Failed({
          failure: VerdictFailure.cases.Rejected.make({
            note: "orders placed twice",
            specVerification: {
              verification: "behavioral_test",
              specSummary: "orders are placed once",
              extractedSignature: "",
              rejectionReason: "orders placed twice",
            },
          }),
        });
        const verdicts = yield* Ref.make<ReadonlyArray<VerificationResult>>([
          specRejected,
          specRejected,
          specRejected,
          VerificationResult.Failed({
            failure: VerdictFailure.cases.Rejected.make({ note: "no" }),
          }),
        ]);
        const heads = yield* Ref.make<ReadonlyArray<string>>([]);
        const run = yield* openBoardOwner(fixture, yield* Effect.scope, {
          agent: (agent) => Effect.as(write(agent, "a1.txt", "a1\n"), finished),
          verifyGoal: (input) =>
            Effect.gen(function* () {
              const head = yield* headOf(input.worktree.toolRoot);
              yield* Ref.update(heads, (list) => [...list, head]);
              return yield* Ref.modify(verdicts, ([next, ...rest]) => [next ?? passed, rest]);
            }),
        });
        yield* run(
          Effect.gen(function* () {
            const mergeSettingsStore = yield* GoalMergeSettingsStore;
            const decisions = yield* DeveloperDecisions;
            const goalOrchestration = yield* GoalOrchestration;
            const goalMergeQueue = yield* GoalMergeQueue;
            const board = yield* executingPlan(fixture, [goalTask("a1")]);
            const goal = board.goalInstanceId;
            yield* mergeSettingsStore.setProtectedBranches(board.projectId, []);
            yield* openOverlay(board.projectId, goal);
            yield* approveOverlay(board.projectId, goal);
            const checked = (count: number) =>
              eventually(
                Effect.all([Ref.get(heads), mergeOf(goal)], { concurrency: 1 }),
                ([seen, state]) =>
                  seen.length >= count && state !== null && !mergeIs("Verifying")(state),
              );
            yield* goalOrchestration.start(board.sessionId);
            yield* checked(1);
            // The 2nd spec verification rejection in a row asks a person, who updates the wiki.
            yield* mergeSettingsStore.setMerge(goal, null);
            yield* goalOrchestration.poke(goal);
            const [request] = yield* eventually(decisions.pending(board.sessionId), (pending) =>
              pending.some((found) => DecisionKind.guards.SpecVerificationRejected(found.kind)),
            );
            if (request === undefined) return;
            yield* decisions.answer({
              ...request,
              answer: DecisionAnswer.cases.SpecVerificationRejected.make({ choice: "update_wiki" }),
            });
            yield* goalOrchestration.poke(goal);
            yield* eventually(mergeOf(goal), mergeIs("VerifyFailed"));
            // Asking for it again locks the draft spec again and verifies the same head.
            expect(
              yield* goalOrchestration.retryVerification(board.sessionId, () => false),
            ).toMatchObject({ rerun: 1 });
            yield* checked(3);
            // A spec verification rejection under a locked spec is verified again at the same head
            // too.
            yield* goalOrchestration.retryVerification(board.sessionId, () => false);
            yield* checked(4);
            // approve (edit_wiki_overlay) asks the Goal Merge queue to check again.
            yield* goalMergeQueue.reverify(goal);
            yield* answerGoalMergeReview(board, "merge");
            yield* eventually(mergeOf(goal), mergeIs("Merged"));
            const seen = yield* Ref.get(heads);
            expect(seen.length).toBe(5);
            expect(Arr.dedupe(seen).length).toBe(1);
          }),
        );
      }),
    gitTimeout,
  );

  it.effect(
    "never merges a Goal whose draft spec cannot be locked again",
    () =>
      Effect.gen(function* () {
        const fixture = yield* boardFixture;
        const write = yield* writer;
        const calls = yield* Ref.make(0);
        const started = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const run = yield* openBoardOwner(fixture, yield* Effect.scope, {
          agent: (agent) =>
            Effect.gen(function* () {
              yield* Deferred.succeed(started, undefined);
              yield* Deferred.await(release);
              yield* write(agent, "a1.txt", "a1\n");
              return finished;
            }),
          verifyGoal: () => Effect.as(Ref.update(calls, Num.increment), passed),
        });
        const before = yield* git(fixture.project, "rev-parse", "main");
        yield* run(
          Effect.gen(function* () {
            const mergeSettingsStore = yield* GoalMergeSettingsStore;
            const board = yield* executingPlan(fixture, [goalTask("a1")]);
            const goal = board.goalInstanceId;
            yield* mergeSettingsStore.setProtectedBranches(board.projectId, []);
            yield* openOverlay(board.projectId, goal);
            yield* approveOverlay(board.projectId, goal);
            yield* (yield* GoalOrchestration).start(board.sessionId);
            yield* Deferred.await(started);
            // The spec is reopened and left with no page, rule or ADR, so it cannot be locked.
            yield* Effect.scoped(
              Effect.flatMap(ownWiki, (wiki) =>
                Effect.andThen(
                  wiki.reopenOverlay(goal),
                  wiki.overlay.deleteDomainPage(board.projectId, goal, "order"),
                ),
              ),
            );
            yield* Deferred.succeed(release, undefined);
            const state = yield* eventually(mergeOf(goal), mergeIs("VerifyFailed"));
            expect(
              GoalMergeState.guards.VerifyFailed(state) &&
                VerdictFailure.guards.Rejected(state.verdict) &&
                state.verdict.specVerification === undefined,
            ).toBe(true);
            expect(yield* mergeSettingsStore.specRejections(goal)).toBe(0);
            expect(yield* Ref.get(calls)).toBe(0);
          }),
        );
        expect(yield* git(fixture.project, "rev-parse", "main")).toBe(before);
      }),
    gitTimeout,
  );

  it.effect(
    "drops a Goal Verification an answer to be reconciled came in during, and verifies again after it",
    () =>
      Effect.gen(function* () {
        const fixture = yield* boardFixture;
        const write = yield* writer;
        const calls = yield* Ref.make(0);
        const entered = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const run = yield* openBoardOwner(fixture, yield* Effect.scope, {
          agent: (agent) => Effect.as(write(agent, "a1.txt", "a1\n"), finished),
          verifyGoal: () =>
            Effect.gen(function* () {
              if ((yield* Ref.getAndUpdate(calls, Num.increment)) === 0) {
                yield* Deferred.succeed(entered, undefined);
                yield* Deferred.await(release);
              }
              return passed;
            }),
        });
        yield* run(
          Effect.gen(function* () {
            const store = yield* DomainQuestions;
            const mergeSettingsStore = yield* GoalMergeSettingsStore;
            const board = yield* executingPlan(fixture, [goalTask("a1")]);
            const goal = board.goalInstanceId;
            yield* mergeSettingsStore.setProtectedBranches(board.projectId, []);
            yield* store.saveQuestion(board.projectId, goal, refundQuestion);
            yield* (yield* GoalOrchestration).start(board.sessionId);
            yield* Deferred.await(entered);
            expect(yield* mergeOf(goal)).toSatisfy(mergeIs("Verifying"));
            yield* store.saveAnswer(board.projectId, goal, refundQuestion.questionId, {
              choiceId: "later",
              resolution: "reconciling",
              answeredAt: "2026-12-18T00:00:00.000Z",
            });
            yield* Deferred.succeed(release, undefined);
            yield* eventually(mergeOf(goal), (state) => state === null);
            const schedule = yield* mergeSettingsStore.get(goal);
            expect(Option.map(schedule, (found) => found.verifiedHead)).toEqual(Option.some(null));
            expect(yield* goalMergeReviewsOf(board.sessionId, goal)).toEqual([]);

            yield* (yield* BoardEdits).markReconciled(
              { sessionId: board.sessionId, reconciledGoalTaskIds: [] },
              BoardAuthor.cases.Run.make({ runId: "planner-run" }),
            );
            yield* answerGoalMergeReview(board, "merge");
            yield* eventually(mergeOf(goal), mergeIs("Merged"));
            expect(yield* Ref.get(calls)).toBe(2);
          }).pipe(withQuestions),
        );
      }),
    gitTimeout,
  );
});
