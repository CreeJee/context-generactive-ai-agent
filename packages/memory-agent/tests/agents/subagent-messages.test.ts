import * as Num from "effect/Number";
import { Array as Arr, Deferred, Effect, Fiber, Option, Ref, Schema, Stream } from "effect";
import { expect } from "vite-plus/test";
import { AgentChat } from "../../src/agent/chat.ts";
import { messageText } from "../../src/agent/compaction.ts";
import { AppEvents } from "../../src/events/app-events.ts";
import { CardAgent, CardVerifier } from "../../src/kanban/card-agent.ts";
import { reopenedCardNote } from "../../src/kanban/card-agent-messages.ts";
import { CardAttempts } from "../../src/kanban/card-attempts.ts";
import type { StoredMessage } from "../../src/chat-store/schema.ts";
import { RunStore } from "../../src/loop/store.ts";
import { endedBeforeReading, Subagents } from "../../src/subagents/subagents.ts";
import type { SubagentMessageSent } from "../../src/subagents/subagent-state.ts";
import type { ScriptedInvocation } from "../../src/testing/scripted-model.ts";
import { card, goalInput } from "../../src/testing/kanban.ts";
import type { PlanStep } from "../../src/workflow/contracts.ts";
import { Workflows } from "../../src/workflow/workflow.ts";
import { selectTestModel } from "../support/provider.ts";
import { sqlGet } from "../support/sql.ts";
import { testAgent } from "../support/test-env.ts";
import {
  current,
  delegate,
  freshProject,
  heldDefaultResponse,
  send,
  delegatedWorkEnded,
  until,
} from "./agent-env.ts";

/** The first step of the `talk` card waits here, and tells the test it started. */
const talkStarted = Deferred.makeUnsafe<void>();
const talkGoes = Deferred.makeUnsafe<void>();
/** The one step of the `quiet` card, which ends without a tool call. */
const quietStarted = Deferred.makeUnsafe<void>();
const quietGoes = Deferred.makeUnsafe<void>();
/** How many tool calls the `busy` card makes, one step each, before it answers. */
const busySteps = 4;

const listFiles = (id: string) => ({ toolCalls: [{ id, name: "list_files", arguments: "{}" }] });

/**
 * Card agents act by their card's id; every other step is the default model's. `talk` lists files
 * once and answers with what a person wrote to it meanwhile; `quiet` answers at once; `busy` makes
 * a run of quick tool calls.
 */
const responder = (invocation: ScriptedInvocation) => {
  if (!invocation.system.join("\n").includes("You carry out one card"))
    return heldDefaultResponse(invocation);
  const task = messageText(invocation.history.find((message) => message.role === "user")!);
  const cardId = /Card (\S+):/u.exec(task)?.[1];
  const calls = Arr.countBy(invocation.history, (message) => message.role === "tool");
  const last = invocation.history.at(-1);
  if (cardId === "talk" && calls === 0)
    return Effect.as(Deferred.succeed(talkStarted, undefined), {
      ...listFiles("call-talk"),
      waitFor: Deferred.await(talkGoes),
    });
  if (cardId === "talk")
    return {
      text:
        last?.role === "user" && invocation.history.indexOf(last) > 0
          ? `heard: ${messageText(last)}`
          : "heard nothing",
    };
  if (cardId === "quiet")
    return Effect.as(Deferred.succeed(quietStarted, undefined), {
      text: "done quietly",
      waitFor: Deferred.await(quietGoes),
    });
  if (cardId === "busy" && calls < busySteps) return listFiles(`call-busy-${calls}`);
  return { text: "card done" };
};

const planStep = (id: string): PlanStep => ({ ...card(id), status: "ready", evidence: [] });

/** One delivery of a card's agent in the session, as the board starts it. */
const runCard = Effect.fnUntraced(function* (
  target: { readonly sessionId: string; readonly projectId: string; readonly root: string },
  id: string,
  goalInstanceId = "goal-1",
) {
  return yield* (yield* current(CardAgent)).run({
    sessionId: target.sessionId,
    projectId: target.projectId,
    goalInstanceId,
    card: planStep(id),
    attemptNo: 1,
    worktree: { toolRoot: target.root, deniedRoots: [] },
    continuation: false,
    previousRun: Option.none(),
    notes: [],
    generation: 1,
    register: () => Effect.void,
  });
});

