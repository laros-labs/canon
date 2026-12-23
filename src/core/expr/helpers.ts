import type { Expr, Pattern, QualifiedName } from '../ast.ts';
import type { DiagnosticCode, Span } from '../diagnostics.ts';
import { checkAreaImportAllowed, ctorType, resolveConstructor, resolveNamedTypeRef } from '../env.ts';
import { matchesAlphabet } from '../string-formats.ts';
import { lub, unwrapType, type SemType } from '../types.ts';
export { matchesAlphabet };
import { decimalLiteralPrecision } from '../checker/decimal-check.ts';
import { containsTypeParam } from '../resolver/generics.ts';
import type { CheckContext } from './context.ts';
import { diag, type SynthOps } from './context.ts';

/** Verifies exact argument count for a built-in call, synthesizing arguments and emitting `E205` on mismatch. */
export function requireBuiltinArity(
  name: string,
  args: readonly Expr[],
  expected: number,
  span: Span,
  ctx: CheckContext,
  ops: SynthOps,
): boolean {
  if (args.length !== expected) {
    diag(ctx, 'E205', span, `"${name}" expects ${expected} argument(s), got ${args.length}.`);
    for (const a of args) ops.synthExpr(a, ctx);
    return false;
  }
  return true;
}

export function isEmptyOrAmbiguousExpr(expr: Expr, ctx: CheckContext): boolean {
  if (expr.kind === 'paren') return isEmptyOrAmbiguousExpr(expr.inner, ctx);
  if (expr.kind === 'none') return true;
  if (expr.kind === 'set_lit' && expr.elements.length === 0) return true;
  if (expr.kind === 'list_lit' && expr.elements.length === 0) return true;
  if (expr.kind === 'tuple_lit') return expr.elements.some(el => isEmptyOrAmbiguousExpr(el, ctx));
  if (expr.kind === 'builtin' && expr.name === 'map_empty') return true;
  if (expr.kind === 'map_of' && expr.comp === undefined && expr.entries.length === 0) return true;
  if (expr.kind === 'ref' && (expr.name.segments.length > 1 || !ctx.locals.has(expr.name.segments[0]!.name))) {
    const ctor = resolveConstructor(ctx.area, ctx.program, expr.name);
    if (ctor.ambiguous === true) return true;
    if (ctor.entry?.kind === 'union_variant') {
      const td = ctx.program.areas.get(ctor.entry.area)?.types.get(ctor.entry.unionName);
      if (td?.typeParams !== undefined && td.typeParams.length > 0) return true;
    }
  }
  return false;
}

export function pathKeyForExpr(expr: Expr): string | null {
  if (expr.kind === 'paren') return pathKeyForExpr(expr.inner);
  if (expr.kind === 'ref' && expr.name.segments.length === 1) {
    return `v:${expr.name.segments[0]!.name}`;
  }
  if (expr.kind === 'field') {
    const inner = pathKeyForExpr(expr.target);
    if (inner !== null) return `${inner}.${expr.field.name}`;
  }
  if (expr.kind === 'state_field') {
    return expr.area !== undefined ? `state.${expr.area.name}.${expr.field.name}` : `state.${expr.field.name}`;
  }
  return null;
}

function synthUnambiguousProbe(expr: Expr, ctx: CheckContext): SemType | null {
  if (expr.kind === 'paren') return synthUnambiguousProbe(expr.inner, ctx);
  if (expr.kind === 'int') return { kind: 'int' };
  if (expr.kind === 'decimal') {
    return { kind: 'decimal', precision: decimalLiteralPrecision(expr.unscaled, expr.scale), scale: expr.scale };
  }
  if (expr.kind === 'unary' && expr.op === '-') {
    let inner = expr.operand;
    while (inner.kind === 'paren') inner = inner.inner;
    if (inner.kind === 'int') return { kind: 'int' };
    if (inner.kind === 'decimal') {
      return { kind: 'decimal', precision: decimalLiteralPrecision(inner.unscaled, inner.scale), scale: inner.scale };
    }
  }
  if (expr.kind === 'string') return { kind: 'string' };
  if (expr.kind === 'bool') return { kind: 'bool' };
  if (expr.kind === 'unit') return { kind: 'unit' };
  if (expr.kind === 'ref') {
    if (expr.name.segments.length === 1 && ctx.locals.has(expr.name.segments[0]!.name)) {
      return ctx.locals.get(expr.name.segments[0]!.name)!;
    }
    const c = resolveConstructor(ctx.area, ctx.program, expr.name);
    return c.entry !== undefined ? ctorType(c.entry) : null;
  }
  if (expr.kind === 'tuple_lit') {
    const elems: SemType[] = [];
    for (const el of expr.elements) {
      const p = synthUnambiguousProbe(el, ctx);
      if (p === null) return null;
      elems.push(p);
    }
    return { kind: 'tuple', elems };
  }
  if (expr.kind === 'record_lit' && expr.typeRef !== undefined && expr.typeArgs === undefined) {
    const t = resolveNamedTypeRef(ctx.area, ctx.program, expr.typeRef, []);
    const u = unwrapType(t);
    if (u.kind === 'error' || containsTypeParam(u)) return null;
    return t;
  }
  if (expr.kind === 'named_variant_lit') {
    const ctor = resolveConstructor(ctx.area, ctx.program, expr.name);
    if (ctor.entry?.kind !== 'union_variant') return null;
    const owner = ctx.program.areas.get(ctor.entry.area);
    const td = owner?.types.get(ctor.entry.unionName);
    if (td === undefined || (td.typeParams !== undefined && td.typeParams.length > 0)) return null;
    return td.semType;
  }
  return null;
}

