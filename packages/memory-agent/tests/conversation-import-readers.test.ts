import { describe, expect, test } from "vite-plus/test";
import type { JsonValue } from "../src/json.ts";
import { readClaudeCodeLine } from "../src/conversation-imports/claude-code.ts";
import { codexReader } from "../src/conversation-imports/codex.ts";
import { TranscriptItem } from "../src/conversation-imports/items.ts";

/** A transcript line as the tools write it; the readers take it serialized, as it is on disk. */
type TranscriptLine = { readonly [key: string]: JsonValue };

const claudeLine = (line: TranscriptLine) => readClaudeCodeLine(JSON.stringify(line));
const readCodex = codexReader("01a0-session");
const codexLine = (line: TranscriptLine) => readCodex(JSON.stringify(line));

const kindOf = TranscriptItem.$match({
  session: () => "session",
  message: () => "message",
  tool_call: () => "tool_call",
  tool_result: () => "tool_result",
  ignored: () => "ignored",
});
const kinds = (items: readonly TranscriptItem[]) => items.map(kindOf);
const only = (items: readonly TranscriptItem[], kind: Parameters<typeof TranscriptItem.$is>[0]) =>
  items.filter(TranscriptItem.$is(kind));

describe("Claude Code transcripts", () => {
  const userLine = {
    type: "user",
    uuid: "u-1",
    timestamp: "2026-09-01T10:00:00.000Z",
    cwd: "/Users/someone/work/app",
    gitBranch: "feature/recall",
    sessionId: "s-1",
    message: { role: "user", content: "회상 기준을 정하자" },
  };

  test("reads a statement with the conversation it belongs to", () => {
    const items = claudeLine(userLine);
    expect(kinds(items)).toEqual(["session", "message"]);
    expect(items[0]).toEqual(
      TranscriptItem.session({
        externalId: "s-1",
        cwd: "/Users/someone/work/app",
        startedAt: "2026-09-01T10:00:00.000Z",
        repository: null,
        branch: "feature/recall",
      }),
    );
    expect(items[1]).toEqual(
      TranscriptItem.message({
        role: "user",
        externalId: "u-1",
        at: "2026-09-01T10:00:00.000Z",
        text: "회상 기준을 정하자",
      }),
    );
  });

  test("splits an assistant turn into its text and each tool call", () => {
    const items = claudeLine({
      type: "assistant",
      uuid: "a-1",
      timestamp: "2026-09-01T10:00:05.000Z",
      cwd: "/Users/someone/work/app",
      sessionId: "s-1",
      message: {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "…" },
          { type: "text", text: "파일을 보겠습니다" },
          { type: "tool_use", id: "call-1", name: "Read", input: { file_path: "/app/notes.md" } },
        ],
      },
    });
    expect(kinds(items)).toEqual(["session", "message", "tool_call"]);
    expect(only(items, "message")[0]).toMatchObject({
      role: "assistant",
      text: "파일을 보겠습니다",
      externalId: "a-1#1",
    });
    expect(only(items, "tool_call")[0]).toMatchObject({
      toolName: "Read",
      toolCallId: "call-1",
      text: 'Read {"file_path":"/app/notes.md"}',
      // The file a call names becomes a `touches` memory edge, so both spellings of the argument count.
      refs: ["/app/notes.md"],
    });
  });

  test("reads a tool result and whether the tool failed", () => {
    const items = claudeLine({
      type: "user",
      uuid: "u-2",
      timestamp: "2026-09-01T10:00:06.000Z",
      cwd: "/Users/someone/work/app",
      sessionId: "s-1",
      message: {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "call-1", content: "File not found", is_error: true },
        ],
      },
    });
    expect(only(items, "tool_result")[0]).toMatchObject({
      toolCallId: "call-1",
      ok: false,
      text: "File not found",
    });
  });

  test("joins the text parts of a tool result written as content parts", () => {
    const items = claudeLine({
      type: "user",
      uuid: "u-3",
      timestamp: "2026-09-01T10:00:07.000Z",
      message: {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "call-2",
            content: [
              { type: "text", text: "첫 줄\n" },
              { type: "image", source: {} },
              { type: "text", text: "둘째 줄" },
            ],
          },
        ],
      },
    });
    expect(only(items, "tool_result")[0]).toMatchObject({ ok: true, text: "첫 줄\n둘째 줄" });
  });

  test("drops a subagent's own conversation and context written as the user", () => {
    expect(claudeLine({ ...userLine, isSidechain: true })).toEqual([]);
    expect(claudeLine({ ...userLine, isMeta: true })).toEqual([]);
  });

  test("drops what the CLI wrote on the user's side", () => {
    const injected = [
      "<command-name>/model</command-name>\n<command-message>model</command-message>",
      "<local-command-stdout>(no content)</local-command-stdout>",
      "[Request interrupted by user for tool use]",
      "This session is being continued from a previous conversation that ran out of context.",
    ];
    injected.forEach((text) => {
      expect(kinds(claudeLine({ ...userLine, message: { role: "user", content: text } }))).toEqual([
        "session",
      ]);
    });
  });

  test("strips system reminders from around a statement", () => {
    const items = claudeLine({
      ...userLine,
      message: {
        role: "user",
        content: [{ type: "text", text: "<system-reminder>지침…</system-reminder>\n진행해줘" }],
      },
    });
    expect(only(items, "message")[0]).toMatchObject({ text: "진행해줘" });
  });

  test("ignores the tool's own bookkeeping lines", () => {
    expect(claudeLine({ type: "cost-state", sessionId: "s-1", totalCostUSD: 1 })).toEqual([]);
    expect(claudeLine({ type: "system", subtype: "hook", uuid: "x", timestamp: "t" })).toEqual([]);
    expect(readClaudeCodeLine("not json")).toEqual([]);
  });
});

