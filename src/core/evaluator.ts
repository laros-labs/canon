export {
  canonValueEquals,
  compareCanonValues,
  EvalAbortError,
  formatCanonValue,
  isExternalCallAbort,
  makeCanonMap,
  makeCanonSet,
  recordFieldOrderCompare,
  type CanonValue,
  type StateReaderHooks,
} from './eval/values.ts';
export { irPatMatchesValue, matchIrPattern, matchPattern } from './eval/patterns.ts';
export {
  defaultPlaceholderValue,
  enumerateFiniteValues,
  type EnumerateOptions,
} from './eval/enumerate.ts';
export {
  canonValueToSemType,
  canonValueToSemTypeHint,
  evalIrBalancedPair,
  isIrPotentiallyAmbiguous,
  type EvalIrExprFn,
} from './eval/hints.ts';
export { evalIrBuiltin } from './eval/builtins.ts';
export { evalIrExpr, evalIrOutcome, evalIrRule, evalPureExpr } from './eval/ir-exec.ts';
export { checkValueMatchesType } from './runtime/state.ts';
