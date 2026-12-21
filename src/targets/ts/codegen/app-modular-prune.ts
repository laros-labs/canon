import type { EmittedFile } from '../../../core/emitter.ts';
import { tsAppInlinePassthroughPolicy, tsAppInternalExportPolicy } from '../canon_typescript.rules.canon.ts';
import type { NamedHelperBlock } from './app-contracts.ts';
import { buildModularImportLines, type AreaModularEntry } from './app-modular-imports.ts';
import { collectReferencedIdents } from './context.ts';

export interface StructuredTypeBlock {
  readonly name: string;
  readonly lines: readonly string[];
}

export interface PendingTypesFile {
  readonly entry: AreaModularEntry;
  readonly path: string;
  readonly publicLines: readonly string[];
  readonly internalBlocks: readonly StructuredTypeBlock[];
}

export interface PendingRulesFile {
  readonly entry: AreaModularEntry;
  readonly path: string;
  readonly pubLines: readonly string[];
  readonly localBlocks: readonly NamedHelperBlock[];
  readonly inlineBlocks: readonly NamedHelperBlock[];
}

export function treeShakeNamedBlocks(
  rootText: string,
  blocks: readonly { readonly name: string; readonly lines: readonly string[] }[],
): readonly { readonly name: string; readonly lines: readonly string[] }[] {
  const referenced = collectReferencedIdents(rootText);
  const kept = new Set<string>();
  let changed = true;
  while (changed) {
    changed = false;
    for (const blk of blocks) {
      if (kept.has(blk.name) || !referenced.has(blk.name)) continue;
      kept.add(blk.name);
      changed = true;
      for (const id of collectReferencedIdents(blk.lines.join('\n'))) referenced.add(id);
    }
  }
  return blocks.filter(b => kept.has(b.name));
}

function addExportPrefix(lines: readonly string[]): readonly string[] {
  return lines.map((ln, idx) => (idx === 0 && /^(?:type|interface|const|function)\b/.test(ln) ? `export ${ln}` : ln));
}

function splitTopLevelCommas(s: string): string[] {
  const trimmed = s.trim();
  if (trimmed.length === 0) return [];
  const out: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i]!;
    if (ch === '(' || ch === '[' || ch === '{' || ch === '<') depth++;
    else if (ch === ')' || ch === ']' || ch === '}' || ch === '>') depth--;
    else if (ch === ',' && depth === 0) {
      out.push(trimmed.slice(start, i).trim());
      start = i + 1;
    }
  }
  out.push(trimmed.slice(start).trim());
  return out;
}

