/**
 * Rust thin-adapter honesty lints (`W421` and `W422`) delegating classification
 * to pure Core `evaluateAdapterConstantParams` and `evaluateAdapterActionComplexity`.
 */

import {
  runTargetAdapterLints,
  type AdapterActionHookMetrics,
  type AdapterHelperCallSite,
  type AdapterHelperParamDef,
  type AdapterHelperSummary,
} from '../../core/index.ts';
import { toPosixPath } from '../../core/paths.ts';
import type { Diagnostic } from '../../core/diagnostics.ts';
import type { TargetAnalysisContext } from '../../core/target.ts';
import { collectRustItemsRecursive, isGeneratedExempt, type ParsedRustFile } from './boundaries-helpers.ts';
import type { RsFnDecl, RsToken } from './rs-ast/index.ts';

const ADAPTER_HOOK_NAMES = new Set(['init', 'hydrate', 'query', 'project']);

function rsDeclLine(content: string, startLine: number): number {
  const lines = content.split(/\r?\n/);
  let line = Math.max(1, startLine);
  while (line <= lines.length) {
    const t = lines[line - 1]!.trim();
    if (t.startsWith('//')) line += 1;
    else break;
  }
  return line;
}

function classifyRustParamType(typeText: string, enumNames: ReadonlySet<string>): 'boolean' | 'union' | null {
  const clean = typeText.replace(/^&\s*/, '').trim();
  if (clean === 'bool') return 'boolean';
  const leaf = clean.split('::').pop()?.trim() ?? clean;
  if (enumNames.has(leaf)) return 'union';
  return null;
}

function canonicalRustArg(tokens: readonly RsToken[], enumNames: ReadonlySet<string>): string | null {
  const trimmed = tokens.filter(t => t.value !== '');
  if (trimmed.length === 0) return null;
  if (trimmed.length === 1) {
    const t = trimmed[0]!.value;
    if (t === 'true' || t === 'false' || t.startsWith('"') || /^-?\d+$/.test(t)) return t;
    return null;
  }
  if (trimmed.length === 2 && trimmed[0]!.value === '-' && /^\d+$/.test(trimmed[1]!.value)) {
    return `-${trimmed[1]!.value}`;
  }
  // Match `Enum::Variant` or `mod::Enum::Variant` only when `Enum` is a known enum name.
  if (
    trimmed.length >= 3 &&
    trimmed.every((t, i) => (i % 2 === 0 ? /^[A-Za-z_]\w*$/.test(t.value) : t.value === '::')) &&
    enumNames.has(trimmed[trimmed.length - 3]!.value)
  ) {
    return trimmed.map(t => t.value).join('');
  }
  return null;
}

function extractRsFnTrackedParams(fn: RsFnDecl, enumNames: ReadonlySet<string>): readonly AdapterHelperParamDef[] {
  const tracked: AdapterHelperParamDef[] = [];
  let idx = 0;
  for (const p of fn.params) {
    if (p.isSelf) continue;
    const name = p.localNames[0];
    if (name !== undefined && p.typeText !== undefined && p.typeText.length > 0) {
      const kind = classifyRustParamType(p.typeText, enumNames);
      if (kind !== null) tracked.push({ index: idx, name, kind });
    }
    idx += 1;
  }
  return tracked;
}

function splitCallArgs(tokens: readonly RsToken[], openIdx: number): { readonly args: (readonly RsToken[])[]; readonly endIdx: number } {
  const args: RsToken[][] = [];
  let cur: RsToken[] = [];
  let depth = 0;
  let i = openIdx + 1;
  for (; i < tokens.length; i++) {
    const t = tokens[i]!;
    if (t.value === '(' || t.value === '[' || t.value === '{') {
      depth += 1;
      cur.push(t);
    } else if (t.value === ')' || t.value === ']' || t.value === '}') {
      if (depth === 0 && t.value === ')') break;
      depth = Math.max(0, depth - 1);
      cur.push(t);
    } else if (t.value === ',' && depth === 0) {
      args.push(cur);
      cur = [];
    } else {
      cur.push(t);
    }
  }
  if (cur.length > 0) args.push(cur);
  return { args, endIdx: i };
}

