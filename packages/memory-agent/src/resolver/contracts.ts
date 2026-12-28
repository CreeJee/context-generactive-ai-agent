import { Schema } from "effect";

/**
 * Values of the deterministic plan resolver and the vocabulary export check (see README.md).
 * They go to the model as tool output, so none of them carries a `_tag` field; closed
 * variants are told apart by a plain `reason` literal.
 */

/** One exported symbol of a module. */
export const ExportSymbol = Schema.Struct({
  name: Schema.String,
  kind: Schema.Literals(["value", "type"]),
});
export type ExportSymbol = typeof ExportSymbol.Type;

/** One .ts/.tsx file of the Goal-HEAD code graph; paths are repository-relative. */
export const CodeModule = Schema.Struct({
  path: Schema.String,
  imports: Schema.Array(Schema.String),
  reexports: Schema.Array(Schema.String),
  exports: Schema.Array(ExportSymbol),
  lines: Schema.Finite,
});
export type CodeModule = typeof CodeModule.Type;

export const CodeGraph = Schema.Struct({
  modules: Schema.Array(CodeModule),
});
export type CodeGraph = typeof CodeGraph.Type;

/** A card as the resolver sees it; `boundaries` are file or directory paths. */
export const PlanCard = Schema.Struct({
  id: Schema.String,
  dependsOn: Schema.Array(Schema.String),
  boundaries: Schema.Array(Schema.String),
});
export type PlanCard = typeof PlanCard.Type;

/** Card `from` uses a file inside card `to`'s boundaries but does not depend on it. */
export const MissingDependency = Schema.Struct({
  from: Schema.String,
  to: Schema.String,
  reason: Schema.Literals(["imports_boundary", "reexports_boundary"]),
  fromFile: Schema.String,
  toFile: Schema.String,
  viaBarrel: Schema.optional(Schema.String),
});
export type MissingDependency = typeof MissingDependency.Type;

/** Two cards whose boundaries cover the same files. */
export const BoundaryOverlap = Schema.Struct({
  left: Schema.String,
  right: Schema.String,
  files: Schema.Array(Schema.String),
});
export type BoundaryOverlap = typeof BoundaryOverlap.Type;

/** A card covers more than the file budget (4 files). */
export const TooManyFilesWarning = Schema.Struct({
  reason: Schema.Literal("too_many_files"),
  cardId: Schema.String,
  fileCount: Schema.Finite,
  limit: Schema.Finite,
});
export type TooManyFilesWarning = typeof TooManyFilesWarning.Type;

/** A card changes a shared contract module (fanIn >= 5) together with its consumers. */
export const ContractMixedWithConsumersWarning = Schema.Struct({
  reason: Schema.Literal("contract_mixed_with_consumers"),
  cardId: Schema.String,
  contractFiles: Schema.Array(Schema.String),
  consumerFiles: Schema.Array(Schema.String),
});
export type ContractMixedWithConsumersWarning = typeof ContractMixedWithConsumersWarning.Type;

export const BudgetWarning = Schema.Union([TooManyFilesWarning, ContractMixedWithConsumersWarning]);
export type BudgetWarning = typeof BudgetWarning.Type;

export const PlanResolution = Schema.Struct({
  missingDependencies: Schema.Array(MissingDependency),
  boundaryOverlaps: Schema.Array(BoundaryOverlap),
  budgetWarnings: Schema.Array(BudgetWarning),
});
export type PlanResolution = typeof PlanResolution.Type;

/** An export identifier that matches a vocabulary entry's forbidden synonym; fails card verification. */
export const ForbiddenExport = Schema.Struct({
  path: Schema.String,
  symbol: Schema.String,
  matchedForbidden: Schema.String,
  domainTerm: Schema.String,
  canonicalCodeTerm: Schema.String,
});
export type ForbiddenExport = typeof ForbiddenExport.Type;

/** An export identifier that contains a vocabulary codeTerm. */
export const CanonicalExport = Schema.Struct({
  path: Schema.String,
  symbol: Schema.String,
  codeTerm: Schema.String,
  domainTerm: Schema.String,
});
export type CanonicalExport = typeof CanonicalExport.Type;

/** An export identifier the vocabulary does not cover; recorded only. */
export const UnmappedExport = Schema.Struct({
  path: Schema.String,
  symbol: Schema.String,
});
export type UnmappedExport = typeof UnmappedExport.Type;

export const VocabularyExportCheck = Schema.Struct({
  forbidden: Schema.Array(ForbiddenExport),
  canonical: Schema.Array(CanonicalExport),
  unmapped: Schema.Array(UnmappedExport),
});
export type VocabularyExportCheck = typeof VocabularyExportCheck.Type;
