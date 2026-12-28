import { Array as Arr, Deferred, Effect, FileSystem, Path, Ref, Schedule } from "effect";
import { expect } from "vite-plus/test";
import { layer } from "@effect/vitest";
import {
  card,
  goalInput,
  kanbanFixture,
  kanbanTestLayer,
  openKanbanOwner,
} from "../../src/testing/kanban.ts";
import { CardAgentOutcome, CardVerdict } from "../../src/kanban/card-agent.ts";
import { VerdictFailure } from "../../src/kanban/failures.ts";
import { KanbanOrchestrator } from "../../src/kanban/orchestrator.ts";
import { Projects } from "../../src/projects/projects.ts";
import { Sessions } from "../../src/sessions/sessions.ts";
import { OutcomeLedger } from "../../src/workflow/outcome-ledger.ts";
import { Workflows } from "../../src/workflow/workflow.ts";

layer(kanbanTestLayer, { excludeTestServices: true })((it) => {
  it.effect(
    "checks outcomes again alone, each in a clean checkout, when a verifier edited the one they shared",
    () =>
      Effect.gen(function* () {
        const fixture = yield* kanbanFixture;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const edited = yield* Deferred.make<void>();
        const checks = yield* Ref.make<ReadonlyArray<{ outcome: string; clean: boolean }>>([]);
        const run = yield* openKanbanOwner(fixture, yield* Effect.scope, {
          cores: 6,
          agent: () => Effect.succeed(CardAgentOutcome.Finished({ report: "done" })),
          // O1's verifier edits the checkout. The one of O2 runs beside it and ends after the edit,
          // the one of O3 ended before.
          verifyOutcome: ({ outcome, checkout }) =>
            Effect.gen(function* () {
              const file = path.join(checkout.toolRoot, "a.txt");
              const clean = (yield* fs.readFileString(file)) === "one\n";
              const before = yield* Ref.getAndUpdate(
                checks,
                Arr.append({ outcome: outcome.id, clean }),
              );
              const first = !before.some((check) => check.outcome === outcome.id);
              if (first && outcome.id === "O1") {
                yield* Effect.repeat(Ref.get(checks), {
                  until: (all) => all.length === 3,
                  schedule: Schedule.spaced("5 millis"),
                });
                yield* fs.writeFileString(file, "edited\n");
                yield* Deferred.succeed(edited, undefined);
              }
              if (first && outcome.id === "O2") yield* Deferred.await(edited);
              return first && outcome.id !== "O3"
                ? CardVerdict.Failed({
                    failure: VerdictFailure.cases.ChangedWork.make({ files: ["a.txt"] }),
                  })
                : CardVerdict.Passed({ evidence: [`${outcome.id} met`] });
            }).pipe(Effect.orDie),
        });
        const latest = yield* run(
          Effect.gen(function* () {
            const workflows = yield* Workflows;
            const project = yield* (yield* Projects).add(fixture.project);
            const session = yield* (yield* Sessions).create(project.id);
            const outcomes = ["O1", "O2", "O3"].map((id) => ({ id, text: `${id} holds` }));
            yield* workflows.updateGoal(session.id, { ...goalInput, outcomes });
            yield* workflows.updatePlan(session.id, {
              summary: "Cards",
              steps: [{ ...card("a"), outcomes: outcomes.map(({ id }) => id) }],
              risks: [],
              openQuestions: [],
              status: "ready",
            });
            yield* workflows.move(session.id, "run");
            yield* (yield* KanbanOrchestrator).start(session.id);
            const goalInstanceId = yield* Effect.fromNullishOr(
              yield* workflows.goalInstanceId(session.id),
            );
            return yield* (yield* OutcomeLedger).latest(goalInstanceId).pipe(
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
            .map(({ outcomeId, met }) => `${outcomeId} ${met ? "met" : "not met"}`)
            .toSorted((a, b) => a.localeCompare(b)),
        ).toEqual(["O1 met", "O2 met", "O3 met"]);
        const all = yield* Ref.get(checks);
        expect(all.map((check) => check.outcome).toSorted()).toEqual([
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
