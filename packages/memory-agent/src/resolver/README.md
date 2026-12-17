# resolver

Deterministic checks over a Goal's plan and code, with no model call. Types are in `contracts.ts`; no value here has a `_tag`, since they are shown to the model as tool output.

## Modules

- `contracts.ts`: the shared types (CodeGraph, PlanCard, PlanResolution, GlossaryExportCheck).
- `code-graph.ts`: builds the Goal-HEAD 코드그래프.
- plan resolver: from the code graph and the cards' `boundaries`, finds missing `dependsOn` edges (`MissingDependency`), cards whose boundaries cover the same files (`BoundaryOverlap`) and budget warnings (`too_many_files`, `contract_mixed_with_consumers`).
- `glossary-exports.ts`: the 단어사전 export 검사.

## Terms

- **Goal-HEAD 코드그래프**: oxc-parser output for `.ts`/`.tsx` files: resolved repo-relative import and re-export paths, exported symbols (name, kind value|type) and line count. Read from the Goal HEAD commit of branch `ctx/goal/<goalInstanceId>` when it exists, else from the project root HEAD. It does not use the CodeGraph MCP (`.codegraph` index).
- **fanIn**: number of distinct files that import or re-export a module. A module with fanIn >= 5 is a shared contract module; a card changing it together with its consumers gets `contract_mixed_with_consumers`.
- **단어사전 export 검사** (`checkGlossaryExports`): splits the export identifiers of changed non-test `.ts`/`.tsx` files into word tokens and sorts them by the wiki glossary: `forbidden` (matches a forbiddenSynonym; fails card verification), `canonical` (matches a codeTerm), `unmapped` (recorded only). Unrelated to project_terms.
