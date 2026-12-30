/**
 * Pure role-aware glue budget configuration parsing and `W829` diagnostic evaluation.
 *
 * Pure module: zero `node:*`, `bun:*`, or `typescript` imports.
 */

import type { HygienePreset, SpecStrictnessProfile } from '../canon_guardrails.types.canon.ts';
import type { GlueRoleConfigKey, GlueRolesBoundaryConfig } from '../config-boundaries.ts';
import type { HygieneConfig, HygienePresetMode, SpecStrictnessMode } from '../config-hygiene.ts';
import { asTable, assertKnownKeys, readTomlScalar } from '../config-sections.ts';
import { makeDiagnostic, makeSpan, type Diagnostic, type Severity } from '../diagnostics.ts';
import { attachCodeHygieneRatchetKey } from '../hygiene-ratchet.ts';
import type { TomlValue } from '../toml.ts';
import {
  classifyGlueBudget,
  glueStrictness,
  resolveDefaultMaxGlueBranchDepth,
  resolveDefaultMaxGlueLines,
  resolveRoleMaxGlueBranchDepth,
  resolveRoleMaxGlueLines,
  strictestGlueBudget,
} from './canon_glue_ownership.rules.canon.ts';
import type { GlueRoleKind } from './canon_glue_ownership.types.canon.ts';

export {
  resolveDefaultMaxGlueBranchDepth,
  resolveDefaultMaxGlueLines,
  resolveRoleMaxGlueBranchDepth,
  resolveRoleMaxGlueLines,
  strictestGlueBudget,
};

export interface GlueRoleBudgetOverride {
  readonly max_lines?: number;
  readonly max_branch_depth?: number;
}

export type GlueRolesHygieneConfig = Readonly<Partial<Record<GlueRoleConfigKey, GlueRoleBudgetOverride>>>;

const ALLOWED_GLUE_ROLE_NAMES = new Set<GlueRoleConfigKey>(['store', 'externs', 'ffi', 'surface', 'port', 'component']);
const ALLOWED_GLUE_ROLE_BUDGET_KEYS = new Set(['max_lines', 'max_branch_depth']);

/** Shared parser for `[boundaries.glue_roles.<role>]` and `[hygiene.glue_roles.<role>]`. */
export function parseGlueRoleSection<T>(
  raw: TomlValue | undefined,
  sectionPath: string,
  allowedKeys: ReadonlySet<string>,
  buildEntry: (roleTbl: Record<string, TomlValue>, rolePath: string, budget: GlueRoleBudgetOverride) => T,
): Partial<Record<GlueRoleConfigKey, T>> | undefined {
  if (raw === undefined) return undefined;
  const tbl = asTable(raw, sectionPath);
  assertKnownKeys(tbl, ALLOWED_GLUE_ROLE_NAMES, sectionPath);
  const out: Partial<Record<GlueRoleConfigKey, T>> = {};
  for (const [key, val] of Object.entries(tbl)) {
    const rolePath = `${sectionPath}.${key}`;
    const roleTbl = asTable(val, rolePath);
    assertKnownKeys(roleTbl, allowedKeys, rolePath);
    const maxLines = allowedKeys.has('max_lines') ? readTomlScalar(roleTbl.max_lines, `${rolePath}.max_lines`, 'opt_pos_int') : undefined;
    const maxBranchDepth = allowedKeys.has('max_branch_depth')
      ? readTomlScalar(roleTbl.max_branch_depth, `${rolePath}.max_branch_depth`, 'opt_pos_int')
      : undefined;
    const budget: GlueRoleBudgetOverride = {
      ...(maxLines !== undefined ? { max_lines: maxLines } : {}),
      ...(maxBranchDepth !== undefined ? { max_branch_depth: maxBranchDepth } : {}),
    };
    out[key as GlueRoleConfigKey] = buildEntry(roleTbl, rolePath, budget);
  }
  return out;
}

/** Parses `[hygiene.glue_roles.<role>]` per-role `max_lines` / `max_branch_depth` overrides. */
export function parseHygieneGlueRoles(raw: TomlValue | undefined): GlueRolesHygieneConfig | undefined {
  return parseGlueRoleSection(raw, 'hygiene.glue_roles', ALLOWED_GLUE_ROLE_BUDGET_KEYS, (_tbl, _p, budget) => budget);
}

/** Resolves effective `max_glue_lines` (default 250) and `max_glue_branch_depth` (default 5). */
export function resolveEffectiveGlueBudgets(hygiene: HygieneConfig): { readonly maxLines: number; readonly maxBranchDepth: number } {
  return {
    maxLines: resolveDefaultMaxGlueLines(hygiene.max_glue_lines ?? null),
    maxBranchDepth: resolveDefaultMaxGlueBranchDepth(hygiene.max_glue_branch_depth ?? null),
  };
}

/** Resolves role-aware `W829` budgets, taking the strictest (minimum) limit across multi-role paths. */
export function resolveEffectiveGlueBudgetsForRoles(
  hygiene: HygieneConfig,
  roles?: readonly GlueRoleKind[],
  _boundaryGlueRoles?: GlueRolesBoundaryConfig,
): { readonly maxLines: number; readonly maxBranchDepth: number } {
  if (roles === undefined || roles.length === 0) return resolveEffectiveGlueBudgets(hygiene);
  let maxLines: number | undefined;
  let maxBranchDepth: number | undefined;
  for (const role of roles) {
    const key = role.slice(5) as GlueRoleConfigKey;
    const roleLines = hygiene.glue_roles?.[key]?.max_lines ?? null;
    const roleDepth = hygiene.glue_roles?.[key]?.max_branch_depth ?? null;
    const l = resolveRoleMaxGlueLines(role, roleLines, hygiene.max_glue_lines ?? null, hygiene.max_code_lines ?? null);
    const d = resolveRoleMaxGlueBranchDepth(role, roleDepth, hygiene.max_glue_branch_depth ?? null);
    maxLines = maxLines === undefined ? l : strictestGlueBudget(maxLines, l);
    maxBranchDepth = maxBranchDepth === undefined ? d : strictestGlueBudget(maxBranchDepth, d);
  }
  return { maxLines: maxLines!, maxBranchDepth: maxBranchDepth! };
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

/** Returns true when explicit glue budget/role overrides are configured even under `preset = "none"`. */
export function hasExplicitGlueBudgetOverride(hygiene: HygieneConfig, _boundaryGlueRoles?: GlueRolesBoundaryConfig): boolean {
  return hygiene.max_glue_lines !== undefined || hygiene.max_glue_branch_depth !== undefined || hygiene.glue_roles !== undefined;
}

/** Evaluates glue line & branch-depth budget (`W829`), honoring roles, `[hygiene].preset`, overrides, and ratchets. */
export function evaluateGlueBudgetDiagnostic(params: {
  readonly filePath: string;
  readonly lines: number;
  readonly branchDepth: number;
  readonly contentLength: number;
  readonly hygiene: HygieneConfig;
  readonly area?: string;
  readonly roles?: readonly GlueRoleKind[];
  readonly boundaryGlueRoles?: GlueRolesBoundaryConfig;
}): Diagnostic | null {
  const { filePath, lines, branchDepth, contentLength, hygiene, area, roles, boundaryGlueRoles } = params;
  if (hygiene.preset === 'none' && !hasExplicitGlueBudgetOverride(hygiene, boundaryGlueRoles)) return null;
  const { maxLines, maxBranchDepth } = resolveEffectiveGlueBudgetsForRoles(hygiene, roles, boundaryGlueRoles);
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
