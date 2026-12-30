import * as Num from "effect/Number";
import {
  Array as Arr,
  Deferred,
  Effect,
  HashMap,
  Option,
  Path,
  Ref,
  Schedule,
  Stream,
} from "effect";
import { SqlClient } from "effect/sql";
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
} from "../../src/testing/goal-board.ts";
import {
  GoalTaskAgentResult,
  type GoalTaskAgentRun,
} from "../../src/goal-board/goal-task-agent.ts";
import {
  GoalMergeState,
  GoalMergeSettingsRefused,
  GoalMergeSettingsStore,
} from "../../src/goal-board/goal-merge-settings.ts";
import {
  DecisionAnswer,
  DecisionKind,
  DeveloperDecisions,
} from "../../src/goal-board/developer-decision.ts";
import { GoalOrchestration } from "../../src/goal-board/goal-orchestration.ts";
import { ProjectScheduler } from "../../src/goal-board/project-scheduler.ts";

const finished: GoalTaskAgentResult = GoalTaskAgentResult.Finished({ report: "done" });

const eventually = <A, E, R>(check: Effect.Effect<A, E, R>, done: (value: A) => boolean) =>
  check.pipe(
    Effect.repeat({ until: done, schedule: Schedule.spaced("20 millis") }),
    Effect.timeout("15 seconds"),
  );

/** One gate per Goal task id; a Goal task's agent runs until its gate opens. */
const gates = (ids: readonly string[]) =>
  Effect.map(
    Effect.forEach(ids, () => Deferred.make<void>(), { concurrency: 1 }),
    (made) => {
      const byId = HashMap.fromIterable(Arr.zip(ids, made));
      return {
        wait: (id: string) =>
          Option.match(HashMap.get(byId, id), {
            onNone: () => Effect.void,
            onSome: Deferred.await,
          }),
        open: (id: string) =>
          Option.match(HashMap.get(byId, id), {
            onNone: () => Effect.void,
            onSome: (gate) => Deferred.succeed(gate, undefined),
          }),
      };
    },
  );

