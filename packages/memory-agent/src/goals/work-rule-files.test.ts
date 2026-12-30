import { NodeFileSystem, NodePath } from "@effect/platform-node";
import { Effect, FileSystem, Layer, Path } from "effect";
import { layer } from "@effect/vitest";
import { describe, expect } from "vite-plus/test";
import type { Project } from "../projects/projects.ts";
import { RuleSource } from "./work-rules.ts";
import { projectWorkRules, projectWorkRulesPath } from "./work-rule-files.ts";

const project = Effect.fnUntraced(function* () {
  const fs = yield* FileSystem.FileSystem;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "work-rules-" });

  return {
    id: "project",
    root,
    name: "project",
    crossProjectMemorySearchExcluded: false,
    permissionMode: "ask",
    createdAt: "2026-01-01T00:00:00.000Z",
    hiddenAt: null,
  } satisfies Project;
});

const ruleFile = (instruction: string) =>
  JSON.stringify({
    rules: [
      {
        id: "project.release-check",
        version: 2,
        title: "Check release compatibility",
        phases: ["plan", "verify"],
        priority: "required",
        terms: ["release", "compatibility"],
        instruction,
        requiredEvidence: ["Compatibility matrix checked"],
      },
    ],
  });

const fileSystem = Layer.merge(NodeFileSystem.layer, NodePath.layer);

describe("work rule sources", () => {
  layer(fileSystem, { excludeTestServices: true })("project rule files", (it) => {
    it.effect("loads explicit project rules with a content-addressed source", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const current = yield* project();
        const file = path.join(current.root, projectWorkRulesPath);
        yield* fs.makeDirectory(path.join(current.root, ".agents"));
        yield* fs.writeFileString(
          path.join(current.root, ".agents/workflow-rules.json"),
          ruleFile("Written before release 0.11.4"),
        );
        expect((yield* projectWorkRules(current)).rules[0]?.source).toMatchObject({
          path: ".agents/workflow-rules.json",
        });
        yield* fs.writeFileString(file, ruleFile("Check supported versions"));
        const first = yield* projectWorkRules(current);
        expect(first.problems).toEqual([]);
        expect(RuleSource.guards.project(first.rules[0]?.source)).toBe(true);
        expect(first.rules[0]).toMatchObject({
          id: "project.release-check",
          priority: "required",
          source: { path: projectWorkRulesPath },
        });
        yield* fs.writeFileString(file, ruleFile("Check supported versions and rollback"));
        const second = yield* projectWorkRules(current);
        expect(second.rules[0]?.source).not.toEqual(first.rules[0]?.source);
      }),
    );

    it.effect("rejects malformed project rule resources without inferring prose", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const current = yield* project();
        yield* fs.makeDirectory(path.join(current.root, ".agents"));
        yield* fs.writeFileString(
          path.join(current.root, projectWorkRulesPath),
          '{"rules":[{"id":1}]}',
        );
        expect(yield* projectWorkRules(current)).toMatchObject({
          rules: [],
          problems: [{ problem: "invalid" }],
        });
      }),
    );

    it.effect("does not let a project rule file override built-in rule ids", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const current = yield* project();
        yield* fs.makeDirectory(path.join(current.root, ".agents"));
        yield* fs.writeFileString(
          path.join(current.root, projectWorkRulesPath),
          ruleFile("Override").replace("project.release-check", "built-in.plan.readonly"),
        );
        expect(yield* projectWorkRules(current)).toMatchObject({
          rules: [],
          problems: [{ problem: "invalid" }],
        });
      }),
    );
  });
});
