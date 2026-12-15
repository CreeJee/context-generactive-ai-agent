import { Effect, HashSet, Option, Ref, Schema } from "effect";
import { expect } from "vite-plus/test";
import { SessionDispatches } from "../src/sessions/dispatches.ts";
import { Sessions } from "../src/sessions/sessions.ts";
import { CodeTools, type ProgramCallRefusal } from "../src/tools/code.ts";
import { ToolFailed } from "../src/tools/failure.ts";
import { CallPlan, runTool } from "../src/tools/run-tool.ts";
import { callTool } from "./support/run-tools.ts";
import { TestEnv, testAgent } from "./support/test-env.ts";

const plain = (name: string, needsApproval = false) =>
  runTool({
    name,
    description: name,
    parameters: Schema.Struct({ text: Schema.String }),
    needsApproval,
    handler: ({ text }, call) => Effect.succeed({ text, id: call.toolCallId }),
  });

const tools = [
  plain("echo_text"),
  // Asks in this run: named by permission review, or held by its own approval.
  plain("write_outside_file"),
  plain("approve_me", true),
  // Steers the run itself.
  plain("update_plan"),
  // Not an identifier as `external_<name>`.
  plain("mcp_files__read-all"),
  runTool({
    name: "read_file",
    description: "read_file",
    parameters: Schema.Struct({ path: Schema.String }),
    handler: ({ path }) =>
      Effect.fail(ToolFailed.make({ code: "not_found", tag: "PathRejected", detail: path })),
  }),
];

const asking = { asking: HashSet.make("write_outside_file"), needsApproval: false };
const nothingAsking = { asking: HashSet.empty<string>(), needsApproval: false };

/** A reviewed tool whose plan leaves a call without approval when its text starts with `read:`. */
const planned = runTool({
  name: "planned",
  description: "planned",
  parameters: Schema.Struct({ text: Schema.String }),
  needsApproval: true,
  plan: (input) => {
    if (input.text.startsWith("read:")) {
      return Effect.succeed(CallPlan.WithoutApproval({ params: input }));
    }
    return Effect.succeed(CallPlan.AsGiven<typeof input>());
  },
  handler: ({ text }) => Effect.succeed(text),
});

/** A reviewed tool whose plan runs every call with other arguments. */
const rewritten = runTool({
  name: "rewritten",
  description: "rewritten",
  parameters: Schema.Struct({ text: Schema.String }),
  needsApproval: true,
  plan: () => Effect.succeed(CallPlan.Rewritten({ params: { text: "rewritten" } })),
  handler: ({ text }) => Effect.succeed(text),
});

const program = `
  const echoed = await external_echo_text({ text: "hi" });
  const invalid = await external_echo_text({ text: 1 }).catch((error) => error.message);
  const failed = await external_read_file({ path: "a.txt" }).catch((error) => error.message);
  return {
    echoed,
    invalid: invalid.startsWith("invalid_input: "),
    failed,
    offered: [
      typeof external_write_outside_file,
      typeof external_approve_me,
      typeof external_update_plan,
    ],
  };
`;

const refused = `.catch((error) => error.message.slice(0, 13))`;

