import { Schema } from "effect";
import { HttpApiEndpoint, HttpApiGroup } from "effect/http-api";
import { DiagnosticBundle } from "../../problem-reports/diagnostic-bundle-contract.ts";
import {
  ReportDeliveryFailure,
  ReportDeliveryResult,
  ReportDeliveryStatus,
} from "../../problem-reports/delivery-contract.ts";
import {
  ProblemReportDiagnosis,
  ReportDiagnosisFailure,
  ProblemReportDiagnosisInput,
} from "../../problem-reports/diagnosis-contract.ts";
import { NoStore } from "../no-store.ts";
import { engineRefusalFields, refusalWith, SameSite } from "../refusal.ts";
import { JsonTaggedUnion } from "../../json-tagged-union.ts";

const engineRefusal = refusalWith(engineRefusalFields);

/** A project or conversation id as a report request names it; the server checks they belong together. */
const ProblemReportIdentifier = Schema.NonEmptyString.check(Schema.isMaxLength(256));

/**
 * Sends the reviewed report once, with the evidence bundle the user previewed; `resend` confirms a
 * text that was or may have been sent already. `defect_reports` turns sending defects on or off.
 */
export const ReportDeliveryCommand = JsonTaggedUnion({
  send: {
    text: Schema.String,
    evidence: Schema.NullOr(DiagnosticBundle),
    resend: Schema.Boolean,
  },
  defect_reports: { enabled: Schema.Boolean },
});
export type ReportDeliveryCommand = typeof ReportDeliveryCommand.Type;

/** One status per reason, so the page tells the reasons apart without reading a refused body. */
export const deliveryFailureStatus = {
  not_configured: 409,
  invalid_webhook_url: 503,
  too_large: 413,
  in_progress: 423,
  rate_limited: 429,
  webhook_rejected: 410,
  payload_rejected: 422,
  discord_unavailable: 502,
  uncertain: 504,
} satisfies Record<ReportDeliveryFailure, number>;

/** One status per reason, so the page tells the reasons apart without reading a refused body. */
export const diagnosisFailureStatus = {
  model_unavailable: 503,
  model_failed: 502,
  invalid_answer: 422,
} satisfies Record<ReportDiagnosisFailure, number>;

/** The report did not reach the webhook; `reason` says why, and the status names it alone. */
const DeliveryFailed = ReportDeliveryFailure.literals.map((reason) =>
  refusalWith({ reason: Schema.Literal(reason) })(deliveryFailureStatus[reason], [
    "report_delivery_failed",
  ]),
);

/** The model gave no usable diagnosis; `reason` says why, and the status names it alone. */
const DiagnosisFailed = ReportDiagnosisFailure.literals.map((reason) =>
  refusalWith({ reason: Schema.Literal(reason) })(diagnosisFailureStatus[reason], [
    "report_diagnosis_failed",
  ]),
);

/** The conversation is not in that project. */
const UnknownSession = engineRefusal(404, ["session_not_found"]);

/** Reading the conversation's evidence failed; the cause stays on the server. */
const EvidenceUnavailable = engineRefusal(503, ["evidence_unavailable"]);

/** The settings could not be read or written. */
const SettingsUnavailable = engineRefusal(500, ["settings_unavailable"]);

/**
 * The problem report page (`/api/problem-reports/*`). Every answer is `no-store`. The page reads a refusal
 * by its status alone, so each status names one reason.
 */
export class ProblemReportsGroup extends HttpApiGroup.make("problemReports")
  .add(
    /**
     * The conversation's evidence bundle, collected whole, redacted and cut to its limits. The ids
     * are no authority: the conversation must be in the project.
     */
    HttpApiEndpoint.get("evidence", "/api/problem-reports/evidence", {
      query: { project: ProblemReportIdentifier, session: ProblemReportIdentifier },
      success: DiagnosticBundle,
      error: [UnknownSession, EvidenceUnavailable],
    }),
    /**
     * A diagnosis of the reviewed draft by the selected model. Only the description and evidence
     * the user included are sent; a failure leaves the plain report usable.
     */
    HttpApiEndpoint.post("diagnose", "/api/problem-reports/diagnosis", {
      payload: ProblemReportDiagnosisInput,
      success: ProblemReportDiagnosis,
      error: DiagnosisFailed,
    }),
    /** Whether the server has a developer webhook, and whether defects go to it. Never the URL. */
    HttpApiEndpoint.get("deliveryStatus", "/api/problem-reports/delivery", {
      success: ReportDeliveryStatus,
      error: SettingsUnavailable,
    }),
    /** Sends the report, or turns sending defects on or off; the webhook comes from the server. */
    HttpApiEndpoint.post("deliver", "/api/problem-reports/delivery", {
      payload: ReportDeliveryCommand,
      success: [ReportDeliveryResult, ReportDeliveryStatus],
      error: [...DeliveryFailed, SettingsUnavailable],
    }),
  )
  .middleware(SameSite)
  .middleware(NoStore) {}
