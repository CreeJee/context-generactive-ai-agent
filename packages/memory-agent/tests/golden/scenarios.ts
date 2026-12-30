import { Effect } from "effect";
import type { PermissionMode } from "../../src/projects/contracts.ts";
import { selectTestModel } from "../support/provider.ts";
import { testAgent, type TestEnvOptions } from "../support/test-env.ts";
import type { JsonValue } from "../../src/json.ts";
import { conversation, expectGolden, matchGolden } from "./driver.ts";
import { migratedRows } from "./rows.ts";
import { sqlGet } from "../support/sql.ts";
import { waitUntil } from "../support/wait-until.ts";
import { childrenHeld, goldenResponder, releaseChildren, releaseResponses } from "./responder.ts";

export type Chat = Effect.Success<ReturnType<typeof conversation>>;
type Step =
  | ReturnType<
      Chat["send" | "sendAndCancel" | "sendAndQueue" | "approve" | "post" | "restartDuring"]
    >
  | Chat["waitForIdle" | "compact" | "goal"]
  | ReturnType<typeof selectTestModel>;

/** Send a message that starts children, let them answer after its run, and wait for the reports. */
const delegate = (chat: Chat, text: string) =>
  Effect.gen(function* () {
    yield* chat.post(text);
    yield* waitUntil(
      Effect.sync(() => childrenHeld() > 0),
      "a child to ask the model",
      6_000,
    );
    releaseChildren();
    yield* chat.waitForIdle;
  });

/** An agent whose model answers as the golden scenarios script it. */
export const goldenAgent = (options: TestEnvOptions = {}) =>
  testAgent({ testProvider: { responder: goldenResponder }, ...options });
type It = Parameters<Parameters<ReturnType<typeof goldenAgent>>[1]>[0];

type Scenario = (
  title: string,
  golden: string,
  mode: PermissionMode,
  body: (chat: Chat) => Effect.Effect<void, Effect.Error<Step>, Effect.Services<Step>>,
) => void;

/** A scenario in its own conversation, compared with the golden file of the same name. */
const scenarioIn =
  (it: It): Scenario =>
  (title, golden, mode, body) =>
    it.effect(
      title,
      () =>
        Effect.gen(function* () {
          const chat = yield* conversation(mode);
          yield* body(chat);
          yield* expectGolden(chat.sessionId, golden);
        }),
      20_000,
    );

