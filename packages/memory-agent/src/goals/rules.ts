import {
  Array as EffectArray,
  Function as EffectFunction,
  HashSet,
  Iterable,
  Schema,
  String as Str,
} from "effect";
import type { GoalPhase } from "./goal-state.ts";

/**
 * The work a rule guides: defining the Goal, planning, executing Goal tasks or verifying them. Rule
 * files name these, so they stay apart from the Goal's phases.
 */
export const RulePhase = Schema.Literals(["goal", "plan", "execute", "verify"]);
export type RulePhase = typeof RulePhase.Type;

/**
 * The rules a conversation in each phase reads: planning defines the Goal and plans; while the
 * Plan runs the conversation only revises it. A Goal task's agent and verifier read only the rules its
 * `ruleRefs` name (`goalTaskRulesFor`).
 */
export const rulePhases = {
  chat: [],
  planning: ["goal", "plan"],
  running: ["plan"],
  completed: [],
} as const satisfies Record<GoalPhase, ReadonlyArray<RulePhase>>;

export const RuleSource = Schema.TaggedUnion({
  builtin: { name: Schema.String },
  project: { path: Schema.String, contentHash: Schema.String },
});
export type RuleSource = typeof RuleSource.Type;

export const Rule = Schema.Struct({
  id: Schema.String.pipe(Schema.check(Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/))),
  version: Schema.Int,
  title: Schema.NonEmptyString,
  phases: Schema.Array(RulePhase),
  priority: Schema.Literals(["required", "recommended"]),
  instruction: Schema.NonEmptyString,
  requiredEvidence: Schema.Array(Schema.String),
  source: RuleSource,
});
export type Rule = typeof Rule.Type;

export type GoalTaskRule = Pick<Rule, "id" | "title" | "instruction" | "requiredEvidence">;
export type GoalTaskRulePhase = Extract<RulePhase, "execute" | "verify">;

export interface ResolvedRules {
  readonly rules: readonly Rule[];
  /** `source`: the project's rule file was invalid or unreadable and was skipped. */
  readonly degraded: readonly "source"[];
}

