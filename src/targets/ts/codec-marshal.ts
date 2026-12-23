import type { Expr } from '../../core/ast-expr.ts';
import {
  extractRawCodecOpts,
  mergeCodecOptions,
  parseAstCodecOpts,
  resolveCanonMemberName,
  resolveFieldOptionMode,
  resolveUnionVariantWireTag,
  resolveWireFieldName,
  resolveWireMemberName,
  type CodecOptions,
} from '../../core/config-codec.ts';
import type { CanonConfig } from '../../core/config.ts';
import type { AreaEnv, ProgramEnv } from '../../core/env.ts';
import { makeCanonMap, makeCanonSet, type CanonValue } from '../../core/eval/values.ts';
import { needsBoxedOption } from '../../core/ir/canonical.ts';
import { unwrapType, type NamedVariantField, type SemType } from '../../core/types.ts';

const HANDLE_RE = /^([A-Za-z_][A-Za-z0-9_]*)#([1-9][0-9]*)$/;
const UTF8_DECODER = new TextDecoder();
const UTF8_ENCODER = new TextEncoder();

/** Resolves effective `CodecOptions` across manifest `[codec]`, area `codec`, and clause `codec`. */
export function resolveEffectiveCodecOptions(
  config: CanonConfig,
  header: AreaEnv['header'],
  clause?: AreaEnv['header']['clauses'][number],
): CodecOptions {
  const areaCodecClause = header.clauses.find(c => c.kind === 'codec');
  return mergeCodecOptions(
    config.codec,
    parseAstCodecOpts(extractRawCodecOpts(areaCodecClause)),
    parseAstCodecOpts(extractRawCodecOpts(clause)),
  );
}

function resolveEnumMeta(
  t: Extract<SemType, { kind: 'enum' | 'lattice' | 'subset' }>,
  area: AreaEnv,
  program: ProgramEnv,
): { readonly area: string; readonly name: string; readonly members: readonly string[]; readonly isLattice: boolean } {
  if (t.kind === 'subset') {
    const parent = program.areas.get(t.parentEnum.area)?.types.get(t.parentEnum.name);
    if (parent !== undefined) {
      const pu = unwrapType(parent.semType);
      if (pu.kind === 'enum') {
        return { area: pu.area, name: pu.name, members: pu.members, isLattice: false };
      }
    }
    return { area: t.parentEnum.area, name: t.parentEnum.name, members: t.members, isLattice: false };
  }
  void area;
  return { area: t.area, name: t.name, members: t.members, isLattice: t.kind === 'lattice' };
}

function parseBigIntWire(raw: unknown, label: string): bigint {
  if (typeof raw === 'bigint') return raw;
  if (typeof raw === 'number') {
    if (!Number.isInteger(raw) || !Number.isSafeInteger(raw)) throw new Error(`Expected safe integer for ${label}, got ${String(raw)}`);
    return BigInt(raw);
  }
  if (raw instanceof Uint8Array) {
    return BigInt(UTF8_DECODER.decode(raw));
  }
  if (typeof raw === 'string' && /^-?[0-9]+$/.test(raw)) {
    return BigInt(raw);
  }
  throw new Error(`Cannot decode ${label} from ${typeof raw}`);
}

function toWireInt(bv: bigint, opts: CodecOptions): bigint | number {
  if (opts.int !== 'number') return bv;
  const n = Number(bv);
  if (!Number.isSafeInteger(n)) throw new Error(`Canon Int ${bv} exceeds JS safe integer range for int: "number"`);
  return n;
}

