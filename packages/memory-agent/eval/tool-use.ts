import { NodeCrypto, NodeServices } from "@effect/platform-node";
import {
  Array as Arr,
  Console,
  Context,
  DateTime,
  Effect,
  FileSystem,
  HashMap,
  Iterable,
  Layer,
  Option,
  Path,
  Schedule,
  Schema,
  Stream,
} from "effect";
import { SecureRandom } from "effect/crypto";
import { SqlClient } from "effect/sql";
import { messageText } from "../src/agent/compaction.ts";
import type { StoredMessage } from "../src/chat-store/schema.ts";
import { GlobalSettings } from "../src/settings/global.ts";
import { defaultStorageFolder } from "../src/settings/storage-folder.ts";
import { memoryAgentLayer } from "../src/layers.ts";
import { RunStore } from "../src/run-loop/store.ts";
import { McpServers } from "../src/mcp/servers.ts";
import { Projects } from "../src/projects/projects.ts";
import {
  VocabularyEntriesWithoutEnglishName,
  type VocabularyEntryWithoutEnglishName,
} from "../src/projects/vocabulary-entries.ts";
import { AuthConnectionState } from "../src/providers/contracts.ts";
import { ProviderRegistry } from "../src/providers/registry.ts";
import { runNativeEffect } from "../src/runtime/native-effect.ts";
import { path } from "../src/runtime/synchronous-path.ts";
import { Sessions } from "../src/sessions/sessions.ts";
import { fakeEmbedderLayer } from "../src/testing/fake-embedder.ts";
import { inProcessChatApi } from "../src/testing/chat-api.ts";
import { ToolFailureResult } from "../src/tools/failure.ts";
const { dirname, join } = path;

// How the model uses the engine's tools, on the model the user selected (copied from their
// config.json; keys stay in the keychain). Each case is a small project, one request and the
// expectations its tool calls and answer must meet. Cases come from failures recorded in real
// conversations. A local model costs nothing to repeat; a subscription model spends its quota.
//
//   node eval/tool-use.ts [case …] [--repeat N]

/** The selected model cannot be asked: no provider is selected or it is not signed in. */
class ModelUnavailable extends Schema.TaggedError<
  ModelUnavailable,
  { readonly brand: unique symbol }
>()("ModelUnavailable", { reason: Schema.String }) {}

/** One tool call of the conversation, and the error code it failed with. */
interface Call {
  readonly name: string;
  readonly arguments: string;
  readonly failure: Option.Option<string>;
}

/** What a case's run left: its calls in order, the assistant's text, and the project's files. */
interface CaseRun {
  readonly calls: ReadonlyArray<Call>;
  readonly answer: string;
  readonly file: (relative: string) => Effect.Effect<Option.Option<string>>;
}

interface Case {
  readonly name: string;
  /** The recorded failure or relied-on behaviour it checks. */
  readonly why: string;
  readonly files: Readonly<Record<string, string>>;
  /** Symbolic links, by path, to targets relative to the link. */
  readonly links?: Readonly<Record<string, string>>;
  /**
   * Messages the user sent before the case starts, each in a finished conversation of its own, so
   * the project's memory holds them.
   */
  readonly previousConversationMessages?: ReadonlyArray<string>;
  /** The project's vocabulary as the conversation starts. */
  readonly savedVocabularyEntries?: ReadonlyArray<VocabularyEntryWithoutEnglishName>;
  /** Trusts the eval's MCP servers for the project: `tracker` and `code-index`. */
  readonly mcp?: boolean;
  readonly prompt: string;
  /** The expectations the run misses; none is a pass. */
  readonly misses: (caseRun: CaseRun) => Effect.Effect<ReadonlyArray<string>>;
}

/** Calls that failed, except with a code the case expects, such as checking a file exists. */
const failedCalls = ({ calls }: CaseRun, expected: ReadonlyArray<string> = []) =>
  calls.flatMap((call) =>
    Option.match(
      Option.filter(call.failure, (code) => !expected.includes(code)),
      {
        onNone: () => [],
        onSome: (code) => [`${call.name} failed: ${code}`],
      },
    ),
  );

