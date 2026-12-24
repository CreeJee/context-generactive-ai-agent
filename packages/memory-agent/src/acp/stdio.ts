// The process boundary of the bridge: Node's own console and standard streams.
import { ndJsonStream } from "@agentclientprotocol/sdk";
import { NodeSink, NodeStream } from "@effect/platform-node";
import { Cause, Context, Effect, Layer, Stream } from "effect";
import { SdkStreams } from "./web-streams.ts";

/**
 * Sends everything this process logs to stderr. Effect's logger and `console.log` write to stdout,
 * and an editor ends the connection at the first line there that is not a protocol message.
 */
const logToStderr = Effect.sync(() =>
  Object.assign(
    globalThis.console,
    new globalThis.console.Console({ stdout: process.stderr, stderr: process.stderr }),
  ),
);

const standardOutput = (endOnDone: boolean) =>
  NodeSink.fromWritable({
    evaluate: () => process.stdout,
    onError: (cause) => new Cause.UnknownError(cause),
    endOnDone,
  });

/** The ACP connection over this process's stdin and stdout, which from then on carries only it. */
export const stdioAcpStream = logToStderr.pipe(
  Effect.andThen(
    Layer.build(
      SdkStreams.layer({
        input: NodeStream.fromReadable({
          evaluate: () => process.stdin,
          onError: (cause) => new Cause.UnknownError(cause),
        }),
        output: standardOutput(false),
        closeOutput: Stream.run(Stream.empty, standardOutput(true)),
      }),
    ),
  ),
  Effect.map((context) => Context.get(context, SdkStreams)),
  Effect.scoped,
  Effect.map(({ readable, writable }) => ndJsonStream(writable, readable)),
);
