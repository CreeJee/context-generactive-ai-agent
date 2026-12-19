import { gatedTransport } from "../../../tests/support/native-owner.ts";
import { withTestPlatform } from "../../../tests/support/platform.ts";
import { Deferred, Effect, Fiber, FileSystem } from "effect";
import { SecureRandom } from "effect/crypto";
import { expect, it } from "vite-plus/test";
import { makeNativeOwner, OwnerInspection, type OwnerTransport } from "./client.ts";
import { OwnerCommand } from "./worker-protocol.ts";
import { loadTurbovec } from "../../../../turbovec/index.js";

it("binds one-shot native control, rejects snapshot duplicates, and never recycles issued tokens", () =>
  Effect.gen(function* () {
    const crypto = yield* SecureRandom.SecureRandom;
    const { SearchControl, VectorIndex } = loadTurbovec();
    const baseline = SearchControl.count();
    const index = new VectorIndex(384, 4);
    const vectors = new Float32Array(768);
    vectors[0] = 1;
    vectors[385] = 1;
    index.add(vectors, ["1", "2"]);
    expect(() => index.validateIds(["1", "1"])).toThrow("Vector snapshot mapping mismatch");
    expect(() => index.validateIds(["01", "2"])).toThrow("Vector snapshot mapping mismatch");
    index.validateIds(["2", "1"]);
    const seed = yield* crypto.uuidV4();
    const owner = yield* crypto.uuidV4();
    const control = new SearchControl(seed, owner, "epoch", "request", 2000);
    const token = control.token();
    const query = vectors.slice(0, 384);
    try {
      expect(() => new SearchControl(seed, "other", "epoch", "request", 2000)).toThrow(
        "Control registration rejected",
      );
      expect(index.searchControlled(query, 1, token, "other", "epoch", "request", ["1"]).kind).toBe(
        "invalid-input",
      );
      expect(index.searchControlled(query, 1, token, owner, "other", "request", ["1"]).kind).toBe(
        "invalid-input",
      );
      expect(index.searchControlled(query, 1, token, owner, "epoch", "other", ["1"]).kind).toBe(
        "invalid-input",
      );
      expect(index.searchControlled(query, 1, token, owner, "epoch", "request", ["1"]).kind).toBe(
        "success",
      );
      expect(index.searchControlled(query, 1, token, owner, "epoch", "request", ["1"]).kind).toBe(
        "invalid-input",
      );
    } finally {
      control.close();
    }
    const newer = new SearchControl(seed, owner, "epoch", "request", 2000);
    try {
      expect(newer.token()).not.toBe(token);
      control.cancel();
      control.close();
      expect(index.searchControlled(query, 1, token, owner, "epoch", "request", ["1"]).kind).toBe(
        "invalid-input",
      );
      expect(
        index.searchControlled(query, 1, newer.token(), owner, "epoch", "request", ["1"]).kind,
      ).toBe("success");
    } finally {
      newer.close();
    }
    expect(SearchControl.count()).toBe(baseline);
  }).pipe(withTestPlatform, Effect.scoped, Effect.runPromise));

it("closes native controls on rejected input, queued/active interruption, worker failure and Scope shutdown", () =>
  Effect.gen(function* () {
    const { SearchControl } = loadTurbovec();
    const baseline = SearchControl.count();
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "control-life-" });
    for (const mode of ["failure", "shutdown"] as const) {
      yield* Effect.scoped(
        Effect.gen(function* () {
          const posted = yield* Deferred.make<OwnerTransport>();
          const owner = yield* makeNativeOwner(
            {
              kind: "setup",
              epoch: mode,
              dimensions: 384,
              bits: 4,
              cacheDirectory: directory,
            },
            new URL("./worker.ts", import.meta.url),
            // Gate transport, not native CPU. Lifetime/cleanup assertion only.
            gatedTransport((command, transport) =>
              OwnerCommand.guards["vector-search-controlled"](command) &&
              command.requestId !== "bad"
                ? Deferred.succeed(posted, transport).pipe(Effect.andThen(Effect.never))
                : transport.send(command),
            ),
          );
          const query = new Float32Array(384);
          query[0] = 1;
          const request = (id: string, allowedIds = ["1"]) =>
            owner.execute(
              OwnerCommand.cases["vector-search-controlled"].make({
                epoch: owner.epoch,
                requestId: id,
                query,
                k: 1,
                allowedIds,
                budgetMs: 2000,
              }),
            );
          expect(yield* Effect.flip(request("bad", ["01"]))).toMatchObject({
            reason: "invalid-input",
          });
          expect(SearchControl.count()).toBe(baseline);
          const active = yield* Effect.forkScoped(request("active"));
          const transport = yield* Deferred.await(posted);
          const queued = yield* Effect.forkScoped(request("queued"));
          yield* owner.inspect.pipe(
            Effect.repeat({
              until: (state) => OwnerInspection.$is("open")(state) && state.queued === 1,
            }),
          );
          expect(SearchControl.count()).toBe(baseline + 2);
          yield* Fiber.interrupt(queued);
          expect(SearchControl.count()).toBe(baseline + 1);
          yield* Fiber.interrupt(active);
          expect(SearchControl.count()).toBe(baseline);
          expect(yield* owner.inspect).toEqual(OwnerInspection.open({ active: 1, queued: 0 }));
          const pending = yield* Effect.forkScoped(request("pending"));
          yield* owner.inspect.pipe(
            Effect.repeat({
              until: (state) => OwnerInspection.$is("open")(state) && state.queued === 1,
            }),
          );
          expect(SearchControl.count()).toBe(baseline + 1);
          const outcome =
            mode === "failure"
              ? yield* transport.terminate.pipe(
                  Effect.andThen(Effect.flip(Fiber.join(pending))),
                  Effect.map((error) => ({ reason: error.reason, count: SearchControl.count() })),
                )
              : { reason: "shutdown", count: baseline }; // Scope owns the remaining queued control and worker.
          expect(outcome).toEqual({
            reason: mode === "failure" ? "worker-exit" : "shutdown",
            count: baseline,
          });
        }),
      );
      expect(SearchControl.count()).toBe(baseline);
    }
  }).pipe(withTestPlatform, Effect.scoped, Effect.timeout("5 seconds"), Effect.runPromise));
