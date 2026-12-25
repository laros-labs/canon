import { AdapterDiagnosticError } from '../../core/adapter.ts';
import {
  resolveCanonMemberName,
  resolveFieldOptionMode,
  resolveWireFieldName,
  resolveWireMemberName,
  type CodecOptions,
} from '../../core/config-codec.ts';
import type { ProgramEnv } from '../../core/env.ts';
import { formatDecimal, parseDecimalFixed, type CanonDecimal } from '../../core/eval/decimal.ts';
import { needsBoxedOption } from '../../core/ir/canonical.ts';
import { unwrapType, type SemType } from '../../core/types.ts';
import { compareOracleByType } from './adapter-codec-helpers.ts';

const UTF8_DECODER = new TextDecoder();
const UTF8_ENCODER = new TextEncoder();

function resolveEnumMembers(t: Extract<SemType, { kind: 'enum' | 'lattice' | 'subset' }>, program: ProgramEnv): readonly string[] {
  if (t.kind === 'subset') {
    const parent = program.areas.get(t.parentEnum.area)?.types.get(t.parentEnum.name);
    if (parent !== undefined) {
      const pu = unwrapType(parent.semType);
      if (pu.kind === 'enum') return pu.members;
    }
  }
  return t.members;
}

function resolveEnumIntValues(
  t: Extract<SemType, { kind: 'enum' | 'lattice' | 'subset' }>,
  program: ProgramEnv,
): ReadonlyMap<string, number> | undefined {
  if (t.intValues !== undefined) return t.intValues;
  if (t.kind === 'subset') {
    const parent = program.areas.get(t.parentEnum.area)?.types.get(t.parentEnum.name);
    if (parent !== undefined) {
      const pu = unwrapType(parent.semType);
      if (pu.kind === 'enum' && pu.intValues !== undefined) return pu.intValues;
    }
  }
  return undefined;
}

function toWireInt(bv: bigint, opts: CodecOptions, label: string): bigint | number {
  if (opts.int !== 'number') return bv;
  const n = Number(bv);
  if (!Number.isSafeInteger(n)) {
    throw new AdapterDiagnosticError('E506', `Canon ${label} ${bv} exceeds JS safe integer range for int: "number".`);
  }
  return n;
}

function fromWireInt(raw: unknown, label: string): bigint {
  if (typeof raw === 'bigint') return raw;
  if (typeof raw === 'number') {
    if (!Number.isInteger(raw) || !Number.isSafeInteger(raw)) {
      throw new AdapterDiagnosticError('E506', `Expected safe integer for ${label}, got ${String(raw)}.`);
    }
    return BigInt(raw);
  }
  throw new AdapterDiagnosticError('E506', `Expected integer for ${label}, got ${typeof raw}.`);
}

function isOracleNone(val: unknown, optType: Extract<SemType, { kind: 'option' }>): boolean {
  if (val === null || val === undefined) return true;
  if (needsBoxedOption(optType.elem) && typeof val === 'object' && 'tag' in val) {
    return (val as { readonly tag?: unknown }).tag === 'none';
  }
  return false;
}