/** Converts an internal `CanonValue` into a TypeScript/wire value governed by `opts`. */
export function canonValueToWire(val: CanonValue, type: SemType, opts: CodecOptions, area: AreaEnv, program: ProgramEnv): unknown {
  const u = unwrapType(type);
  switch (u.kind) {
    case 'unit':
      return undefined;
    case 'bool':
      return val.kind === 'bool' ? val.value : false;
    case 'string':
    case 'refined':
      if (u.kind === 'refined' && u.base === 'int') {
        const bv = val.kind === 'int' ? val.value : 0n;
        return toWireInt(bv, opts);
      }
      return val.kind === 'string' ? val.value : '';
    case 'int': {
      const bv = val.kind === 'int' ? val.value : 0n;
      return toWireInt(bv, opts);
    }
    case 'duration': {
      const tv = val.kind === 'duration' ? val.ticks : 0n;
      return toWireInt(tv, opts);
    }
    case 'timestamp': {
      const tv = val.kind === 'timestamp' ? val.ticks : 0n;
      if (opts.wire === 'bytes') return UTF8_ENCODER.encode(tv.toString());
      if (opts.wire === 'string') return tv.toString();
      return toWireInt(tv, opts);
    }
    case 'opaque': {
      const id = val.kind === 'opaque_val' ? val.id : '';
      return opts.wire === 'bytes' ? UTF8_ENCODER.encode(id) : id;
    }
    case 'enum':
    case 'lattice':
    case 'subset':
      return val.kind === 'enum' || val.kind === 'lattice' ? resolveWireMemberName(val.member, opts) : '';
    case 'atom':
    case 'entity':
      return val.kind === 'handle' ? `${val.entityKind}#${val.id}` : '';
    case 'option':
      if (val.kind !== 'option' || val.value === null) {
        return opts.option === 'undefined' || opts.option === 'omit' ? undefined : null;
      }
      return canonValueToWire(val.value, u.elem, opts, area, program);
    case 'result': {
      if (val.kind !== 'result') return val;
      return { ok: val.ok, value: canonValueToWire(val.value, val.ok ? u.ok : u.err, opts, area, program) };
    }
    case 'list':
    case 'set':
      return val.kind === 'list' || val.kind === 'set' ? val.elements.map(el => canonValueToWire(el, u.elem, opts, area, program)) : [];
    case 'tuple':
      return val.kind === 'tuple' ? val.elements.map((el, i) => canonValueToWire(el, u.elems[i]!, opts, area, program)) : [];
    case 'map':
      return val.kind === 'map'
        ? val.entries.map(e => [
            canonValueToWire(e.key, u.key, opts, area, program),
            canonValueToWire(e.value, u.value, opts, area, program),
          ])
        : [];
    case 'record': {
      const rawMap = new Map<string, CanonValue>();
      if (val.kind === 'record') {
        for (const f of val.fields) rawMap.set(f.name, f.value);
      }
      const out: Record<string, unknown> = {};
      for (const [fn, ft] of u.fields) {
        const fv = rawMap.get(fn);
        if (fv !== undefined) {
          const wk = resolveWireFieldName(fn, opts);
          if (unwrapType(ft).kind === 'option' && (fv.kind !== 'option' || fv.value === null)) {
            const fMode = resolveFieldOptionMode(fn, wk, opts);
            if (fMode !== 'omit') out[wk] = fMode === 'undefined' ? undefined : null;
          } else {
            out[wk] = canonValueToWire(fv, ft, opts, area, program);
          }
        }
      }
      return out;
    }
    case 'union': {
      if (val.kind !== 'union') return val;
      const argTs = u.variants.get(val.variant) ?? [];
      const namedFields = u.namedVariants?.get(val.variant);
      const vCfg = opts.variants?.[val.variant];
      if (opts.union_style === 'untagged_exclusive') {
        if (namedFields !== undefined) {
          const out: Record<string, unknown> = {};
          namedFields.forEach((nf, i) => {
            const wk = resolveWireFieldName(nf.name, opts);
            const av = val.args[i];
            if (av === undefined) return;
            const uf = unwrapType(nf.type);
            if (uf.kind === 'option' && !needsBoxedOption(uf.elem) && (av.kind !== 'option' || av.value === null)) {
              const fMode = resolveFieldOptionMode(nf.name, wk, opts);
              if (fMode !== 'omit') out[wk] = fMode === 'undefined' ? undefined : null;
            } else {
              out[wk] = canonValueToWire(av, nf.type, opts, area, program);
            }
          });
          return out;
        }
        if (val.args.length === 0) return resolveUnionVariantWireTag(val.variant, opts);
        if (val.args.length === 1) return canonValueToWire(val.args[0]!, argTs[0]!, opts, area, program);
        return val.args.map((a, i) => canonValueToWire(a, argTs[i]!, opts, area, program));
      }
      if (vCfg !== undefined || namedFields !== undefined) {
        const tagField = vCfg?.tag_field ?? opts.tag_field ?? 'tag';
        const wireTag = vCfg?.tag ?? resolveUnionVariantWireTag(val.variant, opts);
        const out: Record<string, unknown> = { [tagField]: wireTag };
        if (namedFields !== undefined) {
          namedFields.forEach((nf, i) => {
            const fname = vCfg?.fields?.[i] ?? resolveWireFieldName(nf.name, opts);
            const av = val.args[i];
            if (av === undefined) return;
            const uf = unwrapType(nf.type);
            if (uf.kind === 'option' && !needsBoxedOption(uf.elem) && (av.kind !== 'option' || av.value === null)) {
              const fMode = resolveFieldOptionMode(nf.name, fname, opts);
              if (fMode !== 'omit') out[fname] = fMode === 'undefined' ? undefined : null;
            } else {
              out[fname] = canonValueToWire(av, nf.type, opts, area, program);
            }
          });
        } else {
          for (let i = 0; i < val.args.length && i < argTs.length; i++) {
            const fname = vCfg?.fields?.[i] ?? resolveWireFieldName(`arg${i}`, opts);
            out[fname] = canonValueToWire(val.args[i]!, argTs[i]!, opts, area, program);
          }
        }
        return out;
      }
      if (opts.tag_field !== undefined || opts.strip_prefix !== undefined) {
        const tagField = opts.tag_field ?? 'tag';
        const wireTag = resolveUnionVariantWireTag(val.variant, opts);
        if (val.args.length === 0) return { [tagField]: wireTag };
        const contentKey = opts.content_field ?? 'args';
        return { [tagField]: wireTag, [contentKey]: val.args.map((a, i) => canonValueToWire(a, argTs[i]!, opts, area, program)) };
      }
      if (val.args.length === 0) return { kind: val.variant };
      return { kind: val.variant, args: val.args.map((a, i) => canonValueToWire(a, argTs[i]!, opts, area, program)) };
    }
    default:
      return undefined;
  }
}

