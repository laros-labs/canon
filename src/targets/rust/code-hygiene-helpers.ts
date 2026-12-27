/**
 * Cohesive helper routines for Rust Semantic Code Hygiene (`W534`–`W537`).
 * Kept separate from `code-hygiene.ts` to keep every file well below 600 lines.
 */

import { matchesOwnedPathPattern, toPosixPath } from '../../core/paths.ts';
import { clauseMatchesTarget, type TargetAnalysisContext } from '../../core/target.ts';
import { collectRustItemsRecursive, flattenUseTree, isTestRustFile, type ParsedRustFile } from './boundaries-helpers.ts';
import { findMatchingDelim } from './rs-ast/parser-common.ts';
import type { RsFnDecl, RsToken } from './rs-ast/index.ts';

export const RUST_STD_SERDE_BUILTINS = new Set(['String', 'Vec', 'Option', 'Result', 'HashMap', 'BTreeMap', 'HashSet', 'BTreeSet', 'Value']);

const STRIP_KINDS = new Set(['comment', 'doc_outer', 'doc_inner', 'eof']);

export function isTopLevelImplies(expr: unknown): boolean {
  let cur = expr as Record<string, unknown> | null | undefined;
  while (cur && typeof cur === 'object') {
    if (cur.kind === 'paren' && cur.inner) {
      cur = cur.inner as Record<string, unknown>;
      continue;
    }
    if (cur.kind === 'labeled' && cur.expr) {
      cur = cur.expr as Record<string, unknown>;
      continue;
    }
    if (cur.kind === 'quantified' && cur.body) {
      cur = cur.body as Record<string, unknown>;
      continue;
    }
    return cur.kind === 'binary' && cur.op === 'implies';
  }
  return false;
}

function isEqualityOrDirectExhaustiveLaw(expr: unknown): boolean {
  let cur = expr as Record<string, unknown> | null | undefined;
  while (cur && typeof cur === 'object') {
    if (cur.kind === 'paren' && cur.inner) { cur = cur.inner as Record<string, unknown>; continue; }
    if (cur.kind === 'labeled' && cur.expr) { cur = cur.expr as Record<string, unknown>; continue; }
    if (cur.kind === 'quantified' && cur.body) { cur = cur.body as Record<string, unknown>; continue; }
    return cur.kind === 'binary' ? cur.op === '==' : cur.kind === 'match' || cur.kind === 'if';
  }
  return false;
}

function astReferencesName(node: unknown, target: string, seen = new Set<object>()): boolean {
  if (node === null || typeof node !== 'object') return false;
  if (seen.has(node as object)) return false;
  seen.add(node as object);
  const rec = node as Record<string, unknown>;
  if (rec.kind === 'ref' && rec.name && typeof rec.name === 'object') {
    const segs = (rec.name as { segments?: { name?: string }[] }).segments;
    if (Array.isArray(segs) && segs.length === 1 && segs[0]?.name === target) return true;
  }
  if (Array.isArray(node)) {
    for (const el of node) if (astReferencesName(el, target, seen)) return true;
    return false;
  }
  for (const [k, v] of Object.entries(rec)) {
    if (k === 'span') continue;
    if (astReferencesName(v, target, seen)) return true;
  }
  return false;
}

function resolveRelCandidates(specFile: string, mod: string): string[] {
  const cleanMod = toPosixPath(mod);
  if (cleanMod.startsWith('crate::')) {
    const rel = cleanMod.slice('crate::'.length).split('::').filter(Boolean).join('/');
    return [`src/${rel}.rs`, `src/${rel}/mod.rs`, `src/${rel}`];
  }
  if (cleanMod.startsWith('/')) return [cleanMod, `${cleanMod}.rs`, `${cleanMod}/mod.rs`];
  const baseDir = toPosixPath(specFile).split('/').slice(0, -1);
  for (const seg of cleanMod.split('/')) {
    if (seg === '.' || seg === '') continue;
    if (seg === '..') baseDir.pop();
    else baseDir.push(seg);
  }
  const joined = baseDir.join('/');
  return joined.endsWith('.rs') ? [joined] : [joined, `${joined}.rs`, `${joined}/mod.rs`];
}

function toSnakeCase(name: string): string {
  return name.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase();
}

