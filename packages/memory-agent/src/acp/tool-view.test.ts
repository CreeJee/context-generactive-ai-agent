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

describe("the title of a tool that keeps its name", () => {
  it.each([
    ["find_memory", { query: "릴리스 절차" }, "메모리 검색 · 릴리스 절차"],
    // t3code adds the query itself.
    ["kagi_search", { query: "effect 4" }, "웹 검색"],
    ["list_files", { directory: "src", glob: "**/*.ts" }, "파일 목록 · src/**/*.ts"],
    ["read_web_page", { url: "https://example.com" }, "웹 페이지 읽기 · https://example.com"],
    ["run_code", { code: "\n  const a = 1;\nreturn a;" }, "코드 실행 · const a = 1;"],
    [
      "edit_memo",
      { add: [{ kind: "open", text: "첫 줄\n둘째 줄" }], remove: ["m1"] },
      "에이전트 진행 메모 편집 · 첫 줄 둘째 줄, -m1",
    ],
    [
      "edit_plan",
      { planVersion: 3, edits: [{ action: "edit", goalTaskId: "S7", patch: { title: "Store" } }] },
      "Goal 태스크 편집 · edit S7",
    ],
    [
      "edit_plan",
      {
        planVersion: 3,
        edits: [
          { action: "patch_items", goalTaskId: "S7", list: "acceptanceCriteria", add: ["Saved"] },
        ],
      },
      "Goal 태스크 편집 · patch_items S7",
    ],
    [
      "edit_plan",
      {
        planVersion: 3,
        risks: [],
        edits: [{ action: "edit", goalTaskId: "S7", patch: { title: "Store" } }],
      },
      "Plan 편집 · edit S7",
    ],
    ["edit_goal_board", { edit: { action: "split", goalTaskId: "s6" } }, "Plan 편집 · split s6"],
    [
      "edit_plan",
      { planVersion: 3, edits: [{ action: "remove", goalTaskId: "S7" }] },
      "Plan 편집 · remove S7",
    ],
    [
      "edit_goal_board",
      { edit: { action: "move", goalTaskId: "s6", from: "blocked", to: "ready" } },
      "Goal 태스크 상태 변경 · move s6",
    ],
    [
      "edit_domain_questions",
      { edit: { action: "add", question: { questionId: "q1", question: "언제 보내나요?" } } },
      "도메인 질문 편집 · add 언제 보내나요?",
    ],
    [
      "edit_wiki_overlay",
      { edit: { action: "save", kind: "adr", adr: { adrId: "adr-1" } } },
      "위키 편집 · save adr adr-1",
    ],
    ["read_deferred_tools", { toolNames: ["delete_file"] }, "도구 찾기 · delete_file"],
    ["mcp_codegraph__explore", { maxFiles: 5, query: "loop" }, "MCP codegraph · explore · loop"],
    ["read_goal_board", {}, "Goal 보드 읽기"],
  ])("%s says what the call is about", (name, args, title) => {
    expect(toolTitle(name, JSON.stringify(args))).toBe(title);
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
    expect(toolRawInput("run_code", '{"code":"return 1;"}')).toEqual({ command: "return 1;" });
  });

  it("gives any other call's arguments as an object", () => {
    expect(toolRawInput("edit_memo", '{"remove":["m1"]}')).toEqual({ remove: ["m1"] });
  });
});
