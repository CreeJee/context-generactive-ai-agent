import { expect, it } from "@effect/vitest";
import { Option } from "effect";
import { toolResultView } from "./tool-result.ts";

const command = { workdir: ".", command: "vp test", shell: "/bin/zsh", signal: null };

it.each([
  [
    "run_command",
    { ...command, status: "failed", exitCode: 2, stdout: "ran", stderr: "1 failed\n" },
    {
      text: "ran\n1 failed\n",
      failed: true,
      rawOutput: { output: "ran\n1 failed\n", exitCode: 2 },
    },
  ],
  [
    "run_skill",
    { ...command, status: "timed_out", exitCode: null, stdout: "ran\n", stderr: "" },
    {
      text: "ran\n실행이 시간 제한을 넘어 중지되었습니다.",
      failed: true,
      rawOutput: { output: "ran\n실행이 시간 제한을 넘어 중지되었습니다." },
    },
  ],
  [
    "run_command",
    { taskId: "task-1", status: "running" },
    { text: "백그라운드에서 계속 실행 중입니다. (task-1)", failed: false, rawOutput: null },
  ],
  [
    "run_command",
    { taskId: "task-1", status: "failed", result: "spawn failed" },
    { text: "spawn failed", failed: true, rawOutput: null },
  ],
  [
    "run_code",
    { status: "returned", value: { total: 2 }, logs: ["counting"] },
    { text: 'counting\n{\n  "total": 2\n}', failed: false, rawOutput: null },
  ],
  [
    "run_code",
    { status: "threw", error: "TypeError: no", logs: [] },
    { text: "TypeError: no", failed: true, rawOutput: null },
  ],
  [
    "read_file",
    { path: "a.ts", content: "const a = 1;\n" },
    { text: "const a = 1;\n", failed: false, rawOutput: null },
  ],
  [
    "list_files",
    { snapshot: "s", paths: ["a.ts", "b.ts"] },
    { text: "a.ts\nb.ts", failed: false, rawOutput: null },
  ],
  [
    "search_files",
    { matches: [{ path: "a.ts", line: 3, text: "const a" }], skipped: [] },
    { text: "a.ts:3:const a", failed: false, rawOutput: null },
  ],
  [
    "kagi_search",
    { results: [{ url: "https://effect.website", title: "Effect", snippet: "docs" }], note: "n" },
    {
      text: "Effect\nhttps://effect.website\ndocs",
      failed: false,
      rawOutput: { action: { type: "search", sources: [{ url: "https://effect.website" }] } },
    },
  ],
  // A shape no reader knows stays as the model reads it.
  ["read_file", { note: "x" }, { text: '{"note":"x"}', failed: false, rawOutput: null }],
])("%s shows what a person reads of its result", (name, result, { text, failed, rawOutput }) => {
  expect(toolResultView(name, JSON.stringify(result))).toEqual({
    text,
    failed,
    rawOutput: Option.fromNullishOr(rawOutput),
  });
});