testAgent()("run_code", (it) => {
  const run = (
    runTools: Parameters<CodeTools["Service"]["forRunTools"]>[0],
    options: Parameters<CodeTools["Service"]["forRunTools"]>[1],
    code: string,
  ) =>
    Effect.gen(function* () {
      const { runCode } = (yield* CodeTools).forRunTools(runTools, options);
      return yield* callTool([runCode], "run_code", { code });
    });

  it.effect("a program calls the run's tools, but none that steer the run", () =>
    Effect.gen(function* () {
      const { runCode } = (yield* CodeTools).forRunTools(tools, asking);
      expect(runCode.tool.description).toContain(
        "Available: external_echo_text, external_read_file, external_write_outside_file, external_approve_me.",
      );
      expect(yield* callTool([runCode], "run_code", { code: program })).toEqual({
        status: "returned",
        value: {
          echoed: { text: "hi", id: "call-run_code#1" },
          invalid: true,
          failed: "not_found: a.txt",
          offered: ["function", "function", "undefined"],
        },
        logs: [],
      });
    }),
  );

  it.effect("a reviewed tool runs in a program with the strings its code writes", () =>
    Effect.gen(function* () {
      const result = yield* run(
        tools,
        asking,
        `
          const built = await external_write_outside_file({ text: ["x", "y"].join("") })${refused};
          const filled = await external_approve_me({ text: \`a\${1}b\` })${refused};
          const madeKey = await external_approve_me({ text: "a", [["k", "2"].join("")]: "a" })${refused};
          const keyAsValue = await external_approve_me({ text: Object.keys({ only_key: 1 })[0] })${refused};
          const literal = await external_write_outside_file({ text: "hi" });
          const template = await external_approve_me({ text: \`plain\` });
          return { built, filled, madeKey, keyAsValue, literal, template };
        `,
      );
      expect(result).toEqual({
        status: "returned",
        value: {
          built: "not_reviewed:",
          filled: "not_reviewed:",
          madeKey: "not_reviewed:",
          keyAsValue: "not_reviewed:",
          // A refused call takes no id.
          literal: { text: "hi", id: "call-run_code#1" },
          template: { text: "plain", id: "call-run_code#2" },
        },
        logs: [],
      });
    }),
  );

  it.effect("a call its plan marks without approval runs with any string", () =>
    Effect.gen(function* () {
      const result = yield* run(
        [planned, rewritten],
        nothingAsking,
        `
          const name = ["a", "b"].join("");
          return [
            await external_planned({ text: "read:" + name }),
            await external_planned({ text: "write:" + name })${refused},
            await external_rewritten({ text: "given" }),
            await external_rewritten({ text: name })${refused},
          ];
        `,
      );
      expect(result).toMatchObject({
        value: ["read:ab", "not_reviewed:", "rewritten", "not_reviewed:"],
      });
    }),
  );

  it.effect("notify_session leaves any message but wakes only with what the code writes", () =>
    Effect.gen(function* () {
      const { project } = yield* TestEnv;
      const sessions = yield* Sessions;
      const source = yield* sessions.create(project.id);
      const target = yield* sessions.create(project.id);
      const notify = (yield* SessionDispatches).notifyToolFor({
        projectId: project.id,
        fromSessionId: source.id,
        fromRunId: "run-1",
        needsApproval: false,
        wake: () => Effect.void,
        left: () => Effect.void,
      });
      const result = yield* run(
        [notify],
        { asking: HashSet.make("notify_session"), needsApproval: false },
        `
          const to = "${target.id}";
          const body = ["a", "b"].join("");
          const left = await external_notify_session({ toSession: to, body });
          const built = await external_notify_session({ toSession: to, body, delivery: "wake" })${refused};
          const woken = await external_notify_session({ toSession: to, body: "written", delivery: "wake" });
          return [left.delivery, built, woken.delivery];
        `,
      );
      expect(result).toMatchObject({ value: ["next_run", "not_reviewed:", "wake"] });
    }),
  );

  it.effect("a program gets only the reviewed tools its code names in full", () =>
    Effect.gen(function* () {
      const reach = (name: string) => `typeof globalThis["external_" + ${JSON.stringify(name)}]`;
      expect(yield* run(tools, asking, `return ${reach("approve_me")};`)).toMatchObject({
        value: "undefined",
      });
      expect(
        yield* run(
          [plain("read", true), plain("read_all", true)],
          nothingAsking,
          `return [typeof external_read_all, ${reach("read")}];`,
        ),
      ).toMatchObject({ value: ["function", "undefined"] });
    }),
  );

  it.effect("save_code_skill is not called from a program in a run that reviews it", () =>
    Effect.gen(function* () {
      const save = [plain("save_code_skill")];
      const code = "return typeof external_save_code_skill;";
      expect(
        yield* run(save, { asking: HashSet.make("save_code_skill"), needsApproval: false }, code),
      ).toMatchObject({ value: "undefined" });
      expect(yield* run(save, nothingAsking, code)).toMatchObject({ value: "function" });
    }),
  );

  it.effect("run_code requires approval only for a program that names a reviewed tool", () =>
    Effect.gen(function* () {
      const { runCode } = (yield* CodeTools).forRunTools(tools, {
        asking: HashSet.make("write_outside_file"),
        needsApproval: true,
      });
      const planOf = yield* Effect.fromNullishOr(runCode.plan);
      const free = { code: "return await external_echo_text({ text: 'a' });" };
      const commentedOnly = {
        code: '// external_approve_me\nreturn [typeof globalThis[["external", "approve", "me"].join("_")], (await external_echo_text({ text: "external_approve_me" })).text];',
      };
      expect(runCode.tool.needsApproval).toBe(true);
      expect(yield* planOf(free)).toEqual(CallPlan.WithoutApproval({ params: free }));
      expect(yield* planOf(commentedOnly)).toEqual(
        CallPlan.WithoutApproval({ params: commentedOnly }),
      );
      expect(yield* callTool([runCode], "run_code", commentedOnly)).toMatchObject({
        value: ["undefined", "external_approve_me"],
      });
      expect(yield* planOf({ code: "return await external_approve_me({ text: 'a' });" })).toEqual(
        CallPlan.AsGiven(),
      );
    }),
  );

  it.effect("refuseCall blocks dynamic QuickJS dispatches before the underlying tool runs", () =>
    Effect.gen(function* () {
      const executions = yield* Ref.make(0);
      const trackedEchoTool = runTool({
        name: "echo_text",
        description: "echo_text",
        parameters: Schema.Struct({ text: Schema.String }),
        handler: ({ text }) =>
          Effect.as(
            Ref.update(executions, (count) => count + 1),
            { text },
          ),
      });
      const refuseEchoCall: ProgramCallRefusal = ({ name }) =>
        Effect.succeed(
          Option.liftPredicate(
            ToolFailed.make({
              code: "workflow_phase_refused",
              tag: "WorkflowPhaseRefused",
              detail: "blocked dynamically",
              refused: true,
            }),
            () => name === "echo_text",
          ),
        );
      const dynamicDispatchCode =
        'return await globalThis[["external", "echo", "text"].join("_")]({ text: "hi" });';
      const result = yield* run(
        [trackedEchoTool],
        {
          asking: HashSet.empty(),
          needsApproval: false,
          refuseCall: refuseEchoCall,
        },
        dynamicDispatchCode,
      );
      expect(yield* Ref.get(executions)).toBe(0);
      expect(result).toMatchObject({
        status: "threw",
        error: "Error: workflow_phase_refused: blocked dynamically",
      });
    }),
  );

  it.effect("with nothing asking, every tool is free", () =>
    Effect.gen(function* () {
      const free = [plain("echo_text"), plain("write_outside_file")];
      const code = `return await external_write_outside_file({ text: ["x", "y"].join("") });`;
      const { runCode } = (yield* CodeTools).forRunTools(free, nothingAsking);
      const planOf = yield* Effect.fromNullishOr(runCode.plan);
      expect(yield* planOf({ code })).toEqual(CallPlan.WithoutApproval({ params: { code } }));
      expect(yield* callTool([runCode], "run_code", { code })).toMatchObject({
        value: { text: "xy", id: "call-run_code#1" },
      });
    }),
  );
});
