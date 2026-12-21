import type { IrArea, IrLaw } from '../../../core/ir/types.ts';
import { irExprUsesExternalBindsFn } from '../../../core/runtime/examples.ts';
import { hasIdentUsage, nextTmp, type CompileContext } from './context.ts';
import { emitLawOptionsSetup, emitQuantLoopAndBody, emitWithAdapterGuard } from './laws.ts';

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
export function emitPureAndAnyLawEvaluators(lines: string[], irArea: IrArea, baseCtx: CompileContext): void {
  const pureLaws = irArea.laws.filter(l => l.mode === 'pure' && !lawUsesExternalBindsFn(l, irArea, baseCtx));
  const anyStateLaws = irArea.laws.filter(l => l.mode === 'any' && !lawUsesExternalBindsFn(l, irArea, baseCtx));

  const pureAnyOpts =
    '{ readonly seed?: number; readonly numRuns?: number; readonly hits?: Record<string, number>; readonly cov?: Record<string, { attempts: number; fullHits: number; evals: number[]; hits: number[] }>; readonly adapter?: string; readonly stats?: { runs: number } }';
  lines.push('export function checkPureLaws(');
  lines.push(`  options?: ${pureAnyOpts},`);
  lines.push('): LawFailure | null {');
  if (pureLaws.length === 0) {
    lines.push('  void options;');
    lines.push('  return null;');
  } else {
    const bodyLines: string[] = [];
    for (const law of pureLaws) {
      emitWithAdapterGuard(bodyLines, law.adapters, '  ', (inner, indent) =>
        emitQuantLoopAndBody({
          lines: inner,
          lawName: law.name,
          quantifiers: law.quantifiers,
          whereExpr: law.where,
          bodyExpr: law.body,
          isStep: false,
          indent,
          baseCtx,
          prevCtxVar: 'pureCtx',
          nextCtxVar: 'pureCtx',
          statsVar: '_stats',
        }),
      );
    }
    const bodyText = bodyLines.join('\n');
    emitLawOptionsSetup(lines, bodyText, 64);
    if (hasIdentUsage(bodyText, 'pureCtx')) lines.push('  const pureCtx: EvalCtx = { state: createInitialState() };');
    if (hasIdentUsage(bodyText, 'mem')) lines.push('  const mem: ReadonlyArray<boolean> = [];');
    lines.push(...bodyLines);
    lines.push('  return null;');
  }
  lines.push('}');
  lines.push('');

  lines.push('export function checkAnyLaws(');
  lines.push('  states: readonly AreaOracleState[],');
  lines.push(`  options?: ${pureAnyOpts},`);
  lines.push('): LawFailure | null {');
  if (anyStateLaws.length === 0) {
    lines.push('  void states;');
    lines.push('  void options;');
    lines.push('  return null;');
  } else {
    lines.push('  if (states.length === 0) return null;');
    const bodyLines: string[] = [];
    for (const law of anyStateLaws) {
      emitWithAdapterGuard(bodyLines, law.adapters, '  ', (inner, indent) => {
        if (law.hasStateQuantifier) {
          let stateVarCount = 0;
          for (const q of law.quantifiers) {
            if (q.kind === 'vars' && q.domainKind === 'state') stateVarCount += q.names.length;
          }
          let statesVar = 'states';
          if (stateVarCount > 1) {
            statesVar = nextTmp(baseCtx, '_anyStates');
            inner.push(`${indent}const ${statesVar} = (() => {`);
            inner.push(`${indent}  const _uniq = Array.from(new Set(states));`);
            inner.push(
              `${indent}  const _cap = Math.min(_uniq.length, Math.max(4, Math.ceil(Math.pow(Math.max(16, _numRuns * 4), 1 / ${stateVarCount}))));`,
            );
            inner.push(`${indent}  if (_uniq.length <= _cap) return _uniq;`);
            inner.push(`${indent}  const _picked: AreaOracleState[] = [_uniq[0]!];`);
            inner.push(`${indent}  let _s = (_seed >>> 0) || 1;`);
            inner.push(`${indent}  for (let _tries = 0; _picked.length < _cap && _tries < _uniq.length * 4; _tries++) {`);
            inner.push(`${indent}    _s = (Math.imul(_s, 1664525) + 1013904223) >>> 0;`);
            inner.push(`${indent}    const _cand = _uniq[_s % _uniq.length]!;`);
            inner.push(`${indent}    if (!_picked.includes(_cand)) _picked.push(_cand);`);
            inner.push(`${indent}  }`);
            inner.push(`${indent}  for (let _i = 0; _picked.length < _cap && _i < _uniq.length; _i++) {`);
            inner.push(`${indent}    if (!_picked.includes(_uniq[_i]!)) _picked.push(_uniq[_i]!);`);
            inner.push(`${indent}  }`);
            inner.push(`${indent}  return _picked;`);
            inner.push(`${indent}})();`);
          }
          emitQuantLoopAndBody({
            lines: inner,
            lawName: law.name,
            quantifiers: law.quantifiers,
            whereExpr: law.where,
            bodyExpr: law.body,
            isStep: false,
            indent,
            baseCtx,
            statesVar,
            stepMode: 'any_sample',
            actions: irArea.actions,
            statsVar: '_stats',
          });
        } else {
          const stVar = nextTmp(baseCtx, '_st');
          inner.push(`${indent}for (const ${stVar} of states) {`);
          inner.push(`${indent}  const prevCtx: EvalCtx = { state: ${stVar} };`);
          inner.push(`${indent}  void prevCtx;`);
          emitQuantLoopAndBody({
            lines: inner,
            lawName: law.name,
            quantifiers: law.quantifiers,
            whereExpr: law.where,
            bodyExpr: law.body,
            isStep: false,
            indent: indent + '  ',
            baseCtx,
            stepMode: 'any_sample',
            actions: irArea.actions,
            statsVar: '_stats',
          });
          inner.push(`${indent}}`);
        }
      });
    }
    const bodyText = bodyLines.join('\n');
    emitLawOptionsSetup(lines, bodyText, 64);
    if (hasIdentUsage(bodyText, 'prevCtx') && anyStateLaws.some(l => l.hasStateQuantifier)) {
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