export interface DomainAndBoundInfo {
  readonly domainTypeNames: Set<string>;
  readonly boundFnNames: Set<string>;
  readonly boundExhaustiveFns: Set<string>;
  readonly bindsAdapterFilePaths: Set<string>;
  readonly bindsFnFilePaths: Set<string>;
  readonly bindsFnExportsByFile: Map<string, Set<string>>;
  readonly generatedRuleNames: Set<string>;
  readonly areaOracleModules: Set<string>;
  readonly areaCanonModules: Set<string>;
}

export function collectDomainAndBoundInfo(ctx: TargetAnalysisContext): DomainAndBoundInfo {
  const domainTypeNames = new Set<string>();
  const boundFnNames = new Set<string>();
  const boundExhaustiveFns = new Set<string>();
  const bindsAdapterFilePaths = new Set<string>();
  const bindsFnFilePaths = new Set<string>();
  const bindsFnExportsByFile = new Map<string, Set<string>>();
  const generatedRuleNames = new Set<string>();
  const areaOracleModules = new Set<string>();
  const areaCanonModules = new Set<string>();

  for (const area of ctx.program.areaOrder) {
    areaOracleModules.add(`${area.areaName}_oracle`);
    areaOracleModules.add(`${area.areaName}_oracle_canon`);
    areaOracleModules.add(`${area.areaName}_oracle_gen`);
    areaCanonModules.add(`${area.areaName}_canon`);
    areaCanonModules.add(`${area.areaName}_rules`);
    areaCanonModules.add(`${area.areaName}_rules_canon`);
    for (const [tName] of area.types) domainTypeNames.add(tName);
    const specs = area.fragments.length > 0 ? area.fragments.map(f => ({ file: f.file, ast: f.ast })) : [{ file: area.file, ast: area.spec }];
    for (const s of specs) {
      for (const d of s.ast.decls) {
        if (d.kind === 'RuleDecl') {
          generatedRuleNames.add(d.name.name);
          generatedRuleNames.add(`fn_${d.name.name}`);
          generatedRuleNames.add(toSnakeCase(d.name.name));
          generatedRuleNames.add(`fn_${toSnakeCase(d.name.name)}`);
        }
      }
    }
    const exhaustivePureLaws = specs.flatMap(s =>
      s.ast.decls.filter(
        d => d.kind === 'LawDecl' && d.mode === 'pure' && d.where === undefined && !isTopLevelImplies(d.body) && isEqualityOrDirectExhaustiveLaw(d.body),
      ),
    );
    for (const s of specs) {
      for (const c of s.ast.area.clauses) {
        if (c.kind !== 'binds_fn' && c.kind !== 'binds_adapter') continue;
        if (!clauseMatchesTarget(c.forTarget?.name, 'rust')) continue;
        const cands = resolveRelCandidates(s.file, c.endpoint.module.value);
        if (c.kind === 'binds_adapter') {
          for (const resolved of cands) bindsAdapterFilePaths.add(resolved);
          continue;
        }
        const bindName = c.name.name;
        const targetName = c.endpoint.exportName.name;
        const snake = toSnakeCase(targetName);
        boundFnNames.add(targetName);
        boundFnNames.add(snake);
        for (const resolved of cands) {
          bindsFnFilePaths.add(resolved);
          const expSet = bindsFnExportsByFile.get(resolved) ?? new Set<string>();
          expSet.add(targetName);
          expSet.add(snake);
          bindsFnExportsByFile.set(resolved, expSet);
        }
        if (exhaustivePureLaws.some(law => law.kind === 'LawDecl' && astReferencesName(law.body, bindName))) {
          boundExhaustiveFns.add(targetName);
          boundExhaustiveFns.add(snake);
        }
      }
    }
  }
  return {
    domainTypeNames,
    boundFnNames,
    boundExhaustiveFns,
    bindsAdapterFilePaths,
    bindsFnFilePaths,
    bindsFnExportsByFile,
    generatedRuleNames,
    areaOracleModules,
    areaCanonModules,
  };
}

