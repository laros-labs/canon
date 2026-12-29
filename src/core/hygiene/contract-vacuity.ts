/**
 * Pure Core `W528` extension: detects vacuous or type-tautological `requires` / `ensures`
 * contracts on `extern fn` and `port` `op` declarations.
 * Zero `node:*`, `bun:*`, or `typescript` imports.
 */

import type { ContractClause, Expr, Pattern } from '../ast.ts';
import type { CanonConfig } from '../config.ts';
import { makeDiagnostic, type Diagnostic, type Span } from '../diagnostics.ts';
import { fileForSpan, type AreaEnv, type ProgramEnv } from '../env.ts';
import { ensureAreaExternPlans } from '../checker/extern-check.ts';
import { ensureAreaPortPlans } from '../checker/port-check.ts';
import { isSpecHygieneAllowlisted } from '../hygiene-canon.ts';
import { attachSpecHygieneRatchetKey } from '../hygiene-ratchet.ts';
import { unwrapType, type SemType } from '../types.ts';

function stripParen(e: Expr): Expr {
  let cur = e;
  while (cur.kind === 'paren') cur = cur.inner;
  return cur;
}

function exprStructuralKey(e: Expr): string {
  const s = stripParen(e);
  switch (s.kind) {
    case 'bool':
      return `b:${s.value}`;
    case 'int':
      return `i:${s.value}`;
    case 'decimal':
      return `d:${s.raw}`;
    case 'string':
      return `s:${JSON.stringify(s.value)}`;
    case 'none':
      return 'none';
    case 'ref':
      return `r:${s.name.segments.map(seg => seg.name).join('::')}`;
    case 'unary':
      return `u:${s.op}(${exprStructuralKey(s.operand)})`;
    case 'binary':
      return `bi:${s.op}(${exprStructuralKey(s.left)},${exprStructuralKey(s.right)})`;
    case 'call':
      return `c:${exprStructuralKey(s.callee)}(${s.args.map(exprStructuralKey).join(',')})`;
    case 'builtin':
      return `bt:${s.name}(${s.args.map(exprStructuralKey).join(',')})`;
    case 'field':
      return `f:${exprStructuralKey(s.target)}.${s.field.name}`;
    default:
      return `${s.kind}:${s.span.start.offset}:${s.span.end.offset}`;
  }
}

function collectFreeRefs(e: Expr, bound: ReadonlySet<string>, out: Set<string>): void {
  const s = stripParen(e);
  switch (s.kind) {
    case 'ref': {
      const segs = s.name.segments;
      if (segs.length === 1) {
        const nm = segs[0]!.name;
        if (!bound.has(nm)) out.add(nm);
      }
      return;
    }
    case 'unary':
      collectFreeRefs(s.operand, bound, out);
      return;
    case 'binary':
      collectFreeRefs(s.left, bound, out);
      collectFreeRefs(s.right, bound, out);
      return;
    case 'if':
      collectFreeRefs(s.cond, bound, out);
      collectFreeRefs(s.thenExpr, bound, out);
      collectFreeRefs(s.elseExpr, bound, out);
      return;
    case 'field':
    case 'tuple_proj':
      collectFreeRefs(s.target, bound, out);
      return;
    case 'call':
      collectFreeRefs(s.callee, bound, out);
      for (const a of s.args) collectFreeRefs(a, bound, out);
      return;
    case 'builtin':
      for (const a of s.args) collectFreeRefs(a, bound, out);
      return;
    case 'match':
      collectFreeRefs(s.scrutinee, bound, out);
      for (const arm of s.arms) {
        const nextBound = new Set(bound);
        collectPatBinders(arm.pattern, nextBound);
        collectFreeRefs(arm.expr, nextBound, out);
      }
      return;
    case 'let': {
      collectFreeRefs(s.value, bound, out);
      const nextBound = new Set(bound);
      nextBound.add(s.name.name);
      collectFreeRefs(s.body, nextBound, out);
      return;
    }
    default:
      return;
  }
}

function collectPatBinders(pat: Pattern, out: Set<string>): void {
  switch (pat.kind) {
    case 'binder':
      out.add(pat.name.name);
      return;
    case 'ok':
    case 'err':
    case 'some':
    case 'paren':
      collectPatBinders(pat.inner, out);
      return;
    case 'variant':
      for (const a of pat.args) collectPatBinders(a, out);
      for (const f of pat.namedFields ?? []) collectPatBinders(f.pattern, out);
      return;
    case 'record':
      for (const f of pat.fields) collectPatBinders(f.pattern, out);
      return;
    case 'tuple':
      for (const el of pat.elements) collectPatBinders(el, out);
      return;
    case 'any_of':
      for (const alt of pat.items) collectPatBinders(alt, out);
      return;
    default:
      return;
  }
}

