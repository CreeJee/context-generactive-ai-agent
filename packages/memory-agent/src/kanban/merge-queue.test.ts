import {
  Array as Arr,
  Context,
  Deferred,
  Effect,
  FileSystem,
  Layer,
  Option,
  Path,
  Ref,
  Schedule,
} from "effect";
import type { ChildProcessSpawner } from "effect/process";
import { expect } from "vite-plus/test";
import { layer } from "@effect/vitest";
import {
  card,
  executingPlan,
  executingSession,
  git,
  kanbanFixture,
  kanbanTestLayer,
  openKanbanOwner,
  waitForCards,
  type KanbanFixture,
} from "../testing/kanban.ts";
import {
  CardAgentOutcome,
  CardVerdict,
  type CardAgentRun,
  type GoalConflictResolution,
} from "./card-agent.ts";
import { GoalMergeState, GoalSchedules } from "./goal-schedules.ts";
import {
  DecisionAnswer,
  DecisionKind,
  goalDecisionCardId,
  HumanDecisions,
} from "./human-decision.ts";
import { KanbanOrchestrator } from "./orchestrator.ts";
import { Projects } from "../projects/projects.ts";
import { Wiki } from "../wiki/wiki.ts";
import { VerdictFailure } from "./failures.ts";
import { followMergeInWiki, GoalMerges } from "./merge-queue.ts";
import { CardAttempts } from "./card-attempts.ts";

const finished: CardAgentOutcome = CardAgentOutcome.Finished({ report: "done" });
const passed: CardVerdict = CardVerdict.Passed({ evidence: ["checked"] });

// These tests run real git repositories and worktrees; beside other test files they pass 5s.
const gitTimeout = { timeout: 30_000 };

const eventually = <A, E, R>(check: Effect.Effect<A, E, R>, done: (value: A) => boolean) =>
  check.pipe(
    Effect.repeat({ until: done, schedule: Schedule.spaced("20 millis") }),
    Effect.timeout("15 seconds"),
  );

/** Writes a file in the card's worktree, as the card's agent would. */
const writer = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  return (agent: CardAgentRun, file: string, text: string) =>
    Effect.gen(function* () {
      const target = path.join(agent.worktree.toolRoot, file);
      yield* fs.makeDirectory(path.dirname(target), { recursive: true });
      yield* fs.writeFileString(target, text);
    }).pipe(Effect.orDie);
});

/** Commits a file on the user's checked-out main branch, as the user would. */
const userCommit = (fixture: KanbanFixture, file: string, text: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    yield* fs.writeFileString(path.join(fixture.project, file), text);
    yield* git(fixture.project, "add", file);
    yield* git(fixture.project, "commit", "--quiet", "-m", `user ${file}`);
    return yield* git(fixture.project, "rev-parse", "HEAD");
  });

/** Reads a checkout's HEAD from inside a verifier, with the test's node services. */
const headReader = Effect.map(
  Effect.context<ChildProcessSpawner.ChildProcessSpawner>(),
  (context) => (folder: string) =>
    git(folder, "rev-parse", "HEAD").pipe(Effect.provideContext(context), Effect.orDie),
);

const mergeOf = (goalInstanceId: string) =>
  Effect.map(
    GoalSchedules.use((schedules) => schedules.get(goalInstanceId)),
    (found): GoalMergeState | null => Option.getOrNull(Option.map(found, (s) => s.merge)),
  );

/** Opens the Goal's wiki Overlay with one domain page, as a Goal that changed the wiki would. */
const ownWiki = Effect.map(Layer.build(Wiki.layer), (context) => Context.get(context, Wiki));

const openOverlay = (projectId: string, goalInstanceId: string) =>
  Effect.scoped(
    Effect.flatMap(ownWiki, (wiki) =>
      wiki.putDomainPage(projectId, goalInstanceId, { slug: "order", title: "주문", summary: "" }),
    ),
  );

/** Locks the Overlay as approved, as Workflows.move("run") does before a Goal starts. */
const approveOverlay = (projectId: string, goalInstanceId: string) =>
  Effect.scoped(Effect.flatMap(ownWiki, (wiki) => wiki.approveOverlay(projectId, goalInstanceId)));

