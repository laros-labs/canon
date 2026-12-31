/**
 * Inline `WireValue` decode/encode expression emitters for Rust Edition 2024.
 *
 * Enforces strict `Int`, F14 semantic duplicate-key rejection before
 * `BTreeMap::insert`, F16 `CanonDuration`, F17 `CanonTimestamp` (offset check
 * gated by `rsTimestampOffsetPolicy`), `Interval` `start`/`end`, `Result`
 * `ok`/`value`, boxed `Option`, `Set` uniqueness, collection `lenBounds`,
 * non-empty `Atom`/`Entity`, full string refinements, and recursive `Box<T>`.
 */

import { resolveCodecBytesEncoding, type CodecOptions } from '../../../core/config-codec.ts';
import { needsBoxedOption } from '../../../core/ir/canonical.ts';
import { unwrapType, type SemType } from '../../../core/types.ts';
import { rsTimestampOffsetPolicy } from '../canon_rust.rules.canon.ts';
import { rsCodecStem, rsSnakeName, useRuntime, type RsCompileContext } from './context.ts';
import { buildRustStringRefinementChecks } from './refinements.ts';
import { anonRecordStructName } from './types-anon.ts';
import { needsBoxForEdge, resolveRsIntType } from './types-state.ts';

/** Validates timestamp offset contract using the Core-generated `rsTimestampOffsetPolicy` rule. */
export function rustTimestampPolicyEnforced(): boolean {
  return (
    rsTimestampOffsetPolicy(true, true, true) === 'rs_wire_accept' &&
    rsTimestampOffsetPolicy(false, true, true) === 'rs_wire_reject'
  );
}

function intDecodeArm(wExpr: string, pExpr: string, intTy: string): string {
  return intTy === 'i64'
    ? `match ${wExpr} { WireValue::Int(n) => i64::try_from(*n).map_err(|_| DecodeError::new(${pExpr}, "int_overflow", "integer overflows i64"))?, _ => return Err(DecodeError::new(${pExpr}, "expected_int", "expected strict integer")) }`
    : `match ${wExpr} { WireValue::Int(n) => *n, _ => return Err(DecodeError::new(${pExpr}, "expected_int", "expected strict integer")) }`;
}

/** Emits a Rust expression decoding `wExpr` (`&WireValue`) at `pExpr` (`&str`) into `SemType`. */
function formatLenBoundsCheckRs(
  lenBounds: { readonly min: number; readonly max: number } | undefined,
  pExpr: string,
  label: 'list' | 'map',
): string {
  if (lenBounds === undefined) return '';
  const bounds: string[] = [];
  if (Number.isFinite(lenBounds.min) && lenBounds.min > 0) {
    bounds.push(`if items.len() < ${lenBounds.min} { return Err(DecodeError::new(${pExpr}, "len_bounds", format!("${label} length {} < min ${lenBounds.min}", items.len()))); }`);
  }
  if (Number.isFinite(lenBounds.max) && lenBounds.max < Number.MAX_SAFE_INTEGER) {
    bounds.push(`if items.len() > ${lenBounds.max} { return Err(DecodeError::new(${pExpr}, "len_bounds", format!("${label} length {} > max ${lenBounds.max}", items.len()))); }`);
  }
  return bounds.join(' ');
}

