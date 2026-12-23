import { NodeServices } from "@effect/platform-node";
import { expect, layer } from "@effect/vitest";
import { Effect, FileSystem, Path } from "effect";
import { basePrompts, builtInBasePrompt } from "./base-prompt.ts";

const places = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const projectRoot = yield* fs.makeTempDirectoryScoped({ prefix: "base-prompt-project-" });
  const storageRoot = yield* fs.makeTempDirectoryScoped({ prefix: "base-prompt-storage-" });
  yield* fs.makeDirectory(path.join(projectRoot, ".agents"));
  return {
    where: { projectRoot, storageRoot },
    writeProject: (name: string, text: string) =>
      fs.writeFileString(path.join(projectRoot, ".agents", name), text),
    writeGlobal: (name: string, text: string) =>
      fs.writeFileString(path.join(storageRoot, name), text),
  };
});

layer(NodeServices.layer)("basePrompts", (it) => {
  it.effect("replaces the built-in prompt with the user's, the project's file first", () =>
    Effect.gen(function* () {
      const { where, writeGlobal, writeProject } = yield* places;
      expect(yield* basePrompts(where)).toEqual([builtInBasePrompt]);
      yield* writeGlobal("system-prompt.md", "GLOBAL\n");
      expect(yield* basePrompts(where)).toEqual(["GLOBAL"]);
      yield* writeProject("system-prompt.md", "PROJECT\n");
      expect(yield* basePrompts(where)).toEqual(["PROJECT"]);
    }),
  );

  it.effect("adds every overlay and passes over a blank or unreadable file", () =>
    Effect.gen(function* () {
      const { where, writeGlobal, writeProject } = yield* places;
      yield* writeProject("prompt-overlay.md", "PROJECT MORE");
      yield* writeGlobal("prompt-overlay.md", "GLOBAL MORE");
      yield* writeProject("system-prompt.md", " \n");
      yield* writeGlobal("system-prompt.md", "\0");
      expect(yield* basePrompts(where)).toEqual([builtInBasePrompt, "GLOBAL MORE", "PROJECT MORE"]);
    }),
  );
});
