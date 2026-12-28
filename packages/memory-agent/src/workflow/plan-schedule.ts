import {
  Array as EffectArray,
  Chunk,
  Data,
  Effect,
  Function as EffectFunction,
  HashMap,
  HashSet,
  Iterable,
  Option,
  Schema,
} from "effect";
import {
  cardWaitsForNobody,
  stepProgressStatus,
  type CardStatus,
  type StepProgressStatus,
} from "./card.ts";
import type { PlanStep } from "./workflow.ts";
import { JsonTaggedUnion } from "../json-tagged-union.ts";

/** A dependency defect the model can fix by revising the Plan's step ids or dependsOn. */
export const PlanDependencyIssue = JsonTaggedUnion({
  DuplicateStepId: { stepId: Schema.String },
  UnknownDependency: { stepId: Schema.String, dependsOn: Schema.String },
  SelfDependency: { stepId: Schema.String },
  DependencyCycle: { cycle: Schema.Array(Schema.String) },
});
export type PlanDependencyIssue = typeof PlanDependencyIssue.Type;

export class PlanDependenciesRejected extends Schema.TaggedError<
  PlanDependenciesRejected,
  { readonly brand: unique symbol }
>()("PlanDependenciesRejected", { issues: Schema.NonEmptyArray(PlanDependencyIssue) }) {}

type DependencyStep = Pick<PlanStep, "id" | "dependsOn"> &
  Partial<Pick<PlanStep, "hold" | "approval">>;

/** Edges to other existing steps; unknown and self references carry no ordering. */
const knownDependencies = (steps: readonly DependencyStep[]) => {
  const ids = HashSet.fromIterable(Iterable.map(steps, (step) => step.id));
  return (step: DependencyStep) =>
    EffectArray.dedupe(step.dependsOn.filter((id) => id !== step.id && HashSet.has(ids, id)));
};

export function planDependencyIssues(
  steps: readonly DependencyStep[],
): ReadonlyArray<PlanDependencyIssue> {
  const ids = HashSet.fromIterable(Iterable.map(steps, (step) => step.id));
  // Every repeat of an id after its first step is one duplicate.
  const duplicates = steps.flatMap((step, index): PlanDependencyIssue[] =>
    steps.findIndex((other) => other.id === step.id) < index
      ? [PlanDependencyIssue.cases.DuplicateStepId.make({ stepId: step.id })]
      : [],
  );
  const references = steps.flatMap((step) =>
    EffectArray.dedupe(step.dependsOn).flatMap((dependsOn): PlanDependencyIssue[] =>
      dependsOn === step.id
        ? [PlanDependencyIssue.cases.SelfDependency.make({ stepId: step.id })]
        : HashSet.has(ids, dependsOn)
          ? []
          : [PlanDependencyIssue.cases.UnknownDependency.make({ stepId: step.id, dependsOn })],
    ),
  );

  const edges = knownDependencies(steps);
  const dependencies = HashMap.fromIterable(Iterable.map(steps, (step) => [step.id, edges(step)]));
  // Depth-first search; every back edge closes one reported cycle. A Plan is small, so the
  // search recurses as deep as its longest dependency chain.
  const visit = (search: CycleSearch, id: string, path: ReadonlyArray<string>): CycleSearch => {
    const along = EffectArray.append(path, id);
    const searched = EffectArray.reduce(
      Option.getOrElse(HashMap.get(dependencies, id), () => []),
      search,
      (search, next) =>
        Option.match(
          EffectArray.findFirstIndex(along, (onPath) => onPath === next),
          {
            onSome: (index) => ({
              ...search,
              cycles: Chunk.append(
                search.cycles,
                PlanDependencyIssue.cases.DependencyCycle.make({
                  cycle: [...along.slice(index), next],
                }),
              ),
            }),
            onNone: () =>
              HashSet.has(search.finished, next) ? search : visit(search, next, along),
          },
        ),
    );
    return { ...searched, finished: HashSet.add(searched.finished, id) };
  };
  const unsearched: CycleSearch = { cycles: Chunk.empty(), finished: HashSet.empty() };
  // Searches start from the steps in Plan order, so the cycles are reported in that order.
  const starts = EffectArray.dedupe(Iterable.map(steps, (step) => step.id));
  const { cycles } = EffectArray.reduce(starts, unsearched, (search, id) =>
    HashSet.has(search.finished, id) ? search : visit(search, id, []),
  );
  return [...duplicates, ...references, ...cycles];
}

