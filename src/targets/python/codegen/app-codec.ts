import { codecForType, wireEnumMembers, type AppCodecMeta } from '../../../core/app-codec.ts';
import { resolveCodecBytesEncoding, resolveFieldOptionMode, resolveWireFieldName, type CodecOptions } from '../../../core/config-codec.ts';
import { needsBoxedOption } from '../../../core/ir/canonical.ts';
import { resolvePyMapKeyMode } from '../shared/map-key-mode.ts';
import { unwrapType, type SemType } from '../../../core/types.ts';
import { PY_ISO_DUR_RX } from '../shared/temporal.ts';
import { compilePyDefaultWireExpr, pyLit, rewritePyOracleLinesSafe } from './app-codec-defaults.ts';
import {
  allocateUniquePyIdents,
  pyCompareFnExprForType,
  pyFieldForType,
  pyFieldIdent,
  pyIdent,
  pyTypeKey,
  type PyCompileContext,
} from './context.ts';

export { compilePyDefaultWireExpr, pyLit, rewritePyOracleLinesSafe, pyFieldIdent as pyWireIdent };

/** Maps a Canon SemType to its Python wire type annotation. */
export function wireTypePy(t: SemType, wireCtx: PyCompileContext, opts: CodecOptions, meta?: AppCodecMeta): string {
  const sub = (st: SemType) => wireTypePy(st, wireCtx, meta !== undefined ? codecForType(st, meta, opts) : opts, meta);
  if (t.kind === 'refined_alias') {
    const known = wireCtx.pyNameByKey.get(pyTypeKey(t.area, t.name));
    if (known !== undefined) return known;
  }
  const u = unwrapType(t);
  switch (u.kind) {
    case 'unit':
      return 'None';
    case 'bool':
      return 'bool';
    case 'string':
      return 'str';
    case 'bytes':
      return resolveCodecBytesEncoding(opts) === 'raw' ? 'bytes' : 'str';
    case 'int':
      return 'int';
    case 'decimal':
      return opts.decimal === 'number' ? '_Decimal | int | float' : 'str';
    case 'interval':
      return 'dict[str, Any]';
    case 'duration':
      return opts.temporal === 'temporal_api' ? '_td' : opts.temporal === 'iso_string' ? 'str' : 'int';
    case 'timestamp':
      if (opts.temporal === 'temporal_api') return '_dt';
      if (opts.temporal === 'epoch_ms') return 'int';
      if (opts.temporal === 'iso_string') return 'str';
      return opts.wire === 'bytes' ? 'bytes' : opts.wire === 'string' ? 'str' : 'int';
    case 'refined':
      return u.base === 'int' ? 'int' : 'str';
    case 'opaque':
      return (
        (u.area !== undefined && u.name !== undefined ? wireCtx.pyNameByKey.get(pyTypeKey(u.area, u.name)) : undefined) ??
        (opts.wire === 'bytes' ? 'bytes' : 'str')
      );
    case 'atom':
    case 'entity':
    case 'enum':
    case 'lattice':
    case 'subset':
    case 'union':
      return (
        (u.area !== undefined && u.name !== undefined ? wireCtx.pyNameByKey.get(pyTypeKey(u.area, u.name)) : undefined) ??
        pyIdent(u.name ?? 'Any')
      );
    case 'record':
      return u.area !== undefined && u.name !== undefined
        ? (wireCtx.pyNameByKey.get(pyTypeKey(u.area, u.name)) ?? 'dict[str, Any]')
        : 'dict[str, Any]';
    case 'option':
      return needsBoxedOption(u.elem) ? 'dict[str, Any]' : `${sub(u.elem)} | None`;
    case 'result':
      return `CanonResult[${sub(u.ok)}, ${sub(u.err)}]`;
    case 'list':
    case 'set':
      return `list[${sub(u.elem)}]`;
    case 'tuple':
      return u.elems.length === 0 ? 'tuple[()]' : `tuple[${u.elems.map(et => sub(et)).join(', ')}]`;
    case 'map':
      return `list[tuple[${sub(u.key)}, ${sub(u.value)}]]`;
    default:
      return 'Any';
  }
}