export function emitDecodeExpr(
  t: SemType,
  wExpr: string,
  pExpr: string,
  ctx: RsCompileContext,
  opts: CodecOptions,
  ownerKey?: string,
): string {
  const intTy = resolveRsIntType(opts);
  const wrapBox = (inner: string): string => (needsBoxForEdge(ctx, ownerKey, t) ? `Box::new(${inner})` : inner);
  if (t.kind === 'refined_alias') {
    const stem = rsCodecStem(ctx, t.area, t.name);
    if (ctx.rsNameByKey.has(`${t.area}::${t.name}`)) {
      return wrapBox(`from_wire_${stem}(${wExpr}, ${pExpr})?`);
    }
    return emitDecodeExpr(t.base, wExpr, pExpr, ctx, opts, ownerKey);
  }
  const u = unwrapType(t);
  switch (u.kind) {
    case 'unit':
      return `match ${wExpr} { WireValue::Null => (), _ => return Err(DecodeError::new(${pExpr}, "expected_null", "expected null")) }`;
    case 'bool':
      return `match ${wExpr} { WireValue::Bool(b) => *b, _ => return Err(DecodeError::new(${pExpr}, "expected_bool", "expected boolean")) }`;
    case 'int':
      return intDecodeArm(wExpr, pExpr, intTy);
    case 'refined': {
      if (u.base === 'int') {
        const bounds: string[] = [];
        if (Number.isFinite(u.min)) bounds.push(`if n < ${u.min}i128 { return Err(DecodeError::new(${pExpr}, "range_min", "integer below minimum")); }`);
        if (Number.isFinite(u.max)) bounds.push(`if n > ${u.max}i128 { return Err(DecodeError::new(${pExpr}, "range_max", "integer above maximum")); }`);
        return intTy === 'i64'
          ? `match ${wExpr} { WireValue::Int(n) => { let n = *n; ${bounds.join(' ')} i64::try_from(n).map_err(|_| DecodeError::new(${pExpr}, "int_overflow", "integer overflows i64"))? }, _ => return Err(DecodeError::new(${pExpr}, "expected_int", "expected strict integer")) }`
          : `match ${wExpr} { WireValue::Int(n) => { let n = *n; ${bounds.join(' ')} n }, _ => return Err(DecodeError::new(${pExpr}, "expected_int", "expected strict integer")) }`;
      }
      const checks = buildRustStringRefinementChecks(u, 's.as_str()', pExpr);
      return `match ${wExpr} { WireValue::Str(s) => { ${checks.join(' ')} s.clone() }, _ => return Err(DecodeError::new(${pExpr}, "expected_string", "expected string")) }`;
    }
    case 'decimal':
      useRuntime(ctx, 'CanonDecimal');
      return `match ${wExpr} { WireValue::Str(s) => CanonDecimal::parse_fixed(s, ${u.precision}u8, ${u.scale}u8).map_err(|e| e.with_path(${pExpr}))?, _ => return Err(DecodeError::new(${pExpr}, "expected_decimal_str", "expected decimal string")) }`;
    case 'string':
      return `match ${wExpr} { WireValue::Str(s) => s.clone(), _ => return Err(DecodeError::new(${pExpr}, "expected_string", "expected string")) }`;
    case 'bytes': {
      useRuntime(ctx, 'CanonBytes');
      const enc = resolveCodecBytesEncoding(opts);
      const decFn =
        enc === 'base64url'
          ? 'bytes_decode_base64url'
          : enc === 'hex'
            ? 'bytes_decode_hex'
            : enc === 'raw'
              ? 'bytes_decode_raw'
              : 'bytes_decode_base64';
      const minOpt = u.lenBounds !== undefined && Number.isFinite(u.lenBounds.min) && u.lenBounds.min > 0 ? `Some(${u.lenBounds.min}usize)` : 'None';
      const maxOpt = u.lenBounds !== undefined && Number.isFinite(u.lenBounds.max) && u.lenBounds.max < Number.MAX_SAFE_INTEGER ? `Some(${u.lenBounds.max}usize)` : 'None';
      return `match ${wExpr} { WireValue::Str(s) => { let _b = ${decFn}(s, ${pExpr})?; bytes_check_len(_b, ${minOpt}, ${maxOpt}, ${pExpr})? }, _ => return Err(DecodeError::new(${pExpr}, "expected_bytes_str", "expected encoded byte string")) }`;
    }
    case 'atom':
    case 'entity':
      return `match ${wExpr} { WireValue::Str(s) if !s.is_empty() => s.clone(), WireValue::Str(_) => return Err(DecodeError::new(${pExpr}, "min_len", "handle string must be non-empty")), _ => return Err(DecodeError::new(${pExpr}, "expected_string", "expected string")) }`;
    case 'timestamp': {
      useRuntime(ctx, 'CanonTimestamp');
      if (!rustTimestampPolicyEnforced()) throw new Error('rsTimestampOffsetPolicy invariant violated');
      const isIso = opts.temporal === 'iso_string' || opts.temporal === 'temporal_api';
      if (!isIso) {
        if (opts.wire === 'string') {
          return `match ${wExpr} { WireValue::Str(s) => { let _ms = s.parse::<i128>().map_err(|_| DecodeError::new(${pExpr}, "expected_timestamp", "expected integer timestamp string"))?; CanonTimestamp::from_epoch_millis(_ms) }, _ => return Err(DecodeError::new(${pExpr}, "expected_timestamp", "expected integer timestamp string")) }`;
        }
        const tsIntTy = resolveRsIntType({ ...opts, int: opts.timestamp_int ?? opts.int });
        return `CanonTimestamp::from_epoch_millis((${intDecodeArm(wExpr, pExpr, tsIntTy)}) as i128)`;
      }
      return `match ${wExpr} { WireValue::Str(s) => CanonTimestamp::parse_rfc3339(s).map_err(|e| e.with_path(${pExpr}))?, _ => return Err(DecodeError::new(${pExpr}, "expected_timestamp", "expected RFC-3339 timestamp string with explicit Z or ±HH:MM offset")) }`;
    }
    case 'duration': {
      useRuntime(ctx, 'CanonDuration');
      const isIso = opts.temporal === 'iso_string' || opts.temporal === 'temporal_api';
      if (!isIso) {
        const durIntTy = resolveRsIntType({ ...opts, int: opts.duration_int ?? opts.int });
        return `CanonDuration { total_millis: (${intDecodeArm(wExpr, pExpr, durIntTy)}) as i128 }`;
      }
      return `match ${wExpr} { WireValue::Str(s) => CanonDuration::parse_iso(s).map_err(|e| e.with_path(${pExpr}))?, _ => return Err(DecodeError::new(${pExpr}, "expected_duration", "expected canonical ISO-8601 duration string")) }`;
    }
    case 'interval': {
      useRuntime(ctx, 'CanonInterval');
      const strictExtra = (opts.extra_keys ?? 'reject') === 'reject';
      const extraArm = strictExtra
        ? `_ => return Err(DecodeError::new(${pExpr}, "extra_key", format!("unexpected interval key: {k}"))),`
        : '_ => {},';
      const elemLo = emitDecodeExpr(u.elem, '_lo_w', `&if (${pExpr}).is_empty() { "start".to_string() } else { format!("{}.start", ${pExpr}) }`, ctx, opts);
      const elemHi = emitDecodeExpr(u.elem, '_hi_w', `&if (${pExpr}).is_empty() { "end".to_string() } else { format!("{}.end", ${pExpr}) }`, ctx, opts);
      return `match ${wExpr} { WireValue::Object(entries) => { let mut _lo_opt = None; let mut _hi_opt = None; for (k, v) in entries { match k.as_str() { "start" => { if _lo_opt.is_some() { return Err(DecodeError::new(${pExpr}, "duplicate_key", "duplicate interval start")); } _lo_opt = Some(v); }, "end" => { if _hi_opt.is_some() { return Err(DecodeError::new(${pExpr}, "duplicate_key", "duplicate interval end")); } _hi_opt = Some(v); }, ${extraArm} } } let _lo_w = _lo_opt.ok_or_else(|| DecodeError::new(${pExpr}, "missing_field", "missing interval start"))?; let _hi_w = _hi_opt.ok_or_else(|| DecodeError::new(${pExpr}, "missing_field", "missing interval end"))?; let _lo = ${elemLo}; let _hi = ${elemHi}; CanonInterval::new(_lo, _hi).map_err(|e| e.with_path(${pExpr}))? }, _ => return Err(DecodeError::new(${pExpr}, "expected_object", "expected interval object")) }`;
    }
    case 'option':
      if (needsBoxedOption(u.elem)) {
        const inner = emitDecodeExpr(u.elem, '_ov', `&if (${pExpr}).is_empty() { "value".to_string() } else { format!("{}.value", ${pExpr}) }`, ctx, opts, ownerKey);
        return `match ${wExpr} { WireValue::Object(_oe) => { let _tag = _oe.iter().find(|(k, _)| k == "tag").and_then(|(_, v)| match v { WireValue::Str(s) => Some(s.as_str()), _ => None }).ok_or_else(|| DecodeError::new(${pExpr}, "missing_tag", "missing option tag"))?; match _tag { "none" => { if _oe.iter().any(|(k, _)| k != "tag") { return Err(DecodeError::new(${pExpr}, "extra_key", "unexpected key on none option")); } None }, "some" => { if _oe.iter().any(|(k, _)| k != "tag" && k != "value") { return Err(DecodeError::new(${pExpr}, "extra_key", "unexpected key on some option")); } let _ov = _oe.iter().find(|(k, _)| k == "value").map(|(_, v)| v).ok_or_else(|| DecodeError::new(${pExpr}, "missing_field", "missing option value"))?; Some(${inner}) }, _ => return Err(DecodeError::new(${pExpr}, "invalid_tag", format!("unknown option tag {_tag}"))), } }, _ => return Err(DecodeError::new(${pExpr}, "expected_object", "expected boxed option object")) }`;
      }
      return `match ${wExpr} { WireValue::Null => None, _ => Some(${emitDecodeExpr(u.elem, wExpr, pExpr, ctx, opts, ownerKey)}) }`;
    case 'list': {
      const boundCode = formatLenBoundsCheckRs(u.lenBounds, pExpr, 'list');
      return `match ${wExpr} { WireValue::Array(items) => { ${boundCode} let mut _out = Vec::with_capacity(items.len()); for (_i, _it) in items.iter().enumerate() { _out.push(${emitDecodeExpr(u.elem, '_it', `&format!("{}[{}]", ${pExpr}, _i)`, ctx, opts)}); } _out }, _ => return Err(DecodeError::new(${pExpr}, "expected_array", "expected array")) }`;
    }
    case 'set':
      return `match ${wExpr} { WireValue::Array(items) => { let mut _out = BTreeSet::new(); for (_i, _it) in items.iter().enumerate() { let _el = ${emitDecodeExpr(u.elem, '_it', `&format!("{}[{}]", ${pExpr}, _i)`, ctx, opts)}; if !_out.insert(_el) { return Err(DecodeError::new(${pExpr}, "duplicate_set_item", "set contains duplicate items")); } } _out }, _ => return Err(DecodeError::new(${pExpr}, "expected_array", "expected array for set")) }`;
    case 'map': {
      const boundCode = formatLenBoundsCheckRs(u.lenBounds, pExpr, 'map');
      const valDec = emitDecodeExpr(u.value, '_mv', `&format!("{}[{}][1]", ${pExpr}, _i)`, ctx, opts);
      const keyDec = emitDecodeExpr(u.key, '_mk', `&format!("{}[{}][0]", ${pExpr}, _i)`, ctx, opts);
      return `match ${wExpr} { WireValue::Array(items) => { ${boundCode} let mut _out = BTreeMap::new(); for (_i, _pair) in items.iter().enumerate() { match _pair { WireValue::Array(kv) if kv.len() == 2 => { let _mk = &kv[0]; let _mv = &kv[1]; let _k = ${keyDec}; if _out.contains_key(&_k) { return Err(DecodeError::new(${pExpr}, "duplicate_key", "duplicate semantic map key")); } let _v = ${valDec}; _out.insert(_k, _v); }, _ => return Err(DecodeError::new(${pExpr}, "expected_pair", "expected [key, value] pair")), } } _out }, _ => return Err(DecodeError::new(${pExpr}, "expected_map", "expected [key, value] array for map")) }`;
    }
    case 'tuple': {
      const elems = u.elems.map((el, i) => `let _t${i} = { let _ew = &_arr[${i}]; ${emitDecodeExpr(el, '_ew', `&format!("{}[${i}]", ${pExpr})`, ctx, opts, ownerKey)} };`).join(' ');
      const tup = u.elems.length === 1 ? '(_t0,)' : `(${u.elems.map((_, i) => `_t${i}`).join(', ')})`;
      return `match ${wExpr} { WireValue::Array(_arr) if _arr.len() == ${u.elems.length} => { ${elems} ${tup} }, _ => return Err(DecodeError::new(${pExpr}, "expected_tuple", "expected tuple array of length ${u.elems.length}")) }`;
    }
    case 'result': {
      const okDec = emitDecodeExpr(u.ok, '_v', `&if (${pExpr}).is_empty() { "value".to_string() } else { format!("{}.value", ${pExpr}) }`, ctx, opts, ownerKey);
      const errDec = emitDecodeExpr(u.err, '_v', `&if (${pExpr}).is_empty() { "value".to_string() } else { format!("{}.value", ${pExpr}) }`, ctx, opts, ownerKey);
      const strictExtra = (opts.extra_keys ?? 'reject') === 'reject';
      const extraCheck = strictExtra
        ? `if entries.iter().any(|(k, _)| k != "ok" && k != "value") { return Err(DecodeError::new(${pExpr}, "extra_key", "unexpected key on result object")); }`
        : '';
      return `match ${wExpr} { WireValue::Object(entries) => { ${extraCheck} let mut _ok_opt = None; let mut _val_opt = None; for (k, v) in entries { match k.as_str() { "ok" => { if _ok_opt.is_some() { return Err(DecodeError::new(${pExpr}, "duplicate_key", "duplicate result ok key")); } _ok_opt = Some(v); }, "value" => { if _val_opt.is_some() { return Err(DecodeError::new(${pExpr}, "duplicate_key", "duplicate result value key")); } _val_opt = Some(v); }, _ => {}, } } let _is_ok = match _ok_opt { Some(WireValue::Bool(b)) => *b, _ => return Err(DecodeError::new(${pExpr}, "expected_result", "expected boolean ok field")), }; let _v = _val_opt.ok_or_else(|| DecodeError::new(${pExpr}, "missing_field", "missing result value field"))?; if _is_ok { Ok(${okDec}) } else { Err(${errDec}) } }, _ => return Err(DecodeError::new(${pExpr}, "expected_result", "expected ok/value result object")) }`;
    }
    case 'enum': case 'subset': case 'lattice':
      return `from_wire_${rsCodecStem(ctx, u.area, u.name)}(${wExpr}, ${pExpr})?`;
    case 'record': {
      if (u.name) return wrapBox(`from_wire_${rsCodecStem(ctx, u.area ?? ctx.areaName, u.name)}(${wExpr}, ${pExpr})?`);
      const rsName = anonRecordStructName(u, ctx);
      const entries = [...u.fields.entries()];
      const fieldDecs = entries.map(([fn, ft]) => {
        const rf = rsSnakeName(fn);
        const fExpr = emitDecodeExpr(ft, '_fv', `&if (${pExpr}).is_empty() { ${JSON.stringify(fn)}.to_string() } else { format!("{}.${fn}", ${pExpr}) }`, ctx, opts);
        return `let _fv = _obj.iter().find(|(k, _)| k == "${fn}").map(|(_, v)| v).ok_or_else(|| DecodeError::new(${pExpr}, "missing_field", "missing field ${fn}"))?; let ${rf} = ${fExpr};`;
      }).join(' ');
      const fieldInit = entries.map(([fn]) => rsSnakeName(fn)).join(', ');
      return wrapBox(`match ${wExpr} { WireValue::Object(_obj) => { ${fieldDecs} ${rsName} { ${fieldInit} } }, _ => return Err(DecodeError::new(${pExpr}, "expected_object", "expected object for anonymous record")) }`);
    }
    case 'union':
      return wrapBox(`from_wire_${rsCodecStem(ctx, u.area, u.name)}(${wExpr}, ${pExpr})?`);
    default:
      return wExpr.startsWith('&') ? `(${wExpr}).clone()` : `${wExpr}.clone()`;
  }
}

