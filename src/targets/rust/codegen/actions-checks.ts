/**
 * Post-state action verification helpers for Rust Edition 2024:
 * - Entity `bound N` enforcement (#10)
 * - Post-state `key` and single-/multi-field `unique` checks
 * - Post-state dangling entity handle checks (#11)
 * - `next_seq(state.<field>)` collector (#1) & created-entity collector (#12)
 */

import { collectAreaHandleDecls } from '../../../core/ir/canonical.ts';
import { typeKey } from '../../../core/ir/name-tables.ts';
import type { IrAction, IrEffect, IrExpr, IrPreEffect, IrStateField } from '../../../core/ir/types.ts';
import { unwrapType, type SemType } from '../../../core/types.ts';
import { rsCodecStem, rsSnakeName, type RsCompileContext } from './context.ts';
import { typeSupportsOrd } from './types-state.ts';

function visitExprForNextSeq(expr: IrExpr | undefined, out: Set<string>): void {
  if (!expr) return;
  if ((expr.kind === 'builtin' && expr.name === 'next_seq') || (expr.kind === 'call' && expr.target.kind === 'builtin' && expr.target.name === 'next_seq')) {
    const a0 = expr.args[0];
    if (a0 && a0.kind === 'state_field') out.add(a0.field);
  }
  switch (expr.kind) {
    case 'paren': visitExprForNextSeq(expr.inner, out); break;
    case 'labeled': visitExprForNextSeq(expr.expr, out); break;
    case 'unary': visitExprForNextSeq(expr.operand, out); break;
    case 'binary': visitExprForNextSeq(expr.left, out); visitExprForNextSeq(expr.right, out); break;
    case 'if': visitExprForNextSeq(expr.cond, out); visitExprForNextSeq(expr.thenExpr, out); visitExprForNextSeq(expr.elseExpr, out); break;
    case 'let': visitExprForNextSeq(expr.value, out); visitExprForNextSeq(expr.body, out); break;
    case 'field': visitExprForNextSeq(expr.target, out); break;
    case 'tuple_proj': visitExprForNextSeq(expr.target, out); break;
    case 'tuple_lit': case 'list_lit': case 'set_lit': for (const e of expr.elements) visitExprForNextSeq(e, out); break;
    case 'record_lit': for (const f of expr.fields) visitExprForNextSeq(f.value, out); break;
    case 'record_update': visitExprForNextSeq(expr.target, out); for (const f of expr.fields) visitExprForNextSeq(f.value, out); break;
    case 'map_of':
      for (const en of expr.entries) { visitExprForNextSeq(en.key, out); visitExprForNextSeq(en.value, out); }
      if (expr.comp) { visitExprForNextSeq(expr.comp.iter, out); visitExprForNextSeq(expr.comp.key, out); visitExprForNextSeq(expr.comp.value, out); visitExprForNextSeq(expr.comp.where, out); }
      break;
    case 'match': visitExprForNextSeq(expr.scrutinee, out); for (const a of expr.arms) visitExprForNextSeq(a.expr, out); break;
    case 'builtin': case 'call': for (const a of expr.args) visitExprForNextSeq(a, out); break;
    case 'quantified': visitExprForNextSeq(expr.iter, out); visitExprForNextSeq(expr.body, out); break;
    case 'list_comp': case 'set_comp': visitExprForNextSeq(expr.iter, out); visitExprForNextSeq(expr.expr, out); visitExprForNextSeq(expr.where, out); break;
    case 'combinator': visitExprForNextSeq(expr.list, out); visitExprForNextSeq(expr.init, out); visitExprForNextSeq(expr.body, out); break;
    case 'join_over': visitExprForNextSeq(expr.iter, out); visitExprForNextSeq(expr.body, out); break;
    case 'closure': visitExprForNextSeq(expr.roots, out); visitExprForNextSeq(expr.step, out); break;
    case 'terminal': visitExprForNextSeq(expr.start, out); visitExprForNextSeq(expr.step, out); break;
    default: break;
  }
}

