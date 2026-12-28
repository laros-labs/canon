import { posix as pathPosix } from 'node:path';
import type { HygieneCloneMode } from '../../core/config.ts';
import type { TsFamilyCodegenConfig } from '../../core/config-codegen.ts';
import { resolveForbidImportRules } from '../../core/config-boundaries-ergonomics.ts';
import { makeDiagnostic, type Diagnostic } from '../../core/diagnostics.ts';
import { attachContractRatchetKey } from '../../core/hygiene-ratchet.ts';
import { matchesGlobPattern, matchesOwnedPathPattern, toPosixPath } from '../../core/paths.ts';
import type { TargetAnalysisContext, TargetReuseContext } from '../../core/target.ts';
import { boundaryRuleApplies, tsContractCloneSeverity, tsMemberArrayVerdict } from './canon_typescript.rules.canon.ts';
import type { ArrayOrderMatch, UnusedPubMode } from './canon_typescript.types.canon.ts';
import { extractFileContractCandidates, type ExtractedLiteralType, type ExtractedMemberArray } from './contract-dupes-extract.ts';
import { buildV09ContractMetaIndex, checkFileV09ContractDuplicates, isGeneratedV09Suffix } from './contract-dupes-v09.ts';
import { buildTsContractAllowlist, buildTsGeneratedContractIndex, suggestContractImport } from './contract-index-ts.ts';
import {
  classifyContractCandidate,
  contractNameAffinity,
  DEFAULT_CONTRACT_MIN_MEMBERS,
  isContractDuplicateAllowed,
  lookupContractsByMembers,
  type GeneratedContractEmission,
  type GeneratedContractIndex,
  type GeneratedFiniteContract,
} from './contract-index.ts';
import { isGeneratedHygieneExempt } from './hygiene-lock.ts';
import { buildOwnedFolders, matchesPackagePattern, type OwnedFoldersInfo } from './import-boundaries.ts';
import { isBoundaryLegalImport } from './reuse-types.ts';
import { spanFromTsNode } from './ts-program.ts';
import type { TsSourceCache } from './ts-source-cache.ts';

const POLICY_WORDS = new Set([
  'allowed',
  'permitted',
  'authorized',
  'authorised',
  'allowlist',
  'whitelist',
  'eligible',
  'accepted',
  'enabled',
  'granted',
  'privileged',
  'supported',
]);

function toSpecCloneMode(mode: HygieneCloneMode | undefined): UnusedPubMode {
  if (mode === 'off') return 'unused_pub_off';
  if (mode === 'error') return 'unused_pub_error';
  return 'unused_pub_warn';
}

function isPolicyShapedName(name: string): boolean {
  const words = name
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .split(/[^A-Za-z0-9]+/)
    .filter(w => w.length > 0)
    .map(w => w.toLowerCase());
  return words.some(w => POLICY_WORDS.has(w)) || words[0] === 'can';
}

function pickPreferredEmission(contract: GeneratedFiniteContract): GeneratedContractEmission | undefined {
  return contract.emissions.find(e => e.isOwner) ?? contract.emissions[0];
}

function hasUniqueAffinity(name: string, matches: readonly GeneratedFiniteContract[], preferred: GeneratedFiniteContract | null): boolean {
  if (preferred !== null) return true;
  const aff = matches.filter(c => contractNameAffinity(name, c.generatedName) || contractNameAffinity(name, c.semanticName));
  return aff.length === 1;
}

function isAllowlistedForMatches(
  allow: ReadonlySet<string>,
  normPath: string,
  declName: string,
  matches: readonly GeneratedFiniteContract[],
  chosen: GeneratedFiniteContract | null,
): boolean {
  if (matches.length === 0) return false;
  if (chosen !== null) return isContractDuplicateAllowed(allow, normPath, declName, chosen.typeKey);
  return matches.every(c => isContractDuplicateAllowed(allow, normPath, declName, c.typeKey));
}

import type { BarrelBoundaryRule } from '../../core/config-boundaries.ts';