export function inferCollectionElemFromItems(elements: readonly Expr[], ctx: CheckContext, expectedHint?: SemType): SemType | undefined {
  const hintUnwrapped = expectedHint !== undefined ? unwrapType(expectedHint) : undefined;
  if (hintUnwrapped !== undefined && (hintUnwrapped.kind === 'set' || hintUnwrapped.kind === 'list')) {
    return hintUnwrapped.elem;
  }
  let candidate: SemType | undefined;
  for (const el of elements) {
    if (isEmptyOrAmbiguousExpr(el, ctx)) continue;
    const t = synthUnambiguousProbe(el, ctx);
    if (t !== null && t.kind !== 'error' && t.kind !== 'never') {
      candidate = candidate === undefined ? t : (lub(candidate, t) ?? candidate);
    }
  }
  return candidate;
}

export function tryResolveSubsetOrEnumRef(
  ctx: CheckContext,
  qname: QualifiedName,
): { readonly type?: SemType; readonly errorCode?: DiagnosticCode; readonly error?: string } {
  const segs = qname.segments;
  if (segs.length === 1) {
    if (ctx.locals.has(segs[0]!.name)) return {};
    const t = ctx.area.types.get(segs[0]!.name) ?? ctx.area.importedTypes.get(segs[0]!.name);
    if (t !== undefined && (t.semType.kind === 'subset' || t.semType.kind === 'enum')) {
      return { type: t.semType };
    }
    return {};
  }
  if (segs.length === 2) {
    const areaName = segs[0]!.name;
    const importErr = checkAreaImportAllowed(ctx.area, areaName);
    if (importErr !== null) {
      return { errorCode: 'E504', error: importErr };
    }
    const a = ctx.program.areas.get(areaName);
    const t = a?.types.get(segs[1]!.name);
    if (t !== undefined && (t.semType.kind === 'subset' || t.semType.kind === 'enum')) {
      return { type: t.semType };
    }
  }
  return {};
}

export function shareParentEnum(a: SemType, b: SemType): boolean {
  const ua = unwrapType(a);
  const ub = unwrapType(b);
  const aParent =
    ua.kind === 'enum' ? `${ua.area}::${ua.name}` : ua.kind === 'subset' ? `${ua.parentEnum.area}::${ua.parentEnum.name}` : null;
  const bParent =
    ub.kind === 'enum' ? `${ub.area}::${ub.name}` : ub.kind === 'subset' ? `${ub.parentEnum.area}::${ub.parentEnum.name}` : null;
  return aParent !== null && aParent === bParent;
}

function collectPatternBinders(pat: Pattern, out: Set<string>): void {
  if (pat.kind === 'any_of') {
    if (pat.items[0] !== undefined) collectPatternBinders(pat.items[0], out);
    return;
  }
  switch (pat.kind) {
    case 'paren':
    case 'some':
    case 'ok':
    case 'err':
      collectPatternBinders(pat.inner, out);
      return;
    case 'binder':
      out.add(pat.name.name);
      return;
    case 'record':
      for (const fp of pat.fields) collectPatternBinders(fp.pattern, out);
      return;
    case 'tuple':
      for (const el of pat.elements) collectPatternBinders(el, out);
      return;
    case 'variant':
      for (const a of pat.args) collectPatternBinders(a, out);
      if (pat.namedFields !== undefined) {
        for (const fp of pat.namedFields) collectPatternBinders(fp.pattern, out);
      }
      return;
    default:
      return;
  }
}

