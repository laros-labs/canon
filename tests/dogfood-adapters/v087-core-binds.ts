import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { canonicalDiskPath } from '../../src/cli/args.ts';
import {
  CanonConfigError,
  DEFAULT_CANON_CONFIG,
  applyHygieneRatchet,
  attachCloneMembers,
  buildRatchetBaselineFromDiagnostics,
  checkProgram,
  evaluatePreToolHook,
  parse,
  parseCanonConfig,
  parseTaskContract,
  resolveHookWireResponse,
  type Diagnostic,
  type PreToolHookResult,
  type TaskHookContext,
} from '../../src/core/index.ts';
import { analyzeTsHygiene } from '../../src/targets/ts/index.ts';

function memoTuple<A extends readonly unknown[], R>(fn: (...args: A) => R): (...args: A) => R {
  const cache = new Map<string, R>();
  return (...args: A): R => {
    const key = JSON.stringify(args);
    if (cache.has(key)) return cache.get(key)!;
    const val = fn(...args);
    cache.set(key, val);
    return val;
  };
}

function makeW514(file: string, lines: number): Diagnostic {
  return {
    code: 'W514',
    severity: 'warning',
    file,
    span: { start: { line: 1, col: 1, offset: 0 }, end: { line: 1, col: 1, offset: 0 } },
    message: `File "${file}" has ${lines} lines (max_code_lines = 400).`,
  };
}

function makeW515(members: readonly string[]): Diagnostic {
  const [first, ...rest] = members;
  const peers = rest.map((m, i) => `"${m}" ("src/f${i + 1}.ts:1")`).join(', ');
  return {
    code: 'W515',
    severity: 'warning',
    file: 'src/f0.ts',
    span: { start: { line: 1, col: 1, offset: 0 }, end: { line: 1, col: 1, offset: 0 } },
    message: `Duplicate function "${first}" ("src/f0.ts:1") matches ${peers} (55 nodes, ${members.length} occurrences).`,
  };
}

function makeAttachedW515(members: readonly string[]): Diagnostic {
  const first = members[0] ?? 'src/f0.ts::fn';
  const [file, name] = first.split('::');
  const peers = members.slice(1, 4).map((m) => {
    const [mf, mn] = m.split('::');
    return `"${mn}" in "${mf}:1"`;
  }).join(', ');
  const msg =
    members.length === 2
      ? `Duplicate AST skeleton (25 nodes): "${name}" in "${file}:1" matches ${peers}.`
      : `Duplicate AST skeleton (25 nodes, ${members.length} occurrences): "${name}" in "${file}:1" matches ${peers}${members.length > 4 ? `, and ${members.length - 4} more` : ''}.`;
  return attachCloneMembers(
    {
      code: 'W515',
      severity: 'warning',
      file: file ?? 'src/f0.ts',
      span: { start: { line: 1, col: 1, offset: 0 }, end: { line: 1, col: 1, offset: 0 } },
      message: msg,
    },
    members,
  );
}

export const liveRatchetLineLimit = memoTuple((baselineState: string, delta: string): string => {
  const base =
    baselineState === 'baseline_absent'
      ? { version: 1 as const, line_budgets: {}, clones: [] }
      : buildRatchetBaselineFromDiagnostics([makeW514('src/big.ts', 420)]);
  const curLines = delta === 'delta_lower' ? 410 : delta === 'delta_equal' ? 420 : 430;
  const res = applyHygieneRatchet([makeW514('src/big.ts', curLines)], base);
  if (res.regressions > 0) return 'fail_regression';
  if (res.improvements > 0) return 'pass_improved';
  return 'pass_clean';
});

