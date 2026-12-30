import { Duration, Effect, MutableRef } from "effect";
import { expect } from "vite-plus/test";
import { AgentChat } from "../../src/agent/chat.ts";
import { ModelUnavailable } from "../../src/providers/contracts.ts";
import { QueuedMessageEdit } from "../../src/queued-messages/queue-state.ts";
import { QueuedMessages } from "../../src/queued-messages/queue.ts";
import { EngineMessagesToModel } from "../../src/sessions/model-notices.ts";
import {
  scriptedModel,
  scriptedSource,
  shownScriptedFailure,
} from "../../src/testing/scripted-model.ts";
import { selectTestModel } from "../support/provider.ts";
import { sqlGet } from "../support/sql.ts";
import { leaveDelegationEnd } from "../support/delegation-end.ts";
import { testAgent } from "../support/test-env.ts";
import { freshSession, send, until } from "./agent-env.ts";

/** While true no run gets its model, as when the provider went away. */
const modelGone = MutableRef.make(false);
/** How many runs were refused their model. */
const unstarted = MutableRef.make(0);

testAgent({
  testProvider: {
    runModel: (selection, run) =>
      MutableRef.get(modelGone)
        ? Effect.suspend(() => {
            MutableRef.increment(unstarted);
            return Effect.fail(
              ModelUnavailable.make({ provider: "openai", model: selection.model }),
            );
          })
        : Effect.gen(function* () {
            const scripted = yield* scriptedModel([{ text: "hello" }]);
            return {
              model: yield* scripted.forRun(run),
              source: scriptedSource,
              shownFailure: shownScriptedFailure,
              promptCacheFor: Duration.hours(1),
            };
          }),
  },
})("an automatic run that does not start", (it) => {
  it.effect(
    "leaves the ended task waiting, and the next run hears it",
    () =>
      Effect.gen(function* () {
        yield* selectTestModel();
        const sessionId = yield* freshSession;
        // An automatic run starts only after the conversation's last run completed.
        yield* send(sessionId, "hello");
        MutableRef.set(modelGone, true);
        const notices = yield* EngineMessagesToModel;
        const ended = yield* leaveDelegationEnd(sessionId, "Task ended");
        // Taking a message out of the queue makes the server look at the session again, as the end of
        // a subagent does.
        const queued = yield* (yield* QueuedMessages).add(sessionId, "taken back", [], "wake");
        yield* (yield* AgentChat).editQueuedMessage(
          sessionId,
          queued.id,
          QueuedMessageEdit.remove(),
        );
        // The automatic run reads the notices before it prepares its model, and saves no message.
        yield* until(
          () => MutableRef.get(unstarted) > 0,
          "the automatic run to be refused its model",
        );
        yield* until(notices.wakes(sessionId), "the end to still wake the session");
        const state = sqlGet("SELECT state FROM model_notices WHERE id = ?", ended);
        expect(yield* state).toEqual({ state: "waiting" });
        MutableRef.set(modelGone, false);
        yield* send(sessionId, "next");
        expect(yield* state).toEqual({ state: "delivered" });
      }),
    // Each wait may take 6 seconds, longer than a test's default 5.
    15_000,
  );
});
