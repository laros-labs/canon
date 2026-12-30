/**
 * Pure SMT-LIB2 2-safety non-interference (`E352`) encoder & verifier for policy-gated `view`
 * declarations with computed rules beyond static taint.
 *
 * Encodes two worlds `w1` and `w2` agreeing on all kept/visible fields, matching `redact`
 * guard outcomes, and matching explicit `declassify(...)` values while leaving dropped and
 * redacted-away secret fields unconstrained, then checks `view(w1, p) != view(w2, p)`.
 *
 * Pure module — zero `node:*`, `bun:*`, or `typescript` imports.
 */

import { makeDiagnostic, type Diagnostic } from '../diagnostics.ts';
import { fileForSpan, type AreaEnv, type ProgramEnv } from '../env.ts';
import { evalIrExpr } from '../eval/ir-exec.ts';
import { canonValueEquals, type CanonValue } from '../eval/values.ts';
import { getOrLowerArea } from '../ir/lower.ts';
import type { IrArea, IrExpr, IrFieldInit } from '../ir/types.ts';
import type { IrView } from '../ir/types-v010.ts';
import type { SemType } from '../types.ts';
import { validateRuntimeCanonValue } from '../verification/replay-value.ts';
import { makeUnknownVerdict, makeWitnessVerdict, type SolverVerdict } from '../verification/types.ts';
import { createSmtContextWithWhere, lowerIrExprToSmt } from './lower-expr.ts';
import { buildSmtScript, declareSmtVar, decodeSmtTerm, smtTermEquals, smtTermIte, type SmtTerm } from './lower-type.ts';
import { parseSmtModelValues, smtAnd, smtImplies, smtNot, smtOr } from './sexpr.ts';
import { DEFAULT_SMT_MAX_INLINE_DEPTH, DEFAULT_Z3_TIMEOUT_MS, smtNonSatResultToVerdict, type SmtLowerResult, type SmtRawResult, type SmtSolverExecutor } from './types.ts';

export interface EncodedView2SafetySmt {
  readonly viewName: string;
  readonly smtLib2: string;
  readonly leftSource: SmtTerm;
  readonly rightSource: SmtTerm;
  readonly paramTerms: ReadonlyMap<string, SmtTerm>;
  readonly leftOutputs: ReadonlyMap<string, SmtTerm>;
  readonly rightOutputs: ReadonlyMap<string, SmtTerm>;
  readonly guardedDeclassifies: readonly GuardedDeclassify[];
}

export interface View2SafetyCounterexample {
  readonly leftSource: CanonValue;
  readonly rightSource: CanonValue;
  readonly params: Readonly<Record<string, CanonValue>>;
}

export interface View2SafetySmtResult {
  readonly verdict: SolverVerdict;
  readonly diagnostics: readonly Diagnostic[];
  readonly counterexample?: View2SafetyCounterexample;
}

interface GuardedDeclassify {
  readonly expr: IrExpr;
  readonly guards: readonly { readonly expr: IrExpr; readonly negated: boolean }[];
}

function declassifyArgExpr(expr: IrExpr): IrExpr | null {
  if (expr.kind === 'builtin' && expr.name === 'declassify' && expr.args.length >= 1) return expr.args[0]!;
  if (expr.kind === 'call' && expr.target.kind === 'builtin' && expr.target.name === 'declassify' && expr.args.length >= 1) {
    return expr.args[0]!;
  }
  return null;
}

function collectAllDeclassifies(
  exprs: readonly IrExpr[],
  guards: readonly { readonly expr: IrExpr; readonly negated: boolean }[],
  out: GuardedDeclassify[],
): SmtLowerResult<void> {
  for (const e of exprs) {
    const r = collectGuardedDeclassifyInExpr(e, guards, out);
    if (!r.supported) return r;
  }
  return { supported: true, value: undefined };
}