const builtInRuleInputs: readonly Omit<Rule, "source">[] = [
  {
    id: "built-in.goal.definition",
    version: 3,
    title: "Define expected results before implementation",
    phases: ["goal"],
    priority: "required",
    instruction:
      "Record the problem, observable expected results, constraints, non-goals, assumptions and blocking questions. Do not turn implementation guesses into requirements. Give every word one meaning: find what an unknown or ambiguous word means, keep it in the project's vocabulary once the user confirmed it, and ask about a meaning you could not find.",
    requiredEvidence: [
      "A saved Goal artifact with no unanswered blocking question before acting",
      "The words the Goal depends on are in the project's vocabulary with meanings the user confirmed",
    ],
  },
  {
    id: "built-in.plan.readonly",
    version: 1,
    title: "Planning is read-only",
    phases: ["plan"],
    priority: "required",
    instruction:
      "Investigate without changing project files, delegating, or using write-capable external tools.",
    requiredEvidence: ["No project mutation was performed during Plan"],
  },
  {
    id: "built-in.plan.actionable",
    version: 1,
    title: "Plans have executable Goal tasks",
    phases: ["plan"],
    priority: "required",
    instruction:
      "Give Goal tasks stable ids, explicit dependencies and observable acceptance criteria. Put applicable Goal Task Rule ids in ruleRefs without copying the rule text.",
    requiredEvidence: ["A saved Plan artifact tied to the current Goal version"],
  },
  {
    id: "built-in.plan.blockers",
    version: 1,
    title: "Defer questions until independent planning is exhausted",
    phases: ["plan"],
    priority: "required",
    instruction:
      "Record unresolved decisions and their dependencies, complete independent read-only investigation and planning first, then ask only about decisions that actually block further progress. Non-blocking questions alone do not prevent a ready Plan; never guess an answer needed for safe execution.",
    requiredEvidence: [
      "Independent investigation and Goal tasks were completed before a blocker was raised",
    ],
  },
  {
    id: "built-in.execute.approved",
    version: 1,
    title: "Execute only an approved current Plan",
    phases: ["execute"],
    priority: "required",
    instruction:
      "Execute only the approved Plan tied to the current Goal. Work one active Goal task at a time and do not claim completion from intention.",
    requiredEvidence: ["The active Goal task and its verification result"],
  },
  {
    id: "built-in.verify.evidence",
    version: 1,
    title: "Completion requires evidence",
    phases: ["verify"],
    priority: "required",
    instruction:
      "Check every applicable acceptance criterion and rule. Report failures explicitly; do not silently repair or waive them.",
    requiredEvidence: ["Evidence or an explicit failure for every checked criterion"],
  },
  {
    id: "built-in.plan.migration",
    version: 1,
    title: "Plan reversible migrations",
    phases: ["plan", "execute", "verify"],
    priority: "recommended",
    instruction:
      "For schema or data changes, specify compatibility order, rollback behavior, backfill strategy and validation.",
    requiredEvidence: ["Migration compatibility and rollback were considered"],
  },
  {
    id: "built-in.plan.testing",
    version: 1,
    title: "Plan verification with the change",
    phases: ["plan", "execute", "verify"],
    priority: "recommended",
    instruction:
      "Name the smallest checks that prove the Goal task, then include broader regression checks appropriate to the affected area.",
    requiredEvidence: ["Commands or observations and their actual results"],
  },
  {
    id: "built-in.plan.documentation",
    version: 1,
    title: "Research authoritative interfaces",
    phases: ["plan"],
    priority: "recommended",
    instruction:
      "When behavior depends on an external API or library version, research the authoritative documentation and record the relevant constraint in the Plan.",
    requiredEvidence: ["The authoritative source or installed implementation was checked"],
  },
];

export const builtInRules: readonly Rule[] = builtInRuleInputs.map((rule) => ({
  ...rule,
  source: RuleSource.cases.builtin.make({ name: rule.id }),
}));

/**
 * The rules a conversation in `phases` reads: every built-in and project rule of those phases,
 * required ones first. A project rule with a built-in id is ignored. The recommended rules are few
 * and short, so all of them go to the model, which judges which apply.
 */
export const rulesFor: {
  (phases: ReadonlyArray<RulePhase>): (projectRules: readonly Rule[]) => readonly Rule[];
  (projectRules: readonly Rule[], phases: ReadonlyArray<RulePhase>): readonly Rule[];
} = EffectFunction.dual(2, rulesForBody);
function rulesForBody(
  projectRules: readonly Rule[],
  phases: ReadonlyArray<RulePhase>,
): readonly Rule[] {
  const applicable = EffectArray.dedupeWith(
    [...builtInRules, ...projectRules],
    (left, right) => left.id === right.id,
  ).filter((rule) => rule.phases.some((phase) => phases.includes(phase)));
  return [
    ...applicable.filter((rule) => rule.priority === "required"),
    ...applicable.filter((rule) => rule.priority === "recommended"),
  ];
}

/**
 * The rules a Goal task's `ruleRefs` (`id@version` or `id`) name that guide `phase`, as they stand
 * now. A ref to a rule that no longer exists, such as a skill rule of an older Plan, is left out, and
 * so is one for another phase: a planning rule says nothing to the Goal task's agent.
 */
export const goalTaskRulesFor = ({
  refs,
  projectRules,
  phase,
}: {
  readonly refs: readonly string[];
  readonly projectRules: readonly Rule[];
  readonly phase: GoalTaskRulePhase;
}): readonly GoalTaskRule[] => {
  const ids = HashSet.fromIterable(
    Iterable.map(refs, (ref) => EffectArray.headNonEmpty(Str.split(ref, "@"))),
  );
  return rulesFor(projectRules, [phase]).filter((rule) => HashSet.has(ids, rule.id));
};
