import { Function as EffectFunction } from "effect";
import { isTruthy } from "../truthy.ts";
import type { MessageDescriptor } from "@lingui/core";
import { msg } from "@lingui/core/runtime-macro";
import { GoalTaskEdit, PlanEdit } from "../goals/contracts.ts";
import { i18n } from "../i18n.ts";
import { JsonValue } from "../json.ts";
import { path } from "../runtime/synchronous-path.ts";
import { scriptLines } from "../shell/script-text.ts";
import { readDeferredToolsName } from "../tools/deferred.ts";
import type { ToolKind } from "@agentclientprotocol/sdk";
import { Array as Arr, HashMap, HashSet, Match, Option, Predicate, Schema } from "effect";

/** How an editor should show one of the agent's tools: a title and an ACP tool kind. */
export interface ToolView {
  readonly title: string;
  readonly kind: ToolKind;
}

/** A built-in tool's view before its title is resolved in the active locale. */
interface ToolViewMessage {
  readonly title: MessageDescriptor;
  readonly kind: ToolKind;
}

/** Tool call titles the editor shows, keyed by tool name. */
const titles = {
  find_memory: msg({ message: "메모리 검색", comment: "Tool call title in the editor" }),
  read_evidence: msg({ message: "원문 읽기", comment: "Tool call title in the editor" }),
  trace_evidence: msg({ message: "근거 추적", comment: "Tool call title in the editor" }),
  list_files: msg({ message: "파일 목록", comment: "Tool call title in the editor" }),
  search_files: msg({ message: "파일 내용 검색", comment: "Tool call title in the editor" }),
  read_file: msg({ message: "파일 읽기", comment: "Tool call title in the editor" }),
  write_file: msg({ message: "파일 쓰기", comment: "Tool call title in the editor" }),
  edit_file: msg({ message: "파일 편집", comment: "Tool call title in the editor" }),
  delete_file: msg({ message: "파일 삭제", comment: "Tool call title in the editor" }),
  list_outside_files: msg({
    message: "프로젝트 밖 파일 목록",
    comment: "Tool call title in the editor",
  }),
  read_outside_file: msg({
    message: "프로젝트 밖 파일 읽기",
    comment: "Tool call title in the editor",
  }),
  search_outside_file: msg({
    message: "프로젝트 밖 파일 검색",
    comment: "Tool call title in the editor",
  }),
  run_shell: msg({ message: "셸 실행", comment: "Tool call title in the editor" }),
  save_shell_skill: msg({ message: "셸 스킬 저장", comment: "Tool call title in the editor" }),
  save_code_skill: msg({ message: "코드 스킬 저장", comment: "Tool call title in the editor" }),
  run_skill: msg({ message: "코드 스킬 실행", comment: "Tool call title in the editor" }),
  run_command: msg({ message: "명령 실행", comment: "Tool call title in the editor" }),
  edit_project_commands: msg({
    message: "프로젝트 명령 편집",
    comment: "Tool call title in the editor",
  }),
  edit_vocabulary: msg({
    message: "프로젝트 어휘 편집",
    comment: "Tool call title in the editor",
  }),
  run_code: msg({ message: "코드 실행", comment: "Tool call title in the editor" }),
  write_outside_file: msg({
    message: "프로젝트 밖 파일 쓰기",
    comment: "Tool call title in the editor",
  }),
  delete_outside_file: msg({
    message: "프로젝트 밖 파일 삭제",
    comment: "Tool call title in the editor",
  }),
  kagi_search: msg({ message: "웹 검색", comment: "Tool call title in the editor" }),
  kagi_extract: msg({ message: "웹 페이지 읽기", comment: "Tool call title in the editor" }),
  find_skill: msg({ message: "skill 찾기", comment: "Tool call title in the editor" }),
  read_skill: msg({ message: "skill 읽기", comment: "Tool call title in the editor" }),
  run_subagent: msg({ message: "서브에이전트 실행", comment: "Tool call title in the editor" }),
  message_subagent: msg({
    message: "서브에이전트에게 메시지 보내기",
    comment: "Tool call title in the editor",
  }),
  delegate_to_agent: msg({
    message: "외부 에이전트에게 맡기기",
    comment: "Tool call title in the editor",
  }),
  read_tool_result: msg({ message: "도구 결과 읽기", comment: "Tool call title in the editor" }),
  web_search: msg({ message: "웹 검색", comment: "Tool call title in the editor" }),
  read_web_page: msg({ message: "웹 페이지 읽기", comment: "Tool call title in the editor" }),
  edit_memo: msg({ message: "에이전트 진행 메모 편집", comment: "Tool call title in the editor" }),
  get_background_result: msg({
    message: "백그라운드 작업 결과 읽기",
    comment: "Tool call title in the editor",
  }),
  cancel_background_task: msg({
    message: "백그라운드 작업 중지",
    comment: "Tool call title in the editor",
  }),
  resume_subagent: msg({
    message: "서브에이전트 다시 실행",
    comment: "Tool call title in the editor",
  }),
  read_subagent_reports: msg({
    message: "서브에이전트 보고 읽기",
    comment: "Tool call title in the editor",
  }),
  notify_session: msg({
    message: "다른 대화에 메시지 남기기",
    comment: "Tool call title in the editor",
  }),
  start_new_goal: msg({ message: "새 Goal 시작", comment: "Tool call title in the editor" }),
  write_goal: msg({ message: "Goal 쓰기", comment: "Tool call title in the editor" }),
  edit_goal: msg({ message: "Goal 편집", comment: "Tool call title in the editor" }),
  write_plan: msg({ message: "Plan 쓰기", comment: "Tool call title in the editor" }),
  edit_plan: msg({ message: "Plan 편집", comment: "Tool call title in the editor" }),
  close_plan: msg({ message: "Plan 닫기", comment: "Tool call title in the editor" }),
  read_goal_board: msg({ message: "Goal 보드 읽기", comment: "Tool call title in the editor" }),
  goalTaskEdit: msg({ message: "Goal 태스크 편집", comment: "Tool call title in the editor" }),
  goalTaskStatus: msg({
    message: "Goal 태스크 상태 변경",
    comment: "Tool call title in the editor",
  }),
  edit_goal_board: msg({ message: "Goal 보드", comment: "Tool call title in the editor" }),
  read_domain_questions: msg({
    message: "도메인 질문 읽기",
    comment: "Tool call title in the editor",
  }),
  edit_domain_questions: msg({
    message: "도메인 질문 편집",
    comment: "Tool call title in the editor",
  }),
  read_wiki: msg({ message: "위키 읽기", comment: "Tool call title in the editor" }),
  edit_wiki_overlay: msg({ message: "위키 편집", comment: "Tool call title in the editor" }),
  read_plan_code_dependency_analysis: msg({
    message: "코드 의존 관계 분석",
    comment: "Tool call title in the editor",
  }),
  read_deferred_tools: msg({ message: "도구 찾기", comment: "Tool call title in the editor" }),
} satisfies Readonly<Record<string, MessageDescriptor>>;

