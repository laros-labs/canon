export { generateOracleCode } from './emitter.ts';
export { compileTsFamily, tsFamilyEmitter, type TsFamilyCompileOptions, type TsFeature } from './family.ts';
export { TS_ISO_DURATION_RE, TS_SHARED_TEMPORAL_HELPER_SRC } from './shared/temporal.ts';
export { generateTsAppCode, generateTsAppProgram } from './app-emitter.ts';
export { generateTsZodCode, generateTsZodProgram, type TsZodCodegenOptions } from './zod-emitter.ts';
export { generateTsStoreProgram } from './store-emitter.ts';
export type { TsStoreCodegenOptions } from './codegen/store-types.ts';
export { generateTsAdapterProgram, type TsAdapterCodegenOptions } from './adapter-emitter.ts';
export { analyzeTsBoundaries } from './boundaries.ts';
export { analyzeTsCodeSurface, analyzeTsHygiene } from './hygiene.ts';
export { analyzeJsBoundaries, analyzeJsCodeSurface, analyzeJsHygiene, analyzeJsReuse, resolveJsTargetConfig, type JsTargetConfig } from './js-plugin-bridge.ts';
export { compileJsFamily, emitJsFromProgram, transpileTsToJsWithJsDoc, type JsFamilyCompileOptions } from './js-emit-helper.ts';
export { typecheckEmittedJsFiles } from './js-checkjs-verify.ts';
export { analyzeTsReuse } from './reuse-check.ts';
export { runConcurrencyTests } from './concurrency-runner.ts';
export { loadBoundExternalFns, runAreaLawTests } from './law-runners.ts';
export {
  runLawObligations,
  verifyAndShrinkCoverageTrace,
  type RunLawObligationsOptions,
  type RunLawObligationsResult,
} from './law-obligations-runner.ts';
export {
  extractAntecedentSeeds,
  replayOracleTraceForLaw,
  searchPureOrAnyLawWitness,
  searchReachableLawWitness,
  type AntecedentSeedHints,
  type LawSearchResult,
} from './law-search.ts';
export {
  createSubprocessSpecAdapter,
  decodeProtocolValue,
  encodeProtocolValue,
  PROTOCOL_VERSION,
  type SubprocessAdapterOptions,
  type SubprocessDriver,
  type SubprocessProtocolCapabilities,
} from './protocol-adapter.ts';
export { importBoundExport, loadAreaBoundAdapters, writeAndLoadAreaOracle } from './oracle-loader.ts';
export {
  createDefaultTargetRegistry,
  resolveTsTargetConfig,
  tsTargetPlugin,
  type TsTargetConfig,
} from './plugin.ts';
export { exampleUsesBoundSchema, validateExampleBoundSchemas } from './schema-repro.ts';
export { runAdapterModelTests } from './test-runner.ts';
export { runTwinAdapterTests } from './twin-runner.ts';
export type { AreaRunnerContext, LoadedBoundAdapter, SuiteRunSummary } from './runner-types.ts';
export { createSqliteAdapter, type SqliteDatabaseLike, type SqliteStatementLike } from './sql-sqlite-adapter.ts';
export {
  generateSqlSchemaDdl,
  initializeSqlSchema,
  SqlConflictError,
  sqlStorePlanFromAreaEnv,
  sqlStorePlanFromStoreAreaPlan,
  SqlUncertainCommitError,
  type OperationReceipt,
  type SqlAdapter,
  type SqlEntityPlan,
  type SqlParam,
  type SqlStatement,
  type SqlStorePlan,
} from './sql-store-schema.ts';
export {
  createSqlStorePort,
  executeSqlDecisionTurnLoop,
  type DriverDecisionRequest,
  type DriverExecutionResult,
  type DriverLoopOptions,
  type SqlStorePort,
} from './sql-store-driver.ts';
