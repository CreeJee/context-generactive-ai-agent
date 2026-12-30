import { describe, expect, it } from "vite-plus/test";
import type { CodeModule, PlanGoalTask } from "./contracts.ts";
import { resolvePlanDependencies } from "./plan-code-analysis.ts";

const mod = (path: string, imports: string[] = [], reexports: string[] = []): CodeModule => ({
  path,
  imports,
  reexports,
  exports: [],
  lines: 1,
});
const goalTask = (id: string, boundaries: string[], dependsOn: string[] = []): PlanGoalTask => ({
  id,
  boundaries,
  dependsOn,
});
const resolve = (modules: CodeModule[], goalTasks: PlanGoalTask[]) =>
  resolvePlanDependencies({ graph: { modules }, goalTasks, adrs: [] });

describe("resolvePlanDependencies", () => {
  it("finds a missing dependency through an import", () => {
    const result = resolve(
      [mod("a.ts", ["b.ts"]), mod("b.ts")],
      [goalTask("A", ["a.ts"]), goalTask("B", ["b.ts"])],
    );
    expect(result.missingDependencies).toEqual([
      { from: "A", to: "B", reason: "imports_boundary", fromFile: "a.ts", toFile: "b.ts" },
    ]);
  });

  it("finds a missing dependency through a re-export", () => {
    const result = resolve(
      [mod("a.ts", [], ["b.ts"]), mod("b.ts")],
      [goalTask("A", ["a.ts"]), goalTask("B", ["b.ts"])],
    );
    expect(result.missingDependencies.map((m) => m.reason)).toEqual(["reexports_boundary"]);
  });

  it("follows one barrel hop", () => {
    const result = resolve(
      [mod("a.ts", ["index.ts"]), mod("index.ts", [], ["lib/b.ts"]), mod("lib/b.ts")],
      [goalTask("A", ["a.ts"]), goalTask("B", ["lib/"])],
    );
    expect(result.missingDependencies).toEqual([
      {
        from: "A",
        to: "B",
        reason: "imports_boundary",
        fromFile: "a.ts",
        toFile: "lib/b.ts",
        viaBarrel: "index.ts",
      },
    ]);
  });

  it("skips pairs ordered transitively or in reverse", () => {
    const modules = [mod("a.ts", ["b.ts"]), mod("b.ts"), mod("m.ts")];
    expect(
      resolve(modules, [
        goalTask("A", ["a.ts"], ["M"]),
        goalTask("M", ["m.ts"], ["B"]),
        goalTask("B", ["b.ts"]),
      ]).missingDependencies,
    ).toEqual([]);
    expect(
      resolve(modules, [goalTask("A", ["a.ts"]), goalTask("B", ["b.ts"], ["A"])])
        .missingDependencies,
    ).toEqual([]);
  });

  it("reports overlaps only between unordered Goal tasks", () => {
    const modules = [mod("x/a.ts")];
    expect(
      resolve(modules, [goalTask("A", ["x/"]), goalTask("B", ["x/a.ts"])]).boundaryOverlaps,
    ).toEqual([{ left: "A", right: "B", files: ["x/"] }]);
    expect(
      resolve(modules, [goalTask("A", ["x/"]), goalTask("B", ["x/a.ts"], ["A"])]).boundaryOverlaps,
    ).toEqual([]);
  });

  it("warns on more than four files", () => {
    const result = resolve(
      [mod("d/1.ts"), mod("d/2.ts"), mod("d/3.ts")],
      [goalTask("A", ["d/", "new.ts", "other.ts"])],
    );
    expect(result.budgetWarnings).toEqual([
      { reason: "too_many_files", goalTaskId: "A", fileCount: 5, limit: 4 },
    ]);
  });

  it("warns when a fanIn>=5 module is mixed with more than two consumers", () => {
    const consumers = ["c1.ts", "c2.ts", "c3.ts", "c4.ts", "c5.ts"].map((p) => mod(p, ["k.ts"]));
    const result = resolve(
      [mod("k.ts"), ...consumers],
      [goalTask("A", ["k.ts", "c1.ts", "c2.ts", "c3.ts"])],
    );
    expect(result.budgetWarnings).toEqual([
      {
        reason: "contract_mixed_with_consumers",
        goalTaskId: "A",
        contractFiles: ["k.ts"],
        consumerFiles: ["c1.ts", "c2.ts", "c3.ts"],
      },
    ]);
    expect(result.modules.find((m) => m.path === "k.ts")?.fanIn).toBe(5);
  });
});
