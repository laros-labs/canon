import type { IdentNode } from '../ast.ts';
import type { Diagnostic, Span } from '../diagnostics.ts';
import { addDiag, fileForSpan, type AreaEnv, type ProgramEnv, type TypeDeclEntry } from '../env-state.ts';
import { formatSemType, getRecordWhereClauses, lub, setRecordWhereClauses, type SemType } from '../types.ts';

function populateSubstitutedVariants(
  src: Extract<SemType, { kind: 'union' }>,
  variants: Map<string, readonly SemType[]>,
  namedVariants: Map<string, readonly import('../types.ts').NamedVariantField[]> | undefined,
  subst: ReadonlyMap<string, SemType>,
  cache: Map<SemType, SemType>,
): void {
  for (const [vn, argTs] of src.variants) {
    const nf = src.namedVariants?.get(vn);
    if (nf !== undefined && namedVariants !== undefined) {
      const substNf = nf.map(f => ({ ...f, type: substituteSemType(f.type, subst, cache) }));
      namedVariants.set(vn, substNf);
      variants.set(vn, substNf.map(f => f.type));
    } else {
      variants.set(vn, argTs.map(a => substituteSemType(a, subst, cache)));
    }
  }
}

function sanitizePart(raw: string): string {
  return raw.replace(/[^A-Za-z0-9_]/g, '_');
}

function encodeHexUtf16(raw: string): string {
  let out = '';
  for (let i = 0; i < raw.length; i++) {
    out += raw.charCodeAt(i).toString(16).padStart(4, '0');
  }
  return out;
}

function nominalKeySegment(area: string | undefined, name: string): string {
  return area !== undefined && area.length > 0 ? `${area.length}_${sanitizePart(area)}_${sanitizePart(name)}` : sanitizePart(name);
}

function lenBoundsKeySegment(lenBounds: { readonly min: number; readonly max: number } | undefined): string {
  return lenBounds !== undefined ? `_L_${lenBounds.min}_${lenBounds.max}` : '';
}

function numKeySegment(n: number): string {
  return n < 0 ? `m${-n}` : `${n}`;
}

export function withTypeParams<T>(area: AreaEnv, typeParams: readonly (IdentNode | string)[] | undefined, fn: () => T): T {
  if (typeParams === undefined || typeParams.length === 0) return fn();
  const prev = area.activeTypeParams;
  const next = new Set(prev);
  for (const tp of typeParams) {
    next.add(typeof tp === 'string' ? tp : tp.name);
  }
  area.activeTypeParams = next;
  try {
    return fn();
  } finally {
    area.activeTypeParams = prev;
  }
}

export function typeKeySegment(t: SemType): string {
  switch (t.kind) {
    case 'error':
      return 'Err';
    case 'never':
      return 'Never';
    case 'unit':
      return 'Unit';
    case 'bool':
      return 'Bool';
    case 'int':
      return 'Int';
    case 'decimal':
      return `Dec_${t.precision}_${t.scale}`;
    case 'interval':
      return `Intv_${typeKeySegment(t.elem)}_`;
    case 'timestamp':
      return 'Timestamp';
    case 'duration':
      return 'Duration';
    case 'string':
      return 'String';
    case 'bytes':
      return t.lenBounds !== undefined ? `Bytes_${t.lenBounds.min}_${t.lenBounds.max}` : 'Bytes';
    case 'state':
      return 'State';
    case 'any_result':
      return 'AnyResult';
    case 'type_param':
      return `TP_${sanitizePart(t.name)}`;
    case 'enum':
    case 'lattice':
    case 'subset':
    case 'opaque':
    case 'atom':
    case 'entity':
      return nominalKeySegment(t.area, t.name);
    case 'refined_alias':
      return `RA_${nominalKeySegment(t.area, t.name)}`;
    case 'refined':
      return t.base === 'int'
        ? `Int_${numKeySegment(t.min)}_${numKeySegment(t.max)}`
        : `Str_${t.min}_${t.max}_${t.alphabet ?? 'utf8'}${t.format !== undefined ? `_f_${sanitizePart(t.format)}` : ''}${t.pattern !== undefined ? `_p_${encodeHexUtf16(t.pattern)}` : ''}`;
    case 'option':
      return `Opt_${typeKeySegment(t.elem)}_`;
    case 'list':
      return `List${lenBoundsKeySegment(t.lenBounds)}_${typeKeySegment(t.elem)}_`;
    case 'set':
      return `Set${lenBoundsKeySegment((t as { readonly lenBounds?: { readonly min: number; readonly max: number } }).lenBounds)}_${typeKeySegment(t.elem)}_`;
    case 'result':
      return `Res_${typeKeySegment(t.ok)}_${typeKeySegment(t.err)}_`;
    case 'map':
      return `Map${lenBoundsKeySegment(t.lenBounds)}_${typeKeySegment(t.key)}_${typeKeySegment(t.value)}_`;
    case 'tuple':
      return `Tup_${t.elems.map(typeKeySegment).join('_')}_`;
    case 'record':
      return t.name !== undefined
        ? nominalKeySegment(t.area, t.name)
        : `Rec_${[...t.fields.entries()].map(([k, v]) => `${k.length}_${sanitizePart(k)}_${typeKeySegment(v)}`).join('_')}_`;
    case 'union':
      return nominalKeySegment(t.area, t.name);
  }
}