function collectGuardedDeclassifyInExpr(
  expr: IrExpr,
  guards: readonly { readonly expr: IrExpr; readonly negated: boolean }[],
  out: GuardedDeclassify[],
): SmtLowerResult<void> {
  const decArg = declassifyArgExpr(expr);
  if (decArg !== null) {
    out.push({ expr: decArg, guards });
    return collectGuardedDeclassifyInExpr(decArg, guards, out);
  }
  switch (expr.kind) {
    case 'if': {
      const c = collectGuardedDeclassifyInExpr(expr.cond, guards, out);
      if (!c.supported) return c;
      const t = collectGuardedDeclassifyInExpr(expr.thenExpr, [...guards, { expr: expr.cond, negated: false }], out);
      return t.supported ? collectGuardedDeclassifyInExpr(expr.elseExpr, [...guards, { expr: expr.cond, negated: true }], out) : t;
    }
    case 'binary': {
      const l = collectGuardedDeclassifyInExpr(expr.left, guards, out);
      if (!l.supported) return l;
      const rhsGuards =
        expr.op === 'and'
          ? [...guards, { expr: expr.left, negated: false }]
          : expr.op === 'or'
            ? [...guards, { expr: expr.left, negated: true }]
            : guards;
      return collectGuardedDeclassifyInExpr(expr.right, rhsGuards, out);
    }
    case 'unary':
      return collectGuardedDeclassifyInExpr(expr.operand, guards, out);
    case 'paren':
      return collectGuardedDeclassifyInExpr(expr.inner, guards, out);
    case 'labeled':
      return collectGuardedDeclassifyInExpr(expr.expr, guards, out);
    case 'field':
    case 'tuple_proj':
      return collectGuardedDeclassifyInExpr(expr.target, guards, out);
    case 'builtin':
    case 'call':
      return collectAllDeclassifies(expr.args, guards, out);
    case 'record_lit':
      return collectAllDeclassifies(expr.fields.map(f => f.value), guards, out);
    case 'record_update':
      return collectAllDeclassifies([expr.target, ...expr.fields.map(f => f.value)], guards, out);
    case 'list_lit':
    case 'set_lit':
    case 'tuple_lit':
      return collectAllDeclassifies(expr.elements, guards, out);
    case 'map_of':
      if (expr.comp !== undefined && exprContainsDeclassify(expr.comp)) {
        return { supported: false, reason: 'Conditionally or locally scoped declassify inside map comprehension is unsupported in SMT 2-safety.' };
      }
      return collectAllDeclassifies(expr.entries.flatMap(e => [e.key, e.value]), guards, out);
    case 'match':
    case 'let':
    case 'quantified':
    case 'list_comp':
    case 'set_comp':
    case 'closure':
    case 'terminal':
    case 'join_over':
    case 'combinator':
      return exprContainsDeclassify(expr)
        ? { supported: false, reason: `Conditionally or locally scoped declassify inside "${expr.kind}" is unsupported in SMT 2-safety.` }
        : { supported: true, value: undefined };
    default:
      return { supported: true, value: undefined };
  }
}

function exprContainsDeclassify(val: unknown): boolean {
  if (val === null || val === undefined || typeof val !== 'object') return false;
  if (Array.isArray(val)) return val.some(exprContainsDeclassify);
  const rec = val as Record<string, unknown>;
  if (rec['kind'] === 'builtin' && rec['name'] === 'declassify') return true;
  if (rec['kind'] === 'call' && typeof rec['target'] === 'object' && rec['target'] !== null) {
    const t = rec['target'] as Record<string, unknown>;
    if (t['kind'] === 'builtin' && t['name'] === 'declassify') return true;
  }
  return Object.values(rec).some(exprContainsDeclassify);
}

function resolveViewCallTarget(
  expr: Extract<IrExpr, { readonly kind: 'call' }>,
  area: AreaEnv,
  program: ProgramEnv,
): { readonly view: IrView; readonly ownerArea: AreaEnv } | null {
  if (expr.target.kind !== 'unresolved') return null;
  const qualIdx = expr.target.name.lastIndexOf('::');
  const targetAreaName = expr.target.area ?? (qualIdx >= 0 ? expr.target.name.slice(0, qualIdx) : area.areaName);
  const ownerArea = program.areas.get(targetAreaName);
  if (ownerArea === undefined) return null;
  const bare = qualIdx >= 0 ? expr.target.name.slice(qualIdx + 2) : expr.target.name;
  const viewName = bare.startsWith('project_') ? bare.slice('project_'.length) : bare;
  const irOwner = getOrLowerArea(ownerArea, program);
  const view = irOwner.views?.find(v => v.name === viewName);
  return view !== undefined ? { view, ownerArea } : null;
}