function simplifyConstBool(e: Expr): boolean | null {
  const s = stripParen(e);
  if (s.kind === 'bool') return s.value;
  if (s.kind === 'unary' && s.op === 'not') {
    const inner = simplifyConstBool(s.operand);
    return inner === null ? null : !inner;
  }
  if (s.kind === 'binary') {
    if (s.op === '==' && exprStructuralKey(s.left) === exprStructuralKey(s.right)) return true;
    if (s.op === '!=' && exprStructuralKey(s.left) === exprStructuralKey(s.right)) return false;
    if (s.op === 'and') {
      const lv = simplifyConstBool(s.left);
      const rv = simplifyConstBool(s.right);
      if (lv === false || rv === false) return false;
      if (lv === true && rv === true) return true;
      const l = stripParen(s.left);
      const r = stripParen(s.right);
      if (l.kind === 'unary' && l.op === 'not' && exprStructuralKey(l.operand) === exprStructuralKey(r)) return false;
      if (r.kind === 'unary' && r.op === 'not' && exprStructuralKey(r.operand) === exprStructuralKey(l)) return false;
      return null;
    }
    if (s.op === 'or') {
      const lv = simplifyConstBool(s.left);
      const rv = simplifyConstBool(s.right);
      if (lv === true || rv === true) return true;
      if (lv === false && rv === false) return false;
      const l = stripParen(s.left);
      const r = stripParen(s.right);
      if (l.kind === 'unary' && l.op === 'not' && exprStructuralKey(l.operand) === exprStructuralKey(r)) return true;
      if (r.kind === 'unary' && r.op === 'not' && exprStructuralKey(r.operand) === exprStructuralKey(l)) return true;
      return null;
    }
    if (s.op === 'implies') {
      const lv = simplifyConstBool(s.left);
      const rv = simplifyConstBool(s.right);
      if (lv === false || rv === true) return true;
      if (lv === true && rv === false) return false;
      if (exprStructuralKey(s.left) === exprStructuralKey(s.right)) return true;
      return null;
    }
  }
  return null;
}

function isCallOnVar(e: Expr, fnName: string, varName: string): boolean {
  const s = stripParen(e);
  if (s.kind === 'builtin' && s.name === fnName && s.args.length === 1) {
    const a = stripParen(s.args[0]!);
    return a.kind === 'ref' && a.name.segments.length === 1 && a.name.segments[0]!.name === varName;
  }
  if (s.kind === 'call' && s.callee.kind === 'ref' && s.callee.name.segments.length === 1 && s.callee.name.segments[0]!.name === fnName) {
    if (s.args.length === 1) {
      const a = stripParen(s.args[0]!);
      return a.kind === 'ref' && a.name.segments.length === 1 && a.name.segments[0]!.name === varName;
    }
  }
  return false;
}

function flattenOr(e: Expr, out: Expr[]): void {
  const s = stripParen(e);
  if (s.kind === 'binary' && s.op === 'or') {
    flattenOr(s.left, out);
    flattenOr(s.right, out);
    return;
  }
  out.push(s);
}

function isExhaustiveLiteralEqDisjunction(e: Expr, varName: string, varType: SemType | undefined): boolean {
  if (varType === undefined) return false;
  const u = unwrapType(varType);
  const terms: Expr[] = [];
  flattenOr(e, terms);
  if (u.kind === 'bool') {
    let sawTrue = false;
    let sawFalse = false;
    for (const t of terms) {
      if (t.kind !== 'binary' || t.op !== '==') return false;
      const l = stripParen(t.left);
      const r = stripParen(t.right);
      const isVar = (x: Expr): boolean => x.kind === 'ref' && x.name.segments.length === 1 && x.name.segments[0]!.name === varName;
      if (isVar(l) && r.kind === 'bool') {
        if (r.value) sawTrue = true;
        else sawFalse = true;
      } else if (isVar(r) && l.kind === 'bool') {
        if (l.value) sawTrue = true;
        else sawFalse = true;
      } else {
        return false;
      }
    }
    return sawTrue && sawFalse;
  }
  if (u.kind === 'enum') {
    const seen = new Set<string>();
    for (const t of terms) {
      if (t.kind !== 'binary' || t.op !== '==') return false;
      const l = stripParen(t.left);
      const r = stripParen(t.right);
      const isVar = (x: Expr): boolean => x.kind === 'ref' && x.name.segments.length === 1 && x.name.segments[0]!.name === varName;
      const litName = (x: Expr): string | null => (x.kind === 'ref' ? (x.name.segments[x.name.segments.length - 1]?.name ?? null) : null);
      if (isVar(l) && litName(r) !== null) seen.add(litName(r)!);
      else if (isVar(r) && litName(l) !== null) seen.add(litName(l)!);
      else return false;
    }
    return u.members.length > 0 && u.members.every(m => seen.has(m));
  }
  return false;
}

