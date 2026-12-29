import type { TypeExpr } from './ast.ts';
import { areaObligationsForOrigin } from './canon_core.rules.canon.ts';
import { scanClonesProgressive, selectProgressiveBand } from './clone-groups.ts';
import type { CanonConfig } from './config.ts';
import { shouldUseProgressiveBands } from './config-hygiene.ts';
import { makeDiagnostic, makeSpan, type Diagnostic } from './diagnostics.ts';
import { fileForSpan, type AreaEnv, type ProgramEnv } from './env.ts';
import { getOrLowerArea } from './ir/lower.ts';
import { extractAreaIrSkeletons, type CanonDeclSkeleton } from './ir/skeleton.ts';
import type { IrLaw, IrRule } from './ir/types.ts';
import { toPosixPath } from './paths.ts';
import { BUILTIN_TYPE_NAMES, unwrapType, type SemType } from './types.ts';
import { attachCloneMembers } from './hygiene-ratchet.ts';
import { checkAntiUnifyHygiene } from './hygiene/anti-unify.ts';
import { checkDomainOpacityHygiene } from './hygiene/domain-opacity.ts';
import { checkExamplesWitnessHygiene } from './hygiene/examples-witness.ts';
import { checkSpecModelingHygiene } from './hygiene/spec-modeling.ts';
import { checkLawRecitationHygiene } from './hygiene/law-recitation.ts';
import { checkSpecIslandsHygiene } from './hygiene/spec-islands.ts';
import { clauseMatchesTarget } from './target.ts';

export {
  checkAntiUnifyHygiene,
  checkDomainOpacityHygiene,
  checkExamplesWitnessHygiene,
  checkLawRecitationHygiene,
  checkSpecIslandsHygiene,
  checkSpecModelingHygiene,
};

/** Counts lines using POSIX newline semantics (trailing newline does not start an empty line). */
export function countLines(content: string): number {
  if (content.length === 0) return 0;
  const trimmed = content.endsWith('\r\n') ? content.slice(0, -2) : content.endsWith('\n') ? content.slice(0, -1) : content;
  if (trimmed.length === 0) return 1;
  return trimmed.split(/\r?\n/).length;
}

function resolveRelativePosixDirFile(fromFile: string, relSpec: string): string | null {
  if (!relSpec.startsWith('.')) return null;
  const dirParts = toPosixPath(fromFile).split('/').slice(0, -1);
  for (const seg of relSpec.replace(/\\/g, '/').split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') {
      if (dirParts.length === 0) return null;
      dirParts.pop();
    } else {
      dirParts.push(seg);
    }
  }
  return dirParts.join('/');
}

/** Expands `.js`/`.jsx`/`.mjs`/`.cjs` import specifiers to their corresponding TypeScript source extensions. */
export function appendTsJsSourceAliases(cand: string, add: (path: string) => void): void {
  if (cand.endsWith('.js')) {
    add(`${cand.slice(0, -3)}.ts`);
    add(`${cand.slice(0, -3)}.tsx`);
  } else if (cand.endsWith('.jsx')) {
    add(`${cand.slice(0, -4)}.tsx`);
  } else if (cand.endsWith('.mjs')) {
    add(`${cand.slice(0, -4)}.mts`);
  } else if (cand.endsWith('.cjs')) {
    add(`${cand.slice(0, -4)}.cts`);
  }
}

/**
 * Resolves all workspace-relative file paths referenced by `binds adapter` clauses
 * (e.g. for `max_adapter_lines` enforcement and adapter AST clone scanning).
 */