interface BarrelRuleDirs {
  readonly rule: BarrelBoundaryRule;
  readonly dirs: ReadonlySet<string>;
}

function isImportAllowedByBoundaries(
  importerRel: string,
  emissionFile: string,
  suggestedSpec: string,
  ownedFolders: OwnedFoldersInfo,
  ctx: TargetAnalysisContext,
  barrelRuleDirs: readonly BarrelRuleDirs[],
): boolean {
  if (!isBoundaryLegalImport(importerRel, emissionFile, ownedFolders, { ...ctx, files: [] } as unknown as TargetReuseContext)) {
    return false;
  }
  for (const rule of resolveForbidImportRules(
    ctx.config.boundaries.forbid_imports,
    ctx.program,
    ctx.config,
    ctx.config.codegen.ts?.areas,
  )) {
    const inFolders = rule.folders.some(p => matchesOwnedPathPattern(importerRel, p));
    const inExcept = rule.except.some(p => matchesOwnedPathPattern(importerRel, p));
    if (!boundaryRuleApplies(inFolders, inExcept)) continue;
    if (
      rule.targets.some(t => matchesOwnedPathPattern(emissionFile, t)) ||
      rule.packages.some(pkg => matchesPackagePattern(suggestedSpec, pkg))
    ) {
      return false;
    }
  }
  for (const { rule, dirs } of barrelRuleDirs) {
    if (dirs.size === 0) continue;
    if (rule.except.some(p => matchesOwnedPathPattern(importerRel, p) || matchesGlobPattern(importerRel, p))) continue;
    for (const dir of dirs) {
      if (emissionFile.startsWith(`${dir}/`) && !importerRel.startsWith(`${dir}/`) && emissionFile !== `${dir}/${rule.file}`) {
        return false;
      }
    }
  }
  return true;
}

function buildW525Message(
  decl: ExtractedLiteralType,
  normPath: string,
  matches: readonly GeneratedFiniteContract[],
  chosen: GeneratedFiniteContract | null,
  tsAppCfg: TsFamilyCodegenConfig,
  ownedFolders: OwnedFoldersInfo,
  ctx: TargetAnalysisContext,
  barrelRuleDirs: readonly BarrelRuleDirs[],
): string {
  const kindLabel = decl.kind === 'enum' ? 'enum' : 'type';
  if (chosen === null) {
    const candidates = matches.map(c => `"${c.typeKey}"`).join(', ');
    return `Handwritten ${kindLabel} "${decl.name}" matches ${decl.members.length} wire members shared by multiple generated contracts (${candidates}); no single replacement suggested.`;
  }
  if (chosen.visibility === 'contract_omitted') {
    return `Handwritten ${kindLabel} "${decl.name}" duplicates "${chosen.typeKey}", which is not exported under current visibility; mark it pub to reuse it.`;
  }
  const em = pickPreferredEmission(chosen)!;
  const spec = suggestContractImport(em, normPath, tsAppCfg);
  const head = `Handwritten ${kindLabel} "${decl.name}" duplicates the generated application type "${chosen.typeKey}". All ${decl.members.length} wire members match. Generated declaration: ${em.file}.`;
  if (!isImportAllowedByBoundaries(normPath, em.file, spec, ownedFolders, ctx, barrelRuleDirs)) {
    return `${head} Direct import from '${em.file}' is not suggested because it would violate configured architecture boundaries; re-export through a permitted boundary or add a contract_allowlist entry.`;
  }
  if (decl.kind === 'enum') {
    const membersHint = em.membersExport !== undefined ? ` — consider ${em.membersExport} for runtime values` : '';
    return `${head} TypeScript enums have runtime and nominal semantics; a type-only import is not a drop-in replacement${membersHint}.`;
  }
  const repl = decl.isExported
    ? em.typeExport === decl.name
      ? `export type { ${em.typeExport} } from '${spec}'`
      : `export type { ${em.typeExport} as ${decl.name} } from '${spec}'`
    : `import type { ${em.typeExport} } from '${spec}'`;
  return `${head} Suggested replacement: ${repl}.`;
}

