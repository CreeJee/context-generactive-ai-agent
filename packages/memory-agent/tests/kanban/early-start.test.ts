import * as Num from "effect/Number";
import { Array as Arr, Config, Deferred, Effect, FileSystem, Path, Ref, Schedule } from "effect";
import { expect, vi } from "vite-plus/test";
import { layer } from "@effect/vitest";
import {
  attemptOutcome,
  card,
  executingPlan,
  git,
  kanbanFixture,
  kanbanTestLayer,
  openKanbanOwner,
  waitForCards,
  type KanbanFixture,
} from "../../src/testing/kanban.ts";
import { CardAgentOutcome, CardVerdict, type CardAgentRun } from "../../src/kanban/card-agent.ts";
import { CardAttemptOutcome, CardAttempts } from "../../src/kanban/card-attempts.ts";
import { CardFailure, VerdictFailure } from "../../src/kanban/failures.ts";
import { KanbanOrchestrator } from "../../src/kanban/orchestrator.ts";
import type { PlanStep } from "../../src/workflow/workflow.ts";
import { Workflows } from "../../src/workflow/workflow.ts";

/**
 * Early starts: a card starts on the committed work of its dependencies while they are still in
 * verify, and waits in verify itself until they are done.
 */

const finished = CardAgentOutcome.Finished({ report: "done" });
const passed = CardVerdict.Passed({ evidence: ["ok"] });

// These tests run real git repositories and worktrees; beside other test files they pass 5s.
const gitTimeout = { timeout: 30_000 };

const status = (cards: ReadonlyArray<PlanStep>, id: string) =>
  cards.find((step) => step.id === id)?.status;
const allDone = (cards: ReadonlyArray<PlanStep>) =>
  cards.length > 0 && cards.every((step) => step.status === "done");

/** Reads and writes a card's worktree, as the card's agent would. */
const cardFiles = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  return {
    write: (agent: CardAgentRun, file: string, text: string) =>
      fs.writeFileString(path.join(agent.worktree.toolRoot, file), text).pipe(Effect.orDie),
    holds: (agent: CardAgentRun, file: string) =>
      fs.exists(path.join(agent.worktree.toolRoot, file)).pipe(Effect.orDie),
  };
});

const goalFile = (fixture: KanbanFixture, goalInstanceId: string, file: string) =>
  git(fixture.project, "show", `ctx/goal/${goalInstanceId}:${file}`);

const startBoard = Effect.fn("startBoard")(function* (...plan: Parameters<typeof executingPlan>) {
  const board = yield* executingPlan(...plan);
  yield* (yield* KanbanOrchestrator).start(board.sessionId);
  return board;
});

/**
 * Gives the project a lockfile and a stand-in pnpm on PATH whose install in `cardId`'s worktree
 * goes on until it is let go. `started` returns once that install runs.
 */
const heldInstall = Effect.fn("heldInstall")(function* (fixture: KanbanFixture, cardId: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const bin = path.join(fixture.home, "bin");
  const running = path.join(fixture.home, "install-running");
  const released = path.join(fixture.home, "install-released");
  yield* fs.makeDirectory(bin);
  yield* fs.writeFileString(
    path.join(bin, "pnpm"),
    `#!/bin/sh\ncase "$PWD" in */${cardId}) touch "${running}"; while [ ! -e "${released}" ]; do sleep 0.02; done;; esac\nmkdir -p node_modules\n`,
  );
  yield* fs.chmod(path.join(bin, "pnpm"), 0o755);
  const searched = yield* Config.String("PATH").pipe(Config.withDefault(""));
  yield* Effect.acquireRelease(
    Effect.sync(() => vi.stubEnv("PATH", `${bin}:${searched}`)),
    () => Effect.sync(() => vi.unstubAllEnvs()),
  );
  yield* fs.writeFileString(
    path.join(fixture.project, "pnpm-lock.yaml"),
    "lockfileVersion: '9.0'\n",
  );
  yield* fs.writeFileString(path.join(fixture.project, ".gitignore"), "node_modules\n");
  yield* git(fixture.project, "add", "-A");
  yield* git(fixture.project, "commit", "--quiet", "-m", "lockfile");
  return {
    started: fs
      .exists(running)
      .pipe(
        Effect.repeat({ until: (exists) => exists, schedule: Schedule.spaced("10 millis") }),
        Effect.timeout("15 seconds"),
        Effect.orDie,
      ),
    letGo: fs.writeFileString(released, "").pipe(Effect.orDie),
  };
});

