/**
 * Recursion-depth guard emitter for Rust `WireValue` decoding (`rec ... depth N`).
 *
 * Mirrors `src/targets/ts/codegen/zod-depth.ts` (`cur = 1` at root, rejecting
 * nesting where `cur > maxDepth` with `DecodeError("max_depth_exceeded")`).
 */

import { codecForTypeEntry, type AppCodecMeta } from '../../../core/app-codec.ts';
import { resolveVariantCodecOptions, resolveWireFieldName, type CodecOptions } from '../../../core/config-codec.ts';
import type { AreaEnv, ProgramEnv } from '../../../core/env.ts';
import { needsBoxedOption } from '../../../core/ir/canonical.ts';
import { typeKey } from '../../../core/ir/name-tables.ts';
import { unwrapType, type SemType } from '../../../core/types.ts';
import { rsStrLit } from './context.ts';

/** Collects `rec ... depth N` limits by type key (`area::Name`). */
export function collectRustMaxDepthByKey(area: AreaEnv, program: ProgramEnv): ReadonlyMap<string, number> {
  const out = new Map<string, number>();
  for (const a of [area, ...program.areaOrder]) {
    for (const d of a.spec.decls) {
      if ((d.kind === 'TypeDecl' || d.kind === 'RecordDecl') && d.maxDepth !== undefined) {
        out.set(typeKey(a.areaName, d.name.name), d.maxDepth.value);
      }
    }
  }
  return out;
}

function typeContainsTarget(t: SemType, targetKey: string, seen: Set<string> = new Set()): boolean {
  if (t.kind === 'refined_alias') return typeKey(t.area, t.name) === targetKey || typeContainsTarget(t.base, targetKey, seen);
  const u = unwrapType(t);
  if ('area' in u && 'name' in u && typeof u.area === 'string' && typeof u.name === 'string') {
    const k = typeKey(u.area, u.name);
    if (k === targetKey) return true;
    if (seen.has(k)) return false;
    seen.add(k);
  }
  switch (u.kind) {
    case 'option':
    case 'list':
    case 'set':
      return typeContainsTarget(u.elem, targetKey, seen);
    case 'result':
      return typeContainsTarget(u.ok, targetKey, seen) || typeContainsTarget(u.err, targetKey, seen);
    case 'tuple':
      return u.elems.some(e => typeContainsTarget(e, targetKey, seen));
    case 'map':
      return typeContainsTarget(u.key, targetKey, seen) || typeContainsTarget(u.value, targetKey, seen);
    case 'record':
      return [...u.fields.values()].some(ft => typeContainsTarget(ft, targetKey, seen));
    case 'union':
      return [...u.variants.entries()].some(([vn, ats]) =>
        (u.namedVariants?.get(vn)?.map(f => f.type) ?? ats).some(a => typeContainsTarget(a, targetKey, seen)),
      );
    default:
      return false;
  }
}

