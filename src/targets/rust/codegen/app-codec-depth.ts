/**
 * Recursion-depth guard emitter for Rust `WireValue` decoding (`rec ... depth N`).
 *
 * Mirrors `src/targets/ts/codegen/zod-depth.ts` (`cur = 1` at root, rejecting
 * nesting where `cur > maxDepth` with `DecodeError("max_depth_exceeded")`).
 */

import {
  codecForTypeEntry,
  collectRecMaxDepthByKey,
  resolveUnionTagMeta,
  semTypeContainsTarget,
  type AppCodecMeta,
} from '../../../core/app-codec.ts';
import { resolveVariantCodecOptions, resolveWireFieldName, type CodecOptions } from '../../../core/config-codec.ts';
import { needsBoxedOption } from '../../../core/ir/canonical.ts';
import { typeKey } from '../../../core/ir/name-tables.ts';
import { unwrapType, type SemType } from '../../../core/types.ts';
import { rsStrLit } from './context.ts';

export { collectRecMaxDepthByKey as collectRustMaxDepthByKey };

function resolveDepthTargetStep(
  valExpr: string,
  t: SemType,
  targetKey: string,
  fnName: string,
  opts: CodecOptions,
  meta: AppCodecMeta,
  seen: ReadonlySet<string>,
  isRoot: boolean,
): { readonly immediate?: string | null; readonly seen: ReadonlySet<string>; readonly u: SemType } {
  if (!isRoot && !semTypeContainsTarget(t, targetKey)) return { immediate: null, seen, u: t };
  if (!isRoot && t.kind === 'refined_alias') {
    const immediate =
      typeKey(t.area, t.name) === targetKey
        ? `${fnName}(${valExpr}, cur + 1, max, path)?;`
        : emitDepthChildStmts(valExpr, t.base, targetKey, fnName, opts, meta, seen);
    return { immediate, seen, u: t };
  }
  const u = unwrapType(t);
  if (!isRoot && 'area' in u && 'name' in u && typeof u.area === 'string' && typeof u.name === 'string') {
    const k = typeKey(u.area, u.name);
    if (k === targetKey) return { immediate: `${fnName}(${valExpr}, cur + 1, max, path)?;`, seen, u };
    if (seen.has(k)) return { immediate: null, seen, u };
    return { seen: new Set([...seen, k]), u };
  }
  return { seen, u };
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
  const step = resolveDepthTargetStep(valExpr, t, targetKey, fnName, opts, meta, seen, isRoot);
  if ('immediate' in step) return step.immediate ?? null;
  const { u } = step;
  seen = step.seen;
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
          parts.push(
            fixedWireKeys.length === 0
              ? `for (_fk, _fv) in _ro { ${restInner} }`
              : `for (_fk, _fv) in _ro { if !matches!(_fk.as_str(), ${fixedWireKeys.map(rsStrLit).join(' | ')}) { ${restInner} } }`,
          );
        }
      }
      return parts.length > 0 ? `if let WireValue::Object(_ro) = ${valExpr} { ${parts.join(' ')} }` : null;
    }
    case 'union': {
      const uOpts =
        u.area !== undefined && u.name !== undefined
          ? codecForTypeEntry(u.area, u.name, meta, meta.byAreaName?.get(u.area) ?? meta.areaCodec)
          : opts;
      const style = uOpts.union_style ?? 'tagged';
      const isUntagged = style === 'untagged_exclusive' || style === 'untagged';
      const hasAnyNamed = u.namedVariants !== undefined && u.namedVariants.size > 0;
      const parts: string[] = [];
      for (const [vn, argTs] of u.variants) {
        const nf = u.namedVariants?.get(vn);
        const vOpts =
          nf !== undefined
            ? resolveVariantCodecOptions(uOpts, vn, nf.map(f => f.name))
            : resolveVariantCodecOptions(uOpts, vn);
        const tagMeta = resolveUnionTagMeta(vn, hasAnyNamed, uOpts);
        const tagLit =
          typeof tagMeta.wireTag === 'boolean'
            ? `WireValue::Bool(${tagMeta.wireTag})`
            : `WireValue::Str(_ts) if _ts == ${rsStrLit(tagMeta.wireTag)}`;
        const extKey = typeof tagMeta.wireTag === 'string' ? tagMeta.wireTag : vn;
        const innerParts: string[] = [];
        if (nf !== undefined) {
          for (const f of nf) {
            const inner = emitDepthChildStmts('_fv', f.type, targetKey, fnName, vOpts, meta, seen);
            if (inner !== null) {
              const wk = resolveWireFieldName(f.name, vOpts);
              innerParts.push(`if let Some((_, _fv)) = _uo.iter().find(|(k, _)| k == ${rsStrLit(wk)}) { ${inner} }`);
            }
          }
          if (innerParts.length > 0) {
            if (style === 'external') {
              parts.push(`if let WireValue::Object(_ext) = ${valExpr} { if _ext.len() == 1 && _ext[0].0 == ${rsStrLit(extKey)} { if let WireValue::Object(_uo) = &_ext[0].1 { ${innerParts.join(' ')} } } }`);
            } else if (isUntagged) {
              parts.push(`if let WireValue::Object(_uo) = ${valExpr} { ${innerParts.join(' ')} }`);
            } else {
              parts.push(`if let WireValue::Object(_uo) = ${valExpr} { if _uo.iter().any(|(k, v)| k == ${rsStrLit(tagMeta.tagField)} && matches!(v, ${tagLit})) { ${innerParts.join(' ')} } }`);
            }
          }
        } else {
          const vCfg = uOpts.variants?.[vn];
          const renamed = vCfg?.fields !== undefined && vCfg.fields.length === argTs.length ? vCfg.fields : undefined;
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
                const atu = unwrapType(at);
                const shapeGuard =
                  atu.kind === 'list' || atu.kind === 'set' || atu.kind === 'map' || atu.kind === 'tuple'
                    ? `if matches!(${valExpr}, WireValue::Array(_)) { ${inner} }`
                    : atu.kind === 'record' || atu.kind === 'result' || atu.kind === 'interval'
                      ? `if matches!(${valExpr}, WireValue::Object(_)) { ${inner} }`
                      : atu.kind === 'union'
                        ? `if matches!(${valExpr}, WireValue::Object(_) | WireValue::Array(_)) { ${inner} }`
                        : inner;
                innerParts.push(shapeGuard);
              } else if (isUntagged) {
                innerParts.push(`if let WireValue::Array(_ua) = ${valExpr} { if let Some(_av) = _ua.get(${i}) { ${inner} } }`);
              } else if (style === 'external') {
                innerParts.push(
                  argTs.length === 1
                    ? `let _av = &_ext[0].1; ${inner}`
                    : `if let WireValue::Array(_ua) = &_ext[0].1 { if let Some(_av) = _ua.get(${i}) { ${inner} } }`,
                );
              } else if (renamed !== undefined) {
                innerParts.push(`if let Some((_, _av)) = _uo.iter().find(|(k, _)| k == ${rsStrLit(renamed[i]!)}) { ${inner} }`);
              } else {
                const cf = vOpts.content_field ?? 'args';
                innerParts.push(`if let Some((_, WireValue::Array(_ua))) = _uo.iter().find(|(k, _)| k == ${rsStrLit(cf)}) { if let Some(_av) = _ua.get(${i}) { ${inner} } }`);
              }
            }
          });
          if (innerParts.length > 0) {
            if (isUntagged) {
              parts.push(innerParts.join(' '));
            } else if (style === 'external') {
              parts.push(`if let WireValue::Object(_ext) = ${valExpr} { if _ext.len() == 1 && _ext[0].0 == ${rsStrLit(extKey)} { ${innerParts.join(' ')} } }`);
            } else {
              parts.push(`if let WireValue::Object(_uo) = ${valExpr} { if _uo.iter().any(|(k, v)| k == ${rsStrLit(tagMeta.tagField)} && matches!(v, ${tagLit})) { ${innerParts.join(' ')} } }`);
            }
          }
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
  if (stem.includes('__')) lines.push('#[allow(non_snake_case)]');
  lines.push(`fn ${fnName}(w: &WireValue, cur: usize, max: usize, path: &str) -> DecodeResult<()> {`);
  lines.push('    if cur > max { return Err(DecodeError::new(path, "max_depth_exceeded", format!("recursion depth {cur} exceeds max {max}"))); }');
  if (body !== null) {
    lines.push(`    ${body}`);
  }
  lines.push('    Ok(())', '}');
  return fnName;
}
