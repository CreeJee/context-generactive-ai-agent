import { NodeFileSystem, NodePath } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Cause, Effect, FileSystem, Layer, Path } from "effect";
import { describe, expect, test } from "vite-plus/test";
import {
  acquireStorageLock,
  developmentBuildId,
  developmentRequestDecision,
  createDevelopmentBoundary,
  presentedBuildId,
} from "./dev-safety.ts";

const fixture = Effect.fn("devSafety.fixture")(function* (prefix: string) {
  const services = yield* Layer.build(Layer.merge(NodeFileSystem.layer, NodePath.layer));
  const fs = yield* Effect.provideContext(FileSystem.FileSystem, services);
  const path = yield* Effect.provideContext(Path.Path, services);
  const root = yield* fs.makeTempDirectoryScoped({ prefix });
  return { fs, path, root };
});

describe("stable development backend safety", () => {
  it.live("fingerprints backend sources but ignores UI-only changes", () =>
    Effect.gen(function* () {
      const { root, fs, path } = yield* fixture("context-agent-dev-fingerprint-");
      const app = path.join(root, "apps", "agent");
      const backendSource = path.join(root, "packages", "memory-agent", "src");
      const uiSource = path.join(app, "app", "entry");
      yield* fs.makeDirectory(path.join(app, "server"), { recursive: true });
      yield* fs.makeDirectory(backendSource, { recursive: true });
      yield* fs.makeDirectory(uiSource, { recursive: true });
      yield* fs.writeFileString(path.join(app, "server", "main.ts"), "export const server = 1;");
      yield* fs.writeFileString(path.join(backendSource, "index.ts"), "export const runtime = 1;");
      const initial = yield* Effect.tryPromise({
        try: () => developmentBuildId(app),
        catch: (cause) => new Cause.UnknownError(cause),
      });
      yield* fs.writeFileString(path.join(uiSource, "chat-panel.tsx"), "export const ui = 2;");
      const uiBuildId = yield* Effect.tryPromise({
        try: () => developmentBuildId(app),
        catch: (cause) => new Cause.UnknownError(cause),
      });
      expect(uiBuildId).toBe(initial);
      // A UI-only HMR update must not block an otherwise valid mutation.
      expect(
        developmentRequestDecision(
          createDevelopmentBoundary({ buildId: initial, instanceId: "instance-test" }),
          "POST",
          "/api/projects",
          uiBuildId,
        ),
      ).toEqual({ kind: "allow" });
      yield* fs.writeFileString(path.join(backendSource, "index.ts"), "export const runtime = 2;");
      const changedBackendId = yield* Effect.tryPromise({
        try: () => developmentBuildId(app),
        catch: (cause) => new Cause.UnknownError(cause),
      });
      expect(changedBackendId).not.toBe(initial);
      // Editing disk sources does not change the running backend's identity.
      expect(
        developmentRequestDecision(
          createDevelopmentBoundary({ buildId: initial, instanceId: "instance-test" }),
          "POST",
          "/api/chat",
          initial,
        ),
      ).toEqual({ kind: "allow" });
      // An unvalidated UI/backend contract must not silently mutate the old backend.
      expect(
        developmentRequestDecision(
          createDevelopmentBoundary({ buildId: initial, instanceId: "instance-test" }),
          "POST",
          "/api/projects",
          changedBackendId,
        ),
      ).toMatchObject({ kind: "reject", status: 409 });
    }),
  );

  test("reports its build and rejects stale or draining mutations", () => {
    const boundary = createDevelopmentBoundary({ buildId: "build-a", instanceId: "instance-test" });
    expect(developmentRequestDecision(boundary, "GET", "/api/health", undefined)).toMatchObject({
      kind: "health",
      status: 200,
    });
    expect(developmentRequestDecision(boundary, "GET", "/api/models", undefined)).toEqual({
      kind: "allow",
    });
    // OAuth callbacks use a separate loopback listener at /auth/callback or /callback,
    // not the app's /api route. The build-id gate does not protect that listener.
    expect(developmentRequestDecision(boundary, "GET", "/auth/callback", "build-b")).toEqual({
      kind: "allow",
    });
    expect(developmentRequestDecision(boundary, "POST", "/api/auth", "build-b")).toMatchObject({
      kind: "reject",
      status: 409,
      error: "backend_restart_required",
      backendBuildId: "build-a",
      presentedBuildId: "build-b",
    });
    expect(developmentRequestDecision(boundary, "POST", "/api/chat", "build-b")).toMatchObject({
      kind: "reject",
      status: 409,
    });
    expect(developmentRequestDecision(boundary, "POST", "/api/chat", "build-a")).toEqual({
      kind: "allow",
    });
    boundary.beginDrain();
    expect(developmentRequestDecision(boundary, "POST", "/api/chat", "build-a")).toMatchObject({
      kind: "reject",
      status: 503,
      error: "backend_restarting",
      backendBuildId: "build-a",
      presentedBuildId: "build-a",
    });
  });

  test("lets a program's mutation through and still holds a stale page to its build", () => {
    const boundary = createDevelopmentBoundary({ buildId: "build-a", instanceId: "instance-test" });
    const decide = (headers: Record<string, string>) =>
      developmentRequestDecision(
        boundary,
        "POST",
        "/api/chat",
        presentedBuildId(boundary, headers),
      );
    // T3 or the ACP bridge reaching the backend's own port sends no browser headers.
    expect(decide({})).toEqual({ kind: "allow" });
    expect(decide({ origin: "http://127.0.0.1:5180" })).toMatchObject({
      kind: "reject",
      status: 409,
    });
    expect(decide({ "sec-fetch-site": "same-origin" })).toMatchObject({ status: 409 });
    expect(
      decide({ origin: "http://127.0.0.1:5173", "x-context-agent-build-id": "build-b" }),
    ).toMatchObject({ status: 409 });
    expect(decide({ "x-context-agent-build-id": "build-b" })).toMatchObject({ status: 409 });
    expect(
      decide({ origin: "http://127.0.0.1:5173", "x-context-agent-build-id": "build-a" }),
    ).toEqual({ kind: "allow" });
  });

  it.live("allows only one live backend owner for a storage root", () =>
    Effect.gen(function* () {
      const { root: storage } = yield* fixture("context-agent-dev-lock-");
      const release = yield* Effect.tryPromise({
        try: () => acquireStorageLock(storage, 5180, "instance-a"),
        catch: (cause) => new Cause.UnknownError(cause),
      });
      yield* Effect.addFinalizer(() => Effect.promise(release));
      yield* Effect.tryPromise({
        try: () =>
          expect(acquireStorageLock(storage, 5181, "instance-b")).rejects.toThrow(
            "backend already owns this storage root on port 5180",
          ),
        catch: (cause) => new Cause.UnknownError(cause),
      });
      yield* Effect.promise(release);
      const releaseAgain = yield* Effect.tryPromise({
        try: () => acquireStorageLock(storage, 5181, "instance-b"),
        catch: (cause) => new Cause.UnknownError(cause),
      });
      yield* Effect.promise(releaseAgain);
    }),
  );
});
