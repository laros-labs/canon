/**
 * Refinement (`wf_*`) validator emitters for constrained aliases, strings
 * (length, alphabet, all 5 `src/core/string-formats.ts` formats), integer ranges,
 * decimals, intervals, `refined_alias` `where` predicates, and record `where` clauses.
 */

import { lowerExpr, type LowerContext } from '../../../core/ir/lower-expr.ts';
import type { OrderedTypeEntry } from '../../../core/ir/name-tables.ts';
import { isValidStringFormat } from '../../../core/string-formats.ts';
import { unwrapType, type SemType } from '../../../core/types.ts';
import { escapeRustIdent, rsCodecStem, rsSnakeName, rsStrLit, useRuntime, type RsCompileContext } from './context.ts';
import { emitRustExpr } from './expr.ts';
import { rsType } from './types-state.ts';

/** Returns `true` when `emitRustRefinementValidators` emits a `wf_<stem>` function for `td`. */
export function typeHasRustWfValidator(td: OrderedTypeEntry): boolean {
  if (td.semType.kind === 'refined_alias') return true;
  const u = unwrapType(td.semType);
  if (u.kind === 'refined' || u.kind === 'interval' || u.kind === 'decimal') return true;
  if (u.kind === 'record' && u.where !== undefined) return true;
  return false;
}

/**
 * Emits Rust string refinement guard statements (length, alphabet, format)
 * against `strExpr` (`&str`), returning `Err(DecodeError::new(pathExpr, ...))`.
 */
export function buildRustStringRefinementChecks(
  u: Extract<SemType, { kind: 'refined' }>,
  strExpr: string,
  pathExpr: string,
): string[] {
  const stmts: string[] = [];
  const hasMin = Number.isFinite(u.min) && u.min > 0;
  const hasMax = Number.isFinite(u.max) && u.max < Number.MAX_SAFE_INTEGER;
  if (hasMin || hasMax) {
    stmts.push(`let _len = ${strExpr}.chars().count();`);
    if (hasMin) {
      stmts.push(`if _len < ${u.min} { return Err(DecodeError::new(${pathExpr}, "min_len", format!("string length {_len} < min ${u.min}"))); }`);
    }
    if (hasMax) {
      stmts.push(`if _len > ${u.max} { return Err(DecodeError::new(${pathExpr}, "max_len", format!("string length {_len} > max ${u.max}"))); }`);
    }
  }
  const alphabetChecks: Readonly<Record<string, { readonly pred: string; readonly msg: string }>> = {
    digits: { pred: '_b.is_ascii_digit()', msg: 'expected ASCII digits' },
    hex: { pred: '_b.is_ascii_hexdigit()', msg: 'expected ASCII hex digits' },
    ascii_printable: { pred: '(0x20..=0x7e).contains(&_b)', msg: 'expected ASCII printable characters' },
  };
  const alphaRule = u.alphabet !== undefined ? alphabetChecks[u.alphabet] : undefined;
  if (alphaRule !== undefined) {
    stmts.push(`if !${strExpr}.bytes().all(|_b| ${alphaRule.pred}) { return Err(DecodeError::new(${pathExpr}, "invalid_alphabet", ${rsStrLit(alphaRule.msg)})); }`);
  }
  const formatChecks: Readonly<Record<string, (s: string, p: string) => string>> = {
    email: (s, p) => `{ let _ok = match ${s}.split_once('@') { Some((_l, _r)) if !_l.is_empty() && !_r.is_empty() && !_r.contains('@') && _l.bytes().all(|_b| _b.is_ascii_alphanumeric() || b"._%+-".contains(&_b)) && _r.bytes().all(|_b| _b.is_ascii_alphanumeric() || b".-".contains(&_b)) => match _r.rsplit_once('.') { Some((_h, _t)) => !_h.is_empty() && _t.len() >= 2 && _t.bytes().all(|_b| _b.is_ascii_alphabetic()), None => false }, _ => false }; if !_ok { return Err(DecodeError::new(${p}, "invalid_format", ${rsStrLit('invalid email')})); } }`,
    uuid: (s, p) => `{ let _b = ${s}.as_bytes(); if _b.len() != 36 || _b[8] != b'-' || _b[13] != b'-' || _b[18] != b'-' || _b[23] != b'-' || !_b.iter().enumerate().all(|(_i, _c)| matches!(_i, 8 | 13 | 18 | 23) || _c.is_ascii_hexdigit()) { return Err(DecodeError::new(${p}, "invalid_format", ${rsStrLit('invalid uuid')})); } }`,
    iso_date: (s, p) => `{ let _b = ${s}.as_bytes(); let _ok = _b.len() == 10 && _b[4] == b'-' && _b[7] == b'-' && _b.iter().enumerate().all(|(_i, _c)| matches!(_i, 4 | 7) || _c.is_ascii_digit()) && { let _y: i64 = ${s}[0..4].parse().unwrap_or(0); let _m: u32 = ${s}[5..7].parse().unwrap_or(0); let _d: u32 = ${s}[8..10].parse().unwrap_or(0); let _leap = (_y % 4 == 0 && _y % 100 != 0) || _y % 400 == 0; let _dim = match _m { 1 | 3 | 5 | 7 | 8 | 10 | 12 => 31, 4 | 6 | 9 | 11 => 30, 2 => if _leap { 29 } else { 28 }, _ => 0 }; _m >= 1 && _m <= 12 && _d >= 1 && _d <= _dim }; if !_ok { return Err(DecodeError::new(${p}, "invalid_format", ${rsStrLit('invalid iso_date')})); } }`,
    slug: (s, p) => `{ let _ok = !${s}.is_empty() && ${s}.split('-').all(|_seg| !_seg.is_empty() && _seg.bytes().all(|_b| _b.is_ascii_lowercase() || _b.is_ascii_digit())); if !_ok { return Err(DecodeError::new(${p}, "invalid_format", ${rsStrLit('invalid slug')})); } }`,
    iana_timezone: (s, p) => `{ let _b = ${s}.as_bytes(); let _shape = !_b.is_empty() && (_b[0].is_ascii_alphabetic() || _b[0] == b'_') && _b.iter().all(|_c| _c.is_ascii_alphanumeric() || b"_+-/".contains(_c)); let _ok = _shape && (matches!(${s}, "UTC" | "GMT" | "Etc/UTC" | "Etc/GMT") || std::path::Path::new("/usr/share/zoneinfo").join(${s}).is_file()); if !_ok { return Err(DecodeError::new(${p}, "invalid_format", ${rsStrLit('invalid iana_timezone')})); } }`,
  };
  if (u.format !== undefined && isValidStringFormat(u.format)) {
    const fmtFn = formatChecks[u.format];
    if (fmtFn !== undefined) stmts.push(fmtFn(strExpr, pathExpr));
  }
  return stmts;
}

