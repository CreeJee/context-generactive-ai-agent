import { expect, test } from "vite-plus/test";
import { appEnvironment } from "./app-launch.ts";

test("the app a bridge starts does not inherit the editor's per-thread credential", () => {
  expect(
    appEnvironment({
      PATH: "/usr/bin",
      CONTEXT_AGENT_URL: "http://127.0.0.1:5173",
      T3_ACP_MCP_AUTHORIZATION: "Bearer thread-token",
      T3_ACP_MCP_ENDPOINT: "http://127.0.0.1:1/mcp",
      T3CODE_THREAD_ID: "thread-1",
      T3_ACP_MCP_NODE: "/opt/t3/node",
      T3_ACP_MCP_TOOL_EXPOSURE: "all",
      T3_ACP_MCP_ENTRYPOINT: "/opt/t3/main.js",
      T3_ACP_MCP_CALL: "/opt/t3/call",
      UNSET: undefined,
    }),
  ).toEqual({ PATH: "/usr/bin", CONTEXT_AGENT_URL: "http://127.0.0.1:5173" });
});
