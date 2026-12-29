/**
 * Pure type-analysis helpers for Host Glue codegen (`Enum`/`Record`/`Union` collection, `Decimal`/`Set` detection, TS eq descriptors).
 * Pure module: zero `node:*`, `bun:*`, or `typescript` imports.
 */

import type { Expr } from '../ast.ts';
import { resolveCodecBytesEncoding, resolveWireMemberName, type CodecOptions } from '../config-codec.ts';
import { computeStrippedEnumVariants } from '../config-codegen.ts';
import { snakeToPascal } from '../naming.ts';
import type { AreaEnv, ProgramEnv } from '../env.ts';
import type { SemType } from '../types.ts';
import type { ContractSpecPlan, ExternTypeTable } from './contracts.ts';

export interface CollectedNamedTypes {
  readonly enums: readonly Extract<SemType, { kind: 'enum' }>[];
  readonly subsets: readonly Extract<SemType, { kind: 'subset' }>[];
  readonly lattices: readonly Extract<SemType, { kind: 'lattice' }>[];
  readonly refinedAliases: readonly Extract<SemType, { kind: 'refined_alias' }>[];
  readonly records: readonly Extract<SemType, { kind: 'record' }>[];
  readonly unions: readonly Extract<SemType, { kind: 'union' }>[];
}

/** Collects all transitively referenced named types across `plans` (and optional `extraTypes`). */
export function collectExternReferencedNamedTypes(
  plans: readonly ContractSpecPlan[],
  extraTypes: readonly SemType[] = [],
): CollectedNamedTypes {
  const enums = new Map<string, Extract<SemType, { kind: 'enum' }>>();
  const subsets = new Map<string, Extract<SemType, { kind: 'subset' }>>();
  const lattices = new Map<string, Extract<SemType, { kind: 'lattice' }>>();
  const refinedAliases = new Map<string, Extract<SemType, { kind: 'refined_alias' }>>();
  const records = new Map<string, Extract<SemType, { kind: 'record' }>>();
  const unions = new Map<string, Extract<SemType, { kind: 'union' }>>();
  const seen = new Set<SemType>();

  const walk = (t: SemType): void => {
    if (seen.has(t)) return;
    seen.add(t);
    switch (t.kind) {
      case 'enum':
        if (!enums.has(t.name)) enums.set(t.name, t);
        return;
      case 'subset':
        if (!subsets.has(t.name)) subsets.set(t.name, t);
        return;
      case 'lattice':
        if (!lattices.has(t.name)) lattices.set(t.name, t);
        return;
      case 'record':
        if (t.name !== undefined && !records.has(t.name)) records.set(t.name, t);
        for (const ft of t.fields.values()) walk(ft);
        return;
      case 'union':
        if (!unions.has(t.name)) unions.set(t.name, t);
        for (const args of t.variants.values()) for (const a of args) walk(a);
        if (t.namedVariants !== undefined) {
          for (const fields of t.namedVariants.values()) for (const f of fields) walk(f.type);
        }
        return;
      case 'option':
      case 'list':
      case 'set':
        walk(t.elem);
        return;
      case 'map':
        walk(t.key);
        walk(t.value);
        return;
      case 'result':
        walk(t.ok);
        walk(t.err);
        return;
      case 'tuple':
        for (const el of t.elems) walk(el);
        return;
      case 'refined_alias':
        if (!refinedAliases.has(t.name)) refinedAliases.set(t.name, t);
        walk(t.base);
        return;
      default:
        return;
    }
  };

  for (const p of plans) {
    for (const pr of p.params) walk(pr.type);
    walk(p.returnType);
  }
  for (const t of extraTypes) walk(t);

  return {
    enums: [...enums.values()],
    subsets: [...subsets.values()],
    lattices: [...lattices.values()],
    refinedAliases: [...refinedAliases.values()],
    records: [...records.values()],
    unions: [...unions.values()],
  };
}

/** Unwraps `refined_alias` wrappers to expose the underlying structural `SemType`. */
export function unwrapRefinedAlias(t: SemType): SemType {
  let cur = t;
  const seen = new Set<SemType>();
  while (cur.kind === 'refined_alias' && !seen.has(cur)) {
    seen.add(cur);
    cur = cur.base;
  }
  return cur;
}

