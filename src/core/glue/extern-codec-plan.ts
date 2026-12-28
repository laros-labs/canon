/**
 * Pure Core recursive codec conversion planner shared across:
 * - `src/targets/ts/codegen/calls.ts` (thin TS emitter for oracle <-> extern calls)
 * - `src/core/glue/port-test-descriptor.ts` (port sample adaptation)
 * - `src/targets/ts/extern-live-runner.ts` (live extern probing)
 *
 * Covers `Int`, `Decimal`, `Bytes`, `Option` (boxed only when `needsBoxedOption` holds),
 * `List`, `Set`, `Map`, `Tuple`, `Record` (with renamed wire fields + `..rest` catchall),
 * `Union` (positional + named variants with tag/content/field codecs), `Enum`, `Subset`,
 * `Lattice`, and `Result`.
 *
 * Pure module: zero `node:*`, `bun:*`, or `typescript` imports.
 */

import { codecForType, type AppCodecMeta } from '../app-codec.ts';
import {
  resolveCodecBytesEncoding,
  resolveFieldOptionMode,
  resolveUnionVariantWireTag,
  resolveVariantCodecOptions,
  resolveWireFieldName,
  resolveWireMemberName,
  type CodecFieldOptionMode,
  type CodecOptions,
} from '../config-codec.ts';
import { needsBoxedOption } from '../ir/canonical.ts';
import { unwrapType, type SemType } from '../types.ts';

export type ExternBytesEncoding = 'raw' | 'hex' | 'base64' | 'base64url';

export interface ExternRecordFieldPlan {
  readonly canonName: string;
  readonly wireName: string;
  readonly isOptional: boolean;
  readonly optionMode: CodecFieldOptionMode;
  readonly value: ExternCodecPlanNode;
}

export interface ExternUnionVariantPlan {
  readonly canonTag: string;
  readonly wireTag: string | boolean;
  readonly tagField: string;
  readonly contentField: string;
  readonly namedFields?: readonly ExternRecordFieldPlan[];
  readonly positionalArgs?: readonly ExternCodecPlanNode[];
}

export type ExternCodecPlanNode =
  | { readonly kind: 'identity' }
  | { readonly kind: 'int'; readonly wireMode: 'bigint' | 'number' }
  | { readonly kind: 'decimal'; readonly wireMode: 'string' | 'number' }
  | { readonly kind: 'bytes'; readonly encoding: ExternBytesEncoding }
  | {
      readonly kind: 'enum';
      readonly canonToWire: Readonly<Record<string, string>>;
      readonly wireToCanon: Readonly<Record<string, string>>;
      readonly wireMembers: readonly string[];
      readonly isIdentity: boolean;
    }
  | { readonly kind: 'option'; readonly boxedOracle: boolean; readonly wireMode: CodecFieldOptionMode; readonly elem: ExternCodecPlanNode }
  | { readonly kind: 'list'; readonly elem: ExternCodecPlanNode }
  | { readonly kind: 'set'; readonly elem: ExternCodecPlanNode }
  | { readonly kind: 'tuple'; readonly elems: readonly ExternCodecPlanNode[] }
  | {
      readonly kind: 'map';
      readonly key: ExternCodecPlanNode;
      readonly value: ExternCodecPlanNode;
      readonly keySemType: SemType;
      readonly wireShape: 'map' | 'entries';
    }
  | { readonly kind: 'result'; readonly ok: ExternCodecPlanNode; readonly err: ExternCodecPlanNode }
  | {
      readonly kind: 'record';
      readonly fields: readonly ExternRecordFieldPlan[];
      readonly restField?: {
        readonly canonName: string;
        readonly key: ExternCodecPlanNode;
        readonly value: ExternCodecPlanNode;
        readonly keySemType: SemType;
      };
    }
  | { readonly kind: 'union'; readonly variants: readonly ExternUnionVariantPlan[]; readonly useDefaultPositional: boolean };

const IDENTITY_NODE: ExternCodecPlanNode = { kind: 'identity' };

