import { Effect, Fiber, Schedule, Schema } from "effect";
import { expect } from "vite-plus/test";
import { Sessions } from "memory-agent";
import { messageText } from "../../src/agent/compaction.ts";
import { RelayedApprovals } from "../../src/approvals/relayed.ts";
import { RunStore } from "../../src/loop/store.ts";
import type { PermissionMode } from "../../src/projects/projects.ts";
import type { DispatchDelivery } from "../../src/sessions/dispatches.ts";
import { delegate, freshProject, send, until } from "../agents/agent-env.ts";
import { openPage, sessionScopedResponder } from "../support/chat-client.ts";
import { selectTestModel } from "../support/provider.ts";
import { sqlAll } from "../support/sql.ts";
import { testAgent } from "../support/test-env.ts";

interface Handover {
  readonly toSession: string;
  readonly body: string;
  readonly delivery?: DispatchDelivery;
}

/** What the user types to have the test model call notify_session with `input`. */
const notifyMessage = (input: Handover) => `call notify_session ${JSON.stringify(input)}`;

/** What the user types to have the test model's subagent call notify_session with `input`. */
const childNotifyMessage = (input: Handover) =>
  `call run_subagent ${JSON.stringify({ task: notifyMessage(input) })}`;

/** Two conversations of a project of their own in `mode`: the one that notifies and its target. */
const twoSessions = Effect.fnUntraced(function* (mode: PermissionMode) {
  yield* selectTestModel();
  const { project, sessionId: source } = yield* freshProject(mode);
  const target = (yield* (yield* Sessions).create(project.id)).id;
  return { source, target };
});

const MessageRows = Schema.Array(
  Schema.Struct({ state: Schema.Literals(["waiting", "delivered"]), delivery: Schema.String }),
);
/** The messages other conversations left a conversation, as fixture SQL reads them. */
const messagesFor = (sessionId: string) =>
  Effect.flatMap(
    sqlAll(
      `SELECT state, delivery FROM orchestrator_notifications
       WHERE session_id = ? AND sender = 'conversation' ORDER BY created_at, id`,
      sessionId,
    ),
    Schema.decodeUnknownEffect(MessageRows),
  );

/** How many runs the conversation has had. */
const runCount = (sessionId: string) =>
  Effect.map(
    sqlAll("SELECT run_id FROM chat_runs WHERE thread_id = ?", sessionId),
    (rows) => rows.length,
  );

testAgent({ testProvider: { responder: sessionScopedResponder } })(
  "notify_session in full permission mode",
  (it) => {
    it.effect("a wake starts the other conversation's run, which delivers the message", () =>
      Effect.gen(function* () {
        const { source, target } = yield* twoSessions("full");
        // Only a conversation whose last run ended cleanly is woken.
        yield* send(target, "hello");
        const body = "handover-that-wakes";
        yield* send(source, notifyMessage({ toSession: target, body, delivery: "wake" }));
        const delivered = yield* messagesFor(target).pipe(
          Effect.repeat({
            until: (rows) => rows.length === 1 && rows.every((row) => row.state === "delivered"),
            schedule: Schedule.spaced("20 millis"),
          }),
          Effect.timeout("10 seconds"),
        );
        expect(delivered).toEqual([{ state: "delivered", delivery: "wake" }]);
        const told = (yield* (yield* RunStore).thread(target)).filter(
          (message) =>
            message.role === "user" &&
            message.orchestrator !== undefined &&
            messageText(message).includes(body),
        );
        expect(told).toHaveLength(1);
        // The user's turn and the run the wake started; the answered message starts no other.
        yield* Effect.sleep("300 millis");
        expect(yield* runCount(target)).toBe(2);
      }),
    );

    it.effect("a message for the next run starts no run", () =>
      Effect.gen(function* () {
        const { source, target } = yield* twoSessions("full");
        yield* send(target, "hello");
        yield* send(source, notifyMessage({ toSession: target, body: "handover-that-waits" }));
        yield* Effect.sleep("300 millis");
        expect(yield* runCount(target)).toBe(1);
        expect(yield* messagesFor(target)).toEqual([{ state: "waiting", delivery: "next_run" }]);
      }),
    );
  },
);

testAgent({ testProvider: { responder: sessionScopedResponder } })(
  "notify_session in ask permission mode",
  (it) => {
    it.effect("a wake waits for the user's approval and a plain message does not", () =>
      Effect.gen(function* () {
        const waking = yield* twoSessions("ask");
        const input = { toSession: waking.target, body: "handover-to-approve", delivery: "wake" };
        const page = yield* openPage(waking.source);
        yield* page.send(notifyMessage({ ...input, delivery: "wake" }));
        expect(page.pending()).toMatchObject([
          {
            reason: "tool_call",
            metadata: { kind: "approval", toolName: "notify_session", input },
          },
        ]);
        expect(yield* messagesFor(waking.target)).toEqual([]);

        const plain = yield* twoSessions("ask");
        const plainPage = yield* openPage(plain.source);
        yield* plainPage.send(notifyMessage({ toSession: plain.target, body: "handover-to-keep" }));
        expect(plainPage.pending()).toHaveLength(0);
        expect(yield* messagesFor(plain.target)).toEqual([
          { state: "waiting", delivery: "next_run" },
        ]);
      }),
    );

    it.effect("a subagent's wake goes to the parent's approval, not to a stopped child", () =>
      Effect.gen(function* () {
        const { source, target } = yield* twoSessions("ask");
        const relayed = yield* RelayedApprovals;
        const delegated = yield* Effect.forkChild(
          delegate(
            source,
            childNotifyMessage({
              toSession: target,
              body: "handover-of-a-child",
              delivery: "wake",
            }),
          ),
        );
        yield* until(
          Effect.map(relayed.pending(source), (pending) => pending.length === 1),
          "the child's approval",
        );
        const [request] = yield* relayed.pending(source);
        expect(request).toMatchObject({ toolName: "notify_session", askedBy: "every_call" });
        expect(yield* messagesFor(target)).toEqual([]);
        // The child's run goes on once the user answers: a denial leaves nothing.
        yield* relayed.answer(source, request!.id, false);
        expect(yield* Fiber.join(delegated)).toContain("User denied this action");
        expect(yield* messagesFor(target)).toEqual([]);
      }),
    );
  },
);
