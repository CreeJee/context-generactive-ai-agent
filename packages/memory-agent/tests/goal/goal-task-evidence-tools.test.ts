import { Effect, FileSystem } from "effect";
import { expect } from "vite-plus/test";
import { GoalTaskVerifier } from "../../src/goal-board/goal-task-agent.ts";
import { Projects } from "../../src/projects/projects.ts";
import { Sessions } from "../../src/sessions/sessions.ts";
import { selectTestModel } from "../support/provider.ts";
import { TestEnv, testAgent } from "../support/test-env.ts";

testAgent({ testProvider: {} })("Goal task evidence tools", (it) => {
  it.effect(
    "a Goal task verifier reads memory records and tool results by id, and only those",
    () =>
      Effect.gen(function* () {
        const env = yield* TestEnv;
        const fs = yield* FileSystem.FileSystem;
        const project = yield* (yield* Projects).add(
          yield* fs.makeTempDirectory({ directory: env.base }),
        );
        yield* selectTestModel();
        const session = (yield* (yield* Sessions).create(project.id)).id;
        yield* (yield* GoalTaskVerifier).verify({
          sessionId: session,
          projectId: project.id,
          goalInstanceId: "goal",
          goalTask: {
            id: "c1",
            title: "Check the source",
            description: "Read the message the Goal task cites",
            dependsOn: [],
            acceptanceCriteria: ["The cited message is read"],
            ruleRefs: [],
            expectedResults: [],
            status: "verify",
            evidence: [],
          },
          worktree: { toolRoot: project.root, deniedRoots: [] },
          report: "Read it.",
        });
        const verifier = env.provider!.invocations.find(
          (invocation) => invocation.run.threadId !== session,
        );
        expect(verifier?.toolNames).toContain("read_evidence");
        expect(verifier?.toolNames).not.toContain("find_memory");
        expect(verifier?.toolNames).toContain("read_tool_result");
      }),
  );
});
