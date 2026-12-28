import {
  decodeEnumWireToCanon,
  evalDefaultExprToCanon,
  isSchemaValidatorLike,
  matchUntaggedVariant,
  validateAgainstBoundSchema,
  validateAgainstBoundSchemaSync,
} from './codec-marshal-validate.ts';
import {
  decimalCanonToWire,
  formatIsoDurationTicks,
  intervalCanonToWire,
  parseIsoDurationTicks,
  parseIsoTimestampTicks,
  readRestEntriesFromWire,
  wireToDecimalCanon,
  wireToIntervalCanon,
  writeRestEntriesToWire,
} from './codec-marshal-v09.ts';
import {
  extractRawCodecOpts,
  mergeCodecOptions,
  parseAstCodecOpts,
  resolveFieldOptionMode,
  resolveUnionVariantWireTag,
  resolveWireFieldName,
  resolveWireMemberName,
  type CodecOptions,
} from '../../core/config-codec.ts';
import { codecForType, type AppCodecMeta } from '../../core/app-codec.ts';
import type { CanonConfig } from '../../core/config.ts';
import { resolveExternBytesEncoding } from '../../core/glue/extern-codec-plan.ts';
import type { AreaEnv, ProgramEnv } from '../../core/env.ts';
import { makeCanonMap, makeCanonSet, type CanonValue } from '../../core/eval/values.ts';
import { needsBoxedOption } from '../../core/ir/canonical.ts';
import { unwrapType, type SemType } from '../../core/types.ts';

