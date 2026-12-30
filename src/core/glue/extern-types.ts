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
  readonly opaques?: readonly Extract<SemType, { kind: 'opaque' }>[];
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
  const opaques = new Map<string, Extract<SemType, { kind: 'opaque' }>>();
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
      case 'opaque':
        if (!opaques.has(t.name)) opaques.set(t.name, t);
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
    opaques: [...opaques.values()],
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

export { buildPyDecimalHelpers, buildRsDecimalHelpers, buildTsDecimalAndSetHelpers } from './extern-runtime-helpers.ts';

/** Resolves the TS `ExternTypeTable` for `extern fn`/`port` contracts honoring `[codec]` options and `CanonResult<T, E>`. */
export function resolveExternTsCodecTable(
  codec?: CodecOptions,
  options?: {
    readonly useCanonResult?: boolean;
    readonly useRefinedAliases?: boolean;
    readonly useOpaques?: boolean;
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
    ...(options?.useOpaques === true ? { opaque: (name: string) => name } : {}),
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
  const opaques = (named.opaques ?? []).filter(op => !tryImport(op.name, op.area));
  const importsByModule = [...byMod.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([from, names]) => ({ from, names: [...names].sort() }));
  return { importedNames: [...importedSet], importsByModule, standalone: { enums, subsets, lattices, refinedAliases, records, unions, opaques } };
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
