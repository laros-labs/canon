import type { IrInvariant, IrLaw } from '../../../core/ir/types.ts';
import { cloneCompileCtx, type CompileContext } from './context.ts';
import { compileIrExpr } from './expr.ts';
import { compileDiagnoseIrExpr, emitLawOptionsSetup, emitWithAdapterGuard, unwrapTopImplies } from './laws-diagnose.ts';
import { emitQuantLoopAndBody } from './laws-quant.ts';
import { hasStepQueryTargets } from './laws-tags.ts';

export { emitLawOptionsSetup, emitWithAdapterGuard, unwrapTopImplies } from './laws-diagnose.ts';
export { emitQuantLoopAndBody, type QuantLoopOptions } from './laws-quant.ts';

const LAW_OPTS_TYPE =
  '{ readonly seed?: number; readonly numRuns?: number; readonly hits?: Record<string, number>; readonly cov?: Record<string, { attempts: number; fullHits: number; evals: number[]; hits: number[] }>; readonly adapter?: string }';

/** Emits `LawFailure`, `CONDITIONAL_LAWS`, `checkInitialLaws`, `checkStepLaws`, and `diagnoseLaw`. */
export function buildGuardedLawBodyLines(
  laws: readonly IrLaw[],
  baseCtx: CompileContext,
  opts: { readonly isStep: boolean; readonly prevCtxVar?: string; readonly nextCtxVar?: string; readonly statsVar?: string },
): string[] {
  const bodyLines: string[] = [];
  for (const law of laws) {
    emitWithAdapterGuard(bodyLines, law.adapters, '  ', (inner, indent) =>
      emitQuantLoopAndBody({
        lines: inner,
        lawName: law.name,
        quantifiers: law.quantifiers,
        whereExpr: law.where,
        bodyExpr: law.body,
        isStep: opts.isStep,
        indent,
        baseCtx,
        ...(opts.prevCtxVar !== undefined ? { prevCtxVar: opts.prevCtxVar } : {}),
        ...(opts.nextCtxVar !== undefined ? { nextCtxVar: opts.nextCtxVar } : {}),
        ...(opts.statsVar !== undefined ? { statsVar: opts.statsVar } : {}),
      }),
    );
  }
  return bodyLines;
}

