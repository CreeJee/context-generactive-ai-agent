#!/usr/bin/env node
// ACP agent for editors (Zed and others): speaks ACP on stdin/stdout and works through the running
// context-generactive-agent app. Set CONTEXT_AGENT_URL when the app is not on the default address.
// Native host/SDK boundary uses Node types, protocols or synchronous SQLite/filesystem contracts.
import { Config, Effect } from "effect";
import { createAppApi, defaultAppUrl, startAcpAgent, stdioAcpStream } from "../src/acp/index.ts";

const stream = await Effect.runPromise(stdioAcpStream);
// Native host/SDK configuration boundary reads or forwards the host environment.
const baseUrl = await Effect.runPromise(
  Config.String("CONTEXT_AGENT_URL").pipe(
    Config.withDefault(defaultAppUrl),
    Effect.map((url) => url.replace(/\/+$/, "")),
  ),
);
const connection = await Effect.runPromise(startAcpAgent({ api: createAppApi(baseUrl), stream }));
await connection.closed;