/** Emits a Rust expression encoding `vExpr` (borrowed `&T`) into `WireValue`. */
export function emitEncodeExpr(t: SemType, vExpr: string, ctx: RsCompileContext, opts: CodecOptions): string {
  if (t.kind === 'refined_alias') {
    const stem = rsCodecStem(ctx, t.area, t.name);
    if (ctx.rsNameByKey.has(`${t.area}::${t.name}`)) return `to_wire_${stem}(${vExpr})`;
    return emitEncodeExpr(t.base, vExpr, ctx, opts);
  }
  const u = unwrapType(t);
  switch (u.kind) {
    case 'unit': return 'WireValue::Null';
    case 'bool': return `WireValue::Bool(*${vExpr})`;
    case 'int': return `WireValue::Int(*${vExpr} as i128)`;
    case 'refined': return u.base === 'int' ? `WireValue::Int(*${vExpr} as i128)` : `WireValue::Str((${vExpr}).clone())`;
    case 'decimal': return `WireValue::Str((${vExpr}).to_wire_string())`;
    case 'string': case 'atom': case 'entity': return `WireValue::Str((${vExpr}).clone())`;
    case 'bytes': {
      useRuntime(ctx, 'CanonBytes');
      const enc = resolveCodecBytesEncoding(opts);
      const encFn =
        enc === 'base64url'
          ? 'bytes_encode_base64url'
          : enc === 'hex'
            ? 'bytes_encode_hex'
            : enc === 'raw'
              ? 'bytes_encode_raw'
              : 'bytes_encode_base64';
      return `WireValue::Str(${encFn}(${vExpr}))`;
    }
    case 'timestamp': {
      const isIso = opts.temporal === 'iso_string' || opts.temporal === 'temporal_api';
      if (!isIso) {
        return opts.wire === 'string'
          ? `WireValue::Str((${vExpr}).to_epoch_millis().to_string())`
          : `WireValue::Int((${vExpr}).to_epoch_millis())`;
      }
      return `WireValue::Str((${vExpr}).to_rfc3339())`;
    }
    case 'duration': {
      const isIso = opts.temporal === 'iso_string' || opts.temporal === 'temporal_api';
      return isIso ? `WireValue::Str((${vExpr}).to_iso())` : `WireValue::Int((${vExpr}).total_millis)`;
    }
    case 'interval':
      return `WireValue::Object(vec![("start".to_string(), ${emitEncodeExpr(u.elem, `&(${vExpr}).lo`, ctx, opts)}), ("end".to_string(), ${emitEncodeExpr(u.elem, `&(${vExpr}).hi`, ctx, opts)})])`;
    case 'option':
      if (needsBoxedOption(u.elem)) {
        return `match ${vExpr} { Some(_x) => WireValue::Object(vec![("tag".to_string(), WireValue::Str("some".to_string())), ("value".to_string(), ${emitEncodeExpr(u.elem, '_x', ctx, opts)})]), None => WireValue::Object(vec![("tag".to_string(), WireValue::Str("none".to_string()))]) }`;
      }
      return `match ${vExpr} { Some(_x) => ${emitEncodeExpr(u.elem, '_x', ctx, opts)}, None => WireValue::Null }`;
    case 'list': case 'set':
      return `WireValue::Array((${vExpr}).iter().map(|_x| ${emitEncodeExpr(u.elem, '_x', ctx, opts)}).collect())`;
    case 'map':
      return `WireValue::Array((${vExpr}).iter().map(|(_k, _v)| WireValue::Array(vec![${emitEncodeExpr(u.key, '_k', ctx, opts)}, ${emitEncodeExpr(u.value, '_v', ctx, opts)}])).collect())`;
    case 'tuple':
      return `WireValue::Array(vec![${u.elems.map((el, i) => emitEncodeExpr(el, `&(${vExpr}).${i}`, ctx, opts)).join(', ')}])`;
    case 'result':
      return `match ${vExpr} { Ok(_x) => WireValue::Object(vec![("ok".to_string(), WireValue::Bool(true)), ("value".to_string(), ${emitEncodeExpr(u.ok, '_x', ctx, opts)})]), Err(_x) => WireValue::Object(vec![("ok".to_string(), WireValue::Bool(false)), ("value".to_string(), ${emitEncodeExpr(u.err, '_x', ctx, opts)})]) }`;
    case 'enum': case 'subset': case 'lattice':
      return `to_wire_${rsCodecStem(ctx, u.area, u.name)}(${vExpr})`;
    case 'record': {
      if (u.name) return `to_wire_${rsCodecStem(ctx, u.area ?? ctx.areaName, u.name)}(${vExpr})`;
      const pushes = [...u.fields.entries()].map(
        ([fn, ft]) => `("${fn}".to_string(), ${emitEncodeExpr(ft, `&(${vExpr}).${rsSnakeName(fn)}`, ctx, opts)})`,
      ).join(', ');
      return `WireValue::Object(vec![${pushes}])`;
    }
    case 'union':
      return `to_wire_${rsCodecStem(ctx, u.area, u.name)}(${vExpr})`;
    default:
      return `(${vExpr}).clone()`;
  }
}