/** Decodes a wire TypeScript value governed by `opts` (or an oracle TS runtime value when `opts = {}`) into `CanonValue`. */
export function wireToCanonValue(raw: unknown, type: SemType, opts: CodecOptions, area: AreaEnv, program: ProgramEnv): CanonValue {
  const u = unwrapType(type);
  switch (u.kind) {
    case 'unit':
      return { kind: 'unit' };
    case 'bool':
      return { kind: 'bool', value: Boolean(raw) };
    case 'string':
      return { kind: 'string', value: String(raw) };
    case 'refined':
      if (u.base === 'int') return { kind: 'int', value: parseBigIntWire(raw, 'refined Int') };
      return { kind: 'string', value: String(raw) };
    case 'int':
      return { kind: 'int', value: parseBigIntWire(raw, 'Int') };
    case 'duration':
      return { kind: 'duration', ticks: parseBigIntWire(raw, 'Duration') };
    case 'timestamp':
      return { kind: 'timestamp', ticks: parseBigIntWire(raw, 'Timestamp') };
    case 'opaque': {
      const id = raw instanceof Uint8Array ? UTF8_DECODER.decode(raw) : String(raw);
      return { kind: 'opaque_val', area: u.area, typeName: u.name, id };
    }
    case 'enum':
    case 'lattice':
    case 'subset': {
      const meta = resolveEnumMeta(u, area, program);
      const member = resolveCanonMemberName(String(raw), meta.members, opts);
      const ord = meta.members.indexOf(member);
      const ordinal = ord >= 0 ? ord : 0;
      return meta.isLattice
        ? { kind: 'lattice', area: meta.area, name: meta.name, member, ordinal }
        : { kind: 'enum', area: meta.area, name: meta.name, member, ordinal };
    }
    case 'atom':
    case 'entity': {
      const s = String(raw);
      const m = HANDLE_RE.exec(s);
      if (m !== null) return { kind: 'handle', entityKind: m[1]!, id: Number(m[2]!) };
      throw new Error(`Invalid handle "${s}" for ${u.name}`);
    }
    case 'option': {
      if (raw === null || raw === undefined) return { kind: 'option', value: null };
      if (typeof raw === 'object' && 'tag' in raw) {
        const opt = raw as { readonly tag?: unknown; readonly value?: unknown };
        if (opt.tag === 'none') return { kind: 'option', value: null };
        if (opt.tag === 'some') return { kind: 'option', value: wireToCanonValue(opt.value, u.elem, opts, area, program) };
      }
      return { kind: 'option', value: wireToCanonValue(raw, u.elem, opts, area, program) };
    }
    case 'result': {
      const r = raw as { readonly ok?: unknown; readonly value?: unknown };
      const ok = Boolean(r.ok);
      return { kind: 'result', ok, value: wireToCanonValue(r.value, ok ? u.ok : u.err, opts, area, program) };
    }
    case 'list': {
      const arr = Array.isArray(raw) ? raw : [];
      return { kind: 'list', elements: arr.map(el => wireToCanonValue(el, u.elem, opts, area, program)) };
    }
    case 'set': {
      const arr = Array.isArray(raw) ? raw : raw instanceof Set ? [...raw] : [];
      return makeCanonSet(arr.map(el => wireToCanonValue(el, u.elem, opts, area, program)));
    }
    case 'tuple': {
      const arr = Array.isArray(raw) ? raw : [];
      return { kind: 'tuple', elements: u.elems.map((et, i) => wireToCanonValue(arr[i], et, opts, area, program)) };
    }
    case 'map': {
      const pairs: [unknown, unknown][] = Array.isArray(raw)
        ? (raw as [unknown, unknown][])
        : raw instanceof Map
          ? [...raw.entries()]
          : raw !== null && typeof raw === 'object'
            ? Object.entries(raw)
            : [];
      return makeCanonMap(
        pairs.map(([k, v]) => ({
          key: wireToCanonValue(k, u.key, opts, area, program),
          value: wireToCanonValue(v, u.value, opts, area, program),
        })),
      );
    }
    case 'record': {
      const obj = (raw ?? {}) as Record<string, unknown>;
      const fields: { name: string; value: CanonValue }[] = [];
      for (const [fn, ft] of u.fields) {
        const wk = resolveWireFieldName(fn, opts);
        fields.push({ name: fn, value: wireToCanonValue(obj[wk], ft, opts, area, program) });
      }
      return { kind: 'record', ...(u.name !== undefined ? { typeName: u.name } : {}), fields };
    }
    case 'union': {
      const variantsList = [...u.variants.entries()];
      if (opts.union_style === 'untagged_exclusive') {
        const matched = matchUntaggedVariant(u.name, raw, variantsList, u.namedVariants, opts, area, program);
        if (matched !== undefined) return matched;
        throw new Error(`Invalid untagged union "${u.name}"`);
      }
      const obj = (raw ?? {}) as Record<string, unknown>;
      for (let idx = 0; idx < variantsList.length; idx++) {
        const [vn, argTs] = variantsList[idx]!;
        const vCfg = opts.variants?.[vn];
        const namedFields = u.namedVariants?.get(vn);
        const useNewTag = vCfg !== undefined || namedFields !== undefined || opts.tag_field !== undefined || opts.strip_prefix !== undefined;
        const tagField = vCfg?.tag_field ?? (useNewTag ? (opts.tag_field ?? 'tag') : 'kind');
        const wireTag = vCfg?.tag ?? (useNewTag ? resolveUnionVariantWireTag(vn, opts) : vn);
        if (obj[tagField] !== wireTag) continue;
        if (namedFields !== undefined) {
          const args = namedFields.map((nf, i) => {
            const fname = vCfg?.fields?.[i] ?? resolveWireFieldName(nf.name, opts);
            const present = Object.prototype.hasOwnProperty.call(obj, fname);
            if (!present && nf.defaultValue !== undefined && opts.wire_require_defaults !== true) {
              return evalDefaultExprToCanon(nf.defaultValue, nf.type, area, program);
            }
            return wireToCanonValue(obj[fname], nf.type, opts, area, program);
          });
          return { kind: 'union', typeName: u.name, variant: vn, ordinal: idx, args };
        }
        if (vCfg !== undefined) {
          const args = argTs.map((at, i) => {
            const fname = vCfg.fields?.[i] ?? resolveWireFieldName(`arg${i}`, opts);
            return wireToCanonValue(obj[fname], at, opts, area, program);
          });
          return { kind: 'union', typeName: u.name, variant: vn, ordinal: idx, args };
        }
        const contentKey = opts.content_field ?? 'args';
        const rawArgs = Array.isArray(obj[contentKey]) ? obj[contentKey] : [];
        return {
          kind: 'union',
          typeName: u.name,
          variant: vn,
          ordinal: idx,
          args: argTs.map((at, i) => wireToCanonValue(rawArgs[i], at, opts, area, program)),
        };
      }
      const kind = String(obj.kind ?? '');
      const ord = variantsList.findIndex(([vn]) => vn === kind);
      const argTs = ord >= 0 ? variantsList[ord]![1] : [];
      const rawArgs = Array.isArray(obj.args) ? obj.args : [];
      return {
        kind: 'union',
        typeName: u.name,
        variant: kind,
        ordinal: ord >= 0 ? ord : 0,
        args: argTs.map((at, i) => wireToCanonValue(rawArgs[i], at, opts, area, program)),
      };
    }
    default:
      return { kind: 'unit' };
  }
}