function emitDepthChildStmts(
  valExpr: string,
  t: SemType,
  targetKey: string,
  fnName: string,
  opts: CodecOptions,
  meta: AppCodecMeta,
  seen: ReadonlySet<string>,
  isRoot = false,
): string | null {
  if (!isRoot && !typeContainsTarget(t, targetKey)) return null;
  if (!isRoot && t.kind === 'refined_alias') {
    return typeKey(t.area, t.name) === targetKey
      ? `${fnName}(${valExpr}, cur + 1, max, path)?;`
      : emitDepthChildStmts(valExpr, t.base, targetKey, fnName, opts, meta, seen);
  }
  const u = unwrapType(t);
  if (!isRoot && 'area' in u && 'name' in u && typeof u.area === 'string' && typeof u.name === 'string') {
    const k = typeKey(u.area, u.name);
    if (k === targetKey) return `${fnName}(${valExpr}, cur + 1, max, path)?;`;
    if (seen.has(k)) return null;
    seen = new Set([...seen, k]);
  }
  switch (u.kind) {
    case 'option': {
      if (needsBoxedOption(u.elem)) {
        const inner = emitDepthChildStmts('_ov', u.elem, targetKey, fnName, opts, meta, seen);
        return inner !== null
          ? `if let WireValue::Object(_oe) = ${valExpr} { if let Some((_, _ov)) = _oe.iter().find(|(k, _)| k == "value") { ${inner} } }`
          : null;
      }
      const inner = emitDepthChildStmts(valExpr, u.elem, targetKey, fnName, opts, meta, seen);
      return inner !== null ? `if !matches!(${valExpr}, WireValue::Null) { ${inner} }` : null;
    }
    case 'list':
    case 'set': {
      const inner = emitDepthChildStmts('_el', u.elem, targetKey, fnName, opts, meta, seen);
      return inner !== null ? `if let WireValue::Array(_arr) = ${valExpr} { for _el in _arr { ${inner} } }` : null;
    }
    case 'map': {
      const ki = emitDepthChildStmts('&_pair[0]', u.key, targetKey, fnName, opts, meta, seen);
      const vi = emitDepthChildStmts('&_pair[1]', u.value, targetKey, fnName, opts, meta, seen);
      const parts = [ki, vi].filter((x): x is string => x !== null);
      return parts.length > 0
        ? `if let WireValue::Array(_arr) = ${valExpr} { for _it in _arr { if let WireValue::Array(_pair) = _it { if _pair.len() == 2 { ${parts.join(' ')} } } } }`
        : null;
    }
    case 'tuple': {
      const parts = u.elems
        .map((el, i) => {
          const inner = emitDepthChildStmts(`&_arr[${i}]`, el, targetKey, fnName, opts, meta, seen);
          return inner !== null ? `if _arr.len() > ${i} { ${inner} }` : null;
        })
        .filter((x): x is string => x !== null);
      return parts.length > 0 ? `if let WireValue::Array(_arr) = ${valExpr} { ${parts.join(' ')} }` : null;
    }
    case 'result': {
      const okI = emitDepthChildStmts('_rv', u.ok, targetKey, fnName, opts, meta, seen);
      const errI = emitDepthChildStmts('_rv', u.err, targetKey, fnName, opts, meta, seen);
      const parts = [okI, errI].filter((x): x is string => x !== null);
      return parts.length > 0
        ? `if let WireValue::Object(_ro) = ${valExpr} { if let Some((_, _rv)) = _ro.iter().find(|(k, _)| k == "value") { ${parts.join(' ')} } }`
        : null;
    }
    case 'record': {
      const rOpts =
        u.area !== undefined && u.name !== undefined
          ? codecForTypeEntry(u.area, u.name, meta, meta.byAreaName?.get(u.area) ?? meta.areaCodec)
          : opts;
      const rest = u.restField;
      const fixedEntries = [...u.fields.entries()].filter(([fn]) => rest === undefined || fn !== rest.name);
      const fixedWireKeys = fixedEntries.map(([fn]) => resolveWireFieldName(fn, rOpts));
      const parts: string[] = [];
      for (let i = 0; i < fixedEntries.length; i++) {
        const inner = emitDepthChildStmts('_fv', fixedEntries[i]![1], targetKey, fnName, rOpts, meta, seen);
        if (inner !== null) {
          parts.push(`if let Some((_, _fv)) = _ro.iter().find(|(k, _)| k == ${rsStrLit(fixedWireKeys[i]!)}) { ${inner} }`);
        }
      }
      if (rest !== undefined) {
        const restInner = emitDepthChildStmts('_fv', rest.valueType, targetKey, fnName, rOpts, meta, seen);
        if (restInner !== null) {
          const cond =
            fixedWireKeys.length === 0
              ? ''
              : `if !matches!(_fk.as_str(), ${fixedWireKeys.map(rsStrLit).join(' | ')}) `;
          parts.push(`for (_fk, _fv) in _ro { ${cond}{ ${restInner} } }`);
        }
      }
      return parts.length > 0 ? `if let WireValue::Object(_ro) = ${valExpr} { ${parts.join(' ')} }` : null;
    }
    case 'union': {
      const uOpts =
        u.area !== undefined && u.name !== undefined
          ? codecForTypeEntry(u.area, u.name, meta, meta.byAreaName?.get(u.area) ?? meta.areaCodec)
          : opts;
      const isUntagged = uOpts.union_style === 'untagged_exclusive' || uOpts.union_style === 'untagged';
      const parts: string[] = [];
      for (const [vn, argTs] of u.variants) {
        const nf = u.namedVariants?.get(vn);
        const vOpts =
          nf !== undefined
            ? resolveVariantCodecOptions(uOpts, vn, nf.map(f => f.name))
            : resolveVariantCodecOptions(uOpts, vn);
        if (nf !== undefined) {
          for (const f of nf) {
            const inner = emitDepthChildStmts('_fv', f.type, targetKey, fnName, vOpts, meta, seen);
            if (inner !== null) {
              const wk = resolveWireFieldName(f.name, vOpts);
              parts.push(`if let WireValue::Object(_uo) = ${valExpr} { if let Some((_, _fv)) = _uo.iter().find(|(k, _)| k == ${rsStrLit(wk)}) { ${inner} } }`);
            }
          }
        } else {
          argTs.forEach((at, i) => {
            const inner = emitDepthChildStmts(
              isUntagged && argTs.length === 1 ? valExpr : '_av',
              at,
              targetKey,
              fnName,
              vOpts,
              meta,
              seen,
            );
            if (inner !== null) {
              if (isUntagged && argTs.length === 1) {
                parts.push(inner);
              } else if (isUntagged) {
                parts.push(`if let WireValue::Array(_ua) = ${valExpr} { if let Some(_av) = _ua.get(${i}) { ${inner} } }`);
              } else {
                const cf = vOpts.content_field ?? 'args';
                parts.push(`if let WireValue::Object(_uo) = ${valExpr} { if let Some((_, WireValue::Array(_ua))) = _uo.iter().find(|(k, _)| k == ${rsStrLit(cf)}) { if let Some(_av) = _ua.get(${i}) { ${inner} } } }`);
              }
            }
          });
        }
      }
      return parts.length > 0 ? parts.join(' ') : null;
    }
    default:
      return null;
  }
}

/** Emits `fn _check_depth_<stem>(w: &WireValue, cur: usize, max: usize, path: &str) -> DecodeResult<()>`. */
export function emitRustDepthGuardFn(
  lines: string[],
  stem: string,
  targetKey: string,
  u: Extract<SemType, { kind: 'record' | 'union' }>,
  opts: CodecOptions,
  meta: AppCodecMeta,
): string {
  const fnName = `_check_depth_${stem}`;
  const body = emitDepthChildStmts('w', u, targetKey, fnName, opts, meta, new Set([targetKey]), true);
  lines.push(`fn ${fnName}(w: &WireValue, cur: usize, max: usize, path: &str) -> DecodeResult<()> {`);
  lines.push('    if cur > max { return Err(DecodeError::new(path, "max_depth_exceeded", format!("recursion depth {cur} exceeds max {max}"))); }');
  if (body !== null) {
    lines.push(`    ${body}`);
  }
  lines.push('    Ok(())', '}');
  return fnName;
}
