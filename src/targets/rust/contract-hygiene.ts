/**
 * Rust Pillar 5 contract hygiene:
 * - `W518`/`E518` (`unused_pub` for `[codegen.rust]`)
 * - `W525` (hand-written `enum`/`struct` duplicating generated Canon contracts)
 * - `W526` (hand-written `const &[&str]` slices / literal `match` lookup tables)
 */

import { resolvePresetUnusedPubMode } from '../../core/config-hygiene.ts';
import type { Diagnostic } from '../../core/diagnostics.ts';
import { attachContractRatchetKey } from '../../core/hygiene-ratchet.ts';
import { matchesFolderPrefix, toPosixPath } from '../../core/paths.ts';
import { collectTransitiveViewTypeKeys, getViewProjectionSymbols } from '../../core/pub-inventory.ts';
import type { TargetAnalysisContext } from '../../core/target.ts';
import { unwrapType } from '../../core/types.ts';
import {
  collectRustItemsRecursive,
  flattenUseTree,
  isGeneratedExempt,
  isTestRustFile,
  makeRsDiag,
  type ParsedRustFile,
} from './boundaries-helpers.ts';
import { rsUnusedPubPolicy } from './canon_rust.rules.canon.ts';
import { collectIdentRefs, type RsToken } from './rs-ast/index.ts';
import { findMatchingDelim } from './rs-ast/parser-common.ts';

function toSnakeCase(raw: string): string {
  return raw
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .toLowerCase();
}

function normName(raw: string): string {
  return toSnakeCase(raw).replace(/[_-]/g, '');
}

function isContractAllowlisted(
  allowSet: ReadonlySet<string>,
  filePath: string,
  symbolName: string,
  contractKey: string,
): boolean {
  if (allowSet.size === 0) return false;
  return allowSet.has(`${toPosixPath(filePath)}::${symbolName}|${contractKey}`);
}

function collectSemTypeRefs(semType: unknown, out: Set<string>, seen = new Set<object>()): void {
  if (semType === null || typeof semType !== 'object') return;
  if (seen.has(semType as object)) return;
  seen.add(semType as object);
  const rec = semType as Record<string, unknown>;
  if (typeof rec.name === 'string' && rec.name.length > 0 && rec.kind !== 'field') out.add(rec.name);
  for (const v of Object.values(rec)) {
    if (v instanceof Map) {
      for (const mv of v.values()) collectSemTypeRefs(mv, out, seen);
    } else if (Array.isArray(v)) {
      for (const el of v) collectSemTypeRefs(el, out, seen);
    } else {
      collectSemTypeRefs(v, out, seen);
    }
  }
}

function sortedKey(items: readonly string[]): string {
  return [...new Set(items.map(normName))].sort().join('|');
}

function extractStringLiterals(tokens: readonly RsToken[]): string[] {
  const out: string[] = [];
  for (const t of tokens) {
    if (t.kind === 'string' || t.kind === 'raw_string') {
      const s = t.value.startsWith('"') && t.value.endsWith('"') ? t.value.slice(1, -1) : t.value;
      out.push(s);
    }
  }
  return out;
}

interface CanonEnumSig {
  readonly area: string;
  readonly name: string;
  readonly key: string;
  readonly members: readonly string[];
  readonly normSetKey: string;
  readonly upperConst: string;
}

interface CanonRecordSig {
  readonly area: string;
  readonly name: string;
  readonly key: string;
  readonly fieldsKey: string;
  readonly fieldCount: number;
}

interface PubSymbolMeta {
  readonly area: string;
  readonly name: string;
  readonly kind: 'rs_pub_type' | 'rs_pub_rule' | 'rs_pub_companion';
  readonly line: number;
  readonly col: number;
  readonly endLine: number;
  readonly endCol: number;
  readonly deps: readonly string[];
}

function declSpanOf(decl: unknown): { line: number; col: number; endLine: number; endCol: number } {
  const sp = (decl as { span?: { start?: { line?: number; col?: number }; end?: { line?: number; col?: number } } })?.span;
  return {
    line: sp?.start?.line ?? 1,
    col: sp?.start?.col ?? 1,
    endLine: sp?.end?.line ?? sp?.start?.line ?? 1,
    endCol: sp?.end?.col ?? sp?.start?.col ?? 1,
  };
}