function evalDefaultExprToCanon(expr: Expr, type: SemType, area: AreaEnv, program: ProgramEnv): CanonValue {
  let e = expr;
  while (e.kind === 'paren') e = e.inner;
  const u = unwrapType(type);
  switch (e.kind) {
    case 'bool': return { kind: 'bool', value: e.value };
    case 'int': return { kind: 'int', value: BigInt(e.value) };
    case 'string': return { kind: 'string', value: e.value };
    case 'unit': return { kind: 'unit' };
    case 'none': return { kind: 'option', value: null };
    case 'unary': {
      let op = e.operand;
      while (op.kind === 'paren') op = op.inner;
      if (e.op === '-' && op.kind === 'int') return { kind: 'int', value: -BigInt(op.value) };
      if (e.op === 'not' && op.kind === 'bool') return { kind: 'bool', value: !op.value };
      return { kind: 'unit' };
    }
    case 'ref': {
      const seg = e.name.segments[e.name.segments.length - 1]?.name ?? '';
      const target = u.kind === 'option' ? unwrapType(u.elem) : u;
      if (target.kind === 'enum' || target.kind === 'subset' || target.kind === 'lattice') {
        const meta = resolveEnumMeta(target, area, program);
        const ord = Math.max(0, meta.members.indexOf(seg));
        return meta.isLattice ? { kind: 'lattice', area: meta.area, name: meta.name, member: seg, ordinal: ord } : { kind: 'enum', area: meta.area, name: meta.name, member: seg, ordinal: ord };
      }
      if (target.kind === 'union') return { kind: 'union', typeName: target.name, variant: seg, ordinal: Math.max(0, [...target.variants.keys()].indexOf(seg)), args: [] };
      return { kind: 'string', value: seg };
    }
    case 'list_lit': return { kind: 'list', elements: e.elements.map(el => evalDefaultExprToCanon(el, u.kind === 'list' ? u.elem : { kind: 'unit' }, area, program)) };
    case 'set_lit': return makeCanonSet(e.elements.map(el => evalDefaultExprToCanon(el, u.kind === 'set' ? u.elem : { kind: 'unit' }, area, program)));
    case 'tuple_lit': return { kind: 'tuple', elements: e.elements.map((el, i) => evalDefaultExprToCanon(el, (u.kind === 'tuple' ? u.elems[i] : undefined) ?? { kind: 'unit' }, area, program)) };
    case 'record_lit': {
      const fMap = u.kind === 'record' ? u.fields : undefined;
      return { kind: 'record', ...(u.kind === 'record' && u.name !== undefined ? { typeName: u.name } : {}), fields: e.fields.map(f => ({ name: f.name.name, value: evalDefaultExprToCanon(f.value, fMap?.get(f.name.name) ?? { kind: 'unit' }, area, program) })) };
    }
    case 'named_variant_lit': {
      const vn = e.name.segments[e.name.segments.length - 1]?.name ?? '';
      const target = u.kind === 'option' ? unwrapType(u.elem) : u;
      if (target.kind !== 'union') return { kind: 'unit' };
      const initMap = new Map(e.fields.map(f => [f.name.name, f.value] as const));
      const args = (target.namedVariants?.get(vn) ?? []).map(nf => {
        const valExpr = initMap.get(nf.name) ?? nf.defaultValue;
        return valExpr !== undefined ? evalDefaultExprToCanon(valExpr, nf.type, area, program) : { kind: 'unit' as const };
      });
      return { kind: 'union', typeName: target.name, variant: vn, ordinal: Math.max(0, [...target.variants.keys()].indexOf(vn)), args };
    }
    default: return { kind: 'unit' };
  }
}