/**
 * The cycles found so far, and the steps whose dependencies are all searched. A Chunk adds a
 * cycle without copying the ones before it.
 */
interface CycleSearch {
  readonly cycles: Chunk.Chunk<PlanDependencyIssue>;
  readonly finished: HashSet.HashSet<string>;
}

/** Plan saves reject dependency defects; persisted Plans are only read through planSchedule. */
export const validatePlanDependencies = Effect.fnUntraced(function* (
  steps: readonly DependencyStep[],
): Effect.fn.Return<void, PlanDependenciesRejected> {
  const issues = planDependencyIssues(steps);
  if (EffectArray.isReadonlyArrayNonEmpty(issues))
    return yield* PlanDependenciesRejected.make({ issues });
});

/**
 * Status of a card not started yet: ready once every known dependency is done, unless held or
 * waiting for approval.
 */
export const notStartedStatus: {
  (
    isDone: (id: string) => boolean,
  ): (steps: readonly DependencyStep[]) => ReturnType<typeof notStartedStatusBody>;
} & typeof notStartedStatusBody = EffectFunction.dual(2, notStartedStatusBody);
function notStartedStatusBody(
  steps: readonly DependencyStep[],
  isDone: (id: string) => boolean,
): (step: DependencyStep) => "ready" | "backlog" {
  const edges = knownDependencies(steps);
  return (step) => (cardWaitsForNobody(step) && edges(step).every(isDone) ? "ready" : "backlog");
}

interface AncestorSearch {
  readonly seen: HashSet.HashSet<string>;
  readonly order: Chunk.Chunk<string>;
}

/** Reachable known dependencies of each step in topological order (prerequisites first). */
const ancestorIds = (steps: readonly DependencyStep[]) => {
  const byId = HashMap.fromIterable(Iterable.map(steps, (step) => [step.id, step] as const));
  const edges = knownDependencies(steps);
  const visit = (id: string, state: AncestorSearch): AncestorSearch => {
    if (HashSet.has(state.seen, id)) return state;
    const marked: AncestorSearch = { ...state, seen: HashSet.add(state.seen, id) };
    const node = HashMap.get(byId, id);
    if (Option.isNone(node)) return marked;
    const afterDeps = EffectArray.reduce(edges(node.value), marked, (current, dep) =>
      visit(dep, current),
    );
    return { ...afterDeps, order: Chunk.append(afterDeps.order, id) };
  };
  return (step: DependencyStep): ReadonlyArray<string> => {
    const start: AncestorSearch = { seen: HashSet.make(step.id), order: Chunk.empty() };
    return Chunk.toReadonlyArray(
      EffectArray.reduce(edges(step), start, (current, dep) => visit(dep, current)).order,
    );
  };
};

const statusMap = (steps: readonly PlanStep[]) =>
  HashMap.fromIterable(Iterable.map(steps, (step) => [step.id, step.status] as const));

/** Whether every reachable known dependency of `step` is done. */
export const dependenciesDone = (steps: readonly PlanStep[]) => {
  const status = statusMap(steps);
  const ancestors = ancestorIds(steps);
  return (step: DependencyStep) =>
    ancestors(step).every((id) => Option.contains(HashMap.get(status, id), "done"));
};

/** Whether every reachable known dependency of `step` is done or committed in verify. */
export const dependenciesCommitted = (steps: readonly PlanStep[]) => {
  const status = statusMap(steps);
  const ancestors = ancestorIds(steps);
  return (step: DependencyStep) =>
    ancestors(step).every((id) =>
      Option.exists(HashMap.get(status, id), (s) => s === "done" || s === "verify"),
    );
};

/**
 * Whether a waiting card may start before its dependencies are done, on the work those in verify
 * committed. Only a worktree board can: there each card's work has a branch of its own.
 */
