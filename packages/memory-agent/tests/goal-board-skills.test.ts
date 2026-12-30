import { Effect, FileSystem, Option, Path } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { expect } from "vite-plus/test";
import {
  GoalTaskAgent,
  VerificationResult,
  GoalTaskVerifier,
} from "../src/goal-board/goal-task-agent.ts";
import { VerdictFailure } from "../src/goal-board/goal-task-failure-reasons.ts";
import type { ScriptedInvocation, ScriptedResponse } from "../src/testing/scripted-model.ts";
import { Projects } from "../src/projects/projects.ts";
import { Sessions } from "../src/sessions/sessions.ts";
import { defaultTestResponder, selectTestModel } from "./support/provider.ts";
import { TestEnv, testAgent } from "./support/test-env.ts";

/** A project of its own, and the folder its skill catalog is read from. */
const freshProject = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  // Outside the repository: `git ls-tree HEAD -- .agents/skills/` must not answer for it, or the
  // catalog would hide every folder the test has not committed.
  const project = yield* (yield* Projects).add(yield* fs.makeTempDirectory({ directory: "/tmp" }));
  return { project, skills: path.join(project.root, ".agents", "skills") };
});

const writeSkill = Effect.fnUntraced(function* (root: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = path.join(root, "review");
  yield* fs.makeDirectory(directory, { recursive: true });
  yield* fs.writeFileString(
    path.join(directory, "SKILL.md"),
    "---\nname: review\ndescription: Review the work.\n---\nReview rules.",
  );
});

/** A skill whose description no project keeps yet: the built-in read-only tools only. */
const writeReadonlySkill = Effect.fnUntraced(function* (root: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = path.join(root, "vocabulary");
  yield* fs.makeDirectory(directory, { recursive: true });
  yield* fs.writeFileString(
    path.join(directory, "SKILL.md"),
    "---\nname: vocabulary\ndescription: Explain the project's words.\n---\nRead the vocabulary with read_file.",
  );
});

const goalTask = {
  id: "c1",
  title: "List the helpers",
  description: "Name each helper file",
  dependsOn: [],
  acceptanceCriteria: ["Every helper file is named"],
  ruleRefs: [],
  expectedResults: [],
  status: "in_progress",
  evidence: [],
} as const;

/**
 * The Goal task agent's or verifier's own subagent run, made after `before`: its thread is a
 * `subagent-` one, unlike the session's own run or a detached skill review.
 */
const subagentSince = Effect.fnUntraced(function* (before: number) {
  const { provider } = yield* TestEnv;
  return (provider?.invocations ?? [])
    .slice(before)
    .find((invocation) => invocation.run.threadId.startsWith("subagent-"));
});

testAgent({ testProvider: {} })("Goal task agents read project skills", (it) => {
  it.effect(
    "a Goal task agent gets read_skill and the skill instructions even without project skills",
    () =>
      Effect.gen(function* () {
        const env = yield* TestEnv;
        const { project } = yield* freshProject;
        yield* selectTestModel();
        const session = (yield* (yield* Sessions).create(project.id)).id;
        const before = env.provider?.invocations.length ?? 0;
        yield* (yield* GoalTaskAgent).run({
          sessionId: session,
          projectId: project.id,
          goalInstanceId: "goal-without",
          goalTask,
          attemptNo: 1,
          worktree: { toolRoot: project.root, deniedRoots: [] },

          previousRun: Option.none(),
          notes: [],
          generation: 1,
          register: () => Effect.void,
        });
        const child = yield* subagentSince(before);
        expect(child?.system.join("\n")).toContain("call find_skill with what the task is about");
        expect(child?.toolNames).toContain("read_skill");
        expect(child?.toolNames).toContain("find_skill");
      }),
  );

  it.effect("a Goal task agent with skills gets no listed catalog, but read_skill", () =>
    Effect.gen(function* () {
      const env = yield* TestEnv;
      const { project, skills } = yield* freshProject;
      yield* writeSkill(skills);
      yield* selectTestModel();
      const session = (yield* (yield* Sessions).create(project.id)).id;
      const before = env.provider?.invocations.length ?? 0;
      yield* (yield* GoalTaskAgent).run({
        sessionId: session,
        projectId: project.id,
        goalInstanceId: "goal-with",
        goalTask,
        attemptNo: 1,
        worktree: { toolRoot: project.root, deniedRoots: [] },

        previousRun: Option.none(),
        notes: [],
        generation: 1,
        register: () => Effect.void,
      });
      const child = yield* subagentSince(before);
      // Skills are not listed any more: the model finds them with find_skill, so
      // the catalog line stays out either way.
      expect(child?.system.join("\n")).not.toContain("- review (project): Review the work.");
      expect(child?.toolNames).toContain("read_skill");
      expect(child?.toolNames).toContain("find_skill");
    }),
  );

  it.effect(
    "a verifier gets the Goal task agent's tools, find_skill and record_verification_result",
    () =>
      Effect.gen(function* () {
        const env = yield* TestEnv;
        const run = Effect.fnUntraced(function* (skill: "none" | "sh" | "plain") {
          const { project, skills } = yield* freshProject;
          if (skill === "sh") yield* writeSkill(skills);
          if (skill === "plain") yield* writeReadonlySkill(skills);
          yield* selectTestModel();
          const session = (yield* (yield* Sessions).create(project.id)).id;
          const worktree = { toolRoot: project.root, deniedRoots: [] };
          const beforeGoalTask = env.provider?.invocations.length ?? 0;
          yield* (yield* GoalTaskAgent).run({
            sessionId: session,
            projectId: project.id,
            goalInstanceId: `goal-${skill}`,
            goalTask,
            attemptNo: 1,
            worktree,

            previousRun: Option.none(),
            notes: [],
            generation: 1,
            register: () => Effect.void,
          });
          const worker = yield* subagentSince(beforeGoalTask);
          const beforeVerifier = env.provider?.invocations.length ?? 0;
          yield* (yield* GoalTaskVerifier).verify({
            sessionId: session,
            projectId: project.id,
            goalInstanceId: `goal-${skill}`,
            goalTask,
            worktree,
            report: "Named every helper file.",
          });
          return { worker, verifier: yield* subagentSince(beforeVerifier) };
        });
        yield* Effect.forEach(
          ["none", "plain", "sh"] as const,
          (skill) =>
            Effect.gen(function* () {
              const { worker, verifier } = yield* run(skill);
              const given = verifier?.toolNames ?? [];
              expect(worker?.toolNames.length).toBeGreaterThan(0);
              worker?.toolNames
                .filter(
                  (tool) =>
                    tool !== "request_goal_task_decision" && tool !== "record_agent_assumption",
                )
                .forEach((tool) => expect(given).toContain(tool));
              expect(given).not.toContain("request_goal_task_decision");
              expect(given).not.toContain("record_agent_assumption");
              [
                "find_skill",
                "run_command",
                "edit_project_commands",
                "write_file",
                "edit_file",
                "record_verification_result",
              ].forEach((tool) => expect(given).toContain(tool));
              const system = verifier?.system.join("\n");
              expect(system).not.toContain("- review (project): Review the work.");
              expect(system).not.toContain("- vocabulary (project): Explain the project's words.");
            }),
          { concurrency: 1 },
        );
      }),
  );
});