export function collectBoundAdapterCandidatePaths(program: ProgramEnv, targetOrIsPython: boolean | string = false): ReadonlySet<string> {
  const activeTarget =
    typeof targetOrIsPython === 'string'
      ? targetOrIsPython === 'rs' || targetOrIsPython === 'rust'
        ? 'rust'
        : targetOrIsPython === 'py' || targetOrIsPython === 'python'
          ? 'python'
          : 'typescript'
      : targetOrIsPython
        ? 'python'
        : 'typescript';
  const isPython = activeTarget === 'python';
  const isRust = activeTarget === 'rust';
  const out = new Set<string>();
  const exts = isPython
    ? ['', '.py', '/__init__.py']
    : isRust
      ? ['', '.rs', '/mod.rs']
      : ['', '.ts', '.tsx', '.mts', '.cts', '.js', '.mjs', '/index.ts'];
  const extRe = isPython ? /\.(py|pyi)$/i : isRust ? /\.rs$/i : /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/i;
  for (const area of program.areaOrder) {
    if (!areaObligationsForOrigin(area.origin).check_binds) continue;
    for (const clause of area.header.clauses) {
      if (clause.kind !== 'binds_adapter') continue;
      if (!clauseMatchesTarget(clause.forTarget?.name, activeTarget)) continue;
      const spec = clause.endpoint.module.value;
      const rel = resolveRelativePosixDirFile(area.file, spec) ?? toPosixPath(spec);
      if (rel.length === 0) continue;
      const candidates = [rel];
      if (isPython && !spec.includes('/') && !spec.startsWith('.') && spec.includes('.')) {
        const modPath = spec.replace(/\./g, '/');
        candidates.push(modPath, `src/${modPath}`);
      } else if (isRust && spec.includes('::')) {
        const modPath = spec.replace(/^crate::/, '').replaceAll('::', '/');
        if (modPath.length > 0) candidates.push(modPath, `src/${modPath}`);
      }
      for (const cand of candidates) {
        const hasExt = extRe.test(cand);
        for (const ext of exts) {
          if (ext.length > 0 && hasExt) continue;
          out.add(`${cand}${ext}`);
        }
        if (!isPython && !isRust) {
          appendTsJsSourceAliases(cand, p => out.add(p));
        }
      }
    }
  }
  return out;
}

/**
 * Returns `true` when `spec_hygiene_allowlist` suppresses a finding for `areaName::declName`
 * (supports `"area::decl"`, `"area::decl::W528"`, `"W528::area::decl"`, or `"W528"`).
 */
export function isSpecHygieneAllowlisted(
  allowlist: readonly string[] | undefined,
  areaName: string,
  declName: string,
  code: string,
): boolean {
  if (allowlist === undefined || allowlist.length === 0) return false;
  const unqualified = `${areaName}::${declName}`;
  const withCode = `${areaName}::${declName}::${code}`;
  const codePrefix = `${code}::${areaName}::${declName}`;
  const pipePrefix = `${code}|${unqualified}`;
  for (const entry of allowlist) {
    if (entry === unqualified || entry === withCode || entry === codePrefix || entry === pipePrefix || entry === code) {
      return true;
    }
  }
  return false;
}

interface LawSubsetMeta {
  readonly parentSig: string;
  readonly exceedsW415Cap: boolean;
}

function getLawSubsetMeta(law: IrLaw, program: ProgramEnv): LawSubsetMeta | null {
  const subsetVars = law.quantifiers.filter(q => q.kind === 'vars' && q.varType.kind === 'subset');
  if (subsetVars.length === 0) return null;
  const parentSig = subsetVars
    .map(q => (q.kind === 'vars' && q.varType.kind === 'subset' ? `${q.varType.parentEnum.area}::${q.varType.parentEnum.name}` : ''))
    .join(',');
  let exceedsW415Cap = false;
  if (subsetVars.length >= 2) {
    let product = 1;
    let valid = true;
    for (const q of subsetVars) {
      if (q.kind !== 'vars' || q.varType.kind !== 'subset') continue;
      let count = q.varType.parentMembers?.length;
      if (count === undefined) {
        const entry = program.areas.get(q.varType.parentEnum.area)?.types.get(q.varType.parentEnum.name);
        if (entry?.semType.kind === 'enum') count = entry.semType.members.length;
      }
      if (count === undefined) {
        valid = false;
        break;
      }
      product *= count;
    }
    exceedsW415Cap = valid && product > 256;
  }
  return { parentSig, exceedsW415Cap };
}

