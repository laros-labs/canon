import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import type {
  ConfigSectionKey,
  ExtendsSource,
  MemberExtendsVerdict,
  MemberFilterVerdict,
  MemberSelectVerdict,
  WorkspaceValidationVerdict,
} from '../../src/cli/canon_cli_workspace.types.canon.ts';
import {
  discoverWorkspaceMembers,
  filterWorkspaceMembers,
  resolveMemberExtendsConfig,
  validateWorkspaceRootConfig,
  type WorkspaceMember,
} from '../../src/cli/workspace-members.ts';
import { DEFAULT_CANON_CONFIG, type CanonConfig } from '../../src/core/config.ts';
import { ROOT, withTempWorkspace } from './probe-helpers.ts';

function runSrcCanonCli(args: readonly string[], cwd: string) {
  return spawnSync('bun', [join(ROOT, 'src', 'cli', 'bin.ts'), ...args], { cwd, encoding: 'utf8' });
}

const wsValCache = new Map<string, WorkspaceValidationVerdict>();
/** Calls live `validateWorkspaceRootConfig` / `discoverWorkspaceMembers` on real config/workspace dirs. */
export function liveWorkspaceValidation(
  hasMembers: boolean,
  hasTraversal: boolean,
  hasAbsolutePath: boolean,
  memberHasNestedWorkspace: boolean,
): WorkspaceValidationVerdict {
  const key = `${hasMembers}|${hasTraversal}|${hasAbsolutePath}|${memberHasNestedWorkspace}`;
  const cached = wsValCache.get(key);
  if (cached !== undefined) return cached;

  const members = !hasMembers
    ? []
    : [
        ...(hasTraversal ? ['../escape'] : []),
        ...(hasAbsolutePath ? ['/abs/pkg'] : []),
        ...(!hasTraversal && !hasAbsolutePath ? ['packages/*'] : []),
      ];
  const config: CanonConfig = { ...DEFAULT_CANON_CONFIG, workspace: { members, exclude: [] } };
  let verdict: WorkspaceValidationVerdict;
  if (!hasMembers || hasTraversal || hasAbsolutePath) {
    const res = validateWorkspaceRootConfig(config);
    verdict = res.ok ? 'ws_valid' : res.verdict;
  } else {
    const files: Record<string, string> = {
      'canon.toml': `[workspace]\nmembers = ["packages/*"]\n`,
      'packages/a/canon.toml': memberHasNestedWorkspace ? `[workspace]\nmembers = ["sub/*"]\n` : `[project]\nspecs_dir = "specs"\n`,
    };
    verdict = withTempWorkspace('ws-val', files, dir => {
      const res = discoverWorkspaceMembers(dir, config);
      if (res.ok) return 'ws_valid';
      return res.error.toLowerCase().includes('nested') ? 'ws_reject_nested_workspace' : 'ws_reject_empty_members';
    });
  }
  wsValCache.set(key, verdict);
  return verdict;
}

const excludeCache = new Map<string, MemberFilterVerdict>();
/** Calls live `discoverWorkspaceMembers` with real `members`/`exclude` globs. */
export function liveWorkspaceExcludeFilter(matchedMembers: boolean, matchedExclude: boolean): MemberFilterVerdict {
  const key = `${matchedMembers}|${matchedExclude}`;
  const cached = excludeCache.get(key);
  if (cached !== undefined) return cached;

  const members = matchedMembers ? ['packages/*'] : ['apps/*'];
  const exclude = matchedExclude ? ['packages/a'] : [];
  const config: CanonConfig = { ...DEFAULT_CANON_CONFIG, workspace: { members, exclude } };
  const verdict = withTempWorkspace(
    'ws-excl',
    {
      'canon.toml': `[workspace]\nmembers = ${JSON.stringify(members)}\nexclude = ${JSON.stringify(exclude)}\n`,
      'packages/a/canon.toml': `[project]\nspecs_dir = "specs"\n`,
    },
    dir => {
      const res = discoverWorkspaceMembers(dir, config);
      if (!res.ok) throw new Error(res.error);
      if (res.members.some(m => m.relPath === 'packages/a')) return 'member_included';
      return matchedMembers ? 'member_excluded' : 'member_unmatched';
    },
  );
  excludeCache.set(key, verdict);
  return verdict;
}

const extCache = new Map<string, MemberExtendsVerdict>();
/** Calls live `resolveMemberExtendsConfig` on real root/member TOML files. */
export function liveMemberExtends(source: ExtendsSource, targetExists: boolean, hasCycle: boolean): MemberExtendsVerdict {
  const key = `${source}|${targetExists}|${hasCycle}`;
  const cached = extCache.get(key);
  if (cached !== undefined) return cached;

  const memberToml =
    source === 'ext_absent'
      ? `[project]\nspecs_dir = "specs"\n`
      : source === 'ext_false'
        ? `extends = false\n[project]\nspecs_dir = "specs"\n`
        : source === 'ext_workspace_root'
          ? `extends = "//"\n[project]\nspecs_dir = "specs"\n`
          : `extends = "${hasCycle ? './self.toml' : '../shared.toml'}"\n[project]\nspecs_dir = "specs"\n`;

  const files: Record<string, string> = { 'packages/a/canon.toml': memberToml };
  if (source === 'ext_workspace_root' && targetExists) {
    files['canon.toml'] = hasCycle
      ? `extends = "./packages/a/canon.toml"\n[workspace]\nmembers = ["packages/*"]\n`
      : `[workspace]\nmembers = ["packages/*"]\n[hygiene]\nmax_code_lines = 123\n`;
  } else if (source === 'ext_relative_path' && targetExists && hasCycle) {
    files['packages/a/self.toml'] = `extends = "./canon.toml"\n`;
  } else if (source === 'ext_relative_path' && targetExists) {
    files['packages/shared.toml'] = `[hygiene]\nmax_code_lines = 123\n`;
  }

  const verdict = withTempWorkspace('ws-ext', files, dir => {
    const res = resolveMemberExtendsConfig(join(dir, 'packages/a/canon.toml'), memberToml);
    return res.verdict;
  });
  extCache.set(key, verdict);
  return verdict;
}

