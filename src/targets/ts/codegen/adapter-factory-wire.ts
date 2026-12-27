/**
 * Type-directed recursive wire <-> domain enum bijection translator emitter for
 * generated TypeScript `SpecAdapter` factories (`<area>.adapter.canon.ts`).
 *
 * Consumes Core's `typeHasRenamedWireEnum` (`src/core/ir/adapter-enum-plan.ts`).
 * Emits zero literal `as unknown as` casts (enforced by `tests/polish2.test.ts`).
 */

import { typeHasRenamedWireEnum } from '../../../core/ir/adapter-enum-plan.ts';
import { needsBoxedOption } from '../../../core/ir/canonical.ts';
import { unwrapType, type SemType } from '../../../core/types.ts';
import type { AdapterAreaPlan } from './adapter-factory-emit.ts';
import { tsObjPropKey, tsPropAccess } from './app-rewrite.ts';
import { sanitizeIdent, typeKey } from './names.ts';

export type WireDir = 'toWire' | 'toDomain';

export interface AdapterWireTranslatorCtx {
  readonly plan: AdapterAreaPlan;
  readonly enumKeyByTypeKey: ReadonlyMap<string, string>;
  readonly helperLines: string[];
  readonly emittedHelpers: Set<string>;
}

export function createAdapterWireTranslatorCtx(plan: AdapterAreaPlan): AdapterWireTranslatorCtx {
  const enumKeyByTypeKey = new Map<string, string>();
  for (const ec of plan.enumCodecs) {
    if (ec.renamed) enumKeyByTypeKey.set(ec.key, ec.tsName);
  }
  return { plan, enumKeyByTypeKey, helperLines: [], emittedHelpers: new Set() };
}

function makeTempName(dir: WireDir, kind: string): string {
  return dir === 'toWire' ? `_w_${kind}` : `_d_${kind}`;
}

function emitNamedHelperIfNeeded(
  key: string,
  dir: WireDir,
  u: Extract<SemType, { kind: 'record' | 'union' }>,
  wCtx: AdapterWireTranslatorCtx,
  seen: Set<string>,
): string {
  const rawName = wCtx.plan.tsNameByKey.get(key) ?? sanitizeIdent(u.name ?? 'Anon');
  const fnName = `_tr_${dir === 'toWire' ? 'w' : 'd'}_${rawName}`;
  if (wCtx.emittedHelpers.has(fnName)) return fnName;
  wCtx.emittedHelpers.add(fnName);
  // Reserve spot in helperLines before recursing so mutually recursive types terminate cleanly.
  const idx = wCtx.helperLines.length;
  wCtx.helperLines.push('');
  const nextSeen = new Set(seen);
  nextSeen.add(key);
  const body = buildInlineTranslator('_v', u, dir, wCtx, nextSeen);
  wCtx.helperLines[idx] = `function ${fnName}<T>(_v: T): T { return (${body}) as T; }`;
  return fnName;
}

function buildRecordTranslator(
  expr: string,
  u: Extract<SemType, { kind: 'record' }>,
  dir: WireDir,
  wCtx: AdapterWireTranslatorCtx,
  seen: Set<string>,
): string {
  const propUpdates: string[] = [];
  for (const [fn, ft] of u.fields) {
    if (u.restField !== undefined && fn === u.restField.name) continue;
    if (!typeHasRenamedWireEnum(ft, wCtx.plan.meta)) continue;
    const conv = buildAdapterWireValueExpr(tsPropAccess('_rec', fn), ft, dir, wCtx, seen);
    propUpdates.push(`${tsObjPropKey(fn)}: ${conv}`);
  }
  const rest = u.restField;
  if (rest !== undefined && (typeHasRenamedWireEnum(rest.keyType, wCtx.plan.meta) || typeHasRenamedWireEnum(rest.valueType, wCtx.plan.meta))) {
    const kExpr = buildAdapterWireValueExpr('_rk', rest.keyType, dir, wCtx, seen);
    const vExpr = buildAdapterWireValueExpr('_rv', rest.valueType, dir, wCtx, seen);
    propUpdates.push(
      `${tsObjPropKey(rest.name)}: ((_rm: any) => _rm instanceof Map ? new Map([..._rm.entries()].map(([_rk, _rv]) => [${kExpr}, ${vExpr}] as const)) : _rm.map(([_rk, _rv]) => [${kExpr}, ${vExpr}] as const))(${tsPropAccess('_rec', rest.name)})`,
    );
  }
  if (propUpdates.length === 0) return expr;
  return `((_rec: any) => ({ ..._rec, ${propUpdates.join(', ')} }))(${expr})`;
}

