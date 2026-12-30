import { Effect, FileSystem, Match, Option, Path, Schedule } from "effect";
import { SqlClient } from "effect/sql";
import { expect } from "vite-plus/test";
import { Projects } from "../../src/projects/projects.ts";
import { ActiveProvider } from "../../src/providers/active-provider.ts";
import { Sessions } from "../../src/sessions/sessions.ts";
import { ProjectSkills } from "../../src/skills/project-skills.ts";
import { skillSelectionInstructions } from "../../src/skills/selection.ts";
import {
  Skills,
  builtinSkillsDirectory,
  maxDescriptionCharacters,
} from "../../src/skills/skills.ts";
import type { ScriptedResponder } from "../../src/testing/index.ts";
import { SkillTools } from "../../src/tools/skills.ts";
import { GoalStates } from "../../src/goals/goal-state.ts";
import { sendStatement, toolResults } from "../support/chat-client.ts";
import { selectTestModel } from "../support/provider.ts";
import { callTool } from "../support/run-tools.ts";
import { TestEnv, testAgent } from "../support/test-env.ts";

const writeSkill = Effect.fnUntraced(function* (
  root: string,
  folder: string,
  frontMatter: string,
  body: string = "Do it well.",
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = path.join(root, folder);
  yield* fs.makeDirectory(directory, { recursive: true });
  yield* fs.writeFileString(path.join(directory, "SKILL.md"), `---\n${frontMatter}\n---\n${body}`);
  return directory;
});

/** Project skills belong to the project, so tests sharing an agent each register their own. */
const freshProject = Effect.gen(function* () {
  const env = yield* TestEnv;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const project = yield* (yield* Projects).add(
    yield* fs.makeTempDirectory({ directory: env.base }),
  );
  return { project, skills: path.join(project.root, ".agents", "skills") };
});

const globalSkills = Effect.gen(function* () {
  const path = yield* Path.Path;
  return path.join((yield* TestEnv).home, ".agents", "skills");
});

testAgent()("linked skill files", (it) => {
  it.effect("rejects linked skill files while preserving ordinary hard-linked files", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { project, skills: root } = yield* freshProject;
      const outside = yield* writeSkill(project.root, "outside", "description: Shared rules.");
      const source = path.join(outside, "SKILL.md");
      yield* Effect.forEach(
        ["symbolic", "hard"],
        (name) => fs.makeDirectory(path.join(root, name), { recursive: true }),
        { discard: true, concurrency: 1 },
      );
      yield* fs.symlink(source, path.join(root, "symbolic", "SKILL.md"));
      yield* fs.link(source, path.join(root, "hard", "SKILL.md"));
      const skills = yield* Skills;
      expect((yield* skills.catalog(project)).skills.map((skill) => skill.name)).toEqual(["hard"]);
      expect(yield* skills.read(project, "symbolic")).toBeNull();
      expect(yield* skills.read(project, "hard")).toMatchObject({ body: "Do it well." });
    }),
  );

  it.effect("lists a skill changed or added since the last catalog", () =>
    Effect.gen(function* () {
      const { project, skills: root } = yield* freshProject;
      const catalog = Effect.map(
        Effect.flatMap(Skills, (skills) => skills.catalog(project)),
        (read) => read.skills.map((skill) => [skill.name, skill.description]),
      );
      yield* writeSkill(root, "review", "description: Old rules.");
      expect(yield* catalog).toEqual([["review", "Old rules."]]);
      // The same size, so only the file's times tell the change.
      yield* writeSkill(root, "review", "description: New rules.");
      yield* writeSkill(root, "deploy", "description: Deploy it.");
      expect(yield* catalog).toEqual([
        ["deploy", "Deploy it."],
        ["review", "New rules."],
      ]);
    }),
  );
});