const views = HashMap.fromIterable<string, ToolViewMessage>([
  // t3code shows a `search` call as a search of files, so a search of anything else is `other`.
  ["find_memory", { title: titles.find_memory, kind: "other" }],
  ["read_evidence", { title: titles.read_evidence, kind: "read" }],
  ["trace_evidence", { title: titles.trace_evidence, kind: "read" }],
  ["list_files", { title: titles.list_files, kind: "search" }],
  ["search_files", { title: titles.search_files, kind: "search" }],
  ["read_file", { title: titles.read_file, kind: "read" }],
  ["write_file", { title: titles.write_file, kind: "edit" }],
  ["edit_file", { title: titles.edit_file, kind: "edit" }],
  ["delete_file", { title: titles.delete_file, kind: "delete" }],
  ["list_outside_files", { title: titles.list_outside_files, kind: "search" }],
  ["read_outside_file", { title: titles.read_outside_file, kind: "read" }],
  ["search_outside_file", { title: titles.search_outside_file, kind: "search" }],
  // Calls recorded before shell skills replaced it.
  ["run_shell", { title: titles.run_shell, kind: "execute" }],
  // Calls recorded before code skills replaced it.
  ["save_shell_skill", { title: titles.save_shell_skill, kind: "edit" }],
  ["save_code_skill", { title: titles.save_code_skill, kind: "edit" }],
  ["run_skill", { title: titles.run_skill, kind: "execute" }],
  ["run_command", { title: titles.run_command, kind: "execute" }],
  ["edit_project_commands", { title: titles.edit_project_commands, kind: "other" }],
  ["edit_vocabulary", { title: titles.edit_vocabulary, kind: "other" }],
  ["run_code", { title: titles.run_code, kind: "execute" }],
  ["write_outside_file", { title: titles.write_outside_file, kind: "edit" }],
  ["delete_outside_file", { title: titles.delete_outside_file, kind: "delete" }],
  // With the `variant` of `toolRawInput`, t3code shows these as searches of the web, not of files.
  ["kagi_search", { title: titles.kagi_search, kind: "search" }],
  ["kagi_extract", { title: titles.kagi_extract, kind: "fetch" }],
  ["find_skill", { title: titles.find_skill, kind: "other" }],
  ["read_skill", { title: titles.read_skill, kind: "read" }],
  ["run_subagent", { title: titles.run_subagent, kind: "other" }],
  // Calls recorded before run_subagent took a helper name.
  ["message_subagent", { title: titles.message_subagent, kind: "other" }],
  ["delegate_to_agent", { title: titles.delegate_to_agent, kind: "other" }],
  ["read_tool_result", { title: titles.read_tool_result, kind: "read" }],
  ["web_search", { title: titles.web_search, kind: "search" }],
  ["read_web_page", { title: titles.read_web_page, kind: "fetch" }],
  ["edit_memo", { title: titles.edit_memo, kind: "other" }],
  ["get_background_result", { title: titles.get_background_result, kind: "other" }],
  ["cancel_background_task", { title: titles.cancel_background_task, kind: "other" }],
  ["resume_subagent", { title: titles.resume_subagent, kind: "other" }],
  ["read_subagent_reports", { title: titles.read_subagent_reports, kind: "other" }],
  ["notify_session", { title: titles.notify_session, kind: "other" }],
  ["start_new_goal", { title: titles.start_new_goal, kind: "other" }],
  ["write_goal", { title: titles.write_goal, kind: "other" }],
  ["edit_goal", { title: titles.edit_goal, kind: "other" }],
  ["write_plan", { title: titles.write_plan, kind: "other" }],
  ["edit_plan", { title: titles.edit_plan, kind: "other" }],
  ["close_plan", { title: titles.close_plan, kind: "other" }],
  ["read_goal_board", { title: titles.read_goal_board, kind: "other" }],
  ["edit_goal_board", { title: titles.edit_goal_board, kind: "other" }],
  ["read_domain_questions", { title: titles.read_domain_questions, kind: "other" }],
  ["edit_domain_questions", { title: titles.edit_domain_questions, kind: "other" }],
  ["read_wiki", { title: titles.read_wiki, kind: "other" }],
  ["edit_wiki_overlay", { title: titles.edit_wiki_overlay, kind: "other" }],
  [
    "read_plan_code_dependency_analysis",
    { title: titles.read_plan_code_dependency_analysis, kind: "other" },
  ],
  [readDeferredToolsName, { title: titles.read_deferred_tools, kind: "other" }],
]);