/** Compiles a Python expression converting `expr` of type `t` between wire and internal oracle shapes. */
export function compilePyCodecConvertExpr(
  expr: string,
  t: SemType,
  wireCtx: PyCompileContext,
  meta: AppCodecMeta,
  opts: CodecOptions,
  dir: 'to' | 'from',
  oracleCtx?: PyCompileContext,
  skipNamedRef = false,
): string {
  const prefix = dir === 'to' ? '_to_i_' : '_from_i_';
  const oCtx = oracleCtx ?? wireCtx;
  const recur = (e: string, st: SemType, subOpts = codecForType(st, meta, opts)) =>
    compilePyCodecConvertExpr(e, st, wireCtx, meta, subOpts, dir, oCtx, false);
  if (!skipNamedRef && t.kind === 'refined_alias') {
    const fn = wireCtx.pyNameByKey.get(pyTypeKey(t.area, t.name));
    if (fn !== undefined) return `${prefix}${fn}(${expr})`;
  }
  const u = unwrapType(t);
  switch (u.kind) {
    case 'unit':
    case 'bool':
    case 'string':
    case 'int':
    case 'refined':
      return expr;
    case 'bytes': {
      const enc = JSON.stringify(resolveCodecBytesEncoding(opts));
      const lo = u.lenBounds?.min ?? 0;
      const hi = u.lenBounds?.max ?? 'None';
      return dir === 'from' ? `_canon_encode_bytes(${expr}, ${enc})` : `_canon_decode_bytes(${expr}, ${enc}, ${lo}, ${hi})`;
    }
    case 'decimal':
      if (dir === 'from') {
        return opts.decimal === 'number' ? `float(${expr})` : `_canon_format_decimal(${expr}, ${u.scale})`;
      }
      return opts.decimal === 'number'
        ? `_canon_parse_decimal_number(${expr}, ${u.precision}, ${u.scale})`
        : `_canon_parse_decimal_fixed(${expr}, ${u.precision}, ${u.scale})`;
    case 'interval': {
      const eOpts = codecForType(u.elem, meta, opts);
      const sConv = recur('_iv["start"] if isinstance(_iv, dict) else _iv.start', u.elem, eOpts);
      const eConv = recur('_iv["end"] if isinstance(_iv, dict) else _iv.end', u.elem, eOpts);
      if (dir === 'to') {
        return `(lambda _iv: interval_of(${sConv}, ${eConv}, ${pyCompareFnExprForType(u.elem, oCtx)}))(${expr})`;
      }
      return `(lambda _iv: {"start": ${sConv}, "end": ${eConv}})(${expr})`;
    }
    case 'duration':
      if (opts.temporal === 'temporal_api')
        return dir === 'to' ? `int(round(${expr}.total_seconds() * 1000))` : `_td(milliseconds=int(${expr}))`;
      if (opts.temporal === 'iso_string')
        return dir === 'to'
          ? `(lambda _ds: _canon_parse_iso_duration_ms(_ds) if re.fullmatch(${PY_ISO_DUR_RX}, _ds) is not None else (_ for _ in ()).throw(ValueError(f'Invalid ISO duration: {_ds!r}')))(${expr})`
          : `_canon_format_iso_duration_ms(${expr})`;
      return expr;
    case 'timestamp':
      if (opts.temporal === 'temporal_api') {
        return dir === 'to' ? `_canon_to_epoch_ms(${expr})` : `_canon_from_epoch_ms(${expr})`;
      }
      if (opts.temporal === 'iso_string') {
        return dir === 'to' ? `_canon_to_epoch_ms(_canon_parse_iso_dt(${expr}))` : `_canon_format_iso_dt(${expr})`;
      }
      if (opts.temporal === 'epoch_ms') return expr;
      if (opts.wire === 'bytes') return dir === 'to' ? `int(bytes(${expr}).decode('utf-8'))` : `str(${expr}).encode('utf-8')`;
      if (opts.wire === 'string') return dir === 'to' ? `int(${expr})` : `str(${expr})`;
      return expr;
    case 'atom':
    case 'entity':
    case 'opaque': {
      const fn =
        !skipNamedRef && u.area !== undefined && u.name !== undefined ? wireCtx.pyNameByKey.get(pyTypeKey(u.area, u.name)) : undefined;
      if (fn !== undefined) return `${prefix}${fn}(${expr})`;
      if (u.kind === 'opaque') {
        return opts.wire !== 'bytes'
          ? expr
          : dir === 'to'
            ? `(${expr}.decode('utf-8') if isinstance(${expr}, (bytes, bytearray)) else ${expr})`
            : `${expr}.encode('utf-8')`;
      }
      return expr;
    }
    case 'enum':
    case 'lattice':
    case 'subset':
    case 'record':
    case 'union': {
      const fn =
        !skipNamedRef && u.area !== undefined && u.name !== undefined ? wireCtx.pyNameByKey.get(pyTypeKey(u.area, u.name)) : undefined;
      if (fn !== undefined) return `${prefix}${fn}(${expr})`;
      if (u.kind === 'record') {
        const fs = [...u.fields.entries()];
        if (dir === 'to') {
          const items = fs.map(([fn2, ft]) => {
            const wk = resolveWireFieldName(fn2, opts);
            const read = `(_rv.get(${JSON.stringify(wk)}) if isinstance(_rv, dict) else getattr(_rv, ${JSON.stringify(pyFieldIdent(wk))}))`;
            return `${JSON.stringify(pyFieldForType(fn2, u))}: ${recur(read, ft, codecForType(ft, meta, opts))}`;
          });
          return `(lambda _rv: canon_record_make({${items.join(', ')}}))(${expr})`;
        }
        const dictItems = fs.map(([fn2, ft]) => {
          const wk = resolveWireFieldName(fn2, opts);
          const conv = recur(`getattr(_rv, ${JSON.stringify(pyFieldForType(fn2, u))})`, ft, codecForType(ft, meta, opts));
          const omitNone =
            unwrapType(ft).kind === 'option' &&
            !needsBoxedOption((unwrapType(ft) as Extract<SemType, { kind: 'option' }>).elem) &&
            resolveFieldOptionMode(fn2, wk, opts) === 'omit';
          return `(${JSON.stringify(wk)}, ${conv}, ${omitNone ? 'True' : 'False'})`;
        });
        return `(lambda _rv: {_k: _v for _k, _v, _om in (${dictItems.join(', ')}${dictItems.length === 1 ? ',' : ''}) if not (_om and _v is None)})(${expr})`;
      }
      return expr;
    }
    case 'option': {
      const elemOpts = codecForType(u.elem, meta, opts);
      const inner = recur('_ov', u.elem, elemOpts);
      const boxed = needsBoxedOption(u.elem);
      if (dir === 'to') {
        return boxed
          ? `(lambda _cv: CANON_NONE if ((isinstance(_cv, dict) and _cv.get('tag') == 'none') or _cv is None) else canon_some((lambda _ov: ${inner})(_cv['value'] if isinstance(_cv, dict) else _cv)))(${expr})`
          : `(lambda _cv: None if _cv is None else (lambda _ov: ${inner})(_cv))(${expr})`;
      }
      return boxed
        ? `(lambda _cv: {'tag': 'none'} if isinstance(_cv, CanonNone) else {'tag': 'some', 'value': (lambda _ov: ${inner})(_cv.value)})(${expr})`
        : `(lambda _cv: None if _cv is None else (lambda _ov: ${inner})(_cv))(${expr})`;
    }
    case 'result':
      return `(lambda _rw: ok((lambda _rv: ${recur('_rv', u.ok)})(_rw.value)) if _rw.ok else err((lambda _rv: ${recur('_rv', u.err)})(_rw.value)))(${expr})`;
    case 'list':
      return dir === 'to'
        ? `tuple((lambda _el: ${recur('_el', u.elem)})(_el) for _el in (${expr}))`
        : `[(lambda _el: ${recur('_el', u.elem)})(_el) for _el in (${expr})]`;
    case 'set':
      return dir === 'to'
        ? `canon_sort([(lambda _el: ${recur('_el', u.elem)})(_el) for _el in (${expr})], ${pyCompareFnExprForType(u.elem, oCtx)})`
        : `[(lambda _el: ${recur('_el', u.elem)})(_el) for _el in (${expr})]`;
    case 'tuple':
      return `(lambda _cv: (${u.elems.map((et, i) => recur(`_cv[${i}]`, et)).join(', ')}${u.elems.length === 1 ? ',' : ''}))(${expr})`;
    case 'map':
      return dir === 'to'
        ? `(lambda _cv: canon_sort_entries([((lambda _mk: ${recur('_mk', u.key)})(_pair[0]), (lambda _mv: ${recur('_mv', u.value)})(_pair[1])) for _pair in (_cv.items() if isinstance(_cv, dict) else _cv)], ${pyCompareFnExprForType(u.key, oCtx)}))(${expr})`
        : `[((lambda _mk: ${recur('_mk', u.key)})(_mk), (lambda _mv: ${recur('_mv', u.value)})(_mv)) for _mk, _mv in (${expr})]`;
    default:
      return expr;
  }
}