layer(boardTestLayer, { excludeTestServices: true })((it) => {
  it.effect(
    "starts Goal tasks in the priority tree's order and never runs more than the limit",
    () =>
      Effect.gen(function* () {
        const fixture = yield* boardFixture;
        const ids = ["a1", "a2", "a3", "b1", "b2", "b3"];
        const gate = yield* gates(ids);
        const started = yield* Ref.make<ReadonlyArray<string>>([]);
        const running = yield* Ref.make(0);
        const peak = yield* Ref.make(0);
        const run = yield* openBoardOwner(fixture, yield* Effect.scope, {
          // Four cores: two Goal tasks at once.
          cores: 4,
          agent: (agent: GoalTaskAgentRun) =>
            Effect.gen(function* () {
              yield* Ref.update(started, (list) => [...list, agent.goalTask.id]);
              const now = yield* Ref.updateAndGet(running, Num.increment);
              yield* Ref.update(peak, (most) => Math.max(most, now));
              yield* gate.wait(agent.goalTask.id);
              yield* Ref.update(running, Num.decrement);
              return finished;
            }),
        });
        yield* run(
          Effect.gen(function* () {
            const goalOrchestration = yield* GoalOrchestration;
            const scheduler = yield* ProjectScheduler;
            const first = yield* executingPlan(fixture, [
              goalTask("a1"),
              goalTask("a2"),
              goalTask("a3"),
            ]);
            yield* goalOrchestration.start(first.sessionId);
            yield* eventually(Ref.get(started), (list) => list.length === 2);
            const second = yield* executingSession(first.projectId, [
              goalTask("b1"),
              goalTask("b2"),
              goalTask("b3"),
            ]);
            yield* goalOrchestration.start(second.sessionId);
            // Nobody placed the Goals: the older one comes first. A person then puts the new Goal on
            // top, and each freed slot goes to its Goal tasks until it has none left to start.
            yield* scheduler.moveGoal(first.projectId, second.sessionId, first.sessionId);
            yield* Effect.forEach(
              [
                ["a1", "b1"],
                ["a2", "b2"],
                ["b1", "b3"],
                ["b2", "a3"],
              ] as const,
              Effect.fnUntraced(function* ([release, next]) {
                const before = (yield* Ref.get(started)).length;
                yield* gate.open(release);
                const list = yield* eventually(
                  Ref.get(started),
                  (now) => now.length === before + 1,
                );
                expect(list.at(-1)).toBe(next);
              }),
              { discard: true, concurrency: 1 },
            );
            yield* Effect.forEach(ids, gate.open, { discard: true, concurrency: 1 });
          }),
        );
        expect(yield* Ref.get(peak)).toBe(2);
      }),
  );

  it.effect("keeps a Goal that waits for another Goal off the slots until that Goal merges", () =>
    Effect.gen(function* () {
      const fixture = yield* boardFixture;
      const gate = yield* gates(["a1", "b1"]);
      const seen = yield* Ref.make(HashMap.empty<string, GoalMergeState | null>());
      // Where Goal A's merge stands; set once Goal A exists.
      const mergeOfA = yield* Ref.make<Effect.Effect<GoalMergeState | null>>(Effect.succeed(null));
      const run = yield* openBoardOwner(fixture, yield* Effect.scope, {
        cores: 4,
        agent: (agent) =>
          Effect.gen(function* () {
            const merge = yield* Effect.flatten(Ref.get(mergeOfA));
            yield* Ref.update(seen, HashMap.set(agent.goalTask.id, merge));
            yield* gate.wait(agent.goalTask.id);
            return finished;
          }),
      });
      yield* run(
        Effect.gen(function* () {
          const goalOrchestration = yield* GoalOrchestration;
          const mergeSettingsStore = yield* GoalMergeSettingsStore;
          const scheduler = yield* ProjectScheduler;
          const goalA = yield* executingPlan(fixture, [goalTask("a1")]);
          yield* Ref.set(
            mergeOfA,
            mergeSettingsStore
              .get(goalA.goalInstanceId)
              .pipe(
                Effect.map(Option.flatMap((schedule) => Option.fromNullishOr(schedule.merge))),
                Effect.map(Option.getOrNull),
                Effect.orDie,
              ),
          );
          yield* mergeSettingsStore.setProtectedBranches(goalA.projectId, []);
          yield* goalOrchestration.start(goalA.sessionId);
          yield* eventually(Ref.get(seen), HashMap.has("a1"));

          // B is told to wait for A before its board starts; C waits for A too.
          const goalB = yield* executingSession(goalA.projectId, [goalTask("b1")]);
          const goalC = yield* executingSession(goalA.projectId, [goalTask("c1")]);
          yield* Effect.forEach(
            [goalB, goalC],
            Effect.fnUntraced(function* (goal) {
              yield* mergeSettingsStore.register({
                goalInstanceId: goal.goalInstanceId,
                targetBranch: "main",
              });
              yield* scheduler.setDependencies(goal.goalInstanceId, [goalA.goalInstanceId]);
              yield* goalOrchestration.start(goal.sessionId);
            }),
            { discard: true, concurrency: 1 },
          );
          const cycle = yield* scheduler
            .setDependencies(goalA.goalInstanceId, [goalC.goalInstanceId])
            .pipe(Effect.flip);
          expect(cycle).toBeInstanceOf(GoalMergeSettingsRefused);
          expect(cycle).toMatchObject({ reason: "dependency_cycle" });
          const refusal = (dependsOn: ReadonlyArray<string>) =>
            scheduler.setDependencies(goalB.goalInstanceId, dependsOn).pipe(Effect.flip);
          expect(yield* refusal(["goal-nobody-scheduled"])).toMatchObject({
            reason: "goal_missing",
          });
          expect(yield* refusal([goalB.goalInstanceId])).toMatchObject({
            reason: "self_dependency",
          });
          expect(yield* mergeSettingsStore.dependenciesOf(goalB.goalInstanceId)).toEqual([
            goalA.goalInstanceId,
          ]);
          expect(yield* mergeSettingsStore.unreleasedDependencies(goalC.goalInstanceId)).toEqual([
            goalA.goalInstanceId,
          ]);
          expect(
            (yield* mergeSettingsStore.otherGoalsOf(goalB.goalInstanceId, goalA.projectId)).map(
              (other) => [other.goalInstanceId, other.sessionId],
            ),
          ).toEqual([
            [goalA.goalInstanceId, goalA.sessionId],
            [goalC.goalInstanceId, goalC.sessionId],
          ]);

          // A leftover dependency of a Goal no longer scheduled makes no cycle.
          const sql = yield* SqlClient.SqlClient;
          yield* sql`INSERT INTO goal_dependencies (goal_instance_id, depends_on, created_at)
              VALUES (${goalC.goalInstanceId}, 'goal-unscheduled', 0),
                ('goal-unscheduled', ${goalB.goalInstanceId}, 0)`;
          expect(
            yield* scheduler.setDependencies(goalB.goalInstanceId, [goalC.goalInstanceId]),
          ).toEqual([goalC.goalInstanceId]);
          yield* sql`DELETE FROM goal_dependencies
              WHERE 'goal-unscheduled' IN (goal_instance_id, depends_on)`;

          // A person lifts B's wait: B runs while A has not merged.
          yield* scheduler.setDependencies(goalB.goalInstanceId, []);
          yield* eventually(Ref.get(seen), HashMap.has("b1"));
          expect(Option.getOrUndefined(HashMap.get(yield* Ref.get(seen), "b1"))).toBeNull();
          expect(HashMap.has(yield* Ref.get(seen), "c1")).toBe(false);

          // A merges into main and C continues on its own.
          yield* gate.open("a1");
          yield* eventually(Ref.get(seen), HashMap.has("c1"));
          expect(
            GoalMergeState.guards.Merged(
              Option.getOrUndefined(HashMap.get(yield* Ref.get(seen), "c1")),
            ),
          ).toBe(true);
          yield* gate.open("b1");
        }),
      );
    }),
  );

  it.effect(
    "holds a Goal task back for an overlapping Goal task of a Goal started in another worktree of the repository",
    () =>
      Effect.gen(function* () {
        const fixture = yield* boardFixture;
        const path = yield* Path.Path;
        const thread = path.join(fixture.home, "thread");
        yield* git(fixture.project, "worktree", "add", "--quiet", "-b", "thread", thread);
        const gate = yield* gates(["a1"]);
        const started = yield* Ref.make<ReadonlyArray<string>>([]);
        const run = yield* openBoardOwner(fixture, yield* Effect.scope, {
          cores: 4,
          agent: (agent) =>
            Effect.gen(function* () {
              yield* Ref.update(started, (list) => [...list, agent.goalTask.id]);
              yield* gate.wait(agent.goalTask.id);
              return finished;
            }),
        });
        yield* run(
          Effect.gen(function* () {
            const goalOrchestration = yield* GoalOrchestration;
            const scheduler = yield* ProjectScheduler;
            const goalA = yield* executingPlan(fixture, [goalTask("a1")], {
              a1: ["src/shared.ts"],
            });
            yield* goalOrchestration.start(goalA.sessionId);
            yield* eventually(Ref.get(started), (list) => list.includes("a1"));
            // Goal B's conversation runs in a linked worktree: another folder, the same files.
            const goalB = yield* executingSession(
              goalA.projectId,
              [goalTask("b1")],
              { b1: ["src/shared.ts"] },
              thread,
            );
            yield* goalOrchestration.start(goalB.sessionId);
            const notice = `${goalB.goalInstanceId}/b1~${goalA.goalInstanceId}/a1`;
            yield* eventually(scheduler.notices(goalB.goalInstanceId), (keys) =>
              keys.includes(notice),
            );
            expect(yield* Ref.get(started)).toEqual(["a1"]);
            yield* gate.open("a1");
          }),
        );
      }),
  );

  it.effect(
    "tells both Goals about overlapping files and asks a person when the other Goal is unmerged",
    () =>
      Effect.gen(function* () {
        const fixture = yield* boardFixture;
        const gate = yield* gates(["a1"]);
        const started = yield* Ref.make<ReadonlyArray<string>>([]);
        const run = yield* openBoardOwner(fixture, yield* Effect.scope, {
          cores: 4,
          agent: (agent) =>
            Effect.gen(function* () {
              yield* Ref.update(started, (list) => [...list, agent.goalTask.id]);
              yield* gate.wait(agent.goalTask.id);
              return finished;
            }),
        });
        yield* run(
          Effect.gen(function* () {
            const goalOrchestration = yield* GoalOrchestration;
            const scheduler = yield* ProjectScheduler;
            const decisions = yield* DeveloperDecisions;
            const goalA = yield* executingPlan(fixture, [goalTask("a1")], {
              a1: ["src/shared.ts"],
            });
            yield* goalOrchestration.start(goalA.sessionId);
            yield* eventually(Ref.get(started), (list) => list.includes("a1"));
            const goalB = yield* executingSession(goalA.projectId, [goalTask("b1")], {
              b1: ["src/shared.ts"],
            });
            yield* goalOrchestration.start(goalB.sessionId);

            // A's Goal task runs: B's Goal task waits, and both boards hold the notice.
            const notice = `${goalB.goalInstanceId}/b1~${goalA.goalInstanceId}/a1`;
            yield* eventually(scheduler.notices(goalA.goalInstanceId), (keys) =>
              keys.includes(notice),
            );
            expect(yield* scheduler.notices(goalB.goalInstanceId)).toEqual([notice]);
            expect(yield* Ref.get(started)).toEqual(["a1"]);

            // A's Goal task is done but main is protected, so A stays unmerged: a person picks the order.
            yield* gate.open("a1");
            const [request] = yield* eventually(decisions.pending(goalB.sessionId), (pending) =>
              pending.some((item) => DecisionKind.guards.FileOverlap(item.kind)),
            );
            expect(request?.kind).toEqual(
              DecisionKind.cases.FileOverlap.make({
                otherGoalInstanceId: goalA.goalInstanceId,
                otherGoalTaskId: "a1",
                files: ["src/shared.ts"],
              }),
            );
            if (request === undefined) return;
            yield* decisions.answer({
              ...request,
              answer: DecisionAnswer.cases.FileOverlap.make({ choice: "proceed" }),
            });
            yield* goalOrchestration.poke(goalB.goalInstanceId);
            yield* eventually(Ref.get(started), (list) => list.includes("b1"));
          }),
        );
      }),
  );

  it.effect(
    "wakes the other board for a notice only when the previous look did not record it",
    () =>
      Effect.gen(function* () {
        const fixture = yield* boardFixture;
        const run = yield* openBoardOwner(fixture, yield* Effect.scope, {
          agent: () => Effect.succeed(finished),
        });
        yield* run(
          Effect.gen(function* () {
            const scheduler = yield* ProjectScheduler;
            const woken = yield* Ref.make<ReadonlyArray<string>>([]);
            yield* Effect.forkChild(
              Stream.runForEach(scheduler.wakeups, (id) =>
                Ref.update(woken, (ids) => [...ids, id]),
              ),
            );
            // A cleared notice is new every time; repeat it until the listener hears one.
            yield* eventually(
              Effect.andThen(
                Effect.andThen(
                  scheduler.clearNotices("probe"),
                  scheduler.notice("probe", "p", {
                    otherGoalInstanceId: "listening",
                    otherGoalTaskId: "p",
                  }),
                ),
                Ref.getAndSet(woken, []),
              ),
              (ids) => ids.includes("listening"),
            );
            yield* Ref.set(woken, []);

            const waitOnA = { otherGoalInstanceId: "goal-a", otherGoalTaskId: "a1" };
            const look = (record: boolean) =>
              Effect.andThen(
                scheduler.reviewNotices("goal-b"),
                Effect.when(scheduler.notice("goal-b", "b1", waitOnA), Effect.succeed(record)),
              );
            yield* look(true);
            // The next look finds the same Goal task waiting: the other board heard about it already.
            yield* look(true);
            yield* look(true);
            expect(yield* scheduler.notices("goal-a")).toEqual(["goal-b/b1~goal-a/a1"]);
            // A look that no longer finds it hides it; a later look finding it again is news.
            yield* look(false);
            expect(yield* scheduler.notices("goal-a")).toEqual([]);
            yield* look(true);
            // The last wake marks the end of what this test sent.
            yield* scheduler.notice("goal-c", "c1", {
              otherGoalInstanceId: "goal-d",
              otherGoalTaskId: "d1",
            });
            const ids = yield* eventually(Ref.get(woken), (ids) => ids.includes("goal-d"));
            expect(ids.filter((id) => id !== "listening")).toEqual(["goal-a", "goal-a", "goal-d"]);
          }),
        );
      }),
  );
});
