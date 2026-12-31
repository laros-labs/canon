/**
 * Public Canon 1.0 Emitter SDK (`@laros/canon/emitter-sdk`).
 *
 * Single pure entry point re-exporting stable emitter & target plugin contracts,
 * Core IR and semantic plan types, wire/extern/port plan builders, codec helpers,
 * and naming/path utilities so built-in and third-party emitters need zero deep
 * `src/core/*` imports.
 *
 * Pure module: zero `node:*`, `bun:*`, or `typescript` imports.
 */

export {
  acceptsManifestCustomEmitter,
  buildEmitterProgramBundle,
  EmitterRegistry,
  emitterSupportsFeatureFlags,
  emitWithRegistry,
  isCanonEmitter,
  isEmitterLockFeatureScoped,
  resolveCustomManifestOptions,
  resolveEmitterLockKey,
  validateEmittedPath,
  validateEmitterFeatures,
  type CanonEmitter,
  type EmitContext,
  type EmitProgramInput,
  type EmitProgramOptions,
  type EmittedFile,
  type EmitterFeatureSpec,
  type EmitterKind,
  type EmitterOptionResolution,
  type EmitterProgramBundle,
  type EmitterResolveContext,
  type TargetEmitOutput,
} from './emitter.ts';

export {
  canonicalTargetId,
  clauseMatchesTarget,
  isCanonTargetPlugin,
  isKnownTargetAlias,
  joinDir,
  resolveWorkspaceTargets,
  scopeProgramAreas,
  TargetRegistry,
  type CanonTargetPlugin,
  type ChangedSourceFile,
  type CodeSurfaceDelta,
  type SourceFileInput,
  type TargetAnalysisContext,
  type TargetCacheContext,
  type TargetCodeSurfaceContext,
  type TargetReuseContext,
  type TargetReuseResult,
  type TargetReuseSuggestion,
  type TargetRuntimeCapabilities,
} from './target.ts';

export {
  codecForType,
  codecForTypeEntry,
  resolveAreaAppCodec,
  validateTsAppBigintTypes,
  type AppCodecMeta,
} from './app-codec.ts';

export {
  ensureAreaExternPlans,
  getAreaExternPlans,
} from './checker/extern-check.ts';

export { ensureAreaPortPlans } from './checker/port-check.ts';

export {
  deriveAutoCodegenAreaFeatures,
  deriveAutoCodegenAreas,
  deriveAutoCodegenImportsFromPackages,
  resolveEffectiveJsAreas,
  resolveEffectiveJsCodegenConfig,
  resolveEffectivePythonCodegenConfig,
  resolveEffectiveRustCodegenConfig,
  resolveEffectiveTsAreas,
  resolveEffectiveTsCodegenConfig,
} from './codegen-auto.ts';

export {
  DEFAULT_CODEC_CONFIG,
  extractRawCodecOpts,
  mergeCodecOptions,
  parseAstCodecOpts,
  resolveUnionVariantWireTag,
  resolveWireFieldName,
  resolveWireMemberName,
  type CodecOptions,
  type ManifestCodecConfig,
} from './config-codec.ts';

export {
  BUILTIN_CODEGEN_KEYS,
  CODEGEN_SHARED_DEFAULT_KEYS,
  collectCodegenOutputDirs,
  collectGeneratedSuffixes,
  collectJsGeneratedSuffixes,
  collectPythonGeneratedSuffixes,
  collectRustGeneratedSuffixes,
  collectTsGeneratedSuffixes,
  computeStrippedEnumVariants,
  DEFAULT_CODEGEN_CONFIG,
  DEFAULT_MARKDOWN_PACKAGE_DOCS_DIR,
  DEFAULT_PY_APP_FILE_SUFFIX,
  JS_FEATURE_NAMES,
  parseCodegenSharedDefaults,
  parseJsFamilyCodegenConfig,
  parseJsonSchemaCodegenConfig,
  parseManifestCodegenConfig,
  parseMarkdownCodegenConfig,
  parsePythonFamilyCodegenConfig,
  parseRustFamilyCodegenConfig,
  parseTsFamilyCodegenConfig,
  PY_FEATURE_NAMES,
  resolveTsAppRuntimeDir,
  RUST_FEATURE_NAMES,
  TS_FEATURE_NAMES,
  TS_GENERATED_COMPANION_KINDS,
  UNIVERSAL_FEATURE_NAMES,
  type CodegenConfig,
  type CodegenSharedDefaults,
  type JsFamilyCodegenConfig,
  type JsFeatureName,
  type JsonSchemaCodegenConfig,
  type MarkdownAudience,
  type MarkdownCodegenConfig,
  type MarkdownLangSetting,
  type MarkdownLangTarget,
  type MarkdownLayout,
  type PyFeatureName,
  type PythonFamilyCodegenConfig,
  type RustFamilyCodegenConfig,
  type RustFeatureName,
  type TsAppExportMode,
  type TsAppFunctionCase,
  type TsAppRuntimeMode,
  type TsAppSplitKind,
  type TsAppUnusedPubMode,
  type TsDecimalRuntime,
  type TsFamilyCodegenConfig,
  type TsFeatureName,
  type TsZodCodecsMode,
  type UniversalFeatureName,
} from './config-codegen.ts';

