export {
  findDanglingEntityHandle,
  makeStateReaderHooks,
  type RuntimeEntityPool,
  type RuntimeState,
  type RuntimeStepResult,
  type TentativeInstance,
} from './runtime/types.ts';
export {
  checkValueMatchesType,
  cloneRuntimeState,
  createRuntimeInitialState,
  evalIrCreateExpr,
  validatePostState,
} from './runtime/state.ts';
export { runRuntimeAction, stepRuntimeQuery } from './runtime/step.ts';
export {
  collectBoundSchemaTargets,
  collectCalledBindsFnEndpointKeys,
  collectExampleEvaluatedValues,
  collectMatchingSchemaValues,
  exampleUsesBoundSchema,
  exampleUsesExternalBindsFnForTarget,
  type BoundSchemaTarget,
} from './runtime/example-external.ts';
export {
  exampleUsesExternalBindsFn,
  exprUsesExternalBindsFn,
  irExprUsesExternalBindsFn,
  verifyAreaExamples,
  verifyExamples,
  verifySingleExample,
  type ExampleSeedInfo,
  type SingleExampleTraceResult,
  type VerifyExampleOptions,
} from './runtime/examples.ts';
export {
  buildActionArgTuples,
  checkDeadActions,
  generateParamCandidates,
} from './runtime/dead-actions.ts';
export { collectExprLiterals, collectIrExprLiterals } from './runtime/imported-seed.ts';
export * from './adapter.ts';
export * from './adapter-step.ts';
export * from './lockdir.ts';
export * from './runtime/witness-replay.ts';
export { canonValueEquals, compareCanonValues } from './eval/values.ts';
