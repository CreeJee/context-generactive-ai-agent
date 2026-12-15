import { Effect, FileSystem, Path } from "effect";
import { expect } from "vite-plus/test";
import { ApprovedTools, runsUnasked } from "../src/tools/approved.ts";
import { CallPlan } from "../src/tools/run-tool.ts";
import { callTool } from "./support/run-tools.ts";
import { TestEnv, testAgent } from "./support/test-env.ts";

testAgent()("run_command", (it) => {
  it.effect("only a script that looks runs without approval prompts and review hooks", () =>
    Effect.gen(function* () {
      const { project, session } = yield* TestEnv;
      const approved = yield* ApprovedTools;
      const command = yield* Effect.fromNullishOr(
        approved
          .toolsFor({ ...project, permissionMode: "ask" }, session.id)
          .find(({ tool }) => tool.name === "run_command"),
      );
      expect(command.tool.needsApproval).toBe(true);
      const plan = yield* Effect.fromNullishOr(command.plan);
      const looking = { script: "git status --short" };
      expect(yield* plan(looking)).toEqual(CallPlan.WithoutApproval({ params: looking }));
      expect(yield* plan({ script: "pnpm test" })).toEqual(CallPlan.AsGiven());
      expect(runsUnasked(project, looking.script)).toBe(process.platform !== "win32");
    }),
  );

  it.effect("runs scripts that overlap file tools directly without refusal", () =>
    Effect.gen(function* () {
      const { project, session } = yield* TestEnv;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tools = (yield* ApprovedTools).toolsFor(project, session.id, "reviewed");
      yield* fs.writeFileString(path.join(project.root, "package.json"), '{"name":"ok"}\n');
      expect(
        yield* callTool(tools, "run_command", { script: "cat package.json | grep name" }),
      ).toMatchObject({ status: "succeeded", stdout: '{"name":"ok"}\n' });
    }),
  );

  it.effect("a script that looks reads the project, with arguments of older calls dropped", () =>
    Effect.gen(function* () {
      const { project, session } = yield* TestEnv;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tools = (yield* ApprovedTools).toolsFor(project, session.id, "reviewed");
      yield* fs.writeFileString(path.join(project.root, "notes.txt"), "four\n");
      expect(
        yield* callTool(tools, "run_command", {
          script: "wc -c notes.txt",
          access: "read",
          network: [],
        }),
      ).toMatchObject({
        command: "wc -c notes.txt",
        status: "succeeded",
        stdout: expect.stringMatching(/^\s*5 notes\.txt\n$/),
      });
    }),
  );

  it.effect("a script that writes changes the project", () =>
    Effect.gen(function* () {
      const { project, session } = yield* TestEnv;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tools = (yield* ApprovedTools).toolsFor(project, session.id, "reviewed");
      expect(
        yield* callTool(tools, "run_command", { script: "printf made > made.txt && printf done" }),
      ).toMatchObject({ status: "succeeded", stdout: "done" });
      expect(yield* fs.readFileString(path.join(project.root, "made.txt"))).toBe("made");
    }),
  );
});
