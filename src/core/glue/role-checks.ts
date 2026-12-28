/**
 * Shared pure glue role boundary, budget (`W829`), and structural role evidence (`E826`) evaluators.
 *
 * Pure module: zero `node:*`, `bun:*`, or `typescript` imports.
 */

import type { ForbidImportRule, GlueRoleConfigKey, GlueRolesBoundaryConfig } from '../config-boundaries.ts';
import { resolveEffectiveGlueBudgets, type HygieneConfig, type HygienePresetMode, type SpecStrictnessMode } from '../config-hygiene.ts';
import type { HygienePreset, SpecStrictnessProfile } from '../canon_guardrails.types.canon.ts';
import { makeDiagnostic, makeSpan, type Diagnostic, type Severity, type Span } from '../diagnostics.ts';
import { attachCodeHygieneRatchetKey } from '../hygiene-ratchet.ts';
import { matchesOwnedPathPattern } from '../paths.ts';
import {
  checkBarrelImport,
  checkRoleExport,
  classifyGlueBudget,
  classifyGlueRoleEvidence,
  classifyGlueRolePackageImport,
  glueStrictness,
  importsAny,
  requiredExport,
} from './canon_glue_ownership.rules.canon.ts';
import type {
  ExportEvidence,
  GlueEvidenceKind,
  GluePackageImportVerdict,
  GlueRole,
  GlueRoleKind,
  RoleEvidenceVerdict,
} from './canon_glue_ownership.types.canon.ts';
import {
  formatCanonicalGlueRole,
  glueRoleKey,
  matchGlueOwnershipForPath,
  roleAstKindToCanonical,
  type GlueOwnershipEntry,
  type GlueOwnershipIndex,
} from './ownership-index.ts';

export type { ExportEvidence, GlueEvidenceKind, GluePackageImportVerdict, RoleEvidenceVerdict };

export interface GluePackageBoundaryResult {
  readonly verdict: GluePackageImportVerdict;
  readonly matchedRoles: readonly GlueRoleKind[];
  readonly offendingPackage?: string;
}

export interface GlueRoleEvidenceObservation {
  readonly entry: GlueOwnershipEntry;
  readonly declared: GlueRole;
  readonly resolved: GlueRole;
  readonly symbol: ExportEvidence;
  readonly evidence: GlueEvidenceKind;
  readonly analysisSupported: boolean;
  readonly detail?: string;
}

export interface TargetGlueImportRef {
  readonly specifier: string;
  readonly span: Span;
}

export interface TargetGlueFileImports {
  readonly filePath: string;
  readonly imports: readonly TargetGlueImportRef[];
  readonly bannedPackages: readonly string[];
}

const NODE_BUILTIN_ROOTS = new Set([
  'assert',
  'async_hooks',
  'buffer',
  'child_process',
  'cluster',
  'console',
  'constants',
  'crypto',
  'dgram',
  'diagnostics_channel',
  'dns',
  'domain',
  'events',
  'fs',
  'http',
  'http2',
  'https',
  'inspector',
  'module',
  'net',
  'os',
  'path',
  'perf_hooks',
  'process',
  'punycode',
  'querystring',
  'readline',
  'repl',
  'sqlite',
  'stream',
  'string_decoder',
  'sys',
  'test',
  'timers',
  'tls',
  'trace_events',
  'tty',
  'url',
  'util',
  'v8',
  'vm',
  'wasi',
  'worker_threads',
  'zlib',
]);

function matchRawPackagePattern(specifier: string, pattern: string): boolean {
  if (!pattern.includes('*')) {
    return specifier === pattern || specifier.startsWith(`${pattern}/`);
  }
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replaceAll('*', '.*');
  return new RegExp(`^${escaped}$`).test(specifier);
}