/** The id of the session's agent named `name`, once it exists. */
const agentNamed = (sessionId: string, name: string) =>
  until(
    Subagents.pipe(
      Effect.flatMap((all) => all.statuses(sessionId, Option.none())),
      current,
      Effect.map((agents) => agents.some((agent) => agent.name === name)),
    ),
    `agent ${name}`,
  ).pipe(
    Effect.andThen(
      current(Effect.flatMap(Subagents, (all) => all.statuses(sessionId, Option.none()))),
    ),
    Effect.map((agents) => agents.find((agent) => agent.name === name)!.id),
  );

const QueuedRow = Schema.Struct({
  state: Schema.String,
  delivered_via: Schema.NullOr(Schema.String),
  failure: Schema.NullOr(Schema.String),
});
const queuedRow = (id: string) =>
  Effect.flatMap(
    sqlGet("SELECT state, delivered_via, failure FROM queued_messages WHERE id = ?", id),
    Schema.decodeUnknownEffect(QueuedRow),
  );

const message = (sessionId: string, subagentId: string, text: string) =>
  current(Effect.flatMap(AgentChat, (chat) => chat.messageSubagent(sessionId, subagentId, text)));

/** The id of the message a running agent's queue took; any other answer has none. */
const queuedId = (sent: SubagentMessageSent) => (sent._tag === "Queued" ? sent.message.id : "");