function buildW526Message(
  arr: ExtractedMemberArray,
  order: ArrayOrderMatch,
  verdict: 'array_replace_suggested' | 'array_advisory',
  normPath: string,
  matches: readonly GeneratedFiniteContract[],
  chosen: GeneratedFiniteContract | null,
  tsAppCfg: TsFamilyCodegenConfig,
  ownedFolders: OwnedFoldersInfo,
  ctx: TargetAnalysisContext,
  barrelRuleDirs: readonly BarrelRuleDirs[],
): string {
  if (chosen === null) {
    const candidates = matches.map(c => `"${c.typeKey}"`).join(', ');
    return `"${arr.name}" matches ${arr.elements.length} members shared by multiple generated contracts (${candidates}); no single replacement suggested.`;
  }
  if (chosen.visibility === 'contract_omitted') {
    return `"${arr.name}" matches ${arr.elements.length} members of "${chosen.typeKey}", which is not exported under current visibility; mark it pub to reuse it.`;
  }
  const em = pickPreferredEmission(chosen)!;
  const spec = suggestContractImport(em, normPath, tsAppCfg);
  if (!isImportAllowedByBoundaries(normPath, em.file, spec, ownedFolders, ctx, barrelRuleDirs)) {
    const orderNote = order === 'arr_exact_ordered' ? 'in declaration order' : 'in a different order';
    return `"${arr.name}" matches all ${arr.elements.length} members of "${chosen.typeKey}" ${orderNote}. Direct import from '${em.file}' is not suggested because it would violate configured architecture boundaries; re-export through a permitted boundary or add a contract_allowlist entry.`;
  }
  const membersName = em.membersExport ?? `${em.typeExport} members`;
  if (verdict === 'array_replace_suggested') {
    return `"${arr.name}" repeats all ${arr.elements.length} members of "${chosen.typeKey}" in declaration order. Generated replacement: ${membersName} from '${spec}'. Source: ${em.file}.`;
  }
  if (order === 'arr_exact_ordered') {
    return `"${arr.name}" coincides with all ${arr.elements.length} members of "${chosen.typeKey}". If it enumerates the contract, use ${membersName}; if it is an intentional policy subset, annotate it as readonly ${em.typeExport}[] (or satisfies) or add a contract_allowlist entry.`;
  }
  return `"${arr.name}" contains the same ${arr.elements.length} members as "${chosen.typeKey}" in a different order; not replaced because iteration order would change. Annotate it as readonly ${em.typeExport}[] if the order is intentional.`;
}

function makeRatchetKey(
  code: 'W525' | 'W526',
  normPath: string,
  scopePrefix: string,
  name: string,
  matches: readonly GeneratedFiniteContract[],
  chosen: GeneratedFiniteContract | null,
): string {
  const target = chosen?.typeKey ?? matches.map(m => m.typeKey).join(',');
  return `${code}|${normPath}|${scopePrefix}${name}|${target}`;
}

function checkTypeCandidate(
  decl: ExtractedLiteralType,
  filePath: string,
  normPath: string,
  sf: Parameters<typeof spanFromTsNode>[0],
  index: GeneratedContractIndex,
  allow: ReadonlySet<string>,
  tsAppCfg: TsFamilyCodegenConfig,
  ownedFolders: OwnedFoldersInfo,
  ctx: TargetAnalysisContext,
  barrelRuleDirs: readonly BarrelRuleDirs[],
  typeMode: UnusedPubMode,
  diags: Diagnostic[],
): void {
  const lookup = lookupContractsByMembers(index, decl.members, false, decl.name);
  if (lookup.matches.length === 0) return;
  const affinity = hasUniqueAffinity(decl.name, lookup.matches, lookup.preferred);
  const chosen = lookup.preferred ?? (lookup.matches.length === 1 ? lookup.matches[0]! : null);
  const allowlisted = isAllowlistedForMatches(allow, normPath, decl.name, lookup.matches, chosen);
  const verdict = classifyContractCandidate('match_exact_set', decl.members.length, DEFAULT_CONTRACT_MIN_MEMBERS, affinity, allowlisted);
  if (verdict !== 'candidate_report') return;
  const sev = tsContractCloneSeverity(typeMode, chosen === null);
  if (sev === 'sev_skip') return;
  const message = buildW525Message(decl, normPath, lookup.matches, chosen, tsAppCfg, ownedFolders, ctx, barrelRuleDirs);
  const diag = makeDiagnostic('W525', filePath, spanFromTsNode(sf, decl.nameNode), message, {
    severity: sev === 'sev_error' ? 'error' : 'warning',
    ...(chosen !== null ? { area: chosen.area } : {}),
  });
  diags.push(attachContractRatchetKey(diag, makeRatchetKey('W525', normPath, decl.scopePrefix, decl.name, lookup.matches, chosen)));
}

