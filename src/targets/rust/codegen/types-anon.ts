/**
 * Deterministic anonymous record struct collector & emitter for Rust Edition 2024.
 *
 * When Canon rules/grids return inline anonymous record types like
 * `{ members: Bool, ordinal: Bool }`, synthesizes a named `AnonRec_*` struct
 * so `rsType` and `record_lit` emit strongly typed Rust instead of `WireValue`.
 */

import type { IrArea, IrExpr, IrPat, IrRuleBody } from '../../../core/ir/types.ts';
import { unwrapType, type SemType } from '../../../core/types.ts';
import { rsSnakeName, type RsCompileContext } from './context.ts';

export interface AnonRecordDef {
  readonly key: string;
  readonly name: string;
  readonly fields: readonly { readonly name: string; readonly type: SemType }[];
}

function canonicalTypeKey(t: SemType, seen: WeakSet<object> = new WeakSet()): string {
  if (seen.has(t)) return 'rec';
  seen.add(t);
  if (t.kind === 'refined_alias') return `alias:${t.area}.${t.name}`;
  const u = unwrapType(t);
  if (u !== t && seen.has(u)) return 'rec';
  if (u !== t) seen.add(u);
  switch (u.kind) {
    case 'refined':
      return `refined:${u.base}`;
    case 'decimal':
      return `decimal:${u.precision},${u.scale}`;
    case 'atom':
    case 'entity':
    case 'enum':
    case 'subset':
    case 'lattice':
    case 'union':
      return `${u.kind}:${u.area}.${u.name}`;
    case 'option':
    case 'list':
    case 'set':
    case 'interval':
      return `${u.kind}<${canonicalTypeKey(u.elem, seen)}>`;
    case 'map':
      return `map<${canonicalTypeKey(u.key, seen)},${canonicalTypeKey(u.value, seen)}>`;
    case 'result':
      return `result<${canonicalTypeKey(u.ok, seen)},${canonicalTypeKey(u.err, seen)}>`;
    case 'tuple':
      return `tuple(${u.elems.map(el => canonicalTypeKey(el, seen)).join(',')})`;
    case 'record':
      if (u.name && u.area) return `record:${u.area}.${u.name}`;
      return anonRecordKeyWithSeen(u, seen);
    default:
      return u.kind;
  }
}

function anonRecordKeyWithSeen(
  t: Extract<SemType, { readonly kind: 'record' }>,
  seen: WeakSet<object>,
): string {
  const entries = [...t.fields.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, ft]) => `${name}:${canonicalTypeKey(ft, seen)}`);
  const rest = t.restField
    ? `;rest:${canonicalTypeKey(t.restField.keyType, seen)}=>${canonicalTypeKey(t.restField.valueType, seen)}`
    : '';
  return `anon:${entries.join(',')}${rest}`;
}

/** Deterministic key for an anonymous record `SemType` (sorted field names + canonical field types). */
export function anonRecordKey(t: Extract<SemType, { readonly kind: 'record' }>): string {
  return anonRecordKeyWithSeen(t, new WeakSet());
}