testAgent({ testProvider: { responder } })("messages to subagents", (it) => {
  it.effect("a running card agent reads a person's message when its tool call returns", () =>
    Effect.gen(function* () {
      yield* current(selectTestModel());
      const { project, sessionId } = yield* freshProject();
      const running = yield* Effect.forkChild(
        runCard({ sessionId, projectId: project.id, root: project.root }, "talk"),
      );
      yield* Deferred.await(talkStarted);
      const agentId = yield* agentNamed(sessionId, "card-talk-g1");
      const sent = yield* message(sessionId, agentId, "please read the README too");
      expect(sent).toMatchObject({
        _tag: "Queued",
        message: { text: "please read the README too", state: { _tag: "waiting" } },
      });
      yield* Deferred.succeed(talkGoes, undefined);
      expect(yield* Fiber.join(running)).toMatchObject({
        _tag: "Finished",
        report: "heard: please read the README too",
      });
      expect(yield* queuedRow(queuedId(sent))).toEqual({
        state: "delivered",
        delivered_via: "tool_boundary",
        failure: null,
      });
    }),
  );

  it.effect("a message the agent ends without reading fails", () =>
    Effect.gen(function* () {
      yield* current(selectTestModel());
      const { project, sessionId } = yield* freshProject();
      const running = yield* Effect.forkChild(
        runCard({ sessionId, projectId: project.id, root: project.root }, "quiet"),
      );
      yield* Deferred.await(quietStarted);
      const agentId = yield* agentNamed(sessionId, "card-quiet-g1");
      const sent = yield* message(sessionId, agentId, "stop after this");
      yield* Deferred.succeed(quietGoes, undefined);
      yield* Fiber.join(running);
      expect(yield* queuedRow(queuedId(sent))).toEqual({
        state: "failed",
        delivered_via: null,
        failure: endedBeforeReading,
      });
      // Deleting the conversation takes the messages a person left its agents with it.
      expect(
        yield* current(
          Effect.flatMap(AgentChat, (chat) =>
            chat.deleteSession(sessionId, "delete-after-message"),
          ),
        ),
      ).toMatchObject({ _tag: "completed" });
      expect(
        yield* sqlGet("SELECT count(*) AS count FROM queued_messages WHERE id = ?", queuedId(sent)),
      ).toEqual({ count: 0 });
    }),
  );

  it.effect("the parent's page hears of a running agent's steps at most about once a second", () =>
    Effect.gen(function* () {
      yield* current(selectTestModel());
      const { project, sessionId } = yield* freshProject();
      const frames = yield* current(
        Effect.flatMap(AppEvents, (events) => events.sessionStream(sessionId)),
      );
      const progress = yield* Ref.make(0);
      yield* Effect.forkChild(
        Stream.runForEach(frames, (frame) =>
          Effect.when(
            Ref.update(progress, Num.increment),
            Effect.succeed(frame.event === "changed" && frame.data.topic === "subagent-progress"),
          ),
        ),
      );
      yield* runCard({ sessionId, projectId: project.id, root: project.root }, "busy");
      yield* until(
        Effect.map(Ref.get(progress), (count) => count > 0),
        "the agent's progress",
      );
      yield* Effect.sleep("1500 millis");
      // Five quick steps, gathered into fewer announcements.
      expect(yield* Ref.get(progress)).toBeLessThan(busySteps);
    }),
  );

  it.effect("an ended checker or chat subagent is not woken; an unknown one is not found", () =>
    Effect.gen(function* () {
      yield* current(selectTestModel());
      const { project, sessionId } = yield* freshProject();
      yield* (yield* current(CardVerifier)).verify({
        sessionId,
        projectId: project.id,
        goalInstanceId: "goal-1",
        card: planStep("checked"),
        worktree: { toolRoot: project.root, deniedRoots: [] },
        report: "done",
      });
      yield* delegate(sessionId, 'call run_subagent {"task":"list what matters"}');
      const agents = yield* current(
        Effect.flatMap(Subagents, (all) => all.statuses(sessionId, Option.none())),
      );
      expect(agents.map((agent) => agent.board?.role ?? null)).toEqual(["card_verify", null]);
      yield* Effect.forEach(
        agents,
        (agent) =>
          Effect.map(Effect.flip(message(sessionId, agent.id, "again please")), (refused) =>
            expect(refused).toEqual({ error: "agent_finished" }),
          ),
        { concurrency: 1 },
      );
      expect(yield* Effect.flip(message(sessionId, "no-such-agent", "hello"))).toEqual({
        error: "subagent_not_found",
      });
      expect(yield* Effect.flip(message(sessionId, agents[0].id, "  "))).toEqual({
        error: "empty_message",
      });
    }),
  );

  it.effect(
    "an ended card agent whose card waits on its board reopens it in its conversation",
    () =>
      Effect.gen(function* () {
        yield* current(selectTestModel());
        const { project, sessionId } = yield* freshProject();
        const workflows = yield* current(Workflows);
        yield* workflows.updateGoal(sessionId, goalInput);
        yield* workflows.updatePlan(sessionId, {
          summary: "Cards",
          steps: [card("waiting")],
          risks: [],
          openQuestions: [],
          status: "ready",
        });
        yield* workflows.move(sessionId, "run");
        const goalInstanceId = (yield* workflows.goalInstanceId(sessionId))!;
        const attempts = yield* current(CardAttempts);
        // A board whose loop does not run: the card stays where the message leaves it.
        yield* attempts.registerGoal({
          goalInstanceId,
          projectRoot: project.root,
          mode: "sequential",
          goalVersion: 1,
        });
        yield* runCard(
          { sessionId, projectId: project.id, root: project.root },
          "waiting",
          goalInstanceId,
        );
        const agentId = yield* agentNamed(sessionId, "card-waiting-g1");
        expect(yield* message(sessionId, agentId, "use the new parser")).toEqual({
          _tag: "CardReopened",
          cardId: "waiting",
          cardStatus: "ready",
        });
        const ladder = yield* attempts.ladder(goalInstanceId, "waiting");
        expect({ generation: ladder.generation, notes: ladder.notes }).toEqual({
          generation: 1,
          notes: [reopenedCardNote("use the new parser")],
        });
      }),
  );

  it.effect("an ended card agent whose card cannot reopen hands the message to the planner", () =>
    Effect.gen(function* () {
      yield* current(selectTestModel());
      const { project, sessionId } = yield* freshProject();
      yield* send(sessionId, "hello");
      yield* runCard({ sessionId, projectId: project.id, root: project.root }, "gone");
      const agentId = yield* agentNamed(sessionId, "card-gone-g1");
      const sent = yield* message(sessionId, agentId, "cover empty input as well");
      expect(sent).toMatchObject({ _tag: "SentToPlanner", cardId: "gone" });
      // The conversation takes it as the user's statement, with the card it was about.
      const statement = (stored: ReadonlyArray<StoredMessage>) =>
        stored.find(
          (entry) => entry.role === "user" && messageText(entry).includes("cover empty input"),
        );
      yield* until(
        RunStore.pipe(
          Effect.flatMap((store) => store.thread(sessionId)),
          current,
          Effect.map((stored) => statement(stored) !== undefined),
        ),
        "the planner's conversation to take the message",
      );
      yield* delegatedWorkEnded(sessionId);
      const told = messageText(
        statement(yield* current(Effect.flatMap(RunStore, (store) => store.thread(sessionId))))!,
      );
      expect(told).toContain("card gone");
      expect(told).toContain("cover empty input as well");
    }),
  );
});