function emitNestedWfCheck(
  valExpr: string,
  t: SemType,
  pathExpr: string,
  wfKeys: ReadonlySet<string>,
  ctx: RsCompileContext,
): string | null {
  if (t.kind === 'refined_alias') {
    const k = `${t.area}::${t.name}`;
    return wfKeys.has(k) ? `wf_${rsCodecStem(ctx, t.area, t.name)}_at(${valExpr}, ${pathExpr})?;` : null;
  }
  const u = unwrapType(t);
  if (u.kind === 'record' && u.name !== undefined) {
    const a = u.area ?? ctx.areaName;
    const k = `${a}::${u.name}`;
    return wfKeys.has(k) ? `wf_${rsCodecStem(ctx, a, u.name)}_at(${valExpr}, ${pathExpr})?;` : null;
  }
  if (u.kind === 'option') {
    const inner = emitNestedWfCheck('_ov', u.elem, pathExpr, wfKeys, ctx);
    return inner !== null ? `if let Some(_ov) = ${valExpr} { ${inner} }` : null;
  }
  if (u.kind === 'list' || u.kind === 'set') {
    const inner = emitNestedWfCheck('_el', u.elem, `&format!("{path}[{_i}]")`, wfKeys, ctx);
    return inner !== null ? `for (_i, _el) in (${valExpr}).iter().enumerate() { ${inner} }` : null;
  }
  if (u.kind === 'map') {
    const ki = emitNestedWfCheck('_k', u.key, `&format!("{path}[{_i}][0]")`, wfKeys, ctx);
    const vi = emitNestedWfCheck('_mv', u.value, `&format!("{path}[{_i}][1]")`, wfKeys, ctx);
    const body = [ki, vi].filter((x): x is string => x !== null).join(' ');
    return body.length > 0 ? `for (_i, (_k, _mv)) in (${valExpr}).iter().enumerate() { ${body} }` : null;
  }
  if (u.kind === 'tuple') {
    const parts = u.elems
      .map((el, i) => emitNestedWfCheck(`&(${valExpr}).${i}`, el, `&format!("{path}[${i}]")`, wfKeys, ctx))
      .filter((x): x is string => x !== null);
    return parts.length > 0 ? parts.join(' ') : null;
  }
  if (u.kind === 'result') {
    const okI = emitNestedWfCheck('_rv', u.ok, `&format!("{path}.value")`, wfKeys, ctx);
    const errI = emitNestedWfCheck('_rv', u.err, `&format!("{path}.value")`, wfKeys, ctx);
    const arms: string[] = [];
    if (okI !== null) arms.push(`Ok(_rv) => { ${okI} }`);
    if (errI !== null) arms.push(`Err(_rv) => { ${errI} }`);
    if (arms.length === 0) return null;
    if (arms.length === 1) arms.push('_ => {}');
    return `match ${valExpr} { ${arms.join(', ')} }`;
  }
  return null;
}