export { isSchemaValidatorLike, validateAgainstBoundSchema, validateAgainstBoundSchemaSync };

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
): {
  readonly area: string;
  readonly name: string;
  readonly members: readonly string[];
  readonly isLattice: boolean;
  readonly intValues?: ReadonlyMap<string, number>;
} {
  if (t.kind === 'subset') {
    const parent = program.areas.get(t.parentEnum.area)?.types.get(t.parentEnum.name);
    if (parent !== undefined) {
      const pu = unwrapType(parent.semType);
      if (pu.kind === 'enum') {
        return {
          area: pu.area,
          name: pu.name,
          members: pu.members,
          isLattice: false,
          ...(pu.intValues !== undefined ? { intValues: pu.intValues } : {}),
        };
      }
    }
    return {
      area: t.parentEnum.area,
      name: t.parentEnum.name,
      members: t.members,
      isLattice: false,
      ...(t.intValues !== undefined ? { intValues: t.intValues } : {}),
    };
  }
  void area;
  return {
    area: t.area,
    name: t.name,
    members: t.members,
    isLattice: t.kind === 'lattice',
    ...(t.intValues !== undefined ? { intValues: t.intValues } : {}),
  };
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
export function canonValueToWire(
  val: CanonValue,
  type: SemType,
  opts: CodecOptions,
  area: AreaEnv,
  program: ProgramEnv,
  areaMeta?: AppCodecMeta,
): unknown {
  const effOpts = areaMeta !== undefined ? codecForType(type, areaMeta, opts) : opts;
  const sub = (v: CanonValue, t: SemType): unknown => canonValueToWire(v, t, opts, area, program, areaMeta);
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
        return toWireInt(bv, effOpts);
      }
      return val.kind === 'string' ? val.value : '';
    case 'bytes': {
      const rawBytes = val.kind === 'bytes' ? val.value : new Uint8Array();
      const enc = resolveExternBytesEncoding(effOpts);
      if (enc === 'hex') return Buffer.from(rawBytes).toString('hex');
      if (enc === 'base64' || enc === 'base64url') return Buffer.from(rawBytes).toString(enc);
      return new Uint8Array(rawBytes);
    }
    case 'int': {
      const bv = val.kind === 'int' ? val.value : 0n;
      return toWireInt(bv, effOpts);
    }
    case 'decimal':
      return decimalCanonToWire(val, u, effOpts);
    case 'interval':
      return intervalCanonToWire(val, u, sub);
    case 'duration': {
      const tv = val.kind === 'duration' ? val.ticks : 0n;
      if (effOpts.temporal === 'iso_string' || effOpts.temporal === 'temporal_api') return formatIsoDurationTicks(tv);
      if (effOpts.duration_int === 'bigint') return tv;
      return toWireInt(tv, effOpts);
    }
    case 'timestamp': {
      const tv = val.kind === 'timestamp' ? val.ticks : 0n;
      if (effOpts.temporal === 'iso_string' || effOpts.temporal === 'temporal_api') return new Date(Number(tv)).toISOString();
      if (effOpts.wire === 'bytes') return UTF8_ENCODER.encode(tv.toString());
      if (effOpts.wire === 'string') return tv.toString();
      if (effOpts.timestamp_int === 'bigint') return tv;
      return toWireInt(tv, effOpts);
    }
    case 'opaque': {
      const id = val.kind === 'opaque_val' ? val.id : '';
      return effOpts.wire === 'bytes' ? UTF8_ENCODER.encode(id) : id;
    }
    case 'enum':
    case 'lattice':
    case 'subset':
      if (val.kind === 'enum' || val.kind === 'lattice') {
        if (u.intValues !== undefined) return (val.kind === 'enum' ? val.intValue : undefined) ?? u.intValues.get(val.member) ?? 0;
        return resolveWireMemberName(val.member, effOpts);
      }
      return '';
    case 'atom':
    case 'entity':
      return val.kind === 'handle' ? `${val.entityKind}#${val.id}` : '';
    case 'option':
      if (needsBoxedOption(u.elem)) {
        if (val.kind !== 'option' || val.value === null) return { tag: 'none' };
        return { tag: 'some', value: sub(val.value, u.elem) };
      }
      if (val.kind !== 'option' || val.value === null) {
        return effOpts.option === 'undefined' || effOpts.option === 'omit' ? undefined : null;
      }
      return sub(val.value, u.elem);
    case 'result': {
      if (val.kind !== 'result') return val;
      return { ok: val.ok, value: sub(val.value, val.ok ? u.ok : u.err) };
    }
    case 'list':
    case 'set':
      return val.kind === 'list' || val.kind === 'set' ? val.elements.map(el => sub(el, u.elem)) : [];
    case 'tuple':
      return val.kind === 'tuple' ? val.elements.map((el, i) => sub(el, u.elems[i]!)) : [];
    case 'map':
      return val.kind === 'map' ? val.entries.map(e => [sub(e.key, u.key), sub(e.value, u.value)]) : [];
    case 'record': {
      const rawMap = new Map<string, CanonValue>();
      if (val.kind === 'record') {
        for (const f of val.fields) rawMap.set(f.name, f.value);
      }
      const out: Record<string, unknown> = {};
      const rest = u.restField;
      for (const [fn, ft] of u.fields) {
        if (rest !== undefined && fn === rest.name) continue;
        const fv = rawMap.get(fn);
        if (fv !== undefined) {
          const wk = resolveWireFieldName(fn, effOpts);
          const uf = unwrapType(ft);
          if (uf.kind === 'option' && !needsBoxedOption(uf.elem) && (fv.kind !== 'option' || fv.value === null)) {
            const fMode = resolveFieldOptionMode(fn, wk, effOpts);
            if (fMode !== 'omit') out[wk] = fMode === 'undefined' ? undefined : null;
          } else {
            out[wk] = sub(fv, ft);
          }
        }
      }
      if (rest !== undefined) {
        writeRestEntriesToWire(out, rawMap.get(rest.name), rest, sub);
      }
      return out;
    }
    case 'union': {
      if (val.kind !== 'union') return val;
      const argTs = u.variants.get(val.variant) ?? [];
      const namedFields = u.namedVariants?.get(val.variant);
      const vCfg = effOpts.variants?.[val.variant];
      if (effOpts.union_style === 'untagged_exclusive' || effOpts.union_style === 'untagged') {
        if (namedFields !== undefined) {
          const out: Record<string, unknown> = {};
          namedFields.forEach((nf, i) => {
            const wk = resolveWireFieldName(nf.name, effOpts);
            const av = val.args[i];
            if (av === undefined) return;
            const uf = unwrapType(nf.type);
            if (uf.kind === 'option' && !needsBoxedOption(uf.elem) && (av.kind !== 'option' || av.value === null)) {
              const fMode = resolveFieldOptionMode(nf.name, wk, effOpts);
              if (fMode !== 'omit') out[wk] = fMode === 'undefined' ? undefined : null;
            } else {
              out[wk] = sub(av, nf.type);
            }
          });
          return out;
        }
        if (val.args.length === 0) return resolveUnionVariantWireTag(val.variant, effOpts);
        if (val.args.length === 1) return sub(val.args[0]!, argTs[0]!);
        return val.args.map((a, i) => sub(a, argTs[i]!));
      }
      if (vCfg !== undefined || namedFields !== undefined) {
        const tagField = vCfg?.tag_field ?? effOpts.tag_field ?? 'tag';
        const wireTag = vCfg?.tag ?? resolveUnionVariantWireTag(val.variant, effOpts);
        const out: Record<string, unknown> = { [tagField]: wireTag };
        if (namedFields !== undefined) {
          namedFields.forEach((nf, i) => {
            const fname = vCfg?.fields?.[i] ?? resolveWireFieldName(nf.name, effOpts);
            const av = val.args[i];
            if (av === undefined) return;
            const uf = unwrapType(nf.type);
            if (uf.kind === 'option' && !needsBoxedOption(uf.elem) && (av.kind !== 'option' || av.value === null)) {
              const fMode = resolveFieldOptionMode(nf.name, fname, effOpts);
              if (fMode !== 'omit') out[fname] = fMode === 'undefined' ? undefined : null;
            } else {
              out[fname] = sub(av, nf.type);
            }
          });
        } else {
          for (let i = 0; i < val.args.length && i < argTs.length; i++) {
            const fname = vCfg?.fields?.[i] ?? resolveWireFieldName(`arg${i}`, effOpts);
            out[fname] = sub(val.args[i]!, argTs[i]!);
          }
        }
        return out;
      }
      if (effOpts.tag_field !== undefined || effOpts.strip_prefix !== undefined) {
        const tagField = effOpts.tag_field ?? 'tag';
        const wireTag = resolveUnionVariantWireTag(val.variant, effOpts);
        if (val.args.length === 0) return { [tagField]: wireTag };
        const contentKey = effOpts.content_field ?? 'args';
        return { [tagField]: wireTag, [contentKey]: val.args.map((a, i) => sub(a, argTs[i]!)) };
      }
      if (val.args.length === 0) return { kind: val.variant };
      return { kind: val.variant, args: val.args.map((a, i) => sub(a, argTs[i]!)) };
    }
    case 'type_param':
      if (val.kind === 'bytes') return new Uint8Array(val.value);
      if (val.kind === 'int') return toWireInt(val.value, effOpts);
      if (val.kind === 'string') return val.value;
      if (val.kind === 'bool') return val.value;
      if (val.kind === 'unit') return undefined;
      return undefined;
    default:
      return undefined;
  }
}