const overlayStatus = (projectId: string, goalInstanceId: string) =>
  Effect.scoped(
    Effect.flatMap(ownWiki, (wiki) =>
      Effect.all({
        active: Effect.map(wiki.activeOverlay(projectId, goalInstanceId), Option.isSome),
        baseRevision: Effect.map(wiki.readView(projectId, null), (view) => view.baseRevision),
      }),
    ),
  );

const mergeIs =
  (tag: keyof typeof GoalMergeState.cases) =>
  (state: GoalMergeState | null): boolean =>
    GoalMergeState.guards[tag](state);

layer(kanbanTestLayer, { excludeTestServices: true })((it) => {
  it.effect(
    "takes in a user branch that moved during the Goal check and checks again",
    () =>
      Effect.gen(function* () {
        const fixture = yield* kanbanFixture;
        const write = yield* writer;
        const entered = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const heads = yield* Ref.make<ReadonlyArray<string>>([]);
        const headOf = yield* headReader;
        const run = yield* openKanbanOwner(fixture, yield* Effect.scope, {
          agent: (agent) => Effect.as(write(agent, "a1.txt", "a1\n"), finished),
          verifyGoal: (input) =>
            Effect.gen(function* () {
              const head = yield* headOf(input.checkout.toolRoot);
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
            const board = yield* executingPlan(fixture, [card("a1")]);
            yield* (yield* GoalSchedules).setProtectedBranches(board.projectId, []);
            yield* openOverlay(board.projectId, board.goalInstanceId);
            yield* approveOverlay(board.projectId, board.goalInstanceId);
            const before = yield* overlayStatus(board.projectId, board.goalInstanceId);
            yield* (yield* KanbanOrchestrator).start(board.sessionId);
            yield* Deferred.await(entered);
            const user = yield* userCommit(fixture, "user.txt", "user\n");
            yield* Deferred.succeed(release, undefined);
            yield* eventually(mergeOf(board.goalInstanceId), mergeIs("Merged"));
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
        const fixture = yield* kanbanFixture;
        const write = yield* writer;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const gate = yield* Deferred.make<void>();
        const started = yield* Deferred.make<void>();
        const asked = yield* Ref.make(Arr.empty<GoalConflictResolution>());
        const checked = yield* Ref.make(Arr.empty<string>());
        const readHead = yield* headReader;
        const run = yield* openKanbanOwner(fixture, yield* Effect.scope, {
          agent: (agent) =>
            Effect.gen(function* () {
              yield* Deferred.succeed(started, undefined);
              yield* Deferred.await(gate);
              yield* write(agent, "a.txt", "card\n");
              return finished;
            }),
          resolveConflict: (input) =>
            Effect.gen(function* () {
              yield* Ref.update(asked, Arr.append(input));
              yield* fs
                .writeFileString(path.join(input.checkout.toolRoot, "a.txt"), "card\nuser\n")
                .pipe(Effect.orDie);
              return finished;
            }),
          verifyGoal: (input) =>
            Effect.gen(function* () {
              yield* Ref.update(checked, Arr.append(yield* readHead(input.checkout.toolRoot)));
              return passed;
            }),
        });
        yield* run(
          Effect.gen(function* () {
            const board = yield* executingPlan(fixture, [card("a1")]);
            yield* (yield* GoalSchedules).setProtectedBranches(board.projectId, []);
            yield* (yield* KanbanOrchestrator).start(board.sessionId);
            yield* Deferred.await(started);
            const user = yield* userCommit(fixture, "a.txt", "user\n");
            yield* Deferred.succeed(gate, undefined);
            yield* eventually(mergeOf(board.goalInstanceId), mergeIs("Merged"));
            expect(yield* (yield* HumanDecisions).pending(board.sessionId)).toEqual([]);
            // The resolved merge holds the user's commit, was checked, and is what main is now.
            const main = yield* git(fixture.project, "rev-parse", "main");
            yield* git(fixture.project, "merge-base", "--is-ancestor", user, main);
            expect(yield* Ref.get(checked)).toContain(main);
            expect(yield* git(fixture.project, "show", "main:a.txt")).toBe("card\nuser");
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
        const fixture = yield* kanbanFixture;
        const write = yield* writer;
        const gate = yield* Deferred.make<void>();
        const started = yield* Deferred.make<void>();
        const notes = yield* Ref.make(Arr.empty<ReadonlyArray<string>>());
        const run = yield* openKanbanOwner(fixture, yield* Effect.scope, {
          agent: (agent) =>
            Effect.gen(function* () {
              yield* Deferred.succeed(started, undefined);
              yield* Deferred.await(gate);
              yield* write(agent, "a.txt", "card\n");
              return finished;
            }),
          // Reports done without touching the markers.
          resolveConflict: (input) =>
            Effect.as(Ref.update(notes, Arr.append(input.notes)), finished),
        });
        yield* run(
          Effect.gen(function* () {
            const board = yield* executingPlan(fixture, [card("a1")]);
            yield* (yield* GoalSchedules).setProtectedBranches(board.projectId, []);
            yield* (yield* KanbanOrchestrator).start(board.sessionId);
            yield* Deferred.await(started);
            const user = yield* userCommit(fixture, "a.txt", "user\n");
            yield* Deferred.succeed(gate, undefined);
            const [request] = yield* eventually(
              (yield* HumanDecisions).pending(board.sessionId),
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
        const fixture = yield* kanbanFixture;
        const write = yield* writer;
        const gate = yield* Deferred.make<void>();
        const started = yield* Deferred.make<void>();
        const run = yield* openKanbanOwner(fixture, yield* Effect.scope, {
          agent: (agent) =>
            Effect.gen(function* () {
              yield* Deferred.succeed(started, undefined);
              yield* Deferred.await(gate);
              yield* write(agent, "a.txt", "card\n");
              return finished;
            }),
        });
        yield* run(
          Effect.gen(function* () {
            const board = yield* executingPlan(fixture, [card("a1")]);
            yield* (yield* GoalSchedules).setProtectedBranches(board.projectId, []);
            yield* (yield* KanbanOrchestrator).start(board.sessionId);
            yield* Deferred.await(started);
            const user = yield* userCommit(fixture, "a.txt", "user\n");
            yield* Deferred.succeed(gate, undefined);
            const [request] = yield* eventually(
              (yield* HumanDecisions).pending(board.sessionId),
              (pending) => pending.length > 0,
            );
            expect(request).toMatchObject({
              cardId: goalDecisionCardId,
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
        const fixture = yield* kanbanFixture;
        const write = yield* writer;
        const run = yield* openKanbanOwner(fixture, yield* Effect.scope, {
          agent: (agent) => Effect.as(write(agent, "a1.txt", "a1\n"), finished),
        });
        const before = yield* git(fixture.project, "rev-parse", "main");
        yield* run(
          Effect.gen(function* () {
            const decisions = yield* HumanDecisions;
            // main is protected unless the project says otherwise.
            const board = yield* executingPlan(fixture, [card("a1")]);
            yield* openOverlay(board.projectId, board.goalInstanceId);
            yield* approveOverlay(board.projectId, board.goalInstanceId);
            const wikiBefore = yield* overlayStatus(board.projectId, board.goalInstanceId);
            yield* (yield* KanbanOrchestrator).start(board.sessionId);
            const [request] = yield* eventually(
              decisions.pending(board.sessionId),
              (pending) => pending.length > 0,
            );
            expect(DecisionKind.guards.ProtectedBranchMerge(request?.kind)).toBe(true);
            expect(request?.kind).toMatchObject({ targetBranch: "main" });
            if (request === undefined) return;
            yield* decisions.answer({
              ...request,
              answer: DecisionAnswer.cases.ProtectedBranchMerge.make({ choice: "manual_merge" }),
            });
            yield* (yield* KanbanOrchestrator).poke(board.goalInstanceId);
            yield* eventually(mergeOf(board.goalInstanceId), mergeIs("ManualMerge"));
            // A manual merge is not confirmed: the Overlay stays active and Base unchanged.
            expect(yield* overlayStatus(board.projectId, board.goalInstanceId)).toEqual(wikiBefore);
          }),
        );
        expect(yield* git(fixture.project, "rev-parse", "main")).toBe(before);
      }),
    gitTimeout,
  );

  it.effect(
    "waits while the user's checkout has uncommitted changes and merges once it is clean",
    () =>
      Effect.gen(function* () {
        const fixture = yield* kanbanFixture;
        const fs = yield* FileSystem.FileSystem;
        const write = yield* writer;
        const gate = yield* Deferred.make<void>();
        const started = yield* Deferred.make<void>();
        const run = yield* openKanbanOwner(fixture, yield* Effect.scope, {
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
            const board = yield* executingPlan(fixture, [card("a1")]);
            yield* (yield* GoalSchedules).setProtectedBranches(board.projectId, []);
            yield* (yield* KanbanOrchestrator).start(board.sessionId);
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
        const fixture = yield* kanbanFixture;
        const write = yield* writer;
        const entered = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const checks = yield* Ref.make<
          ReadonlyArray<{ readonly goal: string; readonly head: string }>
        >([]);
        const headOf = yield* headReader;
        const run = yield* openKanbanOwner(fixture, yield* Effect.scope, {
          cores: 4,
          agent: (agent) =>
            Effect.as(write(agent, `${agent.card.id}.txt`, `${agent.card.id}\n`), finished),
          verifyGoal: (input) =>
            Effect.gen(function* () {
              const head = yield* headOf(input.checkout.toolRoot);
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
            const orchestrator = yield* KanbanOrchestrator;
            const goalA = yield* executingPlan(fixture, [card("a1")]);
            yield* (yield* GoalSchedules).setProtectedBranches(goalA.projectId, []);
            const goalB = yield* executingSession(goalA.projectId, [card("b1")]);
            yield* orchestrator.start(goalA.sessionId);
            yield* orchestrator.start(goalB.sessionId);
            yield* Deferred.await(entered);
            // While the first merge is checked, the other Goal finishes but does not start its own.
            const [first] = yield* Ref.get(checks);
            const [other, otherSession] =
              first?.goal === goalA.goalInstanceId
                ? [goalB.goalInstanceId, goalB.sessionId]
                : [goalA.goalInstanceId, goalA.sessionId];
            yield* waitForCards(otherSession, (cards) =>
              cards.every((step) => step.status === "done"),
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
    "after another Goal merges, verifies again only the finished cards its change touched",
    () =>
      Effect.gen(function* () {
        const fixture = yield* kanbanFixture;
        const write = yield* writer;
        const gateA = yield* Deferred.make<void>();
        const reverified = yield* Ref.make<ReadonlyArray<string>>([]);
        const run = yield* openKanbanOwner(fixture, yield* Effect.scope, {
          cores: 8,
          agent: (agent) =>
            Effect.gen(function* () {
              switch (agent.card.id) {
                case "a1":
                  yield* Deferred.await(gateA);
                  yield* write(agent, "shared/x.txt", "a\n");
                  return finished;
                // Keeps Goal B from merging while it takes the change in.
                case "b3":
                  return yield* Effect.never;
                default:
                  yield* write(agent, `${agent.card.id}.txt`, `${agent.card.id}\n`);
                  return finished;
              }
            }),
          verify: (input) =>
            Effect.as(
              input.report.includes("took in")
                ? Ref.update(reverified, (list) => [...list, input.card.id])
                : Effect.void,
              passed,
            ),
        });
        yield* run(
          Effect.gen(function* () {
            const orchestrator = yield* KanbanOrchestrator;
            const goalA = yield* executingPlan(fixture, [card("a1")]);
            yield* (yield* GoalSchedules).setProtectedBranches(goalA.projectId, []);
            const goalB = yield* executingSession(
              goalA.projectId,
              [card("b1"), card("b2"), card("b3")],
              { b1: ["shared/"], b2: ["other/"] },
            );
            yield* orchestrator.start(goalA.sessionId);
            yield* orchestrator.start(goalB.sessionId);
            yield* waitForCards(
              goalB.sessionId,
              (cards) => Arr.countBy(cards, (step) => step.status === "done") === 2,
            );
            yield* Deferred.succeed(gateA, undefined);
            yield* eventually(mergeOf(goalA.goalInstanceId), mergeIs("Merged"));
            yield* eventually(Ref.get(reverified), (list) => list.length > 0);
            yield* eventually(
              Effect.map(
                GoalSchedules.use((schedules) => schedules.get(goalB.goalInstanceId)),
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
        const fixture = yield* kanbanFixture;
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
        const run = yield* openKanbanOwner(fixture, yield* Effect.scope, {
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
            yield* (yield* GoalSchedules).setProtectedBranches(project.id, []);
            const board = yield* executingSession(project.id, [card("a1")], {}, thread);
            yield* (yield* KanbanOrchestrator).start(board.sessionId);
            yield* eventually(mergeOf(board.goalInstanceId), mergeIs("Merged"));
            const schedule = yield* (yield* GoalSchedules).get(board.goalInstanceId);
            expect(Option.map(schedule, (found) => found.targetBranch)).toEqual(
              Option.some("thread"),
            );
          }),
        );
        // The card's copy came from the thread's branch, and it may write into neither checkout.
        const [agent] = yield* Ref.get(seen);
        expect(agent?.hasThreadWork).toBe(true);
        expect(agent?.denied).toEqual(expect.arrayContaining([thread, fixture.project]));
        // The thread's branch and checkout have the card's work; main and its checkout do not.
        expect(yield* git(thread, "show", "thread:a1.txt")).toBe("a1");
        expect(yield* fs.readFileString(path.join(thread, "a1.txt"))).toBe("a1\n");
        expect(yield* git(fixture.project, "rev-parse", "main")).toBe(mainHead);
        expect(yield* fs.exists(path.join(fixture.project, "a1.txt"))).toBe(false);
      }),
    gitTimeout,
  );

  it.effect(
    "merges Goals started in different checkouts of one repository into the same branch one at a time",
    () =>
      Effect.gen(function* () {
        const fixture = yield* kanbanFixture;
        const write = yield* writer;
        const path = yield* Path.Path;
        const thread = path.join(fixture.home, "thread");
        yield* git(fixture.project, "worktree", "add", "--quiet", "-b", "thread", thread);
        const entered = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const checks = yield* Ref.make(Arr.empty<string>());
        const run = yield* openKanbanOwner(fixture, yield* Effect.scope, {
          cores: 4,
          agent: (agent) =>
            Effect.as(write(agent, `${agent.card.id}.txt`, `${agent.card.id}\n`), finished),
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
            const orchestrator = yield* KanbanOrchestrator;
            const project = yield* (yield* Projects).add(fixture.project);
            yield* (yield* GoalSchedules).setProtectedBranches(project.id, []);
            // Goal A starts in the worktree while `thread` is checked out there. The branch then
            // moves to the main checkout, where Goal B starts: two folders, one target branch.
            const goalA = yield* executingSession(project.id, [card("a1")], {}, thread);
            const goalB = yield* executingSession(project.id, [card("b1")]);
            yield* orchestrator.start(goalA.sessionId);
            yield* git(thread, "checkout", "--quiet", "--detach");
            yield* git(fixture.project, "checkout", "--quiet", "thread");
            yield* orchestrator.start(goalB.sessionId);
            yield* Deferred.await(entered);
            const [first] = yield* Ref.get(checks);
            const [other, otherSession] =
              first === goalA.goalInstanceId
                ? [goalB.goalInstanceId, goalB.sessionId]
                : [goalA.goalInstanceId, goalA.sessionId];
            yield* waitForCards(otherSession, (cards) =>
              cards.every((step) => step.status === "done"),
            );
            // The other Goal's cards are done, but its merge waits for the first one's.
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
      const fixture = yield* kanbanFixture;
      const run = yield* openKanbanOwner(fixture, yield* Effect.scope, {
        agent: () => Effect.succeed(finished),
      });
      yield* run(
        Effect.gen(function* () {
          const board = yield* executingPlan(fixture, [card("a1")]);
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
    "asks a person on the 2nd spec check rejection in a row and follows the answer",
    () =>
      Effect.gen(function* () {
        const fixture = yield* kanbanFixture;
        const write = yield* writer;
        const specRejected = CardVerdict.Failed({
          failure: VerdictFailure.cases.Rejected.make({
            note: "signature differs",
            specCheck: {
              check: "interface",
              specSummary: "orders are placed once",
              extractedSignature: "export declare const place: () => void;",
              rejectionReason: "signature differs",
            },
          }),
        });
        const verdicts = yield* Ref.make<ReadonlyArray<CardVerdict>>([specRejected]);
        const calls = yield* Ref.make(0);
        const run = yield* openKanbanOwner(fixture, yield* Effect.scope, {
          agent: (agent) => Effect.as(write(agent, "a1.txt", "a1\n"), finished),
          verifyGoal: () =>
            Effect.andThen(
              Ref.update(calls, (n) => n + 1),
              Ref.modify(verdicts, ([next, ...rest]) => [next ?? passed, rest]),
            ),
        });
        yield* run(
          Effect.gen(function* () {
            const schedules = yield* GoalSchedules;
            const decisions = yield* HumanDecisions;
            const orchestrator = yield* KanbanOrchestrator;
            const board = yield* executingPlan(fixture, [card("a1")]);
            const goal = board.goalInstanceId;
            yield* schedules.setProtectedBranches(board.projectId, []);
            yield* openOverlay(board.projectId, goal);
            yield* approveOverlay(board.projectId, goal);
            const rejections = schedules.specRejections(goal);
            const settled = (count: number) =>
              eventually(
                Effect.all([Ref.get(calls), mergeOf(goal)]),
                ([seen, state]) => seen >= count && state !== null && !mergeIs("Verifying")(state),
              );
            /** Checks the Goal branch again with `verdict`, as a new Goal branch commit would. */
            const checkAgain = (verdict: CardVerdict) =>
              Effect.gen(function* () {
                const count = (yield* Ref.get(calls)) + 1;
                yield* Ref.set(verdicts, [verdict]);
                yield* schedules.setMerge(goal, null);
                yield* orchestrator.poke(goal);
                return yield* settled(count);
              });
            const pendingSpec = eventually(decisions.pending(board.sessionId), (pending) =>
              pending.some((request) => DecisionKind.guards.SpecCheckRejected(request.kind)),
            );

            yield* orchestrator.start(board.sessionId);
            yield* settled(1);
            // 1st: the planner's goal_unverified, no person.
            expect(mergeIs("VerifyFailed")(yield* mergeOf(goal))).toBe(true);
            expect(yield* rejections).toBe(1);
            // No verdict and a rejection without a spec check leave the count.
            yield* checkAgain(
              CardVerdict.Failed({ failure: VerdictFailure.cases.NoVerdict.make({}) }),
            );
            yield* checkAgain(
              CardVerdict.Failed({ failure: VerdictFailure.cases.Rejected.make({ note: "no" }) }),
            );
            expect(yield* rejections).toBe(1);
            // 2nd in a row: a Goal-level request, in the existing AwaitingDecision state.
            const [first] = yield* checkAgain(specRejected).pipe(Effect.andThen(pendingSpec));
            expect(first?.cardId).toBe(goalDecisionCardId);
            expect(first?.kind).toMatchObject({ check: "interface", rejections: 2 });
            expect(mergeIs("AwaitingDecision")(yield* mergeOf(goal))).toBe(true);
            if (first === undefined) return;
            yield* decisions.answer({
              ...first,
              answer: DecisionAnswer.cases.SpecCheckRejected.make({ choice: "redesign" }),
            });
            yield* orchestrator.poke(goal);
            yield* eventually(mergeOf(goal), mergeIs("VerifyFailed"));
            expect(yield* rejections).toBe(0);
            // Two more in a row ask again, as a new request.
            yield* checkAgain(specRejected);
            const [second] = yield* checkAgain(specRejected).pipe(Effect.andThen(pendingSpec));
            expect(second?.requestId).not.toBe(first.requestId);
            if (second === undefined) return;
            yield* decisions.answer({
              ...second,
              answer: DecisionAnswer.cases.SpecCheckRejected.make({ choice: "update_wiki" }),
            });
            yield* orchestrator.poke(goal);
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
        const fixture = yield* kanbanFixture;
        const write = yield* writer;
        const headOf = yield* headReader;
        const specRejected = CardVerdict.Failed({
          failure: VerdictFailure.cases.Rejected.make({
            note: "orders placed twice",
            specCheck: {
              check: "behavioral_spec",
              specSummary: "orders are placed once",
              extractedSignature: "",
              rejectionReason: "orders placed twice",
            },
          }),
        });
        const verdicts = yield* Ref.make<ReadonlyArray<CardVerdict>>([
          specRejected,
          specRejected,
          specRejected,
          CardVerdict.Failed({ failure: VerdictFailure.cases.Rejected.make({ note: "no" }) }),
        ]);
        const heads = yield* Ref.make<ReadonlyArray<string>>([]);
        const run = yield* openKanbanOwner(fixture, yield* Effect.scope, {
          agent: (agent) => Effect.as(write(agent, "a1.txt", "a1\n"), finished),
          verifyGoal: (input) =>
            Effect.gen(function* () {
              const head = yield* headOf(input.checkout.toolRoot);
              yield* Ref.update(heads, (list) => [...list, head]);
              return yield* Ref.modify(verdicts, ([next, ...rest]) => [next ?? passed, rest]);
            }),
        });
        yield* run(
          Effect.gen(function* () {
            const schedules = yield* GoalSchedules;
            const decisions = yield* HumanDecisions;
            const orchestrator = yield* KanbanOrchestrator;
            const merges = yield* GoalMerges;
            const board = yield* executingPlan(fixture, [card("a1")]);
            const goal = board.goalInstanceId;
            yield* schedules.setProtectedBranches(board.projectId, []);
            yield* openOverlay(board.projectId, goal);
            yield* approveOverlay(board.projectId, goal);
            const checked = (count: number) =>
              eventually(
                Effect.all([Ref.get(heads), mergeOf(goal)]),
                ([seen, state]) =>
                  seen.length >= count && state !== null && !mergeIs("Verifying")(state),
              );
            yield* orchestrator.start(board.sessionId);
            yield* checked(1);
            // The 2nd spec check rejection in a row asks a person, who updates the wiki.
            yield* schedules.setMerge(goal, null);
            yield* orchestrator.poke(goal);
            const [request] = yield* eventually(decisions.pending(board.sessionId), (pending) =>
              pending.some((found) => DecisionKind.guards.SpecCheckRejected(found.kind)),
            );
            if (request === undefined) return;
            yield* decisions.answer({
              ...request,
              answer: DecisionAnswer.cases.SpecCheckRejected.make({ choice: "update_wiki" }),
            });
            yield* orchestrator.poke(goal);
            yield* eventually(mergeOf(goal), mergeIs("VerifyFailed"));
            const kanbanGoal = yield* (yield* CardAttempts).goal(goal);
            if (Option.isNone(kanbanGoal)) return;
            // recheck locks the draft spec again and checks the same head.
            expect(yield* orchestrator.recheck(kanbanGoal.value, () => false)).toMatchObject({
              rechecked: 1,
            });
            yield* checked(3);
            // A spec check rejection under a locked spec is checked again at the same head too.
            yield* orchestrator.recheck(kanbanGoal.value, () => false);
            yield* checked(4);
            // approve (edit_wiki_overlay) asks the merge queue to check again.
            yield* merges.reverify(goal);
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
        const fixture = yield* kanbanFixture;
        const write = yield* writer;
        const calls = yield* Ref.make(0);
        const started = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const run = yield* openKanbanOwner(fixture, yield* Effect.scope, {
          agent: (agent) =>
            Effect.gen(function* () {
              yield* Deferred.succeed(started, undefined);
              yield* Deferred.await(release);
              yield* write(agent, "a1.txt", "a1\n");
              return finished;
            }),
          verifyGoal: () =>
            Effect.as(
              Ref.update(calls, (n) => n + 1),
              passed,
            ),
        });
        const before = yield* git(fixture.project, "rev-parse", "main");
        yield* run(
          Effect.gen(function* () {
            const schedules = yield* GoalSchedules;
            const board = yield* executingPlan(fixture, [card("a1")]);
            const goal = board.goalInstanceId;
            yield* schedules.setProtectedBranches(board.projectId, []);
            yield* openOverlay(board.projectId, goal);
            yield* approveOverlay(board.projectId, goal);
            yield* (yield* KanbanOrchestrator).start(board.sessionId);
            yield* Deferred.await(started);
            // The spec is reopened and left with no page, rule or ADR, so it cannot be locked.
            yield* Effect.scoped(
              Effect.flatMap(ownWiki, (wiki) =>
                Effect.andThen(
                  wiki.reopenOverlay(goal),
                  wiki.deleteDomainPage(board.projectId, goal, "order"),
                ),
              ),
            );
            yield* Deferred.succeed(release, undefined);
            const state = yield* eventually(mergeOf(goal), mergeIs("VerifyFailed"));
            expect(
              GoalMergeState.guards.VerifyFailed(state) &&
                VerdictFailure.guards.Rejected(state.verdict) &&
                state.verdict.specCheck === undefined,
            ).toBe(true);
            expect(yield* schedules.specRejections(goal)).toBe(0);
            expect(yield* Ref.get(calls)).toBe(0);
          }),
        );
        expect(yield* git(fixture.project, "rev-parse", "main")).toBe(before);
      }),
    gitTimeout,
  );
});