/** Resolves the best-effort `SemType` of a contract/rule expression inside `typeEnv`. */
export function inferSimpleExprType(
  expr: Expr,
  typeEnv: ReadonlyMap<string, SemType> | undefined,
  area?: AreaEnv,
  program?: ProgramEnv,
  selfType?: SemType,
): SemType | undefined {
  switch (expr.kind) {
    case 'bool':
      return { kind: 'bool' };
    case 'none':
      return { kind: 'option', elem: { kind: 'never' } };
    case 'int':
      return { kind: 'int' };
    case 'decimal':
      return { kind: 'decimal', precision: 18, scale: 6 };
    case 'string':
      return { kind: 'string' };
    case 'self':
      return selfType;
    case 'paren':
      return inferSimpleExprType(expr.inner, typeEnv, area, program, selfType);
    case 'ref': {
      const segs = expr.name.segments;
      const last = segs[segs.length - 1]?.name ?? '';
      if (segs.length >= 2) return program?.areas.get(segs[0]!.name)?.consts?.get(last)?.type;
      return typeEnv?.get(last) ?? (area?.consts?.get(last) ?? area?.importedConsts?.get(last))?.type;
    }
    case 'field': {
      const targetT = inferSimpleExprType(expr.target, typeEnv, area, program, selfType);
      if (targetT === undefined) return undefined;
      const unwrapped = unwrapRefinedAlias(targetT);
      return unwrapped.kind === 'record' ? unwrapped.fields.get(expr.field.name) : undefined;
    }
    case 'tuple_proj': {
      const targetT = inferSimpleExprType(expr.target, typeEnv, area, program, selfType);
      if (targetT === undefined) return undefined;
      const unwrapped = unwrapRefinedAlias(targetT);
      return unwrapped.kind === 'tuple' ? unwrapped.elems[expr.index] : undefined;
    }
    case 'unary':
      return expr.op === 'not' ? { kind: 'bool' } : inferSimpleExprType(expr.operand, typeEnv, area, program, selfType);
    case 'binary': {
      if (
        expr.op === 'and' ||
        expr.op === 'or' ||
        expr.op === 'implies' ||
        expr.op === '==' ||
        expr.op === '!=' ||
        expr.op === '<' ||
        expr.op === '<=' ||
        expr.op === '>' ||
        expr.op === '>='
      ) {
        return { kind: 'bool' };
      }
      const lt = inferSimpleExprType(expr.left, typeEnv, area, program, selfType);
      const rt = inferSimpleExprType(expr.right, typeEnv, area, program, selfType);
      if (
        (lt !== undefined && unwrapRefinedAlias(lt).kind === 'decimal') ||
        (rt !== undefined && unwrapRefinedAlias(rt).kind === 'decimal')
      ) {
        return { kind: 'decimal', precision: 18, scale: 6 };
      }
      return lt ?? rt;
    }
    case 'builtin': {
      if (expr.name === 'abs' || expr.name === 'min' || expr.name === 'max') {
        const a0 = expr.args[0];
        return a0 !== undefined ? inferSimpleExprType(a0, typeEnv, area, program, selfType) : undefined;
      }
      return undefined;
    }
    case 'call': {
      if (expr.callee.kind !== 'ref' || area === undefined) return undefined;
      const segs = expr.callee.name.segments;
      const nm = segs[segs.length - 1]?.name ?? '';
      if (segs.length > 1 && program !== undefined) {
        const other = program.areas.get(segs[0]!.name);
        const c = other?.callables.get(nm);
        return c !== undefined && 'returnType' in c ? c.returnType : undefined;
      }
      const c = area.callables.get(nm) ?? area.importedCallables.get(nm);
      if (c !== undefined && 'returnType' in c) return c.returnType;
      return undefined;
    }
    default:
      return undefined;
  }
}

export function isDecimalSemType(t: SemType | undefined): boolean {
  return t !== undefined && unwrapRefinedAlias(t).kind === 'decimal';
}

export function typeNeedsTypedEq(t: SemType | undefined, seen = new Set<SemType>()): boolean {
  if (t === undefined || seen.has(t)) return false;
  seen.add(t);
  const u = unwrapRefinedAlias(t);
  switch (u.kind) {
    case 'set':
    case 'decimal':
      return true;
    case 'option':
    case 'list':
      return typeNeedsTypedEq(u.elem, seen);
    case 'map':
      return typeNeedsTypedEq(u.key, seen) || typeNeedsTypedEq(u.value, seen);
    case 'result':
      return typeNeedsTypedEq(u.ok, seen) || typeNeedsTypedEq(u.err, seen);
    case 'tuple':
      return u.elems.some(e => typeNeedsTypedEq(e, seen));
    case 'record':
      return [...u.fields.values()].some(ft => typeNeedsTypedEq(ft, seen));
    default:
      return false;
  }
}