/** The scenarios of a chat run that no Goal starts. */
export const chatScenarios = (it: It) => {
  const scenario = scenarioIn(it);

  scenario("plain answer", "plain-answer", "ask", (chat) => chat.send("hello"));
  scenario("read tool", "read-tool", "ask", (chat) => chat.send("golden:read"));
  scenario("two reads in one step", "parallel-reads", "ask", (chat) =>
    chat.send("golden:parallel-reads"),
  );
  scenario("write tool without approval in full mode", "write-full-mode", "full", (chat) =>
    chat.send("golden:write"),
  );
  scenario("write tool in ask mode", "write-ask-mode", "ask", (chat) => chat.send("golden:write"));
  scenario(
    "write tool approved in supervised mode",
    "write-supervised-approved",
    "supervised",
    (chat) => Effect.andThen(chat.send("golden:write"), chat.approve(true)),
  );
  scenario(
    "write tool declined in supervised mode",
    "write-supervised-declined",
    "supervised",
    (chat) => Effect.andThen(chat.send("golden:write"), chat.approve(false)),
  );
  scenario("approved tool in ask mode", "approval-approved", "ask", (chat) =>
    Effect.andThen(chat.send("golden:approval"), chat.approve(true)),
  );
  scenario("declined tool in ask mode", "approval-declined", "ask", (chat) =>
    Effect.andThen(chat.send("golden:approval"), chat.approve(false)),
  );
  scenario("auto review asks, then the user approves", "auto-review", "auto", (chat) =>
    Effect.andThen(chat.send("golden:review"), chat.approve(true)),
  );
  scenario("reads and a write needing approval in one step", "mixed-step", "ask", (chat) =>
    Effect.andThen(chat.send("golden:mixed"), chat.approve(true)),
  );
  scenario("provider failure after some text", "provider-failure", "ask", (chat) =>
    chat.send("golden:fail"),
  );
  scenario("user cancels a running answer", "cancelled", "ask", (chat) =>
    chat.sendAndCancel("golden:cancel"),
  );
  scenario("a named subagent keeps its conversation across runs", "named-subagent", "ask", (chat) =>
    Effect.andThen(
      delegate(chat, "golden:subagent-first"),
      delegate(chat, "golden:subagent-second"),
    ),
  );
  scenario("the next run after a model change", "model-handoff", "ask", (chat) =>
    Effect.gen(function* () {
      yield* chat.send("before the switch");
      yield* selectTestModel("deep-1", "medium");
      yield* chat.send("after the switch");
      yield* chat.send("still the new model");
    }),
  );
  scenario(
    "a queued message reaches the model when a tool call returns",
    "queued-message",
    "ask",
    (chat) =>
      chat.sendAndQueue(
        "golden:queued-message",
        [["and the second line", "wake"]],
        releaseResponses,
      ),
  );
  scenario(
    "steering cuts the answer and sends the queued messages next",
    "steering-message",
    "ask",
    (chat) =>
      chat.sendAndQueue(
        "golden:steering-message",
        [
          ["and the notes", "wake"],
          ["shorter please", "steer"],
        ],
        () => {},
      ),
  );
  // The model gets an error result and the run goes on. Today the tool_result memory entry's text is
  // `[object Object]`.
  scenario("a call to a tool the run never offered", "unknown-tool", "ask", (chat) =>
    chat.send("golden:unknown-tool"),
  );
  // Requests a changed page could send.
  it.effect(
    "requests the page never sends are refused and leave the approval waiting",
    () =>
      Effect.gen(function* () {
        const chat = yield* conversation("ask");
        const other = yield* conversation("ask");
        // The other conversation has a run, so its requests reach the checks of a resume.
        yield* other.send("hello");
        yield* chat.send("golden:hand-written");
        const pending = yield* chat.pendingInterrupt;
        const approval = (interruptId: string, payload: JsonValue) => ({
          parentRunId: pending.run_id,
          resume: [{ interruptId, status: "resolved", payload }] as const,
        });
        const answers = {
          // A response its schema refuses would otherwise be an approval.
          tamperedApproval: yield* chat.handWritten(
            approval(pending.interrupt_id, { approved: "yes" }),
          ),
          unknownInterrupt: yield* chat.handWritten(
            approval("no-such-interrupt", { approved: true }),
          ),
          otherSessionResume: yield* other.handWritten(
            approval(pending.interrupt_id, { approved: true }),
          ),
          otherSessionRunId: yield* other.handWritten({
            runId: pending.run_id,
            messages: [{ id: "hand-written", role: "user", content: "not my run" }],
          }),
          otherSessionReconnect: yield* other.reconnect(pending.run_id),
          otherRunOffset: yield* chat.reconnect(
            pending.run_id,
            `memory:v1:${encodeURIComponent(`${other.sessionId}:run`)}:1`,
          ),
        };
        // The approval still waits and the page can answer it.
        yield* chat.approve(true);
        yield* matchGolden(
          "rejections",
          {
            answers,
            conversation: yield* migratedRows(chat.sessionId),
            other: yield* migratedRows(other.sessionId),
          },
          [
            [chat.sessionId, "<session>"],
            [other.sessionId, "<other-session>"],
          ],
        );
      }),
    20_000,
  );
  scenario("/compact summarizes earlier statements for the next run", "compaction", "ask", (chat) =>
    Effect.gen(function* () {
      yield* Effect.forEach(
        ["message one", "message two", "message three", "message four"],
        chat.send,
        {
          discard: true,
          concurrency: 1,
        },
      );
      yield* chat.compact;
      yield* chat.send("message five");
    }),
  );
};

/** The scenarios of Goal runs. */
export const goalScenarios = (it: It) => {
  const scenario = scenarioIn(it);
  scenario("a Goal run reads and writes in one step", "goal-tools", "ask", (chat) =>
    Effect.andThen(chat.goal, chat.send("golden:goal-tools")),
  );
  scenario("a Goal run waits for approval and resumes", "goal-approval", "ask", (chat) =>
    Effect.gen(function* () {
      yield* chat.goal;
      yield* chat.send("golden:goal-approval");
      yield* chat.approve(true);
    }),
  );
};

/**
 * A Goal run a restart cuts, which continues on its own, then `next`. A restart replaces the agent, so
 * this scenario needs an agent of its own.
 */
export const goalRestartScenario = ({
  it,
  next,
}: {
  readonly it: It;
  readonly next: (chat: Chat) => Step;
}) =>
  scenarioIn(it)(
    "a Goal run cut by a restart continues on its own",
    "goal-restart",
    "full",
    (chat) =>
      Effect.gen(function* () {
        yield* chat.goal;
        // Restart once the long-running command call has started.
        yield* chat.restartDuring(
          "golden:goal-restart",
          Effect.map(
            sqlGet(
              `SELECT count(*) AS shells FROM run_tool_calls
               WHERE thread_id = ? AND tool_call_id LIKE 'goal-run@%' AND ended_at IS NULL`,
              chat.sessionId,
            ),
            (row) => Number(row?.["shells"] ?? 0) > 0,
          ),
          "the shell command to run",
        );
        yield* next(chat);
      }),
  );