function mapIrExprChildren(expr: IrExpr, fn: (child: IrExpr) => IrExpr): IrExpr {
  switch (expr.kind) {
    case 'paren': return { ...expr, inner: fn(expr.inner) };
    case 'labeled': return { ...expr, expr: fn(expr.expr) };
    case 'unary': return { ...expr, operand: fn(expr.operand) };
    case 'binary': return { ...expr, left: fn(expr.left), right: fn(expr.right) };
    case 'if': return { ...expr, cond: fn(expr.cond), thenExpr: fn(expr.thenExpr), elseExpr: fn(expr.elseExpr) };
    case 'let': return { ...expr, value: fn(expr.value), body: fn(expr.body) };
    case 'field':
    case 'tuple_proj': return { ...expr, target: fn(expr.target) };
    case 'record_lit': return { ...expr, fields: expr.fields.map(f => ({ ...f, value: fn(f.value) })) };
    case 'record_update': return { ...expr, target: fn(expr.target), fields: expr.fields.map(f => ({ ...f, value: fn(f.value) })) };
    case 'list_lit':
    case 'set_lit':
    case 'tuple_lit': return { ...expr, elements: expr.elements.map(fn) };
    case 'builtin':
    case 'call': return { ...expr, args: expr.args.map(fn) };
    case 'match': return { ...expr, scrutinee: fn(expr.scrutinee), arms: expr.arms.map(a => ({ ...a, expr: fn(a.expr) })) };
    default: return expr;
  }
}

function replaceSelfWithLocal(expr: IrExpr, selfName: string): IrExpr {
  if (expr.kind === 'self') return { kind: 'local', name: selfName, type: expr.type, span: expr.span };
  return mapIrExprChildren(expr, c => replaceSelfWithLocal(c, selfName));
}

function expandNestedViewCalls(expr: IrExpr, area: AreaEnv, program: ProgramEnv, depth = 0): IrExpr {
  if (depth > 4) return expr;
  const rec = (e: IrExpr): IrExpr => expandNestedViewCalls(e, area, program, depth);
  if (expr.kind === 'call') {
    const resolved = resolveViewCallTarget(expr, area, program);
    if (resolved !== null && expr.args.length === 1 + resolved.view.params.length) {
      const { view: childView, ownerArea } = resolved;
      const selfVar = `__view_self_${depth}`;
      const fields: IrFieldInit[] = [];
      const srcKind =
        childView.sourceType.kind === 'atom' || childView.sourceType.kind === 'entity' || childView.sourceType.kind === 'record'
          ? childView.sourceType.kind
          : 'unknown';
      const expandChild = (e: IrExpr): IrExpr => replaceSelfWithLocal(expandNestedViewCalls(e, ownerArea, program, depth + 1), selfVar);
      for (const cl of childView.clauses) {
        if (cl.kind === 'drop') continue;
        if (cl.kind === 'keep') {
          fields.push({
            name: cl.wireName,
            value: { kind: 'field', target: { kind: 'local', name: selfVar, type: childView.sourceType, span: cl.span }, field: cl.field, targetKind: srcKind, type: cl.type, span: cl.span },
            span: cl.span,
          });
        } else if (cl.kind === 'redact') {
          fields.push({
            name: cl.wireName,
            value: { kind: 'if', cond: expandChild(cl.whenExpr), thenExpr: expandChild(cl.thenExpr), elseExpr: expandChild(cl.elseExpr), type: cl.outType, span: cl.span },
            span: cl.span,
          });
        } else {
          fields.push({ name: cl.wireName, value: expandChild(cl.expr), span: cl.span });
        }
      }
      let body: IrExpr = { kind: 'record_lit', typeName: childView.name, fields, type: expr.type, span: expr.span };
      for (let i = childView.params.length - 1; i >= 0; i--) {
        body = { kind: 'let', name: childView.params[i]!.name, value: rec(expr.args[i + 1]!), body, needsRefinement: false, type: expr.type, span: expr.span };
      }
      return { kind: 'let', name: selfVar, value: rec(expr.args[0]!), body, needsRefinement: false, type: expr.type, span: expr.span };
    }
  }
  return mapIrExprChildren(expr, rec);
}

