/**
 * Shared pure ownership index unifying `owns code`, `owns glue`, and `[code_areas]`.
 *
 * Pure module: zero `node:*`, `bun:*`, or `typescript` imports.
 */

import type { GlueRoleAst, GlueRoleAstKind } from '../ast.ts';
import type { CanonConfig } from '../config.ts';
import { makeDiagnostic, makeSpan, type Diagnostic, type Span } from '../diagnostics.ts';
import type { AreaEnv, ProgramEnv } from '../env.ts';
import { matchesOwnedPathPattern, toPosixPath } from '../paths.ts';
import {
  classifyGlueHeaderDiff,
  classifyOwnershipOverlap,
  lockedPathAccess,
  normalizedPrefix,
  normalizeSegments,
  pathsOverlap,
  taskSelectorAdmitsPath,
  validGlueRoles,
  validRole,
} from './canon_glue_ownership.rules.canon.ts';
import { ownershipPatternsOverlap } from './glob-intersect.ts';
export { ownershipPatternsOverlap };
import type {
  GlueHeaderDiffKind,
  GlueRegistrationError,
  GlueRole,
  GlueRoleKind,
  TaskSelectorKind,
} from './canon_glue_ownership.types.canon.ts';

export type { GlueHeaderDiffKind, GlueRegistrationError, GlueRole, GlueRoleKind, TaskSelectorKind };

function registrationErrorCode(err: GlueRegistrationError): 'E825' | 'E826' {
  return err === 'ownership_conflict_e825' ? 'E825' : 'E826';
}

export interface GlueOwnershipEntry {
  readonly area: string;
  readonly rawPath: string;
  readonly normalizedPath: string;
  readonly segments: readonly string[];
  readonly isAbsolute: boolean;
  readonly escapesRoot: boolean;
  readonly isGlob: boolean;
  readonly isGlue: boolean;
  readonly roles: readonly GlueRole[];
  readonly file: string;
  readonly span: Span;
}

export interface GlueOwnershipOptions {
  readonly aliases?: readonly (readonly [string, string])[];
  /** Optional physical path resolver provided by host target/CLI layers (e.g. via `realpathSync`). */
  readonly resolveRealPath?: (rawPath: string) => string;
}

export interface GlueOwnershipIndex {
  readonly entries: readonly GlueOwnershipEntry[];
  readonly codeByArea: ReadonlyMap<string, readonly GlueOwnershipEntry[]>;
  readonly glueByArea: ReadonlyMap<string, readonly GlueOwnershipEntry[]>;
  readonly aliases: readonly (readonly [string, string])[];
  readonly resolveRealPath?: (rawPath: string) => string;
}

export interface GluePathMatch {
  readonly codeEntries: readonly GlueOwnershipEntry[];
  readonly glueEntries: readonly GlueOwnershipEntry[];
  readonly isCode: boolean;
  readonly isGlue: boolean;
  readonly owningArea?: string;
  readonly roles: readonly GlueRole[];
  readonly roleKinds: ReadonlySet<GlueRoleKind>;
}

export interface GlueHeaderDiffEntry {
  readonly area: string;
  readonly normalizedPath: string;
  readonly kind: GlueHeaderDiffKind;
  readonly baseRoles: readonly GlueRole[];
  readonly headRoles: readonly GlueRole[];
}

export interface NormalizedGluePathInfo {
  readonly segments: readonly string[];
  readonly isAbsolute: boolean;
  readonly escapesRoot: boolean;
  readonly normalizedPath: string;
}

/** Groups glue ownership entries that originated from the same `owns glue` header clause. */
export function groupGlueOwnershipEntriesByClause(entries: readonly GlueOwnershipEntry[]): readonly (readonly GlueOwnershipEntry[])[] {
  const grouped = new Map<string, GlueOwnershipEntry[]>();
  for (const entry of entries) {
    if (!entry.isGlue) continue;
    const key = `${entry.area}\0${entry.file}\0${entry.span.start.offset}\0${entry.span.end.offset}`;
    const list = grouped.get(key) ?? [];
    list.push(entry);
    grouped.set(key, list);
  }
  return [...grouped.values()];
}

const ZERO_SPAN: Span = makeSpan({ line: 1, col: 1, offset: 0 }, { line: 1, col: 1, offset: 0 });

