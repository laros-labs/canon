/**
 * Rust `WireValue` union codec emitter (`tagged`, `external`, `untagged`,
 * `untagged_exclusive`).
 *
 * Aligns 100% with TS `zod-composite.ts` / `app-codec-wire.ts`:
 * - Per-variant tag field and wire tag (`tag` for named/modern, `kind` legacy)
 * - Named variant closed defaults via Core `findClosedDefault` + `wireKeyRequired`
 * - Duplicate-key & strict `extra_keys: "reject"` enforcement
 * - Tagged positional variants use `content_field ?? "args"` array payload
 */

import { resolveUnionTagMeta } from '../../../core/app-codec.ts';
import { wireKeyRequired } from '../../../core/canon_core.rules.canon.ts';
import {
  resolveFieldOptionMode,
  resolveVariantCodecOptions,
  resolveWireFieldName,
  type CodecOptions,
} from '../../../core/config-codec.ts';
import { needsBoxedOption } from '../../../core/ir/canonical.ts';
import type { OrderedTypeEntry } from '../../../core/ir/name-tables.ts';
import type { ClosedDefaultEntry } from '../../../core/ir/plan-types.ts';
import { findClosedDefault } from '../../../core/ir/wire-plan/defaults.ts';
import { toWireOptionMode } from '../../../core/ir/wire-plan/shape.ts';
import { unwrapType, type NamedVariantField, type SemType } from '../../../core/types.ts';
import { emitDecodeExpr, emitEncodeExpr } from './app-codec-expr.ts';
import { rsSnakeName, rsStrLit, type RsCompileContext } from './context.ts';
import { rsVariantName } from './types-state.ts';

export type RenderDefaultFn = (
  entry: ClosedDefaultEntry | undefined,
  t: SemType,
  ctx: RsCompileContext,
  opts: CodecOptions,
) => string | undefined;

function tagLitMatch(wireTag: string | boolean): string {
  return typeof wireTag === 'boolean' ? `WireValue::Bool(${wireTag})` : `WireValue::Str(_s) if _s == ${rsStrLit(wireTag)}`;
}

function tagWireExpr(wireTag: string | boolean): string {
  return typeof wireTag === 'boolean'
    ? `WireValue::Bool(${wireTag})`
    : `WireValue::Str(${rsStrLit(wireTag)}.to_string())`;
}

function emitNamedStructDecodeExpr(
  rsName: string,
  rv: string,
  entriesExpr: string,
  tdOrigName: string,
  vCanon: string,
  named: readonly NamedVariantField[],
  vOpts: CodecOptions,
  allowedExtraKeys: readonly string[],
  ctx: RsCompileContext,
  ownerKey: string,
  closedDefaults: readonly ClosedDefaultEntry[],
  renderDefault: RenderDefaultFn,
): string {
  const wireKeys = named.map(f => resolveWireFieldName(f.name, vOpts));
  const allAllowed = [...allowedExtraKeys, ...wireKeys];
  const strictExtra = (vOpts.extra_keys ?? 'reject') === 'reject';
  const extraCheck = strictExtra
    ? `if ${entriesExpr}.iter().any(|(k, _)| !matches!(k.as_str(), ${allAllowed.map(rsStrLit).join(' | ')})) { return Err(DecodeError::new(path, "extra_key", "unexpected field in union variant")); }`
    : '';
  const slots = named.map(f => `let mut _f_${rsSnakeName(f.name).replace(/^r#/, '')}: Option<&WireValue> = None;`).join(' ');
  const arms = named
    .map((f, i) => {
      const slot = `_f_${rsSnakeName(f.name).replace(/^r#/, '')}`;
      return `${rsStrLit(wireKeys[i]!)} => { if ${slot}.is_some() { return Err(DecodeError::new(path, "duplicate_key", format!("duplicate union field {k}"))); } ${slot} = Some(v); }`;
    })
    .join(' ');
  const fieldInits = named
    .map((f, i) => {
      const rustF = rsSnakeName(f.name);
      const slot = `_f_${rustF.replace(/^r#/, '')}`;
      const wk = wireKeys[i]!;
      const uf = unwrapType(f.type);
      const isOpt = uf.kind === 'option' && !needsBoxedOption(uf.elem);
      const optMode = isOpt ? resolveFieldOptionMode(f.name, wk, vOpts) : (vOpts.option ?? 'null');
      const defEntry =
        f.defaultValue !== undefined && vOpts.wire_require_defaults !== true
          ? findClosedDefault(closedDefaults, 'union_variant', `${tdOrigName}::${vCanon}`, f.name)
          : undefined;
      const defExpr = renderDefault(defEntry, f.type, ctx, vOpts);
      const hasDefault = defExpr !== undefined;
      const keyReq = wireKeyRequired(isOpt, toWireOptionMode(optMode), hasDefault, vOpts.wire_require_defaults === true);
      const rejectsNull = !isOpt || optMode === 'omit' || optMode === 'undefined';
      const fp = `&if path.is_empty() { ${rsStrLit(wk)}.to_string() } else { format!("{path}.${wk}") }`;
      const fOpts = isOpt ? { ...vOpts, option: optMode } : vOpts;
      const valDec = emitDecodeExpr(f.type, '_vw', fp, ctx, fOpts, ownerKey);
      const nullArm = rejectsNull
        ? `return Err(DecodeError::new(${fp}, "explicit_null", "explicit null rejected for union field"))`
        : 'None';
      const noneArm = hasDefault
        ? defExpr!
        : keyReq
          ? `return Err(DecodeError::new(${fp}, "missing_field", "missing required union field"))`
          : 'None';
      return `${rustF}: match ${slot} { Some(WireValue::Null) => ${nullArm}, Some(_vw) => ${valDec}, None => ${noneArm} }`;
    })
    .join(', ');
  return `{ ${extraCheck} ${slots} for (k, v) in ${entriesExpr} { match k.as_str() { ${arms} _ => {} } } Ok(${rsName}::${rv} { ${fieldInits} }) }`;
}

