import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import { Cause, Config, Effect, FileSystem, Layer, Match, Schema } from "effect";
import { isTruthy } from "../../src/truthy.ts";
// A small stdio MCP server for tests. Records each start in $FAKE_MCP_LOG when set.
import { Server } from "@modelcontextprotocol/server";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";

// The native MCP SDK owns the process stdio transport; its callbacks await domain Effects.
await Effect.runPromise(
  Effect.scoped(
    Effect.gen(function* () {
      const services = yield* Layer.build(NodeFileSystem.layer);
      const fs = yield* Effect.provideContext(FileSystem.FileSystem, services);
      const runNative = Effect.runPromiseWith(yield* Effect.context());
      const startLog = yield* Config.String("FAKE_MCP_LOG").pipe(Config.withDefault(""));
      const listLog = yield* Config.String("FAKE_MCP_LIST_LOG").pipe(Config.withDefault(""));
      const token = yield* Config.String("FAKE_MCP_TOKEN").pipe(Config.withDefault(null));
      const inheritedSecret = yield* Config.String("SHOULD_NOT_LEAK").pipe(
        Config.withDefault(null),
      );
      // A spec 2025 task tool, `later`, which answers once its task ends.
      const tasks = yield* Config.Boolean("FAKE_MCP_TASKS").pipe(Config.withDefault(false));
      // `picture`, which answers with images: as an image block, as an embedded resource, and as
      // an SVG the engine does not show.
      const pictures = yield* Config.Boolean("FAKE_MCP_PICTURES").pipe(Config.withDefault(false));
      // A 1x1 PNG.
      const png =
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
      if (isTruthy(startLog))
        yield* fs.writeFileString(startLog, "start " + process.pid + "\n", { flag: "a" });
      const server = new Server(
        { name: "fake", version: "1.0.0" },
        {
          capabilities: tasks
            ? { tools: {}, tasks: { requests: { tools: { call: {} } } } }
            : { tools: {} },
          instructions: "Call echo to repeat text back.",
        },
      );
      const task = (status: "working" | "completed") => ({
        taskId: "task-1",
        status,
        createdAt: "2026-01-01T00:00:00.000Z",
        lastUpdatedAt: "2026-01-01T00:00:00.000Z",
        ttl: null,
        pollInterval: 10,
      });
      // The SDK types no longer list the task methods, so they are registered as custom ones.
      const taskRequest = {
        params: Schema.toStandardSchemaV1(Schema.Struct({ taskId: Schema.String })),
      };
      if (tasks) {
        server.setRequestHandler("tasks/get", taskRequest, () => task("completed"));
        server.setRequestHandler("tasks/result", taskRequest, () => ({
          content: [{ type: "text", text: "later: done" }],
        }));
      }

      server.setRequestHandler("tools/list", () =>
        runNative(
          Effect.gen(function* () {
            if (isTruthy(listLog)) yield* fs.writeFileString(listLog, "list\n", { flag: "a" });
            return {
              tools: [
                {
                  name: "echo",
                  description: "Repeats text.",
                  inputSchema: {
                    type: "object",
                    properties: { text: { type: "string" } },
                    required: ["text"],
                  },
                },
                {
                  name: "where",
                  description: "Working directory and whether the configured secret arrived.",
                  inputSchema: { type: "object", properties: {} },
                  annotations: { readOnlyHint: true },
                },
                ...(pictures
                  ? [
                      {
                        name: "picture",
                        description: "Answers with a picture.",
                        inputSchema: { type: "object" as const, properties: {} },
                      },
                    ]
                  : []),
                ...(tasks
                  ? [
                      {
                        name: "later",
                        description: "Answers once its task ends.",
                        inputSchema: { type: "object" as const, properties: {} },
                        execution: { taskSupport: "required" as const },
                      },
                    ]
                  : []),
              ],
            };
          }),
        ),
      );

      server.setRequestHandler("tools/call", (request) =>
        runNative(
          Match.value(request.params.name).pipe(
            Match.when("later", () => Effect.succeed({ task: task("working"), content: [] })),
            Match.when("picture", () =>
              Effect.succeed({
                content: [
                  { type: "text" as const, text: "a picture" },
                  { type: "image" as const, data: png, mimeType: "image/png" },
                  {
                    type: "resource" as const,
                    resource: { uri: "file:///picture.png", mimeType: "image/png", blob: png },
                  },
                  { type: "image" as const, data: btoa("<svg/>"), mimeType: "image/svg+xml" },
                ],
              }),
            ),
            Match.when("echo", () =>
              Effect.succeed({
                content: [
                  {
                    type: "text" as const,
                    text: `echo: ${String(request.params.arguments?.text)}`,
                  },
                ],
              }),
            ),
            Match.when("where", () =>
              Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))({
                cwd: process.cwd(),
                token,
                inheritedSecret,
              }).pipe(Effect.map((text) => ({ content: [{ type: "text" as const, text }] }))),
            ),
            Match.orElse(() =>
              Effect.succeed({
                isError: true,
                content: [{ type: "text" as const, text: "unknown tool" }],
              }),
            ),
          ),
        ),
      );

      yield* Effect.tryPromise({
        try: () => server.connect(new StdioServerTransport()),
        catch: (cause) => new Cause.UnknownError(cause),
      });
    }),
  ),
);