function buildUnionTranslator(
  expr: string,
  u: Extract<SemType, { kind: 'union' }>,
  dir: WireDir,
  wCtx: AdapterWireTranslatorCtx,
  seen: Set<string>,
): string {
  const cases: string[] = [];
  for (const [vn, argTs] of u.variants) {
    const namedFields = u.namedVariants?.get(vn);
    if (namedFields !== undefined) {
      const updates: string[] = [];
      for (const nf of namedFields) {
        if (!typeHasRenamedWireEnum(nf.type, wCtx.plan.meta)) continue;
        updates.push(`${tsObjPropKey(nf.name)}: ${buildAdapterWireValueExpr(tsPropAccess('_u', nf.name), nf.type, dir, wCtx, seen)}`);
      }
      if (updates.length > 0) {
        cases.push(`if (_u.kind === ${JSON.stringify(vn)}) return { ..._u, ${updates.join(', ')} };`);
      }
    } else if (argTs.some(at => typeHasRenamedWireEnum(at, wCtx.plan.meta))) {
      const argExprs = argTs.map((at, i) => buildAdapterWireValueExpr(`_u.args[${i}]`, at, dir, wCtx, seen));
      cases.push(`if (_u.kind === ${JSON.stringify(vn)}) return { ..._u, args: [${argExprs.join(', ')}] as const };`);
    }
  }
  if (cases.length === 0) return expr;
  return `((_u: any) => { ${cases.join(' ')} return _u; })(${expr})`;
}

function buildInlineTranslator(
  expr: string,
  t: SemType,
  dir: WireDir,
  wCtx: AdapterWireTranslatorCtx,
  seen: Set<string>,
): string {
  if (t.kind === 'refined_alias') return buildAdapterWireValueExpr(expr, t.base, dir, wCtx, seen);
  const u = unwrapType(t);
  switch (u.kind) {
    case 'enum':
    case 'subset':
    case 'lattice': {
      const codecKey = wCtx.enumKeyByTypeKey.get(typeKey(u.area, u.name));
      if (codecKey === undefined) return expr;
      const tbl = `${wCtx.plan.pascal}WireCodec.${codecKey}.${dir}`;
      return `((_ev: any) => typeof _ev === "string" ? (${tbl}[_ev] ?? _ev) : _ev)(${expr})`;
    }
    case 'option': {
      const inner = buildAdapterWireValueExpr('_ov', u.elem, dir, wCtx, seen);
      if (needsBoxedOption(u.elem)) {
        return `((_o: any) => _o !== null && typeof _o === "object" && "tag" in _o ? (_o.tag === "some" ? { tag: "some" as const, value: ${buildAdapterWireValueExpr('_o.value', u.elem, dir, wCtx, seen)} } : _o) : _o)(${expr})`;
      }
      return `((_o: any) => _o === null || _o === undefined ? _o : (typeof _o === "object" && "tag" in _o ? (_o.tag === "some" ? { tag: "some" as const, value: ${buildAdapterWireValueExpr('_o.value', u.elem, dir, wCtx, seen)} } : _o) : ((_ov: any) => ${inner})(_o)))(${expr})`;
    }
    case 'result': {
      const okNeed = typeHasRenamedWireEnum(u.ok, wCtx.plan.meta);
      const errNeed = typeHasRenamedWireEnum(u.err, wCtx.plan.meta);
      const okExpr = okNeed ? buildAdapterWireValueExpr('_r.value', u.ok, dir, wCtx, seen) : '_r.value';
      const errExpr = errNeed ? buildAdapterWireValueExpr('_r.value', u.err, dir, wCtx, seen) : '_r.value';
      return `((_r: any) => _r.ok ? { ok: true as const, value: ${okExpr} } : { ok: false as const, value: ${errExpr} })(${expr})`;
    }
    case 'list': {
      const el = buildAdapterWireValueExpr('_el', u.elem, dir, wCtx, seen);
      return `((_ls: any) => _ls.map((_el: any) => ${el}))(${expr})`;
    }
    case 'set': {
      const el = buildAdapterWireValueExpr('_el', u.elem, dir, wCtx, seen);
      return `((_st: any) => _st instanceof Set ? new Set([..._st].map((_el: any) => ${el})) : _st.map((_el: any) => ${el}))(${expr})`;
    }
    case 'map': {
      const kExpr = buildAdapterWireValueExpr('_mk', u.key, dir, wCtx, seen);
      const vExpr = buildAdapterWireValueExpr('_mv', u.value, dir, wCtx, seen);
      return `((_mp: any) => _mp instanceof Map ? new Map([..._mp.entries()].map(([_mk, _mv]: any) => [${kExpr}, ${vExpr}] as const)) : _mp.map(([_mk, _mv]: any) => [${kExpr}, ${vExpr}] as const))(${expr})`;
    }
    case 'tuple':
      return `((_tp: any) => [${u.elems.map((et, i) => buildAdapterWireValueExpr(`_tp[${i}]`, et, dir, wCtx, seen)).join(', ')}] as const)(${expr})`;
    case 'interval':
      return `((_iv: any) => ({ start: ${buildAdapterWireValueExpr('_iv.start', u.elem, dir, wCtx, seen)}, end: ${buildAdapterWireValueExpr('_iv.end', u.elem, dir, wCtx, seen)} }))(${expr})`;
    case 'record':
      return buildRecordTranslator(expr, u, dir, wCtx, seen);
    case 'union':
      return buildUnionTranslator(expr, u, dir, wCtx, seen);
    default:
      return expr;
  }
}

