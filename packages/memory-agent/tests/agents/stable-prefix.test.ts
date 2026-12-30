import { Array as Arr, Effect, MutableRef, Option, Schema, Stream } from "effect";
import { expect } from "vite-plus/test";
import { AgentProgressMemos } from "../../src/memory/progress-memo.ts";
import { NormalizedStreamEvent } from "../../src/oauth/protocol.ts";
import { createSubscriptionRuntime } from "../../src/providers/subscription-runtime.ts";
import { Subagents, subagentThreadId } from "../../src/subagents/subagents.ts";
import { readDeferredToolsName } from "../../src/tools/deferred.ts";
import { selectTestModel } from "../support/provider.ts";
import { callTool } from "../support/run-tools.ts";
import { TestEnv, testAgent } from "../support/test-env.ts";
import { current, delegate, encodeJson, freshSession } from "./agent-env.ts";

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
const nextMessage = "now the rest";
const secret = `ghp_${"a1B2".repeat(9)}`;
const isChild = (body: string) => body.includes("You are a subagent");
const isWork = (body: string) => body.includes(readDeferredToolsName);

/** What each conversation calls, in order: it finds a tool, uses it, and the chat delegates. */
const callsOf = (body: string) =>
  isChild(body)
    ? [
        ["child-find", readDeferredToolsName, '{"toolNames":["delete_file"]}'],
        ["child-use", "delete_file", '{"path":"none.txt","expectedSha256":"0"}'],
      ]
    : [
        ["chat-find", readDeferredToolsName, '{"toolNames":["delete_file"]}'],
        ["chat-use", "delete_file", '{"path":"none.txt","expectedSha256":"0"}'],
        ["chat-delegate", "run_subagent", '{"agent":"cleaner","request":"clean up"}'],
        ...(body.includes(nextMessage)
          ? [
              ["chat-memo", "edit_memo", `{"add":[{"kind":"open","text":"rotate ${secret}"}]}`],
              [
                "chat-delegate-again",
                "run_subagent",
                '{"agent":"cleaner","request":"and the rest"}',
              ],
            ]
          : []),
      ];

/** Makes each conversation's calls that its request does not show yet, then answers. */
const anthropic = createSubscriptionRuntime({
  provider: "anthropic",
  client: Effect.succeed({
    stream: (body) => {
      if (!isWork(body)) return Stream.make(NormalizedStreamEvent.text({ text: "title" }));
      MutableRef.update(bodies, Arr.append(body));
      return Option.match(
        Arr.findFirst(callsOf(body), ([id]) => !body.includes(`"${id}"`)),
        {
          onNone: () => Stream.make(NormalizedStreamEvent.text({ text: "done" })),
          onSome: ([id, name, args]) =>
            Stream.make(
              NormalizedStreamEvent["tool-call"]({ index: 0, id, name, arguments: args }),
            ),
        },
      );
    },
  }),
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
      const { project } = yield* TestEnv;
      const sessionId = yield* freshSession;
      yield* delegate(sessionId, "clean up");
      const [child] = yield* current(
        Effect.flatMap(Subagents, (subagents) => subagents.statuses(sessionId, Option.none())),
      );
      // Written outside the conversations, so no answer of theirs shows it.
      yield* Effect.forEach(
        [sessionId, subagentThreadId(child.id)],
        (threadId) =>
          current(
            Effect.flatMap(AgentProgressMemos, (memos) =>
              callTool(
                [memos.toolFor({ projectId: project.id, sessionId: threadId, runId: "earlier" })],
                "edit_memo",
                { add: [{ kind: "open", text: `left by ${threadId}` }] },
              ),
            ),
          ),
        { concurrency: 1 },
      );
      yield* delegate(sessionId, nextMessage);
      for (const [threadId, sent] of [
        [sessionId, yield* requests(false)],
        [subagentThreadId(child.id), yield* requests(true)],
      ] as const) {
        const [first] = sent;
        expect(first?.tools).toContainEqual({ name: "delete_file", defer_loading: true });
        const told = yield* encodeJson(sent.at(-1)?.messages);
        expect(told).toContain(`left by ${threadId}`);
        // The chat's own change is told by its answer, though a secret in it is not kept.
        expect(told.split("Progress memo: your own notes")).toHaveLength(2);
        Arr.zip(sent, sent.slice(1)).forEach(([before, after]) => {
          expect(after.tools).toEqual(before.tools);
          expect(after.system).toEqual(before.system);
          expect(after.messages.slice(0, before.messages.length)).toEqual(before.messages);
        });
      }
    }),
  );
});