function isSubsetCapExemptLawPair(a: CanonDeclSkeleton, b: CanonDeclSkeleton, lawMetaByKey: ReadonlyMap<string, LawSubsetMeta>): boolean {
  if (a.kind !== 'law' || b.kind !== 'law' || a.area !== b.area) return false;
  const ma = lawMetaByKey.get(`${a.area}::${a.name}`);
  const mb = lawMetaByKey.get(`${b.area}::${b.name}`);
  return ma !== undefined && mb !== undefined && ma.exceedsW415Cap && mb.exceedsW415Cap && ma.parentSig === mb.parentSig;
}

function getCrossAreaRuleKey(s: CanonDeclSkeleton): string | undefined {
  return (s as CanonDeclSkeleton & { readonly crossAreaRuleKey?: string }).crossAreaRuleKey;
}

function formatClonePeers(members: readonly CanonDeclSkeleton[]): string {
  return members
    .slice(1, 4)
    .map(m => `"${m.area}::${m.name}" in "${m.file}:${m.line}"`)
    .join(', ');
}

function collectNominalKeysFromSemType(t: SemType, out: Set<string>, seen: Set<SemType>): void {
  if (seen.has(t)) return;
  seen.add(t);
  if (t.kind === 'refined_alias') {
    out.add(`${t.area}::${t.name}`);
    collectNominalKeysFromSemType(t.base, out, seen);
    return;
  }
  const u = unwrapType(t);
  if (u !== t) {
    collectNominalKeysFromSemType(u, out, seen);
    return;
  }
  switch (u.kind) {
    case 'enum':
    case 'lattice':
    case 'union':
    case 'entity':
    case 'atom':
    case 'opaque':
      out.add(`${u.area}::${u.name}`);
      return;
    case 'subset':
      out.add(`${u.parentEnum.area}::${u.parentEnum.name}`);
      return;
    case 'record':
      if (u.area !== undefined && u.name !== undefined) out.add(`${u.area}::${u.name}`);
      for (const ft of u.fields.values()) collectNominalKeysFromSemType(ft, out, seen);
      return;
    case 'option':
    case 'list':
    case 'set':
      collectNominalKeysFromSemType(u.elem, out, seen);
      return;
    case 'result':
      collectNominalKeysFromSemType(u.ok, out, seen);
      collectNominalKeysFromSemType(u.err, out, seen);
      return;
    case 'map':
      collectNominalKeysFromSemType(u.key, out, seen);
      collectNominalKeysFromSemType(u.value, out, seen);
      return;
    case 'tuple':
      for (const el of u.elems) collectNominalKeysFromSemType(el, out, seen);
      return;
    default:
      return;
  }
}

function collectNominalKeysFromTypeExpr(te: TypeExpr, area: AreaEnv, program: ProgramEnv, out: Set<string>): void {
  if (te.kind === 'tuple') {
    for (const el of te.elems) collectNominalKeysFromTypeExpr(el, area, program, out);
    return;
  }
  if (te.kind === 'inline_record') {
    for (const f of te.fields) collectNominalKeysFromTypeExpr(f.type, area, program, out);
    return;
  }
  if (te.kind === 'inline_subset') {
    const qArea = te.enumRef.area?.name;
    if (qArea !== undefined) {
      out.add(`${qArea}::${te.enumRef.name.name}`);
    } else {
      const local = area.types.get(te.enumRef.name.name) ?? area.importedTypes.get(te.enumRef.name.name);
      if (local !== undefined) out.add(`${local.area}::${local.name}`);
    }
    return;
  }
  for (const arg of te.typeArgs) collectNominalKeysFromTypeExpr(arg, area, program, out);
  const name = te.ref.name.name;
  if (te.ref.area === undefined && BUILTIN_TYPE_NAMES.has(name)) return;
  if (te.ref.area !== undefined) {
    const targetArea = program.areas.get(te.ref.area.name);
    const entry = targetArea?.types.get(name);
    out.add(entry !== undefined ? `${entry.area}::${entry.name}` : `${te.ref.area.name}::${name}`);
    return;
  }
  const entry = area.types.get(name) ?? area.importedTypes.get(name);
  if (entry !== undefined) out.add(`${entry.area}::${entry.name}`);
}

