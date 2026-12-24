import { NodeServices } from "@effect/platform-node";
import { expect, layer } from "@effect/vitest";
import { Effect, Path, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

layer(NodeServices.layer)("stdioAcpStream", (it) => {
  it.effect("keeps what the process logs out of the protocol on stdout", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const bridge = yield* spawner.spawn(
        ChildProcess.make(
          process.execPath,
          [
            yield* path.fromFileUrl(
              new URL("../../tests/support/log-on-acp-stdio.ts", import.meta.url),
            ),
          ],
          { stdin: "ignore" },
        ),
      );
      const [protocol, logs] = yield* Effect.all(
        [
          bridge.stdout.pipe(Stream.decodeText(), Stream.mkString),
          bridge.stderr.pipe(Stream.decodeText(), Stream.mkString),
        ],
        { concurrency: "unbounded" },
      );
      expect(protocol).toBe('{"jsonrpc":"2.0","method":"session/update","params":{}}\n');
      expect(logs).toContain("logged by Effect");
      expect(logs).toContain("logged by the console");
    }),
  );
});