function findMatchingParen(s: string, openIdx: number): number {
  let depth = 0;
  for (let i = openIdx; i < s.length; i++) {
    const ch = s[i]!;
    if (ch === '(') depth++;
    else if (ch === ')') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function parsePassThroughWrapper(
  line: string,
): { readonly headerPrefix: string; readonly paramNames: readonly string[]; readonly fnName: string } | null {
  if (!line.startsWith('export function ')) return null;
  const openParam = line.indexOf('(');
  if (openParam < 0) return null;
  const closeParam = findMatchingParen(line, openParam);
  if (closeParam < 0) return null;
  const retMarker = ' { return ';
  const bodyIdx = line.indexOf(retMarker, closeParam);
  if (bodyIdx < 0 || !line.endsWith('; }')) return null;
  const retExpr = line.slice(bodyIdx + retMarker.length, -3).trim();
  const callOpen = retExpr.indexOf('(');
  if (callOpen < 0 || !retExpr.endsWith(')')) return null;
  const callee = retExpr.slice(0, callOpen);
  if (!/^fn_[A-Za-z0-9_$]+$/.test(callee)) return null;
  if (findMatchingParen(retExpr, callOpen) !== retExpr.length - 1) return null;
  const rawParams = splitTopLevelCommas(line.slice(openParam + 1, closeParam));
  const paramNames = rawParams.map(p => p.split(':')[0]!.trim());
  const callArgs = splitTopLevelCommas(retExpr.slice(callOpen + 1, -1));
  if (paramNames.length !== callArgs.length) return null;
  for (let i = 0; i < paramNames.length; i++) {
    if (paramNames[i] !== callArgs[i] || !/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(paramNames[i]!)) return null;
  }
  return { headerPrefix: line.slice(0, bodyIdx), paramNames, fnName: callee };
}

function parseFnBlockSignature(line: string): readonly string[] | null {
  const open = line.indexOf('(');
  if (open < 0) return null;
  const close = findMatchingParen(line, open);
  if (close < 0) return null;
  return splitTopLevelCommas(line.slice(open + 1, close)).map(p => p.split(':')[0]!.trim());
}

function renameIdentifiersInCode(code: string, renames: ReadonlyMap<string, string>): string {
  if (renames.size === 0) return code;
  const n = code.length;
  const out: string[] = [];
  const tplStack: number[] = [];
  let inTpl = false;
  let i = 0;
  let copyFrom = 0;
  const isStart = (c: number): boolean => (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 36;
  const isPart = (c: number): boolean => isStart(c) || (c >= 48 && c <= 57);
  while (i < n) {
    if (inTpl) {
      const ch = code.charCodeAt(i);
      if (ch === 92) {
        i += 2;
        continue;
      }
      if (ch === 96) {
        inTpl = false;
        i++;
        continue;
      }
      if (ch === 36 && i + 1 < n && code.charCodeAt(i + 1) === 123) {
        inTpl = false;
        tplStack.push(1);
        i += 2;
        continue;
      }
      i++;
      continue;
    }
    const ch = code.charCodeAt(i);
    if (ch === 47 && i + 1 < n && code.charCodeAt(i + 1) === 47) {
      while (i < n && code.charCodeAt(i) !== 10) i++;
      continue;
    }
    if (ch === 47 && i + 1 < n && code.charCodeAt(i + 1) === 42) {
      i += 2;
      while (i + 1 < n && !(code.charCodeAt(i) === 42 && code.charCodeAt(i + 1) === 47)) i++;
      i += 2;
      continue;
    }
    if (ch === 39 || ch === 34) {
      const q = ch;
      i++;
      while (i < n) {
        const sc = code.charCodeAt(i);
        if (sc === 92) {
          i += 2;
          continue;
        }
        i++;
        if (sc === q) break;
      }
      continue;
    }
    if (ch === 96) {
      inTpl = true;
      i++;
      continue;
    }
    if (tplStack.length > 0) {
      if (ch === 123) {
        tplStack[tplStack.length - 1]!++;
        i++;
        continue;
      }
      if (ch === 125) {
        const top = tplStack[tplStack.length - 1]! - 1;
        if (top === 0) {
          tplStack.pop();
          inTpl = true;
        } else tplStack[tplStack.length - 1] = top;
        i++;
        continue;
      }
    }
    if (isStart(ch)) {
      const start = i++;
      while (i < n && isPart(code.charCodeAt(i))) i++;
      const id = code.slice(start, i);
      const rep = renames.get(id);
      if (rep !== undefined) {
        let p = start - 1;
        while (p >= 0 && (code.charCodeAt(p) === 32 || code.charCodeAt(p) === 9)) p--;
        const pc = p >= 0 ? code.charCodeAt(p) : -1;
        const isProp = pc === 46 && (p - 1 < 0 || code.charCodeAt(p - 1) !== 46);
        let q = i;
        while (q < n && (code.charCodeAt(q) === 32 || code.charCodeAt(q) === 9)) q++;
        const afterColon = code.charCodeAt(q) === 58 || (code.charCodeAt(q) === 63 && code.charCodeAt(q + 1) === 58);
        const isKey = afterColon && (pc < 0 || pc === 123 || pc === 44 || pc === 59 || pc === 10);
        if (!isProp && !isKey) {
          out.push(code.slice(copyFrom, start), rep);
          copyFrom = i;
        }
      }
      continue;
    }
    i++;
  }
  if (copyFrom === 0) return code;
  out.push(code.slice(copyFrom));
  return out.join('');
}

/** Collects `(resolvedTargetFile, importedName)` pairs from generated import declarations in `content`. */
export function recordModularImports(
  fromFile: string,
  content: string,
  importedByFile: Map<string, Set<string>>,
  filePathByBasename: ReadonlyMap<string, string>,
): boolean {
  let addedAny = false;
  const fromDir = fromFile.includes('/') ? fromFile.slice(0, fromFile.lastIndexOf('/')) : '';
  const importRe = /^import\s+(?:type\s+)?\{([^}]+)\}\s+from\s+"([^"]+)";$/gm;
  let m: RegExpExecArray | null;
  while ((m = importRe.exec(content)) !== null) {
    const spec = m[2]!;
    let targetFile: string | undefined;
    if (spec.startsWith('.')) {
      const baseParts = fromDir ? fromDir.split('/').filter(Boolean) : [];
      for (const seg of spec.split('/')) {
        if (!seg || seg === '.') continue;
        if (seg === '..') baseParts.pop();
        else baseParts.push(seg);
      }
      targetFile = baseParts.join('/');
    } else {
      const base = spec.split('/').pop();
      if (base !== undefined) targetFile = filePathByBasename.get(base);
    }
    if (targetFile === undefined) continue;
    let set = importedByFile.get(targetFile);
    if (set === undefined) {
      set = new Set<string>();
      importedByFile.set(targetFile, set);
    }
    for (const rawSpec of m[1]!.split(',')) {
      const clean = rawSpec.trim();
      if (!clean) continue;
      const asIdx = clean.indexOf(' as ');
      const origName = asIdx >= 0 ? clean.slice(0, asIdx).trim() : clean;
      if (!set.has(origName)) {
        set.add(origName);
        addedAny = true;
      }
    }
  }
  return addedAny;
}

