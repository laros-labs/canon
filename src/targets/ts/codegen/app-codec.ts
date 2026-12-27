import { codecForType, codecForTypeEntry, resolveAreaAppCodec, type AppCodecMeta } from '../../../core/app-codec.ts';
import type { TsFamilyCodegenConfig } from '../../../core/config-codegen.ts';
import {
  resolveCodecBytesEncoding,
  resolveFieldOptionMode,
  resolveWireFieldName,
  type CodecOptions,
} from '../../../core/config-codec.ts';
import { needsBoxedOption } from '../../../core/ir/canonical.ts';
import { unwrapType, type SemType } from '../../../core/types.ts';
import { tsMapKeyModeSpec } from './zod-v09.ts';
import { isIdentityCodec } from './app-codec-identity.ts';
import {
  compileRestRecordDecodeBody,
  compileRestRecordToInternalExpr,
  compileTsRecordFromInternalExpr as compileRecordFromInternal,
} from './app-codec-rest.ts';
import {
  formatWireRecordField,
  resolveTsBytesCodecPlan,
  resolveTsNamedCodecRef,
  tsAppIntervalWireCmpExpr,
  wireOptionSuffix,
  wireTypeTS,
} from './app-codec-wire.ts';
import { compareFnExprForType, type CompileContext } from './context.ts';
import { typeKey } from './names.ts';
import { tsHasOwnProp, tsObjPropKey, tsPropAccess } from './app-rewrite.ts';

export { codecForType, codecForTypeEntry, formatWireRecordField, resolveAreaAppCodec, wireOptionSuffix, wireTypeTS, type AppCodecMeta };

export interface CompatAppCfgInput {
  readonly areas?: Readonly<Record<string, string>>;
  readonly imports?: Readonly<Record<string, string>>;
  readonly int?: 'bigint' | 'number';
  readonly bigint_types?: readonly string[];
  readonly bigint_areas?: readonly string[];
  readonly enum_strip_prefix?: boolean;
  readonly enum_prefixes?: Readonly<Record<string, string>>;
  readonly decimal_runtime?: 'builtin' | 'metior';
}

/** Projects adapter/zod codegen options onto the shared `TsFamilyCodegenConfig` shape. */
export function toCompatAppCfg(cfg?: CompatAppCfgInput): TsFamilyCodegenConfig | undefined {
  if (cfg === undefined) return undefined;
  return {
    runtime_roots: [],
    areas: cfg.areas ?? {},
    imports: cfg.imports ?? {},
    ...(cfg.int !== undefined ? { int: cfg.int } : {}),
    ...(cfg.bigint_types !== undefined ? { bigint_types: cfg.bigint_types } : {}),
    ...(cfg.bigint_areas !== undefined ? { bigint_areas: cfg.bigint_areas } : {}),
    ...(cfg.enum_strip_prefix !== undefined ? { enum_strip_prefix: cfg.enum_strip_prefix } : {}),
    ...(cfg.enum_prefixes !== undefined ? { enum_prefixes: cfg.enum_prefixes } : {}),
    ...(cfg.decimal_runtime !== undefined ? { decimal_runtime: cfg.decimal_runtime } : {}),
  };
}

function optionDefaultExpr(mode: string): string {
  return mode === 'undefined' || mode === 'omit' ? 'undefined' : 'null';
}

/** Shared converter from internal oracle record value to wire object respecting `field_options`, `omit`, and `..rest`. */
export function compileTsRecordFromInternalExpr(
  valExpr: string,
  u: Extract<SemType, { kind: 'record' }>,
  wireCtx: CompileContext,
  oracleCtx: CompileContext,
  meta: AppCodecMeta,
  opts: CodecOptions,
): string {
  return compileRecordFromInternal(valExpr, u, wireCtx, oracleCtx, meta, opts, compileCodecConvertExpr);
}

