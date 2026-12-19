import { Effect, FileSystem, HashSet, Option, Path, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { expect, test } from "vite-plus/test";
import type { ToolScope } from "../src/files/paths.ts";
import { sha256 } from "../src/files/text.ts";
import { ProjectCommands } from "../src/projects/commands.ts";
import { Projects } from "../src/projects/projects.ts";
import { AgentSkills } from "../src/skills/agent-skills.ts";
import { builtinOverlap } from "../src/skills/code-skills.ts";
import { ApprovedTools } from "../src/tools/approved.ts";
import { CodeTools } from "../src/tools/code.ts";
import { CallPlan, runTool } from "../src/tools/run-tool.ts";
import { removedSkillsFolder } from "../src/skills/outdated-sh-skills.ts";
import { git } from "../src/testing/kanban.ts";
import { committedRepository } from "./checkpoints/repository.ts";
import { TestEnv, freshSession, testAgent } from "./support/test-env.ts";
import { callTool } from "./support/run-tools.ts";

/** The sh script a conversation saved under `name`. */
const savedScript = (projectId: string, sessionId: string, name: string) =>
  Effect.flatMap(AgentSkills, (skills) =>
    Effect.map(
      skills.visible(projectId, sessionId),
      (visible) => visible.find((skill) => skill.name === name)?.files["scripts/run.sh"],
    ),
  );

/** A skill folder in `root` whose script, as written here, is on the approval list. */
const approvedFolderSkill = Effect.fnUntraced(function* (input: {
  readonly root: string;
  readonly projectId: string;
  readonly name: string;
  readonly script: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const sql = yield* SqlClient.SqlClient;
  const folder = path.join(input.root, ".agents/skills", input.name);
  yield* fs.makeDirectory(path.join(folder, "scripts"), { recursive: true });
  yield* fs.writeFileString(
    path.join(folder, "SKILL.md"),
    `---\nname: ${input.name}\ndescription: Test\n---\n`,
  );
  yield* fs.writeFileString(path.join(folder, "scripts/run.sh"), input.script);
  yield* sql`
    INSERT INTO shell_skill_approvals (project_id, name, script_sha256, approved_at)
    VALUES (${input.projectId}, ${input.name}, ${sha256(input.script)}, '2026-01-01T00:00:00.000Z')`;
});

const SkillFiles = Schema.Record(Schema.String, Schema.String);
const encodeFiles = Schema.encodeEffect(Schema.fromJsonString(SkillFiles));
/** The file that keeps the skills removed as the app started. */
const decodeBackup = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      skills: Schema.Array(
        Schema.Struct({
          table: Schema.String,
          name: Schema.String,
          reason: Schema.String,
          files: SkillFiles,
        }),
      ),
    }),
  ),
);

/** A promoted skill of the project with these files. */
const promotedSkill = Effect.fnUntraced(function* (
  projectId: string,
  name: string,
  files: Record<string, string>,
) {
  const sql = yield* SqlClient.SqlClient;
  const skills = yield* AgentSkills;
  const all = { "SKILL.md": `---\nname: ${name}\ndescription: Test\n---\n`, ...files };
  yield* sql`
    INSERT INTO promoted_skills (project_id, name, files_json, content_sha256, reason, promoted_at)
    VALUES (${projectId}, ${name}, ${yield* encodeFiles(all)}, ${yield* skills.contentSha256(all)},
      'test', '2026-01-01T00:00:00.000Z')`;
});

/** The tools of a run in `root`, a copy of the test project, in `full` mode. */
const copyTools = Effect.fnUntraced(function* (root: string, mark: Pick<ToolScope, "boardRun">) {
  const { project, session } = yield* TestEnv;
  return (yield* ApprovedTools).toolsFor(
    {
      ...project,
      root,
      permissionMode: "full",
      toolScope: {
        deniedRoots: [project.root],
        userRoot: project.root,
        ...mark,
      },
    },
    session.id,
    "reviewed",
  );
});

test("a script that only wraps built-in tools is refused, a filter after a build is not", () => {
  expect(Option.isSome(builtinOverlap("rg -n TODO src"))).toBe(true);
  expect(Option.isSome(builtinOverlap("cd packages/app && ls -la\ncat package.json"))).toBe(true);
  expect(Option.isNone(builtinOverlap("pnpm test 2>&1 | tail -50"))).toBe(true);
  expect(Option.isNone(builtinOverlap("git log --oneline -20"))).toBe(true);
});

