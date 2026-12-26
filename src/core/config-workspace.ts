/**
 * Pure Core `[workspace]` and member `extends` manifest configuration helpers.
 *
 * Pure module (zero `node:` / `bun:` / `typescript` / `src/cli/` imports).
 */

import type { CanonConfig } from './config.ts';
import type { CanonDependencyEntry } from './config-dependencies.ts';
import { asStringArray, asTable, assertKnownKeys } from './config-sections.ts';
import { CanonConfigError, parseTomlDocument, type TomlValue } from './toml.ts';

/** Declarative `[workspace]` configuration parsed from a workspace root `canon.toml`. */
export interface WorkspaceConfig {
  readonly members: readonly string[];
  readonly exclude: readonly string[];
}

/** Validated `extends` directive on a member `canon.toml` (`"//"`, relative path, or `false`). */
export type MemberExtendsValue = string | false;

/** Top-level `canon.toml` sections inherited from the workspace root when omitted by a member. */
export const INHERITED_CONFIG_SECTIONS = Object.freeze([
  'codec',
  'hygiene',
  'governance',
  'boundaries',
  'verification',
  'hook',
  'targets',
  'dependencies',
] as const);

/** Top-level `canon.toml` sections that always remain member-local. */
export const MEMBER_LOCAL_CONFIG_SECTIONS = Object.freeze(['project', 'codegen', 'code_areas'] as const);

const ALLOWED_WORKSPACE_KEYS = new Set(['members', 'exclude']);

/** Returns `true` when `pattern` contains a `..` path traversal segment. */
export function hasWorkspacePathTraversal(pattern: string): boolean {
  return pattern.replace(/\\/g, '/').split('/').includes('..');
}

/** Returns `true` when `pattern` is an absolute POSIX or Windows path. */
export function isAbsoluteWorkspacePath(pattern: string): boolean {
  const norm = pattern.replace(/\\/g, '/');
  return norm.startsWith('/') || /^[A-Za-z]:/.test(norm);
}

function validateWorkspacePatternList(raw: readonly string[], keyPath: string, rejectDuplicates: boolean): readonly string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    const trimmed = item.trim();
    if (trimmed.length === 0 || item.includes('\0')) {
      throw new CanonConfigError(`Invalid "${keyPath}" entry ${JSON.stringify(item)}: expected a non-empty relative path or glob.`);
    }
    if (isAbsoluteWorkspacePath(trimmed)) {
      throw new CanonConfigError(`Invalid "${keyPath}" entry ${JSON.stringify(item)}: absolute paths are not allowed.`);
    }
    if (hasWorkspacePathTraversal(trimmed)) {
      throw new CanonConfigError(`Invalid "${keyPath}" entry ${JSON.stringify(item)}: ".." path traversal is not allowed.`);
    }
    const norm = trimmed.replace(/\\/g, '/').replace(/\/+$/, '');
    if (norm.length === 0) {
      throw new CanonConfigError(`Invalid "${keyPath}" entry ${JSON.stringify(item)}: expected a non-empty relative path or glob.`);
    }
    if (seen.has(norm)) {
      if (rejectDuplicates) {
        throw new CanonConfigError(`Duplicate "${keyPath}" entry ${JSON.stringify(item)}.`);
      }
      continue;
    }
    seen.add(norm);
    out.push(norm);
  }
  return out;
}

/** Parses and validates `[workspace]` from a root `canon.toml`. Returns `undefined` when absent. */
export function parseWorkspaceConfig(raw: TomlValue | undefined): WorkspaceConfig | undefined {
  if (raw === undefined) return undefined;
  const table = asTable(raw, 'workspace');
  assertKnownKeys(table, ALLOWED_WORKSPACE_KEYS, 'workspace');

  if (table.members === undefined) {
    throw new CanonConfigError('Expected "[workspace].members" to be a non-empty array of relative path patterns.');
  }
  const rawMembers = asStringArray(table.members, 'workspace.members', []);
  if (rawMembers.length === 0) {
    throw new CanonConfigError('Expected "[workspace].members" to contain at least one member pattern.');
  }
  const members = validateWorkspacePatternList(rawMembers, 'workspace.members', true);

  const rawExclude = asStringArray(table.exclude, 'workspace.exclude', []);
  const exclude = validateWorkspacePatternList(rawExclude, 'workspace.exclude', false);

  return { members, exclude };
}

/** Parses and validates top-level `extends` (`"//"`, relative path, or `false`). */
export function parseMemberExtends(raw: TomlValue | undefined): MemberExtendsValue | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw === 'boolean') {
    if (raw === false) return false;
    throw new CanonConfigError('Invalid "extends = true": expected "//", a relative path string, or false.');
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (trimmed.length === 0 || raw.includes('\0')) {
      throw new CanonConfigError('Invalid "extends": expected "//", a non-empty relative path string, or false.');
    }
    if (trimmed === '//') return '//';
    if (isAbsoluteWorkspacePath(trimmed)) {
      throw new CanonConfigError(`Invalid "extends = ${JSON.stringify(raw)}": expected "//" or a relative path.`);
    }
    return trimmed;
  }
  throw new CanonConfigError('Expected "extends" to be "//", a relative path string, or false.');
}

/** Returns the set of top-level keys explicitly present in a `canon.toml` document. */
export function getPresentConfigSections(tomlText: string): ReadonlySet<string> {
  const raw = parseTomlDocument(tomlText);
  return new Set(Object.keys(raw));
}

/**
 * Merges a workspace root `CanonConfig` into a member `CanonConfig`.
 *
 * Inherited sections (`codec`, `hygiene`, `governance`, `boundaries`, `verification`,
 * `hook`, `targets`) come from `root` when omitted by `member`; `project`, `codegen`,
 * and `code_areas` always remain member-local, and `root.workspace` is never inherited.
 */
export function mergeWorkspaceMemberConfig(
  root: CanonConfig,
  member: CanonConfig,
  memberPresentSections: ReadonlySet<string>,
): CanonConfig {
  const dependencies: Record<string, CanonDependencyEntry> = Object.create(null) as Record<string, CanonDependencyEntry>;
  Object.assign(dependencies, root.dependencies, member.dependencies);
  return {
    project: member.project,
    targets: memberPresentSections.has('targets') ? member.targets : root.targets,
    dependencies,
    codec: memberPresentSections.has('codec') ? member.codec : root.codec,
    codegen: member.codegen,
    code_areas: member.code_areas,
    verification: memberPresentSections.has('verification') ? member.verification : root.verification,
    boundaries: memberPresentSections.has('boundaries') ? member.boundaries : root.boundaries,
    hygiene: memberPresentSections.has('hygiene') ? member.hygiene : root.hygiene,
    governance: memberPresentSections.has('governance') ? member.governance : root.governance,
    hook: memberPresentSections.has('hook') ? member.hook : root.hook,
    ...(member.extends !== undefined ? { extends: member.extends } : {}),
  };
}