/** Marshals an internal TS oracle value into its wire representation under `opts`. */
export function oracleToWireValue(val: unknown, type: SemType, opts: CodecOptions, program: ProgramEnv, label = 'value'): unknown {
  const u = unwrapType(type);
  switch (u.kind) {
    case 'unit':
      return undefined;
    case 'bool':
    case 'string':
    case 'atom':
    case 'entity':
      return val;
    case 'refined':
      if (u.base === 'int') return typeof val === 'bigint' ? toWireInt(val, opts, label) : val;
      return val;
    case 'int':
    case 'duration':
      return typeof val === 'bigint' ? toWireInt(val, opts, label) : val;
    case 'decimal': {
      if (typeof val === 'object' && val !== null && 'mantissa' in val && 'scale' in val) {
        return formatDecimal(val as CanonDecimal);
      }
      return val;
    }
    case 'interval': {
      if (val === null || typeof val !== 'object') return val;
      const iv = val as { readonly start: unknown; readonly end: unknown };
      return {
        start: oracleToWireValue(iv.start, u.elem, opts, program, `${label}.start`),
        end: oracleToWireValue(iv.end, u.elem, opts, program, `${label}.end`),
      };
    }
    case 'timestamp': {
      const bv = typeof val === 'bigint' ? val : 0n;
      if (opts.wire === 'bytes') return UTF8_ENCODER.encode(bv.toString());
      if (opts.wire === 'string') return bv.toString();
      return toWireInt(bv, opts, label);
    }
    case 'opaque':
      return opts.wire === 'bytes' && typeof val === 'string' ? UTF8_ENCODER.encode(val) : val;
    case 'enum':
    case 'lattice':
    case 'subset': {
      const intVals = resolveEnumIntValues(u, program);
      if (intVals !== undefined && typeof val === 'string') {
        const iv = intVals.get(val);
        if (iv === undefined) throw new AdapterDiagnosticError('E506', `Unknown numeric enum member "${val}" for ${label}.`);
        return iv;
      }
      return typeof val === 'string' ? resolveWireMemberName(val, opts) : val;
    }
    case 'option': {
      const boxed = needsBoxedOption(u.elem);
      if (isOracleNone(val, u)) {
        if (boxed) return { tag: 'none' };
        return opts.option === 'undefined' || opts.option === 'omit' ? undefined : null;
      }
      const inner =
        boxed && typeof val === 'object' && val !== null && 'tag' in val ? (val as unknown as { readonly value: unknown }).value : val;
      const encoded = oracleToWireValue(inner, u.elem, opts, program, label);
      return boxed ? { tag: 'some', value: encoded } : encoded;
    }
    case 'result': {
      if (val === null || typeof val !== 'object') return val;
      const r = val as { readonly ok: boolean; readonly value: unknown };
      return { ok: r.ok, value: oracleToWireValue(r.value, r.ok ? u.ok : u.err, opts, program, `${label}.value`) };
    }
    case 'list':
    case 'set':
      if (Array.isArray(val)) return val.map((el, i) => oracleToWireValue(el, u.elem, opts, program, `${label}[${i}]`));
      if (val instanceof Set) return [...val].map((el, i) => oracleToWireValue(el, u.elem, opts, program, `${label}[${i}]`));
      return val;
    case 'tuple':
      return Array.isArray(val) ? u.elems.map((et, i) => oracleToWireValue(val[i], et, opts, program, `${label}[${i}]`)) : val;
    case 'map': {
      const pairs = val instanceof Map ? [...val.entries()] : Array.isArray(val) ? (val as readonly [unknown, unknown][]) : null;
      if (pairs === null) return val;
      return pairs.map(([k, v]) => [
        oracleToWireValue(k, u.key, opts, program, `${label}.key`),
        oracleToWireValue(v, u.value, opts, program, `${label}.value`),
      ]);
    }
    case 'record': {
      if (val === null || typeof val !== 'object') return val;
      const obj = val as Record<string, unknown>;
      const out: Record<string, unknown> = {};
      for (const [fn, ft] of u.fields) {
        const fv = obj[fn];
        const wk = resolveWireFieldName(fn, opts);
        const uft = unwrapType(ft);
        if (uft.kind === 'option' && !needsBoxedOption(uft.elem) && isOracleNone(fv, uft)) {
          const fMode = resolveFieldOptionMode(fn, wk, opts);
          if (fMode !== 'omit') out[wk] = fMode === 'undefined' ? undefined : null;
        } else {
          out[wk] = oracleToWireValue(fv, ft, opts, program, `${label}.${fn}`);
        }
      }
      return out;
    }
    case 'union': {
      if (val === null || typeof val !== 'object') return val;
      const obj = val as Record<string, unknown>;
      const variant = String(obj.kind ?? '');
      const argTs = u.variants.get(variant) ?? [];
      const namedFields = u.namedVariants?.get(variant);
      const rawArgs = Array.isArray(obj.args) ? obj.args : [];
      const vCfg = opts.variants?.[variant];
      if (namedFields !== undefined) {
        const tagField = vCfg?.tag_field ?? 'kind';
        const tagVal = vCfg?.tag ?? variant;
        const out: Record<string, unknown> = { [tagField]: tagVal };
        for (let i = 0; i < namedFields.length; i++) {
          const nf = namedFields[i]!;
          const wf = vCfg?.fields?.[i] ?? resolveWireFieldName(nf.name, opts);
          const fv = Array.isArray(obj.args) ? rawArgs[i] : obj[nf.name];
          const uft = unwrapType(nf.type);
          if (uft.kind === 'option' && !needsBoxedOption(uft.elem) && isOracleNone(fv, uft)) {
            const fMode = resolveFieldOptionMode(nf.name, wf, opts);
            if (fMode !== 'omit') out[wf] = fMode === 'undefined' ? undefined : null;
          } else {
            out[wf] = oracleToWireValue(fv, nf.type, opts, program, `${label}.${nf.name}`);
          }
        }
        return out;
      }
      if (vCfg !== undefined) {
        const out: Record<string, unknown> = { [vCfg.tag_field]: vCfg.tag };
        for (let i = 0; i < argTs.length; i++) {
          const fname = vCfg.fields?.[i] ?? resolveWireFieldName(`arg${i}`, opts);
          out[fname] = oracleToWireValue(rawArgs[i], argTs[i]!, opts, program, `${label}.${fname}`);
        }
        return out;
      }
      if (argTs.length === 0) return { kind: variant };
      return { kind: variant, args: argTs.map((at, i) => oracleToWireValue(rawArgs[i], at, opts, program, `${label}.args[${i}]`)) };
    }
    default:
      return val;
  }
}

