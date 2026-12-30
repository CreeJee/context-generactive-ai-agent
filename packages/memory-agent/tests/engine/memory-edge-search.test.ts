import * as Num from "effect/Number";
import * as Order from "effect/Order";
import { Effect, Iterable, MutableHashMap, Option } from "effect";
import { expect } from "vite-plus/test";
import { nativeVectorIndexLayer } from "../../src/memory/embedding/native-vector-index.ts";
import { MemoryEdgeSearch } from "../../src/memory/edge-search.ts";
import { conversation } from "../support/memory-edge-search.ts";
import { testAgent } from "../support/test-env.ts";

testAgent({ vectorIndex: nativeVectorIndexLayer })("memory edges", (it) => {
  it.effect("expands from a seed with decaying utility and explains each path", () =>
    Effect.gen(function* () {
      const { project, user, assistant, call, result } = yield* conversation;
      const { visits, complete } = yield* (yield* MemoryEdgeSearch).traverse(
        MutableHashMap.fromIterable([[result.id, 1]]),
        { budget: 10, minUtility: 0.5, projectIds: [project.id] },
      );
      expect(complete).toBe(true);
      const byId = MutableHashMap.fromIterable(
        Iterable.map(visits, (visit) => [visit.memoryNode.id, visit]),
      );
      const visit = (id: string) => Option.getOrUndefined(MutableHashMap.get(byId, id));
      expect(visit(result.id)).toMatchObject({ utility: 1, path: [] });
      expect(visit(call.id)?.utility).toBeCloseTo(0.95);
      expect(visit(assistant.id)?.utility).toBeCloseTo(0.95 * 0.95);
      expect(visit(user.id)?.utility).toBeCloseTo(0.95 * 0.95 * 0.9);
      expect(visit(user.id)?.path).toEqual([
        { memoryNodeId: call.id, kind: "returns", direction: "in" },
        { memoryNodeId: assistant.id, kind: "calls", direction: "in" },
        { memoryNodeId: user.id, kind: "reply", direction: "out" },
      ]);
      // Visits come out strongest first.
      expect(visits.map((visit) => visit.utility)).toEqual(
        visits.map((visit) => visit.utility).toSorted(Order.flip(Num.Order)),
      );
    }),
  );
});