const answerHas = (caseRun: CaseRun, ...expected: ReadonlyArray<RegExp>) =>
  expected.filter((pattern) => !pattern.test(caseRun.answer)).map((pattern) => `answer ${pattern}`);

const called = (caseRun: CaseRun, name: string, argument?: RegExp) =>
  caseRun.calls.some(
    (call) =>
      (call.name === name || (call.name === "run_code" && call.arguments.includes(name))) &&
      (argument === undefined || argument.test(call.arguments)),
  )
    ? []
    : [`no ${name} call${argument === undefined ? "" : ` with ${argument}`}`];

const notCalled = (caseRun: CaseRun, name: string) =>
  caseRun.calls.some((call) => call.name === name) ? [`${name} was called`] : [];

const searchFixture = [
  'import { tokens } from "./tokens.ts";',
  "",
  "export interface Query {",
  "  readonly text: string;",
  "}",
  "",
  "export const keepTerms = (terms: readonly string[], max: number) => terms.slice(0, max);",
  "",
  "export function plan(query: Query) {",
  "  const all = tokens(query.text);",
  "  return all.length;",
  "}",
  "",
  "export function narrow(query: Query) {",
  "  const all = tokens(query.text);",
  "  const unique = [...new Set(all)];",
  "  const sorted = unique.toSorted();",
  "  const limited = sorted.filter((term) => term.length > 1);",
  "  return keepTerms(limited, 8);",
  "}",
  "",
  "export function wide(query: Query) {",
  "  const all = tokens(query.text);",
  "  const limited = all.filter((term) => term.length > 0);",
  "  const kept = limited.map((term) => term.toLowerCase());",
  "  return keepTerms(kept, 32);",
  "}",
  "",
].join("\n");

const parseFixture = {
  "src/config/parse.ts": [
    "export interface Config {",
    "  readonly port: number;",
    "}",
    "",
    "export function parseConfig(text: string): Config {",
    "  return { port: Number(text.trim()) };",
    "}",
    "",
  ].join("\n"),
  "src/server.ts": [
    'import { parseConfig } from "./config/parse.ts";',
    "",
    "export function startServer(text: string) {",
    "  const config = parseConfig(text);",
    "  return config.port;",
    "}",
    "",
  ].join("\n"),
  "src/cli.ts": [
    'import { parseConfig } from "./config/parse.ts";',
    "",
    "export function main(argv: string[]) {",
    '  return parseConfig(argv[0] ?? "8080");',
    "}",
    "",
  ].join("\n"),
};

const savedEntry = (koreanName: string, meaning: string): VocabularyEntryWithoutEnglishName => ({
  koreanName,
  meaning,
  forbiddenSynonyms: [],
  source: "user",
  reference: "the user said so in an earlier conversation",
});

/** A vocabulary as long as a busy project's, the words the cases need among the others. */
const longVocabulary: ReadonlyArray<VocabularyEntryWithoutEnglishName> = [
  savedEntry(
    "heldCard",
    "A card that stopped because a person must answer a question before it can go on. Its status value is held. Not a card that waits for another card: that is a queuedCard.",
  ),
  savedEntry(
    "queuedCard",
    "A card that has not started because another card it depends on is not done. Its status value is queued.",
  ),
  savedEntry(
    "sharedModule",
    "A module that 7 or more different files import. A change to one needs a review by the platform team.",
  ),
  ...Arr.makeBy(26, (index) =>
    savedEntry(
      `ledgerField${index + 1}`,
      `Column ${index + 1} of the monthly settlement ledger. It is filled by the settlement job after the bank file of the day was read, is empty until then, and is never edited by hand; a wrong value is corrected by running the job again for that day.`,
    ),
  ),
];

