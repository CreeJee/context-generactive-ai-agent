import { describe, expect, it } from "@effect/vitest";
import { Effect, Option } from "effect";
import { storageFlagValue } from "../cli/commands.ts";
import { createAppApi } from "./app-api.ts";
import {
  addressAnswer,
  appArguments,
  appEnvironment,
  startAppIfNeeded,
  unansweredPort,
} from "./app-launch.ts";

it("the app a bridge starts does not inherit the editor's per-thread credential", () => {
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

it("the app a bridge starts opens the bridge's storage folder", () => {
  const start = { root: "/repo", port: "5173" };
  expect(storageFlagValue(appArguments({ ...start, storageRoot: "-data" }))).toEqual(
    Option.some("-data"),
  );
  expect(storageFlagValue(appArguments({ ...start, storageRoot: undefined }))).toEqual(
    Option.none(),
  );
});

/** The app's address, answered by `answer`. */
const addressAnswering = (answer: () => Response) =>
  createAppApi("http://127.0.0.1:5173", () => Promise.resolve().then(answer));
/** The app's address with nothing listening: `fetch` rejects as it does on a refused connection. */
const nobodyAnswering = createAppApi("http://127.0.0.1:5173", () =>
  Promise.reject(new TypeError("fetch failed")),
);
const html = (status: number) =>
  new Response("<!doctype html><title>Vite</title>", {
    status,
    headers: { "Content-Type": "text/html" },
  });
const json = (status: number, body: Readonly<Record<string, string | boolean>>) =>
  Response.json(body, { status });

describe("addressAnswer", () => {
  it.effect("tells the app, nobody and another server on the app's address apart", () =>
    Effect.gen(function* () {
      expect(yield* addressAnswer(addressAnswering(() => json(200, { release: "0.2.0" })))).toBe(
        "app",
      );
      // An app that cannot serve its version yet still refuses with its own error body.
      expect(
        yield* addressAnswer(addressAnswering(() => json(500, { error: "storage_locked" }))),
      ).toBe("app");
      expect(yield* addressAnswer(nobodyAnswering)).toBe("none");
      // A Vite project on the default port answers its page, or a bare 404.
      expect(yield* addressAnswer(addressAnswering(() => html(200)))).toBe("other");
      expect(yield* addressAnswer(addressAnswering(() => html(404)))).toBe("other");
      expect(yield* addressAnswer(addressAnswering(() => json(200, { ok: true })))).toBe("other");
    }),
  );

  it.effect("a bridge with no app yet passes over ports another app or server answers on", () =>
    Effect.gen(function* () {
      // The app of another storage folder, then a Vite project; nobody from 5175 up.
      const answering = [() => json(200, { release: "0.2.0" }), () => html(200)];
      const apiAt = (port: number) => {
        const answer = answering[port - 5173];
        return answer === undefined ? nobodyAnswering : addressAnswering(answer);
      };
      expect(yield* unansweredPort({ from: 5173, apiAt })).toEqual(Option.some(5175));
    }),
  );

  it.effect("refuses to start the app beside another server on its address", () =>
    Effect.gen(function* () {
      const failure = yield* startAppIfNeeded({
        api: addressAnswering(() => html(200)),
        root: "/repo",
      }).pipe(Effect.flip);
      expect(failure.code).toBe("app_address_taken");
    }),
  );
});