export function collectOwnedPatterns(ctx: TargetAnalysisContext): string[] {
  const patterns: string[] = [];
  for (const area of ctx.program.areaOrder) {
    if ((area.origin ?? 'area_local') !== 'area_local') continue;
    const specs = area.fragments.length > 0 ? area.fragments.map(f => f.ast) : [area.spec];
    for (const ast of specs) {
      for (const c of ast.area.clauses) {
        if (c.kind !== 'owns_code') continue;
        for (const p of c.paths) {
          const clean = toPosixPath(p.value).replace(/\/+$/, '');
          if (clean.length > 0) patterns.push(clean);
        }
      }
    }
  }
  return patterns;
}

export function isOwnedProdFile(filePath: string, ownedPatterns: readonly string[]): boolean {
  if (ownedPatterns.length === 0) return false;
  const norm = toPosixPath(filePath);
  return ownedPatterns.some(p => matchesOwnedPathPattern(norm, p));
}

export function findReferencedDomainTypes(fn: RsFnDecl, domainTypeNames: ReadonlySet<string>): string[] {
  const found = new Set<string>();
  const sig = `${fn.params.map(p => p.typeText ?? '').join(' ')} ${fn.returnType ?? ''}`;
  for (const dt of domainTypeNames) {
    if (new RegExp(`\\b${dt.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`).test(sig)) found.add(dt);
  }
  for (const tok of fn.bodyTokens) {
    if ((tok.kind === 'ident' || tok.kind === 'raw_ident') && domainTypeNames.has(tok.value)) {
      found.add(tok.value);
    }
  }
  return [...found];
}

export function hasSwallowedErrOrHollowHook(tokens: readonly RsToken[]): boolean {
  const joined = tokens.filter(t => !STRIP_KINDS.has(t.kind)).map(t => t.value).join(' ');
  if (/Err\s*\(\s*_\s*\)\s*=>\s*Ok\s*\(\s*\(\s*\)\s*\)/.test(joined)) return true;
  if (/Err\s*\(\s*_\s*\)\s*=>\s*\{\s*\}/.test(joined)) return true;
  if (/\blet\s+_\s*=\s*(?:driver|state|args|ctx)\s*;/.test(joined)) return true;
  return false;
}

export function classifyRustUseImport(
  fullPath: string,
  name: string | undefined,
  areaOracleModules: ReadonlySet<string>,
  areaCanonModules: ReadonlySet<string>,
): { readonly isOracle: boolean; readonly isRules: boolean } {
  const segs = fullPath.split('::').filter(Boolean);
  const hasOracleSeg = segs.some(s => areaOracleModules.has(s) || s === 'canon_oracle' || s.endsWith('_oracle_canon') || s.endsWith('_oracle_gen'));
  const isOracle =
    fullPath.includes('.oracle.canon') ||
    hasOracleSeg ||
    (name !== undefined && /^(?:step|can_run)_.*_action$/.test(name));
  const hasRulesSeg = segs.some(s => areaCanonModules.has(s) || s === 'canon_rules' || s.endsWith('_canon') || s.endsWith('_rules_canon'));
  const isRules =
    fullPath.includes('.canon') ||
    hasRulesSeg ||
    (name !== undefined && name.startsWith('fn_'));
  return { isOracle, isRules };
}

export function isDirectRulePassthrough(tokens: readonly RsToken[], generatedRuleNames: ReadonlySet<string>): string | undefined {
  const clean = tokens.filter(t => !STRIP_KINDS.has(t.kind));
  let cur = clean;
  while (cur.length > 0 && cur[cur.length - 1]!.value === ';') cur = cur.slice(0, -1);
  if (cur[0]?.kind === 'keyword' && cur[0]?.value === 'return') cur = cur.slice(1);
  if (cur.length < 3) return undefined;
  let callStart = 0;
  let fnName = cur[0]!.value;
  if (cur[1]?.value === '::') {
    let idx = 0;
    while (idx + 2 < cur.length && cur[idx + 1]?.value === '::') idx += 2;
    callStart = idx;
    fnName = cur[idx]!.value;
  }
  if (cur[callStart + 1]?.value !== '(') return undefined;
  const close = findMatchingDelim(cur, callStart + 1, '(', ')');
  if (close !== cur.length - 1) return undefined;
  if (!generatedRuleNames.has(fnName) && !fnName.startsWith('fn_')) return undefined;
  return fnName;
}

