import * as NodeServices from "@effect/platform-node/NodeServices";
import { layer } from "@effect/vitest";
import { Effect, FileSystem, Option, Path } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { expect } from "vite-plus/test";
import { readCodeGraph } from "../../src/code-analysis/code-graph.ts";

const git = (cwd: string, ...args: ReadonlyArray<string>) =>
  ChildProcessSpawner.ChildProcessSpawner.use((spawner) =>
    spawner.string(ChildProcess.make("git", args, { cwd })),
  );

const files = {
  "package.json": JSON.stringify({ name: "root" }),
  "packages/lib/package.json": JSON.stringify({ name: "@ctx/lib" }),
  "packages/lib/src/index.ts":
    'export * from "./shapes.ts";\nexport type { Kind } from "./kind";\n',
  "packages/lib/src/shapes.ts": "export const circle = 1;\nexport interface Shape {}\n",
  "packages/lib/src/kind.ts": "export type Kind = string;\n",
  "app/main.ts": 'import { circle } from "@ctx/lib";\nimport "react";\nexport function main() {}\n',
  "app/main.test.ts": 'import { main } from "./main.ts";\n',
  "node_modules/dep/index.ts": "export const dep = 1;\n",
};

/** A repository with one commit on main, and a Goal branch that adds `app/extra.ts`. */
const fixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped();
  yield* Effect.forEach(
    Object.entries(files),
    ([file, text]) =>
      Effect.andThen(
        fs.makeDirectory(path.dirname(path.join(root, file)), { recursive: true }),
        () => fs.writeFileString(path.join(root, file), text),
      ),
    { concurrency: 1 },
  );
  const run = (...args: ReadonlyArray<string>) => git(root, ...args);
  yield* run("init", "-q", "-b", "main");
  yield* run("add", "-A", "-f");
  yield* run("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "init");
  yield* run("switch", "-q", "-c", "ctx/goal/g1");
  yield* fs.writeFileString(path.join(root, "app/extra.ts"), 'export { main } from "./main";\n');
  yield* run("add", "-A");
  yield* run("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "extra");
  yield* run("switch", "-q", "main");
  return root;
});

const byPath = (graph: Effect.Success<ReturnType<typeof readCodeGraph>>) => ({
  get: (file: string) => graph.modules.find((module) => module.path === file),
  has: (file: string) => graph.modules.some((module) => module.path === file),
  paths: graph.modules.map((module) => module.path),
});

layer(NodeServices.layer)((it) => {
  it.effect("reads the Goal HEAD only when the Goal branch exists", () =>
    Effect.gen(function* () {
      const root = yield* fixture;
      const goal = byPath(yield* readCodeGraph(root, Option.some("g1")));
      const missing = byPath(yield* readCodeGraph(root, Option.some("other")));
      expect(goal.get("app/extra.ts")?.reexports).toEqual(["app/main.ts"]);
      expect(missing.has("app/extra.ts")).toBe(false);
      expect(missing.has("app/main.ts")).toBe(true);
    }),
  );

  it.effect("resolves workspace imports and re-exports, kinds and exclusions", () =>
    Effect.gen(function* () {
      const root = yield* fixture;
      const graph = byPath(yield* readCodeGraph(root, Option.none()));
      expect(graph.get("app/main.ts")).toEqual({
        path: "app/main.ts",
        imports: ["packages/lib/src/index.ts"],
        reexports: [],
        exports: [{ name: "main", kind: "value" }],
        lines: 3,
      });
      expect(graph.get("packages/lib/src/index.ts")?.reexports).toEqual([
        "packages/lib/src/shapes.ts",
        "packages/lib/src/kind.ts",
      ]);
      expect(graph.get("packages/lib/src/index.ts")?.exports).toEqual([
        { name: "Kind", kind: "type" },
      ]);
      expect(graph.get("packages/lib/src/shapes.ts")?.exports).toEqual([
        { name: "circle", kind: "value" },
        { name: "Shape", kind: "type" },
      ]);
      expect(graph.has("app/main.test.ts")).toBe(false);
      expect(graph.paths.some((file) => file.startsWith("node_modules/"))).toBe(false);
      const withTests = byPath(yield* readCodeGraph(root, Option.none(), { excludeTests: false }));
      expect(withTests.get("app/main.test.ts")?.imports).toEqual(["app/main.ts"]);
    }),
  );
});