function isDomainTautologyExpr(e: Expr, varName: string, varType: SemType | undefined): boolean {
  const s = stripParen(e);
  if (simplifyConstBool(s) === true) return true;
  if (isExhaustiveLiteralEqDisjunction(s, varName, varType)) return true;
  const u = varType !== undefined ? unwrapType(varType) : undefined;
  const orTerms: Expr[] = [];
  flattenOr(s, orTerms);
  if (u?.kind === 'result' && orTerms.some(t => isCallOnVar(t, 'is_ok', varName)) && orTerms.some(t => isCallOnVar(t, 'is_err', varName))) {
    return true;
  }
  if (
    u?.kind === 'option' &&
    orTerms.some(t => isCallOnVar(t, 'is_some', varName)) &&
    orTerms.some(t => isCallOnVar(t, 'is_none', varName))
  ) {
    return true;
  }
  if (s.kind === 'match') {
    const scr = stripParen(s.scrutinee);
    if (scr.kind === 'ref' && scr.name.segments.length === 1 && scr.name.segments[0]!.name === varName && u !== undefined) {
      let sawOk = false;
      let sawErr = false;
      let sawSome = false;
      let sawNone = false;
      let sawTrue = false;
      let sawFalse = false;
      let sawWild = false;
      const seenEnum = new Set<string>();
      const coverPat = (pat: Pattern, armExpr: Expr): boolean => {
        if (pat.kind === 'paren') return coverPat(pat.inner, armExpr);
        if (pat.kind === 'any_of') return pat.items.every(item => coverPat(item, armExpr));
        if (pat.kind === 'wildcard' || pat.kind === 'binder') {
          const bName = pat.kind === 'binder' ? pat.name.name : varName;
          if (u.kind === 'enum' && pat.kind === 'binder' && u.members.includes(bName)) {
            if (simplifyConstBool(armExpr) !== true) return false;
            seenEnum.add(bName);
            return true;
          }
          if (!isDomainTautologyExpr(armExpr, bName, u)) return false;
          sawWild = true;
          return true;
        }
        if (pat.kind === 'bool') {
          if (simplifyConstBool(armExpr) !== true) return false;
          if (pat.value) sawTrue = true;
          else sawFalse = true;
          return true;
        }
        if (pat.kind === 'ok' || pat.kind === 'err' || pat.kind === 'some' || pat.kind === 'none') {
          const vn = pat.kind;
          const inner = pat.kind === 'none' ? undefined : pat.inner;
          const bName = inner?.kind === 'binder' ? inner.name.name : '';
          const payloadType =
            u.kind === 'result'
              ? vn === 'ok'
                ? u.ok
                : vn === 'err'
                  ? u.err
                  : undefined
              : u.kind === 'option' && vn === 'some'
                ? u.elem
                : undefined;
          const armOk =
            inner === undefined || inner.kind === 'wildcard'
              ? simplifyConstBool(armExpr) === true
              : simplifyConstBool(armExpr) === true || (bName.length > 0 && isDomainTautologyExpr(armExpr, bName, payloadType));
          if (!armOk) return false;
          if (vn === 'ok') sawOk = true;
          else if (vn === 'err') sawErr = true;
          else if (vn === 'some') sawSome = true;
          else if (vn === 'none') sawNone = true;
          return true;
        }
        if (pat.kind === 'variant') {
          const vn = pat.name.segments[pat.name.segments.length - 1]?.name ?? '';
          const p0 = pat.args[0];
          const bName = p0?.kind === 'binder' ? p0.name.name : '';
          const payloadType =
            u.kind === 'result'
              ? vn === 'ok'
                ? u.ok
                : vn === 'err'
                  ? u.err
                  : undefined
              : u.kind === 'option' && vn === 'some'
                ? u.elem
                : undefined;
          const armOk = simplifyConstBool(armExpr) === true || (bName.length > 0 && isDomainTautologyExpr(armExpr, bName, payloadType));
          if (!armOk) return false;
          if (u.kind === 'enum') seenEnum.add(vn);
          else if (vn === 'ok') sawOk = true;
          else if (vn === 'err') sawErr = true;
          else if (vn === 'some') sawSome = true;
          else if (vn === 'none') sawNone = true;
          else return false;
          return true;
        }
        return false;
      };
      for (const arm of s.arms) {
        if (!coverPat(arm.pattern, arm.expr)) return false;
      }
      if (sawWild) return true;
      if (u.kind === 'result' && sawOk && sawErr) return true;
      if (u.kind === 'option' && sawSome && sawNone) return true;
      if (u.kind === 'bool' && sawTrue && sawFalse) return true;
      if (u.kind === 'enum' && u.members.length > 0 && u.members.every(m => seenEnum.has(m))) return true;
    }
  }
  return false;
}