function collectRuleNominalDomainTypes(rule: IrRule, area: AreaEnv, program: ProgramEnv): ReadonlySet<string> {
  const out = new Set<string>();
  const seen = new Set<SemType>();
  for (const p of rule.params) collectNominalKeysFromSemType(p.type, out, seen);
  collectNominalKeysFromSemType(rule.returnType, out, seen);
  const decl = area.callables.get(rule.name);
  if (decl?.kind === 'rule') {
    for (const p of decl.decl.params) collectNominalKeysFromTypeExpr(p.type, area, program, out);
    collectNominalKeysFromTypeExpr(decl.decl.returnType, area, program, out);
  }
  return out;
}

function shareNominalDomainType(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a.size === 0 || b.size === 0) return false;
  for (const k of a) {
    if (b.has(k)) return true;
  }
  return false;
}

function splitCrossAreaClustersByDomainType(
  members: readonly CanonDeclSkeleton[],
  canonMinNodes: number,
  ruleDomainTypes: ReadonlyMap<string, ReadonlySet<string>>,
): CanonDeclSkeleton[][] {
  if (members[0]!.nodeCount >= canonMinNodes) return [[...members]];
  const visited = new Set<number>();
  const clusters: CanonDeclSkeleton[][] = [];
  for (let i = 0; i < members.length; i++) {
    if (visited.has(i)) continue;
    const comp: CanonDeclSkeleton[] = [];
    const queue = [i];
    visited.add(i);
    while (queue.length > 0) {
      const idx = queue.pop()!;
      const cur = members[idx]!;
      comp.push(cur);
      const curTypes = ruleDomainTypes.get(`${cur.area}::${cur.name}`);
      if (curTypes === undefined || curTypes.size === 0) continue;
      for (let j = 0; j < members.length; j++) {
        if (visited.has(j)) continue;
        const other = members[j]!;
        const otherTypes = ruleDomainTypes.get(`${other.area}::${other.name}`);
        if (otherTypes !== undefined && shareNominalDomainType(curTypes, otherTypes)) {
          visited.add(j);
          queue.push(j);
        }
      }
    }
    clusters.push(comp);
  }
  return clusters;
}

function crossAreaRuleCloneDiags(
  skeletons: readonly CanonDeclSkeleton[],
  allowSet: ReadonlySet<string>,
  reportedExactKeys: ReadonlySet<string>,
  canonMinNodes: number,
  ruleDomainTypes: ReadonlyMap<string, ReadonlySet<string>>,
  tierNote = '',
): Diagnostic[] {
  const buckets = new Map<string, CanonDeclSkeleton[]>();
  for (const s of skeletons) {
    if (s.kind !== 'rule') continue;
    if (allowSet.has(`${s.area}::${s.name}`) || allowSet.has(s.name)) continue;
    const key = getCrossAreaRuleKey(s);
    if (key === undefined) continue;
    let list = buckets.get(key);
    if (list === undefined) {
      list = [];
      buckets.set(key, list);
    }
    list.push(s);
  }
  const out: Diagnostic[] = [];
  for (const rawMembers of buckets.values()) {
    if (rawMembers.every(m => m.nodeCount < 6)) continue;
    for (const members of splitCrossAreaClustersByDomainType(rawMembers, canonMinNodes, ruleDomainTypes)) {
      if (members.every(m => m.nodeCount < 6)) continue;
      const distinctAreas = new Set(members.map(m => m.area));
      if (distinctAreas.size < 2) continue;
      const sig = members
        .map(m => `${m.file}::${m.area}::${m.name}`)
        .sort()
        .join('|');
      if (reportedExactKeys.has(sig)) continue;
      const a = members[0]!;
      const peers = formatClonePeers(members);
      const message =
        members.length === 2
          ? `Cross-area duplicate rule logic (${a.nodeCount} nodes)${tierNote}: "${a.area}::${a.name}" in "${a.file}:${a.line}" matches ${peers}.`
          : `Cross-area duplicate rule logic (${a.nodeCount} nodes, ${members.length} occurrences)${tierNote}: "${a.area}::${a.name}" in "${a.file}:${a.line}" matches ${peers}${members.length > 4 ? `, and ${members.length - 4} more` : ''}.`;
      out.push(
        attachCloneMembers(
          makeDiagnostic('W515', a.file, makeSpan({ line: a.line, col: 1, offset: 0 }, { line: a.endLine, col: 1, offset: 0 }), message, {
            severity: 'warning',
            area: a.area,
          }),
          members.map(m => `${m.file}::${m.area}::${m.name}`),
        ),
      );
    }
  }
  return out;
}

