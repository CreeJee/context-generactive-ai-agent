import {
  Array as EffectArray,
  Context,
  Effect,
  Function as EffectFunction,
  HashMap,
  Layer,
  Option,
  Ref,
} from "effect";
import { sha256 } from "../runtime/synchronous-crypto.ts";
import { EditorMcpServer } from "./contracts.ts";

/**
 * The MCP servers an editor attached to one conversation (decided 2026-12-06). An editor passes
 * them when it opens the conversation over ACP, and the conversation's runs, subagents and Goal
 * Goal tasks get their tools without the per-project trust step: the person chose them in the editor.
 *
 * They live in memory only. An editor's entry carries a short-lived credential it replaces every
 * time it opens the conversation again, so a stored copy would be both useless and a secret on
 * disk. Their values must not reach logs, errors, events or API answers; only names and
 * transports are shown. The entry's shape is `EditorMcpServer` in `contracts.ts`.
 */

/**
 * Whether tools of a server with this name get valid names. An editor names its servers freely,
 * so the rule is wider than the settings files' (32 characters): `mcp_<server>__` must be made of
 * the characters a tool name allows and fit in the 55 characters a cut tool name keeps, or two
 * servers' tools could not be told apart.
 */
const usableEditorServerName = (name: string) => /^[A-Za-z0-9_-]{1,49}$/.test(name);

/** The servers of a list that can be used: the first of each usable name. */
const usable = (servers: ReadonlyArray<EditorMcpServer>) =>
  EffectArray.dedupeWith(
    servers.filter((server) => usableEditorServerName(server.name)),
    (one, other) => one.name === other.name,
  );

const pairs = (values: ReadonlyArray<{ readonly name: string; readonly value: string }>) =>
  values.map(({ name, value }) => [name, value]);

/**
 * Hash of the exact entry and the folder it runs in; a live connection is kept while it stays the
 * same. It is compared in memory only.
 */
export const editorServerFingerprint: {
  (cwd: string): (server: EditorMcpServer) => string;
  (server: EditorMcpServer, cwd: string): string;
} = EffectFunction.dual(2, (server: EditorMcpServer, cwd: string) =>
  sha256(
    JSON.stringify(
      EditorMcpServer.match(server, {
        stdio: (stdio) => [cwd, "stdio", stdio.name, stdio.command, stdio.args, pairs(stdio.env)],
        http: (http) => [cwd, "http", http.name, http.url, pairs(http.headers)],
      }),
    ),
  ),
);

const make = Effect.gen(function* () {
  /** By root conversation id. A conversation without servers has no entry. */
  const lists = yield* Ref.make(HashMap.empty<string, ReadonlyArray<EditorMcpServer>>());
  const listOf = (current: HashMap.HashMap<string, ReadonlyArray<EditorMcpServer>>, id: string) =>
    Option.getOrElse(HashMap.get(current, id), (): ReadonlyArray<EditorMcpServer> => []);
  return {
    /**
     * Replaces the conversation's servers; an empty list clears them. Servers whose name cannot
     * make tool names, and later servers of a name already listed, are left out. Answers the
     * list it replaced and the one it kept.
     */
    replace: (sessionId: string, servers: ReadonlyArray<EditorMcpServer>) => {
      const kept = usable(servers);
      return Ref.modify(
        lists,
        (current) =>
          [
            { previous: listOf(current, sessionId), kept },
            kept.length === 0
              ? HashMap.remove(current, sessionId)
              : HashMap.set(current, sessionId, kept),
          ] as const,
      );
    },

    /** The conversation's servers; none when no editor attached any. */
    of: (sessionId: string) => Effect.map(Ref.get(lists), (current) => listOf(current, sessionId)),
  };
});

/** The editor's MCP servers of each conversation, kept in memory while the engine runs. */
export class EditorMcpServers extends Context.Service<
  EditorMcpServers,
  Effect.Success<typeof make>
>()("memory-agent/mcp/editor-servers/EditorMcpServers") {
  static readonly layer = Layer.effect(EditorMcpServers, make);
}