function collectCanonContractSigs(ctx: TargetAnalysisContext): {
  readonly enums: readonly CanonEnumSig[];
  readonly records: readonly CanonRecordSig[];
  readonly pubSymbols: readonly PubSymbolMeta[];
  readonly areaCanonModStems: ReadonlyMap<string, ReadonlySet<string>>;
} {
  const enums: CanonEnumSig[] = [];
  const records: CanonRecordSig[] = [];
  const pubSymbols: PubSymbolMeta[] = [];
  const areaCanonModStems = new Map<string, Set<string>>();

  for (const area of ctx.program.areaOrder) {
    if ((area.origin ?? 'area_local') !== 'area_local') continue;
    const stems = new Set<string>([
      `${area.areaName}_canon`,
      `${area.areaName}_rules`,
      `${area.areaName}_rules_canon`,
      `${area.areaName}_serde`,
      `${toSnakeCase(area.areaName)}_canon`,
      `${toSnakeCase(area.areaName)}_rules`,
      `${toSnakeCase(area.areaName)}_rules_canon`,
      `${toSnakeCase(area.areaName)}_serde`,
    ]);
    areaCanonModStems.set(area.areaName, stems);

    for (const [tName, entry] of area.types) {
      const u = unwrapType(entry.semType);
      const isPub = 'isPub' in entry.decl && entry.decl.isPub === true;
      const sp = declSpanOf(entry.decl);
      const depSet = new Set<string>();
      collectSemTypeRefs(entry.semType, depSet);
      depSet.delete(tName);
      if (isPub) pubSymbols.push({ area: area.areaName, name: tName, kind: 'rs_pub_type', ...sp, deps: [...depSet] });
      if ((u.kind === 'enum' || u.kind === 'subset' || u.kind === 'lattice') && u.members.length >= 2) {
        const snakeUpper = toSnakeCase(tName).toUpperCase();
        enums.push({
          area: area.areaName,
          name: tName,
          key: `${area.areaName}::${tName}`,
          members: [...u.members],
          normSetKey: sortedKey(u.members),
          upperConst: `${snakeUpper}_MEMBERS`,
        });
        if (isPub) pubSymbols.push({ area: area.areaName, name: `${snakeUpper}_MEMBERS`, kind: 'rs_pub_companion', ...sp, deps: [tName] });
      } else if (u.kind === 'record' && u.fields.size >= 2) {
        const fNames = [...u.fields.keys()];
        records.push({
          area: area.areaName,
          name: tName,
          key: `${area.areaName}::${tName}`,
          fieldsKey: sortedKey(fNames),
          fieldCount: fNames.length,
        });
      }
    }
    for (const [rName, rEntry] of area.callables) {
      if (rEntry.kind !== 'rule' && rEntry.kind !== 'grid') continue;
      if ('isPub' in rEntry.decl && rEntry.decl.isPub === true) {
        const sp = declSpanOf(rEntry.decl);
        const fnName = `fn_${toSnakeCase(rName)}`;
        const depSet = new Set<string>();
        if ('params' in rEntry && Array.isArray(rEntry.params)) {
          for (const p of rEntry.params) collectSemTypeRefs((p as { semType?: unknown }).semType, depSet);
        }
        if ('returnType' in rEntry) collectSemTypeRefs((rEntry as { returnType?: unknown }).returnType, depSet);
        pubSymbols.push({ area: area.areaName, name: fnName, kind: 'rs_pub_rule', ...sp, deps: [...depSet] });
      }
    }
  }
  return { enums, records, pubSymbols, areaCanonModStems };
}

