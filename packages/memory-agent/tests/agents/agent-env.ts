import {
  Array as Arr,
  Cause,
  Deferred,
  Effect,
  FileSystem,
  Function as EffectFunction,
  Random,
  Schema,
} from "effect";
import { AgentChat } from "../../src/agent/chat.ts";
import { messageText } from "../../src/agent/compaction.ts";
import { GoalTaskAttempts } from "../../src/goal-board/goal-task-attempts.ts";
import { GoalMergeSettingsStore } from "../../src/goal-board/goal-merge-settings.ts";
import { RunStore } from "../../src/run-loop/store.ts";
import { type PermissionMode, Projects } from "../../src/projects/projects.ts";
import { Sessions } from "../../src/sessions/sessions.ts";
import { goalTask, goalInput } from "../../src/testing/goal-board.ts";
import type { ScriptedInvocation } from "../../src/testing/scripted-model.ts";
import { GoalStates } from "../../src/goals/goal-state.ts";
import { sendStatement, streamedText } from "../support/chat-client.ts";
import { defaultTestResponder, joinedNotice } from "../support/provider.ts";
import { sqlGet } from "../support/sql.ts";
import { TestEnv } from "../support/test-env.ts";
import { type WaitCondition, waitUntil } from "../support/wait-until.ts";

/** A Promise-returning SDK call whose rejection stays in the error channel. */
export const sdk = <A>(operation: () => A | PromiseLike<A>) =>
  Effect.tryPromise({
    try: () => Promise.resolve(operation()),
    catch: (cause) => new Cause.UnknownError(cause),
  });

export const until: {
  (
    what: string,
  ): <E = never, R = never>(condition: WaitCondition<E, R>) => ReturnType<typeof untilBody<E, R>>;
} & typeof untilBody = EffectFunction.dual(2, untilBody);
function untilBody<E = never, R = never>(condition: WaitCondition<E, R>, what: string) {
  return waitUntil(condition, what, 6_000);
}

const JsonText = Schema.fromJsonString(Schema.Unknown);

/** JSON text of any test value, as the SDK and HTTP bodies carry it. */
export const encodeJson = <A>(value: A) => Schema.encodeEffect(JsonText)(value);

/** Run against the agent that is open now, so helpers keep working across `env.reopen`. */
export const current = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.flatMap(TestEnv, (env) => env.use(effect));

/** Each test gets its own session in the shared agent. */
export const freshSession = Effect.gen(function* () {
  const { project } = yield* TestEnv;
  return (yield* current(Effect.flatMap(Sessions, (sessions) => sessions.create(project.id)))).id;
});

/**
 * A project of the test's own, for tests that write into the project folder or change its
 * permission mode, with one session in it. `supervised` is the session's own mode: no project
 * keeps it.
 */
export const freshProject = Effect.fnUntraced(function* (mode: PermissionMode = "ask") {
  const { base } = yield* TestEnv;
  const fs = yield* FileSystem.FileSystem;
  const root = yield* fs.makeTempDirectory({ directory: base, prefix: "project-" });
  const projects = yield* current(Projects);
  const project = yield* projects.add(root);
  yield* projects.setPermissionMode(project.id, mode === "supervised" ? "ask" : mode);
  const session = yield* current(
    Effect.flatMap(Sessions, (sessions) =>
      sessions.create(project.id, null, null, mode === "supervised" ? mode : null),
    ),
  );
  return { project, sessionId: session.id };
});

/** A Goal in the conversation with a draft Plan of Goal tasks `a`, `b` and `c`, as its model writes them. */
export const goalWithGoalTasks = (sessionId: string) =>
  current(
    Effect.gen(function* () {
      const goalStates = yield* GoalStates;
      yield* goalStates.move(sessionId, "goal");
      yield* goalStates.writeGoal(sessionId, goalInput);
      yield* goalStates.writePlan(sessionId, {
        summary: "Goal tasks",
        goalTasks: [goalTask("a"), goalTask("b"), goalTask("c")],
        risks: [],
        openQuestions: [],
        status: "draft",
      });
      const goalInstanceId = yield* goalStates.goalInstanceId(sessionId);
      return goalInstanceId ?? (yield* Effect.die("the Goal has no instance"));
    }),
  );

/**
 * Runs the conversation's Goal as a Goal board whose orchestration does not run, so its Goal tasks stay where a
 * test leaves them. Its schedule lets the project's other such Goals wait for it.
 */
