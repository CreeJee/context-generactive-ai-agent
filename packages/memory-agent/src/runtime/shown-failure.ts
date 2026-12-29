import { Option, Schema } from "effect";
import { msg } from "@lingui/core/runtime-macro";
import { serverRestartedCode } from "../agent/run-state.ts";
import { i18n } from "../i18n.ts";

/**
 * Failures of outside programs (MCP servers, their config files, a chat run) as
 * people see them. `code` is chosen by the app and picks the wording; `detail` is the program's
 * own text with secrets hidden, shown only on request and never branched on.
 */
export interface ShownFailure<Code extends string> {
  readonly code: Code;
  readonly detail: string | null;
}

/** The Schema of a `ShownFailure` whose code `code` decodes. */
export const shownFailure = <Code extends Schema.Top>(code: Code) =>
  Schema.Struct({ code, detail: Schema.NullOr(Schema.String) });

/** Why a trusted MCP server offers no tools. */
export const McpFailureCode = Schema.Literals([
  "missing_env",
  "connect_timed_out",
  "tools_list_timed_out",
  /** Starting, connecting or listing failed some other way. */
  "start_failed",
]);
export type McpFailureCode = typeof McpFailureCode.Type;

/** Why a login to an MCP server's authorization server did not finish. */
export const McpLoginFailureCode = Schema.Literals([
  /** The loopback port the browser returns to is taken. */
  "callback_port_unavailable",
  "login_timed_out",
  /** The person or the authorization server refused (`access_denied`). */
  "login_denied",
  /** Discovery, registration or the token exchange failed some other way. */
  "login_failed",
]);
export type McpLoginFailureCode = typeof McpLoginFailureCode.Type;

/** Why an `mcp.json` file is not (fully) used. A missing file is not one. */
export const ConfigFileFailureCode = Schema.Literals([
  "unreadable",
  "invalid_config",
  /** Some names are not 1-32 letters, digits, _ or -; the others are used. */
  "invalid_names",
]);
export type ConfigFileFailureCode = typeof ConfigFileFailureCode.Type;

/** The `RUN_ERROR` code of a request that did not fit the model's context window, compacted. */
export const contextLimitExceededCode = "context_limit_exceeded";

/** Older, unrecognized `RUN_ERROR` codes are shown as `run_failed`. */
export const RunFailureCode = Schema.Literals([
  "worker_execution_failed",
  /** The run's output could not be recorded, so the page stopped receiving it. */
  "run_record_failed",
  /** The model kept repeating a tool call whose result could not change. */
  "repeated_tool_call",
  contextLimitExceededCode,
  /** The model's provider limited requests, had no quota left, refused the login or failed. */
  "provider_rate_limited",
  "provider_quota_exhausted",
  "provider_auth_failed",
  "provider_failed",
  /** The model's provider could not be reached. */
  "provider_unreachable",
  /** The connection to the model's provider broke before its answer finished. */
  "provider_interrupted",
  /** The provider's safety classifier stopped the answer; the same conversation is refused again. */
  "provider_refused",
  /** The user discarded approvals whose run could no longer go on; the approval-required tools never ran. */
  "interrupt_continuation_lost",
  "run_failed",
]);
export type RunFailureCode = typeof RunFailureCode.Type;

const decodeRunFailureCode = Schema.decodeUnknownOption(RunFailureCode);

/** A `RUN_ERROR` code as the page and the editor word it; unknown and missing codes are general. */
export const runFailureCodeOf = (code: string | undefined): RunFailureCode =>
  Option.getOrElse(decodeRunFailureCode(code), () => "run_failed" as const);

/** A run's failure code, or the code of a run the server's restart cut off. */
const EndedRunCode = Schema.Union([RunFailureCode, Schema.Literal(serverRestartedCode)]);
const decodeEndedRunCode = Schema.decodeUnknownOption(EndedRunCode);

/**
 * Whether a run's failure came from outside the run, so the server runs it again by itself
 * (decisions.md "끊긴 실행은 사람에게 묻지 않고 이어 간다"): the provider was not reached, cut
 * its answer off, failed or limited requests, or the server restarted. What the user or the run
 * has to change stops it.
 */
const outsideCause = {
  worker_execution_failed: false,
  run_record_failed: false,
  repeated_tool_call: false,
  context_limit_exceeded: false,
  provider_rate_limited: true,
  provider_quota_exhausted: false,
  provider_auth_failed: false,
  provider_failed: true,
  provider_unreachable: true,
  provider_interrupted: true,
  provider_refused: false,
  interrupt_continuation_lost: false,
  run_failed: false,
  server_restarted: true,
} satisfies Readonly<Record<typeof EndedRunCode.Type, boolean>>;

/** Whether a failed run's code says something outside the run cut it; unknown codes do not. */
export const cutFromOutside = (code: string | undefined) =>
  Option.exists(decodeEndedRunCode(code), (known) => outsideCause[known]);

/** What people read when a run ends with an error. */
export const runFailureText = {
  worker_execution_failed: i18n._(
    msg`에이전트 실행이 실패했습니다. 이 실행은 자동으로 다시 하지 않습니다.`,
  ),
  run_record_failed: i18n._(
    msg`응답을 기록하지 못해 이 화면으로 더 보내지 못했습니다. 실행은 계속될 수 있으니 보드와 작업 기록을 확인해 주십시오.`,
  ),
  repeated_tool_call: i18n._(
    msg`모델이 결과가 바뀌지 않는 같은 도구 호출을 계속 되풀이해서 실행을 멈췄습니다. 요청을 바꿔서 다시 보내 주십시오.`,
  ),
  context_limit_exceeded: i18n._(
    msg`대화를 줄여도 모델의 컨텍스트 창에 들어가지 않아 요청을 보내지 않았습니다. /compact로 줄이거나 설정에서 창 크기를 확인해 주십시오.`,
  ),
  provider_rate_limited: i18n._(
    msg`공급자가 요청을 잠시 제한하고 있습니다. 잠시 뒤 다시 보내 주십시오.`,
  ),
  provider_quota_exhausted: i18n._(
    msg`공급자 계정의 사용 한도가 남지 않았습니다. 한도가 다시 차거나 다른 계정으로 바꾼 뒤 다시 보내 주십시오.`,
  ),
  provider_auth_failed: i18n._(
    msg`공급자가 로그인 정보를 받지 않았습니다. 다시 로그인한 뒤 보내 주십시오.`,
  ),
  provider_failed: i18n._(msg`공급자가 오류로 답했습니다. 잠시 뒤 다시 보내 주십시오.`),
  provider_unreachable: i18n._(
    msg`공급자에 연결하지 못했습니다. 네트워크를 확인한 뒤 다시 보내 주십시오.`,
  ),
  provider_interrupted: i18n._(
    msg`답변을 받는 중에 공급자와의 연결이 끊겼습니다. 잠시 뒤 다시 보내 주십시오.`,
  ),
  provider_refused: i18n._(
    msg`공급자의 안전 정책이 이 답변을 막았습니다. 그대로 다시 보내면 또 막힐 수 있으니 요청을 바꾸거나 다른 모델을 골라 주십시오.`,
  ),
  interrupt_continuation_lost: i18n._(
    msg`이어갈 수 없던 승인 요청을 폐기했습니다. 승인을 기다리던 작업은 실행하지 않았습니다.`,
  ),
  run_failed: i18n._(msg`응답하는 중에 오류가 났습니다.`),
} satisfies Readonly<Record<RunFailureCode, string>>;
