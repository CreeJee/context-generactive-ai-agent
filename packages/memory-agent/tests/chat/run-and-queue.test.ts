import { Effect, Fiber, Match, Option, Schedule } from "effect";
import { SqlError } from "effect/sql";
import { expect, vi } from "vite-plus/test";
import { messageText } from "../../src/agent/compaction.ts";
import { RunStore } from "../../src/run-loop/store.ts";
import { QueuedMessages } from "../../src/queued-messages/queue.ts";
import {
  NextDelivery,
  QueuedMessageEdit,
  QueuedMessageState,
  type UserMessageDelivery,
} from "../../src/queued-messages/queue-state.ts";
import { GoalStates } from "../../src/goals/goal-state.ts";
import { type ChatPage, openPage, sendStatement } from "../support/chat-client.ts";
import { selectTestModel } from "../support/provider.ts";
import { TestEnv, testAgent } from "../support/test-env.ts";
import {
  agentChat,
  current,
  freshSession,
  gatedResponder,
  holdDelayedResponses,
  invocationsOf,
  until,
  userTexts,
} from "./tab.ts";

/** A fresh session with a chosen model whose delayed responses wait for `release`. */
const chatSession = Effect.gen(function* () {
  yield* current(selectTestModel());
  const id = yield* freshSession;
  const release = yield* holdDelayedResponses(id);
  return { id, release, invocations: yield* invocationsOf(id) };
});

const statusOf = (sessionId: string) =>
  Effect.flatMap(agentChat, (agent) => agent.status(sessionId));

const queueOf = (sessionId: string) =>
  Effect.flatMap(agentChat, (agent) => agent.queuedMessages(sessionId));

const addQueuedMessage = (sessionId: string, text: string, delivery: UserMessageDelivery) =>
  Effect.flatMap(agentChat, (agent) =>
    agent.addQueuedMessage(sessionId, { text, attachmentIds: [], delivery }),
  );

/** Send from the page without waiting: the send ends only once the run's stream does. */
const sendInBackground = (page: ChatPage, text: string) =>
  Effect.forkChild(page.send(text), { startImmediately: true });

