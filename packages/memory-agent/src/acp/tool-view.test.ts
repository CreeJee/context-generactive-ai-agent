import { describe, expect, it } from "@effect/vitest";
import { toolRawInput, toolTitle } from "./tool-view.ts";

describe("toolTitle", () => {
  it("keeps run_skill's title and adds the skill it runs", () => {
    expect(toolTitle("run_skill", '{"name":"test-failures","args":["src"]}')).toBe(
      "코드 스킬 실행 · test-failures",
    );
    expect(toolTitle("run_skill", "{")).toBe("코드 스킬 실행");
  });

  it("shows another call's path, or the tool's title without one", () => {
    expect(toolTitle("read_file", '{"path":"src/index.ts"}')).toBe("src/index.ts");
    expect(toolTitle("list_files", "{}")).toBe("파일 목록");
  });

  it("shows the first line of a script that says something", () => {
    expect(toolTitle("run_command", '{"script":"# checks\\n\\n  vp test\\nvp check"}')).toBe(
      "vp test",
    );
    expect(toolTitle("run_command", '{"script":"# nothing"}')).toBe("명령 실행");
  });
});

describe("toolRawInput", () => {
  it("gives a run_command call's whole script as its command, beside the other arguments", () => {
    expect(toolRawInput("run_command", '{"script":"vp test\\nvp check","workdir":"apps"}')).toEqual(
      {
        command: "vp test\nvp check",
        workdir: "apps",
      },
    );
    expect(toolRawInput("run_command", "{")).toBe("{");
    expect(toolRawInput("save_code_skill", '{"script":"ls"}')).toBe('{"script":"ls"}');
  });
});