/** Maps parser role kind (`store`, `port`, ...) to generated `GlueRoleKind` (`role_store`, ...). */
export function roleAstKindToCanonical(kind: GlueRoleAstKind): GlueRoleKind {
  switch (kind) {
    case 'store':
      return 'role_store';
    case 'externs':
      return 'role_externs';
    case 'ffi':
      return 'role_ffi';
    case 'surface':
      return 'role_surface';
    case 'port':
      return 'role_port';
    case 'component':
      return 'role_component';
  }
}

/** Maps generated `GlueRoleKind` (`role_store`, ...) to config/display key (`store`, ...). */
export function canonicalRoleKindToKey(kind: GlueRoleKind): GlueRoleAstKind {
  switch (kind) {
    case 'role_store':
      return 'store';
    case 'role_externs':
      return 'externs';
    case 'role_ffi':
      return 'ffi';
    case 'role_surface':
      return 'surface';
    case 'role_port':
      return 'port';
    case 'role_component':
      return 'component';
  }
}

/** Converts an AST glue role into the canonical `GlueRole` value. */
export function toGlueRole(ast: GlueRoleAst): GlueRole {
  return { kind: roleAstKindToCanonical(ast.kind), target: ast.target !== undefined ? ast.target : null };
}

/** Formats a canonical `GlueRole` back to its source representation. */
export function formatCanonicalGlueRole(role: GlueRole): string {
  const base = canonicalRoleKindToKey(role.kind);
  return role.target !== null ? `${base}(${role.target})` : base;
}

/** Stable comparison key preserving exact qualified target strings (`port(A)` vs `port(B)`). */
export function glueRoleKey(role: GlueRole): string {
  return role.target !== null ? `${role.kind}::${role.target}` : role.kind;
}

/** Returns true iff two role sets carry the exact same roles and qualified targets. */
export function glueRolesEqual(a: readonly GlueRole[], b: readonly GlueRole[]): boolean {
  const setA = new Set(a.map(glueRoleKey));
  const setB = new Set(b.map(glueRoleKey));
  if (setA.size !== setB.size) return false;
  for (const key of setA) {
    if (!setB.has(key)) return false;
  }
  return true;
}

/**
 * Normalizes a path into physical segments while preserving absolute roots,
 * detecting workspace-root escape via `..`, and applying alias/symlink mappings.
 */
export function normalizeGluePathInfo(
  rawPath: string,
  aliases: readonly (readonly [string, string])[] = [],
  root: readonly string[] = [],
  resolveRealPath?: (p: string) => string,
): NormalizedGluePathInfo {
  const candidate = resolveRealPath !== undefined ? resolveRealPath(rawPath) : rawPath;
  const posix = toPosixPath(candidate);
  const isAbsolute = posix.startsWith('/') || /^[A-Za-z]:\//.test(posix);
  const rawParts = posix
    .replace(/\/+$/, '')
    .split('/')
    .filter(s => s.length > 0);

  let depth = root.length;
  let escapesRoot = false;
  for (const part of rawParts) {
    if (part === '.' || part === '') continue;
    if (part === '..') {
      if (depth === 0 && !isAbsolute) {
        escapesRoot = true;
      } else if (depth > 0) {
        depth -= 1;
      }
    } else {
      depth += 1;
    }
  }

  const segments =
    rawParts.length === 0 ? [...root] : root.length > 0 ? normalizeSegments(rawParts, aliases, root) : normalizedPrefix(rawParts, aliases);
  const normalizedPath = isAbsolute ? `/${segments.join('/')}` : segments.join('/');
  return { segments, isAbsolute, escapesRoot, normalizedPath };
}

/** Normalizes a raw path into physical segments using `canon_glue_ownership` path rules. */
export function normalizeGluePathSegments(
  rawPath: string,
  aliases: readonly (readonly [string, string])[] = [],
  root: readonly string[] = [],
): readonly string[] {
  return normalizeGluePathInfo(rawPath, aliases, root).segments;
}

function isGlobPath(rawPath: string): boolean {
  return /[*?[\]]/.test(rawPath);
}