const git = (cwd: string, ...args: ReadonlyArray<string>) =>
  ChildProcessSpawner.ChildProcessSpawner.use((spawner) =>
    spawner.string(ChildProcess.make("git", args, { cwd })),
  );

/** A verifier that changes `tracked.txt` as it passes the Goal task, or only passes it. */
const verifierResponder =
  (edit: boolean) =>
  (invocation: ScriptedInvocation): ScriptedResponse => {
    if (!invocation.system.join("\n").includes("You verify one finished Goal task"))
      return defaultTestResponder(invocation);
    const last = invocation.history.at(-1);
    if (last?.role !== "tool")
      return edit
        ? {
            toolCalls: [
              {
                id: "edit-1",
                name: "edit_file",
                arguments: JSON.stringify({
                  path: "tracked.txt",
                  oldText: "before",
                  newText: "after",
                }),
              },
            ],
          }
        : { toolCalls: [verdictCall] };
    return last.toolCallId === "edit-1" ? { toolCalls: [verdictCall] } : { text: "Verified." };
  };

const verdictCall = {
  id: "verdict-1",
  name: "record_verification_result",
  arguments: JSON.stringify({ passed: true, evidence: ["Named every helper file."] }),
};

/** A committed repository with one tracked file, and a verifier of the Goal task run in it. */
const verifiedInRepository = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { project } = yield* freshProject;
  yield* fs.writeFileString(path.join(project.root, "tracked.txt"), "before\n");
  yield* git(project.root, "init", "-q");
  yield* git(project.root, "add", "tracked.txt");
  yield* git(
    project.root,
    "-c",
    "user.name=t",
    "-c",
    "user.email=t@example.com",
    "commit",
    "-q",
    "-m",
    "work",
  );
  yield* selectTestModel();
  const session = (yield* (yield* Sessions).create(project.id)).id;
  return yield* (yield* GoalTaskVerifier).verify({
    sessionId: session,
    projectId: project.id,
    goalInstanceId: "goal-changed",
    goalTask,
    worktree: { toolRoot: project.root, deniedRoots: [] },
    report: "Named every helper file.",
  });
});

testAgent({ testProvider: { responder: verifierResponder(true) } })(
  "a verifier that changes the work it judges",
  (it) => {
    it.effect("does not pass it, and names the files it changed", () =>
      Effect.gen(function* () {
        const verdict = yield* verifiedInRepository;
        expect(
          VerificationResult.$match(verdict, {
            Passed: () => "passed",
            Failed: ({ failure }) =>
              VerdictFailure.guards.ChangedWork(failure) ? failure.files : "other",
          }),
        ).toEqual(["tracked.txt"]);
      }),
    );
  },
);

testAgent({ testProvider: { responder: verifierResponder(false) } })(
  "a verifier that leaves the work as it is",
  (it) => {
    it.effect("passes it as it recorded", () =>
      Effect.gen(function* () {
        const verdict = yield* verifiedInRepository;
        expect(
          VerificationResult.$match(verdict, { Passed: () => "passed", Failed: () => "failed" }),
        ).toBe("passed");
      }),
    );
  },
);