function appMapKeyMode(t: SemType, meta: AppCodecMeta, opts: CodecOptions): unknown {
  return resolvePyMapKeyMode(t, meta, opts, (u, rOpts) => {
    const entries = [...u.fields.entries()];
    const attrs = allocateUniquePyIdents(entries.map(([fn]) => resolveWireFieldName(fn, rOpts)));
    return entries.map(([fn, ft], i) => ({ type: ft, keys: [attrs[i]!, resolveWireFieldName(fn, rOpts)] }));
  });
}

function compilePyDecodeContainerExpr(
  rawExpr: string,
  u: SemType,
  pathExpr: string,
  errsVar: string,
  wireCtx: PyCompileContext,
  meta: AppCodecMeta,
  opts: CodecOptions,
  subDec: (r: string, st: SemType, p: string, subOpts?: CodecOptions) => string,
): string | null {
  switch (u.kind) {
    case 'record': {
      const specs = [...u.fields.entries()].map(([fn2, ft]) => {
        const wk = resolveWireFieldName(fn2, opts);
        const uf = unwrapType(ft);
        const isUnboxedOpt = uf.kind === 'option' && !needsBoxedOption(uf.elem);
        const fMode = isUnboxedOpt ? resolveFieldOptionMode(fn2, wk, opts) : undefined;
        const fDec = isUnboxedOpt
          ? `_d_opt(_rv, _rp, ${errsVar}, ${JSON.stringify(fMode)}, lambda _iv, _ip: ${subDec('_iv', uf.elem, '_ip', codecForType(uf.elem, meta, opts))})`
          : subDec('_rv', ft, '_rp', codecForType(ft, meta, opts));
        return `(${JSON.stringify(wk)}, lambda _rv, _rp: ${fDec}, ${fMode === 'omit' ? 'True' : 'False'})`;
      });
      return `_d_rec_fields(${rawExpr}, ${pathExpr}, ${errsVar}, (${specs.join(', ')}${specs.length === 1 ? ',' : ''}))`;
    }
    case 'option': {
      const elemOpts = codecForType(u.elem, meta, opts);
      return needsBoxedOption(u.elem)
        ? `_d_box_opt(${rawExpr}, ${pathExpr}, ${errsVar}, lambda _rv, _rp: ${subDec('_rv', u.elem, '_rp', elemOpts)})`
        : `_d_opt(${rawExpr}, ${pathExpr}, ${errsVar}, ${JSON.stringify(opts.option ?? 'null')}, lambda _rv, _rp: ${subDec('_rv', u.elem, '_rp', elemOpts)})`;
    }
    case 'result':
      return `_d_res(${rawExpr}, ${pathExpr}, ${errsVar}, lambda _rv, _rp: ${subDec('_rv', u.ok, '_rp')}, lambda _rv, _rp: ${subDec('_rv', u.err, '_rp')})`;
    case 'list':
    case 'set': {
      const minL = u.kind === 'list' && u.lenBounds !== undefined ? u.lenBounds.min : 0;
      const maxL = u.kind === 'list' && u.lenBounds !== undefined ? String(u.lenBounds.max) : 'None';
      return `_d_arr(${rawExpr}, ${pathExpr}, ${errsVar}, ${minL}, ${maxL}, lambda _rv, _rp: ${subDec('_rv', u.elem, '_rp')})`;
    }
    case 'tuple': {
      const decs = u.elems.map((et, i) => `lambda _rv, _rp: ${subDec('_rv', et, `_jpi(_rp, ${i})`)}`).join(', ');
      return `_d_tup(${rawExpr}, ${pathExpr}, ${errsVar}, (${decs}${u.elems.length === 1 ? ',' : ''}))`;
    }
    case 'map': {
      const kOpts = codecForType(u.key, meta, opts);
      const keyMode = appMapKeyMode(u.key, meta, kOpts);
      const minL = u.lenBounds !== undefined ? u.lenBounds.min : 0;
      const maxL = u.lenBounds !== undefined && u.lenBounds.max < Number.MAX_SAFE_INTEGER ? String(u.lenBounds.max) : 'None';
      const tailArgs = keyMode === 'default' && minL === 0 && maxL === 'None' ? '' : `, ${JSON.stringify(keyMode)}, ${minL}, ${maxL}`;
      return `_d_map(${rawExpr}, ${pathExpr}, ${errsVar}, lambda _rk, _rp: ${subDec('_rk', u.key, '_rp', kOpts)}, lambda _rv, _rp: ${subDec('_rv', u.value, '_rp')}${tailArgs})`;
    }
    default:
      return null;
  }
}

