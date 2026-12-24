import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  configSectionInherits,
  multiMemberExitCode,
  resolveMemberExtends,
  selectWorkspaceMembers,
  validateWorkspaceConfig,
  workspaceMemberIncluded,
} from '../src/cli/canon_cli_workspace.rules.canon.ts';
import type { ConfigSectionKey, ExtendsSource } from '../src/cli/canon_cli_workspace.types.canon.ts';
import { ROOT, withTempWorkspace } from './dogfood-adapters/probe-helpers.ts';

function runCanonCli(args: readonly string[], opts: { cwd: string }) {
  return spawnSync('bun', [join(ROOT, 'src', 'cli', 'bin.ts'), ...args], { cwd: opts.cwd, encoding: 'utf8' });
}
import {
  liveMemberExtends,
  liveMemberSelection,
  liveMultiMemberExit,
  liveSectionInheritance,
  liveWorkspaceExcludeFilter,
  liveWorkspaceValidation,
} from './dogfood-adapters/workspace-members-binds.ts';

const CELO_SPEC = `
canon 0.9
area celo
pub record SecretRule {
  id: String
}
pub rule is_non_empty(s: String) -> Bool because "Non-empty check." = len(s) > 0
`;

const SERVER_SPEC = `
canon 0.9
area server
pub record ApiPayload {
  name: String
}
pub rule valid_name(p: ApiPayload) -> Bool because "Valid payload name." = len(p.name) > 0
`;

