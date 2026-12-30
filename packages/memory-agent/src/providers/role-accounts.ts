import { Function as EffectFunction } from "effect";
import type { Settings } from "../settings/global.ts";
import type { ModelRole, ModelSelection, SubscriptionAccountProvider } from "./contracts.ts";

/** The Settings keys that hold a role's model selection. */
const roleModelSlots = [
  "plannerModel",
  "goalTaskAgentModel",
  "verifierModel",
  "skillSelectionModel",
  "improvementModel",
] as const;
export type RoleModelSlot = (typeof roleModelSlots)[number];

/** How a role slot gets its provider credentials or endpoint. */
export type RoleAccountMode =
  | "off"
  | "follows_selected_model"
  | "follows_provider_account"
  | "pinned_account"
  | "compatible_endpoint";

/** Classifies how a role slot resolves its account or endpoint (`skillSelection: null` turns it off). */
export const roleSlotAccountMode: {
  (selection: ModelSelection | null): (role: ModelRole) => RoleAccountMode;
  (role: ModelRole, selection: ModelSelection | null): RoleAccountMode;
} = EffectFunction.dual(2, roleSlotAccountModeBody);
function roleSlotAccountModeBody(
  role: ModelRole,
  selection: ModelSelection | null,
): RoleAccountMode {
  return selection === null
    ? role === "skillSelection"
      ? "off"
      : "follows_selected_model"
    : selection.provider === "openai-compatible"
      ? "compatible_endpoint"
      : selection.account === undefined
        ? "follows_provider_account"
        : "pinned_account";
}

export interface ClearedRoleAccounts {
  readonly settings: Settings;
  /** The slots that changed, with `account` removed; write it as a GlobalSettings patch. */
  readonly patch: Partial<Settings>;
  readonly changed: ReadonlyArray<RoleModelSlot>;
}

/**
 * Removes `account` from the subscription role slots of `provider` that still name `accountId`
 * (called when that account is removed). Unpinned, other-provider and compatible slots stay intact.
 */
export const clearRoleAccounts: {
  (
    provider: SubscriptionAccountProvider,
    accountId: string,
  ): (settings: Settings) => ClearedRoleAccounts;
  (
    settings: Settings,
    provider: SubscriptionAccountProvider,
    accountId: string,
  ): ClearedRoleAccounts;
} = EffectFunction.dual(3, clearRoleAccountsBody);
function clearRoleAccountsBody(
  settings: Settings,
  provider: SubscriptionAccountProvider,
  accountId: string,
): ClearedRoleAccounts {
  const cleared = roleModelSlots.flatMap((slot) => {
    const selection = settings[slot];
    if (
      selection === undefined ||
      selection.provider !== provider ||
      selection.account !== accountId
    )
      return [];
    const { account: _account, ...rest } = selection;
    return [[slot, { ...rest, provider }] as const];
  });
  const patch: Partial<Settings> = Object.fromEntries(cleared);
  return {
    settings: { ...settings, ...patch },
    patch,
    changed: cleared.map(([slot]) => slot),
  };
}