const secCache = new Map<ConfigSectionKey, boolean>();
/** Calls live `mergeWorkspaceMemberConfig` with distinct sentinels for every config section. */
export function liveSectionInheritance(section: ConfigSectionKey): boolean {
  const cached = secCache.get(section);
  if (cached !== undefined) return cached;

  const rootText = `
[workspace]
members = ["packages/*"]
[project]
specs_dir = "root-specs"
gen_dir = "root-gen"
[codec]
int = "bigint"
[hygiene]
max_code_lines = 111
[governance]
require_decisions = true
[boundaries]
forbid_imports = [{ folders = ["src"], targets = ["root-ban"] }]
[verification]
fc_runs = 77
[hook]
spec_lock_mode = "ask"
[targets.custom]
enabled = true
[dependencies]
root_dep = { path = "../root-dep" }
[codegen.ts]
features = ["app", "validator"]
`;
  const memberText = `extends = "//"\n[project]\n`;
  const merged = withTempWorkspace('ws-sec', { 'canon.toml': rootText, 'packages/a/canon.toml': memberText }, dir => {
    const res = resolveMemberExtendsConfig(join(dir, 'packages/a/canon.toml'), memberText);
    if (!res.ok) throw new Error(res.error);
    return res.config;
  });

  const inherited: boolean =
    section === 'sec_codec'
      ? merged.codec.int === 'bigint'
      : section === 'sec_hygiene'
        ? merged.hygiene.max_code_lines === 111
        : section === 'sec_governance'
          ? merged.governance.require_decisions === true
          : section === 'sec_boundaries'
            ? (merged.boundaries.forbid_imports?.some(r => r.targets.includes('root-ban')) ?? false)
            : section === 'sec_verification'
              ? merged.verification.fc_runs === 77
              : section === 'sec_hook'
                ? merged.hook.spec_lock_mode === 'ask'
                : section === 'sec_targets'
                  ? merged.targets.custom?.enabled === true
                  : section === 'sec_dependencies'
                    ? merged.dependencies?.root_dep?.source === '../root-dep'
                    : section === 'sec_specs_dir'
                      ? merged.project.specs_dir === 'root-specs'
                      : section === 'sec_gen_dir'
                        ? merged.project.gen_dir === 'root-gen'
                        : merged.codegen.ts !== undefined;

  secCache.set(section, inherited);
  return inherited;
}

/** Calls live `filterWorkspaceMembers` with real `WorkspaceMember` entries. */
export function liveMemberSelection(hasFilter: boolean, matchesRelPosixPath: boolean, matchesBasename: boolean): MemberSelectVerdict {
  const members: readonly WorkspaceMember[] = [
    { relPath: 'packages/celo', name: 'celo', dir: '/ws/packages/celo', configPath: '/ws/packages/celo/canon.toml' },
    { relPath: 'packages/server', name: 'server', dir: '/ws/packages/server', configPath: '/ws/packages/server/canon.toml' },
  ];
  const filters = !hasFilter ? [] : matchesRelPosixPath ? ['packages/celo'] : matchesBasename ? ['server'] : ['nonexistent'];
  return filterWorkspaceMembers(members, filters).verdict;
}

const exitCache = new Map<string, bigint>();
/** Spawns live CLI `canon check` in a real temp workspace to verify multi-member exit codes. */
export function liveMultiMemberExit(selectionValid: boolean, allMembersPassed: boolean, hasUsageError: boolean): bigint {
  const key = `${selectionValid}|${allMembersPassed}|${hasUsageError}`;
  const cached = exitCache.get(key);
  if (cached !== undefined) return cached;

  const badSpec = `canon 1.0\narea a\nrule broken(x: Int) -> Bool because "Type error." = x\n`;
  const okSpec = `canon 1.0\narea a\nrule id(x: Int) -> Int because "Id." = x\nexample "id ok" because "Check id." { expect id(1) == 1 }\n`;
  const files: Record<string, string> = {
    'canon.toml': `[workspace]\nmembers = ["packages/*"]\n`,
    'packages/a/canon.toml': `extends = "//"\n[project]\nspecs_dir = "specs"\n`,
    'packages/a/specs/a.canon': allMembersPassed ? okSpec : badSpec,
  };
  const args = hasUsageError ? ['check', '--member'] : !selectionValid ? ['check', '-p', 'does-not-exist'] : ['check'];

  const code = withTempWorkspace('ws-exit', files, dir => {
    const res = runSrcCanonCli(args, dir);
    return BigInt(res.status ?? 3);
  });
  exitCache.set(key, code);
  return code;
}