/** Inlines eligible pass-through `fn_*` wrappers and unexports non-cross-imported `fn_*` blocks. */
export function finalizePendingRulesFile(
  pending: PendingRulesFile,
  catalog: ReadonlyMap<string, AreaModularEntry>,
  importsCfg: Readonly<Record<string, string>>,
  crossImported: ReadonlySet<string>,
  preserveInternalExports = false,
): EmittedFile {
  const { entry } = pending;
  const keptLocal = entry.filtered ? treeShakeNamedBlocks(pending.pubLines.join('\n'), pending.localBlocks) : pending.localBlocks;
  const inlineBlocks = treeShakeNamedBlocks([...pending.pubLines, ...keptLocal.flatMap(b => b.lines)].join('\n'), pending.inlineBlocks);

  const inlinedTargets = new Set<string>();
  const finalPubLines: string[] = [];
  const blockByName = new Map(keptLocal.map(b => [b.name, b] as const));

  for (const ln of pending.pubLines) {
    const parsed = parsePassThroughWrapper(ln);
    const blk = parsed !== null ? blockByName.get(parsed.fnName) : undefined;
    if (parsed !== null && blk !== undefined) {
      const otherText = [
        ...pending.pubLines.filter(otherLn => otherLn !== ln),
        ...keptLocal.flatMap(b => (b.name === parsed.fnName ? b.lines.slice(1) : b.lines)),
        ...inlineBlocks.flatMap(b => b.lines),
      ].join('\n');
      const fnParams = parseFnBlockSignature(blk.lines[0] ?? '');
      const closeIdx = blk.lines.findLastIndex(l => l === '}');
      const hasOtherCallers = collectReferencedIdents(otherText).has(parsed.fnName);
      const isPassthrough = fnParams !== null && fnParams.length === parsed.paramNames.length && closeIdx > 0;
      const bodyLines = isPassthrough ? blk.lines.slice(1, closeIdx) : [];
      const bodyIdents = isPassthrough ? collectReferencedIdents(bodyLines.join('\n')) : new Set<string>();
      const renames = new Map<string, string>();
      let hasCollision = false;
      if (isPassthrough && fnParams !== null) {
        for (let i = 0; i < fnParams.length; i++) {
          if (fnParams[i] !== parsed.paramNames[i]) {
            if (bodyIdents.has(parsed.paramNames[i]!)) {
              hasCollision = true;
              break;
            }
            renames.set(fnParams[i]!, parsed.paramNames[i]!);
          }
        }
      }
      if (
        tsAppInlinePassthroughPolicy(
          isPassthrough,
          preserveInternalExports || crossImported.has(parsed.fnName),
          hasOtherCallers,
          hasCollision,
        )
      ) {
        inlinedTargets.add(parsed.fnName);
        finalPubLines.push(`${parsed.headerPrefix} {`);
        for (const bl of bodyLines) finalPubLines.push(renameIdentifiersInCode(bl, renames));
        finalPubLines.push('}');
        continue;
      }
    }
    finalPubLines.push(ln);
  }

  const emitRuleBlock = (blk: NamedHelperBlock, padBlank: boolean): readonly string[] => {
    const action = tsAppInternalExportPolicy(preserveInternalExports || crossImported.has(blk.name), true);
    const outLines = action === 'export_internal' ? addExportPrefix(blk.lines) : blk.lines;
    return padBlank ? [...outLines, ''] : outLines;
  };
  const remainingLocal = keptLocal.filter(b => !inlinedTargets.has(b.name)).flatMap(b => emitRuleBlock(b, true));
  const remainingInline = inlineBlocks.flatMap(b => emitRuleBlock(b, false));
  const bodyLines = [...finalPubLines, ...remainingLocal, ...remainingInline];
  const importLines = buildModularImportLines(entry, catalog, importsCfg, bodyLines.join('\n'), 'rules');
  return {
    path: pending.path,
    content: [`// Generated by Canon — ${entry.areaName} Pure Rules & Grids (do not edit).`, '', ...importLines, ...bodyLines].join('\n'),
  };
}