export function toolView(name: string): ToolView {
  return Option.match(HashMap.get(views, name), {
    onSome: ({ title, kind }): ToolView => ({ title: i18n._(title), kind }),
    onNone: (): ToolView => {
      const mcp = /^mcp_([A-Za-z0-9_-]+?)__(.+)$/.exec(name);
      return { title: isTruthy(mcp) ? `MCP ${mcp[1]} · ${mcp[2]}` : name, kind: "other" };
    },
  });
}

/** A detail as it fits in a title: on one line, and cut when long. */
const shortened = (detail: string) => {
  const line = detail.trim().replace(/\s*\n\s*/g, " ");
  return line.length > 80 ? `${line.slice(0, 77)}…` : line;
};

const PathArguments = Schema.fromJsonString(
  Schema.Struct({
    path: Schema.optional(Schema.String),
    command: Schema.optional(Schema.String),
    script: Schema.optional(Schema.String),
    query: Schema.optional(Schema.String),
    request: Schema.optional(Schema.String),
  }),
);
const decodePathArguments = Schema.decodeUnknownOption(PathArguments);

/** A short detail for the title: the path, command, script's first line, query or task. */
function toolDetail(argumentsJson: string): string | null {
  return Option.match(decodePathArguments(argumentsJson), {
    onNone: () => null,
    onSome: (args) => {
      const scriptStart = args.script === undefined ? undefined : scriptLines(args.script)[0];
      const detail = args.path ?? args.command ?? scriptStart ?? args.query ?? args.request ?? null;
      return detail === null ? null : shortened(detail);
    },
  });
}

