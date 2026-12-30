import { Effect, FileSystem, Option, Schema } from "effect";
import { SecureRandom } from "effect/crypto";
import { Hex } from "effect/encoding";
import { path } from "../runtime/synchronous-path.ts";

/**
 * The token a client of the engine's MCP endpoint sends as `Authorization: Bearer <token>`. It is
 * made once and kept in the engine's storage folder, readable by its owner only: a process that can
 * read that file is already the user. It is never logged or sent in an answer.
 */

/** Where the token is kept: `<storage>/mcp-token`. */
export const mcpTokenFile = (storageFolder: string) => path.join(storageFolder, "mcp-token");

/** 32 random bytes as 64 lowercase hex characters. */
const McpToken = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/));
const isMcpToken = Schema.is(McpToken);

/**
 * The endpoint's token: the one in the storage folder, or a new one written there when the file is
 * missing or does not hold one. The file is owner-only (0600) either way.
 */
export const engineMcpToken = Effect.fn("EngineMcp.token")(function* (storageFolder: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const file = mcpTokenFile(storageFolder);
  const kept = Option.filter(
    Option.map(yield* fileSystem.readFileString(file).pipe(Effect.option), (text) => text.trim()),
    isMcpToken,
  );
  const token = yield* Option.match(kept, {
    onSome: Effect.succeed,
    onNone: () =>
      Effect.gen(function* () {
        const random = yield* SecureRandom.SecureRandom;
        const made = Hex.encode(yield* random.randomBytes(32));
        yield* fileSystem.makeDirectory(storageFolder, { recursive: true, mode: 0o700 });
        yield* fileSystem.writeFileString(file, `${made}\n`, { mode: 0o600 });
        return made;
      }),
  });
  // A file made by hand or an older copy may be readable by others; the token is the owner's.
  yield* fileSystem.chmod(file, 0o600);
  return token;
});