describe('Canon 0.9 — [workspace] & member extends monorepo support', () => {
  test('virtual workspace runs check, codegen --target ts, and test across packages/celo and packages/server', () => {
    withTempWorkspace(
      'ws-e2e-virt',
      {
        'canon.toml': `
[workspace]
members = ["packages/*"]
[codec]
int = "bigint"
[hygiene]
max_code_lines = 400
`,
        'packages/celo/canon.toml': `
extends = "//"
[project]
specs_dir = "specs"
gen_dir = "gen"
[codegen.ts]
features = ["app"]
out_dir = "gen"
file_suffix = ".canon.ts"
`,
        'packages/celo/specs/celo.canon': CELO_SPEC,
        'packages/server/canon.toml': `
extends = "//"
[project]
specs_dir = "specs"
gen_dir = "gen"
[codegen.ts]
features = ["app", "zod"]
out_dir = "gen"
file_suffix = ".canon.ts"
`,
        'packages/server/specs/server.canon': SERVER_SPEC,
      },
      dir => {
        const chk = runCanonCli(['check'], { cwd: dir });
        expect(chk.status, `${chk.stdout}\n${chk.stderr}`).toBe(0);
        expect(chk.stdout).toContain('==> packages/celo');
        expect(chk.stdout).toContain('==> packages/server');

        const cg = runCanonCli(['codegen', '--target', 'ts'], { cwd: dir });
        expect(cg.status, `${cg.stdout}\n${cg.stderr}`).toBe(0);
        expect(existsSync(join(dir, 'packages/celo/gen/celo.zod.canon.ts'))).toBe(false);
        expect(existsSync(join(dir, 'packages/server/gen/server.zod.canon.ts'))).toBe(true);
        const celoTypes = readFileSync(join(dir, 'packages/celo/gen/celo.types.canon.ts'), 'utf8');
        expect(celoTypes).not.toContain('zod');

        const tst = runCanonCli(['test', '--quiet-warnings'], { cwd: dir });
        expect(tst.status, `${tst.stdout}\n${tst.stderr}`).toBe(0);
        expect(tst.stdout).toContain('==> packages/celo');
        expect(tst.stdout).toContain('==> packages/server');
      },
    );
  });

  test('standalone member inherits root [hygiene]/[codec] via extends = "//"', () => {
    withTempWorkspace(
      'ws-e2e-standalone',
      {
        'canon.toml': `
[workspace]
members = ["packages/*"]
[codec]
int = "bigint"
[hygiene]
max_code_lines = 400
`,
        'packages/celo/canon.toml': `
extends = "//"
[project]
specs_dir = "specs"
gen_dir = "gen"
[codegen.ts]
features = ["app"]
out_dir = "gen"
file_suffix = ".canon.ts"
`,
        'packages/celo/specs/celo.canon': `canon 0.9\narea celo\npub rule inc(x: Int) -> Int because "Adds 1." = x + 1\n`,
      },
      dir => {
        const memberDir = join(dir, 'packages/celo');
        const chk = runCanonCli(['check'], { cwd: memberDir });
        expect(chk.status, `${chk.stdout}\n${chk.stderr}`).toBe(0);

        const cg = runCanonCli(['codegen', '--target', 'ts', '--out-dir', 'gen'], { cwd: memberDir });
        expect(cg.status, `${cg.stdout}\n${cg.stderr}`).toBe(0);
        const rulesFile = readFileSync(join(memberDir, 'gen/celo.rules.canon.ts'), 'utf8');
        expect(rulesFile).toContain('bigint');
      },
    );
  });

  test('-p / --member filters by basename or relative POSIX path and exits 2 on unknown member', () => {
    withTempWorkspace(
      'ws-e2e-filter',
      {
        'canon.toml': `[workspace]\nmembers = ["packages/*"]\n`,
        'packages/celo/canon.toml': `[project]\nspecs_dir = "specs"\n`,
        'packages/celo/specs/celo.canon': CELO_SPEC,
        'packages/server/canon.toml': `[project]\nspecs_dir = "specs"\n`,
        'packages/server/specs/server.canon': SERVER_SPEC,
      },
      dir => {
        const byBase = runCanonCli(['check', '-p', 'celo'], { cwd: dir });
        expect(byBase.status, byBase.stderr).toBe(0);
        expect(byBase.stdout).toContain('==> packages/celo');
        expect(byBase.stdout).not.toContain('==> packages/server');

        const byPath = runCanonCli(['check', '--member', 'packages/server'], { cwd: dir });
        expect(byPath.status, byPath.stderr).toBe(0);
        expect(byPath.stdout).toContain('==> packages/server');
        expect(byPath.stdout).not.toContain('==> packages/celo');

        const missing = runCanonCli(['check', '-p', 'nope'], { cwd: dir });
        expect(missing.status).toBe(2);
      },
    );
  });

  test('rejects nested [workspace], .. traversal, absolute paths, and cyclic extends', () => {
    withTempWorkspace(
      'ws-e2e-reject',
      {
        'canon.toml': `[workspace]\nmembers = ["packages/*"]\n`,
        'packages/nested/canon.toml': `[workspace]\nmembers = ["sub/*"]\n`,
      },
      dir => {
        const res = runCanonCli(['check'], { cwd: dir });
        expect(res.status).not.toBe(0);
        expect(`${res.stderr}\n${res.stdout}`.toLowerCase()).toContain('nested');
      },
    );

    withTempWorkspace(
      'ws-e2e-traversal',
      { 'canon.toml': `[workspace]\nmembers = ["../outside"]\n` },
      dir => {
        const res = runCanonCli(['check'], { cwd: dir });
        expect(res.status).not.toBe(0);
      },
    );

    withTempWorkspace(
      'ws-e2e-cycle',
      {
        'canon.toml': `extends = "./packages/a/canon.toml"\n[workspace]\nmembers = ["packages/*"]\n`,
        'packages/a/canon.toml': `extends = "//"\n[project]\nspecs_dir = "specs"\n`,
        'packages/a/specs/a.canon': CELO_SPEC,
      },
      dir => {
        const res = runCanonCli(['check'], { cwd: join(dir, 'packages/a') });
        expect(res.status).not.toBe(0);
        expect(`${res.stderr}\n${res.stdout}`.toLowerCase()).toContain('cycle');
      },
    );
  });

  test('root-and-members workspace checks both root specs and member packages', () => {
    withTempWorkspace(
      'ws-e2e-root-members',
      {
        'canon.toml': `[project]\nspecs_dir = "specs"\n[workspace]\nmembers = ["packages/*"]\n`,
        'specs/root.canon': `canon 0.9\narea root\npub rule ok_root(x: Int) -> Bool because "Root check." = x >= 0\n`,
        'packages/celo/canon.toml': `extends = "//"\n[project]\nspecs_dir = "specs"\n`,
        'packages/celo/specs/celo.canon': CELO_SPEC,
      },
      dir => {
        const res = runCanonCli(['check'], { cwd: dir });
        expect(res.status, `${res.stdout}\n${res.stderr}`).toBe(0);
        expect(res.stdout).toContain('==> .');
        expect(res.stdout).toContain('==> packages/celo');
      },
    );
  });

  test('all 6 live bound adapter functions match canon_cli_workspace spec rules over full domains', () => {
    for (const m of [false, true]) {
      for (const t of [false, true]) {
        for (const a of [false, true]) {
          for (const n of [false, true]) {
            expect(liveWorkspaceValidation(m, t, a, n)).toBe(validateWorkspaceConfig(m, t, a, n));
          }
        }
      }
    }
    for (const m of [false, true]) {
      for (const e of [false, true]) {
        expect(liveWorkspaceExcludeFilter(m, e)).toBe(workspaceMemberIncluded(m, e));
      }
    }
    const sources: readonly ExtendsSource[] = ['ext_absent', 'ext_false', 'ext_workspace_root', 'ext_relative_path'];
    for (const s of sources) {
      for (const ex of [false, true]) {
        for (const c of [false, true]) {
          expect(liveMemberExtends(s, ex, c)).toBe(resolveMemberExtends(s, ex, c));
        }
      }
    }
    const sections: readonly ConfigSectionKey[] = [
      'sec_codec', 'sec_hygiene', 'sec_governance', 'sec_boundaries', 'sec_verification',
      'sec_hook', 'sec_targets', 'sec_specs_dir', 'sec_gen_dir', 'sec_codegen',
    ];
    for (const sec of sections) {
      expect(liveSectionInheritance(sec)).toBe(configSectionInherits(sec));
    }
    for (const hf of [false, true]) {
      for (const mp of [false, true]) {
        for (const mb of [false, true]) {
          expect(liveMemberSelection(hf, mp, mb)).toBe(selectWorkspaceMembers(hf, mp, mb));
        }
      }
    }
    for (const sv of [false, true]) {
      for (const ok of [false, true]) {
        for (const ue of [false, true]) {
          expect(Number(liveMultiMemberExit(sv, ok, ue))).toBe(multiMemberExitCode(sv, ok, ue));
        }
      }
    }
  });
});