/** Resolves effective TS extern/port `Bytes` encoding (keeps `'raw'` when `bytes_encoding` is unset). */
export function resolveExternBytesEncoding(codec?: CodecOptions): ExternBytesEncoding {
  return codec?.bytes_encoding !== undefined ? resolveCodecBytesEncoding(codec) : 'raw';
}

/** Returns `true` when `node` requires any conversion in `direction`. */
export function externCodecPlanNeedsConversion(node: ExternCodecPlanNode, direction: 'to_extern' | 'from_extern'): boolean {
  switch (node.kind) {
    case 'identity':
      return false;
    case 'int':
      return node.wireMode === 'number';
    case 'decimal':
      return true;
    case 'bytes':
      return node.encoding !== 'raw';
    case 'enum':
      return !node.isIdentity;
    case 'option':
      return node.boxedOracle || node.wireMode !== 'null' || externCodecPlanNeedsConversion(node.elem, direction);
    case 'list':
    case 'set':
      return externCodecPlanNeedsConversion(node.elem, direction);
    case 'tuple':
      return node.elems.some(e => externCodecPlanNeedsConversion(e, direction));
    case 'map':
      return true;
    case 'result':
      return (
        direction === 'from_extern' ||
        externCodecPlanNeedsConversion(node.ok, direction) ||
        externCodecPlanNeedsConversion(node.err, direction)
      );
    case 'record':
      return (
        node.restField !== undefined ||
        node.fields.some(
          f =>
            f.canonName !== f.wireName || (f.isOptional && f.optionMode === 'omit') || externCodecPlanNeedsConversion(f.value, direction),
        )
      );
    case 'union':
      return node.variants.some(v => {
        if (v.canonTag !== v.wireTag) return true;
        if (v.namedFields !== undefined) {
          return (
            v.tagField !== 'kind' ||
            v.namedFields.some(
              f =>
                f.canonName !== f.wireName ||
                (f.isOptional && f.optionMode === 'omit') ||
                externCodecPlanNeedsConversion(f.value, direction),
            )
          );
        }
        return (
          v.tagField !== 'kind' ||
          v.contentField !== 'args' ||
          (v.positionalArgs ?? []).some(a => externCodecPlanNeedsConversion(a, direction))
        );
      });
  }
}

function buildRecordFieldPlans(
  fields: readonly (readonly [string, SemType])[],
  opts: CodecOptions,
  planRec: (t: SemType, o?: CodecOptions) => ExternCodecPlanNode,
  fallbackOpts: (t: SemType) => CodecOptions,
): readonly ExternRecordFieldPlan[] {
  return fields.map(([fn, ft]) => {
    const wireName = resolveWireFieldName(fn, opts);
    const uf = unwrapType(ft);
    const isOptional = uf.kind === 'option' && !needsBoxedOption(uf.elem);
    const optionMode: CodecFieldOptionMode = isOptional ? resolveFieldOptionMode(fn, wireName, opts) : (opts.option ?? 'null');
    const fOpts: CodecOptions = isOptional ? { ...fallbackOpts(ft), option: optionMode } : fallbackOpts(ft);
    return { canonName: fn, wireName, isOptional, optionMode, value: planRec(ft, fOpts) };
  });
}

/**
 * Builds the canonical recursive `ExternCodecPlanNode` describing how `semType` converts
 * between Canon's internal oracle representation and the codec-governed extern/port wire shape.
 */