/** Checks whether a package specifier matches a configured package pattern (subpath, wildcard, and `node:` builtin aware). */
export function packageMatchesRule(specifier: string, pattern: string): boolean {
  if (matchRawPackagePattern(specifier, pattern)) {
    return true;
  }
  const specBare = specifier.startsWith('node:') ? specifier.slice(5) : specifier;
  const specRoot = specBare.split('/')[0] ?? specBare;
  const isSpecNodeBuiltin = specifier.startsWith('node:') || NODE_BUILTIN_ROOTS.has(specBare) || NODE_BUILTIN_ROOTS.has(specRoot);
  if (!isSpecNodeBuiltin) {
    return false;
  }
  const patBare = pattern.startsWith('node:') ? pattern.slice(5) : pattern;
  const patRoot = patBare.split('/')[0] ?? patBare;
  const isPatNodeBuiltin = pattern.startsWith('node:') || NODE_BUILTIN_ROOTS.has(patBare) || NODE_BUILTIN_ROOTS.has(patRoot);
  if (!isPatNodeBuiltin) {
    return false;
  }
  return matchRawPackagePattern(specBare, patBare);
}

/** Collects active `forbid_imports` packages applying to `filePath` (shared across targets). */
export function collectActiveForbidPackages(forbidImports: readonly ForbidImportRule[] | undefined, filePath: string): readonly string[] {
  if (forbidImports === undefined || forbidImports.length === 0) return [];
  const out = new Set<string>();
  for (const r of forbidImports) {
    const inFolders = r.folders.some(f => matchesOwnedPathPattern(filePath, f));
    const inExcept = r.except.some(e => matchesOwnedPathPattern(filePath, e));
    if (inFolders && !inExcept) {
      for (const p of r.packages) out.add(p);
    }
  }
  return [...out];
}

/** Collects all role-restricted package patterns and which roles grant each package. */
export function collectGlueRolePackageGrants(glueRoles: GlueRolesBoundaryConfig | undefined): {
  readonly restrictedPatterns: readonly string[];
  readonly grantsByPattern: ReadonlyMap<string, readonly GlueRoleKind[]>;
} {
  const grants = new Map<string, GlueRoleKind[]>();
  if (glueRoles !== undefined) {
    for (const [roleKey, rule] of Object.entries(glueRoles) as [
      GlueRoleConfigKey,
      { readonly allow_packages: readonly string[] } | undefined,
    ][]) {
      if (rule === undefined) continue;
      const canonical = roleAstKindToCanonical(roleKey);
      for (const pkg of rule.allow_packages) {
        const list = grants.get(pkg) ?? [];
        if (!list.includes(canonical)) list.push(canonical);
        grants.set(pkg, list);
      }
    }
  }
  return { restrictedPatterns: [...grants.keys()], grantsByPattern: grants };
}

/**
 * Evaluates each package in a direct import or barrel re-export chain individually against
 * explicit bans (subpath/wildcard aware) and `[boundaries.glue_roles]`.
 * Never unions grants across distinct packages so one authorized package cannot mask another.
 */
export function evaluateGluePackageImport(params: {
  readonly importChain: readonly string[];
  readonly explicitlyBannedPackages: readonly string[];
  readonly glueRoles: GlueRolesBoundaryConfig | undefined;
  readonly filePath: string;
  readonly index: GlueOwnershipIndex;
}): GluePackageBoundaryResult {
  const { importChain, explicitlyBannedPackages, glueRoles, filePath, index } = params;
  const { restrictedPatterns, grantsByPattern } = collectGlueRolePackageGrants(glueRoles);
  if (importChain.length === 0) {
    return { verdict: 'pkg_import_ok', matchedRoles: [] };
  }

  const ownership = matchGlueOwnershipForPath(index, filePath);
  const fileRoles = ownership.isGlue ? [...ownership.roleKinds] : [];
  let firstE827: GluePackageBoundaryResult | null = null;

  for (const spec of importChain) {
    const normSpec = spec.replace(/^node:/, '');
    const specBanned = explicitlyBannedPackages.some(pat => packageMatchesRule(spec, pat));
    const matchedGrantRoles = new Set<GlueRoleKind>();
    for (const pat of restrictedPatterns) {
      if (packageMatchesRule(spec, pat)) {
        for (const rk of grantsByPattern.get(pat) ?? []) matchedGrantRoles.add(rk);
      }
    }
    const grants = [...matchedGrantRoles];
    const isRestricted = grants.length > 0;
    const hitBanned = specBanned && importsAny([normSpec], [normSpec]);
    const verdict =
      ownership.isGlue && (isRestricted || hitBanned)
        ? checkBarrelImport([normSpec], hitBanned ? [normSpec] : [], isRestricted ? [normSpec] : [], grants, fileRoles)
        : classifyGlueRolePackageImport(
            hitBanned,
            isRestricted,
            ownership.isGlue,
            fileRoles.some(rk => matchedGrantRoles.has(rk)),
          );
    if (verdict === 'pkg_import_reject_explicit_ban') {
      return { verdict, matchedRoles: grants, offendingPackage: spec };
    }
    if (verdict === 'pkg_import_reject_e827' && firstE827 === null) {
      firstE827 = { verdict, matchedRoles: grants, offendingPackage: spec };
    }
  }

  return firstE827 ?? { verdict: 'pkg_import_ok', matchedRoles: [] };
}