/** Emits `wf_<type_name>(v: &T) -> DecodeResult<()>` validators for types with refinements or `where` clauses. */
export function emitRustRefinementValidators(
  lines: string[],
  orderedTypes: readonly OrderedTypeEntry[],
  ctx: RsCompileContext,
  skipTypeKeys?: ReadonlySet<string>,
): void {
  useRuntime(ctx, 'DecodeError', 'DecodeResult');
  const wfKeys = new Set<string>();
  for (const td of orderedTypes) {
    if (!skipTypeKeys?.has(td.key) && typeHasRustWfValidator(td)) wfKeys.add(td.key);
  }
  for (const td of orderedTypes) {
    if (skipTypeKeys?.has(td.key)) continue;
    if (!typeHasRustWfValidator(td)) continue;
    const stem = rsCodecStem(ctx, td.areaName, td.origName);
    const fnName = `wf_${stem}`;
    const atFnName = `${fnName}_at`;
    const ns = stem.includes('__') ? ['#[allow(non_snake_case)]'] : [];
    const rsName = ctx.rsNameByKey.get(td.key) ?? escapeRustIdent(td.tsName);

    if (td.semType.kind === 'refined_alias') {
      const baseU = unwrapType(td.semType.base);
      const valTy = rsType(td.semType.base, ctx, td.key);
      lines.push(...ns, `fn ${atFnName}(v: &${valTy}, path: &str) -> DecodeResult<()> {`);
      if (baseU.kind === 'refined' && baseU.base === 'int') {
        if (Number.isFinite(baseU.min)) {
          lines.push(`    if *v < ${baseU.min}${ctx.intType} { return Err(DecodeError::new(path, "range_min", format!("value {v} < min ${baseU.min}"))); }`);
        }
        if (Number.isFinite(baseU.max)) {
          lines.push(`    if *v > ${baseU.max}${ctx.intType} { return Err(DecodeError::new(path, "range_max", format!("value {v} > max ${baseU.max}"))); }`);
        }
      } else if (baseU.kind === 'refined' && baseU.base === 'string') {
        for (const stmt of buildRustStringRefinementChecks(baseU, 'v.as_str()', 'path')) {
          lines.push(`    ${stmt}`);
        }
      } else if (baseU.kind === 'interval') {
        lines.push('    if v.lo > v.hi { return Err(DecodeError::new(path, "invalid_interval", "interval requires lo <= hi")); }');
      } else if (baseU.kind === 'decimal') {
        useRuntime(ctx, 'CanonDecimal');
        lines.push(`    v.checked_precision(${baseU.precision}u8, ${baseU.scale}u8).map(|_| ()).map_err(|e| DecodeError::new(path, e.code, format!(${rsStrLit(`invalid ${td.origName}: {}`)}, e.message)))?;`);
      } else if (td.semType.base.kind === 'refined_alias') {
        const baseKey = `${td.semType.base.area}::${td.semType.base.name}`;
        if (wfKeys.has(baseKey)) {
          lines.push(`    wf_${rsCodecStem(ctx, td.semType.base.area, td.semType.base.name)}_at(v, path)?;`);
        }
      } else if (baseU.kind === 'record' && baseU.name !== undefined) {
        const bArea = baseU.area ?? ctx.areaName;
        if (wfKeys.has(`${bArea}::${baseU.name}`)) {
          lines.push(`    wf_${rsCodecStem(ctx, bArea, baseU.name)}_at(v, path)?;`);
        }
      }
      const lowerCtx: LowerContext = {
        area: ctx.area,
        program: ctx.program,
        vars: new Map(),
        selfType: td.semType.base,
        pureCache: new WeakMap(),
      };
      const irWhere = lowerExpr(td.semType.where, lowerCtx, { kind: 'bool' });
      const predExpr = emitRustExpr(irWhere, ctx);
      lines.push('    let self_ = v.clone();');
      lines.push(`    if !(${predExpr}) { return Err(DecodeError::new(path, "where_failed", ${rsStrLit(`where predicate failed on ${td.origName}`)})); }`);
      lines.push('    Ok(())', '}');
      lines.push(...ns, `pub fn ${fnName}(v: &${valTy}) -> DecodeResult<()> { ${atFnName}(v, "$") }`, '');
      continue;
    }

    const u = unwrapType(td.semType);
    if (u.kind === 'refined' && u.base === 'int') {
      lines.push(...ns, `fn ${atFnName}(v: &${rsName}, path: &str) -> DecodeResult<()> {`);
      if (Number.isFinite(u.min)) {
        lines.push(`    if *v < ${u.min}${ctx.intType} { return Err(DecodeError::new(path, "range_min", format!("value {v} < min ${u.min}"))); }`);
      }
      if (Number.isFinite(u.max)) {
        lines.push(`    if *v > ${u.max}${ctx.intType} { return Err(DecodeError::new(path, "range_max", format!("value {v} > max ${u.max}"))); }`);
      }
      lines.push('    Ok(())', '}');
      lines.push(...ns, `pub fn ${fnName}(v: &${rsName}) -> DecodeResult<()> { ${atFnName}(v, "$") }`, '');
    } else if (u.kind === 'refined' && u.base === 'string') {
      lines.push(...ns, `fn ${atFnName}(v: &str, path: &str) -> DecodeResult<()> {`);
      for (const stmt of buildRustStringRefinementChecks(u, 'v', 'path')) {
        lines.push(`    ${stmt}`);
      }
      lines.push('    Ok(())', '}');
      lines.push(...ns, `pub fn ${fnName}(v: &str) -> DecodeResult<()> { ${atFnName}(v, "$") }`, '');
    } else if (u.kind === 'interval') {
      const ty = rsType(td.semType, ctx, td.key);
      lines.push(...ns, `fn ${atFnName}(v: &${ty}, path: &str) -> DecodeResult<()> {`);
      lines.push('    if v.lo > v.hi { return Err(DecodeError::new(path, "invalid_interval", "interval requires lo <= hi")); }');
      lines.push('    Ok(())', '}');
      lines.push(...ns, `pub fn ${fnName}(v: &${ty}) -> DecodeResult<()> { ${atFnName}(v, "$") }`, '');
    } else if (u.kind === 'decimal') {
      useRuntime(ctx, 'CanonDecimal');
      lines.push(...ns, `fn ${atFnName}(v: &CanonDecimal, path: &str) -> DecodeResult<()> {`);
      lines.push(`    v.checked_precision(${u.precision}u8, ${u.scale}u8).map(|_| ()).map_err(|e| DecodeError::new(path, e.code, format!(${rsStrLit(`invalid ${td.origName}: {}`)}, e.message)))`);
      lines.push('}');
      lines.push(...ns, `pub fn ${fnName}(v: &CanonDecimal) -> DecodeResult<()> { ${atFnName}(v, "$") }`, '');
    } else if (u.kind === 'record' && u.where !== undefined) {
      const lowerCtx: LowerContext = {
        area: ctx.area,
        program: ctx.program,
        vars: new Map(),
        selfType: u,
        pureCache: new WeakMap(),
      };
      const irWhere = lowerExpr(u.where, lowerCtx, { kind: 'bool' });
      const predExpr = emitRustExpr(irWhere, ctx);
      lines.push(...ns, `fn ${atFnName}(v: &${rsName}, path: &str) -> DecodeResult<()> {`);
      for (const [fname, ftype] of u.fields) {
        const rustF = rsSnakeName(fname);
        const nested = emitNestedWfCheck(`&v.${rustF}`, ftype, `&format!("{path}.${fname}")`, wfKeys, ctx);
        if (nested !== null) lines.push(`    ${nested}`);
      }
      lines.push('    let self_ = v.clone();');
      lines.push(`    if !(${predExpr}) { return Err(DecodeError::new(path, "where_failed", ${rsStrLit(`where predicate failed on ${td.origName}`)})); }`);
      lines.push('    Ok(())', '}');
      lines.push(...ns, `pub fn ${fnName}(v: &${rsName}) -> DecodeResult<()> { ${atFnName}(v, "$") }`, '');
    }
  }
}