function inspectClause(params: {
  readonly area: AreaEnv;
  readonly symbol: string;
  readonly kind: 'extern fn' | 'port op';
  readonly clause: ContractClause;
  readonly paramNames: ReadonlySet<string>;
  readonly returnType: SemType;
  readonly config: CanonConfig;
  readonly severity: 'warning' | 'error';
  readonly diags: Diagnostic[];
}): void {
  const { area, symbol, kind, clause, paramNames, returnType, config, severity, diags } = params;
  if (isSpecHygieneAllowlisted(config.hygiene.spec_hygiene_allowlist, area.areaName, symbol, 'W528')) return;
  const emit = (msg: string, span: Span): void => {
    const d = makeDiagnostic('W528', fileForSpan(area, span), span, msg, {
      severity,
      area: area.areaName,
      hint: 'State a real domain relation between inputs and output instead of a constant or type-level tautology.',
    });
    attachSpecHygieneRatchetKey(d, `W528|${area.areaName}::${symbol}|vacuous_contract`);
    diags.push(d);
  };
  if (clause.kind === 'requires') {
    if (simplifyConstBool(clause.expr) === false) {
      emit(`Contract "requires" on ${kind} "${area.areaName}::${symbol}" is contradictory (always false).`, clause.span);
    }
    return;
  }
  const binder = clause.binder?.name ?? 'result';
  if (simplifyConstBool(clause.expr) === true) {
    emit(`Contract "ensures" on ${kind} "${area.areaName}::${symbol}" is tautological (always true).`, clause.span);
    return;
  }
  const free = new Set<string>();
  collectFreeRefs(clause.expr, new Set([binder]), free);
  const refsInputParam = [...free].some(nm => paramNames.has(nm));
  if (!refsInputParam && isDomainTautologyExpr(clause.expr, binder, returnType)) {
    emit(
      `Contract "ensures" on ${kind} "${area.areaName}::${symbol}" merely enumerates its return type without constraining inputs.`,
      clause.span,
    );
  }
}

/** Appends `W528` diagnostics for vacuous/tautological `extern fn` and `port` `op` contracts. */
export function checkContractVacuityHygiene(
  area: AreaEnv,
  program: ProgramEnv,
  config: CanonConfig,
  severity: 'warning' | 'error',
  diags: Diagnostic[],
): void {
  const inspectPlan = (
    c: {
      readonly params: readonly { readonly name: string }[];
      readonly requires: readonly { readonly expr: Expr; readonly span: Span }[];
      readonly ensures: readonly { readonly binder: string; readonly expr: Expr; readonly span: Span }[];
      readonly returnType: SemType;
    },
    symbol: string,
    kind: 'extern fn' | 'port op',
  ): void => {
    const paramNames = new Set(c.params.map(p => p.name));
    for (const r of c.requires) {
      inspectClause({
        area,
        symbol,
        kind,
        clause: { kind: 'requires', expr: r.expr, span: r.span },
        paramNames,
        returnType: c.returnType,
        config,
        severity,
        diags,
      });
    }
    for (const e of c.ensures) {
      inspectClause({
        area,
        symbol,
        kind,
        clause: { kind: 'ensures', binder: { name: e.binder, span: e.span }, expr: e.expr, span: e.span },
        paramNames,
        returnType: c.returnType,
        config,
        severity,
        diags,
      });
    }
  };
  for (const plan of ensureAreaExternPlans(area, program).values()) {
    inspectPlan(plan, plan.ownerName, 'extern fn');
  }
  for (const port of ensureAreaPortPlans(area, program).values()) {
    for (const op of port.ops) {
      inspectPlan(op.contract, `${port.name}.${op.opName}`, 'port op');
    }
  }
}