testAgent({ testProvider: { responder: gatedResponder } })("chat runs", (it) => {
  it.effect("a reloaded page rejoins a durable app run without invoking the provider again", () =>
    Effect.gen(function* () {
      const session = yield* chatSession;
      const first = yield* openPage(session.id);
      const sending = yield* sendInBackground(first, "please be slow");
      yield* until(() => session.invocations().length === 1, "the provider run to start");
      // The tab reloads mid-answer.
      yield* Fiber.interrupt(sending);
      const second = yield* openPage(session.id);
      yield* session.release;
      yield* second.rejoin;
      expect(second.answer()).toBe("done");
      expect(session.invocations()).toHaveLength(1);
      expect((yield* statusOf(session.id)).lastRun?.status).toBe("completed");
    }),
  );

  it.effect(
    "a statement whose page leaves before its run starts still reaches the conversation",
    () =>
      Effect.gen(function* () {
        const session = yield* chatSession;
        const agent = yield* agentChat;
        const starting = yield* Effect.forkChild(
          agent.start(
            {
              runId: `${session.id}-left`,
              messages: [{ id: "m-1", role: "user", content: "hi" }],
            },
            session.id,
          ),
          { startImmediately: true },
        );
        // The request ends before the statement has a run.
        yield* Fiber.interrupt(starting);
        yield* until(() => session.invocations().length === 1, "the statement's run to start");
        const reloaded = yield* openPage(session.id);
        yield* reloaded.rejoin;
        expect(reloaded.texts("user")).toEqual(["hi"]);
      }),
  );

  it.effect("cancel stops the running run and reports that it really stopped", () =>
    Effect.gen(function* () {
      const session = yield* chatSession;
      const agent = yield* agentChat;
      const page = yield* openPage(session.id);
      const sending = yield* sendInBackground(page, "please be slow");
      yield* until(() => session.invocations().length === 1, "the provider run to start");
      const running = yield* statusOf(session.id);
      expect(running.running).not.toBeNull();
      Object.values(running.actions.moves).forEach((decision) => {
        expect(decision).toEqual({ allowed: false, reason: "run_in_progress" });
      });
      expect(running.actions.controls.resume).toEqual({
        allowed: false,
        reason: "run_in_progress",
      });
      expect(yield* Effect.flip(agent.moveGoalPhase(session.id, "goal"))).toEqual({
        error: "run_in_progress",
      });
      expect(yield* agent.cancel(session.id)).toMatchObject({
        stopped: true,
        status: "aborted",
      });
      yield* Fiber.join(sending);
      expect(session.invocations()).toHaveLength(1);
      expect(page.answer()).not.toContain("done");
      const status = yield* statusOf(session.id);
      expect(status.running).toBeNull();
      expect(status.lastRun?.status).toBe("aborted");
      // Nothing is running any more, so a second cancel has nothing to stop.
      expect(yield* Effect.flip(agent.cancel(session.id))).toEqual({
        error: "no_running_run",
      });
      // A reload shows exactly the durable text saved before cancellation and does not rerun it.
      const reloaded = yield* openPage(session.id);
      expect(reloaded.view().messages.length).toBeGreaterThan(0);
      expect(reloaded.answer()).toBe(page.answer());
      expect(session.invocations()).toHaveLength(1);
    }),
  );

  it.effect("cancel stops a running Plan-phase run without changing its Goal phase", () =>
    Effect.gen(function* () {
      const session = yield* chatSession;
      const agent = yield* agentChat;
      yield* agent.moveGoalPhase(session.id, "goal");
      yield* sendInBackground(yield* openPage(session.id), "please be slow");
      yield* until(() => session.invocations().length === 1, "the Plan run to start");
      const running = yield* statusOf(session.id);
      expect(running.running).not.toBeNull();
      expect(running.actions.moves.goal).toEqual({ allowed: false, reason: "run_in_progress" });
      expect(yield* agent.cancel(session.id)).toMatchObject({
        runId: running.running!.runId,
        stopped: true,
        status: "aborted",
      });
      const stopped = yield* statusOf(session.id);
      expect(stopped.running).toBeNull();
      expect(stopped.lastRun).toMatchObject({ runId: running.running!.runId, status: "aborted" });
      expect(stopped.actions.moves.goal).toEqual({ allowed: true });
      expect(yield* (yield* GoalStates).get(session.id)).toMatchObject({
        phase: "planning",
      });
    }),
  );

  it.effect("a second run in the same session is refused while the first is answering", () =>
    Effect.gen(function* () {
      const session = yield* chatSession;
      const agent = yield* agentChat;
      yield* sendInBackground(yield* openPage(session.id), "please be slow");
      yield* until(() => session.invocations().length === 1, "the first run to start");
      expect(
        yield* Effect.flip(sendStatement(session.id, `${session.id}-second`, "hi")),
      ).toMatchObject({
        error: "run_in_progress",
      });
      yield* agent.cancel(session.id);
    }),
  );
});

