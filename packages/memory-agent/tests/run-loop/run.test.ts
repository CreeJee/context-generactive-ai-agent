import * as Num from "effect/Number";
import { DatabaseSync } from "node:sqlite";
import { NodeCrypto } from "@effect/platform-node";
import { it } from "@effect/vitest";
import {
  Array as Arr,
  Cause,
  Context,
  Deferred,
  Effect,
  Fiber,
  Layer,
  Option,
  Predicate,
  Ref,
  Schema,
  Stream,
} from "effect";
import type { SecureRandom } from "effect/crypto";
import { AiError, Tool } from "effect/ai";
import { SqlClient } from "effect/sql";
import { describe, expect } from "vite-plus/test";

import { disconnectedCallsMessage } from "../../src/agent/model-notice.ts";
import type { StoredMessage } from "../../src/chat-store/schema.ts";
import { connectionContext } from "../../src/db/database.ts";
import { actionUnion, eachAction } from "../../src/each-action.ts";
import { migrations } from "../../src/db/migrations.ts";
import type { AgUiEvent } from "../../src/run-loop/chunks.ts";
import type { ResumeEntry } from "../../src/run-loop/resume.ts";
import {
  modelFailureOf,
  RunFailed,
  runChat,
  type RunHook,
  type RunSpec,
} from "../../src/run-loop/run.ts";
import {
  type DisconnectedCall,
  DisconnectedCallCheck,
  RunStore,
} from "../../src/run-loop/store.ts";
import { shownReason } from "../../src/model/shown-failure.ts";
import { optionalProperty } from "../../src/optional-property.ts";
import { serviceShutdown } from "../../src/runtime/run-cancellation.ts";
import { contextLimitExceededCode } from "../../src/runtime/shown-failure.ts";
import { scriptedModel, type ScriptedResponse } from "../../src/testing/scripted-model.ts";
import { ToolFailed } from "../../src/tools/failure.ts";
import { CallPlan, runTool } from "../../src/tools/run-tool.ts";

/**
 * The run loop's order and bookkeeping, which types cannot check: a call waiting for approval does
 * not hold the others back, the resume runs only the calls that had no answer and keeps results in
 * call order, a refused resume starts nothing, and a disconnected run keeps what it wrote. A tool's plan can
 * run a call without asking or have it asked about with other arguments.
 */

const database = Effect.acquireRelease(
  Effect.sync(() => {
    const sqlite = new DatabaseSync(":memory:");
    migrations.forEach((migration) => sqlite.exec(migration));
    return sqlite;
  }),
  (sqlite) => Effect.sync(() => sqlite.close()),
);

/** `body` on a fresh database. */
const withRows = <A, E>(
  body: Effect.Effect<A, E, RunStore | SqlClient.SqlClient | SecureRandom.SecureRandom>,
) =>
  Effect.gen(function* () {
    const sql = yield* connectionContext(yield* database);
    const store = yield* Effect.provideContext(Layer.build(RunStore.layer), sql);
    const crypto = yield* Layer.build(NodeCrypto.layer);
    return yield* Effect.provideContext(body, Context.merge(Context.merge(sql, store), crypto));
  }).pipe(Effect.scoped);

const rows = (query: string) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    Effect.flatMap(
      sql.unsafe(query),
      Schema.decodeUnknownEffect(Schema.Array(Schema.Record(Schema.String, Schema.Unknown))),
    ),
  );

const Path = Schema.Struct({ path: Schema.String });

/**
 * A model scripted with `responses`, a read tool, and a write tool that needs approval. Its plan runs a
 * path below `project/` as that relative path without asking, and asks about a `~/` path as the
 * path below the home folder it stands for, `/home` until `moveHome` changes it. A write waits for
 * what `holdWrites` gives before it ends.
 */
