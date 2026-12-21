import type { Expr } from '../../../core/ast.ts';
import { visitExpr } from '../../../core/ast-visit.ts';
import { extractConstInt } from '../../../core/env.ts';
import { resolveStringSamplePool } from '../../../core/string-formats.ts';
import { type SemType, type StringAlphabet } from '../../../core/types.ts';
import type { CompileContext } from './context.ts';
import { sanitizeIdent, typeKey } from './names.ts';

export function stringUnitArb(alphabet: StringAlphabet): string {
  switch (alphabet) {
    case 'utf8':
      return "'grapheme-composite'";
    case 'ascii_printable':
      return "'grapheme-ascii'";
    case 'digits':
      return `fc.constantFrom(...'0123456789'.split(''))`;
    case 'hex':
      return `fc.constantFrom(...'0123456789abcdef'.split(''))`;
  }
}

function unwrapExprParens(e: Expr): Expr {
  let cur = e;
  while (cur.kind === 'paren' || cur.kind === 'labeled') {
    cur = cur.kind === 'paren' ? cur.inner : cur.expr;
  }
  return cur;
}

function isSelfRefExpr(e: Expr): boolean {
  return unwrapExprParens(e).kind === 'self';
}

function isLenSelfExpr(e: Expr): boolean {
  const u = unwrapExprParens(e);
  if (
    u.kind === 'call' &&
    u.callee.kind === 'ref' &&
    u.callee.name.segments.length === 1 &&
    u.callee.name.segments[0]!.name === 'len' &&
    u.args.length === 1
  ) {
    return isSelfRefExpr(u.args[0]!);
  }
  return u.kind === 'builtin' && u.name === 'len' && u.args.length === 1 && isSelfRefExpr(u.args[0]!);
}

function extractExactStringSet(e: Expr): { readonly exact: readonly string[]; readonly fullyExact: boolean } | null {
  const u = unwrapExprParens(e);
  if (u.kind !== 'binary') return null;
  if (u.op === '==') {
    const l = unwrapExprParens(u.left);
    const r = unwrapExprParens(u.right);
    if (l.kind === 'self' && r.kind === 'string') return { exact: [r.value], fullyExact: true };
    if (r.kind === 'self' && l.kind === 'string') return { exact: [l.value], fullyExact: true };
    return null;
  }
  if (u.op === 'in' && isSelfRefExpr(u.left)) {
    const rhs = unwrapExprParens(u.right);
    if (rhs.kind === 'set_lit' || rhs.kind === 'list_lit') {
      const vals: string[] = [];
      for (const el of rhs.elements) {
        const eu = unwrapExprParens(el);
        if (eu.kind !== 'string') return null;
        vals.push(eu.value);
      }
      return { exact: [...new Set(vals)], fullyExact: true };
    }
    return null;
  }
  if (u.op === 'or') {
    const l = extractExactStringSet(u.left);
    const r = extractExactStringSet(u.right);
    if (l !== null && r !== null) {
      return { exact: [...new Set([...l.exact, ...r.exact])], fullyExact: l.fullyExact && r.fullyExact };
    }
    return null;
  }
  if (u.op === 'and') {
    const l = extractExactStringSet(u.left);
    const r = extractExactStringSet(u.right);
    if (l !== null && r !== null) {
      return { exact: l.exact.filter(s => r.exact.includes(s)), fullyExact: l.fullyExact && r.fullyExact };
    }
    if (l !== null) return { exact: l.exact, fullyExact: false };
    if (r !== null) return { exact: r.exact, fullyExact: false };
    return null;
  }
  return null;
}

function extractStringLenBounds(e: Expr, baseMin: number, baseMax: number): { readonly min: number; readonly max: number } {
  const conjuncts: Expr[] = [];
  const collect = (node: Expr): void => {
    const u = unwrapExprParens(node);
    if (u.kind === 'binary' && u.op === 'and') {
      collect(u.left);
      collect(u.right);
      return;
    }
    conjuncts.push(u);
  };
  collect(e);
  let lb = baseMin;
  let ub = baseMax;
  for (const c of conjuncts) {
    if (c.kind !== 'binary') continue;
    if (isLenSelfExpr(c.left)) {
      const k = extractConstInt(c.right);
      if (k === null) continue;
      if (c.op === '>=') lb = Math.max(lb, k);
      else if (c.op === '>') lb = Math.max(lb, k + 1);
      else if (c.op === '<=') ub = Math.min(ub, k);
      else if (c.op === '<') ub = Math.min(ub, k - 1);
      else if (c.op === '==') {
        lb = Math.max(lb, k);
        ub = Math.min(ub, k);
      }
    } else if (isLenSelfExpr(c.right)) {
      const k = extractConstInt(c.left);
      if (k === null) continue;
      if (c.op === '<=') lb = Math.max(lb, k);
      else if (c.op === '<') lb = Math.max(lb, k + 1);
      else if (c.op === '>=') ub = Math.min(ub, k);
      else if (c.op === '>') ub = Math.min(ub, k - 1);
      else if (c.op === '==') {
        lb = Math.max(lb, k);
        ub = Math.min(ub, k);
      }
    }
  }
  return { min: Math.max(0, lb), max: Math.max(-1, ub) };
}

