import { strict as effectStrict } from "@effect/tsgo/oxlint-presets";
import { defineConfig } from "vite-plus";

import { notWording, wordingExempt, wordingScope } from "./lint/wording/policy.ts";

/**
 * Effect Language Service rules that are off by default and that these packages adopted, on top of
 * the `strict` preset (every default rule as an error). Effect errors and warnings both fail the
 * check (docs/decisions.md), so every adopted rule is an error.
 */
const effectAdoptedRules = {
  "effecttsgo/any-unknown-in-error-context": "error",
  // Workspace-internal packages, not published npm libraries.
  "effecttsgo/api-stability-leak": "off",
  "effecttsgo/async-function": "error",
  "effecttsgo/crypto-random-uuid": "error",
  "effecttsgo/crypto-random-uuid-in-effect": "error",
  "effecttsgo/deterministic-keys": "error",
  "effecttsgo/effect-do-notation": "error",
  "effecttsgo/effect-try-without-catch": "error",
  "effecttsgo/extends-native-error": "error",
  "effecttsgo/for-loop-push-to-for-each": "error",
  "effecttsgo/global-console": "error",
  "effecttsgo/global-console-in-effect": "error",
  "effecttsgo/global-date": "error",
  "effecttsgo/global-date-in-effect": "error",
  "effecttsgo/global-fetch": "error",
  "effecttsgo/global-fetch-in-effect": "error",
  // Covered inside Effects by global-json-in-effect; pure boundary serialization uses standard JSON.
  "effecttsgo/global-json": "off",
  "effecttsgo/global-json-in-effect": "error",
  "effecttsgo/global-random": "error",
  "effecttsgo/global-random-in-effect": "error",
  "effecttsgo/global-timers": "error",
  "effecttsgo/global-timers-in-effect": "error",
  "effecttsgo/instance-of-schema": "error",
  "effecttsgo/map-map-error-to-map-both": "error",
  "effecttsgo/missed-pipeable-opportunity": "error",
  "effecttsgo/missing-concurrency-option": "error",
  "effecttsgo/missing-effect-service-dependency": "error",
  "effecttsgo/missing-pipeable-signature": "error",
  "effecttsgo/nested-effect-gen-yield": "error",
  "effecttsgo/new-promise": "error",
  "effecttsgo/new-schema-class": "error",
  // Repo services intentionally expose static Service.layer / Service.live layers.
  "effecttsgo/no-static-layer-on-service": "off",
  "effecttsgo/node-builtin-import": "error",
  // Mutually exclusive import-style preferences; modules use subpath, named, or namespace imports consistently.
  "effecttsgo/prefer-barrel-import": "off",
  // Style-only rewrites of standard immutable Array, Object, and String methods.
  "effecttsgo/prefer-effect-array": "off",
  "effecttsgo/prefer-effect-number": "error",
  "effecttsgo/prefer-effect-record": "off",
  "effecttsgo/prefer-effect-string": "off",
  "effecttsgo/prefer-namespace-import": "off",
  // Covered inside Effects by global-json-in-effect; non-Effect boundary serialization uses standard JSON.
  "effecttsgo/prefer-schema-over-json": "off",
  "effecttsgo/prefer-schema-tagged-error": "error",
  "effecttsgo/prefer-schema-type-property": "error",
  "effecttsgo/process-env": "error",
  "effecttsgo/process-env-in-effect": "error",
  "effecttsgo/promise-all-in-effect": "error",
  "effecttsgo/promise-race-in-effect": "error",
  "effecttsgo/provide-merge-all-to-array": "error",
  "effecttsgo/schema-sync": "error",
  "effecttsgo/schema-union-of-literals": "error",
  "effecttsgo/service-not-as-class": "error",
  // SQLite queries use explicit Schema decoding at repository boundaries.
  "effecttsgo/sql-tagged-row-type-to-sql-schema": "off",
  "effecttsgo/strict-boolean-expressions": "error",
  "effecttsgo/strict-effect-provide": "error",
  "effecttsgo/type-union-to-schema-union": "error",
  "effecttsgo/unnecessary-arrow-block": "error",
  "effecttsgo/unsafe-effect-type-assertion": "error",
  // The official Effect RPC, Workflow and SQL modules are kept despite being unstable.
  "effecttsgo/unstable-api-usage": "off",
  // expect(yield* ...) is idiomatic in @effect/vitest, and @effect/tsgo@0.78.0's autofixer has duplicate-id/unbraced bugs.
  "effecttsgo/yield-in-call-argument": "off",
} as const;

