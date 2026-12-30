export * from './rs-ast/index.ts';
export {
  analyzeRustBoundaries,
  analyzeRustCodeSurface,
  analyzeRustHygiene,
  analyzeRustReuse,
  extractRustPublicDocs,
  resolveRustTargetConfig,
  type RustPublicDocEntry,
  type RustTargetConfig,
} from './analyzer.ts';
export { createRustTargetRegistry, rustTargetPlugin } from './plugin.ts';
export {
  assertRustEdition2024,
  compileAndRunCargoHarness,
  compileAndRunRustStandalone,
  resolveRustToolchain,
} from './rs-exec.ts';
export {
  compileRustFamily,
  rustFamilyEmitter,
  type RustFamilyCodegenConfig,
  type RustFamilyCompileOptions,
  type RustFeature,
} from './family.ts';
export { generateRustAppCode, generateRustAppFiles } from './app-emitter.ts';
export { generateRustSerdeCode, generateRustSerdeFiles } from './serde-emitter.ts';
export { generateRustStoreFiles } from './store-emitter.ts';
export { generateRustAdapterProgram } from './adapter-emitter.ts';
export { generateRustOracleCode } from './emitter.ts';
export {
  runRustAreaTests,
  type RustAreaTestParams,
  type RustAreaTestSummary,
  type RustCoverageEntry,
  type RustFailedWitness,
} from './test-runner.ts';