export function mangleGenericName(baseName: string, typeArgs: readonly SemType[]): string {
  return `${sanitizePart(baseName)}__${typeArgs.map(typeKeySegment).join('__')}`;
}

export function containsTypeParam(t: SemType, visited = new Set<SemType>()): boolean {
  if (visited.has(t)) return false;
  visited.add(t);
  switch (t.kind) {
    case 'type_param':
      return true;
    case 'option':
    case 'list':
    case 'set':
    case 'interval':
      return containsTypeParam(t.elem, visited);
    case 'result':
      return containsTypeParam(t.ok, visited) || containsTypeParam(t.err, visited);
    case 'map':
      return containsTypeParam(t.key, visited) || containsTypeParam(t.value, visited);
    case 'tuple':
      return t.elems.some(e => containsTypeParam(e, visited));
    case 'record':
      return (
        [...t.fields.values()].some(ft => containsTypeParam(ft, visited)) ||
        (t.restField !== undefined &&
          (containsTypeParam(t.restField.keyType, visited) || containsTypeParam(t.restField.valueType, visited)))
      );
    case 'union':
      return [...t.variants.values()].some(args => args.some(a => containsTypeParam(a, visited)));
    case 'refined_alias':
      return containsTypeParam(t.base, visited);
    case 'opaque':
      return t.typeArgs?.some(a => containsTypeParam(a, visited)) ?? false;
    default:
      return false;
  }
}