function matchUntaggedVariant(
  typeName: string,
  raw: unknown,
  variantsList: readonly (readonly [string, readonly SemType[]])[],
  namedVariants: ReadonlyMap<string, readonly NamedVariantField[]> | undefined,
  opts: CodecOptions,
  area: AreaEnv,
  program: ProgramEnv,
): CanonValue | undefined {
  const matches: CanonValue[] = [];
  const extraStrict = (opts.extra_keys ?? 'reject') === 'reject';
  const wireReqDefs = opts.wire_require_defaults === true;
  for (let idx = 0; idx < variantsList.length; idx++) {
    const [vn, argTs] = variantsList[idx]!;
    const namedFields = namedVariants?.get(vn);
    if (namedFields !== undefined) {
      if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) continue;
      const obj = raw as Record<string, unknown>;
      const allowed = new Set(namedFields.map(nf => resolveWireFieldName(nf.name, opts)));
      if (extraStrict && Object.keys(obj).some(k => !allowed.has(k))) continue;
      let ok = true;
      const args: CanonValue[] = [];
      for (const nf of namedFields) {
        const wk = resolveWireFieldName(nf.name, opts);
        const present = Object.prototype.hasOwnProperty.call(obj, wk);
        const uf = unwrapType(nf.type);
        const isOpt = uf.kind === 'option' && !needsBoxedOption(uf.elem);
        const fMode = isOpt ? resolveFieldOptionMode(nf.name, wk, opts) : (opts.option ?? 'null');
        const hasDef = nf.defaultValue !== undefined;
        if (!present) {
          if (hasDef && !wireReqDefs) {
            args.push(evalDefaultExprToCanon(nf.defaultValue!, nf.type, area, program));
          } else if (isOpt && (fMode === 'omit' || fMode === 'undefined' || fMode === 'nullish')) {
            args.push({ kind: 'option', value: null });
          } else {
            ok = false;
            break;
          }
        } else {
          try {
            args.push(wireToCanonValue(obj[wk], nf.type, opts, area, program));
          } catch {
            ok = false;
            break;
          }
        }
      }
      if (ok) matches.push({ kind: 'union', typeName, variant: vn, ordinal: idx, args });
      continue;
    }
    if (argTs.length === 0) {
      if (raw === resolveUnionVariantWireTag(vn, opts)) {
        matches.push({ kind: 'union', typeName, variant: vn, ordinal: idx, args: [] });
      }
      continue;
    }
    if (argTs.length === 1) {
      const u0 = unwrapType(argTs[0]!);
      if (u0.kind === 'string' && typeof raw !== 'string') continue;
      if (u0.kind === 'bool' && typeof raw !== 'boolean') continue;
      if ((u0.kind === 'int' || (u0.kind === 'refined' && u0.base === 'int')) && typeof raw !== 'number' && typeof raw !== 'bigint') continue;
      if (u0.kind === 'record' && (typeof raw !== 'object' || raw === null || Array.isArray(raw))) continue;
      try {
        matches.push({ kind: 'union', typeName, variant: vn, ordinal: idx, args: [wireToCanonValue(raw, argTs[0]!, opts, area, program)] });
      } catch {
        // non-matching branch
      }
      continue;
    }
    if (Array.isArray(raw) && raw.length === argTs.length) {
      try {
        const args = argTs.map((at, i) => wireToCanonValue(raw[i], at, opts, area, program));
        matches.push({ kind: 'union', typeName, variant: vn, ordinal: idx, args });
      } catch {
        // non-matching branch
      }
    }
  }
  if (matches.length === 1) return matches[0];
  if (matches.length > 1) throw new Error(`Ambiguous untagged union "${typeName}": matched ${matches.length} variants`);
  return undefined;
}

