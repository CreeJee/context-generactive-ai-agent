import { Function as EffectFunction } from "effect";
import type { Settings } from "../config/global-config.ts";
import type { ModelRole, ModelSelection, SubscriptionAccountProvider } from "./contracts.ts";

/** The Settings keys that hold a role's model selection. */
export const roleModelSlots = [
  "plannerModel",
  "executorModel",
  "verifierModel",
  "skillRouterModel",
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

/** Classifies how a role slot resolves its account or endpoint (`skillRouter: null` turns it off). */
export const roleSlotAccountMode: {
  (selection: ModelSelection | null): (role: ModelRole) => RoleAccountMode;
  (role: ModelRole, selection: ModelSelection | null): RoleAccountMode;
} = EffectFunction.dual(2, roleSlotAccountModeBody);
function roleSlotAccountModeBody(
  role: ModelRole,
  selection: ModelSelection | null,
): RoleAccountMode {
  return selection === null
    ? role === "skillRouter"
      ? "off"
      : "follows_selected_model"
    : selection.provider === "openai-compatible"
      ? "compatible_endpoint"
      : selection.account === undefined
        ? "follows_provider_account"
        : "pinned_account";
}

export interface ClearedRolePins {
  readonly settings: Settings;
  /** The slots that changed, with `account` removed; write it as a GlobalConfig patch. */
  readonly patch: Partial<Settings>;
  readonly changed: ReadonlyArray<RoleModelSlot>;
}

/**
 * Removes `account` from the subscription role slots of `provider` that still name `accountId`
 * (called when that profile is removed). Unpinned, other-provider and compatible slots stay intact.
 */
export const clearRoleAccountPins: {
  (
    provider: SubscriptionAccountProvider,
    accountId: string,
  ): (settings: Settings) => ClearedRolePins;
  (settings: Settings, provider: SubscriptionAccountProvider, accountId: string): ClearedRolePins;
} = EffectFunction.dual(3, clearRoleAccountPinsBody);
function clearRoleAccountPinsBody(
  settings: Settings,
  provider: SubscriptionAccountProvider,
  accountId: string,
): ClearedRolePins {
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