const text = Schema.optionalKey(Schema.String);
const texts = Schema.optionalKey(Schema.Array(Schema.String));

/** Reads what a call is about from its arguments; none when they do not say. */
const subjectsOf =
  <A>(
    parameters: Schema.Codec<A, JsonValue>,
    subjects: (args: A) => ReadonlyArray<string | undefined>,
  ) =>
  (argumentsJson: string): ReadonlyArray<string> =>
    Option.match(Schema.decodeOption(Schema.fromJsonString(parameters))(argumentsJson), {
      onNone: () => [],
      onSome: (args) => subjects(args).filter(Predicate.isNotUndefined),
    });

/** One change of a Goal, Plan, board, question or wiki entry: what it does and to what. */
const EditSubject = Schema.Struct({
  action: Schema.String,
  kind: text,
  goalTaskId: text,
  goalTaskIds: texts,
  goalTask: Schema.optionalKey(Schema.Struct({ title: Schema.String })),
  expectedResultId: text,
  statement: text,
  text,
  summary: text,
  questionId: text,
  question: Schema.optionalKey(
    Schema.Union([Schema.String, Schema.Struct({ question: Schema.String })]),
  ),
  page: Schema.optionalKey(Schema.Struct({ slug: Schema.String })),
  rule: Schema.optionalKey(Schema.Struct({ slug: Schema.String })),
  article: Schema.optionalKey(Schema.Struct({ slug: Schema.String })),
  adr: Schema.optionalKey(Schema.Struct({ adrId: Schema.String })),
  entry: Schema.optionalKey(Schema.Struct({ koreanName: Schema.String })),
  slug: text,
  adrId: text,
  koreanName: text,
});
const editSubject = (edit: typeof EditSubject.Type) =>
  [
    edit.action,
    edit.kind,
    edit.goalTaskId ??
      edit.goalTaskIds?.join(" ") ??
      edit.goalTask?.title ??
      edit.expectedResultId ??
      edit.statement ??
      edit.text ??
      edit.summary ??
      (Predicate.isString(edit.question) ? edit.question : edit.question?.question) ??
      edit.questionId ??
      (edit.page ?? edit.rule ?? edit.article)?.slug ??
      edit.adr?.adrId ??
      edit.entry?.koreanName ??
      edit.slug ??
      edit.adrId ??
      edit.koreanName,
  ]
    .filter(Predicate.isNotUndefined)
    .join(" ");
const Edits = Schema.Struct({
  summary: text,
  edits: Schema.optionalKey(Schema.Array(EditSubject)),
});
const editsSubjects = subjectsOf(Edits, ({ summary, edits = [] }) => [
  summary,
  ...edits.map(editSubject),
]);
const editSubjects = subjectsOf(Schema.Struct({ edit: EditSubject }), ({ edit }) => [
  editSubject(edit),
]);
const directorySubjects = subjectsOf(
  Schema.Struct({ directory: text, path: text, glob: text }),
  ({ directory, path: listed, glob }) => [
    [directory ?? listed, glob].filter(Predicate.isNotUndefined).join("/") || undefined,
  ],
);
const idSubjects = subjectsOf(Schema.Struct({ id: Schema.String }), ({ id }) => [id]);
const nameSubjects = subjectsOf(Schema.Struct({ name: Schema.String, file: text }), (skill) => [
  skill.name,
  skill.file,
]);
const querySubjects = subjectsOf(Schema.Struct({ query: Schema.String }), ({ query }) => [query]);
const taskSubjects = subjectsOf(Schema.Struct({ taskId: Schema.String }), ({ taskId }) => [taskId]);
const delegationSubjects = subjectsOf(
  Schema.Struct({ delegationId: Schema.String }),
  ({ delegationId }) => [delegationId],
);
/** An entry taken off a list, as a title tells it from one put on. */
const removed = (entry: string) => `-${entry}`;
const vocabularySubjects = subjectsOf(
  Schema.Struct({
    entries: Schema.optionalKey(Schema.Array(Schema.Struct({ koreanName: Schema.String }))),
    remove: texts,
  }),
  ({ entries = [], remove = [] }) => [
    ...entries.map(({ koreanName }) => koreanName),
    ...remove.map(removed),
  ],
);

