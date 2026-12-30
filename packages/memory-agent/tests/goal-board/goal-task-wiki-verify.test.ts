import { Effect, FileSystem, Path, Schema } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { expect } from "vite-plus/test";
import type { StoredMessage } from "../../src/chat-store/schema.ts";
import { VerificationResult, GoalTaskVerifier } from "../../src/goal-board/goal-task-agent.ts";
import { Projects } from "../../src/projects/projects.ts";
import { Sessions } from "../../src/sessions/sessions.ts";
import { Wiki } from "../../src/wiki/wiki.ts";
import { selectTestModel } from "../support/provider.ts";
import { sqlExec } from "../support/sql.ts";
import { TestEnv, testAgent } from "../support/test-env.ts";

const goalTask = {
  id: "c1",
  title: "Add the cart",
  description: "Add the cart module",
  dependsOn: [],
  acceptanceCriteria: ["The cart exists"],
  ruleRefs: [],
  expectedResults: [],
  status: "verify",
  evidence: [],
} as const;

const git = (cwd: string, ...args: ReadonlyArray<string>) =>
  ChildProcessSpawner.ChildProcessSpawner.use((spawner) =>
    spawner.string(ChildProcess.make("git", args, { cwd })),
  );

/** A project whose Goal `goalInstanceId` has an Overlay term order that forbids "purchase". */
const setup = (goalInstanceId: string) =>
  Effect.gen(function* () {
    const env = yield* TestEnv;
    const fs = yield* FileSystem.FileSystem;
    const project = yield* (yield* Projects).add(
      yield* fs.makeTempDirectory({ directory: env.base }),
    );
    yield* selectTestModel();
    const session = (yield* (yield* Sessions).create(project.id)).id;
    yield* (yield* Wiki).overlay.saveVocabularyEntry(project.id, goalInstanceId, {
      koreanName: "주문",
      englishName: "order",
      meaning: "a purchase",
      forbiddenSynonyms: ["purchase"],
      provenance: { source: "user", quote: "said so" },
    });
    return { env, fs, project, session };
  });

const systemOfVerifier = (
  invocations: NonNullable<TestEnv["Service"]["provider"]>["invocations"],
  session: string,
) => (invocations.findLast(({ run }) => run.threadId !== session)?.system ?? []).join("\n");

const contentText = (content: StoredMessage["content"]) =>
  Schema.is(Schema.String)(content)
    ? content
    : (content ?? []).flatMap((part) => (part.type === "text" ? [part.content] : [])).join("");

const userMessageOfVerifier = (
  invocations: NonNullable<TestEnv["Service"]["provider"]>["invocations"],
  session: string,
) =>
  contentText(
    invocations
      .findLast(({ run }) => run.threadId !== session)
      ?.history.find((message) => message.role === "user")?.content ?? "",
  );