/** Compiles an optimized, bounded arbitrary for a `String` `refined_alias` (avoiding `.filter` hangs). */
export function compileRefinedStringArbitrary(t: Extract<SemType, { kind: 'refined_alias' }>, ctx: CompileContext): string {
  const wfNames: string[] = [];
  let rootBase: SemType = t;
  while (rootBase.kind === 'refined_alias') {
    const name = ctx.tsNameByKey.get(typeKey(rootBase.area, rootBase.name)) ?? sanitizeIdent(rootBase.name);
    wfNames.unshift(`wf_${name}`);
    rootBase = rootBase.base;
  }
  const combinedWf = wfNames.length === 1 ? wfNames[0]! : `(v: string) => ${wfNames.map(w => `${w}(v)`).join(' && ')}`;
  const basePool = rootBase.kind === 'refined' && rootBase.base === 'string' ? resolveStringSamplePool(rootBase) : undefined;
  const baseMin = rootBase.kind === 'refined' && rootBase.base === 'string' ? Math.max(0, rootBase.min) : 0;
  const baseMax = rootBase.kind === 'refined' && rootBase.base === 'string' ? Math.max(baseMin, rootBase.max) : 64;
  const baseAlpha = rootBase.kind === 'refined' && rootBase.base === 'string' ? rootBase.alphabet : undefined;
  const baseFormat = rootBase.kind === 'refined' && rootBase.base === 'string' ? rootBase.format : undefined;
  const unit = stringUnitArb(baseAlpha ?? 'utf8');
  const { min, max } = t.where !== undefined ? extractStringLenBounds(t.where, baseMin, baseMax) : { min: baseMin, max: baseMax };
  if (min > max) {
    return "fc.constant('').map((): string => { throw new SpecRefinementError('Unsatisfiable String refinement domain'); })";
  }
  const baseChecks: string[] = [];
  if (min > 0) baseChecks.push(`[...v].length >= ${min}`);
  if (max < Number.MAX_SAFE_INTEGER) baseChecks.push(`[...v].length <= ${max}`);
  if (baseAlpha === 'digits') baseChecks.push('/^[0-9]*$/.test(v)');
  else if (baseAlpha === 'hex') baseChecks.push('/^[0-9a-fA-F]*$/.test(v)');
  else if (baseAlpha === 'ascii_printable') baseChecks.push('/^[\\x20-\\x7e]*$/.test(v)');
  if (baseFormat !== undefined) baseChecks.push(`checkStringFormat(v, ${JSON.stringify(baseFormat)})`);
  const fullWf =
    baseChecks.length > 0 ? `(v: string) => ${baseChecks.join(' && ')} && ${wfNames.map(w => `${w}(v)`).join(' && ')}` : combinedWf;
  if (t.where !== undefined) {
    const exactRes = extractExactStringSet(t.where);
    if (exactRes !== null) {
      if (exactRes.exact.length === 0) {
        return "fc.constant('').map((): string => { throw new SpecRefinementError('Unsatisfiable String refinement domain'); })";
      }
      if (exactRes.fullyExact && rootBase.kind === 'string' && wfNames.length === 1 && baseChecks.length === 0) {
        return `fc.constantFrom(${exactRes.exact.map(s => JSON.stringify(s)).join(', ')})`;
      }
      return `(() => { const _vs = [${exactRes.exact.map(s => JSON.stringify(s)).join(', ')}].filter(${fullWf}); if (_vs.length === 0) return fc.constant('').map((): string => { throw new SpecRefinementError('Unsatisfiable String refinement domain'); }); return fc.constantFrom(..._vs); })()`;
    }
  }
  const filteredPool = basePool !== undefined ? basePool.filter(s => [...s].length >= min && [...s].length <= max) : undefined;
  const rawArb =
    filteredPool !== undefined && filteredPool.length > 0
      ? `fc.constantFrom(${filteredPool.map(s => JSON.stringify(s)).join(', ')})`
      : `fc.string({ minLength: ${min}, maxLength: ${Math.min(max, 64)}, unit: ${unit} })`;
  const lits = new Set<string>();
  if (t.where !== undefined) {
    visitExpr(t.where, node => {
      if (node.kind === 'string') lits.add(node.value);
    });
  }
  const candSet = new Set<string>(filteredPool !== undefined && filteredPool.length > 0 ? filteredPool : ['', 'a', '0', 'a'.repeat(min)]);
  for (const lit of lits) {
    candSet.add(lit);
    candSet.add(`${lit}a`);
    candSet.add(`a${lit}`);
    candSet.add(`a${lit}b`);
  }
  const litArr = [...lits];
  if (litArr.length >= 2 && litArr.length <= 6) {
    for (const a of litArr)
      for (const b of litArr) {
        candSet.add(`${a}${b}`);
        candSet.add(`${a}a${b}`);
      }
  }
  const cands = [...candSet]
    .slice(0, 32)
    .map(s => JSON.stringify(s))
    .join(', ');
  return `(() => { const _raw = ${rawArb}; const _seeds = [${cands}].filter(${fullWf}); return _seeds.length > 0 ? $canonFilter(fc.oneof(fc.constantFrom(..._seeds), _raw), ${fullWf}, 128, _seeds) : $canonFilter(_raw, ${fullWf}); })()`;
}