function isPurePropPathExpr(expr: string): boolean {
  return /^[A-Za-z_$][A-Za-z0-9_$]*(?:\.[A-Za-z_$][A-Za-z0-9_$]*|\["(?:[^"\\]|\\.)*"\])*$/.test(expr);
}

function wrapNullishOperand(expr: string): string {
  return /^[A-Za-z_$][A-Za-z0-9_$]*(?:\.[A-Za-z_$][A-Za-z0-9_$]*)*$/.test(expr) ? expr : `(${expr})`;
}

/** Emits expression converting a wire-shaped `expr` of type `t` to/from internal oracle representation. */
export function compileCodecConvertExpr(
  expr: string,
  t: SemType,
  wireCtx: CompileContext,
  meta: AppCodecMeta,
  opts: CodecOptions,
  dir: 'to' | 'from',
  oracleCtx?: CompileContext,
  skipNamedRef = false,
): string {
  if (isIdentityCodec(t, meta, opts, dir)) return expr;
  const prefix = dir === 'to' ? '_toI_' : '_fromI_';
  const oCtx = oracleCtx ?? wireCtx;
  const recur = (e: string, st: SemType, subOpts = codecForType(st, meta, opts)) =>
    compileCodecConvertExpr(e, st, wireCtx, meta, subOpts, dir, oCtx, false);
  if (!skipNamedRef && t.kind === 'refined_alias') {
    const fn = wireCtx.tsNameByKey.get(typeKey(t.area, t.name));
    if (fn !== undefined) return `${prefix}${fn}(${expr})`;
  }
  const u = unwrapType(t);
  switch (u.kind) {
    case 'unit':
      return dir === 'to' ? expr : `((_u) => { void _u; return undefined; })(${expr})`;
    case 'bool':
    case 'string':
      return expr;
    case 'bytes': {
      const enc = resolveCodecBytesEncoding(codecForType(u, meta, opts));
      if (enc === 'raw') return expr;
      if (dir === 'from') return `encodeBytesWire(${expr}, ${JSON.stringify(enc)}) as string`;
      const minB = u.lenBounds !== undefined && u.lenBounds.min > 0 ? u.lenBounds.min : 'undefined';
      const maxB = u.lenBounds !== undefined && u.lenBounds.max < Number.MAX_SAFE_INTEGER ? u.lenBounds.max : 'undefined';
      return minB === 'undefined' && maxB === 'undefined'
        ? `decodeBytesWire(${expr}, ${JSON.stringify(enc)})`
        : `decodeBytesWire(${expr}, ${JSON.stringify(enc)}, ${minB}, ${maxB})`;
    }
    case 'int':
      return opts.int === 'bigint' ? expr : dir === 'to' ? `_fromSafeNum(${expr})` : `_toSafeNum(${expr})`;
    case 'decimal': {
      const isNum = (opts.decimal ?? 'string') === 'number';
      if (dir === 'to') {
        return isNum
          ? `parseCanonDecimalNumber(${expr}, ${u.precision}, ${u.scale})`
          : `parseCanonDecimalFixed(${expr}, ${u.precision}, ${u.scale})`;
      }
      const fmt = wireCtx.decimalRuntime === 'metior' ? `formatCanonDecimal(${expr}, ${u.scale})` : `formatCanonDecimal(${expr})`;
      return isNum ? `Number(${fmt})` : fmt;
    }
    case 'interval': {
      const sConv = recur('(_iv).start', u.elem);
      const eConv = recur('(_iv).end', u.elem);
      const body = `{ start: ${sConv}, end: ${eConv} }`;
      return dir === 'to'
        ? `((_iv) => intervalOf(${sConv}, ${eConv}, ${compareFnExprForType(u.elem, oCtx)}))(${expr})`
        : `((_iv) => (${body}))(${expr})`;
    }
    case 'duration':
      if (opts.temporal === 'temporal_api') {
        return dir === 'to'
          ? `BigInt(Math.trunc(Number((${expr}).total({ unit: 'milliseconds' }))))`
          : `Temporal.Duration.from({ milliseconds: Number(${expr}) })`;
      }
      if (opts.temporal === 'iso_string') {
        return dir === 'to'
          ? `((_ds: string): bigint => { const _ms = _canonParseIsoDurationMs(_ds); if (_ms === null) throw new RangeError(\`Invalid ISO duration: \${_ds}\`); return _ms; })(${expr})`
          : `_canonFormatIsoDurationMs(${expr})`;
      }
      return (opts.duration_int ?? opts.int) === 'bigint' ? expr : dir === 'to' ? `_fromSafeNum(${expr})` : `_toSafeNum(${expr})`;
    case 'timestamp':
      if (opts.temporal === 'temporal_api') {
        return dir === 'to' ? `BigInt((${expr}).epochMilliseconds)` : `Temporal.Instant.fromEpochMilliseconds(Number(${expr}))`;
      }
      if (opts.temporal === 'iso_string') {
        return dir === 'to' ? `BigInt(Date.parse(${expr}))` : `new Date(Number(${expr})).toISOString()`;
      }
      if (opts.wire === 'bytes') {
        return dir === 'to' ? `BigInt(new TextDecoder().decode(${expr}))` : `new TextEncoder().encode(String(${expr}))`;
      }
      if (opts.wire === 'string') {
        return dir === 'to' ? `BigInt(${expr})` : `String(${expr})`;
      }
      return (opts.timestamp_int ?? opts.int) === 'bigint' ? expr : dir === 'to' ? `_fromSafeNum(${expr})` : `_toSafeNum(${expr})`;
    case 'refined':
      return u.base === 'int' && opts.int !== 'bigint' ? (dir === 'to' ? `_fromSafeNum(${expr})` : `_toSafeNum(${expr})`) : expr;
    case 'atom':
    case 'entity':
    case 'opaque': {
      const fn =
        !skipNamedRef && u.area !== undefined && u.name !== undefined ? wireCtx.tsNameByKey.get(typeKey(u.area, u.name)) : undefined;
      if (fn !== undefined) return `${prefix}${fn}(${expr})`;
      if (u.kind === 'opaque') {
        return opts.wire !== 'bytes' ? expr : dir === 'to' ? `new TextDecoder().decode(${expr})` : `new TextEncoder().encode(${expr})`;
      }
      return expr;
    }
    case 'enum':
    case 'lattice':
    case 'subset':
    case 'record':
    case 'union': {
      const fn =
        !skipNamedRef && u.area !== undefined && u.name !== undefined ? wireCtx.tsNameByKey.get(typeKey(u.area, u.name)) : undefined;
      if (fn !== undefined) return `${prefix}${fn}(${expr})`;
      if (u.kind === 'record') {
        if (dir === 'from') return `((_cv) => (${compileTsRecordFromInternalExpr('_cv', u, wireCtx, oCtx, meta, opts)}))(${expr})`;
        const rest = u.restField;
        const fixedEntries = [...u.fields.entries()].filter(([f]) => rest === undefined || f !== rest.name);
        const fixedWireKeys = fixedEntries.map(([f]) => resolveWireFieldName(f, opts));
        const fields = fixedEntries.map(([f, ft], i) => {
          const wk = fixedWireKeys[i]!;
          const uf = unwrapType(ft);
          const fOpts: CodecOptions =
            uf.kind === 'option' && !needsBoxedOption(uf.elem)
              ? { ...opts, option: resolveFieldOptionMode(f, wk, opts) }
              : codecForType(ft, meta, opts);
          return `${tsObjPropKey(f)}: ${recur(tsPropAccess('_cv', wk), ft, fOpts)}`;
        });
        if (rest !== undefined) {
          return `((_cv) => (${compileRestRecordToInternalExpr('_cv', rest, fixedWireKeys, fields, wireCtx, oCtx, meta, opts, compileCodecConvertExpr)}))(${expr})`;
        }
        return `((_cv) => ({ ${fields.join(', ')} }))(${expr})`;
      }
      return expr;
    }
    case 'option': {
      const elemOpts = codecForType(u.elem, meta, opts);
      if (needsBoxedOption(u.elem)) {
        if (dir === 'to') {
          return `((_ow) => _ow.tag === 'none' ? canonNone() : canonSome(${recur('_ow.value', u.elem, elemOpts)}))(${expr})`;
        }
        return `((_oi) => _oi.tag === 'none' ? { tag: 'none' as const } : { tag: 'some' as const, value: ${recur('_oi.value', u.elem, elemOpts)} })(${expr})`;
      }
      const elemIsId = isIdentityCodec(u.elem, meta, elemOpts, dir);
      const fallback = optionDefaultExpr(opts.option ?? 'null');
      if (elemIsId) {
        if (dir === 'to') return `${wrapNullishOperand(expr)} ?? null`;
        return fallback === 'null' ? expr : `${wrapNullishOperand(expr)} ?? undefined`;
      }
      if (dir === 'to') {
        const mode = opts.option ?? 'null';
        if (isPurePropPathExpr(expr)) {
          const nullCond = mode === 'null' ? `${expr} === null` : `${expr} === null || ${expr} === undefined`;
          return `${nullCond} ? null : ${recur(expr, u.elem, elemOpts)}`;
        }
        const owCond = mode === 'null' ? '_ow === null' : '_ow === null || _ow === undefined';
        return `((_ow) => ${owCond} ? null : ${recur('_ow', u.elem, elemOpts)})(${expr})`;
      }
      if (isPurePropPathExpr(expr)) {
        return `${expr} === null ? ${fallback} : ${recur(expr, u.elem, elemOpts)}`;
      }
      return `((_oi) => _oi === null ? ${fallback} : ${recur('_oi', u.elem, elemOpts)})(${expr})`;
    }
    case 'result': {
      const okExpr = recur('_rw.value', u.ok);
      const errExpr = recur('_rw.value', u.err);
      return dir === 'to'
        ? `((_rw) => _rw.ok ? ok(${okExpr}) : err(${errExpr}))(${expr})`
        : `((_rw) => _rw.ok ? { ok: true as const, value: ${okExpr} } : { ok: false as const, value: ${errExpr} })(${expr})`;
    }
    case 'list': {
      const elConv = recur('_el', u.elem);
      return elConv === '_el' ? expr : `(${expr}).map((_el) => ${elConv})`;
    }
    case 'set': {
      const elConv = recur('_el', u.elem);
      const arr = elConv === '_el' ? expr : `(${expr}).map((_el) => ${elConv})`;
      return dir === 'to' ? `canonSort(${arr}, ${compareFnExprForType(u.elem, oCtx)})` : arr;
    }
    case 'tuple':
      return `((_cv) => [${u.elems.map((et, i) => recur(`_cv[${i}]`, et)).join(', ')}])(${expr})`;
    case 'map': {
      const kConv = recur('_mk', u.key);
      const vConv = recur('_mv', u.value);
      const mapped = kConv === '_mk' && vConv === '_mv' ? expr : `(${expr}).map(([_mk, _mv]) => [${kConv}, ${vConv}] as const)`;
      return dir === 'to' ? `canonSortEntries(${mapped}, ${compareFnExprForType(u.key, oCtx)})` : mapped;
    }
    default:
      return expr;
  }
}

