import { Effect } from "effect";
import { expect } from "vite-plus/test";
import { Sessions } from "memory-agent";
import { ActiveProvider } from "../../src/providers/active-provider.ts";
import { ModelSelection } from "../../src/providers/contracts.ts";
import { sqlRun } from "../support/sql.ts";
import { selectTestModel } from "../support/provider.ts";
import { TestEnv, testAgent } from "../support/test-env.ts";

const selection = ModelSelection.members[0].make({
  provider: "openai",
  model: "gpt-6-astra",
  reasoningEffort: "high",
});

testAgent({ testProvider: {} })(function (it) {
  it.effect("a conversation created with a model returns it from get and list", () =>
    Effect.gen(function* () {
      const env = yield* TestEnv;
      const { project } = env;
      const created = yield* env.use(
        Effect.flatMap(Sessions, (sessions) => sessions.create(project.id, null, null, selection)),
      );
      expect(created.model).toEqual(selection);
      const fetched = yield* env.use(
        Effect.flatMap(Sessions, (sessions) => sessions.get(created.id)),
      );
      expect(fetched.model).toEqual(selection);
      const listed = yield* env.use(
        Effect.flatMap(Sessions, (sessions) => sessions.list(project.id)),
      );
      expect(listed.find((session) => session.id === created.id)?.model).toEqual(selection);
    }),
  );

  it.effect("setModel gives a conversation a model and null takes it away", () =>
    Effect.gen(function* () {
      const env = yield* TestEnv;
      const { session } = env;
      const set = yield* env.use(
        Effect.flatMap(Sessions, (sessions) => sessions.setModel(session.id, selection)),
      );
      expect(set.model).toEqual(selection);
      expect(
        (yield* env.use(Effect.flatMap(Sessions, (sessions) => sessions.get(session.id)))).model,
      ).toEqual(selection);
      const cleared = yield* env.use(
        Effect.flatMap(Sessions, (sessions) => sessions.setModel(session.id, null)),
      );
      expect(cleared.model).toBeNull();
      expect(
        (yield* env.use(Effect.flatMap(Sessions, (sessions) => sessions.get(session.id)))).model,
      ).toBeNull();
    }),
  );

  it.effect("a stored model that no longer reads counts as none", () =>
    Effect.gen(function* () {
      const env = yield* TestEnv;
      const { project, session } = env;
      yield* sqlRun("UPDATE sessions SET model_selection = ? WHERE id = ?", "not json", session.id);
      const fetched = yield* env.use(
        Effect.flatMap(Sessions, (sessions) => sessions.get(session.id)),
      );
      expect(fetched.model).toBeNull();
      const listed = yield* env.use(
        Effect.flatMap(Sessions, (sessions) => sessions.list(project.id)),
      );
      expect(listed.find((item) => item.id === session.id)?.model).toBeNull();
    }),
  );

  it.effect(
    "unset role models inherit the session model before falling back to active selected",
    () =>
      Effect.gen(function* () {
        const env = yield* TestEnv;
        const { project } = env;
        const deepSelection = ModelSelection.members[0].make({
          provider: "openai",
          model: "deep-1",
          reasoningEffort: "high",
        });
        yield* env.use(
          Effect.gen(function* () {
            yield* selectTestModel();
            const sessions = yield* Sessions;
            const active = yield* ActiveProvider;
            const own = yield* sessions.create(project.id, null, null, deepSelection);
            expect(yield* active.selectedFor("planner", own.model)).toEqual(deepSelection);
            expect(yield* active.selectedFor("executor", own.model)).toEqual(deepSelection);
            const none = yield* sessions.create(project.id);
            expect(yield* active.selectedFor("planner", none.model)).toEqual(
              yield* active.selected,
            );
            yield* active.chooseFor("planner", {
              provider: "openai",
              model: "fast-1",
              reasoningEffort: "low",
            });
            expect(yield* active.selectedFor("planner", own.model)).toEqual({
              provider: "openai",
              model: "fast-1",
              reasoningEffort: "low",
            });
            yield* active.chooseFor("planner", null);
          }),
        );
      }),
  );
});