// Global and built-in skills are shared by every project, so each catalog owns an agent.
testAgent()("global and project skills", (it) => {
  it.effect(
    "lists global and project skills; a project skill replaces a global one of the same name",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { project, base, session } = yield* TestEnv;
        const global = yield* globalSkills;
        const local = path.join(project.root, ".agents", "skills");
        yield* writeSkill(global, "review", "name: review\ndescription: Global review.");
        yield* writeSkill(global, "deploy", "description: Deploy the app.");
        yield* writeSkill(global, "broken", "name: broken");
        yield* writeSkill(
          local,
          "review",
          "name: review\ndescription: Project review.",
          "Project rules.",
        );
        yield* fs.writeFileString(path.join(local, "review", "checklist.md"), "- [ ] tests");
        // A linked folder could point anywhere, so it is not a skill.
        const outside = yield* writeSkill(
          path.join(base, "elsewhere"),
          "linked",
          "description: Linked.",
        );
        yield* fs.symlink(outside, path.join(global, "linked"));
        const catalog = yield* (yield* Skills).catalog(project);
        expect(catalog.skills.map((skill) => [skill.name, skill.scope, skill.description])).toEqual(
          [
            ["deploy", "global", "Deploy the app."],
            ["review", "project", "Project review."],
          ],
        );
        expect(catalog.problems).toEqual([
          { scope: "global", directory: path.join(global, "broken"), problem: "no_description" },
        ]);
        const tools = yield* (yield* SkillTools).toolsFor(project, session.id);
        // The instructions name no skill: find_skill reads the skills as they are at the call.
        expect(tools.instructions).not.toContain("review");
        const found = (query: string) => callTool(tools.tools, "find_skill", { query });
        const named = (name: string) => expect.objectContaining({ name });
        expect(yield* found("project review")).toMatchObject({
          skills: expect.arrayContaining([
            { name: "review", scope: "project", description: "Project review." },
          ]),
        });
        // A skill deleted or added after the run started is found as it is now.
        yield* fs.remove(path.join(global, "deploy"), { recursive: true });
        yield* writeSkill(global, "release", "description: Write the release notes.");
        const now = yield* found("deploy the app or write release notes");
        expect(now).toMatchObject({ skills: expect.arrayContaining([named("release")]) });
        expect(now).not.toMatchObject({ skills: expect.arrayContaining([named("deploy")]) });
        // The searches made the vectors their skills missed in the background and keep them:
        // deploy's, review's and release's. Until then a search says it compared words only; once
        // they are made it finds by meaning a skill sharing no word with the query.
        const vectors = Effect.map(
          (yield* SqlClient.SqlClient)<{
            readonly n: number;
          }>`SELECT count(*) AS n FROM skill_vectors`,
          ([row]) => row?.n,
        );
        yield* vectors.pipe(
          Effect.repeat({ until: (n) => n === 3, schedule: Schedule.spaced("20 millis") }),
          Effect.timeout("10 seconds"),
        );
        expect(yield* found("releasing")).toEqual({
          skills: [named("release"), named("review")],
        });
        expect(yield* vectors).toBe(3);
        // How to treat a skill comes with the skill read, not with the list.
        expect(yield* callTool(tools.tools, "read_skill", { name: "review" })).toMatchObject({
          scope: "project",
          directory: path.join(local, "review"),
          files: ["checklist.md"],
          instructions: "Project rules.",
          note: expect.stringMatching(/guidance, not permission.*with read_file\.$/),
        });
        expect(yield* callTool(tools.tools, "read_skill", { name: "linked" })).toEqual({
          error: "skill_not_found",
          name: "linked",
        });
      }),
  );
});

testAgent()("built-in skills", (it) => {
  it.effect(
    "built-in skills are listed, and the user's or the project's replace them by name",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { project, base } = yield* TestEnv;
        // The block's built-in directory; the agent reads it on every catalog.
        const builtin = path.join(base, "builtin-skills");
        yield* writeSkill(builtin, "draw", "name: draw\ndescription: App drawing.", "App rules.");
        yield* writeSkill(builtin, "tidy", "name: tidy\ndescription: App tidying.", "Tidy rules.");
        yield* fs.writeFileString(path.join(builtin, "tidy", "notes.md"), "not for the model");
        yield* writeSkill(yield* globalSkills, "draw", "name: draw\ndescription: My drawing.");
        const skills = yield* Skills;
        expect(
          (yield* skills.catalog(project)).skills.map((skill) => [
            skill.name,
            skill.scope,
            skill.description,
          ]),
        ).toEqual([
          ["draw", "global", "My drawing."],
          ["tidy", "builtin", "App tidying."],
        ]);
        // The executable unpacks built-in skills under the storage folder, which the file tools refuse,
        // so a built-in skill never points the model at files beside it.
        expect(yield* skills.read(project, "tidy")).toMatchObject({
          scope: "builtin",
          files: [],
          body: "Tidy rules.",
        });
      }),
  );
});

