import { Effect, HashMap, MutableHashMap, Option, Schema } from "effect";
import { AiError } from "effect/ai";
import type { ScriptedInvocation, ScriptedTurn } from "memory-agent/testing";
import { expect } from "vite-plus/test";
import { messageText } from "../../src/agent/compaction.ts";
import { selectTestModel } from "../support/provider.ts";
import { sqlAll } from "../support/sql.ts";
import { testAgent } from "../support/test-env.ts";
import { current, delegate, freshProject, heldDefaultTurn } from "./agent-env.ts";

const outage: ScriptedTurn = {
  failWith: AiError.InternalProviderError.make({ description: "503" }),
};
const answered: ScriptedTurn = { text: "child answered" };

/** What a child's model does at each request of its thread, by the task it was given. */
const scripts = HashMap.fromIterable<string, ReadonlyArray<ScriptedTurn>>(
  Object.entries({
    "child outage": [outage, answered],
  }),
);

const asked = MutableHashMap.empty<string, number>();
const firstUserText = (invocation: ScriptedInvocation) =>
  Option.fromNullishOr(invocation.history.find((message) => message.role === "user")).pipe(
    Option.map(messageText),
    Option.getOrElse(() => ""),
  );
/** A child given a scripted task follows its script; every other request is the default model. */
const responder = (invocation: ScriptedInvocation) =>
  Option.match(HashMap.get(scripts, firstUserText(invocation)), {
    onNone: () => heldDefaultTurn(invocation),
    onSome: (script) => {
      const thread = invocation.run.threadId;
      const index = Option.getOrElse(MutableHashMap.get(asked, thread), () => 0);
      MutableHashMap.set(asked, thread, index + 1);
      return Effect.succeed(script[Math.min(index, script.length - 1)] ?? answered);
    },
  });

const AttemptRow = Schema.Struct({
  status: Schema.String,
  failure: Schema.NullOr(Schema.String),
});
/** The attempts of the session's tasks, oldest first. */
const attemptsOf = (sessionId: string) =>
  Effect.flatMap(
    sqlAll(
      `SELECT a.status, a.failure
       FROM agent_run_attempts a JOIN work_tasks t ON t.id = a.task_id
       WHERE t.origin_session_id = ? ORDER BY a.created_at, a.attempt_number`,
      sessionId,
    ),
    Schema.decodeUnknownEffect(Schema.Array(AttemptRow)),
  );

const parentSession = Effect.gen(function* () {
  yield* current(selectTestModel());
  return (yield* freshProject("full")).sessionId;
});

testAgent({ testProvider: { responder } })("subagent cut from outside", (it) => {
  it.effect("a child a provider failure cut off fails with the provider's code", () =>
    Effect.gen(function* () {
      const sessionId = yield* parentSession;
      yield* delegate(sessionId, 'call run_subagent {"task":"child outage"}');
      const [first] = yield* attemptsOf(sessionId);
      expect(first).toEqual({
        status: "failed",
        failure:
          '{"reason":{"_tag":"ProviderUnavailable","code":"provider_failed"},"stage":"model"}',
      });
    }),
  );
});
