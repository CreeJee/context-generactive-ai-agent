import { Effect } from "effect";
import { expect } from "vite-plus/test";
import { conversation } from "../golden/driver.ts";
import { goldenAgent } from "../golden/scenarios.ts";
import { sqlAll } from "../support/sql.ts";
import { TestEnv } from "../support/test-env.ts";

/**
 * The calls of a Goal run's step run at once (docs/effect-ai-migration.md step 5). A call that
 * ends after the others does not fail the run, and a refused write leaves the other results
 * recorded for the model's next step. Which call ends last is timing, which no type checks.
 */

/** The call id the scripted model wrote, without the conversation it carries. */
const scripted = (id: string) => id.replace(/@.*$/, "");

goldenAgent()("parallel tools in a Goal run", (it) => {
  it.effect(
    "runs the step's calls at once and shows all results to the next step",
    () =>
      Effect.gen(function* () {
        const chat = yield* conversation("full");
        yield* chat.goal;
        yield* chat.send("golden:goal-parallel");

        expect(
          yield* sqlAll("SELECT status FROM chat_runs WHERE thread_id = ?", chat.sessionId),
        ).toEqual([{ status: "completed" }]);
        const { provider } = yield* TestEnv;
        const last = provider?.invocations
          .filter((invocation) => invocation.run.threadId === chat.sessionId)
          .at(-1);
        const results = (last?.history ?? []).flatMap((message) =>
          message.role === "tool"
            ? [{ call: scripted(message.toolCallId), content: JSON.stringify(message.content) }]
            : [],
        );
        expect(results.slice(-3).map(({ call }) => call)).toEqual([
          "goal-slow-run",
          "goal-stale",
          "goal-new",
        ]);
        expect(results.at(-3)?.content).toContain("slow");
      }),
    20_000,
  );
});