function checkArrayCandidate(
  arr: ExtractedMemberArray,
  filePath: string,
  normPath: string,
  sf: Parameters<typeof spanFromTsNode>[0],
  index: GeneratedContractIndex,
  allow: ReadonlySet<string>,
  tsAppCfg: TsFamilyCodegenConfig,
  ownedFolders: OwnedFoldersInfo,
  ctx: TargetAnalysisContext,
  barrelRuleDirs: readonly BarrelRuleDirs[],
  memberMode: UnusedPubMode,
  diags: Diagnostic[],
): void {
  const hasDup = new Set(arr.elements).size !== arr.elements.length;
  let order: ArrayOrderMatch = 'arr_no_match';
  let matches: readonly GeneratedFiniteContract[] = [];
  let preferred: GeneratedFiniteContract | null = null;
  if (hasDup) {
    order = 'arr_has_duplicates';
  } else {
    const ord = lookupContractsByMembers(index, arr.elements, true, arr.name);
    if (ord.matches.length > 0) {
      order = 'arr_exact_ordered';
      matches = ord.matches;
      preferred = ord.preferred;
    } else {
      const unord = lookupContractsByMembers(index, arr.elements, false, arr.name);
      if (unord.matches.length > 0) {
        order = 'arr_exact_reordered';
        matches = unord.matches;
        preferred = unord.preferred;
      }
    }
  }
  const affinity = hasUniqueAffinity(arr.name, matches, preferred);
  const chosen = preferred ?? (matches.length === 1 ? matches[0]! : null);
  const allowlisted = isAllowlistedForMatches(allow, normPath, arr.name, matches, chosen);
  const verdict = tsMemberArrayVerdict(
    order,
    affinity,
    arr.elements.length >= DEFAULT_CONTRACT_MIN_MEMBERS,
    isPolicyShapedName(arr.name),
    arr.typedByContract,
    allowlisted,
  );
  if (verdict !== 'array_replace_suggested' && verdict !== 'array_advisory') return;
  const sev = tsContractCloneSeverity(memberMode, verdict === 'array_advisory' || chosen === null);
  if (sev === 'sev_skip') return;
  const message = buildW526Message(arr, order, verdict, normPath, matches, chosen, tsAppCfg, ownedFolders, ctx, barrelRuleDirs);
  const diag = makeDiagnostic('W526', filePath, spanFromTsNode(sf, arr.nameNode), message, {
    severity: sev === 'sev_error' ? 'error' : 'warning',
    ...(chosen !== null ? { area: chosen.area } : {}),
  });
  diags.push(attachContractRatchetKey(diag, makeRatchetKey('W526', normPath, arr.scopePrefix, arr.name, matches, chosen)));
}

