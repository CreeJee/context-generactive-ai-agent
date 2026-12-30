import { Effect, Function as EffectFunction, Schema } from "effect";
import {
  DiagnosticBundle,
  ReportDeliveryCommand,
  ReportDeliveryResult,
  ReportDeliveryStatus,
  ProblemReportDiagnosis,
  ProblemReportDiagnosisInput,
} from "memory-agent/engine-api";
import { engineFetch } from "../shared/engine-restart";

/** The draft the user reviewed and the evidence bundle they previewed with it. */
interface ReviewedProblemReport {
  readonly text: string;
  readonly evidence: DiagnosticBundle | null;
}

export class ProblemReportRequestFailed extends Schema.TaggedError<
  ProblemReportRequestFailed,
  { readonly brand: unique symbol }
>()("ProblemReportRequestFailed", {
  operation: Schema.Literals(["evidence", "diagnosis", "delivery"]),
  phase: Schema.Literals(["transport", "status", "response"]),
  /** Only the status code is kept from a rejected response; its body is never read. */
  httpStatus: Schema.optional(Schema.Int),
}) {}

const encodeDeliveryCommand = Schema.encodeEffect(Schema.fromJsonString(ReportDeliveryCommand));

export function makeProblemReportClient(fetcher: typeof fetch) {
  const request = <S extends Schema.Constraint>(input: {
    readonly schema: S;
    readonly operation: ProblemReportRequestFailed["operation"];
    readonly url: string;
    readonly init?: RequestInit;
  }) =>
    Effect.gen(function* () {
      const signal = yield* Effect.abortSignal;
      const response = yield* Effect.tryPromise({
        try: () => fetcher(input.url, { ...input.init, signal }),
        catch: () =>
          ProblemReportRequestFailed.make({ operation: input.operation, phase: "transport" }),
      });
      if (!response.ok)
        return yield* ProblemReportRequestFailed.make({
          operation: input.operation,
          phase: "status",
          httpStatus: response.status,
        });
      const text = yield* Effect.tryPromise({
        try: () => response.text(),
        catch: () =>
          ProblemReportRequestFailed.make({ operation: input.operation, phase: "response" }),
      });
      return yield* Schema.decodeEffect(Schema.fromJsonString(input.schema))(text);
    }).pipe(Effect.scoped);

  const readReportEvidence = (input: { readonly project: string; readonly session: string }) =>
    request({
      schema: DiagnosticBundle,
      operation: "evidence",
      url: `/api/problem-reports/evidence?${new URLSearchParams(input)}`,
      init: { cache: "no-store" },
    });

  const diagnosisInput = Schema.fromJsonString(ProblemReportDiagnosisInput);
  const requestDiagnosis = Effect.fn("Report.requestDiagnosis")(function* (
    input: ProblemReportDiagnosisInput,
  ) {
    const body = yield* Schema.encodeEffect(diagnosisInput)(input);
    return yield* request({
      schema: ProblemReportDiagnosis,
      operation: "diagnosis",
      url: "/api/problem-reports/diagnosis",
      init: { method: "POST", headers: { "Content-Type": "application/json" }, body },
    });
  });

  const deliver = <S extends Schema.Constraint>(schema: S, command: ReportDeliveryCommand) =>
    Effect.flatMap(encodeDeliveryCommand(command), (body) =>
      request({
        schema,
        operation: "delivery",
        url: "/api/problem-reports/delivery",
        init: { method: "POST", headers: { "Content-Type": "application/json" }, body },
      }),
    );
  const readDeliveryStatus = request({
    schema: ReportDeliveryStatus,
    operation: "delivery",
    url: "/api/problem-reports/delivery",
    init: { cache: "no-store" },
  });
  const sendReportBody = (report: ReviewedProblemReport, resend: boolean) =>
    deliver(ReportDeliveryResult, ReportDeliveryCommand.cases.send.make({ ...report, resend }));
  /** Sends the reviewed draft, with the evidence bundle the user previewed as its attachment. */
  const sendReport: {
    (resend: boolean): (report: ReviewedProblemReport) => ReturnType<typeof sendReportBody>;
  } & typeof sendReportBody = EffectFunction.dual(2, sendReportBody);

  /** Turns sending defects to the developer webhook on or off; answers the new status. */
  const setDefectReports = (enabled: boolean) =>
    deliver(ReportDeliveryStatus, ReportDeliveryCommand.cases.defect_reports.make({ enabled }));

  return {
    setDefectReports,
    readReportEvidence,
    requestDiagnosis,
    readDeliveryStatus,
    sendReport,
  };
}
export const {
  readReportEvidence,
  requestDiagnosis,
  readDeliveryStatus,
  sendReport,
  setDefectReports,
} = makeProblemReportClient(engineFetch);