function measureRustTokenMetrics(tokens: readonly RsToken[]): { readonly cyclomaticComplexity: number; readonly branchDepth: number } {
  let complexity = 1;
  let maxDepth = 0;
  const depthStack: boolean[] = [];
  let pendingBranch: boolean | null = null;
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]!.value;
    const prev = i > 0 ? tokens[i - 1]!.value : '';
    if (t === 'if' && prev !== 'else') {
      complexity += 1;
      pendingBranch = true;
    } else if (t === 'if' && prev === 'else') {
      complexity += 1;
      pendingBranch = false;
    } else if (t === 'for' || t === 'while' || t === 'loop') {
      complexity += 1;
      pendingBranch = true;
    } else if (t === 'match') {
      pendingBranch = true;
    } else if (t === '&&' || t === '||' || t === '=>') {
      complexity += 1;
    } else if (t === '{') {
      const isBranch = pendingBranch ?? false;
      depthStack.push(isBranch);
      if (isBranch) {
        const d = depthStack.filter(Boolean).length;
        if (d > maxDepth) maxDepth = d;
      }
      pendingBranch = null;
    } else if (t === '}') {
      if (depthStack.length > 0) depthStack.pop();
    }
  }
  return { cyclomaticComplexity: complexity, branchDepth: maxDepth };
}

function scanRustTokensUntil(toks: readonly RsToken[], startIdx: number, stopValue: string): number {
  let depth = 0;
  let i = startIdx;
  while (i < toks.length && !(depth === 0 && toks[i]!.value === stopValue)) {
    const v = toks[i]!.value;
    if (v === '{' || v === '(') depth += 1;
    else if (v === '}' || v === ')') depth = Math.max(0, depth - 1);
    i += 1;
  }
  return i;
}