/** Marshals a TS oracle arbitrary value into its wire representation under `opts`. */
export function marshalOracleValueToWire(raw: unknown, type: SemType, opts: CodecOptions, area: AreaEnv, program: ProgramEnv): unknown {
  const canon = wireToCanonValue(raw, type, {}, area, program);
  return canonValueToWire(canon, type, opts, area, program);
}

/** Synchronous schema check for Zod `.safeParse()` or synchronous Standard Schema (`~standard`). Returns `null` if async or not a schema. */
export function validateAgainstBoundSchemaSync(
  schema: unknown,
  wireVal: unknown,
): { readonly ok: true } | { readonly ok: false; readonly message: string } | null {
  if (schema === null || typeof schema !== 'object') return null;
  if ('safeParse' in schema && typeof (schema as { readonly safeParse?: unknown }).safeParse === 'function') {
    const res = (schema as { readonly safeParse: (v: unknown) => unknown }).safeParse(wireVal) as {
      readonly success?: unknown;
      readonly error?: { readonly message?: unknown };
    };
    if (res !== null && typeof res === 'object' && res.success === true) return { ok: true };
    const msg =
      res !== null && typeof res === 'object' && res.error !== undefined
        ? String(res.error.message ?? 'Zod safeParse failed')
        : 'Zod safeParse failed';
    return { ok: false, message: msg };
  }
  if ('~standard' in schema) {
    const std = (schema as { readonly '~standard'?: { readonly validate?: (v: unknown) => unknown } })['~standard'];
    if (std !== undefined && std !== null && typeof std.validate === 'function') {
      const res = std.validate(wireVal);
      if (res !== null && typeof res === 'object' && typeof (res as { then?: unknown }).then === 'function') {
        return null;
      }
      const typed = res as { readonly issues?: readonly { readonly message?: unknown }[] } | null;
      if (typed !== null && typeof typed === 'object' && Array.isArray(typed.issues) && typed.issues.length > 0) {
        return { ok: false, message: typed.issues.map(i => String(i.message ?? 'Invalid value')).join('; ') };
      }
      return { ok: true };
    }
  }
  return null;
}

