/**
 * Zero-dependency `WireValue` `from_wire_*` / `to_wire_*` codec emitter.
 *
 * Consumes Core `resolveFieldOptionMode`, `wireKeyRequired`,
 * `rsCatchallRestPolicy`, `findClosedDefault`, and delegates inline exprs to
 * `app-codec-expr.ts`, unions to `app-codec-union.ts`, and `rec ... depth N`
 * guards to `app-codec-depth.ts`.
 */

import { codecForTypeEntry, type AppCodecMeta } from '../../../core/app-codec.ts';
import { wireKeyRequired } from '../../../core/canon_core.rules.canon.ts';
import { resolveFieldOptionMode, resolveWireFieldName, type CodecOptions } from '../../../core/config-codec.ts';
import type { CanonValue } from '../../../core/eval/values.ts';
import { needsBoxedOption } from '../../../core/ir/canonical.ts';
import type { OrderedTypeEntry } from '../../../core/ir/name-tables.ts';
import type { ClosedDefaultEntry } from '../../../core/ir/plan-types.ts';
import { findClosedDefault } from '../../../core/ir/wire-plan/defaults.ts';
import { toWireOptionMode } from '../../../core/ir/wire-plan/shape.ts';
import { unwrapType, type SemType } from '../../../core/types.ts';
import { rsCatchallRestPolicy } from '../canon_rust.rules.canon.ts';
import { collectRustMaxDepthByKey, emitRustDepthGuardFn } from './app-codec-depth.ts';
import { emitDecodeExpr, emitEncodeExpr } from './app-codec-expr.ts';
import { emitRustUnionWireCodec } from './app-codec-union.ts';
import { escapeRustIdent, rsCodecStem, rsSnakeName, rsStrLit, useRuntime, type RsCompileContext } from './context.ts';
import { typeHasRustWfValidator } from './refinements.ts';
import { resolveRsIntType, rsType, rsVariantName } from './types-state.ts';

export { emitDecodeExpr, emitEncodeExpr };

function renderCanonValueExpr(v: CanonValue, t: SemType, ctx: RsCompileContext, opts: CodecOptions): string | undefined {
  const intTy = resolveRsIntType(opts);
  const u = unwrapType(t);
  switch (v.kind) {
    case 'bool': return v.value ? 'true' : 'false';
    case 'int': return `${v.value.toString()}${intTy}`;
    case 'string': return `${rsStrLit(v.value)}.to_string()`;
    case 'unit': return '()';
    case 'decimal':
      useRuntime(ctx, 'CanonDecimal');
      return `CanonDecimal::new(${v.mantissa.toString()}i128, ${v.scale}u8)?`;
    case 'timestamp':
      useRuntime(ctx, 'CanonTimestamp');
      return `CanonTimestamp::from_epoch_millis(${v.ticks.toString()}i128)`;
    case 'duration':
      useRuntime(ctx, 'CanonDuration');
      return `CanonDuration { total_millis: ${v.ticks.toString()}i128 }`;
    case 'enum':
    case 'lattice':
      if (u.kind === 'enum' || u.kind === 'subset' || u.kind === 'lattice') {
        const rsEnum = ctx.rsNameByKey.get(`${u.area}::${u.name}`) ?? u.name;
        return `${rsEnum}::${rsVariantName(v.member, new Set<string>())}`;
      }
      return undefined;
    case 'option':
      if (v.value === null) return 'None';
      if (u.kind === 'option') {
        const inner = renderCanonValueExpr(v.value, u.elem, ctx, opts);
        return inner !== undefined ? `Some(${inner})` : undefined;
      }
      return undefined;
    case 'list':
      if (u.kind === 'list') {
        const els = v.elements.map(el => renderCanonValueExpr(el, u.elem, ctx, opts));
        return els.every(e => e !== undefined) ? `vec![${els.join(', ')}]` : undefined;
      }
      return undefined;
    case 'set':
      if (u.kind === 'set') {
        if (v.elements.length === 0) return 'BTreeSet::new()';
        const els = v.elements.map(el => renderCanonValueExpr(el, u.elem, ctx, opts));
        return els.every(e => e !== undefined) ? `BTreeSet::from([${els.join(', ')}])` : undefined;
      }
      return undefined;
    case 'map':
      return v.entries.length === 0 ? 'BTreeMap::new()' : undefined;
    default:
      return undefined;
  }
}