function findDomainInTypeSlice(tokens: readonly RsToken[], domainTypeNames: ReadonlySet<string>): string | undefined {
  for (const t of tokens) {
    if ((t.kind === 'ident' || t.kind === 'raw_ident') && !RUST_STD_SERDE_BUILTINS.has(t.value) && domainTypeNames.has(t.value)) {
      return t.value;
    }
  }
  return undefined;
}

export function findSerdeDomainBypass(
  tokens: readonly RsToken[],
  domainTypeNames: ReadonlySet<string>,
  hasSerdeJsonImport = false,
): string | undefined {
  const isSerdeFn = (v: string) => v === 'from_str' || v === 'from_value' || v === 'from_slice';
  for (let i = 0; i < tokens.length - 2; i++) {
    const t = tokens[i]!;
    // serde_json::from_str::<T>(...) or imported from_str::<T>(...)
    const isQual = t.value === 'serde_json' && tokens[i + 1]?.value === '::' && isSerdeFn(tokens[i + 2]?.value ?? '');
    const isUnqual = hasSerdeJsonImport && isSerdeFn(t.value) && tokens[i - 1]?.value !== '.' && tokens[i - 1]?.value !== '::';
    if (isQual || isUnqual) {
      const fnIdx = isQual ? i + 2 : i;
      if (tokens[fnIdx + 1]?.value === '::' && tokens[fnIdx + 2]?.value === '<') {
        let depth = 1;
        for (let j = fnIdx + 3; j < Math.min(tokens.length, fnIdx + 24) && depth > 0; j++) {
          const tv = tokens[j]!.value;
          if (tv === '<') { depth++; continue; }
          if (tv === '>') { depth--; continue; }
          if (!RUST_STD_SERDE_BUILTINS.has(tv) && domainTypeNames.has(tv)) return tv;
        }
      }
    }
    // let x: Domain = serde_json::from_str(...) (or imported serde_json::from_str)
    if (t.value === 'let') {
      let colon = -1;
      let eq = -1;
      for (let j = i + 1; j < Math.min(tokens.length, i + 24); j++) {
        if (tokens[j]!.value === ':' && colon < 0) colon = j;
        if (tokens[j]!.value === '=') { eq = j; break; }
        if (tokens[j]!.value === ';') break;
      }
      if (colon > i && eq > colon) {
        const rhs = tokens.slice(eq + 1, Math.min(tokens.length, eq + 12)).map(x => x.value).join('');
        const isSerdeRhs = /serde_json::(?:from_str|from_value|from_slice)\s*(?:::<[^>]*>)?\s*\(/.test(rhs) ||
          (hasSerdeJsonImport && !rhs.includes('::') && /\b(?:from_str|from_value|from_slice)\s*(?:::<[^>]*>)?\s*\(/.test(rhs));
        if (isSerdeRhs) {
          const dt = findDomainInTypeSlice(tokens.slice(colon + 1, eq), domainTypeNames);
          if (dt) return dt;
        }
      }
    }
  }
  return undefined;
}

export function isTestFn(fn: RsFnDecl, inCfgTest: boolean): boolean {
  return fn.attrs.some(a => a.name === 'test' || a.name.endsWith('::test')) || (inCfgTest && fn.name.startsWith('test_'));
}

export function hasShouldPanicAttr(fn: RsFnDecl): boolean {
  return fn.attrs.some(a => a.name === 'should_panic' || a.name.endsWith('::should_panic'));
}

export function countTestAssertionsWithHelpers(
  tokens: readonly RsToken[],
  localFns: ReadonlyMap<string, RsFnDecl>,
  depth = 0,
  seen = new Set<string>(),
): { readonly total: number; readonly onlyTrivial: boolean } {
  let total = 0;
  let nonTrivial = 0;
  for (let i = 0; i < tokens.length - 1; i++) {
    const t = tokens[i]!;
    const isAssertMacro =
      t.value === 'assert' ||
      t.value === 'assert_eq' ||
      t.value === 'assert_ne' ||
      t.value === 'assert_matches' ||
      t.value === 'prop_assert' ||
      t.value === 'prop_assert_eq' ||
      t.value === 'prop_assert_ne';
    if (isAssertMacro && tokens[i + 1]?.value === '!') {
      total++;
      if (tokens[i + 2]?.value === '(') {
        const close = findMatchingDelim(tokens, i + 2, '(', ')');
        if (close > i + 2) {
          const args = splitTopLevelArgs(tokens.slice(i + 3, close));
          if (t.value === 'assert' && args[0]?.length === 1 && args[0][0]!.value === 'true') continue;
          if (t.value === 'assert_eq' && args.length >= 2 && args[0]?.length === 1 && args[1]?.length === 1 &&
              ((args[0][0]!.value === 'true' && args[1][0]!.value === 'true') || (args[0][0]!.value === 'false' && args[1][0]!.value === 'false'))) {
            continue;
          }
        }
      }
      nonTrivial++;
    }
  }
  if (depth < 2) {
    for (let i = 0; i < tokens.length; i++) {
      const t = tokens[i]!;
      if (t.kind !== 'ident' && t.kind !== 'raw_ident') continue;
      if (tokens[i - 1]?.value === '.') continue;
      if (tokens[i + 1]?.value !== '(' && tokens[i + 1]?.value !== '::') continue;
      if (seen.has(t.value)) continue;
      const helper = localFns.get(t.value);
      if (!helper) continue;
      seen.add(t.value);
      const sub = countTestAssertionsWithHelpers(helper.bodyTokens, localFns, depth + 1, seen);
      total += sub.total;
      if (sub.total > 0 && !sub.onlyTrivial) nonTrivial += sub.total;
    }
  }
  return { total, onlyTrivial: total > 0 && nonTrivial === 0 };
}

export function countTopLevelStatements(tokens: readonly RsToken[]): number {
  let brace = 0;
  let paren = 0;
  let bracket = 0;
  let semis = 0;
  let hasTrailing = false;
  for (const t of tokens) {
    if (STRIP_KINDS.has(t.kind)) continue;
    const v = t.value;
    if (v === '{') brace++;
    else if (v === '}') brace = Math.max(0, brace - 1);
    else if (v === '(') paren++;
    else if (v === ')') paren = Math.max(0, paren - 1);
    else if (v === '[') bracket++;
    else if (v === ']') bracket = Math.max(0, bracket - 1);
    else if (brace === 0 && paren === 0 && bracket === 0) {
      if (v === ';') { semis++; hasTrailing = false; } else { hasTrailing = true; }
    }
  }
  return semis + (hasTrailing ? 1 : 0);
}

function isConstArgTokens(tokens: readonly RsToken[]): boolean {
  const cur = tokens.filter(t => !STRIP_KINDS.has(t.kind));
  if (cur.length === 0) return false;
  if (cur[0]!.value === '&' || cur[0]!.value === '-') return isConstArgTokens(cur.slice(1));
  if (cur.length === 1) {
    const t = cur[0]!;
    return t.kind === 'number' || t.kind === 'string' || t.kind === 'raw_string' || t.kind === 'char' || t.value === 'true' || t.value === 'false' || t.value === 'None';
  }
  if (cur.every((t, idx) => (idx % 2 === 1 ? t.value === '::' : t.kind === 'ident' || t.kind === 'raw_ident'))) return true;
  if (cur[0]!.value === 'Some' && cur[1]?.value === '(' && findMatchingDelim(cur, 1, '(', ')') === cur.length - 1) {
    return isConstArgTokens(cur.slice(2, -1));
  }
  return false;
}

function splitTopLevelArgs(tokens: readonly RsToken[]): RsToken[][] {
  if (tokens.length === 0) return [];
  const out: RsToken[][] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < tokens.length; i++) {
    const v = tokens[i]!.value;
    if (v === '(' || v === '[' || v === '{') depth++;
    else if (v === ')' || v === ']' || v === '}') depth--;
    else if (depth === 0 && v === ',') { out.push(tokens.slice(start, i)); start = i + 1; }
  }
  out.push(tokens.slice(start));
  return out.filter(p => p.length > 0);
}

export function findConstBoundFnRecitations(tokens: readonly RsToken[], boundExhaustiveFns: ReadonlySet<string>): {
  readonly allCallsConst: string[];
  readonly assertionLevelCalls: string[];
} {
  const clean = tokens.filter(t => !STRIP_KINDS.has(t.kind));
  const constBound = new Set<string>();
  const nonConstBound = new Set<string>();
  let hasNonBoundCall = false;
  const STD_CALLS = new Set(['Some', 'Ok', 'Err', 'Box', 'Vec', 'String', 'Arc', 'Rc', 'Decimal']);
  const assertionLevelCalls = new Set<string>();
  for (let i = 0; i < clean.length; i++) {
    const t = clean[i]!;
    if ((t.kind === 'ident' || t.kind === 'raw_ident') && clean[i - 1]?.value !== '.' && clean[i + 1]?.value === '(') {
      if (boundExhaustiveFns.has(t.value)) {
        const close = findMatchingDelim(clean, i + 1, '(', ')');
        if (close > i + 1) {
          const args = splitTopLevelArgs(clean.slice(i + 2, close));
          if (args.length > 0 && args.every(isConstArgTokens)) constBound.add(t.value);
          else nonConstBound.add(t.value);
        }
      } else if (!STD_CALLS.has(t.value)) {
        hasNonBoundCall = true;
      }
    }
    if ((t.value === 'assert_eq' || t.value === 'assert') && clean[i + 1]?.value === '!' && clean[i + 2]?.value === '(') {
      const close = findMatchingDelim(clean, i + 2, '(', ')');
      if (close <= i + 2) continue;
      const parts = splitTopLevelArgs(clean.slice(i + 3, close));
      if (t.value === 'assert_eq' && parts.length >= 2) {
        const [l, r] = [parts[0]!, parts[1]!];
        if (l.length >= 3 && boundExhaustiveFns.has(l[0]!.value) && l[1]?.value === '(' && isConstArgTokens(r)) {
          const lc = findMatchingDelim(l, 1, '(', ')');
          if (lc === l.length - 1 && splitTopLevelArgs(l.slice(2, lc)).every(isConstArgTokens)) assertionLevelCalls.add(l[0]!.value);
        }
        if (r.length >= 3 && boundExhaustiveFns.has(r[0]!.value) && r[1]?.value === '(' && isConstArgTokens(l)) {
          const rc = findMatchingDelim(r, 1, '(', ')');
          if (rc === r.length - 1 && splitTopLevelArgs(r.slice(2, rc)).every(isConstArgTokens)) assertionLevelCalls.add(r[0]!.value);
        }
      } else if (t.value === 'assert' && parts.length === 1) {
        const p = parts[0]!;
        if (p.length >= 3 && boundExhaustiveFns.has(p[0]!.value) && p[1]?.value === '(') {
          const pc = findMatchingDelim(p, 1, '(', ')');
          if (pc === p.length - 1 && splitTopLevelArgs(p.slice(2, pc)).every(isConstArgTokens)) assertionLevelCalls.add(p[0]!.value);
        }
      }
    }
  }
  const allCallsConst = nonConstBound.size > 0 || hasNonBoundCall ? [] : [...constBound];
  return { allCallsConst, assertionLevelCalls: [...assertionLevelCalls] };
}

export function buildTestSkeletonWithCallees(tokens: readonly RsToken[]): readonly string[] {
  const out: string[] = [];
  const clean = tokens.filter(t => !STRIP_KINDS.has(t.kind));
  for (let i = 0; i < clean.length; i++) {
    const t = clean[i]!;
    if (t.kind === 'ident' || t.kind === 'raw_ident') {
      if (clean[i + 1]?.value === '!') out.push(`MACRO:${t.value}`);
      else if (clean[i + 1]?.value === '(') out.push(`CALL:${t.value}`);
      else out.push('ID');
    } else if (t.kind === 'number') out.push('NUM');
    else if (t.kind === 'string' || t.kind === 'raw_string') out.push('STR');
    else if (t.kind === 'char') out.push('CHAR');
    else out.push(t.value);
  }
  return out;
}

export function computeLivePubExports(
  parsed: readonly ParsedRustFile[],
  genDirs: readonly string[],
  lockMap: ReadonlyMap<string, string> | null,
  isGeneratedExempt: (path: string, content: string, genDirs: readonly string[], lockMap: ReadonlyMap<string, string> | null) => boolean,
  testPatterns: readonly string[],
): Set<string> {
  const byPath = new Set<string>();
  const modMeta = new Map<string, { reexports: Map<string, string[]>; globs: string[]; pubMods: string[] }>();
  const roots: string[] = [];
  for (const file of parsed) {
    if (isGeneratedExempt(file.path, file.content, genDirs, lockMap) || isTestRustFile(file.path, testPatterns)) continue;
    const norm = toPosixPath(file.path);
    byPath.add(norm);
    if (norm === 'src/lib.rs' || norm === 'src/main.rs' || norm.endsWith('/src/lib.rs') || norm.endsWith('/src/main.rs')) roots.push(norm);
    const reexports = new Map<string, string[]>();
    const globs: string[] = [];
    const pubMods: string[] = [];
    for (const { item, inCfgTest } of collectRustItemsRecursive(file.ast.items)) {
      if (inCfgTest) continue;
      if (item.kind === 'use' && item.vis.kind === 'pub') {
        for (const u of flattenUseTree(item.tree, item.leadingColon)) {
          if (u.isGlob) globs.push(u.fullPath);
          else if (u.name) {
            const list = reexports.get(u.name) ?? [];
            list.push(u.fullPath);
            reexports.set(u.name, list);
          }
        }
      } else if (item.kind === 'mod' && item.vis.kind === 'pub' && !item.isInline) {
        pubMods.push(item.name);
      }
    }
    modMeta.set(norm, { reexports, globs, pubMods });
  }
  const resolveModFile = (fromFile: string, modPath: string, dropLeaf: boolean): string | undefined => {
    const segs = modPath.replace(/^crate::/, '').replace(/^self::/, '').replace(/::\*$/, '').split('::').filter(Boolean);
    const targetSegs = dropLeaf && segs.length > 1 ? segs.slice(0, -1) : segs;
    if (targetSegs.length === 0) return undefined;
    const srcIdx = fromFile.indexOf('src/');
    const srcBase = srcIdx >= 0 ? fromFile.slice(0, srcIdx + 4) : 'src/';
    const dir = fromFile.split('/').slice(0, -1).join('/');
    for (const base of [srcBase, dir ? `${dir}/` : '']) {
      for (const cand of [`${base}${targetSegs.join('/')}.rs`, `${base}${targetSegs.join('/')}/mod.rs`]) {
        if (byPath.has(cand)) return cand;
      }
    }
    return undefined;
  };
  const live = new Set<string>();
  const visitedSym = new Set<string>();
  const visitedGlobMod = new Set<string>();
  const symQueue: { file: string; sym: string }[] = [];
  const modQueue: string[] = [...roots];
  while (modQueue.length > 0 || symQueue.length > 0) {
    while (modQueue.length > 0) {
      const f = modQueue.shift()!;
      if (visitedGlobMod.has(f)) continue;
      visitedGlobMod.add(f);
      const info = modMeta.get(f);
      if (!info) continue;
      for (const [sym, paths] of info.reexports) {
        live.add(sym);
        for (const p of paths) {
          const next = resolveModFile(f, p, true);
          if (next) symQueue.push({ file: next, sym });
        }
      }
      for (const pm of info.pubMods) {
        const next = resolveModFile(f, pm, false);
        if (next && !visitedGlobMod.has(next)) modQueue.push(next);
      }
      for (const g of info.globs) {
        const next = resolveModFile(f, g, false);
        if (next && !visitedGlobMod.has(next)) {
          modQueue.push(next);
          const mf = parsed.find(pf => toPosixPath(pf.path) === next);
          if (mf) {
            for (const { item, inCfgTest } of collectRustItemsRecursive(mf.ast.items)) {
              if (!inCfgTest && (item.kind === 'fn' || item.kind === 'struct' || item.kind === 'enum') && item.vis.kind === 'pub') live.add(item.name);
            }
          }
        }
      }
    }
    const item = symQueue.shift();
    if (!item) continue;
    const sk = `${item.file}::${item.sym}`;
    if (visitedSym.has(sk)) continue;
    visitedSym.add(sk);
    live.add(item.sym);
    const info = modMeta.get(item.file);
    const paths = info?.reexports.get(item.sym);
    if (paths) {
      for (const p of paths) {
        const next = resolveModFile(item.file, p, true);
        if (next) symQueue.push({ file: next, sym: item.sym });
      }
    }
  }
  return live;
}