/** Decodes a TS oracle runtime value (where numeric enums are member-name strings) into `CanonValue`. */
export function oracleToCanonValue(raw: unknown, type: SemType, area: AreaEnv, program: ProgramEnv): CanonValue {
  return wireToCanonValue(raw, type, {}, area, program, true);
}

/** Decodes a wire TypeScript value governed by `opts` into `CanonValue` (pass `fromOracle = true` for TS oracle runtime values). */
export function wireToCanonValue(
  raw: unknown,
  type: SemType,
  opts: CodecOptions,
  area: AreaEnv,
  program: ProgramEnv,
  fromOracle = false,
  areaMeta?: AppCodecMeta,
): CanonValue {
  const effOpts = areaMeta !== undefined ? codecForType(type, areaMeta, opts) : opts;
  const rec = (v: unknown, t: SemType): CanonValue => wireToCanonValue(v, t, opts, area, program, fromOracle, areaMeta);
  const u = unwrapType(type);
  switch (u.kind) {
    case 'unit':
      return { kind: 'unit' };
    case 'bool':
      return { kind: 'bool', value: Boolean(raw) };
    case 'string':
      return { kind: 'string', value: String(raw) };
    case 'bytes': {
      if (raw instanceof Uint8Array) return { kind: 'bytes', value: new Uint8Array(raw) };
      if (typeof raw === 'string' && effOpts.bytes_encoding === 'hex') {
        if (!/^(?:[0-9a-fA-F]{2})*$/.test(raw)) throw new Error('Invalid hex Bytes value');
        return { kind: 'bytes', value: new Uint8Array(Buffer.from(raw, 'hex')) };
      }
      if (typeof raw === 'string' && (effOpts.bytes_encoding === 'base64' || effOpts.bytes_encoding === 'base64url')) {
        return { kind: 'bytes', value: new Uint8Array(Buffer.from(raw, effOpts.bytes_encoding)) };
      }
      throw new Error(`Expected Uint8Array for Bytes, got ${typeof raw}`);
    }
    case 'refined':
      if (u.base === 'int') return { kind: 'int', value: parseBigIntWire(raw, 'refined Int') };
      return { kind: 'string', value: String(raw) };
    case 'int':
      return { kind: 'int', value: parseBigIntWire(raw, 'Int') };
    case 'decimal':
      return wireToDecimalCanon(raw, u);
    case 'interval':
      return wireToIntervalCanon(raw, u, rec);
    case 'duration':
      if (typeof raw === 'string' && (effOpts.temporal === 'iso_string' || effOpts.temporal === 'temporal_api')) {
        return { kind: 'duration', ticks: parseIsoDurationTicks(raw) };
      }
      return { kind: 'duration', ticks: parseBigIntWire(raw, 'Duration') };
    case 'timestamp':
      if (
        typeof raw === 'object' &&
        raw !== null &&
        'epochNanoseconds' in raw &&
        typeof (raw as { epochNanoseconds: unknown }).epochNanoseconds === 'bigint'
      ) {
        return { kind: 'timestamp', ticks: (raw as { epochNanoseconds: bigint }).epochNanoseconds / 1_000_000n };
      }
      if (typeof raw === 'string' && (effOpts.temporal === 'iso_string' || effOpts.temporal === 'temporal_api')) {
        return { kind: 'timestamp', ticks: parseIsoTimestampTicks(raw) };
      }
      return { kind: 'timestamp', ticks: parseBigIntWire(raw, 'Timestamp') };
    case 'opaque': {
      const id = raw instanceof Uint8Array ? UTF8_DECODER.decode(raw) : String(raw);
      return { kind: 'opaque_val', area: u.area, typeName: u.name, id };
    }
    case 'enum':
    case 'lattice':
    case 'subset':
      return decodeEnumWireToCanon(raw, resolveEnumMeta(u, area, program), effOpts, fromOracle);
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
        if (opt.tag === 'some') return { kind: 'option', value: rec(opt.value, u.elem) };
      }
      return { kind: 'option', value: rec(raw, u.elem) };
    }
    case 'result': {
      const r = raw as { readonly ok?: unknown; readonly value?: unknown };
      const ok = Boolean(r.ok);
      return { kind: 'result', ok, value: rec(r.value, ok ? u.ok : u.err) };
    }
    case 'list': {
      const arr = Array.isArray(raw) ? raw : [];
      return { kind: 'list', elements: arr.map(el => rec(el, u.elem)) };
    }
    case 'set': {
      const arr = Array.isArray(raw) ? raw : raw instanceof Set ? [...raw] : [];
      return makeCanonSet(arr.map(el => rec(el, u.elem)));
    }
    case 'tuple': {
      const arr = Array.isArray(raw) ? raw : [];
      return { kind: 'tuple', elements: u.elems.map((et, i) => rec(arr[i], et)) };
    }
    case 'map': {
      const pairs: [unknown, unknown][] = Array.isArray(raw)
        ? (raw as [unknown, unknown][])
        : raw instanceof Map
          ? [...raw.entries()]
          : raw !== null && typeof raw === 'object'
            ? Object.entries(raw)
            : [];
      return makeCanonMap(pairs.map(([k, v]) => ({ key: rec(k, u.key), value: rec(v, u.value) })));
    }
    case 'record': {
      const obj = (raw ?? {}) as Record<string, unknown>;
      const rest = u.restField;
      const fixedWireKeys = new Set<string>();
      for (const [fn] of u.fields) {
        if (rest !== undefined && fn === rest.name) continue;
        fixedWireKeys.add(resolveWireFieldName(fn, effOpts));
      }
      const fields: { name: string; value: CanonValue }[] = [];
      for (const [fn, ft] of u.fields) {
        if (rest !== undefined && fn === rest.name) {
          fields.push({ name: fn, value: readRestEntriesFromWire(obj, fixedWireKeys, rest, rec) });
          continue;
        }
        const wk = resolveWireFieldName(fn, effOpts);
        fields.push({ name: fn, value: rec(obj[wk], ft) });
      }
      return { kind: 'record', ...(u.name !== undefined ? { typeName: u.name } : {}), fields };
    }
    case 'union': {
      const variantsList = [...u.variants.entries()];
      if (effOpts.union_style === 'untagged_exclusive' || effOpts.union_style === 'untagged') {
        const subDecode = (v: unknown, t: SemType, o: CodecOptions, a: AreaEnv, p: ProgramEnv) =>
          wireToCanonValue(v, t, o, a, p, fromOracle, areaMeta);
        const matched = matchUntaggedVariant(
          u.name,
          raw,
          variantsList,
          u.namedVariants,
          effOpts,
          area,
          program,
          subDecode,
          resolveEnumMeta,
        );
        if (matched !== undefined) return matched;
        throw new Error(`Invalid untagged union "${u.name}"`);
      }
      const obj = (raw ?? {}) as Record<string, unknown>;
      for (let idx = 0; idx < variantsList.length; idx++) {
        const [vn, argTs] = variantsList[idx]!;
        const vCfg = effOpts.variants?.[vn];
        const namedFields = u.namedVariants?.get(vn);
        const useNewTag =
          vCfg !== undefined || namedFields !== undefined || effOpts.tag_field !== undefined || effOpts.strip_prefix !== undefined;
        const tagField = vCfg?.tag_field ?? (useNewTag ? (effOpts.tag_field ?? 'tag') : 'kind');
        const wireTag = vCfg?.tag ?? (useNewTag ? resolveUnionVariantWireTag(vn, effOpts) : vn);
        if (obj[tagField] !== wireTag) continue;
        if (namedFields !== undefined) {
          const args = namedFields.map((nf, i) => {
            const fname = vCfg?.fields?.[i] ?? resolveWireFieldName(nf.name, effOpts);
            const present = Object.prototype.hasOwnProperty.call(obj, fname);
            if (!present && nf.defaultValue !== undefined && effOpts.wire_require_defaults !== true) {
              return evalDefaultExprToCanon(nf.defaultValue, nf.type, area, program, `${u.name}.${vn}`, nf.name);
            }
            return rec(obj[fname], nf.type);
          });
          return { kind: 'union', typeName: u.name, variant: vn, ordinal: idx, args };
        }
        if (vCfg !== undefined) {
          const args = argTs.map((at, i) => rec(obj[vCfg.fields?.[i] ?? resolveWireFieldName(`arg${i}`, effOpts)], at));
          return { kind: 'union', typeName: u.name, variant: vn, ordinal: idx, args };
        }
        const contentKey = effOpts.content_field ?? 'args';
        const rawArgs = Array.isArray(obj[contentKey]) ? obj[contentKey] : [];
        return { kind: 'union', typeName: u.name, variant: vn, ordinal: idx, args: argTs.map((at, i) => rec(rawArgs[i], at)) };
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
        args: argTs.map((at, i) => rec(rawArgs[i], at)),
      };
    }
    case 'type_param':
      if (raw instanceof Uint8Array) return { kind: 'bytes', value: new Uint8Array(raw) };
      if (typeof raw === 'bigint') return { kind: 'int', value: raw };
      if (typeof raw === 'number' && Number.isSafeInteger(raw)) return { kind: 'int', value: BigInt(raw) };
      if (typeof raw === 'string') return { kind: 'string', value: raw };
      if (typeof raw === 'boolean') return { kind: 'bool', value: raw };
      return { kind: 'unit' };
    default:
      return { kind: 'unit' };
  }
}

/** Marshals a TS oracle arbitrary value into its wire representation under `opts`. */
export function marshalOracleValueToWire(raw: unknown, type: SemType, opts: CodecOptions, area: AreaEnv, program: ProgramEnv): unknown {
  const canon = oracleToCanonValue(raw, type, area, program);
  return canonValueToWire(canon, type, opts, area, program);
}