export function substituteSemType(t: SemType, subst: ReadonlyMap<string, SemType>, cache: Map<SemType, SemType> = new Map()): SemType {
  if (subst.size === 0) return t;
  const hit = cache.get(t);
  if (hit !== undefined) return hit;

  switch (t.kind) {
    case 'type_param':
      return subst.get(t.name) ?? t;
    case 'refined_alias':
      return { ...t, base: substituteSemType(t.base, subst, cache) };
    case 'option':
      return { kind: 'option', elem: substituteSemType(t.elem, subst, cache) };
    case 'list':
      return {
        kind: 'list',
        elem: substituteSemType(t.elem, subst, cache),
        ...(t.lenBounds !== undefined ? { lenBounds: t.lenBounds } : {}),
      };
    case 'set':
      return { kind: 'set', elem: substituteSemType(t.elem, subst, cache) };
    case 'interval':
      return { kind: 'interval', elem: substituteSemType(t.elem, subst, cache) };
    case 'result':
      return { kind: 'result', ok: substituteSemType(t.ok, subst, cache), err: substituteSemType(t.err, subst, cache) };
    case 'map':
      return {
        kind: 'map',
        key: substituteSemType(t.key, subst, cache),
        value: substituteSemType(t.value, subst, cache),
        ...(t.lenBounds !== undefined ? { lenBounds: t.lenBounds } : {}),
      };
    case 'tuple':
      return { kind: 'tuple', elems: t.elems.map(e => substituteSemType(e, subst, cache)) };
    case 'record': {
      const fields = new Map<string, SemType>();
      const newArgs = t.typeArgs?.map(a => substituteSemType(a, subst, cache));
      const baseName = t.genericBaseName ?? t.name;
      const concreteName =
        newArgs !== undefined && newArgs.length > 0 && baseName !== undefined ? mangleGenericName(baseName, newArgs) : t.name;
      const displayName =
        newArgs !== undefined && newArgs.length > 0 && baseName !== undefined
          ? `${baseName}<${newArgs.map(a => formatSemType(a)).join(', ')}>`
          : t.displayName;
      const out: Extract<SemType, { kind: 'record' }> = {
        kind: 'record',
        ...(t.area !== undefined ? { area: t.area } : {}),
        ...(concreteName !== undefined ? { name: concreteName } : {}),
        ...(displayName !== undefined ? { displayName } : {}),
        ...(t.genericBaseName !== undefined ? { genericBaseName: t.genericBaseName } : {}),
        ...(newArgs !== undefined ? { typeArgs: newArgs } : {}),
        ...(t.isRec ? { isRec: true } : {}),
        ...(t.maxDepth !== undefined ? { maxDepth: t.maxDepth } : {}),
        ...(t.where !== undefined ? { where: t.where } : {}),
        fields,
      };
      const whereClauses = getRecordWhereClauses(t);
      if (whereClauses !== undefined && whereClauses.length > 0) setRecordWhereClauses(out, whereClauses);
      cache.set(t, out);
      for (const [fn, ft] of t.fields) fields.set(fn, substituteSemType(ft, subst, cache));
      if (t.restField !== undefined) {
        (out as { restField?: Extract<SemType, { kind: 'record' }>['restField'] }).restField = {
          ...t.restField,
          keyType: substituteSemType(t.restField.keyType, subst, cache),
          valueType: substituteSemType(t.restField.valueType, subst, cache),
        };
      }
      return out;
    }
    case 'union': {
      const newArgs = t.typeArgs?.map(a => substituteSemType(a, subst, cache));
      const baseName = t.genericBaseName ?? t.name;
      const concreteName = newArgs !== undefined && newArgs.length > 0 ? mangleGenericName(baseName, newArgs) : t.name;
      const displayName =
        newArgs !== undefined && newArgs.length > 0 ? `${baseName}<${newArgs.map(a => formatSemType(a)).join(', ')}>` : t.displayName;
      const variants = new Map<string, readonly SemType[]>();
      const namedVariants =
        t.namedVariants !== undefined ? new Map<string, readonly import('../types.ts').NamedVariantField[]>() : undefined;
      const out: Extract<SemType, { kind: 'union' }> = {
        kind: 'union',
        area: t.area,
        name: concreteName,
        ...(displayName !== undefined ? { displayName } : {}),
        ...(t.genericBaseName !== undefined ? { genericBaseName: t.genericBaseName } : {}),
        ...(newArgs !== undefined ? { typeArgs: newArgs } : {}),
        ...(t.isRec ? { isRec: true } : {}),
        ...(t.maxDepth !== undefined ? { maxDepth: t.maxDepth } : {}),
        variants,
        ...(namedVariants !== undefined ? { namedVariants } : {}),
      };
      cache.set(t, out);
      populateSubstitutedVariants(t, variants, namedVariants, subst, cache);
      return out;
    }
    case 'opaque': {
      if (t.typeArgs === undefined || t.typeArgs.length === 0) return t;
      const newArgs = t.typeArgs.map(a => substituteSemType(a, subst, cache));
      const baseName = t.genericBaseName ?? t.name;
      return {
        kind: 'opaque',
        area: t.area,
        name: mangleGenericName(baseName, newArgs),
        displayName: `${baseName}<${newArgs.map(a => formatSemType(a)).join(', ')}>`,
        genericBaseName: baseName,
        typeArgs: newArgs,
      };
    }
    default:
      return t;
  }
}

