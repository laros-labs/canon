import { codecForType, codecForTypeEntry, resolveAreaAppCodec, type AppCodecMeta } from '../../../core/app-codec.ts';
import {
  resolveFieldOptionMode,
  resolveWireFieldName,
  type CodecOptions,
} from '../../../core/config-codec.ts';
import { needsBoxedOption } from '../../../core/ir/canonical.ts';
import { unwrapType, type SemType } from '../../../core/types.ts';
import { isIdentityCodec } from './app-codec-identity.ts';
import { compareFnExprForType, type CompileContext } from './context.ts';
import { sanitizeIdent, typeKey } from './names.ts';
import { tsHasOwnProp, tsObjPropKey, tsPropAccess, tsTypePropKey } from './app-rewrite.ts';

export { codecForType, codecForTypeEntry, resolveAreaAppCodec, type AppCodecMeta };

export function wireOptionSuffix(mode: string): string {
  if (mode === 'undefined' || mode === 'omit') return ' | undefined';
  if (mode === 'nullish') return ' | null | undefined';
  return ' | null';
}

function optionDefaultExpr(mode: string): string {
  return mode === 'undefined' || mode === 'omit' ? 'undefined' : 'null';
}

/** Returns the wire-level TypeScript type expression for `t`. */
export function wireTypeTS(
  t: SemType,
  wireCtx: CompileContext,
  opts: CodecOptions,
  forReturn = false,
): string {
  if (t.kind === 'refined_alias') {
    return wireCtx.tsNameByKey.get(typeKey(t.area, t.name)) ?? sanitizeIdent(t.name);
  }
  const u = unwrapType(t);
  switch (u.kind) {
    case 'unit': return forReturn ? 'void' : 'undefined';
    case 'bool': return 'boolean';
    case 'string': return 'string';
    case 'int':
      return opts.int === 'bigint' ? 'bigint' : 'number';
    case 'duration':
      return (opts.duration_int ?? opts.int) === 'bigint' ? 'bigint' : 'number';
    case 'timestamp':
      if (opts.wire === 'bytes') return 'Uint8Array';
      if (opts.wire === 'string') return 'string';
      return (opts.timestamp_int ?? opts.int) === 'bigint' ? 'bigint' : 'number';
    case 'refined':
      return u.base === 'int' ? (opts.int === 'bigint' ? 'bigint' : 'number') : 'string';
    case 'opaque':
      return wireCtx.tsNameByKey.get(typeKey(u.area, u.name)) ?? (opts.wire === 'bytes' ? 'Uint8Array' : 'string');
    case 'atom':
    case 'entity':
    case 'enum':
    case 'lattice':
    case 'subset':
    case 'union':
      return wireCtx.tsNameByKey.get(typeKey(u.area, u.name)) ?? sanitizeIdent(u.name);
    case 'record':
      if (u.area !== undefined && u.name !== undefined) {
        return wireCtx.tsNameByKey.get(typeKey(u.area, u.name)) ?? sanitizeIdent(u.name);
      }
      return emitInlineWireRecordTS(u.fields, wireCtx, opts);
    case 'option':
      if (needsBoxedOption(u.elem)) {
        return `({ readonly tag: 'none' } | { readonly tag: 'some'; readonly value: ${wireTypeTS(u.elem, wireCtx, opts)} })`;
      }
      return `(${wireTypeTS(u.elem, wireCtx, opts)}${wireOptionSuffix(opts.option ?? 'null')})`;
    case 'result':
      return `CanonResult<${wireTypeTS(u.ok, wireCtx, opts)}, ${wireTypeTS(u.err, wireCtx, opts)}>`;
    case 'list':
    case 'set':
      return `readonly (${wireTypeTS(u.elem, wireCtx, opts)})[]`;
    case 'tuple':
      return `readonly [${u.elems.map((e) => wireTypeTS(e, wireCtx, opts)).join(', ')}]`;
    case 'map':
      return `readonly (readonly [${wireTypeTS(u.key, wireCtx, opts)}, ${wireTypeTS(u.value, wireCtx, opts)}])[]`;
    case 'never':
      return 'never';
    default:
      return 'unknown';
  }
}

function emitInlineWireRecordTS(
  fields: ReadonlyMap<string, SemType>,
  wireCtx: CompileContext,
  opts: CodecOptions,
): string {
  const parts: string[] = [];
  for (const [fn, ft] of fields) {
    parts.push(formatWireRecordField(fn, ft, wireCtx, opts));
  }
  return `{ ${parts.join('; ')} }`;
}

/** Formats one record field for wire TS types. */
export function formatWireRecordField(
  fn: string,
  ft: SemType,
  wireCtx: CompileContext,
  opts: CodecOptions,
): string {
  const wk = resolveWireFieldName(fn, opts);
  const k = tsTypePropKey(wk);
  const uf = unwrapType(ft);
  if (uf.kind === 'option' && !needsBoxedOption(uf.elem)) {
    const fMode = resolveFieldOptionMode(fn, wk, opts);
    const optMark = fMode === 'undefined' || fMode === 'omit' || fMode === 'nullish' ? '?' : '';
    return `readonly ${k}${optMark}: ${wireTypeTS(uf.elem, wireCtx, opts)}${wireOptionSuffix(fMode)}`;
  }
  return `readonly ${k}: ${wireTypeTS(ft, wireCtx, opts)}`;
}

