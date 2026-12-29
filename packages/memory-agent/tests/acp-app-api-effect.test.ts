import { it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { expect } from "vite-plus/test";
import { AppRequestReason, createAppApi } from "../src/acp/app-api.ts";

it.effect("lists what an external agent of a 0.11.4 engine asks beside a subagent's calls", () =>
  Effect.gen(function* () {
    const call = { toolName: "write_file", argumentsJson: "{}" };
    const api = createAppApi("http://localhost", () =>
      Promise.resolve(
        Response.json([
          { ...call, id: "old", requester: { type: "external_agent", agent: "codex" } },
          {
            ...call,
            id: "current",
            requester: { type: "subagent", subagentId: "child", name: null },
          },
        ]),
      ),
    );
    expect((yield* api.approvals("session")).map(({ id }) => id)).toEqual(["old", "current"]);
  }),
);

it.effect("classifies transport, rejection and invalid response failures", () =>
  Effect.gen(function* () {
    const response = Schema.Struct({ status: Schema.String });
    const transport = createAppApi("http://localhost", () =>
      Promise.reject(new Error("private transport detail")),
    );
    const unreachable = yield* Effect.flip(transport.request(response, "/api/auth"));
    expect(AppRequestReason.guards.TransportFailed(unreachable.reason)).toBe(true);
    expect(unreachable.code).toBe("unreachable");
    expect(unreachable.message).not.toContain("private");

    const rejected = createAppApi("http://localhost", () =>
      Promise.resolve(new Response("invalid JSON", { status: 403 })),
    );
    const forbidden = yield* Effect.flip(rejected.request(response, "/api/auth"));
    expect(AppRequestReason.guards.RequestRejected(forbidden.reason)).toBe(true);
    expect(forbidden.status).toBe(403);
    expect(forbidden.code).toBe("request_failed");

    const malformed = createAppApi("http://localhost", () =>
      Promise.resolve(Response.json({ status: 42, private: "internal response detail" })),
    );
    const invalid = yield* Effect.flip(malformed.request(response, "/api/auth"));
    expect(AppRequestReason.guards.InvalidResponse(invalid.reason)).toBe(true);
    expect(invalid.code).toBe("unexpected_response");
    expect(invalid.message).not.toContain("internal");
  }),
);