const programInstCache = new WeakMap<ProgramEnv, Map<string, SemType>>();

export function instantiateGenericType(
  entry: TypeDeclEntry,
  typeArgs: readonly SemType[],
  area: AreaEnv,
  program: ProgramEnv,
  span?: Span,
  diags?: Diagnostic[],
): SemType {
  const params = entry.typeParams ?? [];
  if (params.length !== typeArgs.length) {
    if (diags !== undefined && span !== undefined) {
      addDiag(
        diags,
        entry.semType.kind === 'opaque' ? 'E204' : 'E205',
        fileForSpan(area, span),
        span,
        `Generic type "${entry.name}" expects ${params.length} type argument(s), got ${typeArgs.length}.`,
        { area: area.areaName },
      );
    }
    return { kind: 'error' };
  }
  if (typeArgs.every((a, i) => a.kind === 'type_param' && a.name === params[i])) {
    return entry.semType;
  }

  let cache = programInstCache.get(program);
  if (cache === undefined) {
    cache = new Map();
    programInstCache.set(program, cache);
  }
  const cacheKey = `${entry.area}::${entry.name}<${typeArgs.map(typeKeySegment).join(',')}>`;
  const cached = cache.get(cacheKey);
  if (cached !== undefined) return cached;

  const subst = new Map<string, SemType>();
  params.forEach((p, i) => subst.set(p, typeArgs[i]!));

  if (entry.semType.kind === 'record') {
    const fields = new Map<string, SemType>();
    const inst: Extract<SemType, { kind: 'record' }> = {
      kind: 'record',
      area: entry.area,
      name: mangleGenericName(entry.name, typeArgs),
      displayName: `${entry.name}<${typeArgs.map(a => formatSemType(a)).join(', ')}>`,
      genericBaseName: entry.name,
      typeArgs,
      ...(entry.isRec ? { isRec: true } : {}),
      ...(entry.maxDepth !== undefined ? { maxDepth: entry.maxDepth } : {}),
      ...(entry.semType.where !== undefined ? { where: entry.semType.where } : {}),
      fields,
    };
    const whereClauses = getRecordWhereClauses(entry.semType);
    if (whereClauses !== undefined && whereClauses.length > 0) setRecordWhereClauses(inst, whereClauses);
    cache.set(cacheKey, inst);
    const subCache = new Map<SemType, SemType>([[entry.semType, inst]]);
    for (const [fn, ft] of entry.semType.fields) {
      fields.set(fn, substituteSemType(ft, subst, subCache));
    }
    if (entry.semType.restField !== undefined) {
      (inst as { restField?: Extract<SemType, { kind: 'record' }>['restField'] }).restField = {
        ...entry.semType.restField,
        keyType: substituteSemType(entry.semType.restField.keyType, subst, subCache),
        valueType: substituteSemType(entry.semType.restField.valueType, subst, subCache),
      };
    }
    return inst;
  }
  if (entry.semType.kind === 'union') {
    const variants = new Map<string, readonly SemType[]>();
    const namedVariants =
      entry.semType.namedVariants !== undefined ? new Map<string, readonly import('../types.ts').NamedVariantField[]>() : undefined;
    const inst: Extract<SemType, { kind: 'union' }> = {
      kind: 'union',
      area: entry.area,
      name: mangleGenericName(entry.name, typeArgs),
      displayName: `${entry.name}<${typeArgs.map(a => formatSemType(a)).join(', ')}>`,
      genericBaseName: entry.name,
      typeArgs,
      ...(entry.isRec ? { isRec: true } : {}),
      ...(entry.maxDepth !== undefined ? { maxDepth: entry.maxDepth } : {}),
      variants,
      ...(namedVariants !== undefined ? { namedVariants } : {}),
    };
    cache.set(cacheKey, inst);
    const subCache = new Map<SemType, SemType>([[entry.semType, inst]]);
    populateSubstitutedVariants(entry.semType, variants, namedVariants, subst, subCache);
    return inst;
  }
  if (entry.semType.kind === 'opaque') {
    const inst: Extract<SemType, { kind: 'opaque' }> = {
      kind: 'opaque',
      area: entry.area,
      name: mangleGenericName(entry.name, typeArgs),
      displayName: `${entry.name}<${typeArgs.map(a => formatSemType(a)).join(', ')}>`,
      genericBaseName: entry.name,
      typeArgs,
    };
    cache.set(cacheKey, inst);
    return inst;
  }
  const result = substituteSemType(entry.semType, subst);
  cache.set(cacheKey, result);
  return result;
}