/** Deterministic Rust struct name for an anonymous record `SemType`. */
export function anonRecordStructName(t: Extract<SemType, { readonly kind: 'record' }>, ctx?: RsCompileContext): string {
  const key = anonRecordKey(t);
  const existing = ctx?.anonRecords?.get(key);
  if (existing !== undefined) return existing.name;
  const parts = [...t.fields.keys()].sort().map(n => rsSnakeName(n).replace(/^r#/, ''));
  const raw = `AnonRec_${parts.join('_')}`;
  return raw.length <= 64 ? raw : `AnonRec_${fnv1aHex(key)}`;
}

function fnv1aHex(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

function visitType(t: SemType | undefined, out: Map<string, AnonRecordDef>, usedNames: Set<string>, seen: WeakSet<object>): void {
  if (!t) return;
  const u = unwrapType(t);
  if (seen.has(u)) return;
  seen.add(u);
  switch (u.kind) {
    case 'record': {
      for (const ft of u.fields.values()) visitType(ft, out, usedNames, seen);
      if (u.restField) visitType(u.restField.valueType, out, usedNames, seen);
      if (!u.name || !u.area) {
        const key = anonRecordKey(u);
        if (!out.has(key)) {
          const parts = [...u.fields.keys()].sort().map(n => rsSnakeName(n).replace(/^r#/, ''));
          let name = `AnonRec_${parts.join('_')}`;
          if (name.length > 64 || usedNames.has(name)) {
            name = `AnonRec_${fnv1aHex(key)}`;
          }
          let suffix = 1;
          while (usedNames.has(name)) name = `AnonRec_${fnv1aHex(`${key}:${suffix++}`)}`;
          usedNames.add(name);
          const fields = [...u.fields.entries()].map(([fn, ft]) => ({ name: fn, type: ft }));
          out.set(key, { key, name, fields });
        }
      }
      return;
    }
    case 'option':
    case 'list':
    case 'set':
    case 'interval':
      visitType(u.elem, out, usedNames, seen);
      return;
    case 'map':
      visitType(u.key, out, usedNames, seen);
      visitType(u.value, out, usedNames, seen);
      return;
    case 'result':
      visitType(u.ok, out, usedNames, seen);
      visitType(u.err, out, usedNames, seen);
      return;
    case 'tuple':
      for (const el of u.elems) visitType(el, out, usedNames, seen);
      return;
    case 'union':
      for (const args of u.variants.values()) for (const a of args) visitType(a, out, usedNames, seen);
      if (u.namedVariants) for (const fs of u.namedVariants.values()) for (const f of fs) visitType(f.type, out, usedNames, seen);
      return;
    default:
      return;
  }
}

function visitExpr(e: IrExpr | undefined, out: Map<string, AnonRecordDef>, usedNames: Set<string>, seen: WeakSet<object>): void {
  if (!e) return;
  visitType(e.type, out, usedNames, seen);
  if ('inner' in e && e.inner && typeof e.inner === 'object') visitExpr(e.inner as IrExpr, out, usedNames, seen);
  if ('expr' in e && e.expr && typeof e.expr === 'object') visitExpr(e.expr as IrExpr, out, usedNames, seen);
  if ('body' in e && e.body && typeof e.body === 'object') visitExpr(e.body as IrExpr, out, usedNames, seen);
  if ('left' in e && e.left) visitExpr(e.left as IrExpr, out, usedNames, seen);
  if ('right' in e && e.right) visitExpr(e.right as IrExpr, out, usedNames, seen);
  if ('target' in e && e.target && typeof e.target === 'object' && 'kind' in e.target && 'span' in e.target) {
    visitExpr(e.target as IrExpr, out, usedNames, seen);
  }
  if ('cond' in e && e.cond) visitExpr(e.cond as IrExpr, out, usedNames, seen);
  if ('thenExpr' in e && e.thenExpr) visitExpr(e.thenExpr as IrExpr, out, usedNames, seen);
  if ('elseExpr' in e && e.elseExpr) visitExpr(e.elseExpr as IrExpr, out, usedNames, seen);
  if ('fields' in e && Array.isArray(e.fields)) {
    for (const f of e.fields) if (f && typeof f === 'object' && 'value' in f) visitExpr(f.value as IrExpr, out, usedNames, seen);
  }
  if ('elements' in e && Array.isArray(e.elements)) {
    for (const el of e.elements) visitExpr(el as IrExpr, out, usedNames, seen);
  }
  if ('args' in e && Array.isArray(e.args)) {
    for (const el of e.args) visitExpr(el as IrExpr, out, usedNames, seen);
  }
  if ('arms' in e && Array.isArray(e.arms)) {
    for (const arm of e.arms) {
      visitPat(arm.pattern as IrPat, out, usedNames, seen);
      visitExpr(arm.expr as IrExpr, out, usedNames, seen);
    }
  }
}

function visitPat(p: IrPat | undefined, out: Map<string, AnonRecordDef>, usedNames: Set<string>, seen: WeakSet<object>): void {
  if (!p) return;
  visitType(p.type, out, usedNames, seen);
}

function visitRuleBody(body: IrRuleBody, out: Map<string, AnonRecordDef>, usedNames: Set<string>, seen: WeakSet<object>): void {
  if (body.kind === 'expr') {
    visitExpr(body.expr, out, usedNames, seen);
    return;
  }
  for (const s of body.skips) visitExpr(s.condition, out, usedNames, seen);
  for (const b of body.branches) {
    if (b.condition) visitExpr(b.condition, out, usedNames, seen);
    if (b.outcome.kind === 'expr') visitExpr(b.outcome.expr, out, usedNames, seen);
  }
  if (body.otherwise?.kind === 'expr') visitExpr(body.otherwise.expr, out, usedNames, seen);
}

/** Collects all anonymous record types used anywhere inside `irArea` & `types`. */
export function collectAnonRecords(
  irArea: IrArea,
  extraTypes: readonly SemType[],
  reservedNames: ReadonlySet<string>,
): Map<string, AnonRecordDef> {
  const out = new Map<string, AnonRecordDef>();
  const used = new Set<string>(reservedNames);
  const seen = new WeakSet<object>();
  for (const t of extraTypes) visitType(t, out, used, seen);
  for (const sf of irArea.stateFields) visitType(sf.type, out, used, seen);
  for (const r of irArea.rules) {
    for (const p of r.params) visitType(p.type, out, used, seen);
    visitType(r.returnType, out, used, seen);
    visitRuleBody(r.body, out, used, seen);
  }
  for (const q of irArea.queries) {
    for (const p of q.params) visitType(p.type, out, used, seen);
    visitType(q.returnType, out, used, seen);
    visitExpr(q.returnExpr, out, used, seen);
  }
  for (const a of irArea.actions) {
    for (const p of a.params) visitType(p.type, out, used, seen);
    visitType(a.returnType, out, used, seen);
  }
  for (const inv of irArea.invariants) visitExpr(inv.expr, out, used, seen);
  return out;
}

/** Emits `#[derive(...)] pub struct AnonRec_*` declarations. */
export function emitAnonRecordDecls(
  lines: string[],
  anonRecords: ReadonlyMap<string, AnonRecordDef>,
  ctx: RsCompileContext,
  renderType: (t: SemType, ctx: RsCompileContext) => string,
  supportsOrd: (t: SemType) => boolean,
  supportsCopy?: (t: SemType, ctx: RsCompileContext) => boolean,
  supportsDefault?: (t: SemType, ctx: RsCompileContext) => boolean,
): void {
  for (const def of anonRecords.values()) {
    const canOrd = def.fields.every(f => supportsOrd(f.type));
    const canCopy = supportsCopy ? def.fields.every(f => supportsCopy(f.type, ctx)) : false;
    const canDefault = supportsDefault ? def.fields.every(f => supportsDefault(f.type, ctx)) : false;
    const derives = [
      'Debug',
      'Clone',
      ...(canCopy ? ['Copy'] : []),
      'PartialEq',
      ...(canOrd ? ['Eq', 'PartialOrd', 'Ord', 'Hash'] : []),
      ...(canDefault ? ['Default'] : []),
    ];
    if (def.name.includes('_')) lines.push('#[allow(non_camel_case_types)]');
    lines.push(`#[derive(${derives.join(', ')})]`);
    lines.push(`pub struct ${def.name} {`);
    for (const f of def.fields) {
      lines.push(`    pub ${rsSnakeName(f.name)}: ${renderType(f.type, ctx)},`);
    }
    lines.push('}', '');
  }
}