function collectUsedByArea(
  parsed: readonly ParsedRustFile[],
  callerRoots: readonly string[],
  genDirs: readonly string[],
  lockMap: ReadonlyMap<string, string> | null,
  testPatterns: readonly string[] | undefined,
  areaCanonModStems: ReadonlyMap<string, ReadonlySet<string>>,
): Map<string, Set<string>> {
  const usedByArea = new Map<string, Set<string>>();
  const genSegs = new Set(genDirs.flatMap(d => toPosixPath(d).split('/').filter(Boolean)));
  for (const area of areaCanonModStems.keys()) usedByArea.set(area, new Set<string>());

  for (const file of parsed) {
    if (isGeneratedExempt(file.path, file.content, genDirs, lockMap)) continue;
    if (isTestRustFile(file.path, testPatterns ?? [])) continue;
    if (callerRoots.length > 0 && !callerRoots.some(root => matchesFolderPrefix(file.path, root))) continue;
    const items = collectRustItemsRecursive(file.ast.items);
    const matchingAreas = new Set<string>();
    const nonTestIdents = new Set<string>();

    for (const { item, inCfgTest } of items) {
      if (inCfgTest) continue;
      if (item.kind === 'use') {
        for (const u of flattenUseTree(item.tree, item.leadingColon)) {
          const segs = u.fullPath.split('::').filter(Boolean).map(s => s.replace(/^r#/, ''));
          const touchesGenDir = segs.some(s => genSegs.has(s)) || u.fullPath.includes('.canon');
          for (const [area, stems] of areaCanonModStems) {
            const bareHit = touchesGenDir && segs.some(s => s === area || s === toSnakeCase(area) || s.includes(toSnakeCase(area)));
            if (segs.some(s => stems.has(s)) || bareHit) {
              matchingAreas.add(area);
            }
          }
          if (u.name) { nonTestIdents.add(u.name); nonTestIdents.add(normName(u.name)); }
          if (u.alias) { nonTestIdents.add(u.alias); nonTestIdents.add(normName(u.alias)); }
        }
      } else if (item.kind === 'fn' && item.hasBody) {
        for (const ref of collectIdentRefs(item.bodyTokens)) {
          if (
            ref.path !== undefined ||
            /^[A-Z]/.test(ref.name) ||
            /^(?:fn_|project_|to_wire_|from_wire_|to_json_|from_json_|encode_|decode_)/.test(ref.name)
          ) {
            nonTestIdents.add(ref.name);
            nonTestIdents.add(normName(ref.name));
          }
        }
      } else if (item.kind === 'const' || item.kind === 'static') {
        if (item.typeText) {
          for (const m of item.typeText.matchAll(/\b[A-Za-z_][A-Za-z0-9_]*\b/g)) {
            nonTestIdents.add(m[0]); nonTestIdents.add(normName(m[0]));
          }
        }
      } else if (item.kind === 'struct') {
        for (const f of item.fields) {
          for (const m of f.typeText.matchAll(/\b[A-Za-z_][A-Za-z0-9_]*\b/g)) {
            nonTestIdents.add(m[0]); nonTestIdents.add(normName(m[0]));
          }
        }
      }
    }

    for (const area of matchingAreas) {
      const target = usedByArea.get(area)!;
      for (const id of nonTestIdents) target.add(id);
    }
  }
  return usedByArea;
}

/** Runs Rust Pillar 5 contract hygiene (`W518`/`E518`, `W525`, `W526`). */
export function analyzeRustContractHygiene(
  ctx: TargetAnalysisContext,
  parsed: readonly ParsedRustFile[],
  genDirs: readonly string[],
  lockMap: ReadonlyMap<string, string> | null,
): readonly Diagnostic[] {
  const diags: Diagnostic[] = [];
  const rsCfg = ctx.config.codegen.rust;
  const testPatterns = ctx.config.hygiene.test_patterns;
  const allowSet = new Set(ctx.config.hygiene.contract_allowlist ?? []);
  const { enums, records, pubSymbols, areaCanonModStems } = collectCanonContractSigs(ctx);

  // Pillar 5a: `unused_pub` (`W518` / `E518`) — honors `[hygiene].preset` when `unused_pub` is omitted
  const unusedMode = resolvePresetUnusedPubMode(ctx.config.hygiene, rsCfg !== undefined, rsCfg?.unused_pub);
  if (unusedMode === 'warn' || unusedMode === 'error') {
    const rsMode = unusedMode === 'error' ? 'rs_unused_error' : 'rs_unused_warn';
    const callerRoots = rsCfg?.caller_roots && rsCfg.caller_roots.length > 0 ? rsCfg.caller_roots : ['src'];
    const ignoreAreas = new Set(rsCfg?.unused_pub_ignore_areas ?? []);
    const usedByArea = collectUsedByArea(parsed, callerRoots, genDirs, lockMap, testPatterns, areaCanonModStems);

    // Propagate type reachability from directly used pub symbols to dependent pub types
    const symByAreaName = new Map<string, PubSymbolMeta>();
    for (const s of pubSymbols) symByAreaName.set(`${s.area}::${s.name}`, s);
    const queue: PubSymbolMeta[] = [];
    for (const sym of pubSymbols) {
      const u = usedByArea.get(sym.area);
      if (!u) continue;
      const isView = ctx.program.areas.get(sym.area)?.views?.has(sym.name) === true;
      const viewProjHit = isView && getViewProjectionSymbols(sym.name).some(alias => u.has(alias) || u.has(normName(alias)));
      if (u.has(sym.name) || u.has(normName(sym.name)) || viewProjHit) {
        if (viewProjHit) {
          u.add(sym.name);
          u.add(normName(sym.name));
        }
        queue.push(sym);
      }
    }
    const visited = new Set<string>();
    while (queue.length > 0) {
      const cur = queue.shift()!;
      const ck = `${cur.area}::${cur.name}`;
      if (visited.has(ck)) continue;
      visited.add(ck);
      const u = usedByArea.get(cur.area);
      if (!u) continue;
      for (const dep of cur.deps) {
        u.add(dep);
        u.add(normName(dep));
        const ds = symByAreaName.get(`${cur.area}::${dep}`);
        if (ds && !visited.has(`${cur.area}::${dep}`)) queue.push(ds);
      }
      const ownerArea = ctx.program.areas.get(cur.area);
      if (ownerArea?.views?.has(cur.name)) {
        for (const tKey of collectTransitiveViewTypeKeys(ownerArea, ctx.program, cur.name)) {
          const sep = tKey.indexOf('::');
          if (sep < 0) continue;
          const tArea = tKey.slice(0, sep);
          const tName = tKey.slice(sep + 2);
          let targetSet = usedByArea.get(tArea);
          if (!targetSet) { targetSet = new Set(); usedByArea.set(tArea, targetSet); }
          targetSet.add(tName);
          targetSet.add(normName(tName));
          const ds = symByAreaName.get(tKey);
          if (ds && !visited.has(tKey)) queue.push(ds);
        }
      }
    }

    for (const sym of pubSymbols) {
      const areaIgnored = ignoreAreas.has(sym.area);
      const u = usedByArea.get(sym.area);
      const referenced = u !== undefined && (u.has(sym.name) || u.has(normName(sym.name)));
      const verdict = rsUnusedPubPolicy(rsMode, sym.kind, areaIgnored, referenced);
      if (verdict === 'rs_pub_ok') continue;
      const code = verdict === 'rs_pub_err_e518' ? 'E518' : 'W518';
      const sev = verdict === 'rs_pub_err_e518' ? 'error' : 'warning';
      const areaFile = ctx.program.areas.get(sym.area)?.file ?? 'specs/';
      diags.push(
        makeRsDiag(
          code,
          toPosixPath(areaFile),
          { start: 0, end: 0, line: sym.line, col: sym.col, endLine: sym.endLine, endCol: sym.endCol },
          `Published Rust contract "${sym.area}::${sym.name}" is never referenced under caller_roots (${callerRoots.join(', ')}).`,
          { severity: sev, area: sym.area, hint: `Import "${sym.name}" in Rust code or remove "pub".` },
        ),
      );
    }
  }

  // Pillar 5b (`W525`) & Pillar 5c (`W526`)
  const typeCloneMode = ctx.config.hygiene.generated_type_clones;
  const memberCloneMode = ctx.config.hygiene.generated_member_clones;
  const checkTypeClones = typeCloneMode !== 'off';
  const checkMemberClones = memberCloneMode !== 'off';
  const typeCloneSev = typeCloneMode === 'error' ? 'error' : 'warning';
  const memberCloneSev = memberCloneMode === 'error' ? 'error' : 'warning';
  if (!checkTypeClones && !checkMemberClones) return diags;

  const enumByKey = new Map<string, CanonEnumSig>();
  for (const e of enums) if (!enumByKey.has(e.normSetKey)) enumByKey.set(e.normSetKey, e);
  const recByKey = new Map<string, CanonRecordSig>();
  for (const r of records) if (!recByKey.has(r.fieldsKey)) recByKey.set(r.fieldsKey, r);

  for (const file of parsed) {
    if (isGeneratedExempt(file.path, file.content, genDirs, lockMap)) continue;
    if (isTestRustFile(file.path, testPatterns ?? [])) continue;

    const importedNames = new Set<string>();
    const items = collectRustItemsRecursive(file.ast.items);
    for (const { item, inCfgTest } of items) {
      if (inCfgTest || item.kind !== 'use') continue;
      for (const u of flattenUseTree(item.tree, item.leadingColon)) {
        if (u.name) importedNames.add(normName(u.name));
        if (u.alias) importedNames.add(normName(u.alias));
      }
    }

    const reportContractClone = (
      code: 'W525' | 'W526',
      item: { readonly name: string; readonly span: Parameters<typeof makeRsDiag>[2] },
      match: { readonly name: string; readonly key: string; readonly upperConst?: string } | undefined,
      message: string,
      hint: string,
      severity: 'warning' | 'error',
    ): boolean => {
      if (!match || importedNames.has(normName(match.name))) return false;
      if (match.upperConst !== undefined && importedNames.has(normName(match.upperConst))) return false;
      if (isContractAllowlisted(allowSet, file.path, item.name, match.key)) return false;
      const dg = makeRsDiag(code, file.path, item.span, message, { severity, hint });
      diags.push(attachContractRatchetKey(dg, `${code}|${file.path}|${item.name}|${match.key}`));
      return true;
    };

    for (const { item, inCfgTest } of items) {
      if (inCfgTest) continue;
      // W525: hand-written enum/struct duplicating generated Canon contract
      if (checkTypeClones && item.kind === 'enum' && item.variants.length >= 2) {
        const match = enumByKey.get(sortedKey(item.variants.map(v => v.name)));
        if (match) {
          reportContractClone(
            'W525',
            item,
            match,
            `Hand-written Rust enum "${item.name}" duplicates generated Canon enum "${match.key}".`,
            `Import "${match.name}" from the generated .canon.rs module instead.`,
            typeCloneSev,
          );
        }
      } else if (checkTypeClones && item.kind === 'struct' && item.structKind === 'named' && item.fields.length >= 2) {
        const fieldNames = item.fields.map(f => f.name).filter((n): n is string => typeof n === 'string');
        const match = recByKey.get(sortedKey(fieldNames));
        if (match) {
          reportContractClone(
            'W525',
            item,
            match,
            `Hand-written Rust struct "${item.name}" duplicates generated Canon record "${match.key}".`,
            `Import "${match.name}" from the generated .canon.rs module instead.`,
            typeCloneSev,
          );
        }
      }

      // W526: hand-written `const &[&str]` member slice duplicating Canon enum
      if (checkMemberClones && (item.kind === 'const' || item.kind === 'static') && item.valueText && item.typeText.includes('&str')) {
        const lits = [...item.valueText.matchAll(/"([^"]+)"/g)].map(m => m[1]!);
        const match = lits.length >= 2 ? enumByKey.get(sortedKey(lits)) : undefined;
        if (match) {
          reportContractClone(
            'W526',
            item,
            match,
            `Hand-written Rust slice "${item.name}" duplicates generated Canon enum "${match.key}".`,
            `Reuse "${match.upperConst}" from the generated .canon.rs module instead.`,
            memberCloneSev,
          );
        }
      }

      // W526: hand-written `match` string-literal table duplicating Canon enum
      if (checkMemberClones && item.kind === 'fn' && item.hasBody) {
        const body = item.bodyTokens;
        for (let i = 0; i < body.length; i++) {
          if (body[i]!.kind !== 'keyword' || body[i]!.value !== 'match') continue;
          const brace = body.findIndex((t, j) => j > i && t.value === '{');
          if (brace < 0) continue;
          const end = findMatchingDelim(body, brace, '{', '}');
          if (end <= brace) continue;
          const armLits: string[] = [];
          let armPatStart = brace + 1;
          let d = 0;
          for (let j = brace + 1; j < end; j++) {
            const t = body[j]!;
            if (t.value === '(' || t.value === '[' || t.value === '{') d++;
            else if (t.value === ')' || t.value === ']' || t.value === '}') d--;
            else if (d === 0 && t.value === '=>') {
              armLits.push(...extractStringLiterals(body.slice(armPatStart, j)));
              let k = j + 1;
              if (body[k]?.value === '{') {
                const cb = findMatchingDelim(body, k, '{', '}');
                k = cb > k ? cb + 1 : end;
                if (body[k]?.value === ',') k++;
              } else {
                let ad = 0;
                while (k < end) {
                  const tv = body[k]!.value;
                  if (tv === '(' || tv === '[' || tv === '{') ad++;
                  else if (tv === ')' || tv === ']' || tv === '}') ad--;
                  else if (ad === 0 && tv === ',') { k++; break; }
                  k++;
                }
              }
              armPatStart = k;
              j = k - 1;
            }
          }
          const match = armLits.length >= 2 ? enumByKey.get(sortedKey(armLits)) : undefined;
          if (
            match &&
            reportContractClone(
              'W526',
              item,
              match,
              `Hand-written match table in "${item.name}" duplicates generated Canon enum "${match.key}".`,
              `Match directly on "${match.name}" from the generated .canon.rs module.`,
              memberCloneSev,
            )
          ) {
            break;
          }
        }
      }
    }
  }

  return diags;
}