/** Emits `from_wire_<stem>` and `to_wire_<stem>` for a union nominal type. */
export function emitRustUnionWireCodec(
  lines: string[],
  td: OrderedTypeEntry,
  u: Extract<SemType, { kind: 'union' }>,
  rsName: string,
  stem: string,
  vis: string,
  ctx: RsCompileContext,
  opts: CodecOptions,
  closedDefaults: readonly ClosedDefaultEntry[],
  renderDefault: RenderDefaultFn,
  depthGuardFn: string | undefined,
  maxDepth: number | undefined,
): void {
  const style = opts.union_style ?? 'tagged';
  const hasAnyNamed = u.namedVariants !== undefined && u.namedVariants.size > 0;
  const contentField = opts.content_field ?? 'args';
  const usedVars = new Set<string>();
  const variants = [...u.variants.entries()].map(([vn, args]) => {
    const named = u.namedVariants?.get(vn);
    const vCfg = opts.variants?.[vn];
    const vOpts =
      named !== undefined
        ? resolveVariantCodecOptions(opts, vn, named.map(f => f.name))
        : vCfg?.fields !== undefined && vCfg.fields.length > 0
          ? resolveVariantCodecOptions(opts, vn, vCfg.fields)
          : resolveVariantCodecOptions(opts, vn);
    const tagMeta = resolveUnionTagMeta(vn, hasAnyNamed, opts);
    return {
      canon: vn,
      rv: rsVariantName(vn, usedVars),
      args,
      named,
      vOpts,
      tagField: tagMeta.tagField,
      wireTag: tagMeta.wireTag,
      renamedPosFields: vCfg?.fields,
    };
  });

  if (stem.includes('__')) lines.push('#[allow(non_snake_case)]');
  lines.push(`${vis}fn from_wire_${stem}(w: &WireValue, path: &str) -> DecodeResult<${rsName}> {`);
  if (depthGuardFn !== undefined && maxDepth !== undefined) {
    lines.push(`    ${depthGuardFn}(w, 1, ${maxDepth}, path)?;`);
  }

  if (style === 'external') {
    lines.push('    match w {');
    for (const v of variants) {
      if (v.args.length === 0 && (!v.named || v.named.length === 0)) {
        lines.push(`        ${tagLitMatch(v.wireTag)} => Ok(${rsName}::${v.rv}),`);
      }
    }
    lines.push('        WireValue::Object(entries) if entries.len() == 1 => match entries[0].0.as_str() {');
    for (const v of variants) {
      const kLit = typeof v.wireTag === 'string' ? rsStrLit(v.wireTag) : rsStrLit(v.canon);
      if (v.named && v.named.length > 0) {
        const body = emitNamedStructDecodeExpr(rsName, v.rv, '_oe', td.origName, v.canon, v.named, v.vOpts, [], ctx, td.key, closedDefaults, renderDefault);
        lines.push(`            ${kLit} => match &entries[0].1 { WireValue::Object(_oe) => ${body}, _ => Err(DecodeError::new(path, "expected_object", "expected object payload")) },`);
      } else if (v.args.length === 1) {
        lines.push(`            ${kLit} => Ok(${rsName}::${v.rv}(${emitDecodeExpr(v.args[0]!, '&entries[0].1', 'path', ctx, v.vOpts, td.key)})),`);
      } else if (v.args.length > 1) {
        const ds = v.args.map((a, i) => emitDecodeExpr(a, `&_pa[${i}]`, 'path', ctx, v.vOpts, td.key));
        lines.push(`            ${kLit} => match &entries[0].1 { WireValue::Array(_pa) if _pa.len() == ${v.args.length} => Ok(${rsName}::${v.rv}(${ds.join(', ')})), _ => Err(DecodeError::new(path, "expected_array", "expected payload array")) },`);
      }
    }
    lines.push('            _ => Err(DecodeError::new(path, "unknown_variant", "unknown union variant")),', '        },', '        _ => Err(DecodeError::new(path, "invalid_union", "invalid external union")),', '    }');
  } else if (style === 'untagged' || style === 'untagged_exclusive') {
    lines.push(`    let mut _matches: Vec<${rsName}> = Vec::new();`);
    for (const v of variants) {
      if (v.named && v.named.length > 0) {
        const body = emitNamedStructDecodeExpr(rsName, v.rv, '_oe', td.origName, v.canon, v.named, v.vOpts, [], ctx, td.key, closedDefaults, renderDefault);
        lines.push(`    if let WireValue::Object(_oe) = w { if let Ok(_v) = (|| -> DecodeResult<${rsName}> { ${body} })() { _matches.push(_v); } }`);
      } else if (v.args.length === 0) {
        lines.push(`    if matches!(w, ${tagLitMatch(v.wireTag)}) { _matches.push(${rsName}::${v.rv}); }`);
      } else if (v.args.length === 1) {
        lines.push(`    if let Ok(_v) = (|| -> DecodeResult<${rsName}> { Ok(${rsName}::${v.rv}(${emitDecodeExpr(v.args[0]!, 'w', 'path', ctx, v.vOpts, td.key)})) })() { _matches.push(_v); }`);
      } else {
        const ds = v.args.map((a, i) => emitDecodeExpr(a, `&_pa[${i}]`, 'path', ctx, v.vOpts, td.key));
        lines.push(`    if let WireValue::Array(_pa) = w { if _pa.len() == ${v.args.length} { if let Ok(_v) = (|| -> DecodeResult<${rsName}> { Ok(${rsName}::${v.rv}(${ds.join(', ')})) })() { _matches.push(_v); } } }`);
      }
    }
    lines.push(
      style === 'untagged_exclusive'
        ? '    if _matches.len() == 1 { Ok(_matches.pop().unwrap()) } else { Err(DecodeError::new(path, "ambiguous_union", "untagged_exclusive union must match exactly one variant")) }'
        : '    if let Some(_v) = _matches.into_iter().next() { Ok(_v) } else { Err(DecodeError::new(path, "invalid_union", "no untagged union variant matched")) }',
    );
  } else {
    lines.push('    let entries = match w { WireValue::Object(e) => e, _ => return Err(DecodeError::new(path, "expected_object", "expected tagged union object")) };');
    lines.push(`    let mut _matched: Vec<${rsName}> = Vec::new();`);
    for (const v of variants) {
      const strictExtra = (v.vOpts.extra_keys ?? 'reject') === 'reject';
      const tagCheck = `entries.iter().any(|(k, val)| k == ${rsStrLit(v.tagField)} && matches!(val, ${tagLitMatch(v.wireTag)}))`;
      if (v.named && v.named.length > 0) {
        const body = emitNamedStructDecodeExpr(rsName, v.rv, 'entries', td.origName, v.canon, v.named, v.vOpts, [v.tagField], ctx, td.key, closedDefaults, renderDefault);
        lines.push(`    if ${tagCheck} { _matched.push((|| -> DecodeResult<${rsName}> { ${body} })()?); }`);
      } else if (v.args.length === 0) {
        const extraCheck = strictExtra
          ? `if entries.iter().any(|(k, _)| k != ${rsStrLit(v.tagField)}) { return Err(DecodeError::new(path, "extra_key", "unexpected field in unit union variant")); } `
          : '';
        lines.push(`    if ${tagCheck} { ${extraCheck}_matched.push(${rsName}::${v.rv}); }`);
      } else if (v.renamedPosFields && v.renamedPosFields.length === v.args.length) {
        const allowed = [v.tagField, ...v.renamedPosFields].map(rsStrLit).join(' | ');
        const extraCheck = strictExtra
          ? `if entries.iter().any(|(k, _)| !matches!(k.as_str(), ${allowed})) { return Err(DecodeError::new(path, "extra_key", "unexpected field in union variant")); } `
          : '';
        const pDecs = v.args.map((a, i) => `{ let _fw = entries.iter().find(|(k, _)| k == ${rsStrLit(v.renamedPosFields![i]!)}).map(|(_, v)| v).ok_or_else(|| DecodeError::new(path, "missing_field", "missing renamed union field"))?; ${emitDecodeExpr(a, '_fw', 'path', ctx, v.vOpts, td.key)} }`);
        lines.push(`    if ${tagCheck} { ${extraCheck}_matched.push(${rsName}::${v.rv}(${pDecs.join(', ')})); }`);
      } else {
        const extraCheck = strictExtra
          ? `if entries.iter().any(|(k, _)| k != ${rsStrLit(v.tagField)} && k != ${rsStrLit(contentField)}) { return Err(DecodeError::new(path, "extra_key", "unexpected field in union variant")); } `
          : '';
        const ds = v.args.map((a, i) => emitDecodeExpr(a, `&_pa[${i}]`, `&(if path.is_empty() { ${rsStrLit(`${contentField}[${i}]`)}.to_string() } else { format!("{path}.${contentField}[${i}]") })`, ctx, v.vOpts, td.key));
        lines.push(`    if ${tagCheck} { ${extraCheck}let _pa = entries.iter().find(|(k, _)| k == ${rsStrLit(contentField)}).and_then(|(_, v)| match v { WireValue::Array(a) if a.len() == ${v.args.length} => Some(a), _ => None }).ok_or_else(|| DecodeError::new(path, "missing_value", "missing tagged union args array"))?; _matched.push(${rsName}::${v.rv}(${ds.join(', ')})); }`);
      }
    }
    lines.push('    if _matched.len() == 1 { Ok(_matched.pop().unwrap()) } else { Err(DecodeError::new(path, "unknown_variant", "unknown or ambiguous union tag")) }');
  }
  lines.push('}');

  if (stem.includes('__')) lines.push('#[allow(non_snake_case)]');
  lines.push(`${vis}fn to_wire_${stem}(v: &${rsName}) -> WireValue {`, '    match v {');
  for (const v of variants) {
    const tagPair = `(${rsStrLit(v.tagField)}.to_string(), ${tagWireExpr(v.wireTag)})`;
    const extKey = typeof v.wireTag === 'string' ? v.wireTag : v.canon;
    if (v.named && v.named.length > 0) {
      const bindings = v.named.map(f => rsSnakeName(f.name)).join(', ');
      const fieldMeta = v.named.map(f => {
        const rustF = rsSnakeName(f.name);
        const wk = resolveWireFieldName(f.name, v.vOpts);
        const uf = unwrapType(f.type);
        const isOpt = uf.kind === 'option' && !needsBoxedOption(uf.elem);
        const optMode = isOpt ? resolveFieldOptionMode(f.name, wk, v.vOpts) : (v.vOpts.option ?? 'null');
        return { f, rustF, wk, uf, isOpt, optMode, omit: isOpt && (optMode === 'omit' || optMode === 'undefined') };
      });
      if (fieldMeta.some(m => m.omit)) {
        const stmts: string[] = ['let mut _entries: Vec<(String, WireValue)> = Vec::new();'];
        if (style === 'tagged') stmts.push(`_entries.push(${tagPair});`);
        for (const m of fieldMeta) {
          if (m.omit && m.uf.kind === 'option') {
            stmts.push(`if let Some(_inner) = ${m.rustF} { _entries.push((${rsStrLit(m.wk)}.to_string(), ${emitEncodeExpr(m.uf.elem, '_inner', ctx, { ...v.vOpts, option: m.optMode })})); }`);
          } else {
            const fOpts = m.isOpt ? { ...v.vOpts, option: m.optMode } : v.vOpts;
            stmts.push(`_entries.push((${rsStrLit(m.wk)}.to_string(), ${emitEncodeExpr(m.f.type, m.rustF, ctx, fOpts)}));`);
          }
        }
        const objExpr = `{ ${stmts.join(' ')} WireValue::Object(_entries) }`;
        lines.push(
          style === 'external'
            ? `        ${rsName}::${v.rv} { ${bindings} } => WireValue::Object(vec![(${rsStrLit(extKey)}.to_string(), ${objExpr})]),`
            : `        ${rsName}::${v.rv} { ${bindings} } => ${objExpr},`,
        );
      } else {
        const fEnc = fieldMeta
          .map(m => `(${rsStrLit(m.wk)}.to_string(), ${emitEncodeExpr(m.f.type, m.rustF, ctx, m.isOpt ? { ...v.vOpts, option: m.optMode } : v.vOpts)})`)
          .join(', ');
        lines.push(
          style === 'external'
            ? `        ${rsName}::${v.rv} { ${bindings} } => WireValue::Object(vec![(${rsStrLit(extKey)}.to_string(), WireValue::Object(vec![${fEnc}]))]),`
            : style === 'untagged' || style === 'untagged_exclusive'
              ? `        ${rsName}::${v.rv} { ${bindings} } => WireValue::Object(vec![${fEnc}]),`
              : `        ${rsName}::${v.rv} { ${bindings} } => WireValue::Object(vec![${tagPair}, ${fEnc}]),`,
        );
      }
    } else if (v.args.length === 0) {
      lines.push(
        style === 'external' || style === 'untagged' || style === 'untagged_exclusive'
          ? `        ${rsName}::${v.rv} => ${tagWireExpr(v.wireTag)},`
          : `        ${rsName}::${v.rv} => WireValue::Object(vec![${tagPair}]),`,
      );
    } else if (v.renamedPosFields && v.renamedPosFields.length === v.args.length && style === 'tagged') {
      const bindings = v.args.map((_, i) => `_a${i}`).join(', ');
      const fEnc = v.args.map((a, i) => `(${rsStrLit(v.renamedPosFields![i]!)}.to_string(), ${emitEncodeExpr(a, `_a${i}`, ctx, v.vOpts)})`).join(', ');
      lines.push(`        ${rsName}::${v.rv}(${bindings}) => WireValue::Object(vec![${tagPair}, ${fEnc}]),`);
    } else if (v.args.length === 1 && style !== 'tagged') {
      const enc = emitEncodeExpr(v.args[0]!, '_a0', ctx, v.vOpts);
      lines.push(
        style === 'external'
          ? `        ${rsName}::${v.rv}(_a0) => WireValue::Object(vec![(${rsStrLit(extKey)}.to_string(), ${enc})]),`
          : `        ${rsName}::${v.rv}(_a0) => ${enc},`,
      );
    } else {
      const bindings = v.args.map((_, i) => `_a${i}`).join(', ');
      const encs = v.args.map((a, i) => emitEncodeExpr(a, `_a${i}`, ctx, v.vOpts)).join(', ');
      lines.push(
        style === 'external'
          ? `        ${rsName}::${v.rv}(${bindings}) => WireValue::Object(vec![(${rsStrLit(extKey)}.to_string(), WireValue::Array(vec![${encs}]))]),`
          : style === 'untagged' || style === 'untagged_exclusive'
            ? `        ${rsName}::${v.rv}(${bindings}) => WireValue::Array(vec![${encs}]),`
            : `        ${rsName}::${v.rv}(${bindings}) => WireValue::Object(vec![${tagPair}, (${rsStrLit(contentField)}.to_string(), WireValue::Array(vec![${encs}]))]),`,
      );
    }
  }
  lines.push('    }', '}', '');
}