/** Returns a TypeScript expression translating `expr` of type `t` between domain and wire enums. */
export function buildAdapterWireValueExpr(
  expr: string,
  t: SemType,
  dir: WireDir,
  wCtx: AdapterWireTranslatorCtx,
  seen: Set<string> = new Set(),
): string {
  if (!typeHasRenamedWireEnum(t, wCtx.plan.meta)) return expr;
  const u = unwrapType(t);
  if ((u.kind === 'record' && u.area !== undefined && u.name !== undefined) || u.kind === 'union') {
    const key = typeKey(u.area!, u.name!);
    if (seen.has(key)) {
      const fnName = emitNamedHelperIfNeeded(key, dir, u, wCtx, seen);
      return `${fnName}(${expr})`;
    }
    const nextSeen = new Set(seen);
    nextSeen.add(key);
    return buildInlineTranslator(expr, u, dir, wCtx, nextSeen);
  }
  return buildInlineTranslator(expr, t, dir, wCtx, seen);
}

/** Returns `true` when any entity field or state field in `plan` contains a renamed wire enum. */
export function planStateHasRenamedWireEnum(plan: AdapterAreaPlan): boolean {
  for (const e of plan.entities) {
    if (e.allFields.some(f => typeHasRenamedWireEnum(f.type, plan.meta))) return true;
  }
  return (
    plan.physicalStateFields.some(sf => typeHasRenamedWireEnum(sf.type, plan.meta)) ||
    plan.ghostStateFields.some(gf => typeHasRenamedWireEnum(gf.type, plan.meta))
  );
}

/** Emits a TS expression converting `{ entities, state, ...rest }` between domain and wire enums. */
export function buildAdapterStateTranslatorExpr(
  stateVar: string,
  dir: WireDir,
  wCtx: AdapterWireTranslatorCtx,
  includeGhostState: boolean,
): string {
  const { plan } = wCtx;
  if (!planStateHasRenamedWireEnum(plan)) return stateVar;
  const entEntries: string[] = [];
  for (const e of plan.entities) {
    const needsConv = e.allFields.some(f => typeHasRenamedWireEnum(f.type, plan.meta));
    const mapExpr = `${stateVar}.entities.${e.name}`;
    if (!needsConv) {
      entEntries.push(`${e.name}: ${mapExpr}`);
      continue;
    }
    const rowUpdates: string[] = [];
    for (const f of e.allFields) {
      if (!typeHasRenamedWireEnum(f.type, plan.meta)) continue;
      rowUpdates.push(`${tsObjPropKey(f.name)}: ${buildAdapterWireValueExpr(tsPropAccess('_row', f.name), f.type, dir, wCtx)}`);
    }
    const tmp = makeTempName(dir, e.name);
    entEntries.push(
      `${e.name}: ((_src) => { const ${tmp} = new Map<EntityHandle<${JSON.stringify(e.name)}>, ${e.pascal}OracleRow>(); for (const [_h, _row] of _src) ${tmp}.set(_h, { ..._row, ${rowUpdates.join(', ')} }); return ${tmp}; })(${mapExpr})`,
    );
  }
  const stFields = includeGhostState ? [...plan.physicalStateFields, ...plan.ghostStateFields] : plan.physicalStateFields;
  const stUpdates: string[] = [];
  for (const sf of stFields) {
    if (!typeHasRenamedWireEnum(sf.type, plan.meta)) continue;
    stUpdates.push(`${tsObjPropKey(sf.name)}: ${buildAdapterWireValueExpr(tsPropAccess(`${stateVar}.state`, sf.name), sf.type, dir, wCtx)}`);
  }
  const stExpr = stUpdates.length > 0 ? `{ ...${stateVar}.state, ${stUpdates.join(', ')} }` : `${stateVar}.state`;
  return `{ ...${stateVar}, entities: { ${entEntries.join(', ')} }, state: ${stExpr} }`;
}
