// A bridge process that logs before and after it sends one protocol message, then ends.
import { Effect } from "effect";
import { stdioAcpStream } from "../../src/acp/stdio.ts";
import { logFailure } from "../../src/runtime/logged-failures.ts";

const { writable } = await Effect.runPromise(stdioAcpStream);
await Effect.runPromise(logFailure("logged by Effect")({ _tag: "EngineRequestFailed" }));
const writer = writable.getWriter();
await writer.write({ jsonrpc: "2.0", method: "session/update", params: {} });
// A library in the process may log this way.
// @effect-diagnostics-next-line globalConsole:off
console.log("logged by the console");
process.exit(0);