/** Compiles a Python wire decoder expression validating `rawExpr` of type `t`. */
export function compilePyDecodeValueExpr(
  rawExpr: string,
  t: SemType,
  pathExpr: string,
  errsVar: string,
  wireCtx: PyCompileContext,
  meta: AppCodecMeta,
  opts: CodecOptions,
  skipNamedRef = false,
): string {
  const subDec = (r: string, st: SemType, p: string, subOpts = codecForType(st, meta, opts)) =>
    compilePyDecodeValueExpr(r, st, p, errsVar, wireCtx, meta, subOpts, false);
  if (!skipNamedRef && t.kind === 'refined_alias') {
    const fn = wireCtx.pyNameByKey.get(pyTypeKey(t.area, t.name));
    if (fn !== undefined) return `_dec_${fn}(${rawExpr}, ${pathExpr}, ${errsVar})`;
  }
  const u = unwrapType(t);
  switch (u.kind) {
    case 'unit':
      return `_d_unit(${rawExpr}, ${pathExpr}, ${errsVar})`;
    case 'bool':
      return `_d_bool(${rawExpr}, ${pathExpr}, ${errsVar})`;
    case 'string':
      return `_d_str(${rawExpr}, ${pathExpr}, ${errsVar})`;
    case 'bytes': {
      const enc = JSON.stringify(resolveCodecBytesEncoding(opts));
      const lo = u.lenBounds?.min ?? 0;
      const hi = u.lenBounds?.max ?? 'None';
      return `_d_bytes(${rawExpr}, ${pathExpr}, ${errsVar}, ${enc}, ${lo}, ${hi})`;
    }
    case 'int':
      return `_d_int(${rawExpr}, ${pathExpr}, ${errsVar})`;
    case 'decimal':
      return opts.decimal === 'number'
        ? `_d_decimal_number(${rawExpr}, ${pathExpr}, ${errsVar}, ${u.precision}, ${u.scale})`
        : `_d_decimal_fixed(${rawExpr}, ${pathExpr}, ${errsVar}, ${u.precision}, ${u.scale})`;
    case 'interval': {
      const eOpts = codecForType(u.elem, meta, opts);
      const decElem = `lambda _rv, _rp: ${subDec('_rv', u.elem, '_rp', eOpts)}`;
      const eu = unwrapType(u.elem);
      let cmpExpr = pyCompareFnExprForType(u.elem, wireCtx);
      let toDomainExpr = 'None';
      if (eu.kind === 'decimal') {
        cmpExpr = '(lambda _x, _y: -1 if _x < _y else (1 if _x > _y else 0))';
        toDomainExpr = 'lambda _x: _x if isinstance(_x, _Decimal) else _Decimal(_x)';
      } else if ((eu.kind === 'enum' || eu.kind === 'subset' || eu.kind === 'lattice') && eu.intValues !== undefined) {
        cmpExpr = '(lambda _x, _y: int(_x) - int(_y))';
      } else if (eu.kind === 'enum' || eu.kind === 'subset' || eu.kind === 'lattice') {
        const wireMems = wireEnumMembers(eu, eOpts);
        const rankDict = `{${wireMems.map((m, i) => `${JSON.stringify(m)}: ${i}`).join(', ')}}`;
        cmpExpr = `(lambda _x, _y: ${rankDict}[_x] - ${rankDict}[_y])`;
      } else if (eu.kind === 'timestamp' || eu.kind === 'duration') {
        cmpExpr = 'compare_int';
        const conv = compilePyCodecConvertExpr('_x', u.elem, wireCtx, meta, eOpts, 'to');
        if (conv !== '_x') toDomainExpr = `lambda _x: ${conv}`;
      }
      return `_d_interval(${rawExpr}, ${pathExpr}, ${errsVar}, ${decElem}, ${cmpExpr}, ${toDomainExpr})`;
    }
    case 'duration':
      if (opts.temporal === 'temporal_api') return `_d_dur_dt(${rawExpr}, ${pathExpr}, ${errsVar})`;
      if (opts.temporal === 'iso_string')
        return `(lambda _rv: (${errsVar}.append(DecodeError(${pathExpr}, f'Invalid ISO duration: {_rv!r}')) or 'PT0S') if (isinstance(_rv, str) and re.fullmatch(${PY_ISO_DUR_RX}, _rv) is None) else _d_dur_iso_with(_rv, ${pathExpr}, ${errsVar}, DecodeError))(${rawExpr})`;
      return `_d_int(${rawExpr}, ${pathExpr}, ${errsVar})`;
    case 'timestamp':
      if (opts.temporal === 'temporal_api') return `_d_ts_dt(${rawExpr}, ${pathExpr}, ${errsVar})`;
      if (opts.temporal === 'iso_string') return `_d_ts_iso(${rawExpr}, ${pathExpr}, ${errsVar})`;
      if (opts.temporal === 'epoch_ms') return `_d_int(${rawExpr}, ${pathExpr}, ${errsVar})`;
      if (opts.wire === 'bytes') return `_d_ts_bytes(${rawExpr}, ${pathExpr}, ${errsVar})`;
      if (opts.wire === 'string') return `_d_ts_str(${rawExpr}, ${pathExpr}, ${errsVar})`;
      return `_d_int(${rawExpr}, ${pathExpr}, ${errsVar})`;
    case 'atom':
    case 'entity':
    case 'opaque': {
      const fn =
        !skipNamedRef && u.area !== undefined && u.name !== undefined ? wireCtx.pyNameByKey.get(pyTypeKey(u.area, u.name)) : undefined;
      if (fn !== undefined) return `_dec_${fn}(${rawExpr}, ${pathExpr}, ${errsVar})`;
      if (u.kind === 'opaque')
        return opts.wire === 'bytes' ? `_d_bytes(${rawExpr}, ${pathExpr}, ${errsVar})` : `_d_str(${rawExpr}, ${pathExpr}, ${errsVar})`;
      return `_d_handle(${rawExpr}, ${pathExpr}, ${errsVar})`;
    }
    case 'refined': {
      const rx =
        u.alphabet === 'digits'
          ? JSON.stringify('^[0-9]*$')
          : u.alphabet === 'hex'
            ? JSON.stringify('^[0-9a-fA-F]*$')
            : u.alphabet === 'ascii_printable'
              ? JSON.stringify('^[\\x20-\\x7e]*$')
              : 'None';
      if (u.base === 'int') return `_d_ref_int(${rawExpr}, ${pathExpr}, ${errsVar}, ${u.min}, ${u.max})`;
      const fmtArg = u.format !== undefined ? JSON.stringify(u.format) : 'None';
      const tail = u.pattern !== undefined ? `, ${fmtArg}, ${JSON.stringify(u.pattern)}` : u.format !== undefined ? `, ${fmtArg}` : '';
      return `_d_ref_str(${rawExpr}, ${pathExpr}, ${errsVar}, ${u.min}, ${u.max}, ${rx}${tail})`;
    }
    case 'enum':
    case 'lattice':
    case 'subset':
    case 'record':
    case 'union': {
      const fn =
        !skipNamedRef && u.area !== undefined && u.name !== undefined ? wireCtx.pyNameByKey.get(pyTypeKey(u.area, u.name)) : undefined;
      if (fn !== undefined) return `_dec_${fn}(${rawExpr}, ${pathExpr}, ${errsVar})`;
      return compilePyDecodeContainerExpr(rawExpr, u, pathExpr, errsVar, wireCtx, meta, opts, subDec) ?? rawExpr;
    }
    case 'option':
    case 'result':
    case 'list':
    case 'set':
    case 'tuple':
    case 'map':
      return compilePyDecodeContainerExpr(rawExpr, u, pathExpr, errsVar, wireCtx, meta, opts, subDec) ?? rawExpr;
    default:
      return rawExpr;
  }
}

export { resolveWireFieldName };