testAgent({ testProvider: { responder: gatedResponder } })("message queue", (it) => {
  it.effect("claim reserves the head against mutations, then release and delivery clear it", () =>
    Effect.gen(function* () {
      const sessionId = yield* freshSession;
      const queue = yield* QueuedMessages;
      const first = yield* queue.add(sessionId, "first", [], "wake");
      const second = yield* queue.add(sessionId, "second", [], "wake");
      expect((yield* queue.claimNext(sessionId))?.id).toBe(first.id);
      expect(yield* queue.claimNext(sessionId)).toBeNull();
      yield* Effect.forEach(
        [
          queue.edit(sessionId, first.id, "draft"),
          queue.save(sessionId, first.id, "changed"),
          queue.remove(sessionId, first.id),
          queue.confirm(sessionId, first.id),
        ],
        Effect.fnUntraced(function* (change) {
          expect(yield* Effect.flip(change)).toMatchObject({ reason: "reserved" });
        }),
        { discard: true, concurrency: 1 },
      );
      expect((yield* queue.get(sessionId, first.id))?.text).toBe("first");
      yield* queue.releaseNext(sessionId, "wrong-id");
      expect(yield* queue.claimNext(sessionId)).toBeNull();
      yield* queue.releaseNext(sessionId, first.id);
      expect((yield* queue.claimNext(sessionId))?.id).toBe(first.id);
      yield* queue.markDelivered(first.id, "next_run", null);
      expect((yield* queue.claimNext(sessionId))?.id).toBe(second.id);
    }),
  );

  it.effect(
    "claim only decodes the first pending item, respecting barriers and terminal entries",
    () =>
      Effect.gen(function* () {
        const sessionId = yield* freshSession;
        const queue = yield* QueuedMessages;
        const terminal = yield* queue.add(sessionId, "already delivered", [], "wake");
        yield* queue.markDelivered(terminal.id, "next_run", null);
        const failed = yield* queue.add(sessionId, "already failed", [], "wake");
        yield* queue.failUndelivered(sessionId, "unavailable");
        expect(
          QueuedMessageState.$is("failed")((yield* queue.get(sessionId, failed.id))?.state),
        ).toBe(true);
        expect(yield* queue.deliverable(sessionId)).toEqual([]);
        const barrier = yield* queue.add(sessionId, "editing", [], "wake");
        const next = yield* queue.add(sessionId, "waiting", [], "wake");
        yield* queue.edit(sessionId, barrier.id, "draft");
        expect((yield* queue.snapshot(sessionId)).nextDelivery).toEqual(
          NextDelivery.blocked({ messageId: barrier.id, reason: "editing" }),
        );
        expect(yield* queue.claimNext(sessionId)).toBeNull();
        expect(yield* queue.deliverable(sessionId)).toEqual([]);
        yield* queue.remove(sessionId, barrier.id);
        expect((yield* queue.snapshot(sessionId)).nextDelivery).toEqual(NextDelivery.server());
        expect((yield* queue.deliverable(sessionId)).map((message) => message.id)).toEqual([
          next.id,
        ]);
        expect((yield* queue.claimNext(sessionId))?.id).toBe(next.id);
      }),
  );

  it.effect("tool boundary streams only the waiting prefix across terminal rows", () =>
    Effect.gen(function* () {
      const sessionId = yield* freshSession;
      const queue = yield* QueuedMessages;
      yield* queue.add(sessionId, "failed", [], "wake");
      yield* queue.failUndelivered(sessionId, "unavailable");
      const first = yield* queue.add(sessionId, "first", [], "wake");
      const delivered = yield* queue.add(sessionId, "delivered", [], "wake");
      yield* queue.markDelivered(delivered.id, "tool_boundary", null);
      const second = yield* queue.add(sessionId, "second", [], "wake");
      const barrier = yield* queue.add(sessionId, "suspended", [], "wake");
      const behind = yield* queue.add(sessionId, "behind", [], "wake");
      yield* queue.suspendWaiting(sessionId);
      yield* queue.confirm(sessionId, first.id);
      yield* queue.confirm(sessionId, second.id);
      expect((yield* queue.deliverable(sessionId)).map((item) => item.id)).toEqual([
        first.id,
        second.id,
      ]);
      expect((yield* queue.claimNext(sessionId))?.id).toBe(first.id);
      yield* queue.releaseNext(sessionId, first.id);
      yield* queue.confirm(sessionId, barrier.id);
      yield* queue.confirm(sessionId, behind.id);
      expect((yield* queue.deliverable(sessionId)).map((item) => item.id)).toEqual([
        first.id,
        second.id,
        barrier.id,
        behind.id,
      ]);
    }),
  );

  it.effect("suspending during a claim keeps the message suspended after release", () =>
    Effect.gen(function* () {
      const sessionId = yield* freshSession;
      const queue = yield* QueuedMessages;
      const item = yield* queue.add(sessionId, "first", [], "wake");
      expect((yield* queue.claimNext(sessionId))?.id).toBe(item.id);
      yield* queue.suspendWaiting(sessionId);
      expect((yield* queue.get(sessionId, item.id))?.state).toEqual(
        QueuedMessageState.waiting({ delivery: "wake" }),
      );
      expect(yield* queue.claimNext(sessionId)).toBeNull();
      yield* queue.releaseNext(sessionId, item.id);
      expect((yield* queue.get(sessionId, item.id))?.state).toEqual(
        QueuedMessageState.suspended({ draft: null }),
      );
      expect(yield* queue.claimNext(sessionId)).toBeNull();
      yield* queue.confirm(sessionId, item.id);
      expect((yield* queue.claimNext(sessionId))?.id).toBe(item.id);
    }),
  );

  it.effect(
    "server-authoritative statements persist once instead of resending the whole transcript",
    () =>
      Effect.gen(function* () {
        const session = yield* chatSession;
        const page = yield* openPage(session.id);
        yield* page.send("first statement");
        yield* page.send("second statement");

        const reloaded = yield* openPage(session.id);
        expect(reloaded.texts("user")).toEqual(["first statement", "second statement"]);
      }),
    15_000,
  );

  it.effect("a queued message reaches the agent when the next tool call returns", () =>
    Effect.gen(function* () {
      const session = yield* chatSession;
      const sending = yield* sendInBackground(yield* openPage(session.id), "please check files");
      const active = yield* statusOf(session.id).pipe(
        Effect.repeat({
          until: (status) => status.running !== null,
          schedule: Schedule.spaced(20),
        }),
        Effect.timeoutOption(1_000),
      );
      expect(Option.isSome(active)).toBe(true);

      const queued = yield* addQueuedMessage(session.id, "look in the tests folder", "wake");
      expect(queued.state).toEqual(QueuedMessageState.waiting({ delivery: "wake" }));
      yield* session.release;

      yield* Fiber.join(sending);
      expect(session.invocations()).toHaveLength(2);
      expect(
        session
          .invocations()[1]
          ?.history.some(
            (message) => message.role === "user" && message.content === "look in the tests folder",
          ),
      ).toBe(true);
      const [delivered] = (yield* queueOf(session.id)).items;
      expect(
        delivered !== undefined &&
          QueuedMessageState.$is("delivered")(delivered.state) &&
          delivered.state.via,
      ).toBe("tool_boundary");
      expect(yield* userTexts(session.id)).toEqual([
        "please check files",
        "look in the tests folder",
      ]);

      // The saved conversation has it too, so the next send does not drop it.
      const reloaded = yield* openPage(session.id);
      expect(reloaded.texts("user")).toEqual(["please check files", "look in the tests folder"]);
    }),
  );

  it.effect("steering cuts the answer and the server sends the messages next", () =>
    Effect.gen(function* () {
      const session = yield* chatSession;
      const sending = yield* sendInBackground(yield* openPage(session.id), "please be slow");
      yield* until(() => session.invocations().length === 1, "the run to start");
      // No page holds the session afterwards: only the server can send what follows.
      yield* Fiber.interrupt(sending);

      // Steering takes the message waiting before it along, so the order holds.
      yield* addQueuedMessage(session.id, "and the tests", "wake");
      yield* addQueuedMessage(session.id, "shorter please", "steer");

      // The slow answer is never released: the cut ends it, then each message gets a run.
      yield* until(() => session.invocations().length === 3, "both steered runs");
      expect(session.invocations().map((invocation) => invocation.history.at(-1))).toMatchObject([
        { role: "user", content: "please be slow" },
        { role: "user", content: "and the tests" },
        { role: "user", content: "shorter please" },
      ]);
      yield* statusOf(session.id).pipe(
        Effect.repeat({
          until: (status) => status.running === null && status.lastRun?.status === "completed",
          schedule: Schedule.spaced(20),
        }),
      );
      expect((yield* queueOf(session.id)).nextDelivery).toEqual(NextDelivery.empty());
      expect(yield* userTexts(session.id)).toEqual([
        "please be slow",
        "and the tests",
        "shorter please",
      ]);

      // With nothing answering there is nothing to queue for or steer into.
      expect(yield* Effect.flip(addQueuedMessage(session.id, "too late", "steer"))).toEqual({
        error: "not_running",
      });
    }),
  );

  it.effect("after a normal finish the server starts a run with each queued message", () =>
    Effect.gen(function* () {
      const session = yield* chatSession;
      const agent = yield* agentChat;
      const page = yield* openPage(session.id);
      const sending = yield* sendInBackground(page, "please be slow");
      yield* until(() => session.invocations().length === 1, "the answer to start");
      const first = yield* addQueuedMessage(session.id, "hello again", "wake");
      yield* addQueuedMessage(session.id, "and once more", "wake");
      // The server sends the head as it is when the run ends, not as it was queued.
      yield* agent.editQueuedMessage(
        session.id,
        first.id,
        QueuedMessageEdit.save({ text: "hello, freshly edited" }),
      );
      yield* session.release;
      yield* Fiber.join(sending);
      expect(page.answer()).toContain("done");

      // No tool call happened, so each waiting message gets a run of its own, in order.
      yield* until(() => session.invocations().length === 3, "both queued runs");
      expect(session.invocations().map((invocation) => invocation.history.at(-1))).toMatchObject([
        { role: "user", content: "please be slow" },
        { role: "user", content: "hello, freshly edited" },
        { role: "user", content: "and once more" },
      ]);
      yield* statusOf(session.id).pipe(
        Effect.repeat({
          until: (status) => status.running === null && status.lastRun?.status === "completed",
          schedule: Schedule.spaced(20),
        }),
      );
      expect((yield* queueOf(session.id)).nextDelivery).toEqual(NextDelivery.empty());
      // The stored conversation keeps the queued message under its queue id.
      const reloaded = yield* openPage(session.id);
      expect(reloaded.texts("user")).toEqual([
        "please be slow",
        "hello, freshly edited",
        "and once more",
      ]);
      expect(reloaded.view().messages.filter((message) => message.role === "user")[1]?.id).toBe(
        first.id,
      );
    }),
  );

  it.effect(
    "a queue that failed to advance holds what was waiting until the user confirms it",
    () =>
      Effect.gen(function* () {
        const session = yield* chatSession;
        const runStore = yield* RunStore;
        // A recorded finish would have the server send the message next.
        const sending = yield* sendInBackground(yield* openPage(session.id), "please be slow");
        yield* until(() => session.invocations().length === 1, "the answer to start");
        yield* addQueuedMessage(session.id, "and the tests", "wake");
        const runId = (yield* statusOf(session.id)).running!.runId;
        const original = runStore.run;
        const lookup = vi.spyOn(runStore, "run").mockImplementation((id) =>
          id === runId
            ? Effect.fail(
                SqlError.SqlError.make({
                  reason: SqlError.classifySqliteError(new Error("store unavailable")),
                }),
              )
            : original(id),
        );
        yield* Effect.addFinalizer(() => Effect.sync(() => lookup.mockRestore()));
        yield* session.release;
        yield* Fiber.join(sending);
        yield* queueOf(session.id).pipe(
          Effect.repeat({
            until: (snapshot) =>
              snapshot.items[0] !== undefined &&
              QueuedMessageState.$is("suspended")(snapshot.items[0].state),
            schedule: Schedule.spaced(20),
          }),
        );
      }),
  );

  it.effect("a cancel holds what was waiting until the user confirms it, then it is sent", () =>
    Effect.gen(function* () {
      const session = yield* chatSession;
      const agent = yield* agentChat;
      const sending = yield* sendInBackground(yield* openPage(session.id), "please be slow");
      yield* until(() => session.invocations().length === 1, "the answer to start");
      yield* addQueuedMessage(session.id, "never mind", "wake");
      yield* agent.cancel(session.id);
      yield* Fiber.join(sending);
      expect(session.invocations()).toHaveLength(1);

      const [suspended] = (yield* queueOf(session.id)).items;
      expect(suspended?.state).toEqual(QueuedMessageState.suspended({ draft: null }));
      const confirmed = yield* agent.editQueuedMessage(
        session.id,
        suspended.id,
        QueuedMessageEdit.confirm(),
      );
      expect(confirmed?.state).toEqual(QueuedMessageState.waiting({ delivery: "wake" }));
      // Confirming is the user's go: with nothing running, the server starts the next run with it.
      yield* until(() => session.invocations().length === 2, "the confirmed message's run");
      expect(session.invocations()[1]?.history.at(-1)).toMatchObject({
        role: "user",
        content: "never mind",
      });
    }),
  );
});

