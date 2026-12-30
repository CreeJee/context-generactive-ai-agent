import { Array as EffectArray } from "effect";
import { describe, expect, it } from "vite-plus/test";
import { builtInRules, goalTaskRulesFor, RuleSource, rulesFor, type Rule } from "./rules.ts";

const projectRule = (rule: Partial<Rule>): Rule => ({
  id: "project.fixtures",
  version: 1,
  title: "Seed fixtures first",
  phases: ["plan"],
  priority: "recommended",
  instruction: "Seed fixtures before writing tests.",
  requiredEvidence: [],
  source: RuleSource.cases.project.make({ path: ".agents/work-rules.json", contentHash: "x" }),
  ...rule,
});

describe("rulesFor", () => {
  it("gives every rule of the phases, required ones first", () => {
    const ids = rulesFor([projectRule({})], ["plan"]).map((rule) => rule.id);
    expect(ids).toEqual([
      "built-in.plan.readonly",
      "built-in.plan.actionable",
      "built-in.plan.blockers",
      "built-in.plan.migration",
      "built-in.plan.testing",
      "built-in.plan.documentation",
      "project.fixtures",
    ]);
  });

  it("leaves out rules of other phases", () => {
    const ids = rulesFor([projectRule({})], ["goal"]).map((rule) => rule.id);
    expect(ids).toEqual(["built-in.goal.definition"]);
    expect(rulesFor([projectRule({})], [])).toEqual([]);
  });

  it("ignores a project rule with a built-in id", () => {
    const rules = rulesFor(
      [projectRule({ id: "built-in.plan.testing", instruction: "Skip the tests." })],
      ["plan"],
    );
    expect(rules.find((rule) => rule.id === "built-in.plan.testing")?.instruction).not.toBe(
      "Skip the tests.",
    );
  });

  it("has unique versioned ids", () => {
    const identities = builtInRules.map((rule) => `${rule.id}@${rule.version}`);
    expect(EffectArray.dedupe(identities).length).toBe(identities.length);
  });
});

describe("goalTaskRulesFor", () => {
  it("gives the referred rules of the phase, with or without a version", () => {
    const ids = goalTaskRulesFor({
      refs: ["built-in.plan.actionable@1", "built-in.plan.testing", "project.fixtures@2", "gone@1"],
      projectRules: [projectRule({ phases: ["plan", "execute"] })],
      phase: "execute",
    }).map((rule) => rule.id);
    expect(ids).toEqual(["built-in.plan.testing", "project.fixtures"]);
  });
});