export function planExternCodecNode(
  semType: SemType,
  meta?: AppCodecMeta,
  overrideOpts?: CodecOptions,
  visiting: ReadonlySet<string> = new Set(),
  insideNamedType = false,
): ExternCodecPlanNode {
  const optsFor = (t: SemType, parent?: CodecOptions): CodecOptions => {
    if (meta !== undefined) return codecForType(t, meta, parent ?? overrideOpts ?? meta.areaCodec);
    return parent ?? overrideOpts ?? {};
  };
  const opts = overrideOpts ?? optsFor(semType);
  const rec = (t: SemType, o?: CodecOptions): ExternCodecPlanNode => planExternCodecNode(t, meta, o, visiting, insideNamedType);
  const u = unwrapType(semType);

  switch (u.kind) {
    case 'int':
      return { kind: 'int', wireMode: opts.int === 'number' ? 'number' : 'bigint' };
    case 'refined':
      return u.base === 'int' ? { kind: 'int', wireMode: opts.int === 'number' ? 'number' : 'bigint' } : IDENTITY_NODE;
    case 'decimal':
      return { kind: 'decimal', wireMode: opts.decimal === 'number' ? 'number' : 'string' };
    case 'bytes':
      return { kind: 'bytes', encoding: resolveExternBytesEncoding(opts) };
    case 'enum':
    case 'subset':
    case 'lattice': {
      if (u.intValues !== undefined) return IDENTITY_NODE;
      const eOpts = optsFor(u, opts);
      const canonToWire: Record<string, string> = {};
      const wireToCanon: Record<string, string> = {};
      const wireMembers: string[] = [];
      let isIdentity = true;
      for (const m of u.members) {
        const w = resolveWireMemberName(m, eOpts);
        canonToWire[m] = w;
        wireToCanon[w] = m;
        wireMembers.push(w);
        if (w !== m) isIdentity = false;
      }
      return { kind: 'enum', canonToWire, wireToCanon, wireMembers, isIdentity };
    }
    case 'option': {
      const elemOpts = optsFor(u.elem, opts);
      return { kind: 'option', boxedOracle: needsBoxedOption(u.elem), wireMode: opts.option ?? 'null', elem: rec(u.elem, elemOpts) };
    }
    case 'list':
      return { kind: 'list', elem: rec(u.elem, optsFor(u.elem, opts)) };
    case 'set':
      return { kind: 'set', elem: rec(u.elem, optsFor(u.elem, opts)) };
    case 'tuple':
      return { kind: 'tuple', elems: u.elems.map(el => rec(el, optsFor(el, opts))) };
    case 'map':
      return {
        kind: 'map',
        key: rec(u.key, optsFor(u.key, opts)),
        value: rec(u.value, optsFor(u.value, opts)),
        keySemType: u.key,
        wireShape: insideNamedType ? 'entries' : 'map',
      };
    case 'result':
      return { kind: 'result', ok: rec(u.ok, optsFor(u.ok, opts)), err: rec(u.err, optsFor(u.err, opts)) };
    case 'record': {
      const recKey = u.area !== undefined && u.name !== undefined ? `rec:${u.area}::${u.name}` : undefined;
      if (recKey !== undefined && visiting.has(recKey)) return IDENTITY_NODE;
      const nextVis = recKey !== undefined ? new Set([...visiting, recKey]) : visiting;
      const rOpts = overrideOpts ?? optsFor(u);
      const rest = u.restField;
      const fixedEntries = [...u.fields.entries()].filter(([fn]) => rest === undefined || fn !== rest.name);
      const nextRec = (t: SemType, o?: CodecOptions): ExternCodecPlanNode => planExternCodecNode(t, meta, o, nextVis, true);
      const fields = buildRecordFieldPlans(fixedEntries, rOpts, nextRec, t => optsFor(t, rOpts));
      const restField =
        rest !== undefined
          ? {
              canonName: rest.name,
              key: nextRec(rest.keyType, optsFor(rest.keyType, rOpts)),
              value: nextRec(rest.valueType, optsFor(rest.valueType, rOpts)),
              keySemType: rest.keyType,
            }
          : undefined;
      return { kind: 'record', fields, ...(restField !== undefined ? { restField } : {}) };
    }
    case 'union': {
      const uKey = `uni:${u.area}::${u.name}`;
      if (visiting.has(uKey)) return IDENTITY_NODE;
      const nextVis = new Set([...visiting, uKey]);
      const uOpts = overrideOpts ?? optsFor(u);
      const nextRec = (t: SemType, o?: CodecOptions): ExternCodecPlanNode => planExternCodecNode(t, meta, o, nextVis, true);
      const variants: ExternUnionVariantPlan[] = [];
      let useDefaultPositional = true;
      for (const [vn, argTs] of u.variants.entries()) {
        const vCfg = uOpts.variants?.[vn];
        const named = u.namedVariants?.get(vn);
        const hasNewTag = vCfg !== undefined || named !== undefined || uOpts.tag_field !== undefined || uOpts.strip_prefix !== undefined;
        const tagField = vCfg?.tag_field ?? (hasNewTag ? (uOpts.tag_field ?? 'tag') : 'kind');
        const wireTag = vCfg?.tag !== undefined ? vCfg.tag : hasNewTag ? resolveUnionVariantWireTag(vn, uOpts) : vn;
        const contentField = uOpts.content_field ?? 'args';
        if (hasNewTag || named !== undefined) useDefaultPositional = false;
        if (named !== undefined && named.length > 0) {
          const vOpts = resolveVariantCodecOptions(
            uOpts,
            vn,
            named.map(f => f.name),
          );
          const namedFields = buildRecordFieldPlans(
            named.map(f => [f.name, f.type] as const),
            vOpts,
            nextRec,
            t => optsFor(t, vOpts),
          );
          variants.push({ canonTag: vn, wireTag, tagField, contentField, namedFields });
        } else {
          variants.push({
            canonTag: vn,
            wireTag,
            tagField,
            contentField,
            positionalArgs: argTs.map(at => nextRec(at, optsFor(at, uOpts))),
          });
        }
      }
      return { kind: 'union', variants, useDefaultPositional };
    }
    default:
      return IDENTITY_NODE;
  }
}

