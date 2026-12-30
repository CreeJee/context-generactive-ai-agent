import type { MessageDescriptor } from "@lingui/core";
import { msg } from "@lingui/core/macro";
import { Data, Match, Option, Record, Schema } from "effect";
import { diagnosisFailureStatus } from "memory-agent/engine-api";
import type { ProblemReportDiagnosis, ReportDiagnosisFailure } from "memory-agent/engine-api";
import type { ProblemReportRequestFailed } from "./report-client";

/** Why the diagnosis failed, shown on the page and written into the report. */
export const diagnosisFailureReason = {
  model_unavailable: msg`선택한 모델을 쓸 수 없습니다(로그인과 모델 선택을 확인해 주십시오)`,
  model_failed: msg`모델 호출이 실패했거나 시간이 초과됐습니다`,
  invalid_answer: msg`모델 응답을 진단 형식으로 읽지 못했습니다`,
  request_failed: msg`진단 요청이 실패했습니다`,
} satisfies { [Reason in ReportDiagnosisFailure | "request_failed"]: MessageDescriptor };

/** The diagnosis lifecycle on the report page. Every state still allows sending the plain report. */
export type DiagnosisState = Data.TaggedEnum<{
  idle: {};
  running: {};
  ready: { readonly diagnosis: ProblemReportDiagnosis; readonly included: boolean };
  failed: { readonly reason: ReportDiagnosisFailure | "request_failed" };
}>;
export const DiagnosisState = Data.taggedEnum<DiagnosisState>();

/** What the final report says about the diagnosis. */
export type DiagnosisText = Data.TaggedEnum<{
  none: {};
  failed: { readonly reason: ReportDiagnosisFailure | "request_failed" };
  included: { readonly diagnosis: ProblemReportDiagnosis };
}>;
export const DiagnosisText = Data.taggedEnum<DiagnosisText>();

export const diagnosisText = DiagnosisState.$match({
  idle: (): DiagnosisText => DiagnosisText.none(),
  running: (): DiagnosisText => DiagnosisText.none(),
  failed: ({ reason }): DiagnosisText => DiagnosisText.failed({ reason }),
  ready: ({ included, diagnosis }): DiagnosisText =>
    included ? DiagnosisText.included({ diagnosis }) : DiagnosisText.none(),
});

export function diagnosisFailure(
  error: ProblemReportRequestFailed | Schema.SchemaError,
): ReportDiagnosisFailure | "request_failed" {
  return Match.valueTags(error, {
    SchemaError: (): ReportDiagnosisFailure => "invalid_answer",
    // The contract answers each reason with its own status; the refused body is never read.
    ProblemReportRequestFailed: ({ httpStatus }) =>
      Record.findFirst(diagnosisFailureStatus, (status) => status === httpStatus).pipe(
        Option.match({ onNone: () => "request_failed" as const, onSome: ([reason]) => reason }),
      ),
  });
}