/** Builds a unified ownership index across all areas' `owns code`, `owns glue`, and `[code_areas]`. */
export function buildGlueOwnershipIndex(
  program: ProgramEnv,
  config?: Pick<CanonConfig, 'code_areas'>,
  options?: GlueOwnershipOptions,
): GlueOwnershipIndex {
  const aliases = options?.aliases ?? [];
  const resolveRealPath = options?.resolveRealPath;
  const entries: GlueOwnershipEntry[] = [];
  const codeByArea = new Map<string, GlueOwnershipEntry[]>();
  const glueByArea = new Map<string, GlueOwnershipEntry[]>();
  const seenCodeKeys = new Set<string>();

  const pushEntry = (entry: GlueOwnershipEntry): void => {
    entries.push(entry);
    const bucket = entry.isGlue ? glueByArea : codeByArea;
    const list = bucket.get(entry.area) ?? [];
    list.push(entry);
    bucket.set(entry.area, list);
  };

  for (const area of program.areaOrder) {
    if (area.origin !== undefined && area.origin !== 'area_local') continue;
    for (const clause of area.header.clauses) {
      if (clause.kind === 'owns_code') {
        for (const p of clause.paths) {
          const info = normalizeGluePathInfo(p.value, aliases, [], resolveRealPath);
          const dedupKey = `${area.areaName}::${info.normalizedPath}`;
          if (seenCodeKeys.has(dedupKey)) continue;
          seenCodeKeys.add(dedupKey);
          pushEntry({
            area: area.areaName,
            rawPath: p.value,
            normalizedPath: info.normalizedPath,
            segments: info.segments,
            isAbsolute: info.isAbsolute,
            escapesRoot: info.escapesRoot,
            isGlob: isGlobPath(p.value),
            isGlue: false,
            roles: [],
            file: area.file,
            span: p.span,
          });
        }
      } else if (clause.kind === 'owns_glue') {
        const roles = clause.roles.map(toGlueRole);
        for (const p of clause.paths) {
          const info = normalizeGluePathInfo(p.value, aliases, [], resolveRealPath);
          pushEntry({
            area: area.areaName,
            rawPath: p.value,
            normalizedPath: info.normalizedPath,
            segments: info.segments,
            isAbsolute: info.isAbsolute,
            escapesRoot: info.escapesRoot,
            isGlob: isGlobPath(p.value),
            isGlue: true,
            roles,
            file: area.file,
            span: clause.span,
          });
        }
      }
    }
  }

  if (config !== undefined) {
    for (const [areaName, paths] of Object.entries(config.code_areas)) {
      for (const raw of paths) {
        const info = normalizeGluePathInfo(raw, aliases, [], resolveRealPath);
        const dedupKey = `${areaName}::${info.normalizedPath}`;
        if (seenCodeKeys.has(dedupKey)) continue;
        seenCodeKeys.add(dedupKey);
        pushEntry({
          area: areaName,
          rawPath: raw,
          normalizedPath: info.normalizedPath,
          segments: info.segments,
          isAbsolute: info.isAbsolute,
          escapesRoot: info.escapesRoot,
          isGlob: isGlobPath(raw),
          isGlue: false,
          roles: [],
          file: 'canon.toml',
          span: ZERO_SPAN,
        });
      }
    }
  }

  return { entries, codeByArea, glueByArea, aliases, ...(resolveRealPath !== undefined ? { resolveRealPath } : {}) };
}

function isStrictPrefixCarveOut(a: GlueOwnershipEntry, b: GlueOwnershipEntry): boolean {
  if (a.isGlob || b.isGlob || a.isAbsolute !== b.isAbsolute) return false;
  if (a.segments.length === 0 || b.segments.length === 0) return false;
  if (!pathsOverlap(a.segments, b.segments)) return false;
  // Strict ancestor/child nesting between non-glue owns code / [code_areas] entries.
  if (!a.isGlue && !b.isGlue) {
    return a.segments.length !== b.segments.length;
  }
  // Strict-child owns glue carved out of any parent owns code / [code_areas] (same-area or cross-area).
  if (a.isGlue !== b.isGlue) {
    const glueEntry = a.isGlue ? a : b;
    const codeEntry = a.isGlue ? b : a;
    return glueEntry.segments.length > codeEntry.segments.length;
  }
  return false;
}