/** Shared converter from internal oracle record value to wire object respecting `field_options` & `omit`. */
export function compileTsRecordFromInternalExpr(
  valExpr: string,
  u: Extract<SemType, { kind: 'record' }>,
  wireCtx: CompileContext,
  oracleCtx: CompileContext,
  meta: AppCodecMeta,
  opts: CodecOptions,
): string {
  const entries = [...u.fields.entries()];
  const props = entries.map(([fn, ft]) => {
    const wk = resolveWireFieldName(fn, opts);
    const uf = unwrapType(ft);
    if (uf.kind === 'option' && !needsBoxedOption(uf.elem)) {
      const fMode = resolveFieldOptionMode(fn, wk, opts);
      const fieldOpts: CodecOptions = { ...opts, option: fMode };
      const converted = compileCodecConvertExpr(`${valExpr}.${fn}`, ft, wireCtx, meta, fieldOpts, 'from', oracleCtx);
      if (fMode === 'omit') {
        return `...((_fo) => _fo === null ? {} : { ${tsObjPropKey(wk)}: ${compileCodecConvertExpr('_fo', uf.elem, wireCtx, meta, codecForType(uf.elem, meta, opts), 'from', oracleCtx)} })(${valExpr}.${fn})`;
      }
      return `${tsObjPropKey(wk)}: ${converted}`;
    }
    return `${tsObjPropKey(wk)}: ${compileCodecConvertExpr(`${valExpr}.${fn}`, ft, wireCtx, meta, opts, 'from', oracleCtx)}`;
  });
  return `{ ${props.join(', ')} }`;
}

