import { msg } from "@lingui/core/runtime-macro";
import { Function as EffectFunction, Match, Option, Predicate, Schema } from "effect";
import { i18n } from "../i18n.ts";
import { JsonValue } from "../json.ts";
import { optionalProperty } from "../optional-property.ts";
import { outputText } from "../shell/output-text.ts";
import { toolView } from "./tool-view.ts";

/** Most of a tool's result an editor is shown, in characters. */
const maxToolOutput = 4_000;

const cut = (text: string) =>
  text.length > maxToolOutput ? `${text.slice(0, maxToolOutput)}\n…` : text;

/** A tool's result as an editor shows it. */
export interface ToolResultView {
  /** What the tool answered, as text a person reads instead of the JSON the model reads. */
  readonly text: string;
  /** The call ran, but what it ran did not succeed: a command that exited with another code than 0. */
  readonly failed: boolean;
  /** What t3code reads apart from the text: a command's exit code, the pages a web search found. */
  readonly rawOutput: Option.Option<JsonValue>;
}

const shown = (text: string): ToolResultView => ({
  text: cut(text),
  failed: false,
  rawOutput: Option.none(),
});

/** Reads a result of one shape; none when it is of another. */
const resultOf =
  <A>(result: Schema.Codec<A, JsonValue>, view: (decoded: A) => ToolResultView) =>
  (content: string) =>
    Option.map(Schema.decodeOption(Schema.fromJsonString(result))(content), view);

const timedOut = msg`실행이 시간 제한을 넘어 중지되었습니다.`;

const commandResult = resultOf(
  Schema.Struct({
    status: Schema.Literals(["succeeded", "failed", "timed_out", "cancelled"]),
    exitCode: Schema.NullOr(Schema.Finite),
    stdout: Schema.String,
    stderr: Schema.String,
  }),
  ({ status, exitCode, stdout, stderr }) => {
    const stopped = {
      succeeded: "",
      failed: "",
      timed_out: i18n._(timedOut),
      cancelled: i18n._(msg`명령이 취소되었습니다.`),
    }[status];
    // Kept whole: a command's output was cut to its start and end when it was read.
    const text = outputText({ stdout: outputText({ stdout, stderr }), stderr: stopped });
    return {
      text,
      failed: status !== "succeeded",
      rawOutput: Option.some({
        output: text,
        ...optionalProperty("exitCode", exitCode ?? undefined),
      }),
    };
  },
);

/** A command that went on in the background, or ended there without a result of its own. */
const backgroundResult = resultOf(
  Schema.Struct({
    taskId: Schema.String,
    status: Schema.Literals(["running", "failed", "cancelled", "interrupted"]),
    result: Schema.optionalKey(Schema.NullOr(Schema.String)),
  }),
  ({ taskId, status, result }) => ({
    ...shown(
      status === "running"
        ? i18n._(msg`백그라운드에서 계속 실행 중입니다. (${{ taskId }})`)
        : (result ?? i18n._(msg`백그라운드 실행이 끝나지 못했습니다. (${{ taskId }})`)),
    ),
    failed: status !== "running",
  }),
);

const valueText = (value: JsonValue) =>
  Predicate.isString(value) ? value : JSON.stringify(value, null, 2);

const programLogs = { logs: Schema.Array(Schema.String) };
const programResult = resultOf(
  Schema.Union([
    Schema.Struct({
      ...programLogs,
      status: Schema.Literal("returned"),
      value: JsonValue,
    }),
    Schema.Struct({ ...programLogs, status: Schema.Literal("threw"), error: Schema.String }),
    Schema.Struct({ ...programLogs, status: Schema.Literal("timed_out") }),
  ]),
  (result) => {
    const ended = Match.value(result).pipe(
      Match.discriminatorsExhaustive("status")({
        returned: ({ value }) => (value === null ? [] : [valueText(value)]),
        threw: ({ error }) => [error],
        timed_out: () => [i18n._(timedOut)],
      }),
    );
    return {
      ...shown([...result.logs, ...ended].join("\n")),
      failed: result.status !== "returned",
    };
  },
);

/** One page of a file. */
const fileResult = resultOf(Schema.Struct({ content: Schema.String }), ({ content }) =>
  shown(content),
);

const webPageResult = resultOf(Schema.Struct({ markdown: Schema.String }), ({ markdown }) =>
  shown(markdown),
);

const listingResult = resultOf(Schema.Struct({ paths: Schema.Array(Schema.String) }), ({ paths }) =>
  shown(paths.join("\n")),
);

/** Matches as `rg` prints them, the form t3code reads each file's matches from. */
const matchesResult = resultOf(
  Schema.Struct({
    matches: Schema.Array(
      Schema.Struct({ path: Schema.String, line: Schema.Finite, text: Schema.String }),
    ),
  }),
  ({ matches }) =>
    shown(matches.map(({ path, line, text }) => `${path}:${line}:${text}`).join("\n")),
);

const webSearchResult = resultOf(
  Schema.Struct({
    results: Schema.Array(
      Schema.Struct({
        url: Schema.String,
        title: Schema.optionalKey(Schema.NullOr(Schema.String)),
        snippet: Schema.optionalKey(Schema.NullOr(Schema.String)),
      }),
    ),
  }),
  ({ results }) => ({
    ...shown(
      results
        .map(({ title, url, snippet }) =>
          [title, url, snippet].filter(Predicate.isNotNullish).join("\n"),
        )
        .join("\n\n"),
    ),
    rawOutput: Option.some({
      action: { type: "search", sources: results.map(({ url }) => ({ url })) },
    }),
  }),
);

const webPagesResult = resultOf(
  Schema.Struct({
    pages: Schema.Array(
      Schema.Struct({
        url: Schema.String,
        markdown: Schema.optionalKey(Schema.String),
        error: Schema.optionalKey(Schema.String),
      }),
    ),
  }),
  ({ pages }) =>
    shown(
      pages.map(({ url, markdown, error }) => `${url}\n${markdown ?? error ?? ""}`).join("\n\n"),
    ),
);

/** The shapes the results of each kind of tool come in. */
const resultReaders = {
  execute: [commandResult, backgroundResult, programResult],
  read: [fileResult],
  search: [matchesResult, listingResult, webSearchResult],
  fetch: [webPagesResult, webPageResult],
} as const;
const hasResultReaders = (kind: string): kind is keyof typeof resultReaders =>
  Object.hasOwn(resultReaders, kind);

/**
 * What an editor shows of the result `content` of a call of the tool `name`: the command's output,
 * the file's text, the matches. A result of any other shape is shown as the model reads it.
 */
export const toolResultView: {
  (content: string): (name: string) => ToolResultView;
  (name: string, content: string): ToolResultView;
} = EffectFunction.dual(2, (name: string, content: string): ToolResultView => {
  const { kind } = toolView(name);
  return Option.getOrElse(
    Option.firstSomeOf(
      hasResultReaders(kind) ? resultReaders[kind].map((read) => read(content)) : [],
    ),
    () => shown(content),
  );
});