export function emitLawEvaluators(
  lines: string[],
  invariants: readonly IrInvariant[],
  reachableLaws: readonly IrLaw[],
  baseCtx: CompileContext,
  allLaws: readonly IrLaw[] = reachableLaws,
): void {
  lines.push('export interface LawFailure {');
  lines.push('  readonly law: string;');
  lines.push('  readonly label: string | null;');
  lines.push('  readonly witness: Readonly<Record<string, unknown>>;');
  lines.push('}');
  lines.push('');
  lines.push('export interface ConditionalLawInfo {');
  lines.push('  readonly name: string;');
  lines.push("  readonly mode: 'reachable' | 'pure' | 'any';");
  lines.push('  readonly adapters: readonly string[];');
  lines.push('}');
  lines.push('');
  const condLaws = allLaws
    .filter(l => l.where !== undefined || unwrapTopImplies(l.body) !== null)
    .map(l => ({ name: l.name, mode: l.mode, adapters: l.adapters }));
  lines.push(`export const CONDITIONAL_LAWS: readonly ConditionalLawInfo[] = ${JSON.stringify(condLaws)};`);
  lines.push('');

  const stateLaws = reachableLaws.filter(l => !l.hasStepQuantifier);
  const queryTagLaws = reachableLaws.filter(l => hasStepQueryTargets(l));
  const stepLaws = reachableLaws.filter(l => l.hasStepQuantifier);

  lines.push('function checkStateLawsAt(');
  lines.push('  state: AreaOracleState,');
  lines.push('  mem: ReadonlyArray<boolean>,');
  lines.push(`  options?: ${LAW_OPTS_TYPE},`);
  lines.push('): LawFailure | null {');
  const stateBodyLines: string[] = [];
  for (const inv of invariants) {
    const lCtx = cloneCompileCtx(baseCtx, { ctxVar: 'prevCtx', memVar: 'mem' });
    const cond = compileIrExpr(inv.expr, lCtx);
    const diag = compileDiagnoseIrExpr(inv.expr, lCtx);
    stateBodyLines.push(`  if (!(${cond})) return { law: ${JSON.stringify(inv.name)}, label: ${diag}, witness: {} };`);
  }
  for (const law of stateLaws) {
    emitWithAdapterGuard(stateBodyLines, law.adapters, '  ', (inner, indent) =>
      emitQuantLoopAndBody({
        lines: inner,
        lawName: law.name,
        quantifiers: law.quantifiers,
        whereExpr: law.where,
        bodyExpr: law.body,
        isStep: false,
        indent,
        baseCtx,
      }),
    );
  }
  for (const law of queryTagLaws) {
    emitWithAdapterGuard(stateBodyLines, law.adapters, '  ', (inner, indent) =>
      emitQuantLoopAndBody({
        lines: inner,
        lawName: law.name,
        quantifiers: law.quantifiers,
        whereExpr: law.where,
        bodyExpr: law.body,
        isStep: false,
        indent,
        baseCtx,
        stepMode: 'query',
      }),
    );
  }
  const stateBodyText = stateBodyLines.join('\n');
  lines.push('  const prevCtx: EvalCtx = { state, mem };');
  lines.push('  void prevCtx; void mem;');
  emitLawOptionsSetup(lines, stateBodyText, 32);
  lines.push(...stateBodyLines);
  lines.push('  return null;');
  lines.push('}');
  lines.push('');

  lines.push('export function checkInitialLaws(');
  lines.push('  s0: AreaOracleState,');
  lines.push('  mem0: ReadonlyArray<boolean>,');
  lines.push(`  options?: ${LAW_OPTS_TYPE},`);
  lines.push('): LawFailure | null {');
  lines.push('  return checkStateLawsAt(s0, mem0, options);');
  lines.push('}');
  lines.push('');

  lines.push('export function checkStepLaws(');
  lines.push('  prevState: AreaOracleState,');
  lines.push('  call: ActionCall,');
  lines.push('  nextState: AreaOracleState,');
  lines.push('  outcome: ActionOutcome,');
  lines.push('  nextMem: ReadonlyArray<boolean>,');
  lines.push(`  options?: ${LAW_OPTS_TYPE},`);
  lines.push('): LawFailure | null {');
  lines.push('  const stateFailure = checkStateLawsAt(nextState, nextMem, options);');
  lines.push('  if (stateFailure !== null) return stateFailure;');
  if (stepLaws.length === 0) {
    lines.push('  void prevState; void call; void outcome;');
  } else {
    const stepBodyLines = buildGuardedLawBodyLines(stepLaws, baseCtx, { isStep: true });
    const stepBodyText = stepBodyLines.join('\n');
    lines.push('  const prevCtx: EvalCtx = { state: prevState, mem: nextMem };');
    lines.push('  const nextCtx: EvalCtx = { state: nextState, mem: nextMem };');
    lines.push('  const mem = nextMem;');
    lines.push('  void prevCtx; void nextCtx; void mem;');
    emitLawOptionsSetup(lines, stepBodyText, 32);
    lines.push(...stepBodyLines);
  }
  lines.push('  return null;');
  lines.push('}');
  lines.push('');

  lines.push('export function diagnoseLaw(');
  lines.push('  predicate: () => boolean,');
  lines.push('  diagnose: () => string | null,');
  lines.push('  law: string,');
  lines.push('  witness: Readonly<Record<string, unknown>> = {},');
  lines.push('): LawFailure | null {');
  lines.push('  if (predicate()) return null;');
  lines.push('  return { law, label: diagnose(), witness };');
  lines.push('}');
  lines.push('');
}