/** Emits `E827` diagnostics for role-restricted package violations while honoring explicit-ban precedence. */
export function buildGluePackageImportDiagnostic(params: {
  readonly filePath: string;
  readonly span: Span;
  readonly specifier: string;
  readonly verdict: GluePackageImportVerdict;
  readonly matchedRoles: readonly GlueRoleKind[];
  readonly ownership: ReturnType<typeof matchGlueOwnershipForPath>;
}): Diagnostic | null {
  const { filePath, span, specifier, verdict, matchedRoles, ownership } = params;
  if (verdict !== 'pkg_import_reject_e827') return null;
  const needed = matchedRoles.map(r => r.replace(/^role_/, '')).join(' | ');
  const location = ownership.isGlue
    ? `glue path "${filePath}" lacks matching role (${needed})`
    : `non-glue path "${filePath}" is not declared in owns glue implementing (${needed})`;
  return makeDiagnostic(
    'E827',
    filePath,
    span,
    `Role-restricted package "${specifier}" rejected: ${location}.`,
    ownership.owningArea !== undefined ? { area: ownership.owningArea } : undefined,
  );
}

function toHygienePreset(p: HygienePresetMode | undefined): HygienePreset {
  switch (p) {
    case 'none':
      return 'preset_none';
    case 'full':
      return 'preset_full';
    case 'strict':
      return 'preset_strict';
    case 'progressive':
    case undefined:
      return 'preset_progressive';
  }
}

function toStrictnessProfile(m: SpecStrictnessMode | undefined): SpecStrictnessProfile | null {
  switch (m) {
    case 'standard':
      return 'strictness_standard';
    case 'warn':
      return 'strictness_warn';
    case 'strict':
      return 'strictness_strict';
    case undefined:
      return null;
  }
}

/** Evaluates glue line & branch-depth budget (`W829`), honoring `[hygiene].preset`, overrides, and ratchets. */
export function evaluateGlueBudgetDiagnostic(params: {
  readonly filePath: string;
  readonly lines: number;
  readonly branchDepth: number;
  readonly contentLength: number;
  readonly hygiene: HygieneConfig;
  readonly area?: string;
}): Diagnostic | null {
  const { filePath, lines, branchDepth, contentLength, hygiene, area } = params;
  if (hygiene.preset === 'none') return null;
  const { maxLines, maxBranchDepth } = resolveEffectiveGlueBudgets(hygiene);
  const verdict = classifyGlueBudget(lines, maxLines, branchDepth, maxBranchDepth);
  if (verdict !== 'glue_budget_warn_w829') return null;

  const strictness = glueStrictness(toHygienePreset(hygiene.preset), toStrictnessProfile(hygiene.code_strictness));
  const severity: Severity = strictness === 'strictness_strict' ? 'error' : 'warning';
  const exceeded: string[] = [];
  if (lines > maxLines) exceeded.push(`${lines} lines > max_glue_lines ${maxLines}`);
  if (branchDepth > maxBranchDepth) exceeded.push(`branch depth ${branchDepth} > max_glue_branch_depth ${maxBranchDepth}`);
  const span = makeSpan(
    { line: Math.min(Math.max(1, maxLines + 1), Math.max(1, lines)), col: 1, offset: 0 },
    { line: Math.max(1, lines), col: 1, offset: Math.max(0, contentLength) },
  );
  const diag = makeDiagnostic('W829', filePath, span, `Glue file "${filePath}" exceeds budget (${exceeded.join(', ')}).`, {
    severity,
    ...(area !== undefined ? { area } : {}),
    hint: 'Keep host glue thin: move business logic into pure Canon rules/grids or split adapter helpers.',
  });
  return attachCodeHygieneRatchetKey(diag, `W829|${filePath}|glue_budget`);
}

