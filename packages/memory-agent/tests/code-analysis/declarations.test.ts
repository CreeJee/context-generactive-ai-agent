import * as NodeServices from "@effect/platform-node/NodeServices";
import { layer } from "@effect/vitest";
import { Effect, FileSystem, Path } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { expect } from "vite-plus/test";
import {
  changedSourceFiles,
  extractDeclarations,
  withoutSourceMap,
} from "../../src/code-analysis/declarations.ts";

const git = (cwd: string, ...args: ReadonlyArray<string>) =>
  ChildProcessSpawner.ChildProcessSpawner.use((spawner) =>
    spawner.string(ChildProcess.make("git", args, { cwd })),
  );

const changed = {
  "src/api.ts": [
    "/** Adds two numbers. */",
    "export function add(a: number, b: number): number {",
    '  const secret = "BODY_SECRET_TEXT";',
    "  return a + b + secret.length;",
    "}",
    "export const limit: number = 4242;",
    "export class Box {",
    '  label: string = "INIT_SECRET_LITERAL";',
    "  open(): void { console.log('METHOD_SECRET'); }",
    '  accessor tag: string = "ACCESSOR_SECRET";',
    '  static { console.log("STATIC_BLOCK_SECRET"); }',
    '  constructor(public name: string = "CTOR_DEFAULT_SECRET") {}',
    "}",
    'export const greet = (who: string = "ARROW_DEFAULT_SECRET"): string => who;',
    'export default { value: "DEFAULT_EXPORT_SECRET" };',
    "",
  ].join("\n"),
  "src/api.test.ts": "export const t = 1;\n",
  "tests/helper.ts": "export const h = 1;\n",
  "src/types.d.ts": "export type T = 1;\n",
  "README.md": "x\n",
};

/** A repository with `main`, and `HEAD` on a branch that adds `changed`. */
const fixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped();
  const run = (...args: ReadonlyArray<string>) => git(root, ...args);
  const commit = (message: string) =>
    Effect.andThen(run("add", "-A"), () =>
      run("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", message),
    );
  yield* run("init", "-q", "-b", "main");
  yield* fs.writeFileString(path.join(root, "base.ts"), "export const base = 1;\n");
  yield* commit("init");
  yield* run("switch", "-q", "-c", "goal");
  yield* Effect.forEach(
    Object.entries(changed),
    ([file, text]) =>
      Effect.andThen(
        fs.makeDirectory(path.dirname(path.join(root, file)), { recursive: true }),
        () => fs.writeFileString(path.join(root, file), text),
      ),
    { concurrency: 1 },
  );
  yield* commit("change");
  return root;
});

