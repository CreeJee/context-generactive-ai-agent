import { Data, Function as EffectFunction } from "effect";
import type { Settings } from "../config/global-config.ts";
import type { SubscriptionAccountProvider } from "./contracts.ts";

/** The Settings keys that hold a role's model selection. */
export const roleModelSlots = [
  "plannerModel",
  "executorModel",
  "verifierModel",
  "skillRouterModel",
  "improvementModel",
] as const;
export type RoleModelSlot = (typeof roleModelSlots)[number];

/** Which pinned accounts to let go: every pin of the provider, or only pins naming one account. */
export type RolePinFilter = Data.TaggedEnum<{
  AnyAccount: {};
  Account: { readonly accountId: string };
}>;
export const RolePinFilter = Data.taggedEnum<RolePinFilter>();

export interface ClearedRolePins {
  readonly settings: Settings;
  /** The slots that changed, with `account` removed; write it as a GlobalConfig patch. */
  readonly patch: Partial<Settings>;
  readonly changed: ReadonlyArray<RoleModelSlot>;
}

/**
 * Removes `account` from the subscription role slots of `provider` that the filter matches, so
 * those roles follow the provider's selected account. Compatible selections are never touched.
 */
export const clearRoleAccountPins: {
  (
    provider: SubscriptionAccountProvider,
    filter: RolePinFilter,
  ): (settings: Settings) => ClearedRolePins;
  (
    settings: Settings,
    provider: SubscriptionAccountProvider,
    filter: RolePinFilter,
  ): ClearedRolePins;
} = EffectFunction.dual(3, clearRoleAccountPinsBody);
function clearRoleAccountPinsBody(
  settings: Settings,
  provider: SubscriptionAccountProvider,
  filter: RolePinFilter,
): ClearedRolePins {
  const matches = (account: string) =>
    RolePinFilter.$match(filter, {
      AnyAccount: () => true,
      Account: ({ accountId }) => account === accountId,
    });
  const cleared = roleModelSlots.flatMap((slot) => {
    const selection = settings[slot];
    if (
      selection === undefined ||
      selection.provider !== provider ||
      selection.account === undefined ||
      !matches(selection.account)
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