/** What a call is about, by tool, for the tools whose title keeps their name beside it. */
const subjectReaders = HashMap.fromIterable<
  string,
  (argumentsJson: string) => ReadonlyArray<string>
>([
  ["find_memory", querySubjects],
  ["read_evidence", idSubjects],
  ["trace_evidence", idSubjects],
  [
    "read_tool_result",
    subjectsOf(Schema.Struct({ id: Schema.String, search: text }), ({ id, search }) => [
      search ?? id,
    ]),
  ],
  ["list_files", directorySubjects],
  ["list_outside_files", directorySubjects],
  ["find_skill", querySubjects],
  ["read_skill", nameSubjects],
  ["run_skill", nameSubjects],
  ["save_code_skill", nameSubjects],
  [
    "run_code",
    subjectsOf(Schema.Struct({ code: Schema.String }), ({ code }) => [
      code.split("\n").find((line) => line.trim() !== ""),
    ]),
  ],
  // t3code puts what was searched for after the title itself.
  ["kagi_search", () => []],
  ["web_search", () => []],
  ["read_web_page", subjectsOf(Schema.Struct({ url: Schema.String }), ({ url }) => [url])],
  [
    "kagi_extract",
    subjectsOf(Schema.Struct({ urls: Schema.Array(Schema.String) }), ({ urls }) => urls),
  ],
  [
    readDeferredToolsName,
    subjectsOf(
      Schema.Struct({ toolNames: Schema.Array(Schema.String) }),
      ({ toolNames }) => toolNames,
    ),
  ],
  [
    "edit_project_commands",
    subjectsOf(
      Schema.Struct({
        commands: Schema.optionalKey(Schema.Array(Schema.Struct({ command: Schema.String }))),
        remove: texts,
      }),
      ({ commands = [], remove = [] }) => [
        ...commands.map(({ command }) => command),
        ...remove.map(removed),
      ],
    ),
  ],
  ["edit_vocabulary", vocabularySubjects],
  [
    "edit_memo",
    subjectsOf(
      Schema.Struct({
        add: Schema.optionalKey(Schema.Array(Schema.Struct({ text: Schema.String }))),
        replace: Schema.optionalKey(Schema.Array(Schema.Struct({ text: Schema.String }))),
        remove: texts,
      }),
      ({ add = [], replace = [], remove = [] }) => [
        ...[...add, ...replace].map((entry) => entry.text),
        ...remove.map(removed),
      ],
    ),
  ],
  ["get_background_result", taskSubjects],
  ["cancel_background_task", taskSubjects],
  ["resume_subagent", delegationSubjects],
  [
    "read_subagent_reports",
    subjectsOf(
      Schema.Struct({ attempts: Schema.Array(Schema.Struct({ delegationId: Schema.String })) }),
      ({ attempts }) => attempts.map(({ delegationId }) => delegationId),
    ),
  ],
  ["notify_session", subjectsOf(Schema.Struct({ body: Schema.String }), ({ body }) => [body])],
  [
    "start_new_goal",
    subjectsOf(Schema.Struct({ goal: Schema.Struct({ statement: Schema.String }) }), ({ goal }) => [
      goal.statement,
    ]),
  ],
  [
    "write_goal",
    subjectsOf(Schema.Struct({ statement: Schema.String }), ({ statement }) => [statement]),
  ],
  ["edit_goal", editsSubjects],
  ["write_plan", editsSubjects],
  ["close_plan", subjectsOf(Schema.Struct({ reason: Schema.String }), ({ reason }) => [reason])],
  ["edit_domain_questions", editSubjects],
  ["edit_wiki_overlay", editSubjects],
]);

const JsonArguments = Schema.Record(Schema.String, JsonValue);
/** An MCP call's first argument that is text; its server alone knows what its arguments mean. */
const mcpSubjects = subjectsOf(JsonArguments, (args) => [
  Object.values(args).find(Predicate.isString),
]);

const decodeArguments = Schema.decodeUnknownOption(Schema.fromJsonString(JsonArguments));
/** The argument that holds the program a tool runs. */
const programArguments = HashMap.make(["run_command", "script"], ["run_code", "code"]);
/** The tools that search the web, whose calls say so in a `variant`: ACP has no kind for that. */
const webSearches = HashSet.make("kagi_search", "web_search");

