import { areaObligationsForOrigin } from './canon_core.rules.canon.ts';
import { findNearClonePairsIndexed, groupExactClones } from './clone-groups.ts';
import type { CanonConfig } from './config.ts';
import { makeDiagnostic, makeSpan, type Diagnostic } from './diagnostics.ts';
import { fileForSpan, type ProgramEnv } from './env.ts';
import { getOrLowerArea } from './ir/lower.ts';
import { extractAreaIrSkeletons, type CanonDeclSkeleton } from './ir/skeleton.ts';
import { toPosixPath } from './paths.ts';
import { attachCloneMembers } from './hygiene-ratchet.ts';
import { clauseMatchesTarget } from './target.ts';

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
          if (cand.endsWith('.js')) {
            out.add(`${cand.slice(0, -3)}.ts`);
            out.add(`${cand.slice(0, -3)}.tsx`);
          } else if (cand.endsWith('.jsx')) {
            out.add(`${cand.slice(0, -4)}.tsx`);
          } else if (cand.endsWith('.mjs')) {
            out.add(`${cand.slice(0, -4)}.mts`);
          } else if (cand.endsWith('.cjs')) {
            out.add(`${cand.slice(0, -4)}.cts`);
          }
        }
      }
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
  const diags: Diagnostic[] = [];
  const { max_spec_lines, min_clone_nodes, min_canon_clone_nodes, clone_allowlist } = config.hygiene;

  if (max_spec_lines !== undefined) {
    for (const area of program.areaOrder) {
      if (!areaObligationsForOrigin(area.origin).check_hygiene) continue;
      for (const specFile of area.files) {
        const raw = contents.get(specFile);
        if (raw === undefined) continue;
        const lines = countLines(raw);
        if (lines > max_spec_lines) {
          const span = makeSpan({ line: max_spec_lines + 1, col: 1, offset: 0 }, { line: lines, col: 1, offset: raw.length });
          diags.push(
            makeDiagnostic('W514', specFile, span, `Spec file "${specFile}" has ${lines} lines (limit ${max_spec_lines}).`, {
              severity: 'warning',
              area: area.areaName,
            }),
          );
        }
      }
    }
  }

  const canonMinNodes =
    min_canon_clone_nodes ?? (min_clone_nodes !== undefined ? Math.max(15, Math.floor(min_clone_nodes / 2)) : undefined);
  if (canonMinNodes !== undefined) {
    const skeletons: CanonDeclSkeleton[] = [];
    for (const area of program.areaOrder) {
      if (!areaObligationsForOrigin(area.origin).check_hygiene) continue;
      const irArea = getOrLowerArea(area, program);
      skeletons.push(...extractAreaIrSkeletons(span => fileForSpan(area, span), irArea));
    }
    const allowSet = new Set(clone_allowlist ?? []);
    const exactGroups = groupExactClones(skeletons, canonMinNodes, allowSet);
    for (const grp of exactGroups) {
      const a = grp.members[0]!;
      const peers = grp.members
        .slice(1, 4)
        .map(m => `"${m.area}::${m.name}" in "${m.file}:${m.line}"`)
        .join(', ');
      const message =
        grp.members.length === 2
          ? `Duplicate .canon AST (${a.nodeCount} nodes): "${a.area}::${a.name}" in "${a.file}:${a.line}" matches ${peers}.`
          : `Duplicate .canon AST (${a.nodeCount} nodes, ${grp.members.length} occurrences): "${a.area}::${a.name}" in "${a.file}:${a.line}" matches ${peers}${grp.members.length > 4 ? `, and ${grp.members.length - 4} more` : ''}.`;
      diags.push(
        attachCloneMembers(
          makeDiagnostic('W515', a.file, makeSpan({ line: a.line, col: 1, offset: 0 }, { line: a.endLine, col: 1, offset: 0 }), message, {
            severity: 'warning',
            area: a.area,
          }),
          grp.members.map(m => `${m.file}::${m.area}::${m.name}`),
        ),
      );
    }

    const nearPct = config.hygiene.near_clone_pct;
    if (nearPct !== undefined) {
      const nearPairs = findNearClonePairsIndexed(skeletons, {
        minNodes: canonMinNodes,
        minSimilarity: nearPct / 100,
        minSizeRatio: 0.75,
        allowSet,
      });
      for (const pair of nearPairs) {
        const pct = Math.round(pair.similarity * 100);
        diags.push(
          attachCloneMembers(
            makeDiagnostic(
              'W515',
              pair.a.file,
              makeSpan({ line: pair.a.line, col: 1, offset: 0 }, { line: pair.a.endLine, col: 1, offset: 0 }),
              `Near-duplicate .canon AST (${pct}% similar, ${pair.a.nodeCount}/${pair.b.nodeCount} nodes): "${pair.a.area}::${pair.a.name}" in "${pair.a.file}:${pair.a.line}" resembles "${pair.b.area}::${pair.b.name}" in "${pair.b.file}:${pair.b.line}".`,
              { severity: 'warning', area: pair.a.area },
            ),
            [`${pair.a.file}::${pair.a.area}::${pair.a.name}`, `${pair.b.file}::${pair.b.area}::${pair.b.name}`],
          ),
        );
      }
    }
  }

  return diags;
}