function visitEffectsForNextSeq(effects: readonly IrEffect[], out: Set<string>): void {
  for (const eff of effects) {
    if (eff.kind === 'assign_state' || eff.kind === 'assign_entity') visitExprForNextSeq(eff.value, out);
    else if (eff.kind === 'if') { visitExprForNextSeq(eff.condition, out); visitEffectsForNextSeq(eff.thenEffects, out); if (eff.elseEffects) visitEffectsForNextSeq(eff.elseEffects, out); }
    else if (eff.kind === 'block') { for (const b of eff.bindings) visitExprForNextSeq(b.value, out); visitEffectsForNextSeq(eff.effects, out); }
    else if (eff.kind === 'for_each') { visitExprForNextSeq(eff.where, out); visitEffectsForNextSeq(eff.effects, out); }
    else if (eff.kind === 'for_each_in') { visitExprForNextSeq(eff.iter, out); visitEffectsForNextSeq(eff.effects, out); }
    else if (eff.kind === 'ghost_block') visitEffectsForNextSeq(eff.effects, out);
  }
}

/** Collects all `state.<field>` names targeted by `next_seq(...)` in an action. */
export function collectNextSeqFields(act: IrAction): ReadonlySet<string> {
  const out = new Set<string>();
  for (const pe of act.preEffects) {
    if (pe.kind === 'let_expr') visitExprForNextSeq(pe.value, out);
    else if (pe.kind === 'create') { visitExprForNextSeq(pe.when, out); for (const f of pe.fields) visitExprForNextSeq(f.value, out); }
    else if (pe.kind === 'create_each') { visitExprForNextSeq(pe.iter, out); for (const f of pe.fields) visitExprForNextSeq(f.value, out); }
    else if (pe.kind === 'refuse') { visitExprForNextSeq(pe.condition, out); visitExprForNextSeq(pe.errorExpr, out); }
    else if (pe.kind === 'choose') { if (pe.domain.kind === 'in') visitExprForNextSeq(pe.domain.iter, out); visitExprForNextSeq(pe.where, out); }
  }
  visitEffectsForNextSeq(act.effects, out);
  visitExprForNextSeq(act.returnExpr, out);
  return out;
}

/** Collects entity keys created via `create` or `create_each` in an action's pre-effects. */
export function collectCreatedEntityKeys(preEffects: readonly IrPreEffect[], ctx: RsCompileContext): ReadonlySet<string> {
  const out = new Set<string>();
  for (const pe of preEffects) {
    if (pe.kind === 'create') {
      out.add(typeKey(pe.entityArea, pe.entityName));
    } else if (pe.kind === 'create_each') {
      const eu = unwrapType(pe.entityType);
      const area = eu.kind === 'entity' ? eu.area : ctx.areaName;
      out.add(typeKey(area, pe.entityName));
    }
  }
  return out;
}

/** Emits entity `bound N` post-state checks returning `StepOutcome::Disabled` when exceeded. */
export function emitPostStateBoundChecks(
  lines: string[],
  entityEntries: readonly [string, { readonly field: string; readonly rowType: string }][],
  ctx: RsCompileContext,
  pad: string,
): void {
  const { localEntities } = collectAreaHandleDecls(ctx.area);
  const boundByKey = new Map<string, number>();
  for (const e of localEntities) {
    if (typeof e.bound === 'number' && Number.isFinite(e.bound)) boundByKey.set(typeKey(e.area, e.name), e.bound);
  }
  for (const [entKey, entInfo] of entityEntries) {
    const bound = boundByKey.get(entKey);
    if (bound !== undefined) {
      lines.push(`${pad}if _next.${entInfo.field}.len() > ${bound} { return StepOutcome::Disabled; }`);
    }
  }
}