/** Evaluates structural evidence for a single declared glue role (`E826` or unsupported warning). */
export function evaluateGlueRoleEvidence(obs: GlueRoleEvidenceObservation): {
  readonly verdict: RoleEvidenceVerdict;
  readonly diagnostic: Diagnostic | null;
} {
  if (!obs.analysisSupported) {
    const verdict = classifyGlueRoleEvidence(false, 'ev_none');
    return {
      verdict,
      diagnostic: makeDiagnostic(
        'E826',
        obs.entry.file,
        obs.entry.span,
        `role_evidence_unsupported: cannot verify declared glue role "${formatCanonicalGlueRole(obs.declared)}" for "${obs.entry.rawPath}" in this target.`,
        { severity: 'warning', area: obs.entry.area },
      ),
    };
  }

  const verdict = checkRoleExport(obs.declared, obs.resolved, obs.symbol, obs.evidence);
  if (verdict === 'role_evidence_ok') {
    return { verdict, diagnostic: null };
  }

  const expected = requiredExport(obs.declared.kind);
  const detailSuffix = obs.detail !== undefined ? ` (${obs.detail})` : '';
  return {
    verdict,
    diagnostic: makeDiagnostic(
      'E826',
      obs.entry.file,
      obs.entry.span,
      `Missing structural evidence for glue role "${formatCanonicalGlueRole(obs.declared)}" in "${obs.entry.rawPath}": expected ${expected}${detailSuffix}.`,
      { area: obs.entry.area },
    ),
  };
}

/** Strips Python comments and triple-quoted/regular strings while preserving newlines. */
function stripPythonStringsAndComments(content: string): string {
  const out: string[] = [];
  let i = 0;
  while (i < content.length) {
    const ch = content[i]!;
    if (ch === '#') {
      while (i < content.length && content[i] !== '\n') i++;
      continue;
    }
    const triple = content.slice(i, i + 3);
    if (triple === '"""' || triple === "'''") {
      i += 3;
      while (i < content.length && content.slice(i, i + 3) !== triple) {
        if (content[i] === '\\') i++;
        if (content[i] === '\n') out.push('\n');
        i++;
      }
      i += 3;
      out.push('""');
      continue;
    }
    if (ch === '"' || ch === "'") {
      const q = ch;
      i++;
      while (i < content.length && content[i] !== q) {
        if (content[i] === '\\') i++;
        if (content[i] === '\n') out.push('\n');
        i++;
      }
      i++;
      out.push('""');
      continue;
    }
    out.push(ch);
    i++;
  }
  return out.join('');
}