layer(NodeServices.layer)("declarations", (it) => {
  it.effect("lists changed non-test sources only", () =>
    Effect.gen(function* () {
      const root = yield* fixture;
      expect(yield* changedSourceFiles(root, "main")).toEqual(["src/api.ts"]);
    }).pipe(Effect.scoped),
  );

  it.effect("tells a changed file's added exports from the ones it had", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fixture;
      yield* fs.writeFileString(
        path.join(root, "base.ts"),
        "export const base = 2;\nexport const added = 1;\n",
      );
      yield* git(root, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qam", "again");
      const results = yield* extractDeclarations(root, "main");
      expect(results.find(({ path }) => path === "base.ts")).toMatchObject({
        exports: ["base", "added"],
        addedExports: ["added"],
      });
    }).pipe(Effect.scoped),
  );

  it.effect("reads a file that moved and changed or was a test, not one that only moved", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fixture;
      const body = "// The same line, so git takes the files for one that moved.\n".repeat(8);
      const commit = (message: string) =>
        git(root, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qam", message);
      yield* git(root, "switch", "-q", "main");
      yield* fs.writeFileString(path.join(root, "a.ts"), `${body}export const a = 1;\n`);
      yield* fs.writeFileString(path.join(root, "b.ts"), `${body}export const b = 1;\n`);
      yield* fs.writeFileString(path.join(root, "c.test.ts"), `${body}export const c = 1;\n`);
      yield* git(root, "add", "-A");
      yield* commit("files to move");
      yield* git(root, "switch", "-q", "-C", "goal");
      yield* git(root, "mv", "a.ts", "moved-a.ts");
      yield* git(root, "mv", "b.ts", "moved-b.ts");
      yield* git(root, "mv", "c.test.ts", "c.ts");
      yield* fs.writeFileString(
        path.join(root, "moved-b.ts"),
        `${body}export const b = 1;\nexport const added = 1;\n`,
      );
      yield* commit("move");
      expect(yield* extractDeclarations(root, "main")).toMatchObject([
        { path: "c.ts", exports: ["c"], addedExports: ["c"] },
        { path: "moved-b.ts", exports: ["b", "added"], addedExports: ["added"] },
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect("falls back to oxc without leaking bodies or initializers", () =>
    Effect.gen(function* () {
      const root = yield* fixture;
      const [result] = yield* extractDeclarations(root, "main");
      expect(result?.path).toBe("src/api.ts");
      expect(result?.exports).toEqual(["add", "limit", "Box", "greet", "default"]);
      const text = result?.declaration ?? "";
      expect(text).toContain("/** Adds two numbers. */");
      expect(text).toContain("export function add(a: number, b: number): number");
      expect(text).toContain("export const limit: number");
      expect(text).toContain("label: string");
      for (const leak of [
        "BODY_SECRET_TEXT",
        "4242",
        "INIT_SECRET_LITERAL",
        "METHOD_SECRET",
        "ACCESSOR_SECRET",
        "STATIC_BLOCK_SECRET",
        "CTOR_DEFAULT_SECRET",
        "ARROW_DEFAULT_SECRET",
        "DEFAULT_EXPORT_SECRET",
      ]) {
        expect(text).not.toContain(leak);
      }
    }).pipe(Effect.scoped),
  );

  it.effect("uses the checkout's tsc when it has a tsconfig", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fixture;
      yield* fs.writeFileString(
        path.join(root, "tsconfig.json"),
        '{"compilerOptions":{"declarationMap":true,"strict":true},"include":["src"]}',
      );
      yield* fs.makeDirectory(path.join(root, "node_modules/.bin"), { recursive: true });
      yield* fs.symlink(
        path.resolve("node_modules/.bin/tsc"),
        path.join(root, "node_modules/.bin/tsc"),
      );
      const [result] = yield* extractDeclarations(root, "main");
      const text = result?.declaration ?? "";
      expect(text).toContain("export declare function add(a: number, b: number): number;");
      expect(text).not.toContain("sourceMappingURL");
      expect(text).not.toContain("BODY_SECRET_TEXT");
    }).pipe(Effect.scoped),
  );

  it.effect("uses a sub-package tsc and never mismatches a same-named nested file", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped();
      const write = (file: string, text: string) =>
        Effect.andThen(
          fs.makeDirectory(path.dirname(path.join(root, file)), { recursive: true }),
          () => fs.writeFileString(path.join(root, file), text),
        );
      yield* git(root, "init", "-q", "-b", "main");
      yield* write("base.ts", "export const base = 1;\n");
      yield* git(root, "add", "-A");
      yield* git(root, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "init");
      yield* git(root, "switch", "-q", "-c", "goal");
      yield* write(
        "packages/pkg/tsconfig.json",
        '{"compilerOptions":{"strict":true},"include":["src/api.ts"]}',
      );
      yield* write(
        "packages/pkg/src/api.ts",
        "export function top(a: number): number { return a; }\n",
      );
      yield* write(
        "packages/pkg/src/sub/api.ts",
        [
          "/** Local shape. */",
          "interface Shape { readonly side: number }",
          "type Area = number;",
          'const hidden = "LOCAL_VALUE_SECRET";',
          "export function area(shape: Shape): Area { return shape.side * hidden.length; }",
          "",
        ].join("\n"),
      );
      yield* git(root, "add", "-A");
      yield* git(root, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "change");
      yield* fs.makeDirectory(path.join(root, "packages/pkg/node_modules/.bin"), {
        recursive: true,
      });
      yield* fs.symlink(
        path.resolve("node_modules/.bin/tsc"),
        path.join(root, "packages/pkg/node_modules/.bin/tsc"),
      );
      const results = yield* extractDeclarations(root, "main");
      const byPath = (file: string) =>
        results.find((result) => result.path === file)?.declaration ?? "";
      expect(byPath("packages/pkg/src/api.ts")).toContain(
        "export declare function top(a: number): number;",
      );
      const nested = byPath("packages/pkg/src/sub/api.ts");
      expect(nested).not.toContain("top");
      expect(nested).toContain("/** Local shape. */");
      expect(nested).toContain("interface Shape");
      expect(nested).toContain("type Area = number;");
      expect(nested).not.toContain("LOCAL_VALUE_SECRET");
      expect(nested).not.toContain("shape.side *");
    }).pipe(Effect.scoped),
  );

  it("drops sourceMappingURL lines from tsc output", () => {
    expect(withoutSourceMap("export declare const a: 1;\n//# sourceMappingURL=a.d.ts.map\n")).toBe(
      "export declare const a: 1;\n",
    );
  });
});
