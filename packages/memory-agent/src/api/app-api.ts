import { HttpApi } from "effect/http-api";
import { EventsGroup } from "./app-api/events.ts";
import { GenerationGroup } from "./app-api/generation.ts";
import { ProjectsGroup } from "./app-api/projects.ts";
import { ReportsGroup } from "./app-api/reports.ts";
import { AccountsGroup, AuthGroup, ModelsGroup } from "./app-api/providers.ts";
import { SessionsGroup } from "./app-api/sessions.ts";
import { SettingsGroup } from "./app-api/settings.ts";

/**
 * The app's API besides chat, declared once for the server and the page. Each group is a module of
 * `app-api/`. This module imports no server code, so the browser bundle can use it.
 */
export class AppApi extends HttpApi.make("app")
  .add(SettingsGroup)
  .add(ProjectsGroup)
  .add(AuthGroup)
  .add(AccountsGroup)
  .add(ModelsGroup)
  .add(SessionsGroup)
  .add(ReportsGroup)
  .add(EventsGroup)
  .add(GenerationGroup) {}

export {
  ProjectKnowledgeJobCommand,
  ProjectMemoryItem,
  ProjectMemoryKindFilter,
  ProjectTopicSummary,
} from "./app-api/projects.ts";
export { CompatibleAccountCommand, SubscriptionAccountCommand } from "./app-api/providers.ts";
export { WikiCommand } from "./app-api/sessions.ts";
export {
  deliveryFailureStatus,
  diagnosisFailureStatus,
  ReportDeliveryCommand,
} from "./app-api/reports.ts";
export { SubscriptionAccountsView } from "../oauth/contracts.ts";
export { ProviderAuthState } from "../providers/contracts.ts";
export {
  BundleEvent,
  type BundleRun,
  type BundleText,
  ReportBundle,
} from "../report/bundle-contract.ts";
export { runHasFailure, runPlace, spanLine, spanTotalLine } from "../report/bundle-digest.ts";
export {
  type ReportDeliveryFailure,
  ReportDeliveryResult,
  ReportDeliveryStatus,
} from "../report/delivery-contract.ts";
export {
  ReportDiagnosis,
  type ReportDiagnosisFailure,
  ReportDiagnosisInput,
} from "../report/diagnosis-contract.ts";
export { NoStore } from "./no-store.ts";