const harness = Effect.fnUntraced(function* (
  ...responses: readonly [ScriptedResponse, ...Array<ScriptedResponse>]
) {
  const { model, invocations } = yield* scriptedModel(responses);
  const ran = yield* Ref.make<ReadonlyArray<string>>([]);
  const home = yield* Ref.make("/home");
  const held = yield* Ref.make<Effect.Effect<void>>(Effect.void);
  const record = (name: string) => (params: typeof Path.Type) =>
    Effect.as(
      Ref.update(ran, (all) => [...all, `${name} ${params.path}`]),
      {
        [name]: params.path,
      },
    );
  const spec: RunSpec<never> = {
    model,
    source: { provider: "scripted", api: "text", model: "scripted-1" },
    system: [],
    tools: [
      runTool({
        name: "read_file",
        description: "Read.",
        parameters: Path,
        handler: record("read"),
      }),
      runTool({
        name: "write_file",
        description: "Write.",
        parameters: Path,
        needsApproval: true,
        plan: ({ path }) =>
          Effect.map(Ref.get(home), (folder) => {
            if (path.startsWith("project/")) {
              return CallPlan.WithoutApproval({ params: { path: path.slice("project/".length) } });
            }
            if (path.startsWith("~/")) {
              return CallPlan.Rewritten({ params: { path: `${folder}/${path.slice(2)}` } });
            }
            return CallPlan.AsGiven();
          }),
        handler: (params) =>
          Ref.get(held).pipe(Effect.flatten, Effect.andThen(record("write")(params))),
      }),
    ],
    hooks: [],
    modelFailure: () => RunFailed.make({ message: "The model failed." }),
    disconnectedCallsMessage,
    checkDisconnectedCall: () => Effect.succeed(DisconnectedCallCheck.NotChecked()),
  };
  const run = (
    runId: string,
    conversation: ReadonlyArray<StoredMessage>,
    options: {
      readonly resume?: ReadonlyArray<ResumeEntry>;
      readonly cancel?: Effect.Effect<void>;
      readonly signal?: AbortSignal;
      readonly hooks?: ReadonlyArray<RunHook>;
      readonly checkDisconnectedCall?: RunSpec<never>["checkDisconnectedCall"];
      readonly modelFailure?: RunSpec<never>["modelFailure"];
      readonly deferredTools?: RunSpec<never>["tools"];
      readonly defersTools?: boolean;
    } = {},
  ): Effect.Effect<ReadonlyArray<AgUiEvent>, never, RunStore | SecureRandom.SecureRandom> =>
    Stream.runCollect(
      runChat(
        {
          ...spec,
          tools: [...spec.tools, ...(options.deferredTools ?? [])],
          ...optionalProperty("defersTools", options.defersTools),
          hooks: options.hooks ?? [],
          checkDisconnectedCall: options.checkDisconnectedCall ?? spec.checkDisconnectedCall,
          modelFailure: options.modelFailure ?? spec.modelFailure,
        },
        {
          threadId: "thread",
          runId,
          conversation,
          resume: options.resume ?? [],
          cancel: options.cancel ?? Effect.never,
          ...optionalProperty("signal", options.signal),
        },
      ),
    );
  return {
    run,
    ran: Ref.get(ran),
    invocations,
    moveHome: (folder: string) => Ref.set(home, folder),
    holdWrites: (wait: Effect.Effect<void>) => Ref.set(held, wait),
  };
});

const user: StoredMessage = { role: "user", content: "go" };
const write = { id: "w1", name: "write_file", arguments: '{"path":"a"}' };
const read = { id: "r1", name: "read_file", arguments: '{"path":"b"}' };
const runs = rows("SELECT run_id, status, error FROM chat_runs ORDER BY rowid");
const recordedCalls = rows(
  "SELECT tool_call_id, run_id, name, arguments, end_status, result FROM run_tool_calls ORDER BY tool_call_id",
);
/** The engine's messages of a conversation that tell disconnected calls, as their text. */
const disconnectedCallTexts = (conversation: ReadonlyArray<StoredMessage>) =>
  conversation.flatMap((message) =>
    message.role === "user" &&
    Predicate.isString(message.content) &&
    message.content.includes("was cut off before its step was saved")
      ? [message.content]
      : [],
  );