function isSimpleIdentExpr(expr: string): boolean {
  return /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(expr);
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
    case 'unit': return dir === 'to' ? expr : `((_u) => { void _u; return undefined; })(${expr})`;
    case 'bool':
    case 'string':
      return expr;
    case 'int':
      return opts.int === 'bigint' ? expr : dir === 'to' ? `_fromSafeNum(${expr})` : `_toSafeNum(${expr})`;
    case 'duration':
      return (opts.duration_int ?? opts.int) === 'bigint' ? expr : dir === 'to' ? `_fromSafeNum(${expr})` : `_toSafeNum(${expr})`;
    case 'timestamp':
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
      const fn = !skipNamedRef && u.area !== undefined && u.name !== undefined
        ? wireCtx.tsNameByKey.get(typeKey(u.area, u.name))
        : undefined;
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
      const fn = !skipNamedRef && u.area !== undefined && u.name !== undefined
        ? wireCtx.tsNameByKey.get(typeKey(u.area, u.name))
        : undefined;
      if (fn !== undefined) return `${prefix}${fn}(${expr})`;
      if (u.kind === 'record') {
        if (dir === 'from') return `((_cv) => (${compileTsRecordFromInternalExpr('_cv', u, wireCtx, oCtx, meta, opts)}))(${expr})`;
        const fields = [...u.fields.entries()].map(([f, ft]) => {
          const wk = resolveWireFieldName(f, opts);
          const uf = unwrapType(ft);
          const fOpts: CodecOptions = uf.kind === 'option' && !needsBoxedOption(uf.elem)
            ? { ...opts, option: resolveFieldOptionMode(f, wk, opts) }
            : codecForType(ft, meta, opts);
          return `${tsObjPropKey(f)}: ${recur(tsPropAccess('_cv', wk), ft, fOpts)}`;
        });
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
        if (isSimpleIdentExpr(expr)) {
          const nullCond = mode === 'null' ? `${expr} === null` : `${expr} === null || ${expr} === undefined`;
          return `${nullCond} ? null : ${recur(expr, u.elem, elemOpts)}`;
        }
        const owCond = mode === 'null' ? '_ow === null' : '_ow === null || _ow === undefined';
        return `((_ow) => ${owCond} ? null : ${recur('_ow', u.elem, elemOpts)})(${expr})`;
      }
      if (isSimpleIdentExpr(expr)) {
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
    const fn = wireCtx.tsNameByKey.get(typeKey(t.area, t.name));
    if (fn !== undefined) return `_dec_${fn}(${rawExpr}, ${pathExpr}, ${errsVar})`;
  }
  const u = unwrapType(t);
  switch (u.kind) {
    case 'unit': return `_dUnit(${rawExpr}, ${pathExpr}, ${errsVar})`;
    case 'bool': return `_dBool(${rawExpr}, ${pathExpr}, ${errsVar})`;
    case 'string': return `_dStr(${rawExpr}, ${pathExpr}, ${errsVar})`;
    case 'int':
      return opts.int === 'bigint' ? `_dBigInt(${rawExpr}, ${pathExpr}, ${errsVar})` : `_dNumInt(${rawExpr}, ${pathExpr}, ${errsVar})`;
    case 'duration':
      return (opts.duration_int ?? opts.int) === 'bigint' ? `_dBigInt(${rawExpr}, ${pathExpr}, ${errsVar})` : `_dNumInt(${rawExpr}, ${pathExpr}, ${errsVar})`;
    case 'timestamp':
      if (opts.wire === 'bytes') return `_dTsBytes(${rawExpr}, ${pathExpr}, ${errsVar})`;
      if (opts.wire === 'string') return `_dTsStr(${rawExpr}, ${pathExpr}, ${errsVar})`;
      return (opts.timestamp_int ?? opts.int) === 'bigint' ? `_dBigInt(${rawExpr}, ${pathExpr}, ${errsVar})` : `_dNumInt(${rawExpr}, ${pathExpr}, ${errsVar})`;
    case 'atom':
    case 'entity':
    case 'opaque': {
      const fn = !skipNamedRef && u.area !== undefined && u.name !== undefined
        ? wireCtx.tsNameByKey.get(typeKey(u.area, u.name))
        : undefined;
      if (fn !== undefined) return `_dec_${fn}(${rawExpr}, ${pathExpr}, ${errsVar})`;
      if (u.kind === 'opaque') {
        return opts.wire === 'bytes' ? `_dBytes(${rawExpr}, ${pathExpr}, ${errsVar})` : `_dStr(${rawExpr}, ${pathExpr}, ${errsVar})`;
      }
      return `_dHandle(${rawExpr}, ${pathExpr}, ${errsVar})`;
    }
    case 'refined': {
      const rx = u.alphabet === 'digits' ? '/^[0-9]*$/' : u.alphabet === 'hex' ? '/^[0-9a-fA-F]*$/' : u.alphabet === 'ascii_printable' ? '/^[\\x20-\\x7e]*$/' : 'null';
      return u.base === 'int'
        ? (opts.int === 'bigint'
          ? `_dRefBigInt(${rawExpr}, ${pathExpr}, ${errsVar}, ${u.min}n, ${u.max}n)`
          : `_dRefNumInt(${rawExpr}, ${pathExpr}, ${errsVar}, ${u.min}n, ${u.max}n)`)
        : `_dRefStr(${rawExpr}, ${pathExpr}, ${errsVar}, ${u.min}, ${u.max}, ${rx})`;
    }
    case 'enum':
    case 'lattice':
    case 'subset':
    case 'record':
    case 'union': {
      const fn = !skipNamedRef && u.area !== undefined && u.name !== undefined
        ? wireCtx.tsNameByKey.get(typeKey(u.area, u.name))
        : undefined;
      if (fn !== undefined) return `_dec_${fn}(${rawExpr}, ${pathExpr}, ${errsVar})`;
      if (u.kind === 'record') {
        const wRecT = wireTypeTS(u, wireCtx, opts);
        const fields = [...u.fields.entries()].map(([fn2, ft]) => {
          const wk = resolveWireFieldName(fn2, opts);
          const uf = unwrapType(ft);
          const fOpts = codecForType(ft, meta, opts);
          const ownRead = `${tsHasOwnProp('_ro', wk)} ? ${tsPropAccess('_ro', wk)} : undefined`;
          if (uf.kind === 'option' && !needsBoxedOption(uf.elem)) {
            const fMode = resolveFieldOptionMode(fn2, wk, opts);
            const decExpr = `_dOpt(${ownRead}, _jp(_rp, ${JSON.stringify(wk)}), ${errsVar}, ${JSON.stringify(fMode)}, (_rv, _rp2) => ${subDec('_rv', uf.elem, '_rp2', codecForType(uf.elem, meta, opts))}) as (${wireTypeTS(uf.elem, wireCtx, fOpts)}${wireOptionSuffix(fMode)})`;
            return fMode === 'omit'
              ? `...((_ov) => (_ov === undefined || _ov === null ? {} : { ${tsObjPropKey(wk)}: _ov }))(${decExpr})`
              : `${tsObjPropKey(wk)}: ${decExpr}`;
          }
          return `${tsObjPropKey(wk)}: ${subDec(ownRead, ft, `_jp(_rp, ${JSON.stringify(wk)})`, fOpts)}`;
        });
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
      return `(_dOpt(${rawExpr}, ${pathExpr}, ${errsVar}, ${JSON.stringify(mode)}, (_rv, _rp) => ${subDec('_rv', u.elem, '_rp', elemOpts)}) as (${wireTypeTS(u.elem, wireCtx, elemOpts)}${wireOptionSuffix(mode)}))`;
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
      return `(_dTup(${rawExpr}, ${pathExpr}, ${errsVar}, [${decs}]) as ${wireTypeTS(u, wireCtx, opts)})`;
    }
    case 'map':
      return `_dMap(${rawExpr}, ${pathExpr}, ${errsVar}, (_rk, _rp) => ${subDec('_rk', u.key, '_rp')}, (_rv, _rp) => ${subDec('_rv', u.value, '_rp')})`;
    default:
      return rawExpr;
  }
}
