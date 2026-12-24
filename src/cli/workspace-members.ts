import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, join, posix as pathPosix, resolve } from 'node:path';
import {
  getPresentConfigSections,
  hasWorkspacePathTraversal,
  isAbsoluteWorkspacePath,
  mergeWorkspaceMemberConfig,
  parseCanonConfig,
  type CanonConfig,
} from '../core/index.ts';
import { toPosixPath } from '../core/paths.ts';
import {
  configSectionInherits,
  resolveMemberExtends,
  selectWorkspaceMembers,
  validateWorkspaceConfig,
  workspaceMemberIncluded,
} from './canon_cli_workspace.rules.canon.ts';
import type {
  ConfigSectionKey,
  ExtendsSource,
  MemberExtendsVerdict,
  MemberFilterVerdict,
  MemberSelectVerdict,
  WorkspaceValidationVerdict,
} from './canon_cli_workspace.types.canon.ts';

export interface WorkspaceMember {
  readonly relPath: string;
  readonly name: string;
  readonly dir: string;
  readonly configPath: string;
  readonly isRoot?: boolean;
}

const SKIP_WALK_DIRS = new Set(['node_modules', '.git', 'dist', '.canon']);

const SECTION_KEY_MAP: readonly (readonly [ConfigSectionKey, string])[] = Object.freeze([
  ['sec_codec', 'codec'],
  ['sec_hygiene', 'hygiene'],
  ['sec_governance', 'governance'],
  ['sec_boundaries', 'boundaries'],
  ['sec_verification', 'verification'],
  ['sec_hook', 'hook'],
  ['sec_targets', 'targets'],
  ['sec_specs_dir', 'specs_dir'],
  ['sec_gen_dir', 'gen_dir'],
  ['sec_codegen', 'codegen'],
]);

function normalizeMemberSelector(raw: string): string {
  const trimmed = raw.trim().replaceAll('\\', '/').replace(/\/+/g, '/');
  if (trimmed.length === 0) return '';
  const noTrail = trimmed.replace(/\/+$/, '');
  if (noTrail.length === 0) return '';
  const stripped = noTrail.replace(/^(?:\.\/)+/, '');
  return stripped === '' || stripped === '.' ? '.' : stripped;
}

function canonicalPath(p: string): string {
  const abs = resolve(p);
  try {
    return realpathSync(abs);
  } catch {
    return abs;
  }
}

function normalizeRelPattern(raw: string): string {
  return toPosixPath(raw.trim()).replace(/^(?:\.\/)+/, '').replace(/\/+$/, '');
}

/** Matches a normalized relative POSIX directory path against a workspace glob pattern. */
export function matchMemberGlob(relPosix: string, rawPattern: string): boolean {
  const target = normalizeRelPattern(relPosix);
  const pattern = normalizeRelPattern(rawPattern);
  if (pattern.length === 0) return false;
  let re = '^';
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]!;
    if (ch === '*') {
      if (pattern[i + 1] === '*') {
        if (pattern[i + 2] === '/') {
          re += '(?:.*/)?';
          i += 2;
        } else {
          re += '.*';
          i += 1;
        }
      } else {
        re += '[^/]*';
      }
    } else if (ch === '?') {
      re += '[^/]';
    } else {
      re += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    }
  }
  re += '$';
  return new RegExp(re).test(target);
}

/** Validates a root `[workspace]` config table using the `canon_cli_workspace` contract. */
export function validateWorkspaceRootConfig(
  config: CanonConfig,
): { readonly ok: true; readonly verdict: 'ws_valid' } | { readonly ok: false; readonly verdict: WorkspaceValidationVerdict; readonly error: string } {
  const ws = config.workspace;
  if (ws === undefined) return { ok: true, verdict: 'ws_valid' };
  const allPatterns = [...ws.members, ...ws.exclude];
  const verdict = validateWorkspaceConfig(
    ws.members.length > 0,
    allPatterns.some(hasWorkspacePathTraversal),
    allPatterns.some(isAbsoluteWorkspacePath),
    false,
  );
  if (verdict === 'ws_valid') return { ok: true, verdict };
  const msg =
    verdict === 'ws_reject_empty_members'
      ? '[workspace].members must contain at least one pattern.'
      : verdict === 'ws_reject_traversal'
        ? '[workspace] patterns must not contain ".." path traversal.'
        : '[workspace] patterns must be relative POSIX paths.';
  return { ok: false, verdict, error: msg };
}