/** Emits a compact JS descriptor literal for `_canonEqTyped(a, b, desc)` (null when plain `_canonEq` suffices). */
export function tsEqShapeLiteral(
  t: SemType | undefined,
  visiting = new Set<SemType>(),
  resolveFieldName?: (canonField: string, ownerType?: SemType) => string,
): string | null {
  if (t === undefined || !typeNeedsTypedEq(t) || visiting.has(t)) return null;
  visiting.add(t);
  try {
    const u = unwrapRefinedAlias(t);
    const rec = (sub: SemType | undefined): string | null => tsEqShapeLiteral(sub, visiting, resolveFieldName);
    switch (u.kind) {
      case 'set': {
        const inner = rec(u.elem);
        return inner !== null ? `{ k: "set", e: ${inner} }` : '"set"';
      }
      case 'decimal':
        return '"dec"';
      case 'option': {
        const inner = rec(u.elem);
        return inner !== null ? `{ k: "opt", e: ${inner} }` : null;
      }
      case 'list': {
        const inner = rec(u.elem);
        return inner !== null ? `{ k: "list", e: ${inner} }` : null;
      }
      case 'map': {
        const ks = rec(u.key);
        const vs = rec(u.value);
        return `{ k: "map", ek: ${ks ?? 'null'}, ev: ${vs ?? 'null'} }`;
      }
      case 'result': {
        const okS = rec(u.ok);
        const errS = rec(u.err);
        return `{ k: "res", ok: ${okS ?? 'null'}, err: ${errS ?? 'null'} }`;
      }
      case 'tuple':
        return `{ k: "tup", es: [${u.elems.map(el => rec(el) ?? 'null').join(', ')}] }`;
      case 'record': {
        const restName = u.restField?.name;
        const entries = [...u.fields.entries()]
          .filter(([k]) => restName === undefined || k !== restName)
          .map(([k, v]) => `${JSON.stringify(resolveFieldName ? resolveFieldName(k, u) : k)}: ${rec(v) ?? 'null'}`);
        return `{ k: "rec", fs: { ${entries.join(', ')} } }`;
      }
      default:
        return null;
    }
  } finally {
    visiting.delete(t);
  }
}

