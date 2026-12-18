import * as NodeServices from "@effect/platform-node/NodeServices";
import { layer } from "@effect/vitest";
import { Effect, FileSystem, Path } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { expect } from "vite-plus/test";
import { changedSourceFiles, extractDeclarations, withoutSourceMap } from "./declarations.ts";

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
  yield* Effect.forEach(Object.entries(changed), ([file, text]) =>
    Effect.andThen(fs.makeDirectory(path.dirname(path.join(root, file)), { recursive: true }), () =>
      fs.writeFileString(path.join(root, file), text),
    ),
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

  it("drops sourceMappingURL lines from tsc output", () => {
    expect(withoutSourceMap("export declare const a: 1;\n//# sourceMappingURL=a.d.ts.map\n")).toBe(
      "export declare const a: 1;\n",
    );
  });
});
