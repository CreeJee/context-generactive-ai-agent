import { Duration, Effect, MutableRef, Option, Schedule } from "effect";
import { expect } from "vite-plus/test";
import { attachmentInstructions } from "../../src/agent/chat.ts";
import { sessionMessages } from "../../src/agent/history.ts";
import { Attachments } from "../../src/attachments/attachments.ts";
import { attachmentUrl } from "../../src/attachments/urls.ts";
import { Indexer } from "../../src/memory/embedding/indexer.ts";
import { MemoryEntries } from "../../src/memory/entries.ts";
import { ProviderRegistry } from "../../src/providers/registry.ts";
import {
  scriptedModel,
  scriptedSource,
  shownScriptedFailure,
} from "../../src/testing/scripted-model.ts";
import type { UserContent } from "../support/chat-client.ts";
import { chatApi } from "../support/chat-api.ts";
import { eventsOf, openPage, streamedText } from "../support/chat-client.ts";
import { tinyPng } from "../support/images.ts";
import { selectTestModel } from "../support/provider.ts";
import { TestEnv, testAgent } from "../support/test-env.ts";
import { freshSession, invocationsOf } from "./tab.ts";
import { sqlGet } from "../support/sql.ts";

/** Starts one run on the chat API: its stream of events, or the server's refusal. */
const post = Effect.fnUntraced(function* (sessionId: string, content: UserContent) {
  const api = yield* chatApi;
  const runId = `${sessionId}-run`;
  return yield* api.run({
    params: { session: sessionId },
    payload: { runId, messages: [{ id: runId, role: "user", content }] },
  });
});

const imagePart = Effect.fnUntraced(function* () {
  const attachment = yield* (yield* Attachments).save(tinyPng);
  return {
    attachment,
    part: {
      type: "image",
      source: { type: "url", value: attachmentUrl(attachment.id), mimeType: "image/png" },
    } as const,
  };
});