export const startsEarly = (steps: readonly PlanStep[]) => {
  const committed = dependenciesCommitted(steps);
  return (step: PlanStep) =>
    step.status === "backlog" && cardWaitsForNobody(step) && committed(step);
};

/**
 * Whether a card waits in verify for its dependencies: it started on their committed work and joins
 * the Goal branch after them. Such a card holds no other card back over files they share, because
 * that card may be a dependency sent back for rework, or one the dependency waits for.
 */
export const waitsInVerify = (steps: readonly PlanStep[]) => {
  const done = dependenciesDone(steps);
  return (step: PlanStep) => step.status === "verify" && !done(step);
};

/** Reachable known dependencies currently in verify, prerequisites before dependents. */
export const verifyDependencies = (steps: readonly PlanStep[]) => {
  const status = statusMap(steps);
  const ancestors = ancestorIds(steps);
  return (step: DependencyStep): ReadonlyArray<string> =>
    ancestors(step).filter((id) => Option.contains(HashMap.get(status, id), "verify"));
};

export interface UnmetDependency {
  readonly id: string;
  /** In the model-facing progress vocabulary, which plan texts keep. */
  readonly status: StepProgressStatus;
}

export interface WaitingStep {
  readonly stepId: string;
  readonly unmet: EffectArray.NonEmptyReadonlyArray<UnmetDependency>;
}

/** Where a card sits in Goal execution's schedule. */
const scheduleStage = {
  done: "done",
  in_progress: "inProgress",
  verify: "inProgress",
  blocked: "blocked",
  developer_decision: "blocked",
  backlog: "notStarted",
  ready: "notStarted",
} as const satisfies Record<CardStatus, string>;

export type PlanSchedule = Data.TaggedEnum<{
  finished: {};
  runnable: {
    readonly ready: ReadonlyArray<string>;
    readonly inProgress: ReadonlyArray<string>;
    readonly waiting: ReadonlyArray<WaitingStep>;
  };
  stalled: {
    readonly blocked: ReadonlyArray<string>;
    readonly waiting: ReadonlyArray<WaitingStep>;
  };
}>;
export const PlanSchedule = Data.taggedEnum<PlanSchedule>();

/**
 * Ready steps have not started and every dependency is done; backlog and ready cards are both
 * not started, so Goal execution schedules them alike. A Plan saved before validation may
 * still name unknown or self dependencies; those are ignored, while a saved cycle never becomes
 * ready and therefore surfaces as a stall the model can repair with update_plan.
 */
export function planSchedule(steps: readonly PlanStep[]): PlanSchedule {
  const status = HashMap.fromIterable(Iterable.map(steps, (step) => [step.id, step.status]));
  const edges = knownDependencies(steps);
  const inStage = (stage: (typeof scheduleStage)[CardStatus]) =>
    steps.filter((step) => scheduleStage[step.status] === stage);
  const inProgress = inStage("inProgress").map((step) => step.id);
  const blocked = inStage("blocked").map((step) => step.id);
  const notStarted = inStage("notStarted").map((step) => ({
    stepId: step.id,
    unmet: edges(step).flatMap((id): UnmetDependency[] => {
      const dependency = Option.getOrElse(HashMap.get(status, id), (): CardStatus => "done");
      return dependency === "done" ? [] : [{ id, status: stepProgressStatus(dependency) }];
    }),
  }));
  const ready = notStarted.filter(({ unmet }) => unmet.length === 0).map(({ stepId }) => stepId);
  const waiting = notStarted.flatMap(({ stepId, unmet }): WaitingStep[] =>
    EffectArray.isReadonlyArrayNonEmpty(unmet) ? [{ stepId, unmet }] : [],
  );
  return ready.length > 0 || inProgress.length > 0
    ? PlanSchedule.runnable({ ready, inProgress, waiting })
    : blocked.length === 0 && waiting.length === 0
      ? PlanSchedule.finished()
      : PlanSchedule.stalled({ blocked, waiting });
}

export const unmetDependencyText = (step: WaitingStep) =>
  `${step.stepId} waits on ${step.unmet.map((dependency) => `${dependency.id} [${dependency.status}]`).join(", ")}`;