const agentAndVendoredIgnorePatterns = [
  ".agent/**",
  ".agents/**",
  ".claude/**",
  ".codex/**",
  ".continue/**",
  ".cursor/**",
  ".fx/**",
  ".gemini/**",
  ".opencode/**",
  ".pi/**",
  ".roo/**",
  ".windsurf/**",
  ".codegraph/**",
  "**/dist/**",
  "**/build/**",
  "**/target/**",
  "apps/agent/.react-router/**",
  "node_modules/**",
  "lint/anti-slop/**",
];

export default defineConfig({
  resolve: {
    tsconfigPaths: true,
  },
  staged: {
    "*": "vp check --fix",
    // Catalogs match their sources: a message added or changed without `lingui extract` fails here.
    "apps/agent/{app,server}/**/*.{ts,tsx,po}": () => "vp run agent#i18n:check",
    "packages/memory-agent/src/**/*.{ts,po}": () => "vp run memory-agent#i18n:check",
    // What Korean wording says, which Lingui does not check: banned phrases, glossary spellings and
    // sentence endings in the extracted catalogs (lint/wording/policy.ts).
    "*.po": "node lint/wording/check/main.ts check",
  },
  fmt: {
    // Golden files are test output compared byte for byte.
    ignorePatterns: [...agentAndVendoredIgnorePatterns, "**/__golden__/**"],
  },
  lint: {
    ignorePatterns: agentAndVendoredIgnorePatterns,
    plugins: ["eslint", "typescript", "unicorn", "oxc", "react", "import", "promise", "vitest"],
    categories: {
      correctness: "error",
      suspicious: "error",
    },
    jsPlugins: [
      { name: "vite-plus", specifier: "vite-plus/oxlint-plugin" },
      { name: "anti-slop", specifier: "./lint/anti-slop/index.ts" },
      {
        name: "anti-slop-effect",
        specifier: "./lint/anti-slop/effect/index.ts",
      },
      { name: "shadcn", specifier: "@shadcn/lint" },
      { name: "allocation", specifier: "./lint/allocation/index.ts" },
      { name: "lingui", specifier: "eslint-plugin-lingui" },
      { name: "wording", specifier: "./lint/wording/index.ts" },
    ],
    rules: {
      "vite-plus/prefer-vite-plus-imports": "error",
      "anti-slop/no-chained-type-assertions": "error",
      "anti-slop/no-conditional-empty-object-spread": "error",
      "anti-slop/no-known-value-widening": "error",
      "anti-slop/no-module-mocking": "error",
      "anti-slop/no-object-parameters": "error",
      "anti-slop/no-reflect-apply": "error",
      "anti-slop/no-reflect-get": "error",
      "anti-slop/no-runtime-typeof": "error",
      "anti-slop/no-shape-in-symbol-names": "error",
      "anti-slop/no-unknown-parameters": "error",
      "anti-slop/no-unknown-returns": "error",
      "anti-slop/no-unknown-type-aliases": "error",
      "anti-slop/no-unsafe-dictionary-type": "error",
      "anti-slop/no-widen-then-assert": "error",
      "anti-slop/require-safety-comment-for-type-assertion": "error",
      "anti-slop-effect/no-service-constructor-imports": "error",
      // A fold emits through Array.mapAccum or grows a Chunk, HashMap or HashSet; no source disables these.
      "allocation/no-accumulator-copy": "error",
      "allocation/no-intermediate-array": "error",
      "allocation/prefer-iterable-grouping": "error",
      // Architectural and framework exemptions for Oxlint correctness/suspicious categories:
      "eslint/no-shadow": "off",
      "eslint/no-underscore-dangle": "off",
      "import/no-unassigned-import": "off",
      "react/react-in-jsx-scope": "off",
      "typescript/consistent-return": "off",
      // anti-slop/no-unknown-parameters forbids (value: unknown) on JSON/error boundaries, making <A>(value: A) idiomatic.
      "typescript/no-unnecessary-type-parameters": "off",
      // Type assertions are already governed by anti-slop/require-safety-comment-for-type-assertion.
      "typescript/no-unsafe-type-assertion": "off",
      "unicorn/consistent-function-scoping": "off",
      // Node worker_threads/BroadcastChannel/MessagePort postMessage takes no targetOrigin; re-enabled in browser UI override.
      "unicorn/require-post-message-target-origin": "off",
      // @effect/vitest uses it.effect / it.scoped / it.live / it.flakyTest helpers.
      "vitest/no-standalone-expect": "off",
    },
    overrides: [
      {
        files: ["**/*.{tsx,jsx}", "apps/agent/app/**/*.{ts,tsx}"],
        rules: {
          "shadcn/no-restyle": [
            "error",
            {
              allow: ["layout"],
              contracts: [
                // Wrappers the shadcn CLI ships without styles: callers give them their look.
                // Keep components/ui identical to `shadcn add <name> --diff` before adding a name here.
                {
                  pattern:
                    "^(Collapsible(Trigger|Content)?|TooltipTrigger|DropdownMenuTrigger|HoverCardTrigger)$",
                  allow: ["layout", "color", "typography", "spacing", "shape", "effects", "motion"],
                },
                // The scroller's content is the conversation column; each screen sets its padding and gaps.
                { pattern: "^MessageScrollerContent$", allow: ["layout", "spacing"] },
              ],
            },
          ],
          "shadcn/no-raw-colors": "error",
          "shadcn/no-arbitrary-values": ["error", { allow: ["layout"] }],
          "shadcn/no-inline-styles": "error",
          "shadcn/no-unknown-classes": "error",
          "shadcn/require-static-classes": "error",
          "react/exhaustive-deps": "error",
          "react/exhaustive-effect-dependencies": "error",
          "react/only-export-components": [
            "error",
            {
              allowConstantExport: true,
              allowExportNames: [
                "meta",
                "links",
                "headers",
                "loader",
                "action",
                "clientLoader",
                "clientAction",
                "HydrateFallback",
                "ErrorBoundary",
                "shouldRevalidate",
                "handle",
              ],
            },
          ],
          "react/refs": "error",
          "react/rules-of-hooks": "error",
          "react/set-state-in-effect": "error",
          "unicorn/require-post-message-target-origin": "error",
        },
      },
      {
        // Design-system components own their appearance and compose each other with classes,
        // as @shadcn/lint recommends for the component directory.
        files: ["apps/agent/app/components/ui/**"],
        rules: {
          "shadcn/no-restyle": "off",
          "react/only-export-components": "off",
        },
      },
      {
        files: ["**/*.{test,spec,browser}.{ts,tsx,js,jsx}"],
        rules: {
          "react/only-export-components": "off",
        },
      },
      {
        // Korean text stays inside Lingui messages, and messages stay translatable: the official
        // rules (eslint-plugin-lingui's recommended set plus no-unlocalized-strings). Scope and
        // exemptions are in lint/wording/policy.ts.
        files: wordingScope,
        rules: {
          "lingui/no-unlocalized-strings": ["error", { ignore: [notWording] }],
          "lingui/t-call-in-function": "error",
          "lingui/no-single-tag-to-translate": "error",
          "lingui/no-single-variables-to-translate": "error",
          "lingui/no-trans-inside-trans": "error",
          "lingui/no-expression-in-message": "error",
          // What the messages say, which Lingui does not check (Kiwi; lint/wording).
          "wording/content": "error",
        },
      },
      {
        files: wordingExempt,
        rules: {
          "lingui/no-unlocalized-strings": "off",
          "wording/content": "off",
        },
      },
      {
        // The Effect Language Service rules, through the Oxlint integration `effect-tsgo patch
        // --oxlint` installs, for every linted file.
        files: ["**"],
        plugins: ["effecttsgo"],
        rules: { ...effectStrict.rules, ...effectAdoptedRules },
      },
      {
        // Packages keep collections in Effect's types (docs/map-set-audit-2026-10-06.md).
        files: ["packages/**"],
        rules: {
          "anti-slop-effect/no-native-collections": "error",
        },
      },
      {
        // Native collections these files must keep: a schema walk that tracks visited nodes by
        // reference, and tests that hand Logger.CurrentLoggers the native Set it is typed as.
        files: [
          "packages/memory-agent/src/tools/input-repair.ts",
          "packages/memory-agent/tests/engine/native-vector-index.test.ts",
          "packages/memory-agent/tests/model/compatible.test.ts",
          "packages/memory-agent/tests/model/subscription.test.ts",
        ],
        rules: {
          "anti-slop-effect/no-native-collections": "off",
        },
      },
      {
        // A model script answers over the IPC channel, which `effect/process` cannot open.
        files: [
          "packages/memory-agent/src/memory/model-process.ts",
          "packages/memory-agent/tests/memory/model-process.test.ts",
        ],
        plugins: ["effecttsgo"],
        rules: { "effecttsgo/node-builtin-import": "off" },
      },
    ],
    options: {
      typeAware: true,
      typeCheck: true,
      denyWarnings: true,
      reportUnusedDisableDirectives: "error",
    },
  },
  run: {
    cache: {
      scripts: false,
      tasks: true,
    },
  },
});