export function findFreeOuterLocal(
  expr: Expr,
  outerLocals: ReadonlyMap<string, SemType>,
  shadowed: ReadonlySet<string>,
): { readonly name: string; readonly span: Span } | null {
  switch (expr.kind) {
    case 'ref':
      if (expr.name.segments.length === 1) {
        const name = expr.name.segments[0]!.name;
        if (!shadowed.has(name) && outerLocals.has(name)) {
          return { name, span: expr.span };
        }
      }
      return null;
    case 'paren':
    case 'labeled':
      return findFreeOuterLocal(expr.kind === 'paren' ? expr.inner : expr.expr, outerLocals, shadowed);
    case 'unary':
      return findFreeOuterLocal(expr.operand, outerLocals, shadowed);
    case 'binary':
      return findFreeOuterLocal(expr.left, outerLocals, shadowed) ?? findFreeOuterLocal(expr.right, outerLocals, shadowed);
    case 'field':
    case 'tuple_proj':
      return findFreeOuterLocal(expr.target, outerLocals, shadowed);
    case 'with': {
      const t = findFreeOuterLocal(expr.target, outerLocals, shadowed);
      if (t !== null) return t;
      for (const f of expr.fields) {
        const fh = findFreeOuterLocal(f.value, outerLocals, shadowed);
        if (fh !== null) return fh;
      }
      return null;
    }
    case 'record_lit':
    case 'named_variant_lit':
      for (const f of expr.fields) {
        const fh = findFreeOuterLocal(f.value, outerLocals, shadowed);
        if (fh !== null) return fh;
      }
      return null;
    case 'set_lit':
    case 'list_lit':
    case 'tuple_lit':
      for (const el of expr.elements) {
        const eh = findFreeOuterLocal(el, outerLocals, shadowed);
        if (eh !== null) return eh;
      }
      return null;
    case 'map_of':
      if (expr.comp !== undefined) {
        const ih = findFreeOuterLocal(expr.comp.iter, outerLocals, shadowed);
        if (ih !== null) return ih;
        const innerShadow = new Set(shadowed);
        innerShadow.add(expr.comp.item.name);
        if (expr.comp.where !== undefined) {
          const wh = findFreeOuterLocal(expr.comp.where, outerLocals, innerShadow);
          if (wh !== null) return wh;
        }
        return findFreeOuterLocal(expr.comp.key, outerLocals, innerShadow) ?? findFreeOuterLocal(expr.comp.value, outerLocals, innerShadow);
      }
      for (const e of expr.entries) {
        const kh = findFreeOuterLocal(e.key, outerLocals, shadowed);
        if (kh !== null) return kh;
        const vh = findFreeOuterLocal(e.value, outerLocals, shadowed);
        if (vh !== null) return vh;
      }
      return null;
    case 'set_comp':
    case 'list_comp': {
      const ih = findFreeOuterLocal(expr.iter, outerLocals, shadowed);
      if (ih !== null) return ih;
      const innerShadow = new Set(shadowed);
      innerShadow.add(expr.item.name);
      if (expr.where !== undefined) {
        const wh = findFreeOuterLocal(expr.where, outerLocals, innerShadow);
        if (wh !== null) return wh;
      }
      return findFreeOuterLocal(expr.expr, outerLocals, innerShadow);
    }
    case 'closure': {
      const rh = findFreeOuterLocal(expr.roots, outerLocals, shadowed);
      if (rh !== null) return rh;
      const innerShadow = new Set(shadowed);
      innerShadow.add(expr.item.name);
      return findFreeOuterLocal(expr.step, outerLocals, innerShadow);
    }
    case 'terminal': {
      const sh = findFreeOuterLocal(expr.start, outerLocals, shadowed);
      if (sh !== null) return sh;
      const innerShadow = new Set(shadowed);
      innerShadow.add(expr.item.name);
      return findFreeOuterLocal(expr.step, outerLocals, innerShadow);
    }
    case 'join_over': {
      const ih = findFreeOuterLocal(expr.iter, outerLocals, shadowed);
      if (ih !== null) return ih;
      const innerShadow = new Set(shadowed);
      innerShadow.add(expr.item.name);
      return findFreeOuterLocal(expr.body, outerLocals, innerShadow);
    }
    case 'quantified': {
      const ih = findFreeOuterLocal(expr.iter, outerLocals, shadowed);
      if (ih !== null) return ih;
      const innerShadow = new Set(shadowed);
      innerShadow.add(expr.item.name);
      return findFreeOuterLocal(expr.body, outerLocals, innerShadow);
    }
    case 'if':
      return (
        findFreeOuterLocal(expr.cond, outerLocals, shadowed) ??
        findFreeOuterLocal(expr.thenExpr, outerLocals, shadowed) ??
        findFreeOuterLocal(expr.elseExpr, outerLocals, shadowed)
      );
    case 'let': {
      const vh = findFreeOuterLocal(expr.value, outerLocals, shadowed);
      if (vh !== null) return vh;
      const innerShadow = new Set(shadowed);
      innerShadow.add(expr.name.name);
      return findFreeOuterLocal(expr.body, outerLocals, innerShadow);
    }
    case 'match': {
      const sh = findFreeOuterLocal(expr.scrutinee, outerLocals, shadowed);
      if (sh !== null) return sh;
      for (const arm of expr.arms) {
        const innerShadow = new Set(shadowed);
        collectPatternBinders(arm.pattern, innerShadow);
        const ah = findFreeOuterLocal(arm.expr, outerLocals, innerShadow);
        if (ah !== null) return ah;
      }
      return null;
    }
    case 'builtin':
    case 'call':
      for (const a of expr.args) {
        const ah = findFreeOuterLocal(a, outerLocals, shadowed);
        if (ah !== null) return ah;
      }
      return null;
    default:
      return null;
  }
}