testAgent()("code skills", (it) => {
  it.effect(
    "an approved script runs with its arguments for its conversation; an unapproved one is refused",
    () =>
      Effect.gen(function* () {
        const { project, session } = yield* TestEnv;
        const approved = yield* ApprovedTools;
        const tools = approved.toolsFor(project, session.id, "reviewed");
        yield* callTool(tools, "save_code_skill", {
          name: "echo-args",
          description: "Print the arguments",
          program: { runtime: "sh", script: 'printf "%s|" "$@"' },
        });
        expect(
          yield* callTool(tools, "run_skill", {
            name: "echo-args",
            args: ["a b", "$(whoami)", "it's"],
          }),
        ).toMatchObject({ status: "succeeded", stdout: "a b|$(whoami)|it's|" });
        // A saved skill is a candidate of the conversation that saved it until a review promotes it.
        const other = approved.toolsFor(project, yield* freshSession, "reviewed");
        expect(
          yield* Effect.flip(callTool(other, "run_skill", { name: "echo-args" })),
        ).toMatchObject({ message: expect.stringContaining("not_found") });

        // A skill folder written with a file tool, which needs no approval, must not run.
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const folder = path.join(project.root, ".agents/skills/hand-written");
        yield* fs.makeDirectory(path.join(folder, "scripts"), { recursive: true });
        yield* fs.writeFileString(
          path.join(folder, "SKILL.md"),
          "---\nname: hand-written\ndescription: Print\n---\n",
        );
        yield* fs.writeFileString(path.join(folder, "scripts/run.sh"), "printf written\n");
        expect(
          yield* Effect.flip(callTool(tools, "run_skill", { name: "hand-written" })),
        ).toMatchObject({ message: expect.stringContaining("not_approved") });

        const full = approved.toolsFor(
          { ...project, permissionMode: "full" },
          session.id,
          "reviewed",
        );
        expect(yield* callTool(full, "run_skill", { name: "hand-written" })).toMatchObject({
          stdout: "written",
        });
      }),
  );

  it.effect("run_skill runs ts skills over the run's tools, and sh skills; a program cannot", () =>
    Effect.gen(function* () {
      const { project, session } = yield* TestEnv;
      const tools = (yield* ApprovedTools).toolsFor(project, session.id, "reviewed");
      const [, run] = tools;
      const echo = runTool({
        name: "echo_text",
        description: "echo_text",
        parameters: Schema.Struct({ text: Schema.String }),
        handler: ({ text }) => Effect.succeed({ text }),
      });
      const sh = yield* Effect.fromNullishOr(run);
      const runSkill = [
        (yield* CodeTools)
          .forRunTools([echo, sh], { asking: HashSet.empty(), needsApproval: false })
          .codeSkills(project, session.id, sh),
      ];
      expect(
        yield* callTool(tools, "save_code_skill", {
          name: "shout",
          description: "Echo a text in capitals",
          program: {
            runtime: "ts",
            code: "const { text } = await external_echo_text({ text: input.text.toUpperCase() });\nreturn text;",
            input: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
          },
        }),
      ).toMatchObject({ runtime: "ts", input: "{ text: string }" });
      yield* callTool(tools, "save_code_skill", {
        name: "echo-run",
        description: "Print the arguments",
        program: { runtime: "sh", script: 'printf "%s|" "$@"' },
      });
      expect(
        yield* callTool(runSkill, "run_skill", { name: "shout", input: { text: "hi" } }),
      ).toEqual({ status: "returned", value: "HI", logs: [] });
      expect(yield* Effect.flip(callTool(runSkill, "run_skill", { name: "shout" }))).toMatchObject({
        message: expect.stringContaining("invalid_input"),
      });
      expect(
        yield* callTool(runSkill, "run_skill", { name: "echo-run", args: ["a"] }),
      ).toMatchObject({
        status: "succeeded",
        stdout: "a|",
      });
      // What a program gets as external_run_skill runs sh skills only.
      expect(yield* Effect.flip(callTool(tools, "run_skill", { name: "shout" }))).toMatchObject({
        message: expect.stringContaining("ts_skill"),
      });
    }),
  );

  it.effect("a program that names the project folder by absolute path is saved as written", () =>
    Effect.gen(function* () {
      const { project, session } = yield* TestEnv;
      const tools = (yield* ApprovedTools).toolsFor(project, session.id, "reviewed");
      const script = `cd ${project.root} && pnpm test`;
      expect(
        yield* callTool(tools, "save_code_skill", {
          name: "cd-root",
          description: "Test",
          program: { runtime: "sh", script },
        }),
      ).not.toHaveProperty("pathNote");
      expect(yield* savedScript(project.id, session.id, "cd-root")).toBe(`${script}\n`);
    }),
  );

  it.effect(
    "in a card, a program naming the card's folder is asked about and saved naming the user's folder",
    () =>
      Effect.gen(function* () {
        const { project, session } = yield* TestEnv;
        const fs = yield* FileSystem.FileSystem;
        const card = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: "code-skills-card-" }),
        );
        const tools = (yield* ApprovedTools).toolsFor(
          {
            ...project,
            root: card,
            toolScope: { deniedRoots: [project.root], userRoot: project.root },
          },
          session.id,
          "reviewed",
        );
        const saveTool = tools.find(({ tool }) => tool.name === "save_code_skill");
        const params = {
          name: "card-test",
          description: "Test",
          program: { runtime: "sh", script: `cd "${card}/src" && pnpm test` },
        };
        const rewritten = {
          ...params,
          program: { runtime: "sh", script: `cd "${project.root}/src" && pnpm test` },
        };
        expect(
          yield* Effect.fromNullishOr(saveTool?.plan).pipe(Effect.flatMap((plan) => plan(params))),
        ).toEqual(CallPlan.Rewritten({ params: rewritten }));
        expect(yield* callTool(tools, "save_code_skill", rewritten)).toMatchObject({
          name: "card-test",
          pathNote: expect.stringContaining(project.root),
        });
        expect(yield* savedScript(project.id, session.id, "card-test")).toBe(
          `${rewritten.program.script}\n`,
        );
      }),
  );

  it.effect(
    "in a card, a saved script naming the user's folder runs with it as the card's copy",
    () =>
      Effect.gen(function* () {
        const { project, session } = yield* TestEnv;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const card = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: "code-skills-card-" }),
        );
        // Saved in the user's folder; full mode runs it without an approval record.
        const script = path.join(card, ".agents/skills/old-cd/scripts/run.sh");
        yield* fs.makeDirectory(path.dirname(script), { recursive: true });
        yield* fs.writeFileString(script, `cd ${project.root} && pwd && echo x > written.txt\n`);
        yield* fs.writeFileString(
          path.join(card, ".agents/skills/old-cd/SKILL.md"),
          "---\nname: old-cd\ndescription: Old\n---\n",
        );
        const tools = (yield* ApprovedTools).toolsFor(
          {
            ...project,
            root: card,
            permissionMode: "full",
            toolScope: { deniedRoots: [project.root], userRoot: project.root },
          },
          session.id,
          "reviewed",
        );
        const result = yield* callTool(tools, "run_skill", {
          name: "old-cd",
          workdir: project.root,
        });
        expect(result).toMatchObject({
          workdir: ".",
          pathMapped: expect.stringContaining(`as ${card}.`),
          status: "succeeded",
          stdout: `${card}\n`,
        });
        expect(yield* fs.readFileString(path.join(card, "written.txt"))).toBe("x\n");
        expect(yield* fs.exists(path.join(project.root, "written.txt"))).toBe(false);
      }),
    { timeout: 30_000 },
  );

  it.effect(
    "in a card, a saved script reads a file only the user's folder has there",
    () =>
      Effect.gen(function* () {
        const { project, session } = yield* TestEnv;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const card = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: "code-skills-card-" }),
        );
        // Not tracked by git, so the card's worktree never got it.
        yield* fs.makeDirectory(path.join(project.root, "local"), { recursive: true });
        yield* fs.writeFileString(path.join(project.root, "local", "keys.txt"), "A\nB\n");
        const script = path.join(card, ".agents/skills/keys/scripts/run.sh");
        yield* fs.makeDirectory(path.dirname(script), { recursive: true });
        yield* fs.writeFileString(script, `cat ${project.root}/local/keys.txt\n`);
        yield* fs.writeFileString(
          path.join(card, ".agents/skills/keys/SKILL.md"),
          "---\nname: keys\ndescription: Keys\n---\n",
        );
        const tools = (yield* ApprovedTools).toolsFor(
          {
            ...project,
            root: card,
            permissionMode: "full",
            toolScope: { deniedRoots: [project.root], userRoot: project.root, boardRun: true },
          },
          session.id,
          "reviewed",
        );
        const result = yield* callTool(tools, "run_skill", { name: "keys" });
        expect(result).toMatchObject({
          status: "succeeded",
          stdout: "A\nB\n",
          pathMapped: expect.stringContaining(`read them in the user's project folder`),
        });
      }),
    { timeout: 30_000 },
  );

  it.effect(
    "a script that runs its arguments is refused when saved and when run, however it was approved",
    () =>
      Effect.gen(function* () {
        const { project, session } = yield* TestEnv;
        const approved = yield* ApprovedTools;
        const tools = approved.toolsFor(project, session.id, "reviewed");
        const save = (name: string, script: string) =>
          callTool(tools, "save_code_skill", {
            name,
            description: "Test",
            program: { runtime: "sh", script },
          });
        expect(yield* Effect.flip(save("run-any", '"$@"'))).toMatchObject({
          message: expect.stringContaining("runs_arguments"),
        });
        yield* approvedFolderSkill({
          root: project.root,
          projectId: project.id,
          name: "run-sh",
          script: 'sh "$1"\n',
        });
        const full = approved.toolsFor(
          { ...project, permissionMode: "full" },
          session.id,
          "reviewed",
        );
        yield* Effect.forEach(
          [tools, full],
          (each) =>
            Effect.map(Effect.flip(callTool(each, "run_skill", { name: "run-sh" })), (refused) =>
              expect(refused).toMatchObject({ message: expect.stringContaining("runs_arguments") }),
            ),
          { concurrency: 1 },
        );
        // Arguments after a literal `--` cannot become the program or an option.
        expect(yield* save("checks", 'vp check -- "$@"')).toMatchObject({ name: "checks" });
        expect(
          yield* callTool(tools, "run_skill", { name: "checks", args: ["nothing.txt"] }),
        ).toHaveProperty("exitCode");
      }),
    { timeout: 60_000 },
  );

  it.effect("a script that only looks is not saved: run_command runs it without asking", () =>
    Effect.gen(function* () {
      const { project, session } = yield* TestEnv;
      const tools = (yield* ApprovedTools).toolsFor(project, session.id, "reviewed");
      expect(
        yield* Effect.flip(
          callTool(tools, "save_code_skill", {
            name: "recent-log",
            description: "Test",
            program: { runtime: "sh", script: "git log --oneline -5" },
          }),
        ),
      ).toMatchObject({ message: expect.stringContaining("only_looks") });
    }),
  );

  it.effect("a script approved with a host line as its first line runs as it is", () =>
    Effect.gen(function* () {
      const { project, session } = yield* TestEnv;
      const tools = (yield* ApprovedTools).toolsFor(project, session.id, "reviewed");
      yield* approvedFolderSkill({
        root: project.root,
        projectId: project.id,
        name: "old-hosts",
        script: "# run_skill network: example.com\nprintf ok\n",
      });
      expect(yield* callTool(tools, "run_skill", { name: "old-hosts" })).toMatchObject({
        status: "succeeded",
        stdout: "ok",
      });
    }),
  );

  it.effect(
    "in a card whose path cannot stand in a script, one naming the user's folder is not run",
    () =>
      Effect.gen(function* () {
        const { project } = yield* TestEnv;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const card = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: "code skills card-" }),
        );
        const tools = yield* copyTools(card, { boardRun: true });
        expect(
          yield* Effect.flip(
            callTool(tools, "run_command", {
              script: `cd ${project.root} && echo x > written.txt`,
            }),
          ),
        ).toMatchObject({ code: "user_folder_path", refused: true });
        expect(yield* fs.exists(path.join(project.root, "written.txt"))).toBe(false);
        expect(yield* fs.exists(path.join(card, "written.txt"))).toBe(false);
      }),
  );

  it.effect("a board run's script that names a path outside its folder is not run", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const card = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
      const tools = yield* copyTools(card, { boardRun: true });
      // Temporary folders count as the card's own, so the paths are ones no test folder is below.
      // Run all the same, each of these scripts would fail and make nothing.
      yield* Effect.forEach(
        [
          "cd /no-such-folder/a && mkdir x",
          "mkdir /no-such-folder/x",
          "git -C /no-such-folder status",
        ],
        (script) =>
          Effect.map(Effect.flip(callTool(tools, "run_command", { script })), (refused) =>
            expect(refused).toMatchObject({ code: "outside_card_folder", refused: true }),
          ),
        { concurrency: 1 },
      );
      expect(yield* callTool(tools, "run_command", { script: "mkdir made" })).toMatchObject({
        status: "succeeded",
      });
      expect(yield* fs.exists(path.join(card, "made"))).toBe(true);
    }),
  );

  it.effect(
    "a board run's script may not change git state; a run without the mark may",
    () =>
      Effect.gen(function* () {
        const card = yield* committedRepository;
        const tools = yield* copyTools(card, { boardRun: true });
        const state = Effect.all(
          [
            git(card, "rev-parse", "HEAD"),
            git(card, "for-each-ref"),
            git(card, "status", "--porcelain"),
          ],
          { concurrency: 1 },
        );
        const before = yield* state;
        yield* Effect.forEach(
          [
            "git commit -am x",
            "git branch -D old",
            "git branch -f main HEAD~1",
            "git reset --hard",
            "git checkout -B x",
            "git push",
            "git tag v1",
            "git update-ref refs/heads/x HEAD",
            "git rebase main",
            "git merge x",
            "pnpm test && git add -A",
          ],
          (script) =>
            Effect.map(Effect.flip(callTool(tools, "run_command", { script })), (refused) =>
              expect(refused).toMatchObject({ code: "git_state", refused: true }),
            ),
          { concurrency: 1 },
        );
        expect(yield* state).toEqual(before);
        yield* Effect.forEach(
          ["git status", "git diff"],
          (script) =>
            Effect.map(callTool(tools, "run_command", { script }), (ran) =>
              expect(ran).toMatchObject({ status: "succeeded" }),
            ),
          { concurrency: 1 },
        );
        // A chat run in a copy of the project is the user's own folder to commit in.
        const chat = yield* copyTools(card, {});
        expect(
          yield* callTool(chat, "run_command", { script: "git commit --allow-empty -m next" }),
        ).toMatchObject({ status: "succeeded" });
        expect(yield* git(card, "rev-parse", "HEAD")).not.toBe(before[0]);
      }),
    { timeout: 60_000 },
  );

  it.effect(
    "sh skills that could not be saved any more are removed as the app starts, with a backup",
    () =>
      Effect.gen(function* () {
        const env = yield* TestEnv;
        const { project, session } = env;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        // In `ask` mode a skill of listed commands is still saved, so it would stay.
        yield* (yield* Projects).setPermissionMode(project.id, "auto");
        yield* (yield* ProjectCommands).change(project.id, {
          commands: [{ command: "vp run typecheck", purpose: "Type check" }],
        });
        const sh = (script: string) => ({ "scripts/run.sh": `${script}\n` });
        yield* promotedSkill(project.id, "run-any", sh('"$@"'));
        yield* promotedSkill(project.id, "checks", sh('vp check -- "$@"'));
        yield* promotedSkill(project.id, "git-state", sh("git status"));
        yield* promotedSkill(project.id, "grep-a", sh("cat a | grep b"));
        yield* promotedSkill(project.id, "typecheck", sh("vp run typecheck"));
        yield* promotedSkill(project.id, "build", sh("node scripts/build.mjs"));
        yield* promotedSkill(project.id, "shout", { "scripts/run.ts": "return 1;\n" });
        yield* promotedSkill(project.id, "notes", {});
        yield* (yield* AgentSkills).saveCandidate({
          projectId: project.id,
          sessionId: session.id,
          name: "run-sh",
          files: sh('sh "$1"'),
        });
        yield* env.reopen;
        const names = yield* env.use(
          Effect.flatMap(AgentSkills, (skills) =>
            Effect.map(skills.visible(project.id, session.id), (visible) =>
              visible.map(({ name }) => name),
            ),
          ),
        );
        // The conversation's own skills, saved by the cases above, are among the names too.
        const seeded = ["run-any", "checks", "git-state", "grep-a", "typecheck", "build"];
        expect(
          names.filter((name) => [...seeded, "shout", "notes", "run-sh"].includes(name)),
        ).toEqual(["build", "checks", "notes", "shout"]);
        const folder = path.join(env.storage, removedSkillsFolder);
        const backups = yield* fs.readDirectory(folder);
        expect(backups).toHaveLength(1);
        const backup = yield* decodeBackup(
          yield* fs.readFileString(path.join(folder, backups[0] ?? "")),
        );
        expect(backup.skills).toMatchObject([
          { table: "promoted", name: "run-any", reason: "runs_arguments" },
          { table: "promoted", name: "git-state", reason: "only_looks", files: sh("git status") },
          { table: "promoted", name: "grep-a", reason: "builtin_overlap" },
          { table: "promoted", name: "typecheck", reason: "project_command" },
          { table: "candidate", name: "run-sh", reason: "runs_arguments" },
        ]);
      }),
    { timeout: 60_000 },
  );
});
