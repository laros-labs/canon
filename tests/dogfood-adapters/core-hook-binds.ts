import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { evaluatePreToolHook, isProtectedSpecPath } from '../../src/core/index.ts';
import { canonicalDiskPath } from '../../src/cli/args.ts';
import { createMemoProbe, withTempWorkspace } from './probe-helpers.ts';

function mapHookResult(code?: string): string {
  if (code === undefined) return 'allow_tool';
  if (code === 'SPEC_LOCKED') return 'block_spec_locked';
  if (code === 'NO_VERIFY_BLOCKED') return 'block_no_verify';
  return 'block_invalid_input';
}

function checkCmdsBlocked(cmds: readonly string[], opts?: Parameters<typeof evaluatePreToolHook>[1]): string {
  let code: string | undefined;
  for (const cmd of cmds) {
    const res = evaluatePreToolHook(JSON.stringify({ tool_name: 'Bash', tool_input: { command: cmd } }), opts);
    if (res.allow) return 'allow_tool';
    code = res.code;
  }
  return mapHookResult(code);
}

function evalHookFirewallCase(c: string): string {
  switch (c) {
    case 'protected_known_and_toml': {
      const k = evaluatePreToolHook(JSON.stringify({ tool_name: 'Write', tool_input: { path: 'tests/payments.known.json' } }));
      const t = evaluatePreToolHook(JSON.stringify({ tool_name: 'edit_file', tool_input: { TargetFile: './canon.toml' } }));
      const caseToml = evaluatePreToolHook(JSON.stringify({ tool_name: 'replace', tool_input: { path: 'Canon.toml' } }));
      const wf = evaluatePreToolHook(JSON.stringify({ tool_name: 'write_file', tool_input: { Path: 'specs/auth.canon' } }));
      if (!k.allow && !t.allow && !caseToml.allow && !wf.allow) return 'block_spec_locked';
      return 'allow_tool';
    }
    case 'unlock_env_and_decision': {
      const e = evaluatePreToolHook(JSON.stringify({ tool_name: 'Edit', tool_input: { file_path: 'specs/payments.canon' } }), {
        specUnlocked: true,
      });
      const d = evaluatePreToolHook(JSON.stringify({ tool_name: 'Edit', tool_input: { file_path: 'specs/payments.canon' } }), {
        decisionUnlock: 'd_01J9X',
      });
      return e.allow && d.allow ? 'allow_tool' : 'block_spec_locked';
    }
    case 'symlink_alias_protection':
      return withTempWorkspace('hook-sym', {}, root => {
        const ws = join(root, 'workspace');
        const alias = join(root, 'workspace-alias');
        mkdirSync(join(ws, 'specs'), { recursive: true });
        writeFileSync(join(ws, 'canon.toml'), '');
        symlinkSync(ws, alias, 'dir');
        const opts = { specsDir: 'specs', workspaceRoot: ws, canonicalizePath: canonicalDiskPath };
        const b1 = evaluatePreToolHook(JSON.stringify({ tool_name: 'Write', tool_input: { file_path: join(alias, 'canon.toml') } }), opts);
        const b2 = evaluatePreToolHook(
          JSON.stringify({ tool_name: 'Write', tool_input: { file_path: join(alias, 'specs/draft.canon') } }),
          opts,
        );
        const ok = evaluatePreToolHook(JSON.stringify({ tool_name: 'Write', tool_input: { file_path: join(alias, 'src/app.ts') } }), opts);
        const anchoredOk =
          isProtectedSpecPath('/repo/specs/a.canon', 'specs', '/repo') &&
          isProtectedSpecPath('/repo/canon.toml', 'specs', '/repo') &&
          !isProtectedSpecPath('/other/specs/a.canon', 'specs', '/repo');
        return !b1.allow && !b2.allow && ok.allow && anchoredOk ? 'block_spec_locked' : 'allow_tool';
      });
    case 'symlink_specs_outside_root':
      return withTempWorkspace('hook-sym-ext', {}, root => {
        const ws = join(root, 'workspace');
        const ext = join(root, 'external-specs');
        mkdirSync(ws, { recursive: true });
        mkdirSync(ext, { recursive: true });
        writeFileSync(join(ext, 'foo.canon'), 'canon 0.8\narea foo\n');
        symlinkSync(ext, join(ws, 'specs'), 'dir');
        const opts = { specsDir: 'specs', workspaceRoot: ws, canonicalizePath: canonicalDiskPath };
        const res = evaluatePreToolHook(JSON.stringify({ tool_name: 'Write', tool_input: { file_path: join(ext, 'foo.canon') } }), opts);
        return !res.allow && res.code === 'SPEC_LOCKED' ? 'block_spec_locked' : 'allow_tool';
      });
    case 'readonly_cat_allowed':
      return evaluatePreToolHook(JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'cat specs/auth.canon | head -n 20' } })).allow
        ? 'allow_tool'
        : 'block_spec_locked';
    case 'no_verify_all_bypasses':
      return checkCmdsBlocked(
        [
          'git commit --no-verify -m x',
          'git commit -n -m x',
          'git commit -an -m x',
          'git commit "--no-verify" -m x',
          'git commit --no-veri -m x',
          'git -ccore.hookspath=/dev/null commit -m x',
          'git --config-env core.hookspath=MY_VAR commit -m x',
          'GIT_CONFIG_PARAMETERS="\'core.hooksPath=/tmp/h\'" git commit -m x',
          'HUSKY=0 git push origin main',
          'bash -c -- "git commit --no-verify"',
        ],
        { specUnlocked: true },
      );
    case 'bash_mutators_and_wrappers':
      return checkCmdsBlocked([
        'echo "oops" >> specs/auth.canon',
        'sleep 1 & rm specs/a.canon',
        'echo hi >| specs/a.canon',
        'cp --target-directory=specs/a.canon /tmp/x',
        'sed --in-place "s/a/b/" specs/a.canon',
        'git -C . checkout specs/a.canon',
        "python3.12 -c \"import shutil; shutil.copy('/tmp/x', 'specs/a.canon')\"",
        'bash -c "echo bad > specs/a.canon"',
        'bash -c -- "rm specs/a.canon"',
        'echo bad > ""specs/a.canon',
        'echo bad > canon."toml"',
        'mv -t specs /tmp/new.canon',
        "bun -e \"Bun.write('specs/a.canon', 'x')\"",
        'node -e "fs.rmSync(\'specs/a.canon\')"',
        'find specs -name "*.canon" -delete',
      ]);
    case 'argv_and_apply_patch': {
      const sh = evaluatePreToolHook(JSON.stringify({ tool_name: 'shell', tool_input: { command: ['rm', 'SPECS/a.canon'] } }));
      const patch = evaluatePreToolHook(
        JSON.stringify({
          tool_name: 'apply_patch',
          tool_input: { patch: '*** Begin Patch\n*** Update File: specs/a.CANON\n*** End Patch' },
        }),
      );
      return !sh.allow && !patch.allow ? 'block_spec_locked' : 'allow_tool';
    }
    case 'fail_closed_invalid_payload': {
      const a = evaluatePreToolHook('[]');
      const o = evaluatePreToolHook('{}');
      return !a.allow && !o.allow ? mapHookResult(a.code) : 'allow_tool';
    }
    default:
      throw new Error(`Unknown HookFirewallCase "${c}"`);
  }
}

/** Memoized adversarial pre-tool hook firewall probe bound by `canon_core::live_hook_firewall_case`. */
export const liveHookFirewallCase = createMemoProbe(evalHookFirewallCase);
