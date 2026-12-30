import { ph } from "@lingui/core/macro";
import { Trans, useLingui } from "@lingui/react/macro";
import type { ProblemReportDiagnosis } from "memory-agent/engine-api";
import { DiagnosisState, diagnosisFailureReason } from "./report-diagnosis-model";

function EditableList({
  title,
  items,
  cite,
  onChange,
}: {
  title: string;
  items: readonly { text: string; evidenceIds?: readonly string[] }[];
  cite: boolean;
  onChange: (index: number, text: string | null) => void;
}) {
  return (
    <fieldset className="space-y-2">
      <legend className="text-sm font-medium">{title}</legend>
      {items.length === 0 && (
        <p className="text-xs text-muted-foreground">
          <Trans comment="Shown in place of an empty list of diagnosis items">없음</Trans>
        </p>
      )}
      {items.map((item, index) => (
        <div key={index} className="space-y-1">
          <textarea
            aria-label={`${title} ${index + 1}`}
            className="min-h-14 w-full rounded-md border bg-background p-2 text-sm"
            value={item.text}
            onChange={(event) => onChange(index, event.target.value)}
          />
          <div className="flex items-center gap-2 text-xs text-muted-foreground">
            {cite && item.evidenceIds && (
              <span>
                <Trans comment="ids: run and call ids the diagnosis item cites">
                  근거: {ph({ ids: item.evidenceIds.join(", ") })}
                </Trans>
              </span>
            )}
            <button
              type="button"
              className="text-primary underline"
              onClick={() => onChange(index, null)}
            >
              <Trans comment="Button that removes one item from the diagnosis list">
                이 항목 빼기
              </Trans>
            </button>
          </div>
        </div>
      ))}
    </fieldset>
  );
}

/** Lets the user review and edit the model's diagnosis before it enters the report. */
export function ReportDiagnosisReview({
  state,
  onRequest,
  onChange,
}: {
  state: DiagnosisState;
  onRequest: () => void;
  onChange: (state: DiagnosisState) => void;
}) {
  const { t } = useLingui();
  return DiagnosisState.$match(state, {
    idle: () => (
      <div className="space-y-1">
        <button type="button" onClick={onRequest} className="rounded-md border px-3 py-2 text-sm">
          <Trans>내 모델로 오류 진단·초안 만들기</Trans>
        </button>
        <p className="text-xs text-muted-foreground">
          <Trans>
            작성한 설명과 아래 증거 묶음의 요약(타임라인과 실패 주변 원문)을 선택한 모델에 보냅니다.
            진단 없이도 제보할 수 있습니다.
          </Trans>
        </p>
      </div>
    ),
    running: () => (
      <p role="status" className="text-sm text-muted-foreground">
        <Trans>진단 중입니다. 기다리는 동안에도 제보문을 복사·저장·전송할 수 있습니다.</Trans>
      </p>
    ),
    failed: (failed) => {
      const reason = t(diagnosisFailureReason[failed.reason]);
      return (
        <div className="space-y-1 text-sm">
          <p role="status">
            <Trans>진단 실패: {reason}. 제보문에는 사용자 설명과 증거 묶음만 들어갑니다.</Trans>
          </p>
          <button type="button" onClick={onRequest} className="text-primary underline">
            <Trans comment="Button that requests the AI diagnosis again">다시 진단 받기</Trans>
          </button>
        </div>
      );
    },
    ready: (ready) => {
      const { diagnosis } = ready;
      const edit = (next: ProblemReportDiagnosis) =>
        onChange(DiagnosisState.ready({ ...ready, diagnosis: next }));
      return (
        <div className="space-y-3 rounded-md border p-3">
          <label className="flex items-center gap-2 text-sm">
            <input
              type="checkbox"
              checked={ready.included}
              onChange={(event) =>
                onChange(DiagnosisState.ready({ ...ready, included: event.target.checked }))
              }
            />
            <Trans>제보문에 AI 진단 포함</Trans>
          </label>
          <label className="block space-y-1 text-sm">
            <span className="font-medium">
              <Trans>요약 (개발자가 처음 읽는 부분)</Trans>
            </span>
            <textarea
              className="min-h-20 w-full rounded-md border bg-background p-2 text-sm"
              value={diagnosis.summary}
              onChange={(event) => edit({ ...diagnosis, summary: event.target.value })}
            />
          </label>
          <EditableList
            title={t`관측 (증거 묶음에서 확인)`}
            items={diagnosis.observations}
            cite
            onChange={(index, text) =>
              edit({
                ...diagnosis,
                observations:
                  text === null
                    ? diagnosis.observations.filter((_, at) => at !== index)
                    : diagnosis.observations.map((item, at) =>
                        at === index ? { ...item, text } : item,
                      ),
              })
            }
          />
          <EditableList
            title={t`가설 (검증되지 않음)`}
            items={diagnosis.hypotheses}
            cite={false}
            onChange={(index, text) =>
              edit({
                ...diagnosis,
                hypotheses:
                  text === null
                    ? diagnosis.hypotheses.filter((_, at) => at !== index)
                    : diagnosis.hypotheses.map((item, at) => (at === index ? { text } : item)),
              })
            }
          />
          <button type="button" onClick={onRequest} className="text-sm text-primary underline">
            <Trans>다시 진단 받기 (편집 내용 삭제)</Trans>
          </button>
        </div>
      );
    },
  });
}
