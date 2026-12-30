import * as Num from "effect/Number";
import * as Order from "effect/Order";
import { Effect, Iterable, MutableHashMap, Option } from "effect";
import { expect } from "vite-plus/test";
import { nativeVectorIndexLayer } from "../../src/memory/embedding/native-vector-index.ts";
import { MemoryLinkSearch } from "../../src/memory/link-search.ts";
import { conversation } from "../support/memory-link-search.ts";
import { testAgent } from "../support/test-env.ts";

testAgent({ vectorIndex: nativeVectorIndexLayer })("memory links", (it) => {
  it.effect("expands from a seed with decaying utility and explains each path", () =>
    Effect.gen(function* () {
      const { project, user, assistant, call, result } = yield* conversation;
      const { visits, complete } = yield* (yield* MemoryLinkSearch).traverse(
        MutableHashMap.fromIterable([[result.id, 1]]),
        { budget: 10, minUtility: 0.5, projectIds: [project.id] },
      );
      expect(complete).toBe(true);
      const byId = MutableHashMap.fromIterable(
        Iterable.map(visits, (visit) => [visit.memoryEntry.id, visit]),
      );
      const visit = (id: string) => Option.getOrUndefined(MutableHashMap.get(byId, id));
      expect(visit(result.id)).toMatchObject({ utility: 1, path: [] });
      expect(visit(call.id)?.utility).toBeCloseTo(0.95);
      expect(visit(assistant.id)?.utility).toBeCloseTo(0.95 * 0.95);
      expect(visit(user.id)?.utility).toBeCloseTo(0.95 * 0.95 * 0.9);
      expect(visit(user.id)?.path).toEqual([
        { memoryEntryId: call.id, kind: "returns", direction: "in" },
        { memoryEntryId: assistant.id, kind: "calls", direction: "in" },
        { memoryEntryId: user.id, kind: "reply", direction: "out" },
      ]);
      // Visits come out strongest first.
      expect(visits.map((visit) => visit.utility)).toEqual(
        visits.map((visit) => visit.utility).toSorted(Order.flip(Num.Order)),
      );
    }),
  );
});