/** Shared helper returning the compact TS `Decimal` + `Set` runtime block (included when needed). */
export function buildTsDecimalAndSetHelpers(): readonly string[] {
  return [
    'function _decParse(s: string): { m: bigint; s: number } {',
    '  const t = s.trim();',
    '  const neg = t.startsWith("-");',
    '  const u = (neg || t.startsWith("+")) ? t.slice(1) : t;',
    '  const dot = u.indexOf(".");',
    '  const intPart = dot === -1 ? u : u.slice(0, dot);',
    '  const fracPart = dot === -1 ? "" : u.slice(dot + 1);',
    '  const digits = (intPart + fracPart) || "0";',
    '  const m = BigInt(digits);',
    '  return { m: neg ? -m : m, s: fracPart.length };',
    '}',
    'function _decFmt(m: bigint, s: number): string {',
    '  const neg = m < 0n;',
    '  const abs = neg ? -m : m;',
    '  const raw = abs.toString().padStart(s + 1, "0");',
    '  const out = s === 0 ? raw : `${raw.slice(0, raw.length - s)}.${raw.slice(raw.length - s)}`;',
    '  return neg && abs !== 0n ? `-${out}` : out;',
    '}',
    'function _decAlign(a: string, b: string): [bigint, bigint, number] {',
    '  const pa = _decParse(a); const pb = _decParse(b);',
    '  const s = Math.max(pa.s, pb.s);',
    '  return [pa.m * (10n ** BigInt(s - pa.s)), pb.m * (10n ** BigInt(s - pb.s)), s];',
    '}',
    'function _decCmp(a: string, b: string): number { const [x, y] = _decAlign(a, b); return x < y ? -1 : x > y ? 1 : 0; }',
    'function _decAdd(a: string, b: string): string { const [x, y, s] = _decAlign(a, b); return _decFmt(x + y, s); }',
    'function _decSub(a: string, b: string): string { const [x, y, s] = _decAlign(a, b); return _decFmt(x - y, s); }',
    'function _decMul(a: string, b: string): string { const pa = _decParse(a); const pb = _decParse(b); return _decFmt(pa.m * pb.m, pa.s + pb.s); }',
    'function _decDiv(a: string, b: string): string { const pa = _decParse(a); const pb = _decParse(b); const s = Math.max(pa.s, pb.s, 6); const num = pa.m * (10n ** BigInt(pb.s + s)); return _decFmt(num / pb.m, s); }',
    'function _canonSetEq(a: unknown, b: unknown, elemShape: unknown = null): boolean {',
    '  if (a instanceof Set && b instanceof Set) return _canonEq(a, b);',
    '  if (!Array.isArray(a) || !Array.isArray(b)) return false;',
    '  const eq = (x: unknown, y: unknown) => elemShape === null ? _canonEq(x, y) : _canonEqTyped(x, y, elemShape);',
    '  const ua = a.filter((v, i) => a.findIndex(w => eq(v, w)) === i);',
    '  const ub = b.filter((v, i) => b.findIndex(w => eq(v, w)) === i);',
    '  return ua.length === ub.length && ua.every(x => ub.some(y => eq(x, y)));',
    '}',
    'function _canonEqTyped(a: unknown, b: unknown, shape: unknown): boolean {',
    '  if (shape === null || shape === undefined) return _canonEq(a, b);',
    '  if (shape === "set") return _canonSetEq(a, b, null);',
    '  if (shape === "dec") return typeof a === "string" && typeof b === "string" && _decCmp(a, b) === 0;',
    '  if (typeof shape === "object") {',
    '    const sh = shape as Record<string, unknown>;',
    '    if (sh.k === "set") return _canonSetEq(a, b, sh.e ?? null);',
    '    if (sh.k === "opt") { const aN = a === null || a === undefined; const bN = b === null || b === undefined; return aN && bN ? true : !aN && !bN && _canonEqTyped(a, b, sh.e); }',
    '    if (sh.k === "list") return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => _canonEqTyped(v, b[i], sh.e));',
    '    if (sh.k === "tup") { const es = sh.es as unknown[]; return Array.isArray(a) && Array.isArray(b) && a.length === b.length && es.every((e, i) => _canonEqTyped(a[i], b[i], e)); }',
    '    if (sh.k === "rec") { if (!a || !b || typeof a !== "object" || typeof b !== "object") return false; const fs = sh.fs as Record<string, unknown>; const ks = Object.keys(fs); return ks.every(k => _canonEqTyped((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k], fs[k])); }',
    '    if (sh.k === "res") { if (!a || !b || typeof a !== "object" || typeof b !== "object") return false; const ra = a as { ok: boolean; value?: unknown; error?: unknown }; const rb = b as { ok: boolean; value?: unknown; error?: unknown }; if (ra.ok !== rb.ok) return false; if (ra.ok) return _canonEqTyped(ra.value, rb.value, sh.ok); const ea = "value" in ra ? ra.value : ra.error; const eb = "value" in rb ? rb.value : rb.error; return _canonEqTyped(ea, eb, sh.err); }',
    '    if (sh.k === "map") { if (!(a instanceof Map) || !(b instanceof Map) || a.size !== b.size) return false; const be = [...b.entries()]; return [...a.entries()].every(([ka, va]) => be.some(([kb, vb]) => _canonEqTyped(ka, kb, sh.ek) && _canonEqTyped(va, vb, sh.ev))); }',
    '  }',
    '  return _canonEq(a, b);',
    '}',
  ];
}

/** Shared helper returning the compact Python 80-digit `Decimal` arithmetic runtime block. */
export function buildPyDecimalHelpers(): readonly string[] {
  return [
    'from decimal import localcontext as _canon_localcontext',
    'def _canon_dec_add(a: Decimal, b: Decimal) -> Decimal:',
    '    with _canon_localcontext() as _c:',
    '        _c.prec = 80',
    '        return a + b',
    'def _canon_dec_sub(a: Decimal, b: Decimal) -> Decimal:',
    '    with _canon_localcontext() as _c:',
    '        _c.prec = 80',
    '        return a - b',
    'def _canon_dec_mul(a: Decimal, b: Decimal) -> Decimal:',
    '    with _canon_localcontext() as _c:',
    '        _c.prec = 80',
    '        return a * b',
    'def _canon_dec_div(a: Decimal, b: Decimal) -> Decimal:',
    '    with _canon_localcontext() as _c:',
    '        _c.prec = 80',
    '        return a / b',
  ];
}

