import {
  Config,
  Effect,
  FileSystem,
  ManagedRuntime,
  Option,
  Function as EffectFunction,
} from "effect";
import { isTruthy } from "./app/truthy.ts";
import { reactRouter } from "@react-router/dev/vite";
import tailwindcss from "@tailwindcss/vite";
import { lingui } from "@lingui/vite-plugin";
import { NodeFileSystem } from "@effect/platform-node";
import { Schema } from "effect";
import { lazyPlugins, defineConfig } from "vite-plus";

/** Preserve an explicit browser contract; only legacy/headerless requests borrow startup ID. */
const developmentApiProxyBody = (
  target: string,
  backendBuildId: string,
): import("vite-plus").ProxyOptions => ({
  target,
  configure(proxy) {
    proxy.on("proxyReq", (request) => {
      if (!request.hasHeader("x-context-agent-build-id"))
        request.setHeader("x-context-agent-build-id", backendBuildId);
    });
  },
});
export const developmentApiProxy: {
  (backendBuildId: string): (target: string) => ReturnType<typeof developmentApiProxyBody>;
} & typeof developmentApiProxyBody = EffectFunction.dual(2, developmentApiProxyBody);

const configurationRuntime = ManagedRuntime.make(NodeFileSystem.layer);

export default defineConfig(({ command }) =>
  configurationRuntime.runPromise(
    Effect.gen(function* () {
      const developmentBackend = Option.getOrUndefined(
        yield* Config.option(Config.String("CONTEXT_AGENT_DEV_BACKEND")),
      );
      const configuredBuildId = Option.getOrUndefined(
        yield* Config.option(Config.String("CONTEXT_AGENT_BUILD_ID")),
      );
      const executableAssets = Option.getOrUndefined(
        yield* Config.option(Config.String("CONTEXT_AGENT_EXE_ASSETS")),
      );
      const executableDirectory = Option.getOrUndefined(
        yield* Config.option(Config.String("CONTEXT_AGENT_EXE_DIR")),
      );
      const assets =
        executableAssets !== undefined && executableAssets.length > 0
          ? yield* (yield* FileSystem.FileSystem)
              .readFileString(executableAssets)
              .pipe(
                Effect.flatMap(
                  Schema.decodeUnknownEffect(
                    Schema.fromJsonString(Schema.Record(Schema.String, Schema.String)),
                  ),
                ),
              )
          : undefined;
      const backendBuildId = configuredBuildId ?? "missing";

      return {
        define: {
          "import.meta.env.VITE_CONTEXT_AGENT_BUILD_ID": yield* Schema.encodeEffect(
            Schema.fromJsonString(Schema.String),
          )(configuredBuildId ?? ""),
        },
        test: {
          clearMocks: true,
          // Activates the Korean catalog, as the app root does, so `t` works in unit tests too.
          setupFiles: [`${import.meta.dirname}/app/i18n.ts`],
        },
        server: isTruthy(developmentBackend)
          ? {
              proxy: {
                "/api": developmentApiProxy(developmentBackend, backendBuildId),
                // The engine's MCP endpoint lives in the backend with the agent, as `/api` does.
                "/mcp": developmentApiProxy(developmentBackend, backendBuildId),
              },
            }
          : undefined,
        lint: {
          plugins: ["react", "typescript", "oxc"],
          rules: {
            "react/rules-of-hooks": "error",
            "react/only-export-components": [
              "error",
              {
                allowConstantExport: true,
              },
            ],
            "vite-plus/prefer-vite-plus-imports": "error",
          },
          options: {
            typeAware: true,
            typeCheck: true,
          },
          jsPlugins: [
            {
              name: "vite-plus",
              specifier: "vite-plus/oxlint-plugin",
            },
          ],
        },
        plugins: lazyPlugins(() => [
          // Lingui macros (t, Trans) become runtime calls natively, without Babel.
          lingui({ macroTransform: true, configPath: `${import.meta.dirname}/lingui.config.ts` }),
          tailwindcss(),
          reactRouter(),
          // react({
          //   compiler: true
          // })
        ]),
        resolve: {
          tsconfigPaths: true,
        },
        optimizeDeps: {
          // The scan starts from route modules only, so dependencies first reached through dialogs and
          // settings pages were found on first use; the optimizer then reloaded the page and dropped
          // that click. Crawling every app module finds them when the dev server starts.
          entries: ["app/**/*.tsx", "!app/**/*.test.tsx"],
        },
        ssr: {
          // memory-agent ships TypeScript source; the dev server compiles only it. The production server
          // build carries every JS dependency, so `server/main.ts` and the executable need no node_modules.
          // Native and embedding packages are not imported statically: memory-agent `require`s them from
          // its runtime folder.
          noExternal: command === "build" ? true : ["memory-agent"],
        },
        // `vp pack` after `react-router build`: the production server (`server/main.ts`) with the server
        // build and every JS dependency in one file, `dist/context-agent.mjs`. `vp pack --exe` wraps the
        // same bundle into the executable.
        pack: {
          entry: { "context-agent": "server/main.ts" },
          format: "esm",
          platform: "node",
          outDir: "dist",
          dts: false,
          deps: {
            // tsdown <0.23 compatibility: resolve external dependency subpaths.
            // Remove to preserve subpath imports as written (the new default).
            // https://tsdown.dev/options/dependencies#deps-resolvedepsubpath
            resolveDepSubpath: true,
            alwaysBundle: [/.*/],
            onlyBundle: false,
            onlyImport: [],
          },
          // A Node SEA holds one script, so dynamic imports are inlined too.
          outputOptions: { codeSplitting: false },
          // `vp run package` (scripts/package.ts) sets these to also build the executable with the
          // runtime files it has collected as SEA assets.
          // Native host/SDK configuration boundary reads or forwards the host environment.
          exe:
            assets !== undefined
              ? {
                  fileName: "context-agent",
                  // Native host/SDK configuration boundary reads or forwards the host environment.
                  outDir: executableDirectory,
                  seaConfig: {
                    // The shipped app ignores NODE_OPTIONS, so a developer's or tool's Node flags (preloads,
                    // --conditions) cannot change or break it.
                    execArgvExtension: "none",
                    assets,
                  },
                }
              : false,
        },
        run: {
          tasks: {
            // Workspace dependencies build first, down to turbovec's native addon.
            build: {
              command: "react-router build",
              dependsOn: [{ task: "build", from: "dependencies" }],
            },
            // Lingui catalogs: the app's (compile-time macros) and the server's (runtime macro).
            // Production macros keep only message ids, so a message missing from app/locales/ko.po
            // would render as its id; the commit hook runs `i18n:check` to keep that from landing.
            // Never cached: the native extractor's reads are not tracked.
            "i18n:extract": {
              command:
                "lingui extract --clean && lingui extract --clean --config server/lingui.config.ts",
              cache: false,
            },
            "i18n:check": {
              command:
                "lingui check sync --clean && lingui check sync --clean --config server/lingui.config.ts",
              cache: false,
            },
            bundle: { command: "vp pack", dependsOn: ["build"] },
            // Never cached: the root caches package.json scripts, and a dev server that ended
            // cleanly (Ctrl+C) would then be replayed from cache instead of started again.
            dev: {
              command:
                "vp run memory-agent#build && node --experimental-strip-types scripts/dev.ts",
              cache: false,
            },
            "dev:agent": {
              command:
                "vp run memory-agent#build && node --experimental-strip-types scripts/dev.ts agent",
              cache: false,
            },
            "dev:web": {
              command: "node --experimental-strip-types scripts/dev.ts web",
              cache: false,
            },
            // Never cached: Vite Task does not see the files TypeScript 7's native tsc reads, so a cached
            // pass would hide new errors.
            typecheck: {
              command: "react-router typegen && tsc && tsc -p server/tests/tsconfig.json",
              cache: false,
            },
            // Never cached: each run builds or starts a fresh executable, and Vite Task's file tracking
            // around the started executable keeps it from serving.
            package: { command: "node scripts/package.ts", dependsOn: ["build"], cache: false },
            "smoke-package": { command: "node scripts/smoke-package.ts", cache: false },
            // macOS only, and only on the machine holding the Developer ID identity.
            notarize: { command: "node scripts/notarize-macos.ts", cache: false },
          },
        },
      };
    }),
  ),
);