const inlineImage = {
  type: "image",
  source: { type: "data", value: expect.any(String), mimeType: expect.stringMatching(/^image\//) },
};

testAgent({ testProvider: {} })("chat runs", (it) => {
  it.effect("rejects empty user text before creating evidence or a run", () =>
    Effect.gen(function* () {
      yield* selectTestModel();
      const sessionId = yield* freshSession;
      expect(yield* Effect.flip(post(sessionId, ""))).toEqual({ error: "empty_message" });
      expect({
        runs: (yield* sqlGet(
          "SELECT count(*) AS count FROM chat_runs WHERE thread_id = ?",
          sessionId,
        ))?.count,
        users: (yield* sqlGet(
          "SELECT count(*) AS count FROM memory_entries WHERE session_id = ? AND kind = 'user'",
          sessionId,
        ))?.count,
      }).toEqual({ runs: 0, users: 0 });
    }),
  );

  it.effect("answers from memory through provider tools, records the run and indexes it", () =>
    Effect.gen(function* () {
      yield* selectTestModel();
      const { project } = yield* TestEnv;
      const memoryEntries = yield* MemoryEntries;
      const indexer = yield* Indexer;
      const earlier = yield* memoryEntries.append({
        projectId: project.id,
        sessionId: yield* freshSession,
        kind: "user",
        text: "저장소는 SQLite로 결정했다.",
      });
      yield* indexer.indexAll();
      const sessionId = yield* freshSession;

      const events = yield* eventsOf(yield* post(sessionId, "what did we decide? remember"));
      expect(streamedText(events)).toBe("Found: 저장소는 SQLite로 결정했다.");

      const recorded = yield* memoryEntries.session(sessionId);
      expect(recorded.map((memoryEntry) => memoryEntry.kind)).toEqual([
        "user",
        "assistant",
        "tool_call",
        "tool_result",
        "assistant",
      ]);
      expect(recorded[3].text).toContain(earlier.id);

      // Indexing runs in the background after the run; wait for it to catch up.
      const indexed = yield* indexer.pending.pipe(
        Effect.repeat({ until: (remaining) => remaining === 0, schedule: Schedule.spaced(20) }),
        Effect.timeoutOption(1_000),
      );
      expect(Option.isSome(indexed)).toBe(true);
    }),
  );

  it.effect("refuses to run for an unknown session", () =>
    Effect.gen(function* () {
      yield* selectTestModel();
      expect(yield* Effect.flip(post("no-such-session", "hi"))).toEqual({
        error: "session_not_found",
      });
    }),
  );

  it.effect("stores images with the user statement and sends provider-neutral image parts", () =>
    Effect.gen(function* () {
      yield* selectTestModel("fast-1", "low");
      const sessionId = yield* freshSession;
      const invocations = yield* invocationsOf(sessionId);
      const { attachment, part } = yield* imagePart();
      const page = yield* openPage(sessionId);

      yield* page.send([{ type: "text", content: "look at #1 please" }, part]);
      expect(page.answer()).toBe("Saw 1 image(s)");

      const memoryEntries = yield* MemoryEntries;
      const attachments = yield* Attachments;
      const user = (yield* memoryEntries.session(sessionId)).find(
        (memoryEntry) => memoryEntry.kind === "user",
      );
      expect(user?.text).toBe("look at #1 please");
      expect((yield* attachments.forEntry(user?.id ?? "")).map((stored) => stored.id)).toEqual([
        attachment.id,
      ]);
      expect(invocations()[0]?.history.find((message) => message.role === "user")?.content).toEqual(
        [{ type: "text", content: "look at #1 please" }, inlineImage],
      );
      expect(invocations()[0]?.system.join("\n")).toContain(attachmentInstructions);

      // A later run replays the earlier image as inline data the provider can read.
      yield* page.send("look at it again");
      expect(invocations()).toHaveLength(2);
      expect(
        invocations()[1]?.history.flatMap((message) =>
          Array.isArray(message.content)
            ? message.content.filter((content) => content.type === "image")
            : [],
        ),
      ).toEqual([inlineImage]);
      expect(invocations()[1]?.system.join("\n")).toContain(attachmentInstructions);

      // The stored transcript shows the image again after a reload.
      const session = yield* memoryEntries.session(sessionId);
      const images = yield* Effect.forEach(
        session,
        (memoryEntry) =>
          Effect.map(attachments.forEntry(memoryEntry.id), (found) => ({
            memoryEntryId: memoryEntry.id,
            found,
          })),
        { concurrency: 1 },
      );
      const [firstUser] = sessionMessages(
        session,
        (memoryEntryId) =>
          images.find((entry) => entry.memoryEntryId === memoryEntryId)?.found ?? [],
      );
      expect(firstUser?.content).toEqual([{ type: "text", content: "look at #1 please" }, part]);
    }),
  );

  it.effect("a conversation without images gets no image instructions", () =>
    Effect.gen(function* () {
      yield* selectTestModel();
      const sessionId = yield* freshSession;
      const invocations = yield* invocationsOf(sessionId);
      yield* eventsOf(yield* post(sessionId, "hi"));
      expect(invocations()[0]?.system.join("\n")).not.toContain(attachmentInstructions);
    }),
  );

  it.effect("refuses images for a text-only model and unknown attachments", () =>
    Effect.gen(function* () {
      yield* selectTestModel("deep-1", "medium");
      const sessionId = yield* freshSession;
      const { part } = yield* imagePart();

      expect(
        yield* Effect.flip(post(sessionId, [{ type: "text", content: "look at this" }, part])),
      ).toMatchObject({ error: "images_not_supported" });
      expect(
        yield* Effect.flip(
          post(sessionId, [
            { type: "image", source: { type: "url", value: attachmentUrl("f".repeat(64)) } },
          ]),
        ),
      ).toEqual({ error: "unknown_attachment" });
    }),
  );
});

/** What AgentChat answers before any run when the account or provider cannot serve one. */
const refusal = Effect.flatMap(TestEnv, ({ session }) => Effect.flip(post(session.id, "hi")));

testAgent({ testProvider: { signedIn: false } })("chat runs signed out", (it) => {
  it.effect("refuses to run without login", () =>
    Effect.gen(function* () {
      expect(yield* refusal).toEqual({ error: "login_required" });
    }),
  );
});

testAgent({ testProvider: {} })("chat runs without a chosen model", (it) => {
  it.effect("refuses to run without a chosen model", () =>
    Effect.gen(function* () {
      expect(yield* refusal).toEqual({ error: "model_selection_required" });
    }),
  );
});

testAgent({ providerRegistry: ProviderRegistry.layer([], []) })(
  "chat runs without a provider",
  (it) => {
    it.effect("refuses to run when no provider can authenticate", () =>
      Effect.gen(function* () {
        expect(yield* refusal).toEqual({ error: "provider_auth_unavailable", provider: "openai" });
      }),
    );
  },
);

/** How many runs let their model go, as a run lets its pinned account go. */
const released = MutableRef.make(0);

testAgent({
  testProvider: {
    runModel: (_selection, run) =>
      Effect.gen(function* () {
        yield* Effect.addFinalizer(() => Effect.sync(() => MutableRef.increment(released)));
        const scripted = yield* scriptedModel([{ text: "hello" }]);
        return {
          model: yield* scripted.forRun(run),
          source: scriptedSource,
          shownFailure: shownScriptedFailure,
          promptCacheFor: Duration.hours(1),
        };
      }),
  },
})("a run's model", (it) => {
  it.effect("is let go once, when the run's stream ends", () =>
    Effect.gen(function* () {
      yield* selectTestModel();
      yield* eventsOf(yield* post(yield* freshSession, "hello"));
      expect(MutableRef.get(released)).toBe(1);
    }),
  );
});
