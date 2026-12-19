import { Effect, Stream } from "effect";
import { expect } from "vite-plus/test";
import { AgentChat } from "../../src/agent/chat.ts";
import { AppEvents } from "../../src/events/app-events.ts";
import type { PermissionMode } from "../../src/projects/projects.ts";
import { Projects } from "../../src/projects/projects.ts";
import { SessionDispatches } from "../../src/sessions/dispatches.ts";
import { Sessions } from "../../src/sessions/sessions.ts";
import { freshProject, send } from "../agents/agent-env.ts";
import { sessionScopedResponder } from "../support/chat-client.ts";
import { selectTestModel } from "../support/provider.ts";
import { testAgent } from "../support/test-env.ts";

const twoSessions = Effect.fnUntraced(function* (mode: PermissionMode) {
  yield* selectTestModel();
  const { project, sessionId: source } = yield* freshProject(mode);
  const target = (yield* (yield* Sessions).create(project.id)).id;
  return { project, source, target };
});

const leaveDispatch = Effect.fnUntraced(function* (
  projectId: string,
  source: string,
  target: string,
  body: string,
) {
  const project = yield* Effect.fromNullishOr(yield* (yield* Projects).get(projectId));
  yield* (yield* SessionDispatches).notify({
    projectId: project.id,
    fromSessionId: source,
    fromRunId: "notify-run",
  })({
    toSessionId: target,
    body,
    delivery: "next_run",
  });
  yield* (yield* AppEvents).publishSession(target, "notifications");
});

testAgent({ testProvider: { responder: sessionScopedResponder } })(
  "the notifications that wait for a conversation's next answer",
  (it) => {
    it.effect("a message another conversation left is listed until a run delivers it", () =>
      Effect.gen(function* () {
        const { project, source, target } = yield* twoSessions("full");
        const chat = yield* AgentChat;
        const body = "handover-that-is-listed";
        expect(yield* chat.waitingNotifications(target)).toEqual({ items: [] });

        yield* leaveDispatch(project.id, source, target, body);
        const { items } = yield* chat.waitingNotifications(target);
        expect(items).toMatchObject([
          { _tag: "Conversation", fromSessionId: source, body, delivery: "next_run" },
        ]);
        // The sender is not told its own message.
        expect(yield* chat.waitingNotifications(source)).toEqual({ items: [] });

        yield* send(target, "hello");
        expect(yield* chat.waitingNotifications(target)).toEqual({ items: [] });
      }),
    );

    it.effect("an unknown conversation is refused", () =>
      Effect.gen(function* () {
        const chat = yield* AgentChat;
        expect(yield* Effect.flip(chat.waitingNotifications("no-such-session"))).toEqual({
          error: "session_not_found",
        });
      }),
    );

    it.effect("leaving a message tells the pages that follow the target conversation", () =>
      Effect.gen(function* () {
        const { project, source, target } = yield* twoSessions("full");
        const frames = yield* (yield* AppEvents).sessionStream(target);
        yield* leaveDispatch(project.id, source, target, "handover-that-is-told");
        const told = yield* frames.pipe(
          Stream.filter((frame) => frame.event === "changed"),
          Stream.map((frame) => frame.data),
          Stream.filter((data) => data.scope === "session" && data.topic === "notifications"),
          Stream.take(1),
          Stream.runCollect,
          Effect.timeout("5 seconds"),
        );
        expect(told).toMatchObject([{ scope: "session", sessionId: target }]);
      }),
    );
  },
);