const B64_STD = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const B64_URL = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

/** Pure JS encoder matching `bytes-runtime.ts`'s `encodeBytesWire` (zero `Buffer`/`node:*`). */
export function encodeExternBytesPure(b: Uint8Array, enc: ExternBytesEncoding): string | Uint8Array {
  if (enc === 'raw') return b;
  if (enc === 'hex') {
    let out = '';
    for (let i = 0; i < b.byteLength; i++) out += (b[i] ?? 0).toString(16).padStart(2, '0');
    return out;
  }
  const alpha = enc === 'base64url' ? B64_URL : B64_STD;
  let out = '';
  for (let i = 0; i < b.byteLength; i += 3) {
    const b0 = b[i] ?? 0;
    const b1 = i + 1 < b.byteLength ? (b[i + 1] ?? 0) : 0;
    const b2 = i + 2 < b.byteLength ? (b[i + 2] ?? 0) : 0;
    out += alpha[b0 >> 2]! + alpha[((b0 & 3) << 4) | (b1 >> 4)]!;
    if (i + 1 < b.byteLength) out += alpha[((b1 & 15) << 2) | (b2 >> 6)]!;
    else if (enc === 'base64') out += '=';
    if (i + 2 < b.byteLength) out += alpha[b2 & 63]!;
    else if (enc === 'base64') out += '=';
  }
  return out;
}

/** Pure JS decoder matching `bytes-runtime.ts`'s `decodeBytesWire` (zero `Buffer`/`node:*`). */
export function decodeExternBytesPure(raw: string | Uint8Array, enc: ExternBytesEncoding): Uint8Array {
  if (enc === 'raw') return raw instanceof Uint8Array ? raw : new Uint8Array(0);
  if (typeof raw !== 'string') return new Uint8Array(0);
  if (enc === 'hex') {
    const out = new Uint8Array(Math.floor(raw.length / 2));
    for (let i = 0; i < out.byteLength; i++) out[i] = parseInt(raw.slice(i * 2, i * 2 + 2), 16);
    return out;
  }
  const cleaned = enc === 'base64' ? raw.replace(/=+$/, '') : raw.replace(/-/g, '+').replace(/_/g, '/');
  const buf: number[] = [];
  for (let i = 0; i < cleaned.length; i += 4) {
    const v0 = B64_STD.indexOf(cleaned[i]!);
    const v1 = B64_STD.indexOf(cleaned[i + 1]!);
    const v2 = i + 2 < cleaned.length ? B64_STD.indexOf(cleaned[i + 2]!) : -1;
    const v3 = i + 3 < cleaned.length ? B64_STD.indexOf(cleaned[i + 3]!) : -1;
    if (v0 < 0 || v1 < 0) break;
    buf.push((v0 << 2) | (v1 >> 4));
    if (v2 >= 0) buf.push(((v1 & 0x0f) << 4) | (v2 >> 2));
    if (v3 >= 0) buf.push(((v2 & 0x03) << 6) | v3);
  }
  return new Uint8Array(buf);
}