/** Shared helper returning the compact Rust `Decimal` (exact `i128` scaled) runtime block. */
export function buildRsDecimalHelpers(): readonly string[] {
  return [
    '#[allow(dead_code)]',
    'fn _canon_dec_parse(s: &str) -> (i128, u32) {',
    '    let t = s.trim();',
    "    let (neg, u) = if let Some(r) = t.strip_prefix('-') { (true, r) } else if let Some(r) = t.strip_prefix('+') { (false, r) } else { (false, t) };",
    '    let (ip, fp) = match u.split_once(\'.\') { Some((a, b)) => (a, b), None => (u, "") };',
    '    let mut digits = String::with_capacity(ip.len() + fp.len());',
    '    digits.push_str(ip);',
    '    digits.push_str(fp);',
    '    let m = if digits.is_empty() { 0i128 } else { digits.parse::<i128>().unwrap_or(0) };',
    '    (if neg { -m } else { m }, fp.len() as u32)',
    '}',
    '#[allow(dead_code)]',
    'fn _canon_dec_fmt(m: i128, s: u32) -> String {',
    '    let neg = m < 0;',
    '    let mut raw = m.unsigned_abs().to_string();',
    '    let su = s as usize;',
    "    while raw.len() <= su { raw.insert(0, '0'); }",
    '    let out = if su == 0 { raw } else { let split = raw.len() - su; format!("{}.{}", &raw[..split], &raw[split..]) };',
    '    if neg && m != 0 { format!("-{}", out) } else { out }',
    '}',
    '#[allow(dead_code)]',
    'fn _canon_dec_align(a: &str, b: &str) -> (i128, i128, u32) {',
    '    let (am, as_) = _canon_dec_parse(a);',
    '    let (bm, bs) = _canon_dec_parse(b);',
    '    let s = as_.max(bs);',
    '    (am * 10i128.pow(s - as_), bm * 10i128.pow(s - bs), s)',
    '}',
    '#[allow(dead_code)]',
    'fn _canon_dec_cmp(a: &str, b: &str) -> std::cmp::Ordering { let (x, y, _) = _canon_dec_align(a, b); x.cmp(&y) }',
    '#[allow(dead_code)]',
    'fn _canon_dec_add(a: &str, b: &str) -> String { let (x, y, s) = _canon_dec_align(a, b); _canon_dec_fmt(x + y, s) }',
    '#[allow(dead_code)]',
    'fn _canon_dec_sub(a: &str, b: &str) -> String { let (x, y, s) = _canon_dec_align(a, b); _canon_dec_fmt(x - y, s) }',
    '#[allow(dead_code)]',
    'fn _canon_dec_mul(a: &str, b: &str) -> String { let (am, as_) = _canon_dec_parse(a); let (bm, bs) = _canon_dec_parse(b); _canon_dec_fmt(am * bm, as_ + bs) }',
    '#[allow(dead_code)]',
    'fn _canon_dec_div(a: &str, b: &str) -> String { let (am, as_) = _canon_dec_parse(a); let (bm, bs) = _canon_dec_parse(b); let s = as_.max(bs).max(6); _canon_dec_fmt((am * 10i128.pow(bs + s)) / bm, s) }',
  ];
}