/** Detects handwritten TS literal unions (`W525`) and member arrays (`W526`) duplicating generated contracts. */
export function analyzeTsContractDuplicates(
  ctx: TargetAnalysisContext,
  codegenDirs: readonly string[],
  lockMap: ReadonlyMap<string, string> | null,
  sourceCache: TsSourceCache,
  diags: Diagnostic[],
): void {
  const tsCfg = ctx.config.codegen.ts;
  const tsAppCfg = tsCfg?.features?.includes('app') ? tsCfg : undefined;
  if (tsAppCfg === undefined && !tsCfg?.features?.includes('zod')) return;
  const typeMode = toSpecCloneMode(ctx.config.hygiene.generated_type_clones);
  const memberMode = toSpecCloneMode(ctx.config.hygiene.generated_member_clones);
  if (typeMode === 'unused_pub_off' && memberMode === 'unused_pub_off') return;

  const index = buildTsGeneratedContractIndex(ctx.program, ctx.config);
  const v09Index = buildV09ContractMetaIndex(ctx.program, ctx.config, index);
  const hasV09Targets =
    v09Index.recordsByFieldSet.size > 0 ||
    v09Index.unionsByTagSet.size > 0 ||
    v09Index.lattices.length > 0 ||
    v09Index.finiteByMembership.size > 0;
  if (index.contracts.length === 0 && !hasV09Targets) return;

  const allow = buildTsContractAllowlist(ctx.config);
  const ownedFolders = buildOwnedFolders(ctx);
  const barrelRules =
    ctx.config.boundaries.barrel_rules ??
    (ctx.config.boundaries.barrel !== undefined ? [{ file: ctx.config.boundaries.barrel, folders: [], except: [] }] : []);
  const barrelRuleDirs: BarrelRuleDirs[] = barrelRules.map(rule => {
    const dirs = new Set<string>();
    for (const file of ctx.files) {
      const np = toPosixPath(file.path);
      const dir = pathPosix.dirname(np);
      if (dir === '.' || dir === '' || pathPosix.basename(np) !== rule.file) continue;
      if (rule.folders.length === 0 || rule.folders.some(p => matchesOwnedPathPattern(dir, p) || matchesOwnedPathPattern(`${dir}/`, p))) {
        dirs.add(dir);
      }
    }
    return { rule, dirs };
  });
  const contractTypeNames = new Set<string>();
  for (const c of index.contracts) {
    for (const em of c.emissions) {
      contractTypeNames.add(em.typeExport);
      contractTypeNames.add(`${em.typeExport}Wire`);
      contractTypeNames.add(`${em.typeExport}Domain`);
    }
  }
  const { test_patterns } = ctx.config.hygiene;

  for (const file of ctx.files) {
    if (!/\.(ts|tsx|mts|cts)$/.test(file.path) || /\.d\.[cm]?ts$/.test(file.path)) continue;
    const normPath = toPosixPath(file.path);
    if (normPath.startsWith('node_modules/') || normPath.includes('/node_modules/')) continue;
    if (isGeneratedHygieneExempt(normPath, file.content, ctx.config, codegenDirs, lockMap)) continue;
    if (isGeneratedV09Suffix(normPath)) continue;
    if (tsCfg?.zod_file_suffix !== undefined && normPath.endsWith(tsCfg.zod_file_suffix)) continue;
    if (test_patterns.some(pat => matchesGlobPattern(normPath, pat))) continue;

    const sf = sourceCache.get(normPath, file.content);
    if (tsAppCfg !== undefined) {
      const extracted = extractFileContractCandidates(sf, contractTypeNames);
      if (typeMode !== 'unused_pub_off') {
        for (const decl of extracted.types) {
          checkTypeCandidate(decl, file.path, normPath, sf, index, allow, tsAppCfg, ownedFolders, ctx, barrelRuleDirs, typeMode, diags);
        }
      }
      if (memberMode !== 'unused_pub_off') {
        for (const arr of extracted.arrays) {
          checkArrayCandidate(arr, file.path, normPath, sf, index, allow, tsAppCfg, ownedFolders, ctx, barrelRuleDirs, memberMode, diags);
        }
      }
    }
    checkFileV09ContractDuplicates(
      file.path,
      normPath,
      sf,
      index,
      v09Index,
      allow,
      typeMode,
      memberMode,
      diags,
      tsCfg?.file_suffix,
      tsCfg?.zod_file_suffix,
    );
  }
}