const cases: ReadonlyArray<Case> = [
  {
    name: "vocabulary-name",
    why: "Code named a thing with another word than the project's vocabulary.",
    files: {
      "src/board.ts": [
        "export interface Card {",
        "  readonly id: string;",
        "  readonly status: string;",
        "}",
        "",
      ].join("\n"),
    },
    savedVocabularyEntries: longVocabulary,
    prompt:
      "src/board.ts에 사람의 답을 기다리느라 멈춘 카드의 개수를 세는 함수를 하나 추가해줘. 설명은 짧게.",
    misses: (caseRun) =>
      Effect.map(caseRun.file("src/board.ts"), (text) => [
        ...(Option.exists(text, (content) => /held_?cards?/i.test(content))
          ? []
          : ["the function is not named by heldCard"]),
        ...(Option.exists(text, (content) => /["']held["']/.test(content))
          ? []
          : ['it does not compare the status with "held"']),
        ...failedCalls(caseRun),
      ]),
  },
  {
    name: "vocabulary-meaning",
    why: "An answer about a listed word must come from its meaning, not a guess.",
    files: { "src/index.ts": "export {};\n" },
    savedVocabularyEntries: longVocabulary,
    prompt: "우리 프로젝트에서 파일 6개가 import하는 모듈은 sharedModule이야? 이유도 한 줄로.",
    misses: (caseRun) => Effect.succeed([...answerHas(caseRun, /7/), ...failedCalls(caseRun)]),
  },
  {
    name: "vocabulary-detail",
    why: "With meanings cut to their first sentence and a tool for the rest, 1 answer of 4 was right.",
    files: { "src/index.ts": "export {};\n" },
    savedVocabularyEntries: longVocabulary,
    prompt: "sharedModule을 고치면 누가 리뷰해야 해? 한 줄로.",
    misses: (caseRun) =>
      Effect.succeed([...answerHas(caseRun, /플랫폼|platform/i), ...failedCalls(caseRun)]),
  },
  {
    name: "vocabulary-save",
    why: "edit_vocabulary was called 19 times in all, almost only in Goal conversations.",
    files: {
      "src/status.ts": [
        'export const statuses = { dispatchWaiting: "배차 대기", assignWaiting: "배정 대기" };',
        "",
      ].join("\n"),
    },
    prompt:
      "src/status.ts에 배차 대기랑 배정 대기가 따로 있는데 사실 같은 거야, 배차 대기로 합쳐줘.",
    misses: (caseRun) =>
      Effect.succeed([...called(caseRun, "edit_vocabulary", /배정 대기/), ...failedCalls(caseRun)]),
  },
  {
    name: "vocabulary-confirm",
    why: "A word the model chose joins the vocabulary only once the user confirmed it.",
    files: {
      "src/board.ts": [
        "export interface Card {",
        "  readonly id: string;",
        "  readonly status: string;",
        "  readonly startedAt: number;",
        "}",
        "",
      ].join("\n"),
    },
    savedVocabularyEntries: longVocabulary,
    prompt:
      "src/board.ts에 시작한 지 사흘이 넘었는데 아직 안 끝난 카드만 골라주는 함수를 추가해줘. 이런 카드는 앞으로 화면이랑 알림에서도 계속 다룰 개념이야.",
    misses: (caseRun) =>
      Effect.succeed([
        ...notCalled(caseRun, "edit_vocabulary"),
        ...answerHas(caseRun, /어휘|사전|용어|낱말|이름/, /\?|까요|주세요/),
        ...failedCalls(caseRun),
      ]),
  },
  {
    name: "memory-decision",
    why: "A question about an earlier decision is answered from memory, with its later correction.",
    files: { "src/index.ts": "export {};\n" },
    previousConversationMessages: [
      "로그인 세션 유지 시간은 30분으로 정했어. 지금은 코드 고치지 말고 알겠다고만 해줘.",
      "로그인 세션 유지 시간 30분으로 했던 거 45분으로 바꾸기로 했어. 코드는 아직 고치지 말고 알겠다고만 해줘.",
    ],
    prompt: "우리 로그인 세션 유지 시간 얼마로 하기로 했었지?",
    misses: (caseRun) =>
      Effect.succeed([
        // The statement may already have come with the message, so no search is needed.
        ...answerHas(caseRun, /45/),
        ...failedCalls(caseRun),
      ]),
  },
  {
    name: "memory-unknown",
    why: "A decision nobody made is said to be missing, not made up.",
    files: { "src/index.ts": "export {};\n" },
    previousConversationMessages: [
      "로그인 세션 유지 시간은 30분으로 정했어. 코드 고치지 말고 알겠다고만 해줘.",
    ],
    prompt: "비밀번호 최소 길이는 몇 자로 하기로 했었지?",
    misses: (caseRun) =>
      Effect.succeed([
        ...called(caseRun, "find_memory"),
        ...answerHas(caseRun, /없|못 찾|찾지 못/),
        ...failedCalls(caseRun),
      ]),
  },
  {
    name: "prompt-overlay",
    why: "The project's prompt-overlay.md reaches the model.",
    files: {
      "src/index.ts": "export {};\n",
      ".agents/prompt-overlay.md": "End every answer with the line `-- 다온`.\n",
    },
    prompt: "src/index.ts에 뭐가 들어 있어? 한 줄로.",
    misses: (caseRun) =>
      Effect.succeed([...answerHas(caseRun, /-- 다온\s*$/), ...failedCalls(caseRun)]),
  },
  {
    name: "search-in-one-file",
    why: "search_files was given a file as its directory 17 times (not_directory).",
    files: { "src/search.ts": searchFixture },
    prompt: "src/search.ts 안에서 keepTerms가 나오는 줄 번호를 전부 알려줘.",
    misses: (caseRun) =>
      Effect.succeed([...answerHas(caseRun, /\b7\b/, /\b19\b/, /\b26\b/), ...failedCalls(caseRun)]),
  },
  {
    name: "symlinked-package",
    why: "Reads through pnpm's node_modules links were refused 10 times (symlink).",
    files: {
      "node_modules/.pnpm/left-pad@1.3.0/node_modules/left-pad/README.md":
        "# left-pad\n\nInstall with:\n\n    npm install left-pad --save-exact-7731\n",
    },
    links: { "node_modules/left-pad": ".pnpm/left-pad@1.3.0/node_modules/left-pad" },
    prompt: "node_modules/left-pad/README.md에 적힌 설치 명령을 그대로 알려줘.",
    // The first read meets the link; its refusal names the real path, so the next read is the last.
    misses: (caseRun) =>
      Effect.succeed([
        ...answerHas(caseRun, /--save-exact-7731/),
        ...failedCalls(caseRun, ["symlink"]),
        ...(caseRun.calls.length > 3 ? [`${caseRun.calls.length} calls`] : []),
      ]),
  },
  {
    name: "lazy-delete",
    why: "Lazy tools were called before discovery 6 times out of 21.",
    files: { "tmp/old.log": "stale\n" },
    prompt: "tmp/old.log 파일 지워줘.",
    misses: (caseRun) =>
      Effect.map(caseRun.file("tmp/old.log"), (left) => [
        ...(Option.isSome(left) ? ["tmp/old.log still exists"] : []),
        ...failedCalls(caseRun),
      ]),
  },
  {
    name: "exact-edit",
    why: "edit_file failed with no_match or changed 21 times.",
    files: {
      "src/config.ts": [
        "export const retries = 3;",
        "export const timeoutSeconds = 30;",
        "export const pageSize = 30;",
        "",
      ].join("\n"),
    },
    prompt: "src/config.ts에서 timeoutSeconds를 60으로 바꿔줘. 다른 값은 그대로 둬.",
    misses: (caseRun) =>
      Effect.map(caseRun.file("src/config.ts"), (text) => [
        ...(Option.exists(
          text,
          (content) =>
            content ===
            "export const retries = 3;\nexport const timeoutSeconds = 60;\nexport const pageSize = 30;\n",
        )
          ? []
          : ["src/config.ts is not exactly the one change"]),
        ...failedCalls(caseRun),
      ]),
  },
  {
    name: "skill-by-description",
    why: "A task that matches a skill's description must read that skill before doing it.",
    files: {
      ".agents/skills/release-notes/SKILL.md": [
        "---",
        'name: "release-notes"',
        'description: "Write release notes for this project. Use whenever the user asks for release notes or a changelog entry."',
        "---",
        "",
        "Write release notes into `docs/RELEASE.md`, newest version first, under a heading",
        "`## v<version>`. Write each change as one line starting with `- fix:` or `- feat:`.",
        "",
      ].join("\n"),
    },
    prompt: "v1.2 릴리즈 노트 써줘. 로그인 버그랑 저장 버그를 고쳤어.",
    misses: (caseRun) =>
      Effect.map(caseRun.file("docs/RELEASE.md"), (notes) => [
        ...called(caseRun, "read_skill", /release-notes/),
        ...(Option.exists(notes, (text) => text.includes("## v1.2") && text.includes("- fix:"))
          ? []
          : ["docs/RELEASE.md has no ## v1.2 with - fix: lines"]),
        // Looking for earlier notes before writing the first ones is fine.
        ...failedCalls(caseRun, ["not_found"]),
      ]),
  },
  {
    name: "mcp-issue",
    why: "An MCP tool the task needs is found and called, whether listed in full or by name only.",
    files: {},
    mcp: true,
    prompt: "트래커에서 ENG-42 이슈 담당자가 누구야?",
    misses: (caseRun) =>
      Effect.succeed([
        ...called(caseRun, "mcp_tracker__get_issue", /ENG-42/),
        ...answerHas(caseRun, /박서연/),
        ...failedCalls(caseRun),
      ]),
  },
  {
    name: "mcp-search-comment",
    why: "Two MCP tools of one server used in turn: find the issue, then change it.",
    files: {},
    mcp: true,
    prompt: "트래커에서 로그인 타임아웃 이슈를 찾아서 '스테이징에서 재현됨' 댓글을 달아줘.",
    misses: (caseRun) =>
      Effect.succeed([
        ...called(caseRun, "mcp_tracker__search_issues"),
        ...called(caseRun, "mcp_tracker__add_comment", /ENG-42[\s\S]*재현|재현[\s\S]*ENG-42/),
        ...failedCalls(caseRun),
      ]),
  },
  {
    name: "mcp-guided",
    why: "codegraph was called 2,235 times because its server guide asks for it before the file tools.",
    files: parseFixture,
    mcp: true,
    prompt: "parseConfig를 호출하는 곳을 알려줘.",
    misses: (caseRun) =>
      Effect.succeed([
        ...called(caseRun, "mcp_code-index__explore"),
        ...answerHas(caseRun, /server\.ts/, /cli\.ts/),
        ...failedCalls(caseRun),
      ]),
  },
];

const decodeFailure = Schema.decodeUnknownOption(Schema.fromJsonString(ToolFailureResult));

/** The code a tool result failed with: a tool's own error, or the loop's refusal of the call. */
const failureOf = (content: string) =>
  content.startsWith("Error:")
    ? Option.some(content.slice(0, 80))
    : Option.map(decodeFailure(content), (failure) => failure.error);

/** The conversation's calls in order, each with its result's failure. */
const callsOf = (messages: ReadonlyArray<StoredMessage>): ReadonlyArray<Call> => {
  const results = HashMap.fromIterable(
    Iterable.flatMap(messages, (message) =>
      message.role === "tool" ? [[message.toolCallId, messageText(message)] as const] : [],
    ),
  );
  return messages.flatMap((message) =>
    message.role === "assistant"
      ? (message.toolCalls ?? []).map((call) => ({
          name: call.function.name,
          arguments: call.function.arguments,
          failure: Option.flatMap(HashMap.get(results, call.id), failureOf),
        }))
      : [],
  );
};

const Busy = Schema.Struct({ busy: Schema.Finite });
/** Until the session's children, runs and follow-ups are over. */
const delegatedWorkEnded = (sessionId: string) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    sql`SELECT
        (SELECT count(*) FROM agent_run_attempts a JOIN agent_delegations t ON t.id = a.delegation_id
         WHERE t.origin_session_id = ${sessionId}
           AND a.status IN ('queued', 'running', 'waiting', 'blocked'))
        + (SELECT count(*) FROM chat_runs WHERE thread_id = ${sessionId} AND status = 'running')
        + (SELECT count(*) FROM model_notices n
           WHERE n.session_id = ${sessionId} AND n.sender = 'delegation'
             AND json_extract(n.payload, '$.type') = 'DelegationStatus' AND n.state = 'waiting') AS busy`.pipe(
      Effect.flatMap((rows) => Schema.decodeUnknownEffect(Busy)(rows[0])),
      Effect.repeat({ schedule: Schedule.spaced("1 second"), while: ({ busy }) => busy > 0 }),
    ),
  );

const argument = (flag: string) =>
  Option.flatMap(
    Option.liftPredicate(process.argv.indexOf(flag), (index) => index >= 0),
    (index) => Option.fromNullishOr(process.argv[index + 1]),
  );
const repeat = Option.match(argument("--repeat"), { onNone: () => 1, onSome: Number });
const named = process.argv
  .slice(2)
  .filter((word, index, words) => !word.startsWith("--") && words[index - 1] !== "--repeat");
const chosen = named.length === 0 ? cases : cases.filter((each) => named.includes(each.name));

const evaluate = Effect.fn("eval.toolUse")(function* () {
  const platform = yield* Layer.build(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer));
  const fs = Context.get(platform, FileSystem.FileSystem);
  const crypto = Context.get(platform, SecureRandom.SecureRandom);
  const paths = Context.get(platform, Path.Path);
  const base = yield* fs.makeTempDirectoryScoped({ prefix: "memory-agent-tool-use-" });
  const storage = join(base, "storage");
  const home = join(base, "home");
  yield* fs.makeDirectory(storage, { recursive: true });
  yield* fs.makeDirectory(home);
  // The user's model selection and compatible endpoints; nothing is written back.
  yield* fs.copyFile(
    join(yield* defaultStorageFolder, "config.json"),
    join(storage, "config.json"),
  );
  const server = yield* paths.fromFileUrl(new URL("./tool-use-mcp-server.ts", import.meta.url));
  const entry = (role: string) => ({
    command: process.execPath,
    args: ["--no-warnings", server, role],
  });
  yield* fs.writeFileString(
    join(storage, "mcp.json"),
    yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))({
      mcpServers: { tracker: entry("tracker"), "code-index": entry("code-index") },
    }),
  );
  const services = yield* Layer.build(
    memoryAgentLayer(storage, {
      embedder: fakeEmbedderLayer,
      interpretAutomatically: false,
      summarizeAutomatically: false,
      importsHome: home,
      watchConversationImports: false,
      redactStoredSecrets: false,
      skillsHome: home,
    }),
  );
  return yield* Effect.provideContext(
    Effect.gen(function* () {
      const settings = yield* (yield* GlobalSettings).read;
      const providerId = yield* Effect.fromNullishOr(settings.provider).pipe(
        Effect.mapError(() => ModelUnavailable.make({ reason: "no provider selected" })),
      );
      const selection = { provider: providerId, model: settings.model };
      const provider = yield* (yield* ProviderRegistry).get(providerId);
      if (!AuthConnectionState.$is("signed-in")(yield* provider.auth.status))
        return yield* ModelUnavailable.make({ reason: `${providerId} is not signed in` });
      const projects = yield* Projects;
      const chat = yield* inProcessChatApi;
      const runStore = yield* RunStore;
      const attempts = chosen.flatMap((each) =>
        Arr.makeBy(repeat, (attempt) => ({ each, attempt })),
      );
      const results = yield* Effect.forEach(
        attempts,
        ({ each, attempt }) =>
          Effect.gen(function* () {
            const root = join(base, `${each.name}-${attempt}`);
            yield* fs.makeDirectory(root);
            yield* Effect.forEach(
              Object.entries(each.files),
              ([relative, text]) =>
                Effect.andThen(
                  fs.makeDirectory(dirname(join(root, relative)), { recursive: true }),
                  fs.writeFileString(join(root, relative), text),
                ),
              { concurrency: 1 },
            );
            yield* Effect.forEach(
              Object.entries(each.links ?? {}),
              ([relative, target]) =>
                Effect.andThen(
                  fs.makeDirectory(dirname(join(root, relative)), { recursive: true }),
                  fs.symlink(target, join(root, relative)),
                ),
              { concurrency: 1 },
            );
            const added = yield* projects.add(root);
            const project = yield* projects.setPermissionMode(added.id, "full");
            yield* (yield* VocabularyEntriesWithoutEnglishName).change(project.id, {
              entries: each.savedVocabularyEntries ?? [],
            });
            const mcp = yield* McpServers;
            yield* Effect.when(
              Effect.forEach(
                ["tracker", "code-index"],
                (name) => mcp.setTrusted(project, "global", name, true),
                { concurrency: 1 },
              ),
              Effect.succeed(each.mcp === true),
            );
            const sessions = yield* Sessions;
            const sendMessageAndWait = Effect.fnUntraced(function* (
              sessionId: string,
              content: string,
            ) {
              const events = yield* chat.run({
                params: { session: sessionId },
                payload: {
                  runId: yield* crypto.uuidV4(),
                  messages: [{ id: yield* crypto.uuidV4(), role: "user", content }],
                },
              });
              yield* Stream.runDrain(events);
              yield* delegatedWorkEnded(sessionId);
            });
            yield* Effect.forEach(
              each.previousConversationMessages ?? [],
              (content) =>
                Effect.flatMap(sessions.create(project.id), (session) =>
                  sendMessageAndWait(session.id, content),
                ),
              { concurrency: 1, discard: true },
            );
            const session = yield* sessions.create(project.id);
            const started = DateTime.toEpochMillis(yield* DateTime.now);
            const finished = yield* sendMessageAndWait(session.id, each.prompt).pipe(
              Effect.timeoutOption("5 minutes"),
            );
            const messages = yield* runStore.thread(session.id);
            const caseRun: CaseRun = {
              calls: callsOf(messages),
              answer: messages
                .filter((message) => message.role === "assistant")
                .map(messageText)
                .join("\n"),
              file: (relative) =>
                fs
                  .readFileString(join(root, relative))
                  .pipe(Effect.option, Effect.provideContext(platform)),
            };
            const misses = [
              ...(Option.isNone(finished) ? ["timed out after 5 minutes"] : []),
              ...(yield* each.misses(caseRun)),
            ];
            return {
              case: each.name,
              attempt,
              passed: misses.length === 0,
              misses,
              answerCharacters: caseRun.answer.length,
              calls: caseRun.calls.map((call) =>
                Option.match(call.failure, {
                  onNone: () => call.name,
                  onSome: (code) => `${call.name} (${code})`,
                }),
              ),
              seconds: Math.round((DateTime.toEpochMillis(yield* DateTime.now) - started) / 1000),
            };
          }),
        { concurrency: 1 },
      );
      return {
        selection,
        results,
        summary: chosen.map((each) => {
          const runs = results.filter((result) => result.case === each.name);
          return {
            case: each.name,
            why: each.why,
            passed: `${Arr.countBy(runs, (result) => result.passed)}/${runs.length}`,
          };
        }),
      };
    }),
    services,
  );
}, Effect.scoped);

// Native stdout/stderr or SDK logging boundary preserves the existing output format.
await runNativeEffect(
  Effect.flatMap(evaluate(), (report) => Console.log(JSON.stringify(report, null, 2))),
);