function extractMatchArmHooks(fn: RsFnDecl, filePath: string): readonly AdapterActionHookMetrics[] | null {
  const toks = fn.bodyTokens;
  const matchIdx = toks.findIndex(t => t.value === 'match');
  if (matchIdx < 0) return null;
  const braceOpen = toks.findIndex((t, i) => i > matchIdx && t.value === '{');
  if (braceOpen < 0) return null;
  const hooks: AdapterActionHookMetrics[] = [];
  let i = braceOpen + 1;
  while (i < toks.length && toks[i]!.value !== '}') {
    const patStart = i;
    i = scanRustTokensUntil(toks, i, '=>');
    if (i >= toks.length) break;
    const patText = toks
      .slice(patStart, i)
      .map(t => t.value)
      .join('')
      .replace(/\{.*/, '')
      .replace(/\(.*/, '');
    const armLine = toks[patStart]!.span.line;
    i += 1; // skip `=>`
    const bodyStart = i;
    if (i < toks.length && toks[i]!.value === '{') {
      let bd = 0;
      while (i < toks.length) {
        if (toks[i]!.value === '{') bd += 1;
        else if (toks[i]!.value === '}') {
          bd -= 1;
          if (bd === 0) {
            i += 1;
            break;
          }
        }
        i += 1;
      }
    } else {
      i = scanRustTokensUntil(toks, i, ',');
    }
    if (toks[i]?.value === ',') i += 1;
    const { cyclomaticComplexity, branchDepth } = measureRustTokenMetrics(toks.slice(bodyStart, i));
    const label = patText.split('::').pop() || 'arm';
    hooks.push({ actionName: `step:${label}`, file: filePath, line: armLine, cyclomaticComplexity, branchDepth });
  }
  return hooks.length > 0 ? hooks : null;
}

/** Runs Rust thin-adapter lints `W421` and `W422` gated under `[hygiene].adapter_honesty`. */
export function analyzeRustAdapterLints(
  ctx: TargetAnalysisContext,
  parsed: readonly ParsedRustFile[],
  genDirs: readonly string[],
  lockMap: ReadonlyMap<string, string> | null,
  diags: Diagnostic[],
): void {
  runTargetAdapterLints({
    ctx,
    targetOrIsPython: 'rust',
    targetLabel: 'Rust',
    pragmaCommentPrefix: '//',
    diags,
    extract: ({ run421, run422, adapterPaths, specEnumNames }) => {
      const enumNames = new Set<string>(specEnumNames);
      const helperCatalog = new Map<
        string,
        { readonly name: string; readonly file: string; readonly params: readonly AdapterHelperParamDef[] }
      >();
      const fileContentsByNorm = new Map<string, string>();
      for (const file of parsed) {
        fileContentsByNorm.set(toPosixPath(file.path), file.content);
        for (const { item } of collectRustItemsRecursive(file.ast.items)) {
          if (item.kind === 'enum') enumNames.add(item.name);
        }
      }
      if (run421) {
        for (const file of parsed) {
          const normFile = toPosixPath(file.path);
          for (const { item, inCfgTest } of collectRustItemsRecursive(file.ast.items)) {
            if (inCfgTest || item.kind !== 'fn' || !item.hasBody) continue;
            const params = extractRsFnTrackedParams(item, enumNames);
            if (params.length > 0 && !helperCatalog.has(item.name)) {
              helperCatalog.set(item.name, { name: item.name, file: normFile, params });
            }
          }
        }
      }
      const helpers: AdapterHelperSummary[] = [];
      const hooks: AdapterActionHookMetrics[] = [];
      for (const file of parsed) {
        if (isGeneratedExempt(file.path, file.content, genDirs, lockMap)) continue;
        const normPath = toPosixPath(file.path);
        if (!adapterPaths.has(normPath) && !normPath.endsWith('_adapter.rs') && !normPath.endsWith('.adapter.rs')) continue;
        if (run421) {
          const localHelpers = new Map<string, { readonly line: number; readonly params: readonly AdapterHelperParamDef[] }>();
          for (const { item, inCfgTest } of collectRustItemsRecursive(file.ast.items)) {
            if (inCfgTest || item.kind !== 'fn' || !item.hasBody) continue;
            const params = extractRsFnTrackedParams(item, enumNames);
            if (params.length > 0) localHelpers.set(item.name, { line: rsDeclLine(file.content, item.span.line), params });
          }
          const callsByHelper = new Map<string, AdapterHelperCallSite[]>();
          const sameDir = normPath.includes('/') ? normPath.slice(0, normPath.lastIndexOf('/')) : '';
          for (const { item, inCfgTest } of collectRustItemsRecursive(file.ast.items)) {
            if (inCfgTest || item.kind !== 'fn' || !item.hasBody) continue;
            const toks = item.bodyTokens;
            for (let i = 0; i < toks.length - 1; i++) {
              const name = toks[i]!.value;
              const prev = i > 0 ? toks[i - 1]!.value : '';
              if (prev === '.' || prev === 'fn') continue;
              if (!/^[a-z_][a-z0-9_]*$/.test(name) || toks[i + 1]!.value !== '(') continue;
              const localDef = localHelpers.get(name);
              const extDef = helperCatalog.get(name);
              const extAllowed =
                extDef !== undefined &&
                ((sameDir.length > 0 && extDef.file.startsWith(`${sameDir}/`)) ||
                  (file.content.includes(name) &&
                    /\buse\s+[^;]*\b/.test(file.content) &&
                    new RegExp(`\\buse\\s+[^;]*\\b${name}\\b`).test(file.content)));
              const def = localDef ?? (extAllowed ? extDef : undefined);
              if (def === undefined) continue;
              const { args } = splitCallArgs(toks, i + 1);
              const argLiterals: Record<number, string | null> = {};
              for (const p of def.params) {
                const at = args[p.index];
                argLiterals[p.index] = at !== undefined ? canonicalRustArg(at, enumNames) : null;
              }
              const list = callsByHelper.get(name) ?? [];
              list.push({ helperName: name, line: toks[i]!.span.line, argLiterals });
              callsByHelper.set(name, list);
            }
          }
          for (const [name, calls] of callsByHelper.entries()) {
            const local = localHelpers.get(name);
            const def = local ?? helperCatalog.get(name)!;
            helpers.push({ name, file: file.path, line: local?.line ?? calls[0]!.line, params: def.params, calls });
          }
        }
        if (run422) {
          for (const { item, inCfgTest } of collectRustItemsRecursive(file.ast.items)) {
            if (inCfgTest || item.kind !== 'fn' || !item.hasBody) continue;
            if (item.name === 'step') {
              const split = extractMatchArmHooks(item, file.path);
              if (split !== null) hooks.push(...split);
              else {
                const { cyclomaticComplexity, branchDepth } = measureRustTokenMetrics(item.bodyTokens);
                hooks.push({
                  actionName: 'step',
                  file: file.path,
                  line: rsDeclLine(file.content, item.span.line),
                  cyclomaticComplexity,
                  branchDepth,
                });
              }
            } else if (ADAPTER_HOOK_NAMES.has(item.name)) {
              const { cyclomaticComplexity, branchDepth } = measureRustTokenMetrics(item.bodyTokens);
              hooks.push({
                actionName: item.name,
                file: file.path,
                line: rsDeclLine(file.content, item.span.line),
                cyclomaticComplexity,
                branchDepth,
              });
            }
          }
        }
      }
      return { helpers, hooks, fileContentsByNorm };
    },
  });
}