// Reopening replaces the agent, so these tests reach every service through `env.use`.
testAgent({ testProvider: { responder: gatedResponder } })("chat across restarts", (it) => {
  it.effect(
    "queue order holds behind a message being edited, and a restart holds everything for confirmation",
    () =>
      Effect.gen(function* () {
        const env = yield* TestEnv;
        const sessionId = yield* freshSession;
        const queue = yield* current(QueuedMessages);
        const [a, b, c] = yield* Effect.forEach(
          ["first", "second", "third"],
          (text) => queue.add(sessionId, text, [], "wake"),
          { concurrency: 1 },
        );
        const texts = Effect.map(queue.deliverable(sessionId), (found) =>
          found.map((message) => message.text),
        );

        expect(yield* texts).toEqual(["first", "second", "third"]);
        expect((yield* queue.snapshot(sessionId)).nextDelivery).toEqual(NextDelivery.server());
        yield* queue.edit(sessionId, b.id, "second, half typed");
        // The edited message and everything after it wait; unsaved text is not the message.
        expect(yield* texts).toEqual(["first"]);
        expect((yield* queue.snapshot(sessionId)).nextDelivery).toEqual(NextDelivery.server());
        // A snapshot is advisory: delivery reselects after each edit.
        yield* queue.edit(sessionId, a.id, "first draft");
        expect((yield* queue.snapshot(sessionId)).nextDelivery).toEqual(
          NextDelivery.blocked({ messageId: a.id, reason: "editing" }),
        );
        expect(yield* queue.deliverable(sessionId)).toEqual([]);
        yield* queue.save(sessionId, a.id, "first");
        expect(yield* queue.get(sessionId, b.id)).toMatchObject({
          text: "second",
          state: QueuedMessageState.editing({ draft: "second, half typed" }),
        });
        yield* queue.save(sessionId, b.id, "second, edited");
        expect(yield* texts).toEqual(["first", "second, edited", "third"]);

        yield* queue.remove(sessionId, a.id);
        yield* queue.edit(sessionId, c.id, "third, unsaved");
        yield* env.reopen;
        const after = yield* current(QueuedMessages);
        // Nothing goes out on its own after a restart; the unsaved edit is kept as a draft.
        expect(yield* after.deliverable(sessionId)).toEqual([]);
        expect((yield* after.snapshot(sessionId)).nextDelivery).toEqual(
          NextDelivery.blocked({ messageId: b.id, reason: "suspended" }),
        );
        expect((yield* after.list(sessionId, null)).map((message) => message.state)).toEqual([
          QueuedMessageState.suspended({ draft: null }),
          QueuedMessageState.suspended({ draft: "third, unsaved" }),
        ]);
        yield* after.confirm(sessionId, b.id);
        expect((yield* after.deliverable(sessionId)).map((message) => message.text)).toEqual([
          "second, edited",
        ]);
        yield* after.markDelivered(b.id, "next_run", null);
        expect((yield* after.snapshot(sessionId)).nextDelivery).toEqual(
          NextDelivery.blocked({ messageId: c.id, reason: "suspended" }),
        );
        yield* after.remove(sessionId, c.id);
        expect((yield* after.snapshot(sessionId)).nextDelivery).toEqual(NextDelivery.empty());
      }),
  );

  // The closing service leaves an answer it stopped running, as a crash would, so the next start
  // cuts it off and continues it like the approval wait.
  it.effect.each([
    { interrupted: "answer", message: "please be slow" },
    { interrupted: "approval", message: "please use the shell" },
  ] as const)(
    "a restart during an unfinished $interrupted marks the run failed and continues in a new run",
    ({ interrupted, message }) =>
      Effect.gen(function* () {
        const env = yield* TestEnv;
        const session = yield* chatSession;
        const page = yield* openPage(session.id);
        const sending = yield* sendInBackground(page, message);
        yield* Match.value(interrupted).pipe(
          Match.when("answer", () =>
            until(() => session.invocations().length === 1, "the run to be answering"),
          ),
          Match.when("approval", () =>
            // Approval ends the run, so its stream ends with the approval it waits for.
            Effect.gen(function* () {
              yield* Fiber.join(sending);
              expect(page.pending()).toHaveLength(1);
            }),
          ),
          Match.exhaustive,
        );
        yield* Fiber.interrupt(sending);
        const asked = session.invocations().length;
        const cut = (yield* statusOf(session.id)).lastRun?.runId;
        yield* env.reopen;
        expect(Option.getOrNull(yield* (yield* current(RunStore)).run(String(cut)))).toMatchObject({
          status: "failed",
          error: { code: "server_restarted" },
        });
        // The disconnected run's approval is not offered again.
        expect(
          (yield* (yield* current(RunStore)).pendingInterrupts(session.id)).filter(
            (entry) => entry.runId === cut,
          ),
        ).toEqual([]);
        // The server goes on in a new run whose model is told why.
        yield* until(() => session.invocations().length > asked, "the continuation");
        const invocation = session.invocations()[asked];
        expect(
          invocation.history.some(
            (message) =>
              message.role === "user" &&
              messageText(message).includes("The server restarted while the previous answer"),
          ),
        ).toBe(true);
      }),
  );
});