function projectViewInCore(
  view: IrView,
  source: Extract<CanonValue, { readonly kind: 'record' }>,
  paramEnv: ReadonlyMap<string, CanonValue>,
  irArea: IrArea,
  area: AreaEnv,
  program: ProgramEnv,
): CanonValue | null {
  try {
    const srcFieldMap = new Map(source.fields.map(f => [f.name, f.value]));
    const evalClause = (e: IrExpr, hint?: SemType): CanonValue =>
      evalIrExpr(expandNestedViewCalls(e, area, program), paramEnv, irArea, area, program, source, 0, undefined, hint);
    const outFields: { readonly name: string; readonly value: CanonValue }[] = [];
    for (const cl of view.clauses) {
      if (cl.kind === 'drop') continue;
      if (cl.kind === 'keep') {
        const val = srcFieldMap.get(cl.field);
        if (val === undefined) return null;
        outFields.push({ name: cl.wireName, value: val });
      } else if (cl.kind === 'redact') {
        const gVal = evalClause(cl.whenExpr, { kind: 'bool' });
        if (gVal.kind !== 'bool') return null;
        outFields.push({ name: cl.wireName, value: evalClause(gVal.value ? cl.thenExpr : cl.elseExpr, cl.outType) });
      } else {
        outFields.push({ name: cl.wireName, value: evalClause(cl.expr, cl.type) });
      }
    }
    return { kind: 'record', typeName: view.name, fields: outFields };
  } catch {
    return null;
  }
}

function verifyViewCounterexampleInCore(
  encoded: EncodedView2SafetySmt,
  view: IrView,
  leftSource: CanonValue,
  rightSource: CanonValue,
  params: Readonly<Record<string, CanonValue>>,
  area: AreaEnv,
  program: ProgramEnv,
): { readonly ok: true } | { readonly ok: false; readonly reason: string } {
  const vLeft = validateRuntimeCanonValue(leftSource, view.sourceType, area, program);
  if (!vLeft.ok) return { ok: false, reason: `Left world violates source domain: ${vLeft.message}` };
  const vRight = validateRuntimeCanonValue(rightSource, view.sourceType, area, program);
  if (!vRight.ok) return { ok: false, reason: `Right world violates source domain: ${vRight.message}` };
  if (leftSource.kind !== 'record' || rightSource.kind !== 'record') return { ok: false, reason: 'Decoded view worlds are not records.' };
  const paramEnv = new Map<string, CanonValue>();
  for (const p of view.params) {
    if (!Object.prototype.hasOwnProperty.call(params, p.name)) return { ok: false, reason: `Missing decoded view parameter "${p.name}".` };
    const pv = params[p.name]!;
    const vp = validateRuntimeCanonValue(pv, p.type, area, program);
    if (!vp.ok) return { ok: false, reason: `View parameter "${p.name}" violates domain: ${vp.message}` };
    paramEnv.set(p.name, pv);
  }
  const irArea = getOrLowerArea(area, program);
  const leftFields = new Map(leftSource.fields.map(f => [f.name, f.value]));
  const rightFields = new Map(rightSource.fields.map(f => [f.name, f.value]));
  const evalBoolPair = (expr: IrExpr): readonly [boolean, boolean] | null => {
    const expanded = expandNestedViewCalls(expr, area, program);
    const a = evalIrExpr(expanded, paramEnv, irArea, area, program, leftSource, 0, undefined, { kind: 'bool' });
    const b = evalIrExpr(expanded, paramEnv, irArea, area, program, rightSource, 0, undefined, { kind: 'bool' });
    return a.kind === 'bool' && b.kind === 'bool' ? [a.value, b.value] : null;
  };
  try {
    for (const cl of view.clauses) {
      if (cl.kind === 'keep') {
        const f1 = leftFields.get(cl.field);
        const f2 = rightFields.get(cl.field);
        if (f1 === undefined || f2 === undefined || !canonValueEquals(f1, f2)) {
          return { ok: false, reason: `Kept field "${cl.field}" is not low-equivalent across decoded worlds.` };
        }
      } else if (cl.kind === 'redact') {
        const pair = evalBoolPair(cl.whenExpr);
        if (pair === null) return { ok: false, reason: `Redact guard for "${cl.field}" did not evaluate to Bool.` };
        if (pair[0] && pair[1]) {
          const f1 = leftFields.get(cl.field);
          const f2 = rightFields.get(cl.field);
          if (f1 !== undefined && f2 !== undefined && !canonValueEquals(f1, f2)) {
            return { ok: false, reason: `Authorized redacted field "${cl.field}" is not low-equivalent across decoded worlds.` };
          }
        }
      }
    }
    for (const dec of encoded.guardedDeclassifies) {
      let bothGuarded = true;
      for (const g of dec.guards) {
        const pair = evalBoolPair(g.expr);
        if (pair === null) return { ok: false, reason: 'Declassify guard did not evaluate to Bool.' };
        if ((g.negated ? !pair[0] : pair[0]) && (g.negated ? !pair[1] : pair[1])) continue;
        bothGuarded = false;
        break;
      }
      if (bothGuarded) {
        const dExpr = expandNestedViewCalls(dec.expr, area, program);
        const d1 = evalIrExpr(dExpr, paramEnv, irArea, area, program, leftSource);
        const d2 = evalIrExpr(dExpr, paramEnv, irArea, area, program, rightSource);
        if (!canonValueEquals(d1, d2)) return { ok: false, reason: 'Declassified expression is not low-equivalent across decoded worlds.' };
      }
    }
  } catch (err) {
    return { ok: false, reason: `Core low-equivalence replay threw: ${err instanceof Error ? err.message : String(err)}` };
  }
  const proj1 = projectViewInCore(view, leftSource, paramEnv, irArea, area, program);
  const proj2 = projectViewInCore(view, rightSource, paramEnv, irArea, area, program);
  if (proj1 === null || proj2 === null) return { ok: false, reason: `Core view projection failed while replaying counterexample for "${view.name}".` };
  if (canonValueEquals(proj1, proj2)) return { ok: false, reason: `Rejected spurious witness for "${view.name}": both worlds project to identical visible outputs.` };
  return { ok: true };
}