/** Extracts Python imported package roots across multi-imports, semicolons, and backslash/paren continuations. */
export function parsePythonImportedPackages(content: string): readonly TargetGlueImportRef[] {
  const clean = stripPythonStringsAndComments(content);
  const rawLines = clean.split(/\r?\n/);
  const refs: TargetGlueImportRef[] = [];
  const makeLineSpan = (lineIdx: number, len: number): Span =>
    makeSpan({ line: lineIdx + 1, col: 1, offset: 0 }, { line: lineIdx + 1, col: Math.max(1, len + 1), offset: 0 });

  for (let i = 0; i < rawLines.length; i++) {
    const startLine = i;
    let logical = rawLines[i]!;
    while (logical.trimEnd().endsWith('\\') && i + 1 < rawLines.length) {
      i++;
      logical = `${logical.trimEnd().slice(0, -1)} ${rawLines[i]!}`;
    }
    const stmts = logical.split(';');
    for (let sIdx = 0; sIdx < stmts.length; sIdx++) {
      const trimmed = stmts[sIdx]!.trim();
      if (trimmed.startsWith('import ')) {
        let stmt = trimmed.slice('import '.length);
        if (stmt.includes('(')) {
          while (i + 1 < rawLines.length && !stmt.includes(')')) {
            i++;
            stmt += ` ${rawLines[i]!.trim()}`;
          }
          const closeIdx = stmt.indexOf(')');
          if (closeIdx !== -1 && closeIdx + 1 < stmt.length) {
            const after = stmt.slice(closeIdx + 1);
            stmt = stmt.slice(0, closeIdx);
            rawLines[i] = after;
            i--;
          }
        }
        for (const part of stmt.replaceAll('(', '').replaceAll(')', '').split(',')) {
          const mod = part
            .trim()
            .split(/\s+as\s+/)[0]
            ?.trim();
          if (mod && /^[A-Za-z_]/.test(mod)) {
            refs.push({ specifier: mod.split('.')[0]!, span: makeLineSpan(startLine, logical.length) });
          }
        }
        continue;
      }
      const fromMatch = trimmed.match(/^from\s+(\.*|[A-Za-z_][\w.]*)\s+import\b/);
      if (fromMatch !== null) {
        const mod = fromMatch[1]!;
        if (!mod.startsWith('.')) {
          refs.push({ specifier: mod.split('.')[0]!, span: makeLineSpan(startLine, logical.length) });
        }
        if (trimmed.includes('(') && !trimmed.includes(')')) {
          while (i + 1 < rawLines.length) {
            i++;
            const closeIdx = rawLines[i]!.indexOf(')');
            if (closeIdx !== -1) {
              const after = rawLines[i]!.slice(closeIdx + 1).trim();
              if (after.length > 0) {
                // Re-inject post-`)` remainder into the outer line loop so `\` continuations join cleanly.
                rawLines[i] = after.startsWith(';') ? after.slice(1) : after;
                i--;
              }
              break;
            }
          }
        }
      }
    }
  }
  return refs;
}

/** Measures indentation-based control-flow nesting depth for Python source files. */
export function measurePythonBranchDepth(content: string): number {
  const clean = stripPythonStringsAndComments(content);
  const lines = clean.split(/\r?\n/);
  const stack: Array<{ indent: number; isBranch: boolean }> = [];
  let maxDepth = 0;
  const branchRe = /^(?:if|for|async\s+for|while|try|with|async\s+with|match)\b/;
  const siblingRe = /^(?:elif|else|except|finally|case)\b/;

  for (const raw of lines) {
    const trimmed = raw.trim();
    if (trimmed.length === 0) continue;
    const indent = raw.match(/^[ \t]*/)?.[0].replaceAll('\t', '    ').length ?? 0;
    while (stack.length > 0 && indent <= stack[stack.length - 1]!.indent) {
      stack.pop();
    }
    const isSibling = siblingRe.test(trimmed);
    const isBranch = branchRe.test(trimmed) || trimmed.startsWith('elif ') || trimmed.startsWith('except ');
    if (isBranch || (isSibling && trimmed.endsWith(':'))) {
      stack.push({ indent, isBranch: true });
      const cur = stack.filter(s => s.isBranch).length;
      if (cur > maxDepth) maxDepth = cur;
    }
  }
  return maxDepth;
}