/** Returns `true` when `schema` exposes `.safeParse()` or `~standard.validate()`. */
export function isSchemaValidatorLike(schema: unknown): boolean {
  if (schema === null || typeof schema !== 'object') return false;
  if ('safeParse' in schema && typeof (schema as { readonly safeParse?: unknown }).safeParse === 'function') return true;
  const std = (schema as { readonly '~standard'?: { readonly validate?: unknown } })['~standard'];
  return std !== undefined && std !== null && typeof std.validate === 'function';
}

/** Validates `wireVal` against a bound runtime schema using Standard Schema (`~standard`) or Zod `.safeParse`. */
export async function validateAgainstBoundSchema(
  schema: unknown,
  wireVal: unknown,
): Promise<{ readonly ok: true } | { readonly ok: false; readonly message: string; readonly invalidInterface?: true }> {
  if (schema !== null && typeof schema === 'object' && '~standard' in schema) {
    const std = (schema as { readonly '~standard'?: { readonly validate?: (v: unknown) => unknown } })['~standard'];
    if (std !== undefined && std !== null && typeof std.validate === 'function') {
      const res = (await std.validate(wireVal)) as { readonly issues?: readonly { readonly message?: unknown }[] };
      if (res !== null && typeof res === 'object' && Array.isArray(res.issues) && res.issues.length > 0) {
        const msg = res.issues.map(iss => String(iss.message ?? 'Invalid value')).join('; ');
        return { ok: false, message: msg };
      }
      return { ok: true };
    }
  }
  if (schema !== null && typeof schema === 'object' && 'safeParse' in schema) {
    const sp = (schema as { readonly safeParse?: (v: unknown) => unknown }).safeParse;
    if (typeof sp === 'function') {
      const res = sp.call(schema, wireVal) as { readonly success?: unknown; readonly error?: { readonly message?: unknown } };
      if (res !== null && typeof res === 'object' && res.success === true) return { ok: true };
      const msg =
        res !== null && typeof res === 'object' && res.error !== undefined
          ? String(res.error.message ?? 'Zod safeParse failed')
          : 'Zod safeParse failed';
      return { ok: false, message: msg };
    }
  }
  return {
    ok: false,
    invalidInterface: true,
    message: 'Bound schema does not implement Standard Schema (~standard.validate) or .safeParse().',
  };
}
