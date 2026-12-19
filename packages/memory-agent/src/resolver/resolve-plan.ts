import { Array as EffectArray, HashMap, HashSet, Iterable, Option } from "effect";
import { overlappingBoundaries } from "../kanban/scheduler.ts";
import type { Adr } from "../wiki/contracts.ts";
import type {
  BoundaryOverlap,
  BudgetWarning,
  CodeGraph,
  CodeModule,
  ExportSymbol,
  MissingDependency,
  PlanCard,
  PlanResolution,
} from "./contracts.ts";

/**
 * The plan resolver: a pure check of a Goal's cards against the Goal-HEAD 코드그래프 (see
 * README.md). It finds missing `dependsOn` edges, boundary overlaps between unordered cards and
 * budget warnings, with no model call.
 */

/** Files a card may cover before it gets `too_many_files`. */
export const cardFileLimit = 4;
/** fanIn from which a module is a shared contract module. */
export const contractFanIn = 5;
/** Consumer files a card may change together with a contract module. */
const consumerLimit = 2;

export interface ResolvedModule {
  readonly path: string;
  readonly fanIn: number;
  readonly exports: readonly ExportSymbol[];
}

export interface CardAdrs {
  readonly cardId: string;
  readonly adrIds: readonly string[];
}

export interface PlanResolutionReport extends PlanResolution {
  /** Modules inside some card's boundaries. */
  readonly modules: readonly ResolvedModule[];
  /** ADRs whose modulePaths meet a card's boundaries. */
  readonly relatedAdrs: readonly CardAdrs[];
}

export interface ResolvePlanInput {
  readonly graph: CodeGraph;
  readonly cards: readonly PlanCard[];
  readonly adrs: readonly Pick<Adr, "adrId" | "modulePaths">[];
}

const trimSlash = (path: string) => path.replace(/\/$/u, "");

const covers = (boundary: string, path: string) =>
  path === boundary || path.startsWith(`${trimSlash(boundary)}/`);

const meets = (left: string, right: string) => covers(left, right) || covers(right, left);

const emptyModule = (path: string): CodeModule => ({
  path,
  imports: [],
  reexports: [],
  exports: [],
  lines: 0,
});

/** Cards reachable from `id` through dependsOn, `id` excluded. */
const reachable = (
  byId: HashMap.HashMap<string, PlanCard>,
  id: string,
): HashSet.HashSet<string> => {
  const dependsOn = (card: string): readonly string[] =>
    Option.match(HashMap.get(byId, card), { onNone: () => [], onSome: (c) => c.dependsOn });
  const visit = (seen: HashSet.HashSet<string>, next: string): HashSet.HashSet<string> =>
    HashSet.has(seen, next) ? seen : dependsOn(next).reduce(visit, HashSet.add(seen, next));
  return HashSet.remove(dependsOn(id).reduce(visit, HashSet.empty<string>()), id);
};