/** Resolves the TS `ExternTypeTable` for `extern fn`/`port` contracts honoring `[codec]` options and `CanonResult<T, E>`. */
export function resolveExternTsCodecTable(
  codec?: CodecOptions,
  options?: {
    readonly useCanonResult?: boolean;
    readonly useRefinedAliases?: boolean;
    readonly bytesEncoding?: 'raw' | 'hex' | 'base64' | 'base64url';
  },
): ExternTypeTable {
  const intType = codec?.int === 'number' ? 'number' : 'bigint';
  const decimalType = codec?.decimal === 'number' ? 'number' : 'string';
  const bytesType = (options?.bytesEncoding ?? resolveCodecBytesEncoding(codec)) === 'raw' ? 'Uint8Array' : 'string';
  const optMode = codec?.option ?? 'null';
  const optType =
    optMode === 'undefined' || optMode === 'omit'
      ? (inner: string) => `(${inner} | undefined)`
      : optMode === 'nullish'
        ? (inner: string) => `(${inner} | null | undefined)`
        : (inner: string) => `(${inner} | null)`;
  const resultFmt =
    options?.useCanonResult === true
      ? (ok: string, err: string) => `CanonResult<${ok}, ${err}>`
      : (ok: string, err: string) => `{ readonly ok: true; readonly value: ${ok} } | { readonly ok: false; readonly value: ${err} }`;
  return {
    bool: 'boolean',
    int: intType,
    decimal: decimalType,
    string: 'string',
    bytes: bytesType,
    unit: 'void',
    fallback: 'unknown',
    option: optType,
    list: inner => `readonly (${inner})[]`,
    set: inner => `readonly (${inner})[]`,
    result: resultFmt,
    map: (k, v) => `ReadonlyMap<${k}, ${v}>`,
    tuple: elems => `readonly [${elems.join(', ')}]`,
    record: (name, fields) => name ?? `{ ${fields.map(f => `readonly ${f.name}: ${f.type}`).join('; ')} }`,
    union: name => name,
    enum: name => name,
    lattice: name => name,
    ...(options?.useRefinedAliases === true ? { refinedAlias: (name: string) => name } : {}),
  };
}

/**
 * Partitions collected named types into names to import & re-export from `importTypesFrom`
 * (and optional cross-area modules via `resolveCrossAreaTypesFrom`) versus standalone declarations.
 */
export function planExternNamedTypeImports(
  named: CollectedNamedTypes,
  area?: AreaEnv,
  importTypesFrom?: string,
  resolveCrossAreaTypesFrom?: (ownerArea: string) => string | undefined,
  isExportedFromTypes?: (ownerArea: string, typeName: string) => boolean,
): {
  readonly importedNames: readonly string[];
  readonly importsByModule: readonly { readonly from: string; readonly names: readonly string[] }[];
  readonly standalone: CollectedNamedTypes;
} {
  if (importTypesFrom === undefined && resolveCrossAreaTypesFrom === undefined) {
    return { importedNames: [], importsByModule: [], standalone: named };
  }
  const byMod = new Map<string, Set<string>>();
  const importedSet = new Set<string>();
  const tryImport = (name: string, ownerArea: string | undefined): boolean => {
    const effOwner = ownerArea ?? area?.areaName ?? '';
    const isCross = area !== undefined && ownerArea !== undefined && ownerArea !== area.areaName;
    const mod = isCross
      ? resolveCrossAreaTypesFrom?.(ownerArea)
      : importTypesFrom !== undefined && (area === undefined || area.types.has(name))
        ? importTypesFrom
        : undefined;
    if (mod === undefined) return false;
    if (isExportedFromTypes !== undefined && !isExportedFromTypes(effOwner, name)) return false;
    let set = byMod.get(mod);
    if (set === undefined) {
      set = new Set<string>();
      byMod.set(mod, set);
    }
    set.add(name);
    importedSet.add(name);
    return true;
  };
  const enums = named.enums.filter(e => !tryImport(e.name, e.area));
  const subsets = named.subsets.filter(s => !tryImport(s.name, s.area));
  const lattices = named.lattices.filter(l => !tryImport(l.name, l.area));
  const refinedAliases = named.refinedAliases.filter(ra => !tryImport(ra.name, ra.area));
  const records = named.records.filter(r => r.name === undefined || !tryImport(r.name, r.area));
  const unions = named.unions.filter(u => !tryImport(u.name, u.area));
  const importsByModule = [...byMod.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([from, names]) => ({ from, names: [...names].sort() }));
  return { importedNames: [...importedSet], importsByModule, standalone: { enums, subsets, lattices, refinedAliases, records, unions } };
}

/**
 * Resolves a bare enum member, lattice rung, or 0-arg union variant constructor reference
 * inside contract/extern-rule expressions to its target literal representation.
 */