export const idleBoard = (board: {
  readonly goalInstanceId: string;
  readonly projectRoot: string;
}) =>
  current(
    Effect.gen(function* () {
      yield* (yield* GoalTaskAttempts).registerGoal({
        goalInstanceId: board.goalInstanceId,
        projectRoot: board.projectRoot,
        mode: "sequential",
        goalVersion: 1,
      });
      yield* (yield* GoalMergeSettingsStore).register({
        goalInstanceId: board.goalInstanceId,
        targetBranch: null,
      });
    }),
  );

/**
 * Post one user message to the open agent and read the answer once the run ends. Run IDs are
 * global, so they carry the session.
 */
export const send = Effect.fnUntraced(function* (sessionId: string, text: string) {
  const runId = `${sessionId}:${(yield* Random.nextInt).toString(36)}`;
  return streamedText(yield* sendStatement(sessionId, runId, text));
});

const Busy = Schema.Struct({ busy: Schema.Finite });

/**
 * Waits until the session's delegated work and the follow-ups it started are over: no attempt or
 * run is going and no status change waits to be told. A change is marked delivered once the run
 * that told it ended, and a run ends after its record says so, so both the record and the agent's
 * own view of the live run decide when the next message can be sent.
 */
export const delegatedWorkEnded = (sessionId: string) =>
  until(
    Effect.zipWith(
      Effect.flatMap(
        sqlGet(
          `SELECT
             (SELECT count(*) FROM agent_run_attempts a JOIN agent_delegations t ON t.id = a.delegation_id
              WHERE t.origin_session_id = ?
                AND a.status IN ('queued', 'running', 'waiting', 'blocked'))
             + (SELECT count(*) FROM model_notices n
                WHERE n.session_id = ? AND n.sender = 'delegation'
                  AND json_extract(n.payload, '$.type') = 'DelegationStatus' AND n.state = 'waiting') AS busy`,
          sessionId,
          sessionId,
        ),
        Schema.decodeUnknownEffect(Busy),
      ),
      current(Effect.flatMap(AgentChat, (agent) => agent.status(sessionId))),
      ({ busy }, { running }) => busy === 0 && running === null,
    ),
    "delegated work to end",
  );

/** Post a message that delegates work, then read the answer of the follow-up that ended it. */
export const delegate = Effect.fnUntraced(function* (sessionId: string, text: string) {
  yield* send(sessionId, text);
  yield* delegatedWorkEnded(sessionId);
  const messages = yield* current(Effect.flatMap(RunStore, (store) => store.thread(sessionId)));
  const last = messages.findLast((message) => message.role === "assistant");
  return last === undefined ? "" : messageText(last);
});

interface Delayed {
  readonly user: string;
  readonly gate: Deferred.Deferred<void>;
}

/** Delayed model responses waiting for the running test; tests in a file run one at a time. */
const delayed: Delayed[] = [];

const releaseWhere = Effect.fnUntraced(function* (matches: (entry: Delayed) => boolean) {
  const released = delayed.filter(matches);
  released.forEach((entry) => delayed.splice(delayed.indexOf(entry), 1));
  yield* Effect.forEach(released, ({ gate }) => Deferred.succeed(gate, undefined), {
    concurrency: 1,
  });
});

/** The default model, except that a response it would delay waits for the test, not a timer. */
export const heldDefaultResponse = Effect.fnUntraced(function* (invocation: ScriptedInvocation) {
  const response = yield* sdk(() => defaultTestResponder(invocation));
  if (response.delayMs === undefined) return response;
  const { delayMs: _delayMs, ...ready } = response;
  const gate = yield* Deferred.make<void>();
  const user = invocation.history.findLast(
    (message) => message.role === "user" && !joinedNotice(message),
  );
  delayed.push({ user: user === undefined ? "" : messageText(user), gate });
  return { ...ready, waitFor: Deferred.await(gate) };
});

/**
 * The test's view of held model responses. `waitFor` observes that responses whose user text
 * contains `text` have started; `release` lets them finish. Ending the test lets every one go.
 */
export const heldResponses = Effect.acquireRelease(
  Effect.succeed({
    waitFor: (text: string, count = 1) =>
      until(
        () => Arr.countBy(delayed, (entry) => entry.user.includes(text)) >= count,
        `${count} held response(s) for ${text}`,
      ),
    release: (text: string, count = 1) =>
      until(
        () => Arr.countBy(delayed, (entry) => entry.user.includes(text)) >= count,
        `${count} held response(s) for ${text}`,
      ).pipe(Effect.andThen(releaseWhere((entry) => entry.user.includes(text)))),
  }),
  () => releaseWhere(() => true),
);