layer(kanbanTestLayer, { excludeTestServices: true })((it) => {
  it.effect(
    "sends a rejected dependency back to work while the card built on it, whose files overlap, waits in verify",
    () =>
      Effect.gen(function* () {
        const fixture = yield* kanbanFixture;
        const { write } = yield* cardFiles;
        const builtOn = yield* Deferred.make<void>();
        const checks = yield* Ref.make(0);
        const run = yield* openKanbanOwner(fixture, yield* Effect.scope, {
          cores: 6,
          agent: (agent) =>
            Effect.as(
              write(agent, `${agent.card.id}.txt`, `attempt ${agent.attemptNo}\n`),
              finished,
            ),
          verify: (input) =>
            Effect.gen(function* () {
              if (input.card.id !== "a") return passed;
              if ((yield* Ref.updateAndGet(checks, Num.increment)) > 1) return passed;
              yield* Deferred.await(builtOn);
              return CardVerdict.Failed({
                failure: VerdictFailure.cases.Rejected.make({ note: "fix it" }),
              });
            }),
        });
        const board = yield* run(
          Effect.gen(function* () {
            const board = yield* startBoard(
              fixture,
              [card("a"), { ...card("b"), dependsOn: ["a"] }],
              { a: ["shared/"], b: ["shared/"] },
            );
            yield* waitForCards(board.sessionId, (cards) => status(cards, "b") === "verify");
            yield* Deferred.succeed(builtOn, undefined);
            yield* waitForCards(board.sessionId, allDone);
            return board;
          }),
        );
        expect(yield* goalFile(fixture, board.goalInstanceId, "a.txt")).toBe("attempt 2");
        expect(yield* goalFile(fixture, board.goalInstanceId, "b.txt")).toBe("attempt 1");
      }),
    gitTimeout,
  );

  it.effect(
    "tries an early start on conflicting dependencies once, then starts the card on their joined work",
    () =>
      Effect.gen(function* () {
        const fixture = yield* kanbanFixture;
        const { write, holds } = yield* cardFiles;
        const release = yield* Deferred.make<void>();
        const found = yield* Ref.make<ReadonlyArray<object>>([]);
        const run = yield* openKanbanOwner(fixture, yield* Effect.scope, {
          cores: 6,
          agent: (agent) =>
            Effect.gen(function* () {
              const { id } = agent.card;
              if (id === "d") {
                const x = yield* holds(agent, "x.txt");
                const y = yield* holds(agent, "y.txt");
                yield* Ref.update(found, Arr.append({ attempt: agent.attemptNo, x, y }));
              } else {
                // Their first attempts cannot be merged with one another.
                yield* write(agent, "same.txt", agent.attemptNo === 1 ? `${id}\n` : "x and y\n");
              }
              yield* write(agent, `${id}.txt`, `${id}\n`);
              return finished;
            }),
          verify: (input) =>
            input.card.id === "d"
              ? Effect.succeed(passed)
              : Effect.as(Deferred.await(release), passed),
        });
        yield* run(
          Effect.gen(function* () {
            const board = yield* startBoard(fixture, [
              card("x"),
              card("y"),
              { ...card("d"), dependsOn: ["x", "y"] },
            ]);
            const attempts = yield* CardAttempts;
            const first = { goalInstanceId: board.goalInstanceId, cardId: "d", attemptNo: 1 };
            expect(yield* attemptOutcome(first)).toEqual(
              CardAttemptOutcome.cases.DependenciesUnmet.make({}),
            );
            yield* waitForCards(board.sessionId, (cards) => status(cards, "d") === "backlog");
            // The board looks every 50 ms: none of those looks starts the card again.
            yield* Effect.sleep("500 millis");
            expect(yield* attempts.nextAttemptNo(board.goalInstanceId, "d")).toBe(2);
            // Nothing the card did failed.
            expect((yield* attempts.ladder(board.goalInstanceId, "d")).failureStreak).toBe(0);
            yield* Deferred.succeed(release, undefined);
            yield* waitForCards(board.sessionId, allDone);
          }),
        );
        expect(yield* Ref.get(found)).toEqual([{ attempt: 2, x: true, y: true }]);
      }),
    gitTimeout,
  );

  it.effect(
    "starts a card on its dependency's work when that joins the Goal branch while the card's worktree installs",
    () =>
      Effect.gen(function* () {
        const fixture = yield* kanbanFixture;
        const install = yield* heldInstall(fixture, "d");
        const { write, holds } = yield* cardFiles;
        const release = yield* Deferred.make<void>();
        const found = yield* Ref.make<ReadonlyArray<object>>([]);
        const run = yield* openKanbanOwner(fixture, yield* Effect.scope, {
          cores: 6,
          agent: (agent) =>
            Effect.gen(function* () {
              if (agent.card.id === "d")
                yield* Ref.update(
                  found,
                  Arr.append({ attempt: agent.attemptNo, a: yield* holds(agent, "from-a.txt") }),
                );
              yield* write(agent, `from-${agent.card.id}.txt`, "x\n");
              return finished;
            }),
          verify: (input) =>
            input.card.id === "a"
              ? Effect.as(Deferred.await(release), passed)
              : Effect.succeed(passed),
        });
        yield* run(
          Effect.gen(function* () {
            const board = yield* startBoard(fixture, [
              card("a"),
              { ...card("d"), dependsOn: ["a"] },
            ]);
            yield* install.started;
            yield* Deferred.succeed(release, undefined);
            yield* waitForCards(board.sessionId, (cards) => status(cards, "a") === "done");
            yield* install.letGo;
            yield* waitForCards(board.sessionId, allDone);
          }),
        );
        expect(yield* Ref.get(found)).toEqual([{ attempt: 1, a: true }]);
      }),
    gitTimeout,
  );

  it.effect(
    "starts a card on its dependency's work in verify after another card joined the Goal branch while the card's worktree installs",
    () =>
      Effect.gen(function* () {
        const fixture = yield* kanbanFixture;
        const install = yield* heldInstall(fixture, "d");
        const { write, holds } = yield* cardFiles;
        const release = yield* Deferred.make<void>();
        const releaseSibling = yield* Deferred.make<void>();
        const found = yield* Ref.make<ReadonlyArray<object>>([]);
        const run = yield* openKanbanOwner(fixture, yield* Effect.scope, {
          cores: 6,
          agent: (agent) =>
            Effect.gen(function* () {
              if (agent.card.id === "d") {
                const a = yield* holds(agent, "from-a.txt");
                const s = yield* holds(agent, "from-s.txt");
                yield* Ref.update(found, Arr.append({ attempt: agent.attemptNo, a, s }));
              }
              yield* write(agent, `from-${agent.card.id}.txt`, "x\n");
              return finished;
            }),
          verify: (input) =>
            Effect.as(
              input.card.id === "a"
                ? Deferred.await(release)
                : input.card.id === "s"
                  ? Deferred.await(releaseSibling)
                  : Effect.void,
              passed,
            ),
        });
        yield* run(
          Effect.gen(function* () {
            const board = yield* startBoard(fixture, [
              card("a"),
              card("s"),
              { ...card("d"), dependsOn: ["a"] },
            ]);
            yield* install.started;
            yield* Deferred.succeed(releaseSibling, undefined);
            yield* waitForCards(board.sessionId, (cards) => status(cards, "s") === "done");
            yield* install.letGo;
            const waiting = yield* waitForCards(
              board.sessionId,
              (cards) => status(cards, "d") === "verify",
            );
            expect(status(waiting, "a")).toBe("verify");
            yield* Deferred.succeed(release, undefined);
            yield* waitForCards(board.sessionId, allDone);
          }),
        );
        expect(yield* Ref.get(found)).toEqual([{ attempt: 1, a: true, s: true }]);
      }),
    gitTimeout,
  );

  it.effect(
    "goes on with an early-started card's own work and its dependency's after its agent failed",
    () =>
      Effect.gen(function* () {
        const fixture = yield* kanbanFixture;
        const { write, holds } = yield* cardFiles;
        const release = yield* Deferred.make<void>();
        const found = yield* Ref.make<ReadonlyArray<object>>([]);
        const run = yield* openKanbanOwner(fixture, yield* Effect.scope, {
          cores: 6,
          agent: (agent) =>
            Effect.gen(function* () {
              if (agent.card.id === "a") {
                yield* write(agent, "from-a.txt", "x\n");
                return finished;
              }
              const a = yield* holds(agent, "from-a.txt");
              const own = yield* holds(agent, "from-d.txt");
              yield* Ref.update(found, Arr.append({ attempt: agent.attemptNo, a, own }));
              yield* write(agent, "from-d.txt", "x\n");
              return agent.attemptNo === 1
                ? CardAgentOutcome.Failed({
                    failure: CardFailure.cases.Agent.make({ code: "failed" }),
                  })
                : finished;
            }),
          verify: (input) =>
            input.card.id === "a"
              ? Effect.as(Deferred.await(release), passed)
              : Effect.succeed(passed),
        });
        yield* run(
          Effect.gen(function* () {
            const board = yield* startBoard(fixture, [
              card("a"),
              { ...card("d"), dependsOn: ["a"] },
            ]);
            yield* waitForCards(board.sessionId, (cards) => status(cards, "d") === "verify");
            yield* Deferred.succeed(release, undefined);
            yield* waitForCards(board.sessionId, allDone);
          }),
        );
        expect(yield* Ref.get(found)).toEqual([
          { attempt: 1, a: true, own: false },
          { attempt: 2, a: true, own: true },
        ]);
      }),
    gitTimeout,
  );

  it.effect(
    "keeps a card's notes for the next attempt when its Goal is paused before the agent ran",
    () =>
      Effect.gen(function* () {
        const fixture = yield* kanbanFixture;
        const install = yield* heldInstall(fixture, "a");
        const told = yield* Ref.make<ReadonlyArray<object>>([]);
        const run = yield* openKanbanOwner(fixture, yield* Effect.scope, {
          agent: (agent) =>
            Effect.gen(function* () {
              yield* agent
                .register({ runId: `run-${agent.attemptNo}`, traceAttemptId: null })
                .pipe(Effect.orDie);
              yield* Ref.update(told, Arr.append({ attempt: agent.attemptNo, notes: agent.notes }));
              return finished;
            }),
        });
        yield* run(
          Effect.gen(function* () {
            const attempts = yield* CardAttempts;
            const workflows = yield* Workflows;
            const board = yield* executingPlan(fixture, [card("a")]);
            yield* attempts.updateLadder(board.goalInstanceId, "a", (current) => ({
              ...current,
              notes: ["use the shared helper"],
            }));
            yield* (yield* KanbanOrchestrator).start(board.sessionId);
            yield* install.started;
            yield* workflows.controlGoal(board.sessionId, "pause");
            yield* install.letGo;
            const first = { goalInstanceId: board.goalInstanceId, cardId: "a", attemptNo: 1 };
            expect(yield* attemptOutcome(first)).toEqual(
              CardAttemptOutcome.cases.Stopped.make({ cardStatus: "in_progress" }),
            );
            yield* workflows.controlGoal(board.sessionId, "resume");
            yield* (yield* KanbanOrchestrator).poke(board.goalInstanceId);
            yield* waitForCards(board.sessionId, allDone);
            expect((yield* attempts.ladder(board.goalInstanceId, "a")).notes).toEqual([]);
          }),
        );
        expect(yield* Ref.get(told)).toEqual([{ attempt: 2, notes: ["use the shared helper"] }]);
      }),
    gitTimeout,
  );
});