export const liveRatchetCloneGroup = memoTuple((relation: string): string => {
  if (relation === 'clone_shrunk_from_5_group') {
    const ast = parse('canon 0.8\narea r5\n', 'specs/r5.canon').ast!;
    const { program } = checkProgram([{ file: 'specs/r5.canon', ast }]);
    const cfg = {
      ...DEFAULT_CANON_CONFIG,
      hygiene: { ...DEFAULT_CANON_CONFIG.hygiene, min_clone_nodes: 15, test_patterns: [] },
    };
    const mkFn = (name: string) =>
      `export function ${name}(xs: number[]): number { let acc = 0; for (const x of xs) { if (x > 1) { acc += x * 2; } } return acc; }`;
    const baseFiles = [1, 2, 3, 4, 5].map((i) => ({ path: `src/f${i}.ts`, content: mkFn(`cloneFn${i}`) }));
    const headFiles = [2, 3, 4, 5].map((i) => ({ path: `src/f${i}.ts`, content: mkFn(`cloneFn${i}`) }));
    const base = buildRatchetBaselineFromDiagnostics(
      analyzeTsHygiene({ program, config: cfg, workspaceRoot: '.', files: baseFiles }),
    );
    const res = applyHygieneRatchet(
      analyzeTsHygiene({ program, config: cfg, workspaceRoot: '.', files: headFiles }),
      base,
    );
    if (res.regressions > 0) return 'fail_regression';
    if (res.improvements > 0) return 'pass_improved';
    return 'pass_clean';
  }
  if (relation === 'clone_legacy_2_member_exact') {
    const base = { version: 1 as const, line_budgets: {}, clones: ['src/f0.ts::fnA|src/f1.ts::fnB'] };
    const cur = makeAttachedW515(['src/f0.ts::fnA', 'src/f1.ts::fnB']);
    const res = applyHygieneRatchet([cur], base);
    if (res.regressions > 0) return 'fail_regression';
    if (res.improvements > 0) return 'pass_improved';
    return 'pass_clean';
  }
  if (relation === 'clone_legacy_truncated_unchanged') {
    const base = { version: 1 as const, line_budgets: {}, clones: ['n=5|src/a.ts::f1|src/b.ts::f2|src/c.ts::f3|src/d.ts::f4'] };
    const unchanged = makeAttachedW515(['src/a.ts::f1', 'src/b.ts::f2', 'src/c.ts::f3', 'src/d.ts::f4', 'src/e.ts::f5']);
    const unrelated = makeAttachedW515(['src/x.ts::u1', 'src/x.ts::u2', 'src/x.ts::u3', 'src/x.ts::u4', 'src/x.ts::u5']);
    const resSame = applyHygieneRatchet([unchanged], base);
    const resOther = applyHygieneRatchet([unrelated], base);
    if (resSame.regressions === 0 && resSame.improvements === 0 && resOther.regressions === 1) return 'pass_clean';
    return 'fail_regression';
  }
  if (relation === 'clone_unrelated_with_unrecorded_slots') {
    const base = { version: 1 as const, line_budgets: {}, clones: ['n=5|src/a.ts::f1|src/b.ts::f2|src/c.ts::f3'] };
    const cur = makeAttachedW515(['src/x.ts::u1', 'src/y.ts::u2']);
    const res = applyHygieneRatchet([cur], base);
    return res.regressions > 0 ? 'fail_regression' : 'pass_improved';
  }
  if (relation === 'clone_duplicate_name_same_file_unrelated') {
    const base = buildRatchetBaselineFromDiagnostics([
      makeAttachedW515(['src/a.ts::<anonymous>', 'src/a.ts::<anonymous>']),
    ]);
    const cur = makeAttachedW515(['src/x.ts::other']);
    const res = applyHygieneRatchet([cur], base);
    return res.regressions > 0 && base.clones[0] === 'n=2|src/a.ts::<anonymous>|src/a.ts::<anonymous>'
      ? 'fail_regression'
      : 'pass_improved';
  }
  const base =
    relation === 'clone_absent'
      ? { version: 1 as const, line_budgets: {}, clones: [] }
      : buildRatchetBaselineFromDiagnostics([makeW515(['fnA', 'fnB', 'fnC'])]);
  const cur =
    relation === 'clone_exact_match'
      ? makeW515(['fnA', 'fnB', 'fnC'])
      : relation === 'clone_new_or_expanded'
        ? makeW515(['fnA', 'fnB', 'fnC', 'fnD'])
        : makeW515(['fnA', 'fnB']);
  const res = applyHygieneRatchet([cur], base);
  if (res.regressions > 0) return 'fail_regression';
  if (res.improvements > 0) return 'pass_improved';
  return 'pass_clean';
});

let hookWsRoot: string | null = null;
let hookTaskCtx: TaskHookContext | null = null;

function ensureHookFixtures(): { readonly ws: string; readonly taskCtx: TaskHookContext } {
  if (hookWsRoot !== null && hookTaskCtx !== null) return { ws: hookWsRoot, taskCtx: hookTaskCtx };
  const ws = mkdtempSync(join(tmpdir(), 'canon-v087-hook-'));
  mkdirSync(join(ws, '.canon'), { recursive: true });
  mkdirSync(join(ws, 'specs'), { recursive: true });
  mkdirSync(join(ws, 'src'), { recursive: true });
  const ratchetAbs = join(ws, '.canon', 'hygiene-ratchet.json');
  writeFileSync(ratchetAbs, '{"version":1,"line_budgets":{},"clones":[]}\n', 'utf8');
  symlinkSync(ratchetAbs, join(ws, 'ratchet-link.json'));
  const specContent = 'canon 0.8\narea a\n  owns code "src/"\n';
  writeFileSync(join(ws, 'specs/a.canon'), specContent, 'utf8');
  writeFileSync(join(ws, 'src/allowed.ts'), 'export const ok = 1;\n', 'utf8');
  const taskSrc = `canon task 0.8\ntask feature "Hook ratchet" {\n  base: "main"\n  scope {\n    allow_code: ["src/"]\n  }\n}\n`;
  const parsed = parseTaskContract(taskSrc, '.canon/task.canon');
  if (parsed.ast === null) throw new Error('Task contract parse failed in v087 hook probe');
  const specFiles = [{ path: 'specs/a.canon', content: specContent }];
  hookWsRoot = ws;
  hookTaskCtx = {
    taskFile: '.canon/task.canon',
    contract: parsed.ast,
    config: DEFAULT_CANON_CONFIG,
    baseSpecFiles: specFiles,
    headSpecFiles: specFiles,
  };
  process.once('exit', () => {
    if (hookWsRoot !== null) rmSync(hookWsRoot, { recursive: true, force: true });
  });
  return { ws, taskCtx: hookTaskCtx };
}