export const resolvePlanDependencies = ({
  graph,
  cards,
  adrs,
}: ResolvePlanInput): PlanResolutionReport => {
  const modulesByPath = HashMap.fromIterable(
    Iterable.map(graph.modules, (module) => [module.path, module] as const),
  );
  const moduleOf = (path: string) =>
    Option.getOrElse(HashMap.get(modulesByPath, path), () => emptyModule(path));
  const byId = HashMap.fromIterable(Iterable.map(cards, (card) => [card.id, card] as const));
  const reach = HashMap.fromIterable(
    Iterable.map(cards, (card) => [card.id, reachable(byId, card.id)] as const),
  );
  const reaches = (from: string, to: string) =>
    Option.match(HashMap.get(reach, from), {
      onNone: () => false,
      onSome: (set) => HashSet.has(set, to),
    });
  const ordered = (left: string, right: string) => reaches(left, right) || reaches(right, left);

  const filesOf = HashMap.fromIterable(
    Iterable.map(
      cards,
      (card) =>
        [
          card.id,
          graph.modules.flatMap((module) =>
            card.boundaries.some((boundary) => covers(boundary, module.path)) ? [module.path] : [],
          ),
        ] as const,
    ),
  );
  const cardFiles = (id: string): readonly string[] =>
    Option.getOrElse(HashMap.get(filesOf, id), () => []);
  const cardFileSet = (id: string) => HashSet.fromIterable(cardFiles(id));

  const users = graph.modules.reduce(
    (acc, module) =>
      [...module.imports, ...module.reexports].reduce(
        (inner, target) =>
          HashMap.set(
            inner,
            target,
            inner.pipe(
              HashMap.get(target),
              Option.getOrElse(() => HashSet.empty<string>()),
              HashSet.add(module.path),
            ),
          ),
        acc,
      ),
    HashMap.empty<string, HashSet.HashSet<string>>(),
  );
  const usersOf = (path: string) =>
    Option.getOrElse(HashMap.get(users, path), () => HashSet.empty<string>());
  const fanIn = (path: string) => HashSet.size(usersOf(path));

  /** Files of `to` that `target` is, or re-exports in one barrel hop. */
  const hits = (target: string, toFiles: HashSet.HashSet<string>) =>
    HashSet.has(toFiles, target)
      ? [{ toFile: target, viaBarrel: Option.none<string>() }]
      : moduleOf(target).reexports.flatMap((inner) =>
          HashSet.has(toFiles, inner) ? [{ toFile: inner, viaBarrel: Option.some(target) }] : [],
        );

  const edgesOf = (module: CodeModule) => [
    ...module.imports.map((target) => ({ target, reason: "imports_boundary" as const })),
    ...module.reexports.map((target) => ({ target, reason: "reexports_boundary" as const })),
  ];

  const missingDependencies: MissingDependency[] = cards.flatMap((from) =>
    cards.flatMap((to) => {
      const own = cardFileSet(from.id);
      const toFiles = cardFileSet(to.id);
      const found =
        to.id === from.id || ordered(from.id, to.id)
          ? []
          : cardFiles(from.id).flatMap((fromFile) =>
              edgesOf(moduleOf(fromFile)).flatMap(({ target, reason }) =>
                HashSet.has(own, target)
                  ? []
                  : hits(target, toFiles).map(({ toFile, viaBarrel }) => ({
                      from: from.id,
                      to: to.id,
                      reason,
                      fromFile,
                      toFile,
                      ...Option.match(viaBarrel, {
                        onNone: () => ({}),
                        onSome: (barrel) => ({ viaBarrel: barrel }),
                      }),
                    })),
              ),
            );
      return EffectArray.take(found, 1);
    }),
  );

  const boundaryOverlaps: BoundaryOverlap[] = cards.flatMap((left, index) =>
    cards.slice(index + 1).flatMap((right) => {
      const files = ordered(left.id, right.id) ? [] : overlappingBoundaries(left, right);
      return files.length === 0 ? [] : [{ left: left.id, right: right.id, files }];
    }),
  );

  const fileCount = (card: PlanCard) =>
    card.boundaries.reduce((sum, boundary) => {
      const inside = EffectArray.countBy(graph.modules, (module) => covers(boundary, module.path));
      return sum + (inside === 0 ? 1 : inside);
    }, 0);

  const budgetWarnings: BudgetWarning[] = cards.flatMap((card) => {
    const count = fileCount(card);
    const tooMany: BudgetWarning[] =
      count > cardFileLimit
        ? [{ reason: "too_many_files", cardId: card.id, fileCount: count, limit: cardFileLimit }]
        : [];
    const files = cardFiles(card.id);
    const contractFiles = files.filter((file) => fanIn(file) >= contractFanIn);
    const consumerFiles = files.filter(
      (file) =>
        !contractFiles.includes(file) &&
        contractFiles.some((contract) => HashSet.has(usersOf(contract), file)),
    );
    const mixed: BudgetWarning[] =
      contractFiles.length > 0 && consumerFiles.length > consumerLimit
        ? [
            {
              reason: "contract_mixed_with_consumers",
              cardId: card.id,
              contractFiles,
              consumerFiles,
            },
          ]
        : [];
    return [...tooMany, ...mixed];
  });

  const modules: ResolvedModule[] = graph.modules.flatMap((module) =>
    cards.some((card) => HashSet.has(cardFileSet(card.id), module.path))
      ? [{ path: module.path, fanIn: fanIn(module.path), exports: module.exports }]
      : [],
  );

  const relatedAdrs: CardAdrs[] = cards.flatMap((card) => {
    const adrIds = adrs.flatMap((adr) =>
      adr.modulePaths.some((path) => card.boundaries.some((boundary) => meets(boundary, path)))
        ? [adr.adrId]
        : [],
    );
    return adrIds.length === 0 ? [] : [{ cardId: card.id, adrIds }];
  });

  return { missingDependencies, boundaryOverlaps, budgetWarnings, modules, relatedAdrs };
};
