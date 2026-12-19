import { HashSet, Iterable, MutableHashMap, Order, pipe } from "effect";
import {
  isOverlayActive,
  type OverlayStatus,
  WikiConflict,
  type WikiEntryKind,
} from "./contracts.ts";

/**
 * The deterministic cross-Goal conflict lookup of the wiki: which keys a Goal's active Overlay
 * changes that another active Overlay of the project also changes, or that Base changed after the
 * Overlay opened. Every Base change comes from a promoted Overlay, whose entries stay with its
 * promoted_revision, so the promoted Overlays' keys are the Base change history (deletions too).
 * SQL only gathers the keys; this module decides. No model judgment.
 */

/** One key an Overlay of the project changes, as the lookup gathers it. */
export interface OverlayKey {
  readonly goalInstanceId: string;
  readonly status: OverlayStatus;
  readonly promotedRevision: number | null;
  readonly kind: WikiEntryKind;
  readonly key: string;
}

/** A glossary entry's codeTerm key: kept apart from the lower(domainTerm) key of the same kind. */
export const codeTermKey = (codeTerm: string) => `codeTerm:${codeTerm.toLowerCase()}`;

const identity = (row: { readonly kind: string; readonly key: string }) =>
  `${row.kind}\u0000${row.key}`;

const conflictOrder: Order.Order<WikiConflict> = Order.combineAll([
  Order.mapInput(Order.String, (conflict: WikiConflict) => conflict.kind),
  Order.mapInput(Order.String, (conflict: WikiConflict) => conflict.key),
  Order.mapInput(Order.String, (conflict: WikiConflict) => conflict._tag),
  Order.mapInput(Order.String, (conflict: WikiConflict) =>
    WikiConflict.guards.overlay_overlap(conflict) ? conflict.otherGoalInstanceId : "",
  ),
]);

/**
 * The conflicts of Goal `goalInstanceId`'s Overlay opened at `baseRevisionAtOpen`, sorted by key
 * kind, key, conflict type and other Goal. A key Base changed several times gives one conflict at
 * its latest revision.
 */
export const overlayConflicts = ({
  goalInstanceId,
  baseRevisionAtOpen,
  keys,
}: {
  readonly goalInstanceId: string;
  readonly baseRevisionAtOpen: number;
  readonly keys: ReadonlyArray<OverlayKey>;
}): ReadonlyArray<WikiConflict> => {
  const own = HashSet.fromIterable(
    pipe(
      keys,
      Iterable.filter(
        (row) => row.goalInstanceId === goalInstanceId && isOverlayActive(row.status),
      ),
      Iterable.map(identity),
    ),
  );
  const overlaps = keys
    .filter(
      (row) =>
        row.goalInstanceId !== goalInstanceId &&
        isOverlayActive(row.status) &&
        HashSet.has(own, identity(row)),
    )
    .map((row) =>
      WikiConflict.cases.overlay_overlap.make({
        kind: row.kind,
        key: row.key,
        otherGoalInstanceId: row.goalInstanceId,
      }),
    );
  const latest = MutableHashMap.fromIterable(
    Iterable.map(
      keys
        .flatMap((row) =>
          row.status === "promoted" &&
          row.promotedRevision !== null &&
          row.promotedRevision > baseRevisionAtOpen &&
          HashSet.has(own, identity(row))
            ? [{ ...row, promotedRevision: row.promotedRevision }]
            : [],
        )
        .toSorted((a, b) => a.promotedRevision - b.promotedRevision),
      (row) => [identity(row), row] as const,
    ),
  );
  const baseChanges = [...MutableHashMap.values(latest)].map((row) =>
    WikiConflict.cases.base_changed.make({
      kind: row.kind,
      key: row.key,
      baseRevisionAtOpen,
      changedRevision: row.promotedRevision,
    }),
  );
  const unique = MutableHashMap.fromIterable(
    Iterable.map(
      [...overlaps, ...baseChanges],
      (conflict) => [JSON.stringify(conflict), conflict] as const,
    ),
  );
  return [...MutableHashMap.values(unique)].toSorted(conflictOrder);
};
