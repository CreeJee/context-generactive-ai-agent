import { Effect, FileSystem, Path, Schema } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { expect } from "vite-plus/test";
import { CardVerdict, CardVerifier } from "../../src/kanban/card-agent.ts";
import { Projects } from "../../src/projects/projects.ts";
import { Sessions } from "../../src/sessions/sessions.ts";
import { Wiki } from "../../src/wiki/wiki.ts";
import { selectTestModel } from "../support/provider.ts";
import { TestEnv, testAgent } from "../support/test-env.ts";

const card = {
  id: "c1",
  title: "Add the cart",
  description: "Add the cart module",
  dependsOn: [],
  acceptanceCriteria: ["The cart exists"],
  ruleRefs: [],
  outcomes: [],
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
    yield* (yield* Wiki).putGlossaryEntry(project.id, goalInstanceId, {
      domainTerm: "주문",
      codeTerm: "order",
      meaning: "a purchase",
      forbiddenSynonyms: ["purchase"],
      provenance: { source: "user", quote: "said so" },
    });
    return { env, fs, project, session };
  });

const sentToVerifier = (
  invocations: NonNullable<TestEnv["Service"]["provider"]>["invocations"],
  session: string,
) =>
  (invocations.findLast(({ run }) => run.threadId !== session)?.history ?? [])
    .map(({ content }) => (Schema.is(Schema.String)(content) ? content : ""))
    .join("\n");

testAgent({ testProvider: {} })("card verifier wiki", (it) => {
  it.effect("a changed file exporting a forbidden synonym fails the card without a verifier", () =>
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
      const verdict = yield* (yield* CardVerifier).verify({
        sessionId: session,
        projectId: project.id,
        goalInstanceId: "g1",
        card,
        worktree: { toolRoot: root, deniedRoots: [] },
        report: "Done.",
      });
      expect(env.provider!.invocations.length).toBe(before);
      expect(CardVerdict.$is("Failed")(verdict)).toBe(true);
      const failure = CardVerdict.$is("Failed")(verdict) ? verdict.failure : undefined;
      expect(failure?._tag).toBe("Rejected");
      const note = failure?._tag === "Rejected" ? failure.note : "";
      expect(note).toContain("src/cart.ts");
      expect(note).toContain("purchaseTotal");
      expect(note).toContain("order");
    }),
  );

  it.effect("the verifier's message carries the wiki summary only when the view has one", () =>
    Effect.gen(function* () {
      const { env, project, session } = yield* setup("g1");
      const verify = (goalInstanceId: string) =>
        Effect.flatMap(Effect.service(CardVerifier), (verifier) =>
          verifier.verify({
            sessionId: session,
            projectId: project.id,
            goalInstanceId,
            card,
            worktree: { toolRoot: project.root, deniedRoots: [] },
            report: "Done.",
          }),
        );
      yield* verify("g1");
      const withWiki = sentToVerifier(env.provider!.invocations, session);
      expect(withWiki).toContain("Project wiki (read-only context");
      expect(withWiki).toContain("주문 <-> order");
      expect(withWiki).toContain("purchase");
      yield* verify("other");
      const without = sentToVerifier(env.provider!.invocations, session);
      expect(without).toContain("The card's agent reported");
      expect(without).not.toContain("Project wiki");
    }),
  );
});
