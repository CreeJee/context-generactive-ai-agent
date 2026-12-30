import { Effect } from "effect";
import { createEngineApi } from "memory-agent/acp";
import { makeEngineMcpHandler } from "memory-agent/engine-mcp";
import { agent } from "./agent.ts";
import { serveApi } from "./api.ts";

/** The engine API answered in this process, as the first screen asks it; the host is never dialled. */
const inProcess: typeof fetch = (input, init) => serveApi(new Request(input, init));

/**
 * The engine's MCP endpoint, made on its first request: the server configures the agent's storage
 * after this module loads. The tools reach the board through the engine API, so the page's rules and
 * change events apply to them as they do to the page.
 */
const endpoint = Effect.runSync(
  Effect.cached(makeEngineMcpHandler(createEngineApi("http://127.0.0.1", inProcess))),
);

/**
 * Answers a request to `/mcp`. Host, Origin and the bearer token are checked before MCP reads
 * the request (`memory-agent/engine-mcp`).
 */
// Promise/async-iterator boundary for the native SDK caller; domain Effects run in the caller runtime.
export const serveMcp = (request: Request) =>
  agent.runPromise(endpoint).then(({ handle }) => handle(request));
