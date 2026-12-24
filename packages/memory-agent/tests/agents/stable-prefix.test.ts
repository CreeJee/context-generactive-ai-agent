import { Array as Arr, Effect, MutableRef, Schema, Stream } from "effect";
import { expect } from "vite-plus/test";
import { NormalizedStreamEvent } from "../../src/oauth/protocol.ts";
import { createSubscriptionRuntime } from "../../src/providers/subscription-runtime.ts";
import { discoveryToolName } from "../../src/tools/discovery.ts";
import { selectTestModel } from "../support/provider.ts";
import { testAgent } from "../support/test-env.ts";
import { current, delegate, freshSession } from "./agent-env.ts";

const Sent = Schema.fromJsonString(
  Schema.Struct({
    system: Schema.Json,
    tools: Schema.Array(
      Schema.Struct({
        name: Schema.String,
        defer_loading: Schema.optionalKey(Schema.Boolean),
      }),
    ),
    messages: Schema.Array(Schema.Json),
  }),
);

const bodies = MutableRef.make<ReadonlyArray<string>>([]);
const isChild = (body: string) => body.includes("You are a subagent");
const isWork = (body: string) => body.includes(discoveryToolName);

const calls = (id: string, name: string, args: string) =>
  Stream.make(NormalizedStreamEvent["tool-call"]({ index: 0, id, name, arguments: args }));

/** Finds a tool, uses what it found, and answers; the parent also delegates to a child that does. */
const anthropic = createSubscriptionRuntime("anthropic", {
  stream: (body) => {
    if (!isWork(body)) return Stream.make(NormalizedStreamEvent.text({ text: "title" }));
    const step = Arr.countBy(MutableRef.get(bodies), (sent) => isChild(sent) === isChild(body));
    MutableRef.update(bodies, Arr.append(body));
    const who = isChild(body) ? "child" : "parent";
    return step === 0
      ? calls(`${who}-1`, discoveryToolName, '{"toolNames":["delete_file"]}')
      : step === 1
        ? calls(`${who}-2`, "delete_file", '{"path":"none.txt","expectedSha256":"0"}')
        : step === 2 && who === "parent"
          ? calls("parent-3", "run_subagent", '{"task":"clean up"}')
          : Stream.make(NormalizedStreamEvent.text({ text: "done" }));
  },
});

/** The conversation's requests, without the cache markers that move to each one's end. */
const requests = (child: boolean) =>
  Effect.forEach(
    MutableRef.get(bodies).filter((body) => isChild(body) === child),
    (body) =>
      Schema.decodeEffect(Sent)(
        body.replaceAll(/,"cache_control":\{[^}]*\}|"cache_control":\{[^}]*\},?/gu, ""),
      ),
    { concurrency: 1 },
  );

testAgent({
  testProvider: {
    runModel: (_selection, run) =>
      anthropic.model(
        { provider: "anthropic", model: "claude-sonnet-5-6", reasoningEffort: "low" },
        run,
      ),
  },
})("a conversation on an Anthropic subscription", (it) => {
  it.effect("only adds to what it sent before, in the chat and in a subagent", () =>
    Effect.gen(function* () {
      yield* current(selectTestModel());
      const sessionId = yield* freshSession;
      yield* delegate(sessionId, "clean up");
      const parent = yield* requests(false);
      const child = yield* requests(true);
      expect(parent.length).toBeGreaterThanOrEqual(4);
      expect(child).toHaveLength(3);
      for (const sent of [parent, child]) {
        const [first] = sent;
        expect(first?.tools).toContainEqual({ name: "delete_file", defer_loading: true });
        Arr.zip(sent, sent.slice(1)).forEach(([before, after]) => {
          expect(after.tools).toEqual(before.tools);
          expect(after.system).toEqual(before.system);
          expect(after.messages.slice(0, before.messages.length)).toEqual(before.messages);
        });
      }
    }),
  );
});