/** Encodes 2-safety non-interference for `view` into an SMT-LIB2 satisfiability script. */
export function encodeView2SafetySmt(
  view: IrView,
  area: AreaEnv,
  program: ProgramEnv,
  maxInlineDepth = DEFAULT_SMT_MAX_INLINE_DEPTH,
): SmtLowerResult<EncodedView2SafetySmt> {
  const ctx = createSmtContextWithWhere(area, program, maxInlineDepth);
  const w1 = declareSmtVar('w1', view.sourceType, ctx);
  if (!w1.supported) return w1;
  const w2 = declareSmtVar('w2', view.sourceType, ctx);
  if (!w2.supported) return w2;
  if (w1.value.kind !== 'record' || w2.value.kind !== 'record') {
    return { supported: false, reason: `View "${view.name}" source type must lower to a record in SMT.` };
  }

  const paramTerms = new Map<string, SmtTerm>();
  for (const p of view.params) {
    const decl = declareSmtVar(`vp_${p.name}`, p.type, ctx);
    if (!decl.supported) return decl;
    paramTerms.set(p.name, decl.value);
  }

  const env1 = { locals: paramTerms, self: w1.value, inlineDepth: 0, currentArea: area };
  const env2 = { locals: paramTerms, self: w2.value, inlineDepth: 0, currentArea: area };

  // Low-equivalence assertions on explicit declassify expressions, guarded by enclosing branch conditions
  const guardedDeclassifies: GuardedDeclassify[] = [];
  for (const clause of view.clauses) {
    if (clause.kind === 'redact') {
      const rw = collectGuardedDeclassifyInExpr(clause.whenExpr, [], guardedDeclassifies);
      if (!rw.supported) return rw;
      const rt = collectGuardedDeclassifyInExpr(clause.thenExpr, [{ expr: clause.whenExpr, negated: false }], guardedDeclassifies);
      if (!rt.supported) return rt;
      const re = collectGuardedDeclassifyInExpr(clause.elseExpr, [{ expr: clause.whenExpr, negated: true }], guardedDeclassifies);
      if (!re.supported) return re;
    } else if (clause.kind === 'compute') {
      const rc = collectGuardedDeclassifyInExpr(clause.expr, [], guardedDeclassifies);
      if (!rc.supported) return rc;
    }
  }
  if ((view.declassifyExprs?.length ?? 0) > guardedDeclassifies.length) {
    return {
      supported: false,
      reason: `View "${view.name}" contains declassify expressions whose branch guards could not be tracked in SMT.`,
    };
  }
  for (const dec of guardedDeclassifies) {
    const d1 = lowerIrExprToSmt(dec.expr, env1, ctx);
    if (!d1.supported) return d1;
    const d2 = lowerIrExprToSmt(dec.expr, env2, ctx);
    if (!d2.supported) return d2;
    const eq = smtTermEquals(d1.value, d2.value);
    if (!eq.supported) return eq;
    if (dec.guards.length === 0) {
      ctx.assertions.push(`(assert ${eq.value})`);
    } else {
      const guardTerms: string[] = [];
      for (const g of dec.guards) {
        const g1 = lowerIrExprToSmt(g.expr, env1, ctx);
        const g2 = lowerIrExprToSmt(g.expr, env2, ctx);
        if (!g1.supported) return g1;
        if (!g2.supported) return g2;
        if (g1.value.kind !== 'bool' || g2.value.kind !== 'bool') {
          return { supported: false, reason: `View "${view.name}" declassify guard did not lower to Bool.` };
        }
        guardTerms.push(g.negated ? smtNot(g1.value.expr) : g1.value.expr);
        guardTerms.push(g.negated ? smtNot(g2.value.expr) : g2.value.expr);
      }
      ctx.assertions.push(`(assert ${smtImplies(smtAnd(guardTerms), eq.value)})`);
    }
  }

  const leftOutputs = new Map<string, SmtTerm>();
  const rightOutputs = new Map<string, SmtTerm>();
  const outputDiffs: string[] = [];

  for (const clause of view.clauses) {
    if (clause.kind === 'drop') continue;

    if (clause.kind === 'keep') {
      const f1 = w1.value.fields.get(clause.field);
      const f2 = w2.value.fields.get(clause.field);
      if (f1 === undefined || f2 === undefined) {
        return { supported: false, reason: `View "${view.name}" kept field "${clause.field}" missing from source.` };
      }
      const eq = smtTermEquals(f1, f2);
      if (!eq.supported) return eq;
      ctx.assertions.push(`(assert ${eq.value})`);
      leftOutputs.set(clause.wireName, f1);
      rightOutputs.set(clause.wireName, f2);
      continue;
    }

    if (clause.kind === 'redact') {
      const g1 = lowerIrExprToSmt(expandNestedViewCalls(clause.whenExpr, area, program), env1, ctx);
      const g2 = lowerIrExprToSmt(expandNestedViewCalls(clause.whenExpr, area, program), env2, ctx);
      if (!g1.supported) return g1;
      if (!g2.supported) return g2;
      if (g1.value.kind !== 'bool' || g2.value.kind !== 'bool') {
        return { supported: false, reason: `View "${view.name}" redact guard for "${clause.field}" did not lower to Bool.` };
      }

      const t1 = lowerIrExprToSmt(expandNestedViewCalls(clause.thenExpr, area, program), env1, ctx);
      const t2 = lowerIrExprToSmt(expandNestedViewCalls(clause.thenExpr, area, program), env2, ctx);
      const e1 = lowerIrExprToSmt(expandNestedViewCalls(clause.elseExpr, area, program), env1, ctx);
      const e2 = lowerIrExprToSmt(expandNestedViewCalls(clause.elseExpr, area, program), env2, ctx);
      if (!t1.supported) return t1;
      if (!t2.supported) return t2;
      if (!e1.supported) return e1;
      if (!e2.supported) return e2;

      const out1 = smtTermIte(g1.value.expr, t1.value, e1.value);
      const out2 = smtTermIte(g2.value.expr, t2.value, e2.value);
      if (!out1.supported) return out1;
      if (!out2.supported) return out2;

      // Only when BOTH worlds satisfy the redact guard is the exposed field assumed low-equivalent.
      // Leaving g1 and g2 unconstrained relative to each other ensures secret-dependent guards surface as E352.
      const f1 = w1.value.fields.get(clause.field);
      const f2 = w2.value.fields.get(clause.field);
      if (f1 !== undefined && f2 !== undefined) {
        const feq = smtTermEquals(f1, f2);
        if (!feq.supported) return feq;
        ctx.assertions.push(`(assert ${smtImplies(smtAnd([g1.value.expr, g2.value.expr]), feq.value)})`);
      }

      leftOutputs.set(clause.wireName, out1.value);
      rightOutputs.set(clause.wireName, out2.value);
      const oeq = smtTermEquals(out1.value, out2.value);
      if (!oeq.supported) return oeq;
      outputDiffs.push(smtNot(oeq.value));
      continue;
    }

    // `compute` clause
    const compExpr = expandNestedViewCalls(clause.expr, area, program);
    const c1 = lowerIrExprToSmt(compExpr, env1, ctx);
    if (!c1.supported) return c1;
    const c2 = lowerIrExprToSmt(compExpr, env2, ctx);
    if (!c2.supported) return c2;
    leftOutputs.set(clause.wireName, c1.value);
    rightOutputs.set(clause.wireName, c2.value);
    const oeq = smtTermEquals(c1.value, c2.value);
    if (!oeq.supported) return oeq;
    outputDiffs.push(smtNot(oeq.value));
  }

  const diffFormula = outputDiffs.length > 0 ? smtOr(outputDiffs) : 'false';
  return {
    supported: true,
    value: {
      viewName: view.name,
      smtLib2: buildSmtScript(ctx, [diffFormula]),
      leftSource: w1.value,
      rightSource: w2.value,
      paramTerms,
      leftOutputs,
      rightOutputs,
      guardedDeclassifies,
    },
  };
}