/** Discovers sorted workspace member directories matching `members` minus `exclude`. */
export function discoverWorkspaceMembers(
  workspaceRoot: string,
  config: CanonConfig,
): { readonly ok: true; readonly members: readonly WorkspaceMember[] } | { readonly ok: false; readonly error: string } {
  const ws = config.workspace;
  if (ws === undefined) return { ok: true, members: [] };
  const valid = validateWorkspaceRootConfig(config);
  if (!valid.ok) return valid;

  const members: WorkspaceMember[] = [];
  let nestedError: string | undefined;

  const walk = (absDir: string, relDir: string, insideIncludedMember = false): void => {
    if (nestedError !== undefined) return;
    let entries;
    try {
      entries = readdirSync(absDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    } catch {
      return;
    }
    for (const entry of entries) {
      if (nestedError !== undefined) return;
      if (!entry.isDirectory() || SKIP_WALK_DIRS.has(entry.name)) continue;
      const abs = join(absDir, entry.name);
      const rel = relDir === '' ? entry.name : pathPosix.join(relDir, entry.name);
      const cfgPath = join(abs, 'canon.toml');
      if (existsSync(cfgPath)) {
        const matchedMembers = ws.members.some(p => matchMemberGlob(rel, p));
        const matchedExclude = ws.exclude.some(p => matchMemberGlob(rel, p));
        const verdict: MemberFilterVerdict = workspaceMemberIncluded(matchedMembers, matchedExclude);
        if (verdict === 'member_included' || (insideIncludedMember && !matchedExclude)) {
          let hasNested: boolean;
          try {
            const rawText = readFileSync(cfgPath, 'utf8');
            hasNested = getPresentConfigSections(rawText).has('workspace');
          } catch (err) {
            nestedError = `Failed to read member manifest "${rel}/canon.toml": ${err instanceof Error ? err.message : String(err)}`;
            return;
          }
          const nestedVerdict = validateWorkspaceConfig(true, false, false, hasNested);
          if (nestedVerdict === 'ws_reject_nested_workspace') {
            nestedError = `Nested [workspace] is not allowed in workspace member "${rel}" ("${rel}/canon.toml").`;
            return;
          }
        }
        if (verdict === 'member_included') {
          members.push({ relPath: rel, name: entry.name, dir: abs, configPath: cfgPath });
        }
        walk(abs, rel, insideIncludedMember || verdict === 'member_included');
        continue;
      }
      walk(abs, rel, insideIncludedMember);
    }
  };

  walk(workspaceRoot, '');
  if (nestedError !== undefined) return { ok: false, error: nestedError };
  members.sort((a, b) => (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0));
  return { ok: true, members };
}

/** Walks ancestor directories (stopping at `.git` or filesystem root) for a `[workspace]` manifest. */
export function findWorkspaceRootManifest(startDir: string): string | null {
  let cur = resolve(startDir);
  while (true) {
    const candidate = join(cur, 'canon.toml');
    if (existsSync(candidate)) {
      try {
        if (getPresentConfigSections(readFileSync(candidate, 'utf8')).has('workspace')) {
          return candidate;
        }
      } catch {
        // Ignore unreadable ancestor manifests.
      }
    }
    if (existsSync(join(cur, '.git'))) return null;
    const parent = dirname(cur);
    if (parent === cur) return null;
    cur = parent;
  }
}

function isExistingFile(p: string | null): boolean {
  if (p === null) return false;
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

function resolveExtendsFilePath(rawTarget: string | null): string | null {
  if (rawTarget === null) return null;
  try {
    return statSync(rawTarget).isDirectory() ? join(rawTarget, 'canon.toml') : rawTarget;
  } catch {
    return rawTarget;
  }
}

/** Resolves `extends` inheritance (`"//"`, relative path, or `false`) for a member manifest. */
export function resolveMemberExtendsConfig(
  memberConfigPath: string,
  rawText: string,
  memberConfig?: CanonConfig,
  visited: ReadonlySet<string> = new Set(),
):
  | { readonly ok: true; readonly config: CanonConfig; readonly verdict: MemberExtendsVerdict }
  | { readonly ok: false; readonly verdict: MemberExtendsVerdict; readonly error: string } {
  const cfg = memberConfig ?? parseCanonConfig(rawText);
  const ext = cfg.extends;
  const source: ExtendsSource =
    ext === undefined ? 'ext_absent' : ext === false ? 'ext_false' : ext === '//' ? 'ext_workspace_root' : 'ext_relative_path';

  const selfCanon = canonicalPath(memberConfigPath);
  const memberDir = dirname(resolve(memberConfigPath));
  const rawTarget =
    source === 'ext_workspace_root'
      ? findWorkspaceRootManifest(dirname(memberDir))
      : source === 'ext_relative_path'
        ? resolve(memberDir, ext as string)
        : null;
  const targetPath = resolveExtendsFilePath(rawTarget);

  const targetExists = isExistingFile(targetPath);
  const targetCanon = targetPath !== null ? canonicalPath(targetPath) : null;
  const hasCycle = targetCanon !== null && (targetCanon === selfCanon || visited.has(targetCanon));
  const verdict = resolveMemberExtends(source, targetExists, hasCycle);

  if (verdict === 'ext_opt_out') return { ok: true, config: cfg, verdict };
  if (verdict === 'ext_reject_cycle') {
    return { ok: false, verdict, error: `Cyclic "extends" reference detected in "${memberConfigPath}" -> "${String(ext)}".` };
  }
  if (verdict === 'ext_reject_missing_target' || targetPath === null) {
    return {
      ok: false,
      verdict: 'ext_reject_missing_target',
      error:
        source === 'ext_workspace_root'
          ? `No ancestor workspace canon.toml with [workspace] found for extends = "//" in "${memberConfigPath}".`
          : `Extended config target "${String(ext)}" not found from "${memberConfigPath}".`,
    };
  }

  const nextVisited = new Set(visited);
  nextVisited.add(selfCanon);
  const baseRaw = readFileSync(targetPath, 'utf8');
  const baseCfg = parseCanonConfig(baseRaw);
  const resolvedBase = resolveMemberExtendsConfig(targetPath, baseRaw, baseCfg, nextVisited);
  if (!resolvedBase.ok) return resolvedBase;

  const present = getPresentConfigSections(rawText);
  const effectivePresent = new Set<string>(present);
  for (const [secKey, name] of SECTION_KEY_MAP) {
    if (!configSectionInherits(secKey)) effectivePresent.add(name);
  }
  return { ok: true, config: mergeWorkspaceMemberConfig(resolvedBase.config, cfg, effectivePresent), verdict };
}

/** Filters discovered workspace members by `-p` / `--member` values (relative POSIX path or basename). */
export function filterWorkspaceMembers(
  members: readonly WorkspaceMember[],
  rawFilters: readonly string[],
):
  | { readonly ok: true; readonly selected: readonly WorkspaceMember[]; readonly verdict: MemberSelectVerdict }
  | { readonly ok: false; readonly verdict: MemberSelectVerdict; readonly error: string } {
  if (rawFilters.length === 0) {
    const verdict = selectWorkspaceMembers(false, false, false);
    return { ok: true, selected: members, verdict };
  }
  const filters = rawFilters.map(normalizeMemberSelector);
  if (filters.some(f => f.length === 0)) {
    return {
      ok: false,
      verdict: 'select_reject_no_match',
      error: 'Workspace member selector must not be empty.',
    };
  }

  const selected: WorkspaceMember[] = [];
  const matchedFilters = new Set<string>();
  for (const member of members) {
    const memberRel = normalizeMemberSelector(member.relPath);
    const memberName = member.name || basename(member.dir);
    let matchesRel = false;
    let matchesBase = false;
    for (const f of filters) {
      if (f === memberRel) {
        matchesRel = true;
        matchedFilters.add(f);
      } else if (f === memberName) {
        matchesBase = true;
        matchedFilters.add(f);
      }
    }
    if (selectWorkspaceMembers(true, matchesRel, matchesBase) === 'select_ok') {
      selected.push(member);
    }
  }

  const unmatched = filters.filter(f => !matchedFilters.has(f));
  if (selected.length === 0 || unmatched.length > 0) {
    const avail = members.map(m => m.relPath).join(', ') || '(none)';
    return {
      ok: false,
      verdict: 'select_reject_no_match',
      error: `Unknown workspace member(s): ${unmatched.join(', ')}. Available: ${avail}`,
    };
  }
  return { ok: true, selected, verdict: 'select_ok' };
}