testAgent({ skillsBuiltin: await Effect.runPromise(builtinSkillsDirectory) })(
  "the skills this app ships",
  (it) => {
    it.effect("are readable and within limits", () =>
      Effect.gen(function* () {
        const catalog = yield* (yield* Skills).catalog((yield* TestEnv).project);
        expect(catalog.problems).toEqual([]);
        const shipped = catalog.skills.filter((skill) => skill.scope === "builtin");
        expect(shipped.map((skill) => skill.name)).toContain("draw");
        shipped.forEach((skill) => {
          expect(skill.description.length).toBeGreaterThan(0);
          expect(skill.description.length).toBeLessThanOrEqual(maxDescriptionCharacters);
        });
      }),
    );
  },
);

testAgent()("skills an editor turned off", (it) => {
  it.effect("a conversation leaves out the skills its editor turned off, whatever their case", () =>
    Effect.gen(function* () {
      const { project, skills: root } = yield* freshProject;
      yield* writeSkill(root, "review", "description: Review it.");
      yield* writeSkill(root, "deploy", "description: Deploy it.");
      const sessions = yield* Sessions;
      const session = yield* sessions.create(project.id);
      const other = yield* sessions.create(project.id);
      const skills = yield* ProjectSkills;
      const names = (sessionId?: string) =>
        Effect.map(skills.catalog(project, sessionId), ({ skills: listed }) =>
          listed.map((skill) => skill.name),
        );
      expect(yield* skills.setDisabled(session.id, ["Deploy", "gone", "Deploy"])).toEqual(
        Option.some(["Deploy", "gone"]),
      );
      expect(yield* names(session.id)).toEqual(["review"]);
      expect(yield* skills.read(project, session.id, "deploy")).toEqual(Option.none());
      // The settings page and the project's other conversations still have it.
      expect(yield* names()).toEqual(["deploy", "review"]);
      expect(yield* names(other.id)).toEqual(["deploy", "review"]);
      expect(yield* skills.setDisabled(session.id, [])).toEqual(Option.some([]));
      expect(yield* names(session.id)).toEqual(["deploy", "review"]);
      expect(yield* skills.setDisabled("no-such-session", ["deploy"])).toEqual(Option.none());
    }),
  );
});

// Global skills are shared by every project, so the catalog owns an agent.
testAgent()("skills of a folder no project is registered at", (it) => {
  it.effect("lists the shared skills and the folder's own", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const folder = yield* fs.makeTempDirectory({ directory: (yield* TestEnv).base });
      yield* writeSkill(
        path.join(folder, ".agents", "skills"),
        "notes",
        "description: Take notes.",
      );
      yield* writeSkill(yield* globalSkills, "deploy", "description: Deploy it.");
      const catalog = yield* (yield* ProjectSkills).folderCatalog(folder);
      expect(catalog.skills.map((skill) => [skill.name, skill.scope])).toEqual([
        ["deploy", "global"],
        ["notes", "project"],
      ]);
    }),
  );
});

/** Sends one user statement: its run's tool results, and the model's first invocation in it. */
const send = Effect.fnUntraced(function* (session: string, runId: string, text: string) {
  const { provider } = yield* TestEnv;
  const invocationIndex = provider?.invocations.length ?? 0;
  const events = yield* sendStatement(session, runId, text);
  return {
    results: toolResults(events),
    invocation: provider?.invocations[invocationIndex],
  };
});