export function resolveContractCtorLiteral(
  nm: string,
  dialect: 'ts' | 'python' | 'rust',
  area: AreaEnv | undefined,
  typeEnv: ReadonlyMap<string, SemType> | undefined,
  resolveEnumMember?: (enumName: string, member: string) => string,
  unionTagKey: 'kind' | 'tag' = 'tag',
): string | null {
  if (area === undefined || typeEnv?.has(nm)) return null;
  const ctors = area.constructors.get(nm);
  if (ctors === undefined) return null;
  const enumCtor = ctors.find(c => c.kind === 'enum_member');
  if (enumCtor !== undefined)
    return dialect === 'rust'
      ? `${enumCtor.enumName}::${snakeToPascal(nm)}`
      : JSON.stringify(resolveEnumMember ? resolveEnumMember(enumCtor.enumName, nm) : nm);
  const latCtor = ctors.find(c => c.kind === 'lattice_rung');
  if (latCtor !== undefined)
    return dialect === 'rust'
      ? `${latCtor.latticeName}::${snakeToPascal(nm)}`
      : JSON.stringify(resolveEnumMember ? resolveEnumMember(latCtor.latticeName, nm) : nm);
  const uCtor = ctors.find(c => c.kind === 'union_variant' && c.argTypes.length === 0);
  if (uCtor !== undefined && uCtor.kind === 'union_variant')
    return dialect === 'rust'
      ? `${uCtor.unionName}::${snakeToPascal(nm)}`
      : dialect === 'ts'
        ? `{ ${unionTagKey}: ${JSON.stringify(nm)} }`
        : `{${JSON.stringify(unionTagKey)}: ${JSON.stringify(nm)}}`;
  return null;
}

/** Resolves a canonical enum/subset/lattice member to its wire literal via `computeStrippedEnumVariants`. */
export function buildExternEnumMemberResolver(
  area: AreaEnv | undefined,
  opts?: {
    readonly program?: ProgramEnv;
    readonly enumStripPrefix?: boolean;
    readonly enumPrefixes?: Readonly<Record<string, string>>;
    readonly enumVariants?: Readonly<Record<string, string>>;
  },
): ((enumName: string, member: string) => string) | undefined {
  if (area === undefined && opts?.enumVariants === undefined) return undefined;
  const cache = new Map<string, Readonly<Record<string, string>>>();
  const findType = (typeName: string): { readonly owner: AreaEnv; readonly semType: SemType } | undefined => {
    if (area === undefined) return undefined;
    const local = area.types.get(typeName);
    if (local !== undefined) return { owner: area, semType: local.semType };
    const imp = area.importedTypes.get(typeName);
    if (imp !== undefined && opts?.program !== undefined) {
      const other = opts.program.areas.get(imp.area);
      const ot = other?.types.get(imp.name);
      if (other !== undefined && ot !== undefined) return { owner: other, semType: ot.semType };
    }
    return undefined;
  };
  return (enumName, member) => {
    if (opts?.enumVariants !== undefined && Object.hasOwn(opts.enumVariants, member)) return opts.enumVariants[member]!;
    let variants = cache.get(enumName);
    if (variants === undefined) {
      const found = findType(enumName);
      let targetOwner = found?.owner;
      let targetName = enumName;
      let u = found?.semType;
      if (u?.kind === 'subset' && opts?.program !== undefined) {
        const parentOwner = opts.program.areas.get(u.parentEnum.area);
        const parentType = parentOwner?.types.get(u.parentEnum.name);
        if (parentOwner !== undefined && parentType !== undefined) {
          targetOwner = parentOwner;
          targetName = u.parentEnum.name;
          u = parentType.semType;
        }
      }
      const qual = targetOwner !== undefined ? `${targetOwner.areaName}::${targetName}` : targetName;
      const explicitPrefix =
        opts?.enumPrefixes !== undefined
          ? Object.hasOwn(opts.enumPrefixes, qual)
            ? opts.enumPrefixes[qual]
            : Object.hasOwn(opts.enumPrefixes, targetName)
              ? opts.enumPrefixes[targetName]
              : Object.hasOwn(opts.enumPrefixes, enumName)
                ? opts.enumPrefixes[enumName]
                : undefined
          : undefined;
      variants =
        (u?.kind === 'enum' || u?.kind === 'lattice' || u?.kind === 'subset') && u.intValues === undefined
          ? computeStrippedEnumVariants(u.members, explicitPrefix, opts?.enumStripPrefix === true)
          : {};
      cache.set(enumName, variants);
    }
    return resolveWireMemberName(member, Object.keys(variants).length > 0 ? { enum_variants: variants } : undefined);
  };
}