/**
 * A call's `rawInput` for the editor: its arguments as an object, which editors read fields from,
 * or the text the model wrote when that is not one. A tool that runs a program gives the whole
 * program as `command`, the name editors read a command under.
 */
export const toolRawInput: {
  (argumentsJson: string): (name: string) => ReturnType<typeof toolRawInputBody>;
} & typeof toolRawInputBody = EffectFunction.dual(2, toolRawInputBody);
function toolRawInputBody(name: string, argumentsJson: string) {
  return Option.match(decodeArguments(argumentsJson), {
    onNone: () => argumentsJson,
    onSome: (args) =>
      Option.match(HashMap.get(programArguments, name), {
        onNone: () => (HashSet.has(webSearches, name) ? { ...args, variant: "web_search" } : args),
        onSome: (program) =>
          Object.fromEntries(
            Object.entries(args).map(([key, value]) => [key === program ? "command" : key, value]),
          ),
      }),
  });
}

const readPlanEdit = Schema.decodeUnknownOption(Schema.fromJsonString(PlanEdit));
const isGoalTaskEdit = Schema.is(GoalTaskEdit);
const readBoardAction = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ edit: EditSubject })),
);

const withSubjects = (title: string, subjects: ReadonlyArray<string>) =>
  Arr.isReadonlyArrayNonEmpty(subjects) ? `${title} · ${shortened(subjects.join(", "))}` : title;

const planEditTitle = ({ summary, status, risks, openQuestions, edits = [] }: PlanEdit) => {
  const onlyGoalTasks =
    summary === undefined &&
    status === undefined &&
    risks === undefined &&
    openQuestions === undefined &&
    edits.length > 0 &&
    edits.every(isGoalTaskEdit);
  return withSubjects(
    i18n._(onlyGoalTasks ? titles.goalTaskEdit : titles.edit_plan),
    [summary, ...edits.map(editSubject)].filter(Predicate.isNotUndefined),
  );
};

const boardActionTitle = ({ edit }: { readonly edit: typeof EditSubject.Type }) => {
  const title = Match.value(edit.action).pipe(
    Match.whenOr("split", "merge", "insert_prerequisite", () => titles.edit_plan),
    Match.whenOr("move", "requeue", "cancel", () => titles.goalTaskStatus),
    Match.orElse(() => titles.edit_goal_board),
  );
  return withSubjects(i18n._(title), [editSubject(edit)]);
};

/**
 * The editor's title for a call. A tool that reads or changes files, runs a command or searches
 * them shows its {@link toolDetail} alone; any other keeps its own title and adds what the call is
 * about.
 */
export const toolTitle: {
  (argumentsJson: string): (name: string) => string;
  (name: string, argumentsJson: string): string;
} = EffectFunction.dual(2, (name: string, argumentsJson: string): string => {
  const { title } = toolView(name);
  if (name === "edit_plan") {
    return Option.match(readPlanEdit(argumentsJson), {
      onNone: () => title,
      onSome: planEditTitle,
    });
  }
  if (name === "edit_goal_board") {
    return Option.match(readBoardAction(argumentsJson), {
      onNone: () => title,
      onSome: boardActionTitle,
    });
  }
  const reader = Option.orElse(HashMap.get(subjectReaders, name), () =>
    Option.liftPredicate(mcpSubjects, () => name.startsWith("mcp_")),
  );
  return Option.match(reader, {
    onNone: () => toolDetail(argumentsJson) ?? title,
    onSome: (subjects) => withSubjects(title, subjects(argumentsJson)),
  });
});

/** Absolute paths a call touches, for editors that follow along. Project-relative ones are resolved. */
export const toolLocations: {
  (projectRoot: string): (argumentsJson: string) => ReturnType<typeof toolLocationsBody>;
} & typeof toolLocationsBody = EffectFunction.dual(2, toolLocationsBody);
function toolLocationsBody(argumentsJson: string, projectRoot: string) {
  return Option.match(decodePathArguments(argumentsJson), {
    onNone: () => [],
    // path.resolve() keeps an absolute path (`/x`, `C:\x`) and joins a relative one to the project,
    // normalizing separators and `..` for this platform.
    onSome: (args) =>
      args.path === undefined ? [] : [{ path: path.resolve(projectRoot, args.path) }],
  });
}