function interpretView2SafetyRaw(
  encoded: EncodedView2SafetySmt,
  view: IrView,
  area: AreaEnv,
  program: ProgramEnv,
  backendId: string,
  raw: SmtRawResult,
): View2SafetySmtResult {
  const file = fileForSpan(area, view.span);
  if (raw.status === 'sat') {
    const model = raw.modelText !== undefined ? parseSmtModelValues(raw.modelText) : new Map();
    const leftSource = decodeSmtTerm(encoded.leftSource, model);
    const rightSource = decodeSmtTerm(encoded.rightSource, model);
    const params: Record<string, CanonValue> = {};
    let paramsOk = true;
    for (const [k, term] of encoded.paramTerms) {
      const v = decodeSmtTerm(term, model);
      if (v === null) { paramsOk = false; break; }
      params[k] = v;
    }
    if (leftSource === null || rightSource === null || !paramsOk) {
      return {
        verdict: makeUnknownVerdict(backendId, 'budget_exhausted', {
          detail: `SMT solver found 2-safety counterexample for view "${view.name}", but model decoding failed.`,
        }),
        diagnostics: [],
      };
    }
    const replayed = verifyViewCounterexampleInCore(encoded, view, leftSource, rightSource, params, area, program);
    if (!replayed.ok) {
      return { verdict: makeUnknownVerdict(backendId, 'budget_exhausted', { detail: replayed.reason }), diagnostics: [] };
    }
    const diag = makeDiagnostic(
      'E352',
      file,
      view.span,
      `View "${view.name}" violates 2-safety non-interference: two low-equivalent worlds produce distinct projected outputs.`,
      { area: area.areaName },
    );
    const witness = makeWitnessVerdict(backendId, { kind: 'ir_binding', bindings: { w1: leftSource, w2: rightSource, ...params }, diagnostics: [diag] });
    return { verdict: witness, diagnostics: [diag], counterexample: { leftSource, rightSource, params } };
  }
  const verdict = smtNonSatResultToVerdict(backendId, raw, { unsatDetail: `View "${view.name}" satisfies 2-safety non-interference (SMT UNSAT).` });
  const diagnostics: Diagnostic[] = [];
  if (verdict.kind === 'unknown' && verdict.diagnosticCode !== undefined) {
    diagnostics.push(
      makeDiagnostic(
        verdict.diagnosticCode,
        file,
        view.span,
        `Verification backend "${backendId}" returned ${verdict.reason} while checking 2-safety non-interference of view "${view.name}".`,
        { area: area.areaName },
      ),
    );
  }
  return { verdict, diagnostics };
}

/** Verifies 2-safety non-interference (`E352`) for `view` using `executor` (async). */
export async function verifyView2SafetyWithSmt(params: {
  readonly view: IrView;
  readonly area: AreaEnv;
  readonly program: ProgramEnv;
  readonly executor: SmtSolverExecutor;
  readonly timeoutMs?: number;
  readonly maxInlineDepth?: number;
  readonly backendId?: string;
}): Promise<View2SafetySmtResult> {
  const backendId = params.backendId ?? params.executor.id;
  const encoded = encodeView2SafetySmt(params.view, params.area, params.program, params.maxInlineDepth);
  if (!encoded.supported) return { verdict: makeUnknownVerdict(backendId, 'unsupported_fragment', { detail: encoded.reason }), diagnostics: [] };
  const raw = await params.executor.solve(encoded.value.smtLib2, params.timeoutMs ?? DEFAULT_Z3_TIMEOUT_MS);
  return interpretView2SafetyRaw(encoded.value, params.view, params.area, params.program, backendId, raw);
}
