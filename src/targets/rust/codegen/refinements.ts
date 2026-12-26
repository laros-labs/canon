/**
 * Refinement (`wf_*`) validator emitters for constrained aliases, strings
 * (length, alphabet, all 5 `src/core/string-formats.ts` formats), integer ranges,
 * decimals, intervals, `refined_alias` `where` predicates, and record `where` clauses.
 */

import { lowerExpr, type LowerContext } from '../../../core/ir/lower-expr.ts';
import type { OrderedTypeEntry } from '../../../core/ir/name-tables.ts';
import { isValidStringFormat } from '../../../core/string-formats.ts';
import { unwrapType, type SemType } from '../../../core/types.ts';
import { escapeRustIdent, rsCodecStem, rsStrLit, useRuntime, type RsCompileContext } from './context.ts';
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
  if (u.alphabet === 'digits') {
    stmts.push(`if !${strExpr}.bytes().all(|_b| _b.is_ascii_digit()) { return Err(DecodeError::new(${pathExpr}, "invalid_alphabet", ${rsStrLit('expected ASCII digits')})); }`);
  } else if (u.alphabet === 'hex') {
    stmts.push(`if !${strExpr}.bytes().all(|_b| _b.is_ascii_hexdigit()) { return Err(DecodeError::new(${pathExpr}, "invalid_alphabet", ${rsStrLit('expected ASCII hex digits')})); }`);
  } else if (u.alphabet === 'ascii_printable') {
    stmts.push(`if !${strExpr}.bytes().all(|_b| (0x20..=0x7e).contains(&_b)) { return Err(DecodeError::new(${pathExpr}, "invalid_alphabet", ${rsStrLit('expected ASCII printable characters')})); }`);
  }
  if (u.format !== undefined && isValidStringFormat(u.format)) {
    if (u.format === 'email') {
      stmts.push(
        `{ let _ok = match ${strExpr}.split_once('@') { Some((_l, _r)) if !_l.is_empty() && !_r.is_empty() && !_r.contains('@') && _l.bytes().all(|_b| _b.is_ascii_alphanumeric() || b"._%+-".contains(&_b)) && _r.bytes().all(|_b| _b.is_ascii_alphanumeric() || b".-".contains(&_b)) => match _r.rsplit_once('.') { Some((_h, _t)) => !_h.is_empty() && _t.len() >= 2 && _t.bytes().all(|_b| _b.is_ascii_alphabetic()), None => false }, _ => false }; if !_ok { return Err(DecodeError::new(${pathExpr}, "invalid_format", ${rsStrLit('invalid email')})); } }`,
      );
    } else if (u.format === 'uuid') {
      stmts.push(
        `{ let _b = ${strExpr}.as_bytes(); if _b.len() != 36 || _b[8] != b'-' || _b[13] != b'-' || _b[18] != b'-' || _b[23] != b'-' || !_b.iter().enumerate().all(|(_i, _c)| matches!(_i, 8 | 13 | 18 | 23) || _c.is_ascii_hexdigit()) { return Err(DecodeError::new(${pathExpr}, "invalid_format", ${rsStrLit('invalid uuid')})); } }`,
      );
    } else if (u.format === 'iso_date') {
      stmts.push(
        `{ let _b = ${strExpr}.as_bytes(); let _ok = _b.len() == 10 && _b[4] == b'-' && _b[7] == b'-' && _b.iter().enumerate().all(|(_i, _c)| matches!(_i, 4 | 7) || _c.is_ascii_digit()) && { let _y: i64 = ${strExpr}[0..4].parse().unwrap_or(0); let _m: u32 = ${strExpr}[5..7].parse().unwrap_or(0); let _d: u32 = ${strExpr}[8..10].parse().unwrap_or(0); let _leap = (_y % 4 == 0 && _y % 100 != 0) || _y % 400 == 0; let _dim = match _m { 1 | 3 | 5 | 7 | 8 | 10 | 12 => 31, 4 | 6 | 9 | 11 => 30, 2 => if _leap { 29 } else { 28 }, _ => 0 }; _m >= 1 && _m <= 12 && _d >= 1 && _d <= _dim }; if !_ok { return Err(DecodeError::new(${pathExpr}, "invalid_format", ${rsStrLit('invalid iso_date')})); } }`,
      );
    } else if (u.format === 'slug') {
      stmts.push(
        `{ let _ok = !${strExpr}.is_empty() && ${strExpr}.split('-').all(|_seg| !_seg.is_empty() && _seg.bytes().all(|_b| _b.is_ascii_lowercase() || _b.is_ascii_digit())); if !_ok { return Err(DecodeError::new(${pathExpr}, "invalid_format", ${rsStrLit('invalid slug')})); } }`,
      );
    } else if (u.format === 'iana_timezone') {
      stmts.push(
        `{ let _b = ${strExpr}.as_bytes(); let _shape = !_b.is_empty() && (_b[0].is_ascii_alphabetic() || _b[0] == b'_') && _b.iter().all(|_c| _c.is_ascii_alphanumeric() || b"_+-/".contains(_c)); let _ok = _shape && (matches!(${strExpr}, "UTC" | "GMT" | "Etc/UTC" | "Etc/GMT") || std::path::Path::new("/usr/share/zoneinfo").join(${strExpr}).is_file()); if !_ok { return Err(DecodeError::new(${pathExpr}, "invalid_format", ${rsStrLit('invalid iana_timezone')})); } }`,
      );
    }
  }
  return stmts;
}

