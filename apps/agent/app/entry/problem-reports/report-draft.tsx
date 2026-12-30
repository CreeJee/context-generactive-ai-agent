import { Trans, useLingui } from "@lingui/react/macro";
import type { ProblemReportFields } from "./report-draft-model";

export function ProblemReportDraft({
  fields,
  onChange,
  text,
  onTextChange,
}: {
  fields: ProblemReportFields;
  onChange: (fields: ProblemReportFields) => void;
  text: string;
  onTextChange: (text: string) => void;
}) {
  const { t } = useLingui();
  return (
    <div className="space-y-5">
      <section
        className="space-y-3"
        aria-label={t({
          message: "문제 설명",
          comment: "Accessible name of the section where the user describes the problem",
        })}
      >
        <label className="block text-sm font-medium" htmlFor="report-symptom">
          <Trans>어떤 문제가 있었나요?</Trans>
        </label>
        <textarea
          id="report-symptom"
          className="min-h-28 w-full rounded-md border bg-background p-3 text-sm"
          value={fields.symptom}
          onChange={(event) => onChange({ ...fields, symptom: event.target.value })}
          placeholder={t`예: 승인 창이 계속 나타나고 채팅을 이어갈 수 없습니다.`}
        />
        <label className="block text-sm font-medium" htmlFor="report-expected">
          <Trans>기대한 동작 (선택)</Trans>
        </label>
        <textarea
          id="report-expected"
          className="min-h-16 w-full rounded-md border bg-background p-3 text-sm"
          value={fields.expected}
          onChange={(event) => onChange({ ...fields, expected: event.target.value })}
        />
        <label className="block text-sm font-medium" htmlFor="report-actual">
          <Trans>실제 동작 (선택)</Trans>
        </label>
        <textarea
          id="report-actual"
          className="min-h-16 w-full rounded-md border bg-background p-3 text-sm"
          value={fields.actual}
          onChange={(event) => onChange({ ...fields, actual: event.target.value })}
        />
      </section>
      <section
        className="space-y-2"
        aria-label={t({
          message: "제보 문안",
          comment: "Accessible name of the section with the final report text",
        })}
      >
        <label htmlFor="report-preview" className="block text-sm font-medium">
          <Trans>최종 제보 문안: 전송·복사·저장 전에 민감정보를 확인하고 편집해 주십시오.</Trans>
        </label>
        <textarea
          id="report-preview"
          value={text}
          onChange={(event) => onTextChange(event.target.value)}
          className="min-h-60 w-full rounded-md border bg-background p-3 font-mono text-xs"
        />
      </section>
    </div>
  );
}