export const liveRatchetHookPolicy = memoTuple((
  hookAction: string,
  taskActive: boolean,
  specUnlock: boolean,
  taskUnlock: boolean,
  hasDecision: boolean,
): string => {
  const { ws, taskCtx } = ensureHookFixtures();
  const payloadObj =
    hookAction === 'bash_ratchet_update'
      ? { tool_name: 'Bash', tool_input: { command: 'canon check --ratchet-update' } }
      : {
          tool_name: 'Write',
          tool_input: {
            file_path:
              hookAction === 'edit_ratchet_file'
                ? join(ws, '.canon', 'hygiene-ratchet.json')
                : hookAction === 'edit_dot_slash_ratchet'
                  ? './.canon/hygiene-ratchet.json'
                  : hookAction === 'edit_symlink_ratchet'
                    ? join(ws, 'ratchet-link.json')
                    : join(ws, 'src', 'allowed.ts'),
            content: '{}',
          },
        };
  const res = evaluatePreToolHook(JSON.stringify(payloadObj), {
    workspaceRoot: ws,
    canonicalizePath: canonicalDiskPath,
    specUnlocked: specUnlock,
    taskUnlocked: taskUnlock,
    decisionUnlock: hasDecision ? 'ADR-001' : undefined,
    taskContext: taskActive ? taskCtx : undefined,
  });
  if (res.allow) return 'allow_tool';
  if (res.code === 'SPEC_LOCKED' || res.code === 'TASK_LOCKED' || res.code === 'TASK_SCOPE_VIOLATION') {
    return 'block_spec_locked';
  }
  if (res.code === 'NO_VERIFY_BLOCKED') return 'block_no_verify';
  return 'block_invalid_input';
});

export {
  liveClauseMatchesTarget,
  liveJoinOverBuiltin,
  liveSpecHygiene,
  liveTerminalBuiltin,
  liveWireCodecInheritance,
} from './v087-core-builtins-binds.ts';

/** Live parity probe for `[hook] spec_lock_mode` wire responses across Antigravity & Claude Code. */
export const liveHookPresentation = memoTuple((
  decisionCode: string,
  specLockMode: string,
  hostFormat: string,
): string => {
  const hookRes: PreToolHookResult =
    decisionCode === 'wire_allow'
      ? { allow: true }
      : {
          allow: false,
          code:
            decisionCode === 'wire_spec_locked'
              ? 'SPEC_LOCKED'
              : decisionCode === 'wire_task_locked'
                ? 'TASK_LOCKED'
                : decisionCode === 'wire_task_scope'
                  ? 'TASK_SCOPE_VIOLATION'
                  : decisionCode === 'wire_no_verify'
                    ? 'NO_VERIFY_BLOCKED'
                    : 'INVALID_HOOK_INPUT',
          reason: 'Locked by policy.',
        };
  return resolveHookWireResponse(
    hookRes,
    specLockMode === 'ask' ? 'ask' : 'deny',
    hostFormat === 'antigravity' ? 'antigravity' : 'claude',
  ).verdict;
});

/** Live parity probe for `[hook]` TOML configuration parsing and validation. */
export const liveHookConfigParse = memoTuple((c: string): string => {
  const raw =
    c === 'hook_omitted'
      ? ''
      : c === 'hook_mode_deny'
        ? '[hook]\nspec_lock_mode = "deny"\n'
        : c === 'hook_mode_ask'
          ? '[hook]\nspec_lock_mode = "ask"\n'
          : c === 'hook_mode_invalid'
            ? '[hook]\nspec_lock_mode = "prompt"\n'
            : '[hook]\nextra = true\n';
  try {
    const cfg = parseCanonConfig(raw);
    return cfg.hook.spec_lock_mode === 'ask' ? 'hook_cfg_ask' : 'hook_cfg_deny';
  } catch (err) {
    if (err instanceof CanonConfigError) return 'hook_cfg_error';
    throw err;
  }
});