/** Emits `wf_<type_name>(v: &T) -> DecodeResult<()>` validators for types with refinements or `where` clauses. */
export function emitRustRefinementValidators(
  lines: string[],
  orderedTypes: readonly OrderedTypeEntry[],
  ctx: RsCompileContext,
  skipTypeKeys?: ReadonlySet<string>,
): void {
  useRuntime(ctx, 'DecodeError', 'DecodeResult');
  for (const td of orderedTypes) {
    if (skipTypeKeys?.has(td.key)) continue;
    if (!typeHasRustWfValidator(td)) continue;
    const fnName = `wf_${rsCodecStem(ctx, td.areaName, td.origName)}`;
    const rsName = ctx.rsNameByKey.get(td.key) ?? escapeRustIdent(td.tsName);

    if (td.semType.kind === 'refined_alias') {
      const baseU = unwrapType(td.semType.base);
      const valTy = rsType(td.semType.base, ctx, td.key);
      lines.push(`pub fn ${fnName}(v: &${valTy}) -> DecodeResult<()> {`);
      if (baseU.kind === 'refined' && baseU.base === 'int') {
        if (Number.isFinite(baseU.min)) {
          lines.push(`    if *v < ${baseU.min}${ctx.intType} { return Err(DecodeError::new("$", "range_min", format!("value {v} < min ${baseU.min}"))); }`);
        }
        if (Number.isFinite(baseU.max)) {
          lines.push(`    if *v > ${baseU.max}${ctx.intType} { return Err(DecodeError::new("$", "range_max", format!("value {v} > max ${baseU.max}"))); }`);
        }
      } else if (baseU.kind === 'refined' && baseU.base === 'string') {
        for (const stmt of buildRustStringRefinementChecks(baseU, 'v.as_str()', '"$"')) {
          lines.push(`    ${stmt}`);
        }
      } else if (baseU.kind === 'interval') {
        lines.push('    if v.lo > v.hi { return Err(DecodeError::new("$", "invalid_interval", "interval requires lo <= hi")); }');
      } else if (baseU.kind === 'decimal') {
        useRuntime(ctx, 'CanonDecimal');
        lines.push(`    v.checked_precision(${baseU.precision}u8, ${baseU.scale}u8).map(|_| ()).map_err(|e| DecodeError::new("$", e.code, format!(${rsStrLit(`invalid ${td.origName}: {}`)}, e.message)))?;`);
      } else if (td.semType.base.kind === 'refined_alias') {
        const baseStem = rsCodecStem(ctx, td.semType.base.area, td.semType.base.name);
        if (ctx.rsNameByKey.has(`${td.semType.base.area}::${td.semType.base.name}`)) {
          lines.push(`    wf_${baseStem}(v)?;`);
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
      lines.push(`    if !(${predExpr}) { return Err(DecodeError::new("$", "where_failed", ${rsStrLit(`where predicate failed on ${td.origName}`)})); }`);
      lines.push('    Ok(())', '}', '');
      continue;
    }

    const u = unwrapType(td.semType);
    if (u.kind === 'refined' && u.base === 'int') {
      lines.push(`pub fn ${fnName}(v: &${rsName}) -> DecodeResult<()> {`);
      if (Number.isFinite(u.min)) {
        lines.push(`    if *v < ${u.min}${ctx.intType} { return Err(DecodeError::new("$", "range_min", format!("value {v} < min ${u.min}"))); }`);
      }
      if (Number.isFinite(u.max)) {
        lines.push(`    if *v > ${u.max}${ctx.intType} { return Err(DecodeError::new("$", "range_max", format!("value {v} > max ${u.max}"))); }`);
      }
      lines.push('    Ok(())', '}', '');
    } else if (u.kind === 'refined' && u.base === 'string') {
      lines.push(`pub fn ${fnName}(v: &str) -> DecodeResult<()> {`);
      for (const stmt of buildRustStringRefinementChecks(u, 'v', '"$"')) {
        lines.push(`    ${stmt}`);
      }
      lines.push('    Ok(())', '}', '');
    } else if (u.kind === 'interval') {
      const ty = rsType(td.semType, ctx, td.key);
      lines.push(`pub fn ${fnName}(v: &${ty}) -> DecodeResult<()> {`);
      lines.push('    if v.lo > v.hi { return Err(DecodeError::new("$", "invalid_interval", "interval requires lo <= hi")); }');
      lines.push('    Ok(())', '}', '');
    } else if (u.kind === 'decimal') {
      useRuntime(ctx, 'CanonDecimal');
      lines.push(`pub fn ${fnName}(v: &CanonDecimal) -> DecodeResult<()> {`);
      lines.push(`    v.checked_precision(${u.precision}u8, ${u.scale}u8).map(|_| ()).map_err(|e| DecodeError::new("$", e.code, format!(${rsStrLit(`invalid ${td.origName}: {}`)}, e.message)))`);
      lines.push('}', '');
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
      lines.push(`pub fn ${fnName}(v: &${rsName}) -> DecodeResult<()> {`);
      lines.push('    let self_ = v.clone();');
      lines.push(`    if !(${predExpr}) { return Err(DecodeError::new("$", "where_failed", ${rsStrLit(`where predicate failed on ${td.origName}`)})); }`);
      lines.push('    Ok(())', '}', '');
    }
  }
}