testAgent({ testProvider: {} })("Goal task verifier wiki", (it) => {
  it.effect(
    "a changed file exporting a forbidden synonym fails the Goal task without a verifier",
    () =>
      Effect.gen(function* () {
        const { env, fs, project, session } = yield* setup("g1");
        const path = yield* Path.Path;
        const root = project.root;
        yield* fs.writeFileString(path.join(root, "base.ts"), "export const a = 1;\n");
        yield* git(root, "init", "-q", "-b", "ctx/goal/g1");
        yield* git(root, "add", "-A");
        yield* git(root, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "i");
        yield* fs.makeDirectory(path.join(root, "src"));
        yield* fs.writeFileString(
          path.join(root, "src/cart.ts"),
          "export const purchaseTotal = 1;\n",
        );
        const before = env.provider!.invocations.length;
        const verdict = yield* (yield* GoalTaskVerifier).verify({
          sessionId: session,
          projectId: project.id,
          goalInstanceId: "g1",
          goalTask,
          worktree: { toolRoot: root, deniedRoots: [] },
          report: "Done.",
        });
        expect(env.provider!.invocations.length).toBe(before);
        expect(VerificationResult.$is("Failed")(verdict)).toBe(true);
        const failure = VerificationResult.$is("Failed")(verdict) ? verdict.failure : undefined;
        expect(failure?._tag).toBe("Rejected");
        const note = failure?._tag === "Rejected" ? failure.note : "";
        expect(note).toContain("src/cart.ts");
        expect(note).toContain("purchaseTotal");
        expect(note).toContain("order");
      }),
  );

  it.effect("the verifier reads the vocabulary of the conversation's Goal", () =>
    Effect.gen(function* () {
      const { env, project, session } = yield* setup("g1");
      const verify = (goalInstanceId: string) =>
        Effect.flatMap(Effect.service(GoalTaskVerifier), (verifier) =>
          verifier.verify({
            sessionId: session,
            projectId: project.id,
            goalInstanceId,
            goalTask,
            worktree: { toolRoot: project.root, deniedRoots: [] },
            report: "Done.",
          }),
        );
      yield* verify("g1");
      expect(systemOfVerifier(env.provider!.invocations, session)).not.toContain("주문");
      yield* sqlExec(
        `INSERT INTO goal_identities (session_id, goal_instance_id, created_at)
         VALUES ('${session}', 'g1', 'now')`,
      );
      yield* verify("g1");
      expect(systemOfVerifier(env.provider!.invocations, session)).toContain(
        "- 주문 (in English and in code: order; never: purchase): ",
      );
      expect(userMessageOfVerifier(env.provider!.invocations, session)).not.toContain(
        "Changed files against Goal branch:",
      );
    }),
  );

  it.effect("the verifier receives changed files, boundary check, and bounded diff", () =>
    Effect.gen(function* () {
      const { env, fs, project, session } = yield* setup("g1");
      const path = yield* Path.Path;
      const root = project.root;
      yield* fs.writeFileString(path.join(root, "base.ts"), "export const a = 1;\n");
      yield* git(root, "init", "-q", "-b", "ctx/goal/g1");
      yield* git(root, "add", "-A");
      yield* git(root, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "i");
      yield* fs.writeFileString(path.join(root, "base.ts"), "export const a = 2;\n");
      yield* fs.makeDirectory(path.join(root, "src"));
      yield* fs.writeFileString(path.join(root, "src/cart.ts"), "export const orderTotal = 1;\n");
      yield* fs.writeFileString(path.join(root, "outside.txt"), "outside-note\n");
      yield* fs.writeFileString(path.join(root, "pnpm-lock.yaml"), "LOCKFILE_SENTINEL_BODY\n");
      yield* (yield* GoalTaskVerifier).verify({
        sessionId: session,
        projectId: project.id,
        goalInstanceId: "g1",
        goalTask: { ...goalTask, boundaries: ["base.ts", "src/"] },
        worktree: { toolRoot: root, deniedRoots: [] },
        report: "Done.",
      });
      const prompt = userMessageOfVerifier(env.provider!.invocations, session);
      expect(prompt).toContain("Changed files against Goal branch:");
      expect(prompt).toContain("- M base.ts");
      expect(prompt).toContain("- A src/cart.ts");
      expect(prompt).toContain("- A outside.txt");
      expect(prompt).toContain("- A pnpm-lock.yaml");
      expect(prompt).toContain(
        "Changed files outside Expected files:\n- outside.txt\n- pnpm-lock.yaml",
      );
      expect(prompt).not.toContain("Changed files outside Expected files:\n- src/cart.ts");
      expect(prompt).toContain("Lockfile patches omitted: pnpm-lock.yaml");
      expect(prompt).not.toContain("LOCKFILE_SENTINEL_BODY");
      expect(prompt).toContain("Diff against Goal branch:");
      expect(prompt).toContain("-export const a = 1;");
      expect(prompt).toContain("+export const a = 2;");
      expect(prompt).toContain("+export const orderTotal = 1;");
    }),
  );

  it.effect("names Korean files as they are, and checks their exports", () =>
    Effect.gen(function* () {
      const { env, fs, project, session } = yield* setup("g1");
      const path = yield* Path.Path;
      const root = project.root;
      yield* fs.writeFileString(path.join(root, "결정.md"), "처음\n");
      yield* git(root, "init", "-q", "-b", "ctx/goal/g1");
      yield* git(root, "add", "-A");
      yield* git(root, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "i");
      yield* fs.writeFileString(path.join(root, "결정.md"), "바꿈\n");
      yield* fs.writeFileString(path.join(root, "새 문서.md"), "본문\n");
      const verify = (yield* GoalTaskVerifier).verify({
        sessionId: session,
        projectId: project.id,
        goalInstanceId: "g1",
        goalTask: { ...goalTask, boundaries: ["결정.md"] },
        worktree: { toolRoot: root, deniedRoots: [] },
        report: "Done.",
      });
      yield* verify;
      const prompt = userMessageOfVerifier(env.provider!.invocations, session);
      expect(prompt).toContain("- M 결정.md\n- A 새 문서.md");
      expect(prompt).toContain("Changed files outside Expected files:\n- 새 문서.md");
      expect(prompt).toContain("+바꿈");
      expect(prompt).toContain("+본문");

      yield* fs.writeFileString(path.join(root, "주문.ts"), "export const purchaseTotal = 1;\n");
      const verdict = yield* verify;
      expect(verdict).toMatchObject({
        failure: { _tag: "Rejected", note: expect.stringContaining("주문.ts: purchaseTotal") },
      });
    }),
  );

  it.effect("counts the changed files past the first 200 instead of naming them", () =>
    Effect.gen(function* () {
      const { env, fs, project, session } = yield* setup("g1");
      const path = yield* Path.Path;
      const root = project.root;
      yield* git(root, "init", "-q", "-b", "ctx/goal/g1");
      yield* git(root, "add", "-A");
      yield* git(
        root,
        "-c",
        "user.name=t",
        "-c",
        "user.email=t@t",
        "commit",
        "-q",
        "--allow-empty",
        "-m",
        "i",
      );
      yield* Effect.forEach(
        Array.from({ length: 230 }, (_, i) => `made-${String(i).padStart(3, "0")}.txt`),
        (file) => fs.writeFileString(path.join(root, file), ""),
        { discard: true, concurrency: 16 },
      );
      yield* (yield* GoalTaskVerifier).verify({
        sessionId: session,
        projectId: project.id,
        goalInstanceId: "g1",
        goalTask,
        worktree: { toolRoot: root, deniedRoots: [] },
        report: "Done.",
      });
      const prompt = userMessageOfVerifier(env.provider!.invocations, session);
      expect(prompt).toContain("- A made-199.txt\n- ... and 30 more");
      expect(prompt).not.toContain("- A made-200.txt");
    }),
  );

  it.effect(
    "tells the verifier nothing about changes for a Goal task already on the Goal branch",
    () =>
      Effect.gen(function* () {
        const { env, fs, project, session } = yield* setup("g1");
        const root = project.root;
        yield* fs.writeFileString(`${root}/base.ts`, "export const a = 1;\n");
        yield* git(root, "init", "-q", "-b", "ctx/goal/g1");
        yield* git(root, "add", "-A");
        yield* git(root, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "i");
        yield* (yield* GoalTaskVerifier).verify({
          sessionId: session,
          projectId: project.id,
          goalInstanceId: "g1",
          goalTask,
          worktree: { toolRoot: root, deniedRoots: [] },
          report: "The Goal branch took in main.",
          onGoalBranch: true,
        });
        const prompt = userMessageOfVerifier(env.provider!.invocations, session);
        expect(prompt).toContain("The Goal branch took in main.");
        expect(prompt).not.toContain("Changes against Goal branch");
      }),
  );

  it.effect("truncates oversized diffs cleanly in the verifier prompt", () =>
    Effect.gen(function* () {
      const { env, fs, project, session } = yield* setup("g1");
      const path = yield* Path.Path;
      const root = project.root;
      yield* fs.writeFileString(path.join(root, "big.txt"), "start\n");
      yield* git(root, "init", "-q", "-b", "ctx/goal/g1");
      yield* git(root, "add", "-A");
      yield* git(root, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "i");
      const large = Array.from(
        { length: 1_500 },
        (_, i) => `line-${i}-abcdefghijklmnopqrstuvwxyz`,
      ).join("\n");
      yield* fs.writeFileString(path.join(root, "big.txt"), `${large}\n`);
      yield* (yield* GoalTaskVerifier).verify({
        sessionId: session,
        projectId: project.id,
        goalInstanceId: "g1",
        goalTask,
        worktree: { toolRoot: root, deniedRoots: [] },
        report: "Done.",
      });
      const prompt = userMessageOfVerifier(env.provider!.invocations, session);
      expect(prompt).toContain("Diff against Goal branch:");
      expect(prompt).toContain("... (diff truncated; read remaining files directly)");
      expect(prompt.length).toBeLessThan(28_000);
    }),
  );
});
