import { HttpApi } from "effect/http-api";
import { EventsGroup } from "./engine-api/events.ts";
import { TextGenerationGroup } from "./engine-api/text-generation.ts";
import { ProjectsGroup } from "./engine-api/projects.ts";
import { ProblemReportsGroup } from "./engine-api/problem-reports.ts";
import { AccountsGroup, AuthGroup, ModelsGroup } from "./engine-api/providers.ts";
import { SessionsGroup } from "./engine-api/sessions.ts";
import { SettingsGroup } from "./engine-api/settings.ts";

/**
 * The engine's API besides chat, declared once for the server and the page. Each group is a module of
 * `engine-api/`. This module imports no server code, so the browser bundle can use it.
 */
export class EngineApi extends HttpApi.make("engine")
  .add(SettingsGroup)
  .add(ProjectsGroup)
  .add(AuthGroup)
  .add(AccountsGroup)
  .add(ModelsGroup)
  .add(SessionsGroup)
  .add(ProblemReportsGroup)
  .add(EventsGroup)
  .add(TextGenerationGroup) {}

export {
  ProjectMemoryBatchCommand,
  ProjectMemoryItem,
  ProjectMemoryKindFilter,
  ProjectTopicSummary,
} from "./engine-api/projects.ts";
export { CompatibleEndpointCommand, SubscriptionAccountCommand } from "./engine-api/providers.ts";
export { WikiCommand } from "./engine-api/sessions.ts";
export {
  deliveryFailureStatus,
  diagnosisFailureStatus,
  ReportDeliveryCommand,
} from "./engine-api/problem-reports.ts";
export { SubscriptionAccountsView } from "../oauth/contracts.ts";
export { ProviderAuthState } from "../providers/contracts.ts";
export {
  BundleEvent,
  type BundleRun,
  type BundleText,
  DiagnosticBundle,
} from "../problem-reports/diagnostic-bundle-contract.ts";
export {
  runHasFailure,
  runPlace,
  spanLine,
  spanTotalLine,
} from "../problem-reports/diagnostic-bundle-digest.ts";
export {
  type ReportDeliveryFailure,
  ReportDeliveryResult,
  ReportDeliveryStatus,
} from "../problem-reports/delivery-contract.ts";
export {
  ProblemReportDiagnosis,
  type ReportDiagnosisFailure,
  ProblemReportDiagnosisInput,
} from "../problem-reports/diagnosis-contract.ts";
export { NoStore } from "./no-store.ts";
