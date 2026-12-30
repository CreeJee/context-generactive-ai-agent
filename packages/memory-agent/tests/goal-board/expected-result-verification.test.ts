import { Array as Arr, Deferred, Effect, FileSystem, Path, Ref, Schedule } from "effect";
import { expect } from "vite-plus/test";
import { layer } from "@effect/vitest";
import {
  goalTask,
  goalInput,
  boardFixture,
  boardTestLayer,
  openBoardOwner,
} from "../../src/testing/goal-board.ts";
import { GoalTaskAgentResult, VerificationResult } from "../../src/goal-board/goal-task-agent.ts";
import { VerdictFailure } from "../../src/goal-board/goal-task-failure-reasons.ts";
import { GoalOrchestration } from "../../src/goal-board/goal-orchestration.ts";
import { Projects } from "../../src/projects/projects.ts";
import { Sessions } from "../../src/sessions/sessions.ts";
import { ExpectedResultVerdicts } from "../../src/goals/expected-result-verdicts.ts";
import { GoalStates } from "../../src/goals/goal-state.ts";

layer(boardTestLayer, { excludeTestServices: true })((it) => {
  it.effect(
    "verifies expected results again alone, each in a clean worktree, when a verifier edited the one they shared",
    () =>
      Effect.gen(function* () {
        const fixture = yield* boardFixture;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const edited = yield* Deferred.make<void>();
        const checks = yield* Ref.make<ReadonlyArray<{ expectedResult: string; clean: boolean }>>(
          [],
        );
        const run = yield* openBoardOwner(fixture, yield* Effect.scope, {
          cores: 6,
          agent: () => Effect.succeed(GoalTaskAgentResult.Finished({ report: "done" })),
          // O1's verifier edits the worktree. The one of O2 runs beside it and ends after the edit,
          // the one of O3 ended before.
          verifyExpectedResult: ({ expectedResult, worktree }) =>
            Effect.gen(function* () {
              const file = path.join(worktree.toolRoot, "a.txt");
              const clean = (yield* fs.readFileString(file)) === "one\n";
              const before = yield* Ref.getAndUpdate(
                checks,
                Arr.append({ expectedResult: expectedResult.id, clean }),
              );
              const first = !before.some((check) => check.expectedResult === expectedResult.id);
              if (first && expectedResult.id === "O1") {
                yield* Effect.repeat(Ref.get(checks), {
                  until: (all) => all.length === 3,
                  schedule: Schedule.spaced("5 millis"),
                });
                yield* fs.writeFileString(file, "edited\n");
                yield* Deferred.succeed(edited, undefined);
              }
              if (first && expectedResult.id === "O2") yield* Deferred.await(edited);
              return first && expectedResult.id !== "O3"
                ? VerificationResult.Failed({
                    failure: VerdictFailure.cases.ChangedWork.make({ files: ["a.txt"] }),
                  })
                : VerificationResult.Passed({ evidence: [`${expectedResult.id} met`] });
            }).pipe(Effect.orDie),
        });
        const latest = yield* run(
          Effect.gen(function* () {
            const goalStates = yield* GoalStates;
            const project = yield* (yield* Projects).add(fixture.project);
            const session = yield* (yield* Sessions).create(project.id);
            const expectedResults = ["O1", "O2", "O3"].map((id) => ({ id, text: `${id} holds` }));
            yield* goalStates.writeGoal(session.id, { ...goalInput, expectedResults });
            yield* goalStates.writePlan(session.id, {
              summary: "Goal tasks",
              goalTasks: [
                { ...goalTask("a"), expectedResults: expectedResults.map(({ id }) => id) },
              ],
              risks: [],
              openQuestions: [],
              status: "ready",
            });
            yield* goalStates.move(session.id, "run");
            yield* (yield* GoalOrchestration).start(session.id);
            const goalInstanceId = yield* Effect.fromNullishOr(
              yield* goalStates.goalInstanceId(session.id),
            );
            return yield* (yield* ExpectedResultVerdicts).latest(goalInstanceId).pipe(
              Effect.repeat({
                until: (found) => found.length === 3,
                schedule: Schedule.spaced("20 millis"),
              }),
              Effect.timeout("15 seconds"),
            );
          }),
        );
        expect(
          latest
            .map(({ expectedResultId, met }) => `${expectedResultId} ${met ? "met" : "not met"}`)
            .toSorted((a, b) => a.localeCompare(b)),
        ).toEqual(["O1 met", "O2 met", "O3 met"]);
        const all = yield* Ref.get(checks);
        expect(all.map((check) => check.expectedResult).toSorted()).toEqual([
          "O1",
          "O1",
          "O2",
          "O2",
          "O3",
        ]);
        expect(all.every((check) => check.clean)).toBe(true);
      }),
    { timeout: 30_000 },
  );
});
