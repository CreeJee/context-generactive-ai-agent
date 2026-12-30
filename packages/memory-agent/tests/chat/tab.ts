import { Cause, Deferred, Effect, MutableHashMap, Option } from "effect";
import { AgentChat } from "../../src/agent/chat.ts";
import { MemoryEntries } from "../../src/memory/entries.ts";
import { Sessions } from "../../src/sessions/sessions.ts";
import type { ScriptedResponder } from "../../src/testing/scripted-model.ts";
import { defaultTestResponder } from "../support/provider.ts";
import { TestEnv } from "../support/test-env.ts";
import { waitUntil } from "../support/wait-until.ts";

/** A Promise-returning SDK call whose rejection stays in the error channel. */
export const sdk = <A>(operation: () => A | PromiseLike<A>) =>
  Effect.tryPromise({
    try: () => Promise.resolve(operation()),
    catch: (cause) => new Cause.UnknownError(cause),
  });

export const until = Effect.fnUntraced(function* (condition: () => boolean, what: string) {
  return yield* waitUntil(condition, what, 6_000);
});

/** Run against the agent that is open now, so helpers keep working across `env.reopen`. */
export const current = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.flatMap(TestEnv, (env) => env.use(effect));

export const agentChat = current(AgentChat);

/** Each test gets its own session in the shared agent. */
export const freshSession = Effect.gen(function* () {
  const { project } = yield* TestEnv;
  return (yield* current(Effect.flatMap(Sessions, (sessions) => sessions.create(project.id)))).id;
});

export const userTexts = (sessionId: string) =>
  current(
    Effect.flatMap(MemoryEntries, (memoryEntries) =>
      Effect.map(memoryEntries.session(sessionId), (session) =>
        session
          .filter((memoryEntry) => memoryEntry.kind === "user")
          .map((memoryEntry) => memoryEntry.text),
      ),
    ),
  );

/** The model invocations of one session; the provider is shared by the whole block. */
export const invocationsOf = Effect.fnUntraced(function* (sessionId: string) {
  const { provider } = yield* TestEnv;
  return () =>
    (provider?.invocations ?? []).filter((invocation) => invocation.run.threadId === sessionId);
});

const gates = MutableHashMap.empty<string, Deferred.Deferred<void>>();

/** The default model, except that a held session's delayed responses wait for that session's gate. */
export const gatedResponder: ScriptedResponder = (invocation) =>
  Effect.gen(function* () {
    const response = yield* sdk(() => defaultTestResponder(invocation));
    const gate = MutableHashMap.get(gates, invocation.run.threadId);
    if (response.delayMs === undefined || Option.isNone(gate)) return response;
    const { delayMs: _delayMs, ...gated } = response;
    return { ...gated, waitFor: Deferred.await(gate.value) };
  });

/** Hold the session's delayed model responses until the returned Effect runs, or the test ends. */
export const holdDelayedResponses = (sessionId: string) =>
  Effect.acquireRelease(
    Effect.tap(Deferred.make<void>(), (gate) =>
      Effect.sync(() => MutableHashMap.set(gates, sessionId, gate)),
    ),
    (gate) =>
      Effect.andThen(
        Effect.sync(() => MutableHashMap.remove(gates, sessionId)),
        Deferred.succeed(gate, undefined),
      ),
  ).pipe(Effect.map((gate) => Deferred.succeed(gate, undefined)));