/** Emits entity `key` and single-/multi-field `unique` post-state checks. */
export function emitPostStateUniqueChecks(
  lines: string[],
  entityEntries: readonly [string, { readonly field: string; readonly rowType: string }][],
  ctx: RsCompileContext,
  pad: string,
): void {
  for (const [entKey, entInfo] of entityEntries) {
    const rawTy = ctx.entityTypes?.get(entKey);
    const u = rawTy ? unwrapType(rawTy) : undefined;
    if (!u || u.kind !== 'entity') continue;
    const checks: (readonly string[])[] = [];
    if (u.keyField !== undefined) checks.push([u.keyField]);
    const idxList = (u as { readonly indexes?: readonly { readonly fields?: readonly string[]; readonly unique?: boolean; readonly kind?: string }[] }).indexes ?? [];
    for (const idx of idxList) {
      if ((idx.unique === true || idx.kind === 'unique') && idx.fields && idx.fields.length > 0) {
        checks.push(idx.fields);
      }
    }
    for (const fields of checks) {
      const canOrd = fields.every(f => {
        const ft = u.fields.get(f)?.type;
        return ft !== undefined && typeSupportsOrd(ft);
      });
      const expr =
        fields.length === 1
          ? `_row.${rsSnakeName(fields[0]!)}.clone()`
          : `(${fields.map(f => `_row.${rsSnakeName(f)}.clone()`).join(', ')})`;
      if (canOrd) {
        lines.push(`${pad}{ let mut _uk = BTreeSet::new(); for _row in _next.${entInfo.field}.values() { if !_uk.insert(${expr}) { return StepOutcome::Disabled; } } }`);
      } else {
        lines.push(`${pad}{ let mut _uk = Vec::new(); for _row in _next.${entInfo.field}.values() { let _kv = ${expr}; if _uk.contains(&_kv) { return StepOutcome::Disabled; } _uk.push(_kv); } }`);
      }
    }
  }
}

function emitDanglingCheckForExpr(
  lines: string[],
  valExpr: string,
  t: SemType,
  ctx: RsCompileContext,
  pad: string,
  depth = 0,
  visited = new Set<string>(),
): void {
  if (depth > 8) return;
  const u = unwrapType(t);
  switch (u.kind) {
    case 'entity': {
      const tbl = ctx.entityTables?.get(typeKey(u.area, u.name));
      if (tbl) {
        lines.push(`${pad}if !_next.${tbl.field}.contains_key(${valExpr}) { return StepOutcome::Disabled; }`);
      }
      return;
    }
    case 'option':
      lines.push(`${pad}if let Some(_dh_${depth}) = ${valExpr} {`);
      emitDanglingCheckForExpr(lines, `_dh_${depth}`, u.elem, ctx, `${pad}    `, depth + 1, visited);
      lines.push(`${pad}}`);
      return;
    case 'list':
    case 'set':
      if (!typeContainsEntity(u.elem)) return;
      lines.push(`${pad}for _dh_${depth} in (${valExpr}).iter() {`);
      emitDanglingCheckForExpr(lines, `_dh_${depth}`, u.elem, ctx, `${pad}    `, depth + 1, visited);
      lines.push(`${pad}}`);
      return;
    case 'map':
      if (!typeContainsEntity(u.key) && !typeContainsEntity(u.value)) return;
      lines.push(`${pad}for (_dk_${depth}, _dv_${depth}) in (${valExpr}).iter() {`);
      if (typeContainsEntity(u.key)) emitDanglingCheckForExpr(lines, `_dk_${depth}`, u.key, ctx, `${pad}    `, depth + 1, visited);
      if (typeContainsEntity(u.value)) emitDanglingCheckForExpr(lines, `_dv_${depth}`, u.value, ctx, `${pad}    `, depth + 1, visited);
      lines.push(`${pad}}`);
      return;
    case 'tuple':
      u.elems.forEach((el, i) => {
        if (typeContainsEntity(el)) emitDanglingCheckForExpr(lines, `&(${valExpr}).${i}`, el, ctx, pad, depth + 1, visited);
      });
      return;
    case 'result':
      if (!typeContainsEntity(u.ok) && !typeContainsEntity(u.err)) return;
      lines.push(`${pad}match ${valExpr} {`);
      if (typeContainsEntity(u.ok)) {
        lines.push(`${pad}    Ok(_do_${depth}) => {`);
        emitDanglingCheckForExpr(lines, `_do_${depth}`, u.ok, ctx, `${pad}        `, depth + 2, visited);
        lines.push(`${pad}    }`);
      } else {
        lines.push(`${pad}    Ok(_) => {}`);
      }
      if (typeContainsEntity(u.err)) {
        lines.push(`${pad}    Err(_de_${depth}) => {`);
        emitDanglingCheckForExpr(lines, `_de_${depth}`, u.err, ctx, `${pad}        `, depth + 2, visited);
        lines.push(`${pad}    }`);
      } else {
        lines.push(`${pad}    Err(_) => {}`);
      }
      lines.push(`${pad}}`);
      return;
    case 'record': {
      const k = u.name && u.area ? typeKey(u.area, u.name) : undefined;
      if (k && visited.has(k)) return;
      if (k) visited.add(k);
      for (const [fname, ftype] of u.fields) {
        if (typeContainsEntity(ftype)) emitDanglingCheckForExpr(lines, `&(${valExpr}).${rsSnakeName(fname)}`, ftype, ctx, pad, depth + 1, visited);
      }
      if (k) visited.delete(k);
      return;
    }
    default:
      return;
  }
}