export { normalizeFamilyAreaFeatures } from './config-codegen-family.ts';

export {
  CanonConfigError,
  DEFAULT_CANON_CONFIG,
  parseCanonConfig,
  type CanonConfig,
} from './config.ts';

export type { Diagnostic, Span } from './diagnostics.ts';

export { isExternalArea, type AreaEnv, type ParamInfo, type ProgramEnv } from './env.ts';

export {
  formatExternTargetType,
  typeContainsResult,
  type ContractSpecPlan,
  type ContractSpecPlan as ExternPlan,
  type ExternTypeTable,
} from './glue/contracts.ts';

export { collectExternDependentRules } from './glue/extern-rule-emit.ts';
export {
  collectExternReferencedNamedTypes,
  planExternNamedTypeImports,
  resolveExternTsCodecTable,
  type CollectedNamedTypes,
} from './glue/extern-types.ts';
export { formatDecimal } from './eval/decimal.ts';
export {
  collectReachableLocalWorkflows,
  collectWorkflowDeps,
  collectWorkflowDepTypes,
  collectWorkflowExprDeps,
  collectWorkflowTypes,
  groupWorkflowItemsBy,
  type WorkflowDepsPlan,
  type WorkflowRuleRef,
  type WorkflowStateFieldRef,
  type WorkflowStepSig,
  type WorkflowSubCallRef,
} from './workflow/types.ts';
export {
  collectRuleBodyDeps,
  collectUnboundResultActionErrors,
  makeWorkflowModulePathResolver,
  resolveWorkflowRulePlan,
  type InlinedWorkflowRule,
  type ResolvedWorkflowRuleCall,
  type ResolvedWorkflowRulePlan,
  type WorkflowRulePlanOptions,
} from './workflow/rules-plan.ts';
export type { IrCombinatorExpr } from './ir/types-v09.ts';
export type { PortOpPlan, PortPlan } from './glue/port-plan.ts';

export {
  buildTargetCapabilities,
  checkTargetCapabilities,
  getEnumOrder,
  getOrLowerArea,
  isTargetFeatureAllowed,
  lowerAndValidateExecution,
  lowerExecution,
  lowerProgram,
  OPERATION_INVENTORY,
  planTransaction,
  resolveWirePlan,
  stripGhostIr,
  validatePlan,
  type ClosedDefaultEntry,
  type EnumOrderDescriptor,
  type ExecutionPlan,
  type IrAction,
  type IrArea,
  type IrConst,
  type IrEffect,
  type IrExample,
  type IrExpr,
  type IrLaw,
  type IrParam,
  type IrPat,
  type IrPreEffect,
  type IrProgram,
  type IrQuery,
  type IrRule,
  type IrRuleBody,
  type IrView,
  type IrViewClause,
  type IrViewDeclassify,
  type IrWorkflow,
  type IrWorkflowStmt,
  type OperationId,
  type PlanDiagnostic,
  type PlanOpUsage,
  type PlanSourceRef,
  type TargetCapabilitySet,
  type TargetFamily,
  type TargetFeature,
  type TransactionPlan,
  type ValidationPlanResult,
  type WirePlan,
} from './ir/index.ts';

export {
  pascalAreaName,
  snakeToCamel,
  snakeToPascal,
  toCamelFunctionName,
  toSnakeCase,
} from './naming.ts';

export {
  isConventionalGeneratedFilePath,
  relativePosixPath,
  toPosixPath,
} from './paths.ts';

export type { TomlValue } from './toml.ts';

export { unwrapType, type SemType } from './types.ts';
