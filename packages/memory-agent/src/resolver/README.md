# resolver

Deterministic checks over a Goal's plan and code, with no model call. Types are in `contracts.ts`; no value here has a `_tag`, since they are shown to the model as tool output.

## Modules

- `contracts.ts`: the shared Schema types (`ExportSymbol`, `CodeModule`, `CodeGraph`, `PlanCard`, `MissingDependency`, `BoundaryOverlap`, `BudgetWarning` with its two structs `TooManyFilesWarning` and `ContractMixedWithConsumersWarning`, `PlanResolution`; vocabulary check types `VocabularyExportCheck` with `ForbiddenExport`, `CanonicalExport`, `UnmappedExport`).
- `code-graph.ts`: builds the Goal-HEAD 코드그래프. `readCodeGraph` reads every `.ts`/`.tsx` file of the Goal HEAD commit (`codeGraphCommit`: branch `ctx/goal/<goalInstanceId>`, else the project HEAD); `codeModuleOf` parses one file with oxc-parser (loaded with `requireRuntime`). Only relative imports and workspace package names (package.json `name` → directory, longest name first, plus any subpath) are resolved to repo-relative paths. Each target is tried as written, then with `.ts`/`.tsx` (replacing a `.js`/`.jsx`/`.mjs`/`.cjs` extension, else appended), then as `index.ts`/`index.tsx` and `src/index.ts`/`src/index.tsx` under it; the first file in the graph wins. tsconfig is not read: a tsconfig `paths` alias is dropped like an external import, so `missingDependencies` does not see dependencies made through such an alias.
- `resolve-plan.ts`: `resolvePlanDependencies({ graph, cards, adrs })` returns a `PlanResolutionReport` with fields `missingDependencies`, `boundaryOverlaps`, `budgetWarnings`, `modules` (graph modules inside some card's boundaries) and `relatedAdrs` (ADRs whose module paths touch a card):
  - `missingDependencies`: card A's boundary files import or re-export (one barrel hop) files of card B, and A does not reach B through `dependsOn`.
  - `boundaryOverlaps`: unordered cards whose boundaries cover the same files.
  - `budgetWarnings`: `too_many_files` when a card's boundaries cover more than `cardFileLimit` (4) files (a directory boundary counts the graph files under it, a path not in the graph counts 1); `contract_mixed_with_consumers` when a card changes a module with fanIn >= `contractFanIn` (5) together with more than `consumerLimit` (2) of its consumer files.
  - the ADRs whose `modulePaths` meet each card.
- `vocabulary-exports.ts`: `identifierTokens` and `checkVocabularyExports`, the 어휘 export 검사.

## Terms

- **Goal-HEAD 코드그래프**: oxc-parser output for `.ts`/`.tsx` files: resolved repo-relative import and re-export paths, exported symbols (name, kind value|type) and line count. Read from the Goal HEAD commit of branch `ctx/goal/<goalInstanceId>` when it exists, else from the project root HEAD. It does not use the CodeGraph MCP (`.codegraph` index).
- **fanIn**: number of distinct files that import or re-export a module. A module with fanIn >= 5 is a shared contract module; a card changing it together with more than 2 of its consumer files gets `contract_mixed_with_consumers`.
- **어휘 export 검사** (`checkVocabularyExports`): splits the export identifiers of changed non-test `.ts`/`.tsx` files into word tokens and sorts them by the wiki vocabulary: `forbidden` (matches a forbiddenSynonym; fails card verification), `canonical` (matches a codeTerm), `unmapped` (recorded only). Unrelated to project_terms.
