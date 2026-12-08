import type { IrArea, IrLaw } from '../ir/types.ts';
import { irExprUsesExternalBindsFn } from '../runtime/examples.ts';
import { hasIdentUsage, nextTmp, type CompileContext } from './context.ts';
import { emitQuantLoopAndBody } from './laws.ts';

function lawUsesExternalBindsFn(law: IrLaw, irArea: IrArea, baseCtx: CompileContext): boolean {
  if (law.where !== undefined && irExprUsesExternalBindsFn(law.where, irArea, baseCtx.program)) return true;
  if (irExprUsesExternalBindsFn(law.body, irArea, baseCtx.program)) return true;
  for (const q of law.quantifiers) {
    if (q.kind === 'vars' && q.permExpr !== undefined && irExprUsesExternalBindsFn(q.permExpr, irArea, baseCtx.program)) {
      return true;
    }
  }
  return false;
}

/** Emits `checkPureLaws` and `checkAnyLaws` evaluators for `[pure]` and state-only `[any]` laws. */
export function emitPureAndAnyLawEvaluators(
  lines: string[],
  irArea: IrArea,
  baseCtx: CompileContext,
): void {
  const pureLaws = irArea.laws.filter((l) => l.mode === 'pure' && !lawUsesExternalBindsFn(l, irArea, baseCtx));
  const anyStateLaws = irArea.laws.filter(
    (l) => l.mode === 'any' && !lawUsesExternalBindsFn(l, irArea, baseCtx),
  );

  lines.push('export function checkPureLaws(');
  lines.push('  options?: { readonly seed?: number; readonly numRuns?: number },');
  lines.push('): LawFailure | null {');
  if (pureLaws.length === 0) {
    lines.push('  void options;');
    lines.push('  return null;');
  } else {
    const bodyLines: string[] = [];
    for (const law of pureLaws) {
      emitQuantLoopAndBody({
        lines: bodyLines,
        lawName: law.name,
        quantifiers: law.quantifiers,
        whereExpr: law.where,
        bodyExpr: law.body,
        isStep: false,
        indent: '  ',
        baseCtx,
        prevCtxVar: 'pureCtx',
        nextCtxVar: 'pureCtx',
      });
    }
    const bodyText = bodyLines.join('\n');
    const needSeed = hasIdentUsage(bodyText, '_seed');
    const needRuns = hasIdentUsage(bodyText, '_numRuns');
    if (needSeed) lines.push('  const _seed = options?.seed ?? 42;');
    if (needRuns) lines.push('  const _numRuns = options?.numRuns ?? 64;');
    if (!needSeed && !needRuns) lines.push('  void options;');
    if (hasIdentUsage(bodyText, 'pureCtx')) lines.push('  const pureCtx: EvalCtx = { state: createInitialState() };');
    if (hasIdentUsage(bodyText, 'mem')) lines.push('  const mem: ReadonlyArray<boolean> = [];');
    lines.push(...bodyLines);
    lines.push('  return null;');
  }
  lines.push('}');
  lines.push('');

  lines.push('export function checkAnyLaws(');
  lines.push('  states: readonly AreaOracleState[],');
  lines.push('  options?: { readonly seed?: number; readonly numRuns?: number },');
  lines.push('): LawFailure | null {');
  if (anyStateLaws.length === 0) {
    lines.push('  void states;');
    lines.push('  void options;');
    lines.push('  return null;');
  } else {
    lines.push('  if (states.length === 0) return null;');
    const bodyLines: string[] = [];
    for (const law of anyStateLaws) {
      if (law.hasStateQuantifier) {
        let stateVarCount = 0;
        for (const q of law.quantifiers) {
          if (q.kind === 'vars' && q.domainKind === 'state') stateVarCount += q.names.length;
        }
        let statesVar = 'states';
        if (stateVarCount > 1) {
          statesVar = nextTmp(baseCtx, '_anyStates');
          bodyLines.push(`  const ${statesVar} = states.length <= 16 ? states : (() => {`);
          bodyLines.push(`    const _cap = Math.min(states.length, Math.max(4, Math.ceil(Math.pow(Math.max(16, _numRuns * 4), 1 / ${stateVarCount}))));`);
          bodyLines.push('    const _picked: AreaOracleState[] = [states[0]!];');
          bodyLines.push('    let _s = (_seed >>> 0) || 1;');
          bodyLines.push('    while (_picked.length < _cap) {');
          bodyLines.push('      _s = (Math.imul(_s, 1664525) + 1013904223) >>> 0;');
          bodyLines.push('      const _cand = states[_s % states.length]!;');
          bodyLines.push('      if (!_picked.includes(_cand)) _picked.push(_cand);');
          bodyLines.push('    }');
          bodyLines.push('    return _picked;');
          bodyLines.push('  })();');
        }
        emitQuantLoopAndBody({
          lines: bodyLines,
          lawName: law.name,
          quantifiers: law.quantifiers,
          whereExpr: law.where,
          bodyExpr: law.body,
          isStep: false,
          indent: '  ',
          baseCtx,
          statesVar,
          stepMode: 'any_sample',
          actions: irArea.actions,
        });
      } else {
        const stVar = nextTmp(baseCtx, '_st');
        bodyLines.push(`  for (const ${stVar} of states) {`);
        bodyLines.push(`    const prevCtx: EvalCtx = { state: ${stVar} };`);
        bodyLines.push('    void prevCtx;');
        emitQuantLoopAndBody({
          lines: bodyLines,
          lawName: law.name,
          quantifiers: law.quantifiers,
          whereExpr: law.where,
          bodyExpr: law.body,
          isStep: false,
          indent: '    ',
          baseCtx,
          stepMode: 'any_sample',
          actions: irArea.actions,
        });
        bodyLines.push('  }');
      }
    }
    const bodyText = bodyLines.join('\n');
    const needSeed = hasIdentUsage(bodyText, '_seed');
    const needRuns = hasIdentUsage(bodyText, '_numRuns');
    if (needSeed) lines.push('  const _seed = options?.seed ?? 42;');
    if (needRuns) lines.push('  const _numRuns = options?.numRuns ?? 64;');
    if (!needSeed && !needRuns) lines.push('  void options;');
    if (hasIdentUsage(bodyText, 'prevCtx') && anyStateLaws.some((l) => l.hasStateQuantifier)) {
      lines.push('  const prevCtx: EvalCtx = { state: states[0]! };');
      lines.push('  void prevCtx;');
    }
    if (hasIdentUsage(bodyText, 'mem')) lines.push('  const mem: ReadonlyArray<boolean> = [];');
    lines.push(...bodyLines);
    lines.push('  return null;');
  }
  lines.push('}');
  lines.push('');
}