/**
 * Checks `.canon` spec line budgets (`[hygiene].max_spec_lines`, `W514`) and
 * deep alpha-normalized IR exact & near-clone detection across `rule`/`grid`/`action`/`query` (`W515`).
 */
export function analyzeCanonSpecHygiene(
  program: ProgramEnv,
  config: CanonConfig,
  contents: ReadonlyMap<string, string>,
): readonly Diagnostic[] {
  if (config.hygiene.preset === 'none') return [];
  const diags: Diagnostic[] = [];
  const progressive = shouldUseProgressiveBands(config.hygiene);
  const { max_spec_lines, clone_mode, clone_steps, min_clone_nodes, min_canon_clone_nodes, near_clone_pct, clone_allowlist } =
    config.hygiene;

  if (max_spec_lines !== undefined) {
    const overLines: { specFile: string; areaName: string; lines: number; rawLen: number }[] = [];
    for (const area of program.areaOrder) {
      if (!areaObligationsForOrigin(area.origin).check_hygiene) continue;
      for (const specFile of area.files) {
        const raw = contents.get(specFile);
        if (raw === undefined) continue;
        const lines = countLines(raw);
        if (lines > max_spec_lines) {
          overLines.push({ specFile, areaName: area.areaName, lines, rawLen: raw.length });
        }
      }
    }
    const band = selectProgressiveBand(overLines, x => x.lines, [600, 500, 400], max_spec_lines, progressive);
    const tierNote = band.activeTier > band.floorTier ? ` [tier >= ${band.activeTier} lines, floor ${band.floorTier}]` : '';
    for (const item of band.items) {
      const span = makeSpan({ line: max_spec_lines + 1, col: 1, offset: 0 }, { line: item.lines, col: 1, offset: item.rawLen });
      diags.push(
        makeDiagnostic(
          'W514',
          item.specFile,
          span,
          `Spec file "${item.specFile}" has ${item.lines} lines (limit ${max_spec_lines})${tierNote}.`,
          { severity: 'warning', area: item.areaName },
        ),
      );
    }
  }

  const cloneMode = clone_mode ?? 'progressive';
  const canonDisabled = cloneMode === 'off' || min_clone_nodes === 0 || min_canon_clone_nodes === 0;
  const canonMinNodes = canonDisabled
    ? undefined
    : (min_canon_clone_nodes ?? (min_clone_nodes !== undefined ? Math.max(15, Math.floor(min_clone_nodes / 2)) : 25));
  if (canonMinNodes !== undefined && canonMinNodes > 0) {
    const skeletons: CanonDeclSkeleton[] = [];
    const lawMetaByKey = new Map<string, LawSubsetMeta>();
    const ruleDomainTypes = new Map<string, ReadonlySet<string>>();
    for (const area of program.areaOrder) {
      if (!areaObligationsForOrigin(area.origin).check_hygiene) continue;
      const irArea = getOrLowerArea(area, program);
      skeletons.push(...extractAreaIrSkeletons(span => fileForSpan(area, span), irArea));
      for (const law of irArea.laws) {
        const meta = getLawSubsetMeta(law, program);
        if (meta !== null) lawMetaByKey.set(`${irArea.areaName}::${law.name}`, meta);
      }
      for (const rule of irArea.rules) {
        ruleDomainTypes.set(`${irArea.areaName}::${rule.name}`, collectRuleNominalDomainTypes(rule, area, program));
      }
    }
    const allowSet = new Set(clone_allowlist ?? []);
    const reportedExactKeys = new Set<string>();
    const canonSteps = clone_steps ?? [40, 35, 30, 25];
    const scanResult = scanClonesProgressive(skeletons, {
      mode: cloneMode,
      steps: canonSteps,
      floorMinNodes: canonMinNodes,
      nearClonePct: near_clone_pct ?? 80,
      minSizeRatio: 0.75,
      allowSet,
      filterExactGroup: members => {
        const kept: CanonDeclSkeleton[] = [];
        for (const m of members) {
          if (kept.some(prev => isSubsetCapExemptLawPair(prev, m, lawMetaByKey))) continue;
          kept.push(m);
        }
        return kept;
      },
      filterNearPair: pair => !isSubsetCapExemptLawPair(pair.a, pair.b, lawMetaByKey),
    });
    const tierNote =
      scanResult.activeTier > scanResult.floorTier ? ` [tier >= ${scanResult.activeTier} nodes, floor ${scanResult.floorTier}]` : '';

    for (const grp of scanResult.exactGroups) {
      const kept = grp.members;
      if (kept.length < 2) continue;
      const a = kept[0]!;
      const peers = formatClonePeers(kept);
      const message =
        kept.length === 2
          ? `Duplicate .canon AST (${a.nodeCount} nodes)${tierNote}: "${a.area}::${a.name}" in "${a.file}:${a.line}" matches ${peers}.`
          : `Duplicate .canon AST (${a.nodeCount} nodes, ${kept.length} occurrences)${tierNote}: "${a.area}::${a.name}" in "${a.file}:${a.line}" matches ${peers}${kept.length > 4 ? `, and ${kept.length - 4} more` : ''}.`;
      const memberKeys = kept.map(m => `${m.file}::${m.area}::${m.name}`);
      reportedExactKeys.add([...memberKeys].sort().join('|'));
      diags.push(
        attachCloneMembers(
          makeDiagnostic('W515', a.file, makeSpan({ line: a.line, col: 1, offset: 0 }, { line: a.endLine, col: 1, offset: 0 }), message, {
            severity: 'warning',
            area: a.area,
          }),
          memberKeys,
        ),
      );
    }

    diags.push(...crossAreaRuleCloneDiags(skeletons, allowSet, reportedExactKeys, scanResult.activeTier, ruleDomainTypes, tierNote));

    for (const pair of scanResult.nearPairs) {
      const pct = Math.round(pair.similarity * 100);
      diags.push(
        attachCloneMembers(
          makeDiagnostic(
            'W515',
            pair.a.file,
            makeSpan({ line: pair.a.line, col: 1, offset: 0 }, { line: pair.a.endLine, col: 1, offset: 0 }),
            `Near-duplicate .canon AST (${pct}% similar, ${pair.a.nodeCount}/${pair.b.nodeCount} nodes)${tierNote}: "${pair.a.area}::${pair.a.name}" in "${pair.a.file}:${pair.a.line}" resembles "${pair.b.area}::${pair.b.name}" in "${pair.b.file}:${pair.b.line}".`,
            { severity: 'warning', area: pair.a.area },
          ),
          [`${pair.a.file}::${pair.a.area}::${pair.a.name}`, `${pair.b.file}::${pair.b.area}::${pair.b.name}`],
        ),
      );
    }
  }

  diags.push(...checkLawRecitationHygiene(program, config));
  diags.push(...checkSpecIslandsHygiene(program, config));
  diags.push(...checkDomainOpacityHygiene(program, config));
  diags.push(...checkAntiUnifyHygiene(program, config));
  diags.push(...checkExamplesWitnessHygiene(program, config));
  diags.push(...checkSpecModelingHygiene(program, config));

  return diags;
}
