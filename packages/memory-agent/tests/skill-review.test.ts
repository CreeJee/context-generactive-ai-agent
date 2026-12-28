import { NodeServices } from "@effect/platform-node";
import { Context, Effect, FileSystem, Layer, Path, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { SqlClient } from "effect/sql";
import { Projects } from "../src/projects/projects.ts";
import { Sessions } from "../src/sessions/sessions.ts";
import { expect } from "vite-plus/test";
import { AgentSkills } from "../src/skills/agent-skills.ts";
import { SkillReviews } from "../src/skills/skill-review.ts";
import { selectTestModel } from "./support/provider.ts";
import { TestEnv, freshSession, testAgent } from "./support/test-env.ts";

/** Runs git with `args` in `root` and expects it to succeed. */
const git = Effect.fn("skillReviewTest.git")(function* (root: string, args: string[]) {
  const platform = yield* Layer.build(NodeServices.layer);
  const spawner = Context.get(platform, ChildProcessSpawner.ChildProcessSpawner);
  const child = yield* spawner.spawn(
    ChildProcess.make("git", args, { cwd: root, stdin: "ignore" }),
  );
  const [, , exitCode] = yield* Effect.all(
    [Stream.runDrain(child.stdout), Stream.runDrain(child.stderr), child.exitCode],
    { concurrency: "unbounded" },
  );
  expect(exitCode).toBe(0);
}, Effect.scoped);

testAgent({ testProvider: {} })("skill review", (it) => {
  it.effect(
    "a promoted candidate reaches every conversation and the user's skill folder; a kept one stays",
    () =>
      Effect.gen(function* () {
        const { project } = yield* TestEnv;
        const sessionId = yield* freshSession;
        yield* selectTestModel();
        const agentSkills = yield* AgentSkills;
        yield* agentSkills.syncFound(project.id, "outside", [
          {
            name: "promote-me",
            files: {
              "SKILL.md": "---\nname: promote-me\ndescription: Print the project's name\n---\n",
              "scripts/run.sh": "printf promote $1\n",
            },
          },
          {
            name: "one-off",
            files: {
              "SKILL.md": "---\nname: one-off\ndescription: Print one value\n---\n",
              "scripts/run.sh": "printf once $1\n",
            },
          },
        ]);
        const reviews = yield* SkillReviews;
        yield* reviews.afterRun(project, sessionId);

        const other = yield* agentSkills.visible(project.id, yield* freshSession);
        expect(other.map((skill) => [skill._tag, skill.name])).toEqual([
          ["promoted", "promote-me"],
        ]);
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const copy = path.join(project.root, ".agents/skills/promote-me");
        expect(yield* fs.readFileString(path.join(copy, "scripts/run.sh"))).toBe(
          "printf promote $1\n",
        );

        const sql = yield* SqlClient.SqlClient;
        const keptCandidates = sql<{ name: string; kept_reason: string; reviewed_at: string }>`
          SELECT name, kept_reason, reviewed_at FROM skill_candidates
          WHERE project_id = ${project.id}`;
        const kept = yield* keptCandidates;
        expect(kept).toMatchObject([{ name: "one-off", kept_reason: "검토 결과: keep" }]);

        // Nothing changed: no second review.
        yield* reviews.afterRun(project, sessionId);
        expect(yield* keptCandidates).toEqual(kept);
      }),
  );

  it.effect(
    "another agent's uncommitted skill is reviewed; a promoted copy is written again or kept as edited",
    () =>
      Effect.gen(function* () {
        const { base } = yield* TestEnv;
        yield* selectTestModel();
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = path.join(base, "git-project");
        const skills = path.join(root, ".agents/skills");
        const writeSkill = (name: string, body: string) =>
          Effect.andThen(
            fs.makeDirectory(path.join(skills, name), { recursive: true }),
            fs.writeFileString(
              path.join(skills, name, "SKILL.md"),
              `---\nname: ${name}\ndescription: ${body}\n---\n${body}\n`,
            ),
          );
        yield* fs.makeDirectory(root);
        yield* git(root, ["init", "-q"]);
        yield* writeSkill("committed-one", "committed");
        yield* git(root, ["add", "."]);
        yield* git(root, ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init"]);
        yield* writeSkill("promote-me-outside", "found");
        yield* writeSkill("kept-outside", "found");

        const project = yield* (yield* Projects).add(root);
        const sessionId = (yield* (yield* Sessions).create(project.id)).id;
        const reviews = yield* SkillReviews;
        yield* reviews.afterRun(project, sessionId);

        const agentSkills = yield* AgentSkills;
        const visibleNames = Effect.map(agentSkills.visible(project.id, sessionId), (visible) =>
          visible.map((skill) => [skill._tag, skill.name]),
        );
        expect(yield* visibleNames).toEqual([["promoted", "promote-me-outside"]]);
        const sql = yield* SqlClient.SqlClient;
        const found = sql<{ name: string; origin: string; kept_reason: string | null }>`
          SELECT name, origin, kept_reason FROM skill_candidates
          WHERE project_id = ${project.id} ORDER BY name`;
        expect(yield* found).toEqual([
          { name: "kept-outside", origin: "outside", kept_reason: "검토 결과: keep" },
        ]);

        // A missing copy is written again.
        const copy = path.join(skills, "promote-me-outside/SKILL.md");
        const promotedText = yield* fs.readFileString(copy);
        yield* fs.remove(path.join(skills, "promote-me-outside"), { recursive: true });
        yield* reviews.afterRun(project, sessionId);
        expect(yield* fs.readFileString(copy)).toBe(promotedText);

        // A changed copy stays as it is and is reviewed as an edit of the promoted skill.
        yield* writeSkill("promote-me-outside", "changed");
        yield* reviews.afterRun(project, sessionId);
        expect(yield* fs.readFileString(copy)).toContain("changed");
        const promoted = yield* agentSkills.promotedCopies(project.id);
        expect(promoted.map((skill) => skill.files["SKILL.md"])).toEqual([
          yield* fs.readFileString(copy),
        ]);
        expect(promoted[0]?.copySha256).toBe(promoted[0]?.contentSha256);
        expect(yield* found).toEqual([
          { name: "kept-outside", origin: "outside", kept_reason: "검토 결과: keep" },
        ]);
      }),
  );

  it.effect("a folder the user changed stays as it is when its skill is promoted again", () =>
    Effect.gen(function* () {
      const { project } = yield* TestEnv;
      yield* selectTestModel();
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const folder = path.join(project.root, ".agents/skills/promote-me-mine");
      yield* fs.makeDirectory(folder, { recursive: true });
      yield* fs.writeFileString(path.join(folder, "SKILL.md"), "mine\n");

      const sessionId = yield* freshSession;
      yield* (yield* AgentSkills).syncFound(project.id, "outside", [
        {
          name: "promote-me-mine",
          files: {
            "SKILL.md": "---\nname: promote-me-mine\ndescription: Print\n---\n",
            "scripts/run.sh": "printf app $1\n",
          },
        },
      ]);
      yield* (yield* SkillReviews).afterRun(project, sessionId);

      expect(yield* fs.readDirectory(folder)).toEqual(["SKILL.md"]);
      const sql = yield* SqlClient.SqlClient;
      expect(
        yield* sql<{ copy_sha256: string | null }>`
          SELECT copy_sha256 FROM promoted_skills WHERE name = 'promote-me-mine'`,
      ).toEqual([{ copy_sha256: null }]);
    }),
  );
});