/** Emits a wire decoder expression producing `WireType` and pushing errors onto `errs`. */
export function compileDecodeValueExpr(
  rawExpr: string,
  t: SemType,
  pathExpr: string,
  errsVar: string,
  wireCtx: CompileContext,
  meta: AppCodecMeta,
  opts: CodecOptions,
  skipNamedRef = false,
): string {
  const subDec = (r: string, st: SemType, p: string, subOpts = codecForType(st, meta, opts)) =>
    compileDecodeValueExpr(r, st, p, errsVar, wireCtx, meta, subOpts, false);
  if (!skipNamedRef && t.kind === 'refined_alias') {
    const fn = resolveTsNamedCodecRef(t, wireCtx.tsNameByKey, false);
    if (fn !== undefined) return `_dec_${fn}(${rawExpr}, ${pathExpr}, ${errsVar})`;
  }
  const u = unwrapType(t);
  switch (u.kind) {
    case 'unit':
      return `_dUnit(${rawExpr}, ${pathExpr}, ${errsVar})`;
    case 'bool':
      return `_dBool(${rawExpr}, ${pathExpr}, ${errsVar})`;
    case 'string':
      return `_dStr(${rawExpr}, ${pathExpr}, ${errsVar})`;
    case 'bytes': {
      const { encoding: enc, minB, maxB } = resolveTsBytesCodecPlan(u, meta, opts);
      if (enc === 'raw') {
        return `((_rv, _rp): Uint8Array => { if (!(_rv instanceof Uint8Array)) { ${errsVar}.push({ path: _rp, message: 'Expected Uint8Array' }); return new Uint8Array(0); }${minB !== undefined ? ` if (_rv.byteLength < ${minB}) ${errsVar}.push({ path: _rp, message: 'Bytes length below ${minB}' });` : ''}${maxB !== undefined ? ` if (_rv.byteLength > ${maxB}) ${errsVar}.push({ path: _rp, message: 'Bytes length exceeds ${maxB}' });` : ''} return _rv; })(${rawExpr}, ${pathExpr})`;
      }
      const bArgs = minB !== undefined || maxB !== undefined ? `, ${minB ?? 'undefined'}, ${maxB ?? 'undefined'}` : '';
      return `((_rv, _rp): string => { if (typeof _rv !== 'string') { ${errsVar}.push({ path: _rp, message: 'Expected ${enc} bytes string' }); return ''; } try { decodeBytesWire(_rv, ${JSON.stringify(enc)}${bArgs}); } catch (e) { ${errsVar}.push({ path: _rp, message: e instanceof Error ? e.message : String(e) }); } return _rv; })(${rawExpr}, ${pathExpr})`;
    }
    case 'int':
      return opts.int === 'bigint' ? `_dBigInt(${rawExpr}, ${pathExpr}, ${errsVar})` : `_dNumInt(${rawExpr}, ${pathExpr}, ${errsVar})`;
    case 'decimal': {
      const isNum = (opts.decimal ?? 'string') === 'number';
      if (isNum) {
        return `((_rv, _rp): number => { if (typeof _rv !== 'number' || !Number.isFinite(_rv)) { ${errsVar}.push({ path: _rp, message: 'Expected finite decimal number' }); return 0; } try { parseCanonDecimalNumber(_rv, ${u.precision}, ${u.scale}); } catch (e) { ${errsVar}.push({ path: _rp, message: e instanceof Error ? e.message : String(e) }); } return _rv; })(${rawExpr}, ${pathExpr})`;
      }
      return `((_rv, _rp): string => { if (typeof _rv !== 'string') { ${errsVar}.push({ path: _rp, message: 'Expected decimal string' }); return ''; } try { parseCanonDecimalFixed(_rv, ${u.precision}, ${u.scale}); } catch (e) { ${errsVar}.push({ path: _rp, message: e instanceof Error ? e.message : String(e) }); } return _rv; })(${rawExpr}, ${pathExpr})`;
    }
    case 'interval': {
      const wT = wireTypeTS(u, wireCtx, opts, false, meta);
      const elOpts = codecForType(u.elem, meta, opts);
      const sDec = subDec(`${tsHasOwnProp('_ro', 'start')} ? _ro.start : undefined`, u.elem, `_jp(_rp, "start")`, elOpts);
      const eDec = subDec(`${tsHasOwnProp('_ro', 'end')} ? _ro.end : undefined`, u.elem, `_jp(_rp, "end")`, elOpts);
      const cmpExpr = tsAppIntervalWireCmpExpr(u.elem, elOpts);
      const extraChk =
        (opts.extra_keys ?? 'reject') === 'reject'
          ? ` for (const _k of Object.keys(_ro)) { if (_k !== 'start' && _k !== 'end') ${errsVar}.push({ path: _jp(_rp, _k), message: 'Unknown interval property' }); }`
          : '';
      return `((_rr, _rp): ${wT} => { const _ro = _dObj(_rr, _rp, ${errsVar}); if (_ro === null) return {} as ${wT}; const _before = ${errsVar}.length;${extraChk} const _s = ${sDec}; const _e = ${eDec}; if (${errsVar}.length === _before && (${cmpExpr})(_s, _e) > 0) ${errsVar}.push({ path: _rp, message: 'Invalid interval: start must be <= end' }); return { start: _s, end: _e }; })(${rawExpr}, ${pathExpr})`;
    }
    case 'duration':
      if (opts.temporal === 'iso_string' || opts.temporal === 'temporal_api') {
        const sDec = `((_rv, _rp): string => { const _s = _dStr(_rv, _rp, ${errsVar}); if (typeof _rv === 'string' && _canonParseIsoDurationMs(_s) === null) ${errsVar}.push({ path: _rp, message: 'Invalid ISO duration' }); return _s; })(${rawExpr}, ${pathExpr})`;
        return opts.temporal === 'temporal_api'
          ? `((_rv, _rp) => { const _s = ${sDec}; try { return Temporal.Duration.from(_s); } catch { ${errsVar}.push({ path: _rp, message: 'Invalid ISO duration' }); return Temporal.Duration.from('PT0S'); } })(${rawExpr}, ${pathExpr})`
          : sDec;
      }
      return (opts.duration_int ?? opts.int) === 'bigint'
        ? `_dBigInt(${rawExpr}, ${pathExpr}, ${errsVar})`
        : `_dNumInt(${rawExpr}, ${pathExpr}, ${errsVar})`;
    case 'timestamp':
      if (opts.temporal === 'iso_string' || opts.temporal === 'temporal_api') {
        const sDec = `((_rv, _rp): string => { const _s = _dStr(_rv, _rp, ${errsVar}); if (_s.length > 0 && !_canonIsValidIsoTimestamp(_s)) ${errsVar}.push({ path: _rp, message: 'Invalid ISO timestamp' }); return _s; })(${rawExpr}, ${pathExpr})`;
        return opts.temporal === 'temporal_api'
          ? `((_rv, _rp) => { const _s = ${sDec}; try { return Temporal.Instant.from(_s); } catch { ${errsVar}.push({ path: _rp, message: 'Invalid Temporal.Instant' }); return Temporal.Instant.fromEpochMilliseconds(0); } })(${rawExpr}, ${pathExpr})`
          : sDec;
      }
      if (opts.wire === 'bytes') return `_dTsBytes(${rawExpr}, ${pathExpr}, ${errsVar})`;
      if (opts.wire === 'string') return `_dTsStr(${rawExpr}, ${pathExpr}, ${errsVar})`;
      return (opts.timestamp_int ?? opts.int) === 'bigint'
        ? `_dBigInt(${rawExpr}, ${pathExpr}, ${errsVar})`
        : `_dNumInt(${rawExpr}, ${pathExpr}, ${errsVar})`;
    case 'atom':
    case 'entity':
    case 'opaque': {
      const fn =
        !skipNamedRef && u.area !== undefined && u.name !== undefined ? wireCtx.tsNameByKey.get(typeKey(u.area, u.name)) : undefined;
      if (fn !== undefined) return `_dec_${fn}(${rawExpr}, ${pathExpr}, ${errsVar})`;
      if (u.kind === 'opaque') {
        return opts.wire === 'bytes' ? `_dBytes(${rawExpr}, ${pathExpr}, ${errsVar})` : `_dStr(${rawExpr}, ${pathExpr}, ${errsVar})`;
      }
      return `_dHandle(${rawExpr}, ${pathExpr}, ${errsVar})`;
    }
    case 'refined': {
      const rx =
        u.alphabet === 'digits'
          ? '/^[0-9]*$/'
          : u.alphabet === 'hex'
            ? '/^[0-9a-fA-F]*$/'
            : u.alphabet === 'ascii_printable'
              ? '/^[\\x20-\\x7e]*$/'
              : 'null';
      const patArg = u.pattern !== undefined ? `, new RegExp(${JSON.stringify(u.pattern)}, "u")` : '';
      const fmtArg = u.format !== undefined ? `, ${JSON.stringify(u.format)}` : patArg.length > 0 ? ', undefined' : '';
      return u.base === 'int'
        ? opts.int === 'bigint'
          ? `_dRefBigInt(${rawExpr}, ${pathExpr}, ${errsVar}, ${u.min}n, ${u.max}n)`
          : `_dRefNumInt(${rawExpr}, ${pathExpr}, ${errsVar}, ${u.min}n, ${u.max}n)`
        : `_dRefStr(${rawExpr}, ${pathExpr}, ${errsVar}, ${u.min}, ${u.max}, ${rx}${fmtArg}${patArg})`;
    }
    case 'enum':
    case 'lattice':
    case 'subset':
    case 'record':
    case 'union': {
      const fn =
        !skipNamedRef && u.area !== undefined && u.name !== undefined ? wireCtx.tsNameByKey.get(typeKey(u.area, u.name)) : undefined;
      if (fn !== undefined) return `_dec_${fn}(${rawExpr}, ${pathExpr}, ${errsVar})`;
      if (u.kind === 'record') {
        const wRecT = wireTypeTS(u, wireCtx, opts, false, meta);
        const rest = u.restField;
        const fixedEntries = [...u.fields.entries()].filter(([fn2]) => rest === undefined || fn2 !== rest.name);
        const fixedWireKeys = fixedEntries.map(([fn2]) => resolveWireFieldName(fn2, opts));
        const fields: string[] = [];
        const omitStmts: string[] = [];
        fixedEntries.forEach(([fn2, ft], i) => {
          const wk = fixedWireKeys[i]!;
          const uf = unwrapType(ft);
          const fOpts = codecForType(ft, meta, opts);
          const ownRead = `${tsHasOwnProp('_ro', wk)} ? ${tsPropAccess('_ro', wk)} : undefined`;
          if (uf.kind === 'option' && !needsBoxedOption(uf.elem)) {
            const fMode = resolveFieldOptionMode(fn2, wk, opts);
            const decExpr = `_dOpt(${ownRead}, _jp(_rp, ${JSON.stringify(wk)}), ${errsVar}, ${JSON.stringify(fMode)}, (_rv, _rp2) => ${subDec('_rv', uf.elem, '_rp2', codecForType(uf.elem, meta, opts))}) as (${wireTypeTS(uf.elem, wireCtx, codecForType(uf.elem, meta, opts), false, meta)}${wireOptionSuffix(fMode)})`;
            if (fMode === 'omit') {
              omitStmts.push(`{ const _ov = ${decExpr}; if (_ov !== undefined && _ov !== null) _out[${JSON.stringify(wk)}] = _ov; }`);
              return;
            }
            fields.push(`${tsObjPropKey(wk)}: ${decExpr}`);
            return;
          }
          fields.push(`${tsObjPropKey(wk)}: ${subDec(ownRead, ft, `_jp(_rp, ${JSON.stringify(wk)})`, fOpts)}`);
        });
        if (rest !== undefined) {
          const body = compileRestRecordDecodeBody(
            '_ro',
            '_rp',
            errsVar,
            rest,
            fixedWireKeys,
            fields,
            wireCtx,
            meta,
            opts,
            compileDecodeValueExpr,
          );
          return `((_rr, _rp): ${wRecT} => { const _ro = _dObj(_rr, _rp, ${errsVar}); if (_ro === null) return {} as ${wRecT}; ${body} ${omitStmts.join(' ')} return _out as unknown as ${wRecT}; })(${rawExpr}, ${pathExpr})`;
        }
        if (omitStmts.length > 0) {
          return `((_rr, _rp): ${wRecT} => { const _ro = _dObj(_rr, _rp, ${errsVar}); if (_ro === null) return {} as ${wRecT}; const _out: Record<string, unknown> = { ${fields.join(', ')} }; ${omitStmts.join(' ')} return _out as unknown as ${wRecT}; })(${rawExpr}, ${pathExpr})`;
        }
        return `((_rr, _rp): ${wRecT} => { const _ro = _dObj(_rr, _rp, ${errsVar}); if (_ro === null) return {} as ${wRecT}; return { ${fields.join(', ')} }; })(${rawExpr}, ${pathExpr})`;
      }
      return rawExpr;
    }
    case 'option': {
      const elemOpts = codecForType(u.elem, meta, opts);
      if (needsBoxedOption(u.elem)) {
        return `_dBoxOpt(${rawExpr}, ${pathExpr}, ${errsVar}, (_rv, _rp) => ${subDec('_rv', u.elem, '_rp', elemOpts)})`;
      }
      const mode = opts.option ?? 'null';
      return `(_dOpt(${rawExpr}, ${pathExpr}, ${errsVar}, ${JSON.stringify(mode)}, (_rv, _rp) => ${subDec('_rv', u.elem, '_rp', elemOpts)}) as (${wireTypeTS(u.elem, wireCtx, elemOpts, false, meta)}${wireOptionSuffix(mode)}))`;
    }
    case 'result':
      return `_dRes(${rawExpr}, ${pathExpr}, ${errsVar}, (_rv, _rp) => ${subDec('_rv', u.ok, '_rp')}, (_rv, _rp) => ${subDec('_rv', u.err, '_rp')})`;
    case 'list':
    case 'set': {
      const minL = u.kind === 'list' && u.lenBounds !== undefined ? u.lenBounds.min : 0;
      const maxL = u.kind === 'list' && u.lenBounds !== undefined ? u.lenBounds.max : 'Infinity';
      return `_dArr(${rawExpr}, ${pathExpr}, ${errsVar}, ${minL}, ${maxL}, (_rv, _rp) => ${subDec('_rv', u.elem, '_rp')})`;
    }
    case 'tuple': {
      const decs = u.elems.map((et, i) => `(_rv, _rp) => ${subDec('_rv', et, `_jpi(_rp, ${i})`)}`).join(', ');
      return `(_dTup(${rawExpr}, ${pathExpr}, ${errsVar}, [${decs}]) as ${wireTypeTS(u, wireCtx, opts, false, meta)})`;
    }
    case 'map': {
      const kOpts = codecForType(u.key, meta, opts);
      const keyMode = tsMapKeyModeSpec(u.key, meta, kOpts);
      const hasBounds = u.lenBounds !== undefined && (u.lenBounds.min > 0 || u.lenBounds.max < Number.MAX_SAFE_INTEGER);
      const minL = u.lenBounds !== undefined ? u.lenBounds.min : 0;
      const maxL = u.lenBounds !== undefined && u.lenBounds.max < Number.MAX_SAFE_INTEGER ? u.lenBounds.max : 'Infinity';
      const extraArgs = hasBounds
        ? `, ${JSON.stringify(keyMode)}, ${minL}, ${maxL}`
        : keyMode === 'default'
          ? ''
          : `, ${JSON.stringify(keyMode)}`;
      return `_dMap(${rawExpr}, ${pathExpr}, ${errsVar}, (_rk, _rp) => ${subDec('_rk', u.key, '_rp', kOpts)}, (_rv, _rp) => ${subDec('_rv', u.value, '_rp')}${extraArgs})`;
    }
    default:
      return rawExpr;
  }
}