/** Checks ownership path safety (`E825`), role validity (`E826`), and disjointness (`E825`). */
export function checkGlueOwnershipDiagnostics(index: GlueOwnershipIndex): readonly Diagnostic[] {
  const diags: Diagnostic[] = [];

  for (const entry of index.entries) {
    if (entry.escapesRoot) {
      diags.push(
        makeDiagnostic(
          registrationErrorCode('ownership_conflict_e825'),
          entry.file,
          entry.span,
          `Ownership path "${entry.rawPath}" escapes workspace root via "..".`,
          { area: entry.area },
        ),
      );
    }
    if (!entry.isGlue) continue;
    if (!validGlueRoles(entry.roles)) {
      const invalid = entry.roles.find(r => !validRole(r));
      const detail =
        invalid !== undefined
          ? `Invalid glue role "${formatCanonicalGlueRole(invalid)}" (port and component require non-empty qualified targets; other roles reject targets).`
          : `Glue ownership entry "${entry.rawPath}" must declare at least one role.`;
      diags.push(makeDiagnostic(registrationErrorCode('missing_glue_role_e826'), entry.file, entry.span, detail, { area: entry.area }));
    }
  }

  for (let i = 0; i < index.entries.length; i++) {
    const a = index.entries[i]!;
    for (let j = i + 1; j < index.entries.length; j++) {
      const b = index.entries[j]!;
      const overlap = ownershipPatternsOverlap(a, b);
      if (!overlap) continue;
      if (isStrictPrefixCarveOut(a, b)) continue;
      const sameArea = a.area === b.area;
      const verdict = classifyOwnershipOverlap(sameArea, a.isGlue, b.isGlue, overlap);
      if (verdict === 'ownership_reject_e825') {
        const reason = !sameArea
          ? `cross-area ownership overlap between "${a.area}" ("${a.rawPath}") and "${b.area}" ("${b.rawPath}")`
          : a.isGlue && b.isGlue
            ? `duplicate/overlapping owns glue declarations in area "${a.area}" ("${a.rawPath}" and "${b.rawPath}") — combine all roles on one owns glue entry`
            : `same-area owns code vs owns glue overlap in area "${a.area}" ("${a.rawPath}" and "${b.rawPath}")`;
        diags.push(
          makeDiagnostic(registrationErrorCode('ownership_conflict_e825'), b.file, b.span, `Ownership conflict: ${reason}.`, {
            area: b.area,
          }),
        );
      }
    }
  }

  return diags;
}

function entryMatchesFilePath(entry: GlueOwnershipEntry, filePath: string, fileInfo: NormalizedGluePathInfo): boolean {
  if (entry.escapesRoot || fileInfo.escapesRoot) return false;
  if (entry.isAbsolute !== fileInfo.isAbsolute) return false;
  if (entry.isGlob) {
    return matchesOwnedPathPattern(filePath, entry.rawPath);
  }
  if (entry.segments.length === 0) return false;
  return fileInfo.segments.length >= entry.segments.length && pathsOverlap(fileInfo.segments, entry.segments);
}

/** Resolves all code and glue ownership entries matching a workspace file path. */
export function matchGlueOwnershipForPath(index: GlueOwnershipIndex, filePath: string): GluePathMatch {
  const fileInfo = normalizeGluePathInfo(filePath, index.aliases, [], index.resolveRealPath);
  const posix = toPosixPath(filePath);
  const codeEntries: GlueOwnershipEntry[] = [];
  const glueEntries: GlueOwnershipEntry[] = [];
  const roles: GlueRole[] = [];
  const seenRoleKeys = new Set<string>();
  const roleKinds = new Set<GlueRoleKind>();

  for (const entry of index.entries) {
    if (!entryMatchesFilePath(entry, posix, fileInfo)) continue;
    if (entry.isGlue) {
      glueEntries.push(entry);
      for (const r of entry.roles) {
        const k = glueRoleKey(r);
        if (!seenRoleKeys.has(k)) {
          seenRoleKeys.add(k);
          roles.push(r);
          roleKinds.add(r.kind);
        }
      }
    } else {
      codeEntries.push(entry);
    }
  }

  let resolvedCodeEntries = codeEntries;
  if (codeEntries.length > 1) {
    let bestSpecificity = -1;
    for (const ce of codeEntries) {
      const spec = ce.isGlob ? ce.rawPath.replace(/[*?[\]]/g, '').length : ce.segments.length * 1000 + ce.rawPath.length;
      if (spec > bestSpecificity) bestSpecificity = spec;
    }
    resolvedCodeEntries = codeEntries.filter(ce => {
      const spec = ce.isGlob ? ce.rawPath.replace(/[*?[\]]/g, '').length : ce.segments.length * 1000 + ce.rawPath.length;
      return spec === bestSpecificity;
    });
  }

  if (glueEntries.length > 0 && resolvedCodeEntries.length > 0) {
    // Drop parent code entries (same-area or cross-area) when a strict-child owns glue entry claims this path,
    // preserving the invariant that owns(area) never admits carved-out glue files.
    resolvedCodeEntries = resolvedCodeEntries.filter(ce => !glueEntries.some(ge => isStrictPrefixCarveOut(ce, ge)));
  }

  const owningArea = glueEntries[0]?.area ?? resolvedCodeEntries[0]?.area;
  return {
    codeEntries: resolvedCodeEntries,
    glueEntries,
    isCode: resolvedCodeEntries.length > 0,
    isGlue: glueEntries.length > 0,
    ...(owningArea !== undefined ? { owningArea } : {}),
    roles,
    roleKinds,
  };
}