testAgent({ testProvider: {} })("skills in a run", (it) => {
  it.effect.each(["chat", "goal"] as const)(
    "a %s run offers find_skill and read_skill, which find a skill saved after it started",
    (phase) =>
      Effect.gen(function* () {
        const { project, skills } = yield* freshProject;
        const session = (yield* (yield* Sessions).create(project.id)).id;
        yield* selectTestModel();
        yield* Match.value(phase).pipe(
          Match.when("chat", () => Effect.void),
          Match.when("goal", () =>
            Effect.gen(function* () {
              const goalStates = yield* GoalStates;
              yield* goalStates.writeGoal(session, {
                statement: "Greet the user using the available skill",
                expectedResults: [{ id: "O1", text: "Say hello in Korean" }],
                constraints: [],
                nonGoals: [],
                assumptions: [],
                openQuestions: [],
                status: "active",
              });
              yield* goalStates.move(session, "goal");
            }),
          ),
          Match.exhaustive,
        );
        const without = yield* send(session, `${session}:without`, "hello");
        // Offered before the project has a skill of its own: both read the skills at the call.
        expect(without.invocation?.toolNames).toEqual(
          expect.arrayContaining(["find_skill", "read_skill"]),
        );
        yield* writeSkill(
          skills,
          "greet",
          "name: greet\ndescription: Greet warmly.",
          "Say hello in Korean.",
        );
        const found = yield* send(session, `${session}:find`, 'call find_skill {"query":"greet"}');
        expect(found.invocation?.system.join("\n")).not.toContain("Greet warmly.");
        expect(found.results.join("\n")).toContain("Greet warmly.");
        // Nothing is added after the user's message: the model finds skills when it searches.
        expect(found.invocation?.history.at(-1)).not.toHaveProperty("modelNotice");
        const withSkill = yield* send(
          session,
          `${session}:with`,
          'call read_skill {"name":"greet"}',
        );
        expect(withSkill.results.join("\n")).toContain("Say hello in Korean.");
      }),
  );
});

/** The router's answers, in order, and the requests it was asked. */
const skillSelectionAnswers: string[] = [];
const skillSelectionPrompts: string[] = [];
const skillSelectionResponder: ScriptedResponder = (invocation) => {
  if (!invocation.system.join("\n").includes(skillSelectionInstructions))
    return { text: "Not a router call." };
  skillSelectionPrompts.push(JSON.stringify(invocation.history));
  return { text: skillSelectionAnswers.shift() ?? "no answer queued" };
};

testAgent({ testProvider: { responder: skillSelectionResponder } })(
  "skill selection model",
  (it) => {
    it.effect(
      "chooses find_skill's results among the search's when the user chose a model for it",
      () =>
        Effect.gen(function* () {
          const { project, skills } = yield* freshProject;
          const session = (yield* (yield* Sessions).create(project.id)).id;
          yield* writeSkill(skills, "release", "description: Write the release notes.");
          yield* writeSkill(skills, "deploy", "description: Deploy the app to production.");
          yield* writeSkill(skills, "review", "description: Review the release branch.");
          const tools = yield* (yield* SkillTools).toolsFor(project, session);
          const found = (query: string) => callTool(tools.tools, "find_skill", { query });
          const named = (name: string) => expect.objectContaining({ name });
          // Off until the user chooses a model: the search's own order, no model call.
          expect(yield* found("release notes")).toMatchObject({
            skills: expect.arrayContaining([named("release")]),
          });
          expect(skillSelectionPrompts).toEqual([]);
          const active = yield* ActiveProvider;
          yield* active.chooseFor("skillSelection", yield* selectTestModel());
          // The router keeps only candidates, in its order, and may choose none.
          skillSelectionAnswers.push('{"skills":["release","invented","release"]}');
          expect(yield* found("release notes")).toMatchObject({ skills: [named("release")] });
          expect(skillSelectionPrompts.at(-1)).toContain("Query: release notes");
          expect(skillSelectionPrompts.at(-1)).toContain("- deploy: Deploy the app to production.");
          skillSelectionAnswers.push('{"skills":[]}');
          expect(yield* found("bake bread")).toMatchObject({ skills: [] });
          // An unreadable answer gives the search's best, saying they may not fit.
          skillSelectionAnswers.push("I think release fits.");
          expect(yield* found("release notes")).toMatchObject({
            skills: expect.arrayContaining([named("release")]),
            note: expect.stringContaining("the skill selection model did not answer"),
          });
          // Cleared, it is off again.
          yield* active.chooseFor("skillSelection", null);
          expect(yield* active.chosenFor("skillSelection")).toBeNull();
          const asked = skillSelectionPrompts.length;
          yield* found("release notes");
          expect(skillSelectionPrompts).toHaveLength(asked);
        }),
    );
  },
);