describe("run loop", () => {
  it.effect("runs the other calls while one waits, then the resume runs only that one", () =>
    withRows(
      Effect.gen(function* () {
        const store = yield* RunStore;
        const { run, ran, invocations } = yield* harness(
          { toolCalls: [write, read] },
          { text: "done" },
        );

        expect((yield* run("run-1", [user])).at(-1)).toMatchObject({
          type: "RUN_FINISHED",
          outcome: { type: "interrupt", interrupts: [{ id: "approval_w1" }] },
        });
        expect(yield* ran).toEqual(["read b"]);
        const waiting = yield* store.thread("thread");
        expect(waiting.map((message) => message.role)).toEqual(["user", "assistant", "tool"]);

        yield* run("run-2", waiting, {
          resume: [{ interruptId: "approval_w1", status: "resolved", payload: { approved: true } }],
        });
        expect(yield* ran).toEqual(["read b", "write a"]);
        const thread = yield* store.thread("thread");
        expect(
          thread.flatMap((message) => (message.role === "tool" ? [message.toolCallId] : [])),
        ).toEqual(["w1", "r1"]);
        expect(thread.at(-1)).toMatchObject({ role: "assistant", content: "done" });
        expect((yield* invocations).map(({ toolNames }) => toolNames)).toEqual([
          ["read_file", "write_file"],
          ["read_file", "write_file"],
        ]);
        expect(yield* runs).toEqual([
          { run_id: "run-1", status: "interrupted", error: null },
          { run_id: "run-2", status: "completed", error: null },
        ]);
        expect(yield* rows("SELECT status FROM chat_interrupts")).toEqual([{ status: "resolved" }]);
      }),
    ),
  );

  it.effect(
    "runs a call its plan marks without approval without asking, and asks about a rewritten one",
    () =>
      withRows(
        Effect.gen(function* () {
          const store = yield* RunStore;
          const admitted = yield* Ref.make<ReadonlyArray<string>>([]);
          const recordHook: RunHook = {
            admit: (_scope, { call, written, requiresApproval }) =>
              Effect.as(
                Ref.update(admitted, (all) => [
                  ...all,
                  `${call.id} ${written} ${requiresApproval}`,
                ]),
                Option.none(),
              ),
          };
          const { run, ran } = yield* harness(
            {
              toolCalls: [
                { id: "w1", name: "write_file", arguments: '{"path":"project/a"}' },
                { id: "w2", name: "write_file", arguments: '{"path":"~/b"}' },
              ],
            },
            { text: "done" },
          );

          expect((yield* run("run-1", [user], { hooks: [recordHook] })).at(-1)).toMatchObject({
            outcome: { type: "interrupt", interrupts: [{ id: "approval_w2" }] },
          });
          expect(yield* ran).toEqual(["write a"]);
          expect(yield* rows("SELECT payload FROM chat_interrupts")).toEqual([
            { payload: expect.stringContaining('"input":{"path":"/home/b"}') },
          ]);

          yield* run("run-2", yield* store.thread("thread"), {
            hooks: [recordHook],
            resume: [
              { interruptId: "approval_w2", status: "resolved", payload: { approved: true } },
            ],
          });
          expect(yield* ran).toEqual(["write a", "write /home/b"]);
          expect(yield* Ref.get(admitted)).toEqual([
            'w1 {"path":"project/a"} false',
            'w2 {"path":"/home/b"} true',
          ]);
        }),
      ),
  );

  it.effect("does not run an approved call whose plan now gives other arguments", () =>
    withRows(
      Effect.gen(function* () {
        const store = yield* RunStore;
        const { run, ran, moveHome } = yield* harness(
          { toolCalls: [{ id: "w2", name: "write_file", arguments: '{"path":"~/b"}' }] },
          { text: "done" },
        );
        yield* run("run-1", [user]);
        // The home folder moved while the approval waited; the user approved /home/b.
        yield* moveHome("/moved");
        yield* run("run-2", yield* store.thread("thread"), {
          resume: [{ interruptId: "approval_w2", status: "resolved", payload: { approved: true } }],
        });
        expect(yield* ran).toEqual([]);
        expect(
          (yield* store.thread("thread")).find((message) => message.role === "tool"),
        ).toMatchObject({
          toolCallId: "w2",
          content: expect.stringContaining("It did not run."),
        });
      }),
    ),
  );

  it.effect("refuses a resume that does not answer the waiting call, and starts no run", () =>
    withRows(
      Effect.gen(function* () {
        const { run, ran } = yield* harness({ toolCalls: [write] });
        yield* run("run-1", [user]);
        const refused = (resume: ReadonlyArray<ResumeEntry>) => run("run-2", [user], { resume });

        expect(yield* refused([])).toEqual([
          {
            type: "RUN_ERROR",
            code: "unknown-interrupt",
            message:
              "Thread has pending interrupts; resume is required before accepting new input. Resume entries must resolve or cancel the complete interrupt batch.",
            timestamp: 0,
          },
        ]);
        expect(
          yield* refused([
            { interruptId: "approval_w1", status: "resolved", payload: { approved: "yes" } },
          ]),
        ).toEqual([
          {
            type: "RUN_ERROR",
            code: "invalid-payload",
            message:
              "Approval approval_w1 must be a boolean or decision envelope. One or more interrupt resolutions are invalid.",
            timestamp: 0,
          },
        ]);
        expect(
          yield* refused([
            {
              interruptId: "approval_w1",
              status: "resolved",
              payload: { approved: true, editedArgs: { path: "other" } },
            },
          ]),
        ).toEqual([
          {
            type: "RUN_ERROR",
            code: "invalid-payload",
            message: expect.stringContaining("Approval approval_w1 envelope is invalid"),
            timestamp: 0,
          },
        ]);
        expect(yield* ran).toEqual([]);
        expect(yield* runs).toEqual([{ run_id: "run-1", status: "interrupted", error: null }]);
      }),
    ),
  );

  it.effect("ends completed after a step whose calls were answered when a hook says finish", () =>
    withRows(
      Effect.gen(function* () {
        const { run, ran, invocations } = yield* harness(
          { toolCalls: [read] },
          { text: "never asked" },
        );
        const events = yield* run("run-1", [user], {
          hooks: [{ finishes: () => Effect.succeed(true) }],
        });

        expect(events.at(-1)).toMatchObject({ type: "RUN_FINISHED" });
        expect(yield* ran).toEqual(["read b"]);
        expect(yield* invocations).toHaveLength(1);
      }),
    ),
  );

  it.effect("does not hold the next step for a background write, and ends only after it", () =>
    withRows(
      Effect.gen(function* () {
        const release = yield* Deferred.make<void>();
        const secondStep = yield* Deferred.make<void>();
        const { run } = yield* harness(
          { toolCalls: [read] },
          { text: "done", waitFor: Effect.asVoid(Deferred.succeed(secondStep, undefined)) },
        );
        const written = yield* Ref.make(false);
        const endSawWrite = yield* Ref.make(false);
        const hook: RunHook = {
          stepEnded: (scope) =>
            scope.inBackground(
              Deferred.await(release).pipe(Effect.andThen(Ref.set(written, true))),
            ),
          ended: () => Effect.flatMap(Ref.get(written), (done) => Ref.set(endSawWrite, done)),
        };

        const running = yield* Effect.forkChild(run("run-1", [user], { hooks: [hook] }));
        yield* Deferred.await(secondStep);
        expect(yield* Ref.get(written)).toBe(false);
        yield* Deferred.succeed(release, undefined);
        expect((yield* Fiber.join(running)).at(-1)).toMatchObject({ type: "RUN_FINISHED" });
        expect(yield* Ref.get(endSawWrite)).toBe(true);
      }),
    ),
  );

  it.effect(
    "saves the conversation at each step's end, so a later cut keeps the steps before it",
    () =>
      withRows(
        Effect.gen(function* () {
          const store = yield* RunStore;
          const saved = yield* Deferred.make<void>();
          const release = yield* Deferred.make<void>();
          const { run } = yield* harness(
            { toolCalls: [read] },
            { text: "done", waitFor: Deferred.await(release) },
          );
          // Runs after the step's save, which the run asked for first.
          const hook: RunHook = {
            stepEnded: (scope) => scope.inBackground(Deferred.succeed(saved, undefined)),
          };

          const running = yield* Effect.forkChild(run("run-1", [user], { hooks: [hook] }));
          yield* Deferred.await(saved);
          expect(yield* store.thread("thread")).toMatchObject([
            { role: "user" },
            { role: "assistant", toolCalls: [{ id: "r1" }] },
            { role: "tool", toolCallId: "r1" },
          ]);
          yield* Deferred.succeed(release, undefined);
          yield* Fiber.join(running);
        }),
      ),
  );

  it.effect("tells the next run the calls of a step that was cut, and tells them once", () =>
    withRows(
      Effect.gen(function* () {
        const store = yield* RunStore;
        const writing = yield* Deferred.make<void>();
        const readAnswered = yield* Deferred.make<void>();
        const { run, ran, invocations, holdWrites } = yield* harness(
          {
            toolCalls: [{ id: "w1", name: "write_file", arguments: '{"path":"project/a"}' }, read],
          },
          { text: "done" },
          { text: "again" },
        );
        yield* holdWrites(Effect.andThen(Deferred.succeed(writing, undefined), Effect.never));
        const hook: RunHook = {
          answered: () => Effect.asVoid(Deferred.succeed(readAnswered, undefined)),
        };

        const running = yield* Effect.forkChild(run("run-1", [user], { hooks: [hook] }));
        yield* Deferred.await(writing);
        yield* Deferred.await(readAnswered);
        yield* Fiber.interrupt(running);
        expect(yield* ran).toEqual(["read b"]);
        expect(yield* recordedCalls).toEqual([
          {
            tool_call_id: "r1",
            run_id: "run-1",
            name: "read_file",
            arguments: '{"path":"b"}',
            end_status: "returned",
            result: '{"read":"b"}',
          },
          {
            tool_call_id: "w1",
            run_id: "run-1",
            name: "write_file",
            arguments: '{"path":"project/a"}',
            end_status: null,
            result: null,
          },
        ]);

        yield* holdWrites(Effect.void);
        yield* run("run-2", yield* store.thread("thread"));
        const [told, ...others] = disconnectedCallTexts((yield* invocations).at(-1)?.history ?? []);
        expect(others).toEqual([]);
        expect(told).toContain(
          'Call r1: read_file\nArguments: {"path":"b"}\nReturned:\n{"read":"b"}',
        );
        expect(told).toContain(
          'Call w1: write_file\nArguments: {"path":"project/a"}\nResult unknown.',
        );
        // Nothing was run again.
        expect(yield* ran).toEqual(["read b"]);
        expect(yield* recordedCalls).toEqual([]);
        const saved = yield* store.thread("thread");
        expect(disconnectedCallTexts(saved)).toHaveLength(1);
        expect(
          saved.find(
            (message) => message.role === "user" && Predicate.hasProperty(message, "modelNotice"),
          ),
        ).toMatchObject({ modelNotice: { next: "run", disconnectedCalls: 2 } });

        yield* run("run-3", [...saved, user]);
        expect(disconnectedCallTexts(yield* store.thread("thread"))).toHaveLength(1);
      }),
    ),
  );

  it.effect("tells what the server checked of each disconnected call that left no end", () =>
    withRows(
      Effect.gen(function* () {
        const store = yield* RunStore;
        const { run, invocations } = yield* harness({ text: "done" });
        const checks: ReadonlyArray<readonly [string, DisconnectedCallCheck]> = [
          ["c1", DisconnectedCallCheck.NotChecked()],
          ["c2", DisconnectedCallCheck.FileHasIntended()],
          ["c3", DisconnectedCallCheck.FileUnchanged()],
          ["c4", DisconnectedCallCheck.FileOther()],
        ];
        yield* Effect.forEach(
          [...checks.map(([id]) => id), "failing", "ended"],
          (toolCallId) =>
            store.callStarted({
              threadId: "thread",
              runId: "run-1",
              toolCallId,
              name: "write_file",
              arguments: '{"path":"a"}',
            }),
          { concurrency: 1 },
        );
        yield* store.callEnded({
          threadId: "thread",
          toolCallId: "ended",
          status: "returned",
          result: "written",
        });
        const checked = yield* Ref.make<ReadonlyArray<string>>([]);
        const checkDisconnectedCall = (call: DisconnectedCall) =>
          Ref.update(checked, (ids) => [...ids, call.toolCallId]).pipe(
            Effect.andThen(
              Option.match(
                Arr.findFirst(checks, ([id]) => id === call.toolCallId),
                {
                  onSome: ([, check]) => Effect.succeed(check),
                  onNone: () => Effect.fail(new Cause.NoSuchElementError("no check")),
                },
              ),
            ),
          );

        yield* run("run-2", [user], { checkDisconnectedCall });
        const [told] = disconnectedCallTexts((yield* invocations).at(-1)?.history ?? []);
        const toldOf = (id: string) =>
          told?.split(`Call ${id}: write_file\nArguments: {"path":"a"}\n`)[1]?.split("\n")[0];
        expect(checks.map(([id]) => toldOf(id))).toEqual([
          "Result unknown. The call started and no end was recorded: it may have run fully, partly, or not at all. Check the actual state before you make it again.",
          "Checked by the server after the cut: the file now has the content this call meant to write.",
          "Checked by the server after the cut: the file still has its old content, so the call did not take effect.",
          "Checked by the server after the cut: the file matches neither its old content nor what this call meant to write; read it before going on.",
        ]);
        // A failed check leaves the call unknown; a call with a recorded end is not checked.
        expect(toldOf("failing")).toMatch(/^Result unknown\./);
        expect(toldOf("ended")).toBe("Returned:");
        expect(yield* Ref.get(checked)).not.toContain("ended");
      }),
    ),
  );

  it.effect("deletes a step's calls with the save of the step", () =>
    withRows(
      Effect.gen(function* () {
        const { run, ran } = yield* harness({ toolCalls: [read] }, { text: "done" });

        expect((yield* run("run-1", [user])).at(-1)).toMatchObject({ type: "RUN_FINISHED" });
        expect(yield* ran).toEqual(["read b"]);
        expect(yield* recordedCalls).toEqual([]);
      }),
    ),
  );

  it.effect("deletes the told calls' rows with the first snapshot that keeps the notice", () =>
    withRows(
      Effect.gen(function* () {
        const store = yield* RunStore;
        const writing = yield* Deferred.make<void>();
        const { run, holdWrites } = yield* harness(
          {
            text: "checking",
            toolCalls: [{ id: "w2", name: "write_file", arguments: '{"path":"project/b"}' }],
          },
          { text: "done" },
        );
        yield* store.callStarted({
          threadId: "thread",
          runId: "run-1",
          toolCallId: "w1",
          name: "write_file",
          arguments: '{"path":"project/a"}',
        });
        yield* holdWrites(Effect.andThen(Deferred.succeed(writing, undefined), Effect.never));

        const running = yield* Effect.forkChild(run("run-2", [user]));
        yield* Deferred.await(writing);
        // What a process that dies while w2 runs leaves: the notice saved and w1's row gone, so the
        // next run does not tell w1 again.
        const left = yield* Effect.repeat(Effect.andThen(Effect.yieldNow, recordedCalls), {
          until: (calls) => calls.length === 1,
        });
        expect(left).toMatchObject([{ tool_call_id: "w2", run_id: "run-2" }]);
        expect(disconnectedCallTexts(yield* store.thread("thread"))).toHaveLength(1);
        yield* Fiber.interrupt(running);
      }),
    ),
  );

  it.effect("does not tell a call whose result the conversation already holds", () =>
    withRows(
      Effect.gen(function* () {
        const store = yield* RunStore;
        const { run, invocations } = yield* harness(
          { toolCalls: [read] },
          { text: "done" },
          { text: "again" },
        );
        yield* run("run-1", [user]);
        // The row a run leaves when it stops after its step's results are kept but before the save
        // that deletes it.
        yield* store.callStarted({
          threadId: "thread",
          runId: "run-1",
          toolCallId: "r1",
          name: "read_file",
          arguments: '{"path":"b"}',
        });

        yield* run("run-2", [...(yield* store.thread("thread")), user]);
        expect(disconnectedCallTexts((yield* invocations).at(-1)?.history ?? [])).toEqual([]);
        expect(yield* recordedCalls).toEqual([]);
      }),
    ),
  );

  it.effect("fails the run with a background write's failure", () =>
    withRows(
      Effect.gen(function* () {
        const { run } = yield* harness({ toolCalls: [read] }, { text: "done" });
        const hook: RunHook = {
          stepEnded: (scope) =>
            scope.inBackground(Effect.fail(RunFailed.make({ message: "The write failed." }))),
        };

        expect((yield* run("run-1", [user], { hooks: [hook] })).at(-1)).toMatchObject({
          type: "RUN_ERROR",
          message: "The write failed.",
        });
        expect(yield* runs).toEqual([
          { run_id: "run-1", status: "failed", error: "The write failed." },
        ]);
      }),
    ),
  );

  it.effect("keeps the answer a failed model call had written", () =>
    withRows(
      Effect.gen(function* () {
        const store = yield* RunStore;
        const { run } = yield* harness({ text: "half", failAfterText: "provider text" });

        expect((yield* run("run-1", [user])).at(-1)).toEqual({
          type: "RUN_ERROR",
          message: "The model failed.",
          timestamp: 0,
        });
        expect((yield* store.thread("thread")).at(-1)).toMatchObject({
          role: "assistant",
          content: "half",
          stopReason: "error",
        });
        expect(yield* runs).toEqual([
          { run_id: "run-1", status: "failed", error: "The model failed." },
        ]);
      }),
    ),
  );

  it.effect("asks once more for a request the model finds too long, never after it answered", () =>
    withRows(
      Effect.gen(function* () {
        const refused = {
          failWith: AiError.InvalidRequestError.make({
            description: "prompt is too long: 205000 tokens > 200000 maximum",
          }),
        };
        const { run, invocations } = yield* harness(refused, { text: "fits" }, refused, refused, {
          text: "half",
          ...refused,
        });
        const shortened = yield* Ref.make(0);
        const options = {
          modelFailure: modelFailureOf(shownReason),
          hooks: [{ tooLong: () => Ref.update(shortened, Num.increment) }],
        };
        expect((yield* run("run-1", [user], options)).at(-1)?.type).toBe("RUN_FINISHED");
        expect(yield* Ref.get(shortened)).toBe(1);
        // Refused again, the run ends with the provider's refusal.
        const tooLong = { type: "RUN_ERROR", code: contextLimitExceededCode };
        expect((yield* run("run-2", [user], options)).at(-1)).toMatchObject(tooLong);
        expect(yield* Ref.get(shortened)).toBe(2);
        expect((yield* run("run-3", [user], options)).at(-1)).toMatchObject(tooLong);
        expect(yield* Ref.get(shortened)).toBe(2);
        expect(yield* invocations).toHaveLength(5);
      }),
    ),
  );

  it.effect("counts each step saved at its end, not the answer saved when the run stopped", () =>
    withRows(
      Effect.gen(function* () {
        const progress = rows("SELECT run_id, saved_steps FROM chat_runs ORDER BY rowid");
        const finished = yield* harness({ toolCalls: [read] }, { text: "done" });
        yield* finished.run("run-1", [user]);
        expect(yield* progress).toEqual([{ run_id: "run-1", saved_steps: 2 }]);

        const failed = yield* harness(
          { toolCalls: [read] },
          { text: "half", failAfterText: "provider text" },
        );
        yield* failed.run("run-2", [user]);
        expect((yield* progress).at(-1)).toEqual({ run_id: "run-2", saved_steps: 1 });
      }),
    ),
  );

  it.effect("records a cancelled run as aborted", () =>
    withRows(
      Effect.gen(function* () {
        const asked = yield* Deferred.make<void>();
        const { run } = yield* harness({
          text: "never sent",
          waitFor: Effect.andThen(Deferred.succeed(asked, undefined), Effect.never),
        });

        const events = yield* run("run-1", [user], { cancel: Deferred.await(asked) });
        expect(events.map(({ type }) => type)).toEqual(["RUN_STARTED", "RUN_FINISHED"]);
        expect(events.at(-1)).toMatchObject({ outcome: { type: "cancelled" } });
        expect(yield* runs).toEqual([{ run_id: "run-1", status: "aborted", error: null }]);
      }),
    ),
  );

  it.effect("records a run interrupted without a cancel as stopped by the server", () =>
    withRows(
      Effect.gen(function* () {
        const asked = yield* Deferred.make<void>();
        const { run } = yield* harness({
          text: "never sent",
          waitFor: Effect.andThen(Deferred.succeed(asked, undefined), Effect.never),
        });

        const running = yield* Effect.forkChild(run("run-1", [user]));
        yield* Deferred.await(asked);
        yield* Fiber.interrupt(running);
        expect(yield* rows("SELECT run_id, status, error_code FROM chat_runs")).toEqual([
          { run_id: "run-1", status: "failed", error_code: "server_restarted" },
        ]);
      }),
    ),
  );

  it.effect("leaves a run its service's shutdown stopped running, with the answer it wrote", () =>
    withRows(
      Effect.gen(function* () {
        const store = yield* RunStore;
        const writing = yield* Deferred.make<void>();
        const { run, holdWrites } = yield* harness({
          text: "half",
          toolCalls: [{ id: "w1", name: "write_file", arguments: '{"path":"project/a"}' }],
        });
        yield* holdWrites(Effect.andThen(Deferred.succeed(writing, undefined), Effect.never));

        // The loop reads its signal only once it stopped.
        const running = yield* Effect.forkChild(
          run("run-1", [user], { signal: AbortSignal.abort(serviceShutdown) }),
        );
        yield* Deferred.await(writing);
        yield* Fiber.interrupt(running);
        expect(yield* rows("SELECT run_id, status, error_code FROM chat_runs")).toEqual([
          { run_id: "run-1", status: "running", error_code: null },
        ]);
        expect((yield* store.thread("thread")).at(-1)).toMatchObject({
          role: "assistant",
          content: "half",
          stopReason: "aborted",
        });
      }),
    ),
  );

  it.effect("shows the schema of a deferred tool called by name with wrong arguments", () =>
    withRows(
      Effect.gen(function* () {
        const { run, invocations } = yield* harness(
          { toolCalls: [{ id: "d1", name: "delete_file", arguments: '{"file":"a"}' }] },
          { text: "done" },
        );
        const deferredTools = [
          runTool({
            name: "delete_file",
            description: "Delete.",
            parameters: Path,
            deferred: true,
            handler: () => Effect.void,
          }),
        ];
        const events = yield* run("run-1", [user], { deferredTools, defersTools: true });
        expect(events.find((event) => event.type === "TOOL_CALL_RESULT")).toMatchObject({
          toolCallId: "d1",
          content: expect.stringContaining("Input schema: "),
        });
        const [first, second] = yield* invocations;
        expect(first?.toolNames).toContain("delete_file");
        expect(second?.toolNames).toEqual(first?.toolNames);
      }),
    ),
  );

  it.effect("names only the fields a call got wrong, in an input of several shapes too", () =>
    withRows(
      Effect.gen(function* () {
        const store = yield* RunStore;
        const { run } = yield* harness(
          {
            toolCalls: [
              {
                id: "e1",
                name: "edit_page",
                arguments:
                  '{"edit":{"action":"put","entries":[{"name":"Order","fromOverlay":true},{}]}}',
              },
              {
                id: "e2",
                name: "edit_page",
                arguments: '{"edit":{"action":"delete","name":"Order","force":true}}',
              },
              { id: "l1", name: "list_pages", arguments: '{"conversation":"c"}' },
            ],
          },
          { text: "done" },
        );
        const deferredTools = [
          runTool({
            name: "edit_page",
            description: "Edit.",
            parameters: Schema.Struct({
              edit: actionUnion([
                Schema.Struct({
                  action: Schema.Literal("put"),
                  entries: Schema.Array(Schema.Struct({ name: Schema.String })),
                }),
                eachAction({ actions: ["delete", "archive"], fields: { name: Schema.String } }),
                eachAction({ actions: ["lock", "unlock"], fields: {} }),
              ]),
            }),
            handler: () => Effect.void,
          }),
          runTool({
            name: "list_pages",
            description: "List.",
            parameters: Tool.EmptyParams,
            handler: () => Effect.void,
          }),
        ];
        yield* run("run-1", [user], { deferredTools });
        expect(
          (yield* store.thread("thread")).flatMap((message) =>
            message.role === "tool" ? [message.content] : [],
          ),
        ).toEqual([
          expect.stringContaining(
            "edit_page: edit.entries.0.fromOverlay: Expected no excess property, edit.entries.1.name: Missing key\\nReceived",
          ),
          expect.stringContaining("edit_page: edit.force: Expected no excess property\\nReceived"),
          expect.stringContaining("list_pages: conversation: Expected never\\nReceived"),
        ]);
      }),
    ),
  );

  it.effect("refuses a call through RunHook.refuse before needsApproval asks the user", () =>
    withRows(
      Effect.gen(function* () {
        const store = yield* RunStore;
        const admitCalls = yield* Ref.make(0);
        const { run, ran } = yield* harness({ toolCalls: [write] }, { text: "refused" });
        const events = yield* run("run-1", [user], {
          hooks: [
            {
              refuse: () =>
                Effect.succeedSome(
                  ToolFailed.make({
                    code: "goal_phase_refused",
                    tag: "GoalPhaseRefused",
                    detail: "refused before approval",
                    refused: true,
                  }),
                ),
            },
            {
              admit: () => Effect.as(Ref.update(admitCalls, Num.increment), Option.none()),
            },
          ],
        });
        expect(events.at(-1)).toEqual({
          type: "RUN_FINISHED",
          threadId: "thread",
          runId: "run-1",
          timestamp: expect.any(Number),
        });
        expect(yield* runs).toEqual([{ run_id: "run-1", status: "completed", error: null }]);
        expect(yield* rows("SELECT status FROM chat_interrupts")).toEqual([]);
        expect(yield* Ref.get(admitCalls)).toBe(0);
        expect(yield* ran).toEqual([]);
        expect(
          (yield* store.thread("thread")).find((message) => message.role === "tool"),
        ).toMatchObject({
          toolCallId: "w1",
          error: "goal_phase_refused",
        });
      }),
    ),
  );
});