/** Returns true if a file path is covered by any `owns code`, `[code_areas]`, or `owns glue` entry. */
export function isPathOwnedOrGlue(index: GlueOwnershipIndex, filePath: string): boolean {
  const m = matchGlueOwnershipForPath(index, filePath);
  return m.isCode || m.isGlue;
}

/**
 * Evaluates a task/hook selector against locked baseline ownership (preventing G06 self-escalation).
 * `owns(area)` admits only baseline `owns code`; shared multi-role glue paths require all roles authorized.
 */
export function evaluateGlueTaskSelectorForPath(params: {
  readonly selector: TaskSelectorKind;
  readonly area: string;
  readonly roleFilter?: GlueRole;
  readonly baseIndex: GlueOwnershipIndex;
  readonly headIndex: GlueOwnershipIndex;
  readonly authorizedRolesForPath: readonly GlueRole[];
  readonly filePath: string;
}): boolean {
  const { selector, area, roleFilter, baseIndex, headIndex, authorizedRolesForPath, filePath } = params;
  const baseMatch = matchGlueOwnershipForPath(baseIndex, filePath);
  const headMatch = matchGlueOwnershipForPath(headIndex, filePath);

  const baseCodeHere = baseMatch.codeEntries.some(e => e.area === area);
  const baseGlueEntries = baseMatch.glueEntries.filter(e => e.area === area);
  const headGlueEntries = headMatch.glueEntries.filter(e => e.area === area);
  const baseGlueHere = baseGlueEntries.length > 0;
  const headGlueHere = headGlueEntries.length > 0;

  if (selector === 'sel_owns_code') {
    return taskSelectorAdmitsPath('sel_owns_code', baseCodeHere, baseMatch.isGlue || headMatch.isGlue, false);
  }

  if (baseGlueHere || headGlueHere) {
    const baselineRoles = baseGlueEntries.flatMap(e => e.roles);
    const proposedRoles = headGlueEntries.flatMap(e => e.roles);
    if (selector === 'sel_owns_glue_role') {
      if (roleFilter === undefined) return false;
      const targetKey = glueRoleKey(roleFilter);
      if (!baselineRoles.some(r => glueRoleKey(r) === targetKey)) return false;
    }
    return lockedPathAccess(selector, baselineRoles, proposedRoles, authorizedRolesForPath);
  }

  if (selector === 'sel_owns_all') {
    return taskSelectorAdmitsPath('sel_owns_all', baseCodeHere, false, false);
  }

  return taskSelectorAdmitsPath(selector, false, false, false);
}

/** Classifies `owns glue` header changes between `baseArea` and `headArea` via `classifyGlueHeaderDiff`. */
export function diffAreaGlueHeaders(
  areaName: string,
  baseArea: AreaEnv | undefined,
  headArea: AreaEnv | undefined,
  aliases: readonly (readonly [string, string])[] = [],
): readonly GlueHeaderDiffEntry[] {
  const collectMap = (area: AreaEnv | undefined): Map<string, readonly GlueRole[]> => {
    const out = new Map<string, readonly GlueRole[]>();
    if (area === undefined) return out;
    for (const clause of area.header.clauses) {
      if (clause.kind !== 'owns_glue') continue;
      const roles = clause.roles.map(toGlueRole);
      for (const p of clause.paths) {
        const key = normalizeGluePathInfo(p.value, aliases).normalizedPath;
        const prev = out.get(key) ?? [];
        out.set(key, [...prev, ...roles]);
      }
    }
    return out;
  };

  const baseMap = collectMap(baseArea);
  const headMap = collectMap(headArea);
  const allKeys = [...new Set([...baseMap.keys(), ...headMap.keys()])].sort();
  const diffs: GlueHeaderDiffEntry[] = [];

  for (const key of allKeys) {
    const baseRoles = baseMap.get(key);
    const headRoles = headMap.get(key);
    const inBase = baseRoles !== undefined;
    const inHead = headRoles !== undefined;
    const eq = inBase && inHead ? glueRolesEqual(baseRoles, headRoles) : false;
    const kind = classifyGlueHeaderDiff(inBase, inHead, eq);
    if (kind !== 'glue_diff_none') {
      diffs.push({ area: areaName, normalizedPath: key, kind, baseRoles: baseRoles ?? [], headRoles: headRoles ?? [] });
    }
  }

  return diffs;
}