describe("Codex rollouts", () => {
  test("opens with the conversation the rollout holds", () => {
    const items = codexLine({
      timestamp: "2026-09-02T01:00:00.000Z",
      ordinal: 0,
      type: "session_meta",
      payload: {
        session_id: "01a0-session",
        cwd: "/Users/someone/work/api",
        git: {
          repository_url: "git@github.com:someone/api.git",
          commit_hash: "fb2039f",
          branch: "HEAD",
        },
      },
    });
    expect(items).toEqual([
      TranscriptItem.session({
        externalId: "01a0-session",
        cwd: "/Users/someone/work/api",
        startedAt: "2026-09-02T01:00:00.000Z",
        repository: { remoteUrl: "git@github.com:someone/api.git", commit: "fb2039f" },
        // A detached HEAD names no branch.
        branch: null,
      }),
    ]);
  });

  test("numbers a line by its ordinal, so resuming mid-file keeps the same ids", () => {
    const items = codexLine({
      timestamp: "2026-09-02T01:00:02.000Z",
      ordinal: 7,
      type: "response_item",
      payload: { type: "message", role: "user", content: [{ type: "input_text", text: "이어서" }] },
    });
    expect(items).toEqual([
      TranscriptItem.message({
        role: "user",
        externalId: "01a0-session:7",
        at: "2026-09-02T01:00:02.000Z",
        text: "이어서",
      }),
    ]);
  });

  test("reads both tool protocols and their output", () => {
    const call = codexLine({
      timestamp: "2026-09-02T01:00:03.000Z",
      ordinal: 8,
      type: "response_item",
      payload: {
        type: "function_call",
        name: "exec_command",
        arguments: '{"cmd":"ls","workdir":"/Users/someone/work/api"}',
        call_id: "call_a",
      },
    });
    expect(TranscriptItem.$is("tool_call")(call[0])).toBe(true);
    expect(call[0]).toMatchObject({
      toolName: "exec_command",
      toolCallId: "call_a",
      text: 'exec_command {"cmd":"ls","workdir":"/Users/someone/work/api"}',
    });

    const patch = codexLine({
      timestamp: "2026-09-02T01:00:04.000Z",
      ordinal: 9,
      type: "response_item",
      payload: {
        type: "custom_tool_call",
        name: "apply_patch",
        input: "*** Begin Patch",
        call_id: "call_b",
        status: "completed",
      },
    });
    expect(TranscriptItem.$is("tool_call")(patch[0])).toBe(true);
    expect(patch[0]).toMatchObject({
      toolName: "apply_patch",
      text: "apply_patch *** Begin Patch",
      refs: [],
    });

    const output = codexLine({
      timestamp: "2026-09-02T01:00:05.000Z",
      ordinal: 10,
      type: "response_item",
      payload: { type: "custom_tool_call_output", call_id: "call_b", output: "Exit code: 0" },
    });
    expect(TranscriptItem.$is("tool_result")(output[0])).toBe(true);
    expect(output[0]).toMatchObject({ toolCallId: "call_b", ok: true });
  });

  test("keeps an agent handoff as an assistant statement", () => {
    const items = codexLine({
      timestamp: "2026-09-02T01:00:06.000Z",
      ordinal: 11,
      type: "response_item",
      payload: {
        type: "agent_message",
        author: "/root/review",
        content: [
          { type: "input_text", text: "검토 끝" },
          { type: "encrypted_content", encrypted_content: "…" },
        ],
      },
    });
    expect(TranscriptItem.$is("message")(items[0])).toBe(true);
    expect(items[0]).toMatchObject({ role: "assistant", text: "검토 끝" });
  });

  test("drops what the CLI sends as a user message", () => {
    const injected = [
      '<codex_internal_context source="goal">\nContinue…',
      "<environment_context>\n…",
      "# AGENTS.md instructions for /Users/someone/work/api",
      "The following is the Codex agent history whose request action you are answering.",
    ];
    injected.forEach((text, index) => {
      expect(
        codexLine({
          timestamp: "2026-09-02T01:00:07.000Z",
          ordinal: 20 + index,
          type: "response_item",
          payload: { type: "message", role: "user", content: [{ type: "input_text", text }] },
        }),
      ).toEqual([]);
    });
  });

  test("ignores reasoning and the CLI's own events", () => {
    expect(
      codexLine({
        timestamp: "t",
        ordinal: 30,
        type: "response_item",
        payload: { type: "reasoning", summary: [], content: [] },
      }),
    ).toEqual([]);
    expect(
      codexLine({ timestamp: "t", type: "event_msg", payload: { type: "token_count" } }),
    ).toEqual([]);
  });
});