function typeContainsEntity(t: SemType, seen = new Set<string>()): boolean {
  const u = unwrapType(t);
  switch (u.kind) {
    case 'entity': return true;
    case 'option': case 'list': case 'set': return typeContainsEntity(u.elem, seen);
    case 'map': return typeContainsEntity(u.key, seen) || typeContainsEntity(u.value, seen);
    case 'tuple': return u.elems.some(e => typeContainsEntity(e, seen));
    case 'result': return typeContainsEntity(u.ok, seen) || typeContainsEntity(u.err, seen);
    case 'record': {
      const k = u.name && u.area ? typeKey(u.area, u.name) : undefined;
      if (k && seen.has(k)) return false;
      if (k) seen.add(k);
      for (const ft of u.fields.values()) if (typeContainsEntity(ft, seen)) return true;
      return false;
    }
    default: return false;
  }
}

/** Emits post-state dangling entity handle checks across state fields and surviving entity rows. */
export function emitPostStateDanglingChecks(
  lines: string[],
  stateFields: readonly IrStateField[],
  entityEntries: readonly [string, { readonly field: string; readonly rowType: string }][],
  ctx: RsCompileContext,
  pad: string,
): void {
  if (entityEntries.length === 0) return;
  for (const sf of stateFields) {
    if (!typeContainsEntity(sf.type)) continue;
    emitDanglingCheckForExpr(lines, `&_next.${rsSnakeName(sf.name)}`, sf.type, ctx, pad);
  }
  for (const [entKey, entInfo] of entityEntries) {
    const rawTy = ctx.entityTypes?.get(entKey);
    const u = rawTy ? unwrapType(rawTy) : undefined;
    if (!u || u.kind !== 'entity') continue;
    const entFields = [...u.fields.entries()].filter(([, fi]) => !(ctx.stripGhost && fi.isGhost) && typeContainsEntity(fi.type));
    if (entFields.length === 0) continue;
    lines.push(`${pad}for _drow in _next.${entInfo.field}.values() {`);
    for (const [fname, fi] of entFields) {
      emitDanglingCheckForExpr(lines, `&_drow.${rsSnakeName(fname)}`, fi.type, ctx, `${pad}    `);
    }
    lines.push(`${pad}}`);
  }
}

/** Builds a boolean refinement predicate expression for an action parameter in `can_run_*`. */
export function emitParamRefinementCheck(pType: SemType, pRustName: string, ctx: RsCompileContext): string | undefined {
  if (pType.kind === 'refined_alias') {
    return `wf_${rsCodecStem(ctx, pType.area, pType.name)}(&${pRustName}).is_ok()`;
  }
  const u = unwrapType(pType);
  if (u.kind === 'refined' && u.base === 'int') {
    const parts: string[] = [];
    if (Number.isFinite(u.min)) parts.push(`(${pRustName} >= ${u.min}${ctx.intType})`);
    if (Number.isFinite(u.max)) parts.push(`(${pRustName} <= ${u.max}${ctx.intType})`);
    return parts.length > 0 ? parts.join(' && ') : undefined;
  }
  if (u.kind === 'refined' && u.base === 'string') {
    const parts: string[] = [];
    if (Number.isFinite(u.min)) parts.push(`(${pRustName}.chars().count() >= ${u.min})`);
    if (Number.isFinite(u.max)) parts.push(`(${pRustName}.chars().count() <= ${u.max})`);
    return parts.length > 0 ? parts.join(' && ') : undefined;
  }
  return undefined;
}