function renderDefaultExpr(entry: ClosedDefaultEntry | undefined, t: SemType, ctx: RsCompileContext, opts: CodecOptions): string | undefined {
  if (!entry || entry.status !== 'ok' || !entry.value) return undefined;
  return renderCanonValueExpr(entry.value, t, ctx, opts);
}

/** Emits `from_wire_<type>` and `to_wire_<type>` for all ordered nominal types. */
export function emitRustWireCodecs(
  lines: string[],
  orderedTypes: readonly OrderedTypeEntry[],
  ctx: RsCompileContext,
  meta: AppCodecMeta,
  closedDefaults: readonly ClosedDefaultEntry[],
  visForEntry: (td: OrderedTypeEntry) => string,
  skipTypeKeys?: ReadonlySet<string>,
): void {
  useRuntime(ctx, 'WireValue', 'DecodeError', 'DecodeResult');
  const maxDepthByKey = collectRustMaxDepthByKey(ctx.area, ctx.program);

  for (const td of orderedTypes) {
    if (skipTypeKeys?.has(td.key)) continue;
    const vis = visForEntry(td);
    const rsName = ctx.rsNameByKey.get(td.key) ?? escapeRustIdent(td.tsName);
    const stem = rsCodecStem(ctx, td.areaName, td.origName);
    const opts = codecForTypeEntry(td.areaName, td.origName, meta);
    const u = unwrapType(td.semType);
    const maxDepth = maxDepthByKey.get(td.key) ?? ((u.kind === 'record' || u.kind === 'union') ? u.maxDepth : undefined);

    if (td.isAlias && td.semType.kind === 'refined_alias') {
      const hasWf = typeHasRustWfValidator(td);
      lines.push(`${vis}fn from_wire_${stem}(w: &WireValue, path: &str) -> DecodeResult<${rsName}> {`);
      lines.push(`    let _val = ${emitDecodeExpr(td.semType.base, 'w', 'path', ctx, opts, td.key)};`);
      if (hasWf) lines.push(`    wf_${stem}(&_val)?;`);
      lines.push('    Ok(_val)', '}');
      lines.push(`${vis}fn to_wire_${stem}(v: &${rsName}) -> WireValue { ${emitEncodeExpr(td.semType.base, 'v', ctx, opts)} }`, '');
      continue;
    }

    if (u.kind === 'atom' || u.kind === 'entity') {
      lines.push(`${vis}fn from_wire_${stem}(w: &WireValue, path: &str) -> DecodeResult<${rsName}> {`);
      lines.push('    match w { WireValue::Str(s) if !s.is_empty() => Ok(s.clone()), WireValue::Str(_) => Err(DecodeError::new(path, "min_len", "handle string must be non-empty")), _ => Err(DecodeError::new(path, "expected_string", "expected handle string")) }');
      lines.push('}');
      lines.push(`${vis}fn to_wire_${stem}(v: &${rsName}) -> WireValue { WireValue::Str(v.clone()) }`, '');
      continue;
    }

    if (u.kind === 'enum' || u.kind === 'subset' || u.kind === 'lattice') {
      if (u.kind === 'enum' && u.intValues !== undefined) {
        lines.push(`${vis}fn from_wire_${stem}(w: &WireValue, path: &str) -> DecodeResult<${rsName}> {`);
        lines.push(`    match w { WireValue::Int(n) => ${ctx.intType}::try_from(*n).ok().and_then(${rsName}::try_from_int).ok_or_else(|| DecodeError::new(path, "invalid_enum", format!("unknown int enum value {n}"))), _ => Err(DecodeError::new(path, "expected_int", "expected strict integer for int enum")) }`);
        lines.push('}');
        lines.push(`${vis}fn to_wire_${stem}(v: &${rsName}) -> WireValue { WireValue::Int(v.value_of() as i128) }`, '');
      } else {
        lines.push(`${vis}fn from_wire_${stem}(w: &WireValue, path: &str) -> DecodeResult<${rsName}> {`);
        lines.push(`    match w { WireValue::Str(s) => ${rsName}::from_wire_str(s).ok_or_else(|| DecodeError::new(path, "invalid_enum", format!("unknown enum variant {s}"))), _ => Err(DecodeError::new(path, "expected_string", "expected string for enum")) }`);
        lines.push('}');
        lines.push(`${vis}fn to_wire_${stem}(v: &${rsName}) -> WireValue { WireValue::Str(v.as_wire_str().to_string()) }`, '');
      }
      continue;
    }

    if (u.kind === 'record') {
      const depthGuardFn =
        maxDepth !== undefined ? emitRustDepthGuardFn(lines, stem, td.key, u, opts, meta) : undefined;
      const strictExtra = (opts.extra_keys ?? 'reject') === 'reject' && u.restField === undefined;
      const fields = [...u.fields.entries()].filter(([fn]) => u.restField === undefined || fn !== u.restField.name);
      const fixedWireKeys = new Set(fields.map(([fn]) => resolveWireFieldName(fn, opts)));
      lines.push(`${vis}fn from_wire_${stem}(w: &WireValue, path: &str) -> DecodeResult<${rsName}> {`);
      if (depthGuardFn !== undefined && maxDepth !== undefined) {
        lines.push(`    ${depthGuardFn}(w, 1, ${maxDepth}, path)?;`);
      }
      lines.push('    let entries = match w { WireValue::Object(e) => e, _ => return Err(DecodeError::new(path, "expected_object", "expected JSON object")) };');
      for (const [fname] of fields) lines.push(`    let mut _f_${rsSnakeName(fname).replace(/^r#/, '')}: Option<&WireValue> = None;`);
      if (u.restField !== undefined) {
        const uk = unwrapType(u.restField.keyType);
        const keyIsStr = uk.kind === 'string' || uk.kind === 'atom' || uk.kind === 'entity' || (uk.kind === 'refined' && uk.base === 'string');
        const catchallVerdict = rsCatchallRestPolicy(false, keyIsStr, fixedWireKeys.has(u.restField.name));
        if (catchallVerdict !== 'rs_catchall_ok') {
          throw new Error(`Invalid catchall field "${u.restField.name}" on record "${td.origName}": ${catchallVerdict}`);
        }
        lines.push(`    let mut _rest: BTreeMap<${rsType(u.restField.keyType, ctx, undefined, opts)}, ${rsType(u.restField.valueType, ctx, undefined, opts)}> = BTreeMap::new();`);
      }
      lines.push('    for (k, v) in entries {', '        match k.as_str() {');
      for (const [fname] of fields) {
        const wk = resolveWireFieldName(fname, opts);
        const slot = `_f_${rsSnakeName(fname).replace(/^r#/, '')}`;
        lines.push(`            ${rsStrLit(wk)} => { if ${slot}.is_some() { return Err(DecodeError::new(path, "duplicate_key", format!("duplicate field {k}"))); } ${slot} = Some(v); }`);
      }
      if (u.restField !== undefined) {
        const keyDec = emitDecodeExpr(u.restField.keyType, '&WireValue::Str(k.clone())', '&format!("{path}.{k}")', ctx, opts);
        const valDec = emitDecodeExpr(u.restField.valueType, 'v', '&format!("{path}.{k}")', ctx, opts);
        lines.push(`            _ => { let _rk = ${keyDec}; if _rest.contains_key(&_rk) { return Err(DecodeError::new(path, "duplicate_key", format!("duplicate catchall key {k}"))); } _rest.insert(_rk, ${valDec}); }`);
      } else if (strictExtra) {
        lines.push('            _ => return Err(DecodeError::new(path, "extra_key", format!("unexpected field {k}"))),');
      } else {
        lines.push('            _ => {}');
      }
      lines.push('        }', '    }');
      if (u.restField?.lenBounds !== undefined) {
        const { min, max } = u.restField.lenBounds;
        if (Number.isFinite(min) && min > 0) {
          lines.push(`    if _rest.len() < ${min} { return Err(DecodeError::new(path, "len_bounds", format!("catchall length {} < min ${min}", _rest.len()))); }`);
        }
        if (Number.isFinite(max) && max < Number.MAX_SAFE_INTEGER) {
          lines.push(`    if _rest.len() > ${max} { return Err(DecodeError::new(path, "len_bounds", format!("catchall length {} > max ${max}", _rest.len()))); }`);
        }
      }
      lines.push(`    let _rec = ${rsName} {`);
      const usedFields = new Set<string>();
      for (const [fname, ftype] of fields) {
        const rustF = rsSnakeName(fname);
        usedFields.add(rustF);
        const slot = `_f_${rustF.replace(/^r#/, '')}`;
        const wk = resolveWireFieldName(fname, opts);
        const defEntry = findClosedDefault(closedDefaults, 'record', td.origName, fname);
        const defExpr = renderDefaultExpr(defEntry, ftype, ctx, opts);
        const hasDefault = defExpr !== undefined;
        const uf = unwrapType(ftype);
        const isOpt = uf.kind === 'option' && !needsBoxedOption(uf.elem);
        const optMode = isOpt ? resolveFieldOptionMode(fname, wk, opts) : (opts.option ?? 'null');
        const keyReq = wireKeyRequired(isOpt, toWireOptionMode(optMode), hasDefault, opts.wire_require_defaults === true);
        const rejectsNull = !isOpt || optMode === 'omit' || optMode === 'undefined';
        const fp = `&format!("{path}.${wk}")`;
        const fOpts = isOpt ? { ...opts, option: optMode } : opts;
        const valDec = emitDecodeExpr(ftype, '_vw', fp, ctx, fOpts, td.key);
        const nullArm = rejectsNull
          ? `return Err(DecodeError::new(${fp}, "explicit_null", "explicit null rejected for field"))`
          : 'None';
        const noneArm = hasDefault
          ? defExpr!
          : keyReq
            ? `return Err(DecodeError::new(${fp}, "missing_field", "missing required field"))`
            : 'None';
        lines.push(`        ${rustF}: match ${slot} { Some(WireValue::Null) => ${nullArm}, Some(_vw) => ${valDec}, None => ${noneArm} },`);
      }
      if (u.restField !== undefined) {
        const rawRest = rsSnakeName(u.restField.name);
        lines.push(`        ${usedFields.has(rawRest) ? `${rawRest}_` : rawRest}: _rest,`);
      }
      lines.push('    };');
      if (typeHasRustWfValidator(td)) {
        lines.push(`    wf_${stem}(&_rec)?;`);
      }
      lines.push('    Ok(_rec)', '}');
      lines.push(`${vis}fn to_wire_${stem}(v: &${rsName}) -> WireValue {`);
      lines.push('    let mut _entries: Vec<(String, WireValue)> = Vec::new();');
      for (const [fname, ftype] of fields) {
        const rustF = rsSnakeName(fname);
        lines.push(`    _entries.push((${rsStrLit(resolveWireFieldName(fname, opts))}.to_string(), ${emitEncodeExpr(ftype, `&v.${rustF}`, ctx, opts)}));`);
      }
      if (u.restField !== undefined) {
        const rawRest = rsSnakeName(u.restField.name);
        const rName = usedFields.has(rawRest) ? `${rawRest}_` : rawRest;
        lines.push(`    for (_rk, _rv) in &v.${rName} { _entries.push((_rk.clone(), ${emitEncodeExpr(u.restField.valueType, '_rv', ctx, opts)})); }`);
      }
      lines.push('    WireValue::Object(_entries)', '}', '');
      continue;
    }

    if (u.kind === 'union') {
      const depthGuardFn =
        maxDepth !== undefined ? emitRustDepthGuardFn(lines, stem, td.key, u, opts, meta) : undefined;
      emitRustUnionWireCodec(lines, td, u, rsName, stem, vis, ctx, opts, closedDefaults, renderDefaultExpr, depthGuardFn, maxDepth);
      continue;
    }

    if (td.isAlias) {
      const hasWf = typeHasRustWfValidator(td);
      lines.push(`${vis}fn from_wire_${stem}(w: &WireValue, path: &str) -> DecodeResult<${rsName}> {`);
      lines.push(`    let _val = ${emitDecodeExpr(td.semType, 'w', 'path', ctx, opts, td.key)};`);
      if (hasWf) lines.push(`    wf_${stem}(&_val)?;`);
      lines.push('    Ok(_val)', '}');
      lines.push(`${vis}fn to_wire_${stem}(v: &${rsName}) -> WireValue { ${emitEncodeExpr(td.semType, 'v', ctx, opts)} }`, '');
    }
  }
}