export interface WireDecodeContext {
  readonly opts: CodecOptions;
  readonly program: ProgramEnv;
  readonly label?: string;
}

/** Strictly decodes a wire TS value governed by `ctx.opts` back into an internal TS oracle value. */
export function wireToOracleValue(raw: unknown, type: SemType, ctx: WireDecodeContext): unknown {
  const { opts, program, label = 'value' } = ctx;
  const sub = (v: unknown, t: SemType, subLabel: string): unknown => wireToOracleValue(v, t, { opts, program, label: subLabel });
  const u = unwrapType(type);
  switch (u.kind) {
    case 'unit':
      if (raw !== undefined && raw !== null) {
        throw new AdapterDiagnosticError('E506', `Expected unit (undefined/null) for ${label}, got ${typeof raw}.`);
      }
      return undefined;
    case 'bool':
      if (typeof raw !== 'boolean') {
        throw new AdapterDiagnosticError('E506', `Expected boolean for ${label}, got ${typeof raw}.`);
      }
      return raw;
    case 'string':
      if (typeof raw !== 'string') {
        throw new AdapterDiagnosticError('E506', `Expected string for ${label}, got ${typeof raw}.`);
      }
      return raw;
    case 'refined':
      if (u.base === 'int') return fromWireInt(raw, label);
      if (typeof raw !== 'string') {
        throw new AdapterDiagnosticError('E506', `Expected string for ${label}, got ${typeof raw}.`);
      }
      return raw;
    case 'int':
    case 'duration':
      return fromWireInt(raw, label);
    case 'decimal': {
      if (typeof raw === 'string') {
        try {
          return parseDecimalFixed(raw, u.precision, u.scale);
        } catch (err) {
          throw new AdapterDiagnosticError('E506', `Invalid decimal for ${label}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      throw new AdapterDiagnosticError('E506', `Expected decimal string for ${label}, got ${typeof raw}.`);
    }
    case 'interval': {
      if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
        throw new AdapterDiagnosticError('E506', `Expected Interval object { start, end } for ${label}.`);
      }
      const iv = raw as Record<string, unknown>;
      if (!Object.prototype.hasOwnProperty.call(iv, 'start') || !Object.prototype.hasOwnProperty.call(iv, 'end')) {
        throw new AdapterDiagnosticError('E506', `Interval for ${label} requires both "start" and "end" fields.`);
      }
      const start = sub(iv.start, u.elem, `${label}.start`);
      const end = sub(iv.end, u.elem, `${label}.end`);
      const enumLookup = (en: Extract<SemType, { kind: 'enum' | 'lattice' | 'subset' }>) => resolveEnumMembers(en, program);
      if (compareOracleByType(start, end, u.elem, enumLookup) > 0) {
        throw new AdapterDiagnosticError('E506', `Invalid Interval for ${label}: start > end.`);
      }
      return { start, end };
    }
    case 'timestamp': {
      if (opts.wire === 'bytes' && raw instanceof Uint8Array) {
        const s = UTF8_DECODER.decode(raw);
        if (!/^-?[0-9]+$/.test(s)) throw new AdapterDiagnosticError('E506', `Invalid timestamp bytes for ${label}.`);
        return BigInt(s);
      }
      if (opts.wire === 'string' && typeof raw === 'string') {
        if (!/^-?[0-9]+$/.test(raw)) throw new AdapterDiagnosticError('E506', `Invalid timestamp string for ${label}.`);
        return BigInt(raw);
      }
      return fromWireInt(raw, label);
    }
    case 'opaque':
      if (raw instanceof Uint8Array) return UTF8_DECODER.decode(raw);
      if (typeof raw === 'string') return raw;
      throw new AdapterDiagnosticError('E506', `Expected opaque string/bytes for ${label}, got ${typeof raw}.`);
    case 'enum':
    case 'lattice':
    case 'subset': {
      const intVals = resolveEnumIntValues(u, program);
      if (intVals !== undefined) {
        if (typeof raw !== 'number' || !Number.isSafeInteger(raw)) {
          throw new AdapterDiagnosticError('E506', `Expected integer for numeric enum ${label}, got ${typeof raw}.`);
        }
        const found = resolveEnumMembers(u, program).find(m => intVals.get(m) === raw);
        if (found === undefined) {
          throw new AdapterDiagnosticError('E506', `Integer ${raw} is not a valid member of numeric enum ${label}.`);
        }
        return found;
      }
      if (typeof raw !== 'string') {
        throw new AdapterDiagnosticError('E506', `Expected enum string for ${label}, got ${typeof raw}.`);
      }
      return resolveCanonMemberName(raw, resolveEnumMembers(u, program), opts);
    }
    case 'atom':
    case 'entity':
      if (typeof raw !== 'string') {
        throw new AdapterDiagnosticError('E506', `Expected handle string for ${label}, got ${typeof raw}.`);
      }
      return raw;
    case 'option': {
      const boxed = needsBoxedOption(u.elem);
      if (raw === null || raw === undefined) return boxed ? { tag: 'none' } : null;
      if (boxed && typeof raw === 'object' && 'tag' in raw) {
        const opt = raw as { readonly tag?: unknown; readonly value?: unknown };
        if (opt.tag === 'none') return boxed ? { tag: 'none' } : null;
        if (opt.tag === 'some') {
          const inner = sub(opt.value, u.elem, label);
          return boxed ? { tag: 'some', value: inner } : inner;
        }
      }
      const inner = sub(raw, u.elem, label);
      return boxed ? { tag: 'some', value: inner } : inner;
    }
    case 'result': {
      if (raw === null || typeof raw !== 'object' || typeof (raw as { ok?: unknown }).ok !== 'boolean') {
        throw new AdapterDiagnosticError('E506', `Expected Result object { ok, value } for ${label}.`);
      }
      const r = raw as { readonly ok: boolean; readonly value: unknown };
      return { ok: r.ok, value: sub(r.value, r.ok ? u.ok : u.err, `${label}.value`) };
    }
    case 'list':
      if (!Array.isArray(raw)) {
        throw new AdapterDiagnosticError('E506', `Expected Array for ${label}, got ${typeof raw}.`);
      }
      return raw.map((el, i) => sub(el, u.elem, `${label}[${i}]`));
    case 'set': {
      let rawEls: readonly unknown[];
      if (Array.isArray(raw)) rawEls = raw;
      else if (raw instanceof Set) rawEls = [...raw];
      else throw new AdapterDiagnosticError('E506', `Expected Set or Array for ${label}, got ${typeof raw}.`);
      const decoded = rawEls.map((el, i) => sub(el, u.elem, `${label}[${i}]`));
      const enumLookup = (en: Extract<SemType, { kind: 'enum' | 'lattice' | 'subset' }>) => resolveEnumMembers(en, program);
      decoded.sort((a, b) => compareOracleByType(a, b, u.elem, enumLookup));
      const deduped: unknown[] = [];
      for (const el of decoded) {
        if (deduped.length === 0 || compareOracleByType(deduped[deduped.length - 1], el, u.elem, enumLookup) !== 0) deduped.push(el);
      }
      return deduped;
    }
    case 'tuple':
      if (!Array.isArray(raw) || raw.length !== u.elems.length) {
        throw new AdapterDiagnosticError('E506', `Expected ${u.elems.length}-tuple for ${label}.`);
      }
      return u.elems.map((et, i) => sub(raw[i], et, `${label}[${i}]`));
    case 'map': {
      let rawPairs: readonly unknown[];
      if (raw instanceof Map) rawPairs = [...raw.entries()];
      else if (Array.isArray(raw)) rawPairs = raw;
      else throw new AdapterDiagnosticError('E506', `Expected Map or entries array for ${label}.`);
      const converted: [unknown, unknown][] = rawPairs.map((pair, idx) => {
        if (!Array.isArray(pair) || pair.length !== 2) {
          throw new AdapterDiagnosticError('E506', `Expected [key, value] pair at ${label}[${idx}].`);
        }
        return [sub(pair[0], u.key, `${label}.key`), sub(pair[1], u.value, `${label}.value`)];
      });
      const deduped: [unknown, unknown][] = [];
      const enumLookup = (en: Extract<SemType, { kind: 'enum' | 'lattice' | 'subset' }>) => resolveEnumMembers(en, program);
      for (const entry of converted) {
        const idx = deduped.findIndex(([k]) => compareOracleByType(k, entry[0], u.key, enumLookup) === 0);
        if (idx >= 0) {
          throw new AdapterDiagnosticError('E506', `Duplicate semantic Map key in ${label}.`);
        }
        deduped.push(entry);
      }
      deduped.sort((a, b) => compareOracleByType(a[0], b[0], u.key, enumLookup));
      return deduped;
    }
    case 'record': {
      if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
        throw new AdapterDiagnosticError('E506', `Expected record object for ${label}.`);
      }
      const obj = raw as Record<string, unknown>;
      const out: Record<string, unknown> = {};
      for (const [fn, ft] of u.fields) {
        const wk = resolveWireFieldName(fn, opts);
        const hasKey = Object.prototype.hasOwnProperty.call(obj, wk);
        const fv = hasKey ? obj[wk] : undefined;
        const uft = unwrapType(ft);
        if (uft.kind !== 'option') {
          if (!hasKey) throw new AdapterDiagnosticError('E506', `Missing required field "${wk}" in ${label}.`);
        } else if (!needsBoxedOption(uft.elem)) {
          const fMode = resolveFieldOptionMode(fn, wk, opts);
          if (!hasKey && fMode === 'null') {
            throw new AdapterDiagnosticError('E506', `Missing option: "null" field "${wk}" in ${label}.`);
          }
          if (hasKey && fv === null && (fMode === 'omit' || fMode === 'undefined')) {
            throw new AdapterDiagnosticError('E506', `Unexpected null for option: "${fMode}" field "${wk}" in ${label}.`);
          }
        }
        out[fn] = sub(fv, ft, `${label}.${wk}`);
      }
      return out;
    }
    case 'union': {
      if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
        throw new AdapterDiagnosticError('E506', `Expected union object for ${label}.`);
      }
      const obj = raw as Record<string, unknown>;
      const decodeNamedFields = (
        vn: string,
        nfs: readonly { readonly name: string; readonly type: SemType }[],
        vCfg?: NonNullable<CodecOptions['variants']>[string],
      ): Record<string, unknown> => {
        if (nfs.length === 0) return { kind: vn };
        const decodedArgs = nfs.map((nf, i) => {
          const wk = vCfg?.fields?.[i] ?? resolveWireFieldName(nf.name, opts);
          const hasKey = Object.prototype.hasOwnProperty.call(obj, wk);
          const fv = hasKey ? obj[wk] : undefined;
          const uft = unwrapType(nf.type);
          if (uft.kind !== 'option') {
            if (!hasKey) throw new AdapterDiagnosticError('E506', `Missing required field "${wk}" in union variant "${vn}" (${label}).`);
          } else if (!needsBoxedOption(uft.elem)) {
            const fMode = resolveFieldOptionMode(nf.name, wk, opts);
            if (!hasKey && fMode === 'null') {
              throw new AdapterDiagnosticError('E506', `Missing option: "null" field "${wk}" in union variant "${vn}" (${label}).`);
            }
            if (hasKey && fv === null && (fMode === 'omit' || fMode === 'undefined')) {
              throw new AdapterDiagnosticError(
                'E506',
                `Unexpected null for option: "${fMode}" field "${wk}" in union variant "${vn}" (${label}).`,
              );
            }
          }
          return sub(fv, nf.type, `${label}.${wk}`);
        });
        return { kind: vn, args: decodedArgs };
      };
      if (opts.variants !== undefined) {
        for (const [vn, argTs] of u.variants) {
          const vCfg = opts.variants[vn];
          if (vCfg !== undefined && obj[vCfg.tag_field] === vCfg.tag) {
            const nfs = u.namedVariants?.get(vn);
            if (nfs !== undefined) return decodeNamedFields(vn, nfs, vCfg);
            if (argTs.length === 0) return { kind: vn };
            return {
              kind: vn,
              args: argTs.map((at, i) => {
                const fname = vCfg.fields?.[i] ?? resolveWireFieldName(`arg${i}`, opts);
                return sub(obj[fname], at, `${label}.${fname}`);
              }),
            };
          }
        }
      }
      const kind = obj.kind;
      if (typeof kind !== 'string' || !u.variants.has(kind)) {
        throw new AdapterDiagnosticError('E506', `Unknown union variant "${String(kind)}" for ${label}.`);
      }
      const nfs = u.namedVariants?.get(kind);
      if (nfs !== undefined) return decodeNamedFields(kind, nfs, opts.variants?.[kind]);
      const argTs = u.variants.get(kind)!;
      if (argTs.length === 0) {
        if (obj.args !== undefined && (!Array.isArray(obj.args) || obj.args.length > 0)) {
          throw new AdapterDiagnosticError('E506', `Nullary union variant "${kind}" received unexpected args in ${label}.`);
        }
        return { kind };
      }
      const rawArgs = obj.args;
      if (!Array.isArray(rawArgs) || rawArgs.length !== argTs.length) {
        throw new AdapterDiagnosticError('E506', `Union variant "${kind}" expected ${argTs.length} arg(s) in ${label}.`);
      }
      return { kind, args: argTs.map((at, i) => sub(rawArgs[i], at, `${label}.args[${i}]`)) };
    }
    default:
      return raw;
  }
}