function matchTypePattern(pat: SemType, actual: SemType, bound: Map<string, SemType>): void {
  if (actual.kind === 'error' || actual.kind === 'never') return;
  if (pat.kind === 'type_param') {
    const prev = bound.get(pat.name);
    bound.set(pat.name, prev === undefined ? actual : (lub(prev, actual) ?? prev));
    return;
  }
  if (pat.kind === 'option' && actual.kind === 'option') {
    matchTypePattern(pat.elem, actual.elem, bound);
    return;
  }
  if ((pat.kind === 'list' && actual.kind === 'list') || (pat.kind === 'set' && actual.kind === 'set')) {
    matchTypePattern(pat.elem, actual.elem, bound);
    return;
  }
  if (pat.kind === 'result' && actual.kind === 'result') {
    matchTypePattern(pat.ok, actual.ok, bound);
    matchTypePattern(pat.err, actual.err, bound);
    return;
  }
  if (pat.kind === 'map' && actual.kind === 'map') {
    matchTypePattern(pat.key, actual.key, bound);
    matchTypePattern(pat.value, actual.value, bound);
    return;
  }
  if (pat.kind === 'tuple' && actual.kind === 'tuple' && pat.elems.length === actual.elems.length) {
    pat.elems.forEach((pe, i) => matchTypePattern(pe, actual.elems[i]!, bound));
    return;
  }
  if (pat.kind === 'record' && actual.kind === 'record') {
    if (pat.typeArgs !== undefined && actual.typeArgs !== undefined && pat.genericBaseName === actual.genericBaseName) {
      pat.typeArgs.forEach((pa, i) => matchTypePattern(pa, actual.typeArgs![i]!, bound));
      return;
    }
    for (const [fn, ft] of pat.fields) {
      const af = actual.fields.get(fn);
      if (af !== undefined) matchTypePattern(ft, af, bound);
    }
    return;
  }
  if (pat.kind === 'union' && actual.kind === 'union' && pat.typeArgs !== undefined && actual.typeArgs !== undefined) {
    if ((pat.genericBaseName ?? pat.name) === (actual.genericBaseName ?? actual.name)) {
      pat.typeArgs.forEach((pa, i) => matchTypePattern(pa, actual.typeArgs![i]!, bound));
    }
  }
}

export function inferTypeParams(
  typeParams: readonly string[],
  paramTypes: readonly SemType[],
  argTypes: readonly SemType[],
  retPair?: { readonly pat: SemType; readonly expected?: SemType },
): readonly SemType[] | null {
  const bound = new Map<string, SemType>();
  for (let i = 0; i < Math.min(paramTypes.length, argTypes.length); i++) {
    matchTypePattern(paramTypes[i]!, argTypes[i]!, bound);
  }
  if (retPair?.expected !== undefined && retPair.expected.kind !== 'error') {
    matchTypePattern(retPair.pat, retPair.expected, bound);
  }
  const out: SemType[] = [];
  for (const tp of typeParams) {
    const resolved = bound.get(tp);
    if (resolved === undefined) return null;
    out.push(resolved);
  }
  return out;
}

export { checkGenericExpandingCycles, checkRecTypes, resolveRecTypeMaxDepths } from './generics-check.ts';