/** Prunes unused internal `.types` helpers and exports only symbols imported by another file. */
export function finalizePendingTypesFile(
  pending: PendingTypesFile,
  catalog: ReadonlyMap<string, AreaModularEntry>,
  importsCfg: Readonly<Record<string, string>>,
  crossImported: ReadonlySet<string>,
  preserveInternalExports = false,
): EmittedFile {
  const { entry, publicLines, internalBlocks } = pending;
  const typeBlockNames = new Set(internalBlocks.filter(b => /^(?:type|interface)\b/.test(b.lines[0] ?? '')).map(b => b.name));
  const exportedNames = new Set<string>();
  for (const blk of internalBlocks) {
    if (preserveInternalExports || tsAppInternalExportPolicy(crossImported.has(blk.name), false) === 'export_internal') {
      exportedNames.add(blk.name);
    }
  }
  for (const id of collectReferencedIdents(publicLines.join('\n'))) {
    if (typeBlockNames.has(id)) exportedNames.add(id);
  }
  let changed = true;
  while (changed) {
    changed = false;
    for (const blk of internalBlocks) {
      if (!exportedNames.has(blk.name)) continue;
      const head = blk.lines[0] ?? '';
      const scanText = typeBlockNames.has(blk.name)
        ? blk.lines.join('\n')
        : head.startsWith('function ')
          ? head.slice(0, head.indexOf('{') >= 0 ? head.indexOf('{') : head.length)
          : head.startsWith('const ')
            ? head.slice(0, head.indexOf('=') >= 0 ? head.indexOf('=') : head.length)
            : '';
      if (!scanText) continue;
      for (const id of collectReferencedIdents(scanText)) {
        if (typeBlockNames.has(id) && !exportedNames.has(id)) {
          exportedNames.add(id);
          changed = true;
        }
      }
    }
  }
  const roots: string[] = [...publicLines];
  for (const blk of internalBlocks) {
    if (exportedNames.has(blk.name)) roots.push(...blk.lines);
  }
  const keptSet = new Set(treeShakeNamedBlocks(roots.join('\n'), internalBlocks).map(b => b.name));
  const blockLines: string[] = [];
  for (const blk of internalBlocks) {
    const action = tsAppInternalExportPolicy(exportedNames.has(blk.name), keptSet.has(blk.name));
    if (action === 'prune_internal') continue;
    blockLines.push(...(action === 'export_internal' ? addExportPrefix(blk.lines) : blk.lines));
  }
  const bodyLines = [...publicLines, ...blockLines];
  const importLines = buildModularImportLines(entry, catalog, importsCfg, bodyLines.join('\n'), 'types');
  const reexportDecode = bodyLines.some(l => /\bDecodeResult\b/.test(l)) ? ['export type { DecodeError, DecodeResult };', ''] : [];
  return {
    path: pending.path,
    content: [
      `// Generated by Canon — ${entry.areaName} Types & Contracts (do not edit).`,
      '',
      ...importLines,
      ...reexportDecode,
      ...bodyLines,
    ].join('\n'),
  };
}