function applyRecordFieldsToValue(
  src: Record<string, unknown>,
  out: Record<string, unknown>,
  fields: readonly ExternRecordFieldPlan[],
  toExt: boolean,
  rec: (v: unknown, p: ExternCodecPlanNode) => unknown,
): Set<string> {
  const fixedKeys = new Set<string>();
  for (const f of fields) {
    const inKey = toExt ? f.canonName : f.wireName;
    const outKey = toExt ? f.wireName : f.canonName;
    fixedKeys.add(inKey);
    const fv = src[inKey];
    if (toExt && f.isOptional && f.optionMode === 'omit' && (fv === null || fv === undefined)) continue;
    out[outKey] = rec(fv, f.value);
  }
  return fixedKeys;
}

/**
 * Pure runtime value adapter driven by `ExternCodecPlanNode`, reused by
 * `port-test-descriptor.ts` and live runners so samples and wire values stay aligned
 * across `Int`, `Decimal`, `Bytes`, `Option`, `List`, `Set`, `Map`, `Tuple`, `Record`,
 * `Union`, `Enum`, `Subset`, `Lattice`, and `Result`.
 */
export function applyExternCodecPlanToValue(
  val: unknown,
  plan: ExternCodecPlanNode,
  direction: 'to_extern' | 'from_extern' = 'to_extern',
  unionStyle: 'types_canon' | 'standalone_glue' = 'types_canon',
): unknown {
  const toExt = direction === 'to_extern';
  const rec = (v: unknown, p: ExternCodecPlanNode): unknown => applyExternCodecPlanToValue(v, p, direction, unionStyle);
  switch (plan.kind) {
    case 'identity':
      return val;
    case 'int':
      if (plan.wireMode !== 'number') return val;
      if (toExt) return typeof val === 'bigint' ? Number(val) : val;
      return typeof val === 'number' && Number.isInteger(val) ? BigInt(val) : val;
    case 'decimal':
      if (plan.wireMode === 'number') return toExt ? Number(val) : String(val);
      return toExt ? (typeof val === 'string' ? val : String(val)) : String(val);
    case 'bytes':
      if (plan.encoding === 'raw') return val;
      return toExt
        ? val instanceof Uint8Array
          ? encodeExternBytesPure(val, plan.encoding)
          : val
        : typeof val === 'string'
          ? decodeExternBytesPure(val, plan.encoding)
          : val;
    case 'enum':
      if (plan.isIdentity || typeof val !== 'string') return val;
      return toExt ? (plan.canonToWire[val] ?? val) : (plan.wireToCanon[val] ?? val);
    case 'option': {
      const absentOut = toExt
        ? plan.wireMode === 'undefined' || plan.wireMode === 'omit'
          ? undefined
          : null
        : plan.boxedOracle
          ? { tag: 'none' }
          : null;
      if (val === null || val === undefined) return absentOut;
      if (typeof val === 'object' && 'tag' in val) {
        const o = val as { readonly tag?: unknown; readonly value?: unknown };
        if (o.tag === 'none') return absentOut;
        if (o.tag === 'some') {
          const inner = rec(o.value, plan.elem);
          return !toExt && plan.boxedOracle ? { tag: 'some', value: inner } : inner;
        }
      }
      const inner = rec(val, plan.elem);
      return !toExt && plan.boxedOracle ? { tag: 'some', value: inner } : inner;
    }
    case 'list':
      return Array.isArray(val) ? val.map(el => rec(el, plan.elem)) : val;
    case 'set':
      if (val instanceof Set) return new Set([...val].map(el => rec(el, plan.elem)));
      return Array.isArray(val) ? val.map(el => rec(el, plan.elem)) : val;
    case 'tuple':
      return Array.isArray(val) ? val.map((el, i) => rec(el, plan.elems[i] ?? IDENTITY_NODE)) : val;
    case 'map': {
      const pairs: readonly [unknown, unknown][] =
        val instanceof Map
          ? [...val.entries()].map(([k, v]) => [rec(k, plan.key), rec(v, plan.value)] as [unknown, unknown])
          : Array.isArray(val)
            ? val.map(en =>
                Array.isArray(en)
                  ? ([rec(en[0], plan.key), rec(en[1], plan.value)] as [unknown, unknown])
                  : ([en, undefined] as [unknown, unknown]),
              )
            : [];
      if (val instanceof Map || Array.isArray(val)) {
        return toExt && plan.wireShape === 'entries' ? pairs : new Map(pairs);
      }
      return val;
    }
    case 'result': {
      if (val !== null && typeof val === 'object' && 'ok' in val) {
        const r = val as { readonly ok?: unknown; readonly value?: unknown; readonly error?: unknown };
        const isOk = r.ok === true;
        const payload = isOk ? r.value : 'value' in r ? r.value : r.error;
        return { ok: isOk, value: rec(payload, isOk ? plan.ok : plan.err) };
      }
      return val;
    }
    case 'record': {
      if (val === null || typeof val !== 'object' || Array.isArray(val)) return val;
      const src = val as Record<string, unknown>;
      const out: Record<string, unknown> = {};
      const fixedKeys = applyRecordFieldsToValue(src, out, plan.fields, toExt, rec);
      if (plan.restField !== undefined) {
        const rf = plan.restField;
        if (toExt) {
          const entries = src[rf.canonName];
          const pairs: readonly [unknown, unknown][] =
            entries instanceof Map ? [...entries.entries()] : Array.isArray(entries) ? (entries as [unknown, unknown][]) : [];
          for (const [k, v] of pairs) {
            out[String(rec(k, rf.key))] = rec(v, rf.value);
          }
        } else {
          const restPairs: [unknown, unknown][] = [];
          for (const [k, v] of Object.entries(src)) {
            if (!fixedKeys.has(k)) restPairs.push([rec(k, rf.key), rec(v, rf.value)]);
          }
          out[rf.canonName] = restPairs;
        }
      }
      return out;
    }
    case 'union': {
      if (val === null || typeof val !== 'object' || Array.isArray(val)) return val;
      const src = val as Record<string, unknown>;
      const match = plan.variants.find(v => {
        if (toExt) {
          return src[v.tagField] === v.canonTag || src.tag === v.canonTag || src.kind === v.canonTag;
        }
        return src[v.tagField] === v.wireTag;
      });
      if (match === undefined) return val;
      if (unionStyle === 'standalone_glue' && plan.useDefaultPositional && match.namedFields === undefined) {
        const out: Record<string, unknown> = { tag: toExt ? match.wireTag : match.canonTag };
        const posArgs = match.positionalArgs ?? [];
        if (posArgs.length === 0) return out;
        if (posArgs.length === 1) {
          const v0 = Array.isArray(src.args) ? src.args[0] : Array.isArray(src.values) ? src.values[0] : src.value;
          out.value = rec(v0, posArgs[0]!);
          return out;
        }
        const raw = Array.isArray(src.values) ? src.values : Array.isArray(src.args) ? src.args : [];
        out.values = posArgs.map((ap, i) => rec(raw[i], ap));
        return out;
      }
      const outTagField = toExt ? match.tagField : 'kind';
      const outTag = toExt ? match.wireTag : match.canonTag;
      const out: Record<string, unknown> = { [outTagField]: outTag };
      if (match.namedFields !== undefined) {
        applyRecordFieldsToValue(src, out, match.namedFields, toExt, rec);
        return out;
      }
      const posArgs = match.positionalArgs ?? [];
      if (posArgs.length === 0) return out;
      if (toExt && match.contentField === 'args') {
        const rawArgs = Array.isArray(src.args) ? src.args : Array.isArray(src.values) ? src.values : 'value' in src ? [src.value] : [];
        out.args = posArgs.map((ap, i) => rec(rawArgs[i], ap));
        return out;
      }
      const rawArgs = Array.isArray(src[match.contentField])
        ? (src[match.contentField] as unknown[])
        : Array.isArray(src.values)
          ? src.values
          : 'value' in src
            ? [src.value]
            : [];
      out[toExt ? match.contentField : 'args'] = posArgs.map((ap, i) => rec(rawArgs[i], ap));
      return out;
    }
  }
}