/** Measures keyword/brace control-flow nesting depth for Rust (and brace-delimited) source files. */
export function measureRustBranchDepth(content: string): number {
  const stripped = content
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/[^\n]*/g, '')
    .replace(/r#*"[\s\S]*?"#*/g, '""')
    .replace(/"(?:\\.|[^"\\])*"/g, '""')
    .replace(/'(?:\\.|[^'\\])'/g, "''");
  const tokenRe = /\b(?:else\s+if|if|match|for|while|loop)\b|[{}]/g;
  const stack: boolean[] = [];
  let pendingBranch = false;
  let maxDepth = 0;
  let m: RegExpExecArray | null;
  while ((m = tokenRe.exec(stripped)) !== null) {
    const tok = m[0];
    if (tok === '{') {
      stack.push(pendingBranch);
      pendingBranch = false;
      const cur = stack.filter(Boolean).length;
      if (cur > maxDepth) maxDepth = cur;
    } else if (tok === '}') {
      stack.pop();
      pendingBranch = false;
    } else {
      pendingBranch = true;
    }
  }
  return maxDepth;
}

/** Computes max control-flow nesting depth for non-TS glue files (Python, Rust, or generic brace languages). */
export function estimateGlueBranchDepth(content: string, filePath?: string): number {
  if (filePath !== undefined && filePath.endsWith('.py')) {
    return measurePythonBranchDepth(content);
  }
  return measureRustBranchDepth(content);
}

/** Shared target helper enforcing `[boundaries.glue_roles]` (`E827`) and reporting unsupported role evidence. */
export function evaluateTargetGlueBoundaries(params: {
  readonly glueRoles: GlueRolesBoundaryConfig | undefined;
  readonly glueIndex: GlueOwnershipIndex;
  readonly files: readonly TargetGlueFileImports[];
  readonly allTargetFilePaths: readonly string[];
}): readonly Diagnostic[] {
  const { glueRoles, glueIndex, files, allTargetFilePaths } = params;
  const diags: Diagnostic[] = [];
  if (glueRoles !== undefined && Object.keys(glueRoles).length > 0) {
    for (const file of files) {
      const ownership = matchGlueOwnershipForPath(glueIndex, file.filePath);
      for (const imp of file.imports) {
        const res = evaluateGluePackageImport({
          importChain: [imp.specifier],
          explicitlyBannedPackages: file.bannedPackages,
          glueRoles,
          filePath: file.filePath,
          index: glueIndex,
        });
        if (res.verdict === 'pkg_import_reject_e827') {
          const d = buildGluePackageImportDiagnostic({
            filePath: file.filePath,
            span: imp.span,
            specifier: res.offendingPackage ?? imp.specifier,
            verdict: res.verdict,
            matchedRoles: res.matchedRoles,
            ownership,
          });
          if (d !== null) diags.push(d);
        }
      }
    }
  }
  diags.push(...reportUnsupportedGlueRoleEvidence(glueIndex, allTargetFilePaths));
  return diags;
}

/** Shared target helper emitting `role_evidence_unsupported` warnings for non-TS glue paths. */
export function reportUnsupportedGlueRoleEvidence(glueIndex: GlueOwnershipIndex, filePaths: readonly string[]): readonly Diagnostic[] {
  const diags: Diagnostic[] = [];
  for (const entry of glueIndex.entries) {
    if (!entry.isGlue) continue;
    const hasFile = filePaths.some(fp =>
      matchGlueOwnershipForPath(glueIndex, fp).glueEntries.some(e => e.area === entry.area && e.normalizedPath === entry.normalizedPath),
    );
    if (!hasFile) continue;
    for (const role of entry.roles) {
      const res = evaluateGlueRoleEvidence({
        entry,
        declared: role,
        resolved: role,
        symbol: requiredExport(role.kind),
        evidence: 'ev_none',
        analysisSupported: false,
      });
      if (res.diagnostic !== null) diags.push(res.diagnostic);
    }
  }
  return diags;
}

/** Utility mapping a role declaration to its exact qualified key for deduplication. */
export function glueObservationKey(entry: GlueOwnershipEntry, role: GlueRole): string {
  return `${entry.area}::${entry.normalizedPath}::${glueRoleKey(role)}`;
}
