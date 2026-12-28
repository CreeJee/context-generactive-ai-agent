import { ph } from "@lingui/core/macro";
import { Trans } from "@lingui/react/macro";
import { Effect, Fiber } from "effect";
import type { ReportBundle } from "memory-agent/definitions";
import { useEffect, useRef, useState } from "react";
import { readDeliveryStatus, sendReport, setDefectReports } from "./report-client";
import {
  DeliveryOutcome,
  deliveryFailure,
  deliveryOutcomeText,
  WebhookSettings,
} from "./report-delivery-model";

/**
 * Explicit, reviewed send to the developer's webhook: the draft as the message, the evidence bundle
 * as its attachment. Copy/download stay available throughout.
 */
export function ReportDelivery({
  text,
  evidence,
}: {
  text: string;
  evidence: ReportBundle | null;
}) {
  const [webhook, setWebhook] = useState<WebhookSettings>(WebhookSettings.loading());
  const [outcome, setOutcome] = useState<DeliveryOutcome>(DeliveryOutcome.idle());
  const [defectReportsSaving, setDefectReportsSaving] = useState(false);
  const [defectReportsFailed, setDefectReportsFailed] = useState(false);
  // The send and the settings run on their own slots so toggling one never cancels the other.
  const tasks = useRef<{ send: Fiber.Fiber<void> | null; settings: Fiber.Fiber<void> | null }>({
    send: null,
    settings: null,
  });
  const run = (slot: "send" | "settings", program: Effect.Effect<void>) => {
    const previous = tasks.current[slot];
    if (previous !== null) Effect.runFork(Fiber.interrupt(previous));
    tasks.current[slot] = Effect.runFork(program);
  };
  useEffect(() => {
    const active = tasks.current;
    if (active.settings !== null) Effect.runFork(Fiber.interrupt(active.settings));
    active.settings = Effect.runFork(
      readDeliveryStatus.pipe(
        Effect.match({
          onSuccess: (status) => setWebhook(WebhookSettings.loaded({ status })),
          onFailure: () => setWebhook(WebhookSettings.unavailable()),
        }),
      ),
    );
    return () => {
      if (active.send !== null) Effect.runFork(Fiber.interrupt(active.send));
      if (active.settings !== null) Effect.runFork(Fiber.interrupt(active.settings));
      active.send = null;
      active.settings = null;
    };
  }, []);

  const send = (resend: boolean) => {
    setOutcome(DeliveryOutcome.sending());
    run(
      "send",
      sendReport({ text, evidence }, resend).pipe(
        Effect.match({
          onSuccess: setOutcome,
          onFailure: (error) =>
            setOutcome(DeliveryOutcome.failed({ reason: deliveryFailure(error) })),
        }),
      ),
    );
  };

  // A failed change keeps the last known settings; only the checkbox reports the failure.
  const toggleDefectReports = (enabled: boolean) => {
    setDefectReportsSaving(true);
    setDefectReportsFailed(false);
    run(
      "settings",
      setDefectReports(enabled).pipe(
        Effect.match({
          onSuccess: (status) => setWebhook(WebhookSettings.loaded({ status })),
          onFailure: () => setDefectReportsFailed(true),
        }),
        Effect.ensuring(Effect.sync(() => setDefectReportsSaving(false))),
      ),
    );
  };

  const message = deliveryOutcomeText(outcome);
  const config = WebhookSettings.$is("loaded")(webhook) ? webhook.status : null;
  return (
    <div className="space-y-2 text-sm">
      {WebhookSettings.$is("loading")(webhook) && (
        <p className="text-muted-foreground">
          <Trans>웹훅 설정을 확인하는 중입니다.</Trans>
        </p>
      )}
      {WebhookSettings.$is("unavailable")(webhook) && (
        <p>
          <Trans>웹훅 설정을 확인하지 못했습니다. 복사·저장으로 직접 게시해 주십시오.</Trans>
        </p>
      )}
      {config !== null && !config.configured && (
        <p>
          <Trans>
            이 서버에는 개발자 Discord 웹훅이 설정되지 않았습니다. 복사·저장으로 직접 게시해
            주십시오.
          </Trans>
        </p>
      )}
      {config !== null && config.configured && (
        <div className="space-y-2">
          <p className="text-muted-foreground">
            {evidence !== null ? (
              <Trans>
                개발자 웹훅 …{ph({ webhookIdSuffix: config.webhookIdSuffix ?? "" })}. 위 최종 문안이
                메시지로, 증거 묶음 전체가 JSON 첨부 파일로 전송됩니다.
              </Trans>
            ) : (
              <Trans>
                개발자 웹훅 …{ph({ webhookIdSuffix: config.webhookIdSuffix ?? "" })}. 위 최종 문안이
                메시지로, 증거 묶음 없이 전송됩니다.
              </Trans>
            )}
          </p>
          <label className="flex items-center gap-2">
            <input
              type="checkbox"
              checked={config.defectReports}
              disabled={defectReportsSaving}
              onChange={(event) => toggleDefectReports(event.currentTarget.checked)}
            />
            <Trans>
              앱에서 결함이 생기면 요약을 이 웹훅으로 자동 전송 (대화·프롬프트·자격증명은 보내지
              않음)
            </Trans>
          </label>
          {defectReportsFailed && (
            <p role="alert">
              <Trans>자동 전송 설정을 바꾸지 못했습니다. 잠시 뒤 다시 시도해 주십시오.</Trans>
            </p>
          )}
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              disabled={DeliveryOutcome.$is("sending")(outcome)}
              onClick={() => send(false)}
              className="rounded-md border px-3 py-2 disabled:opacity-50"
            >
              <Trans comment="Button that sends the report to the developer's Discord webhook">
                Discord로 보내기
              </Trans>
            </button>
            {(DeliveryOutcome.$is("duplicate")(outcome) ||
              DeliveryOutcome.$is("uncertain_duplicate")(outcome)) && (
              <button
                type="button"
                onClick={() => send(true)}
                className="rounded-md border px-3 py-2"
              >
                <Trans comment="Button that sends the report again although it may already be sent">
                  그래도 다시 보내기
                </Trans>
              </button>
            )}
          </div>
        </div>
      )}
      {message !== null && <p role="status">{message}</p>}
    </div>
  );
}
