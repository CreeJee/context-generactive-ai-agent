import { NodeServices } from "@effect/platform-node";
import { expect, layer } from "@effect/vitest";
import { Effect, FileSystem, Path } from "effect";
import { basePrompts, builtInBasePrompt } from "./base-prompt.ts";

const temporaryPromptPlaces = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const projectRoot = yield* fs.makeTempDirectoryScoped({ prefix: "base-prompt-project-" });
  const storageFolder = yield* fs.makeTempDirectoryScoped({ prefix: "base-prompt-storage-" });
  yield* fs.makeDirectory(path.join(projectRoot, ".agents"));
  return {
    promptFilePlaces: { projectRoot, storageFolder },
    writeProjectFile: (name: string, text: string) =>
      fs.writeFileString(path.join(projectRoot, ".agents", name), text),
    writeGlobalFile: (name: string, text: string) =>
      fs.writeFileString(path.join(storageFolder, name), text),
  };
});

layer(NodeServices.layer)("basePrompts", (it) => {
  it.effect("replaces the built-in prompt with the user's, the project's file first", () =>
    Effect.gen(function* () {
      const { promptFilePlaces, writeGlobalFile, writeProjectFile } = yield* temporaryPromptPlaces;
      expect(yield* basePrompts(promptFilePlaces)).toEqual([builtInBasePrompt]);
      yield* writeGlobalFile("system-prompt.md", "GLOBAL\n");
      expect(yield* basePrompts(promptFilePlaces)).toEqual(["GLOBAL"]);
      yield* writeProjectFile("system-prompt.md", "PROJECT\n");
      expect(yield* basePrompts(promptFilePlaces)).toEqual(["PROJECT"]);
    }),
  );

  it.effect("adds every overlay and passes over a blank or unreadable file", () =>
    Effect.gen(function* () {
      const { promptFilePlaces, writeGlobalFile, writeProjectFile } = yield* temporaryPromptPlaces;
      yield* writeProjectFile("prompt-overlay.md", "PROJECT MORE");
      yield* writeGlobalFile("prompt-overlay.md", "GLOBAL MORE");
      yield* writeProjectFile("system-prompt.md", " \n");
      yield* writeGlobalFile("system-prompt.md", "\0");
      expect(yield* basePrompts(promptFilePlaces)).toEqual([
        builtInBasePrompt,
        "GLOBAL MORE",
        "PROJECT MORE",
      ]);
    }),
  );
});
