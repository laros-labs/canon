import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  DEFAULT_CANON_CONFIG,
  evaluatePreToolHook,
  parseTaskContract,
  verifyTaskSpecDiff,
  type TaskContractFile,
} from '../../src/core/index.ts';
import { checkSpecSources, runCanonCli, withTempWorkspace } from './probe-helpers.ts';

function memoKeyed<T extends unknown[], R>(fn: (...args: T) => R): (...args: T) => R {
  const cache = new Map<string, R>();
  return (...args: T): R => {
    const k = JSON.stringify(args);
    if (cache.has(k)) return cache.get(k)!;
    const val = fn(...args);
    cache.set(k, val);
    return val;
  };
}

function mkParsedContract(src: string): TaskContractFile {
  const res = parseTaskContract(src, '.canon/task.canon');
  if (res.ast === null) throw new Error(`Bad contract fixture: ${res.diagnostics.map((d) => d.message).join('; ')}`);
  return res.ast;
}

export const liveTwoPhaseAccess = memoKeyed(
  (phase: string, blindSpecReads: boolean, access: string): string => {
    const baseSpec = 'canon 0.8\narea core\n  owns code "src/core/"\nrule id(x: Int) -> Int because "Id." = x\n';
    const nextSpec = `${baseSpec}rule added(x: Int) -> Int because "New." = x\n`;
    const headFiles = [{ path: 'specs/core.canon', content: baseSpec }];
    const contract = mkParsedContract(`canon task 0.8
task feature "Phase check" {
  base: "HEAD"
  phase: ${phase === 'spec_phase' ? 'spec' : 'code'}
  blind_spec_reads: ${blindSpecReads}
  scope { allow_spec: [+rule core] allow_code: [owns(core)] }
}
`);
    const taskCtx = {
      taskFile: '.canon/task.canon',
      contract,
      config: DEFAULT_CANON_CONFIG,
      baseSpecFiles: headFiles,
      headSpecFiles: headFiles,
    };
    const payload =
      access === 'read_owned_code'
        ? { tool_name: 'Read', tool_input: { file_path: 'src/core/lib.ts' } }
        : access === 'edit_code'
          ? { tool_name: 'Write', tool_input: { file_path: 'src/core/lib.ts', content: 'export const x = 1;\n' } }
          : { tool_name: 'Write', tool_input: { file_path: 'specs/core.canon', content: nextSpec } };
    const res = evaluatePreToolHook(JSON.stringify(payload), { workspaceRoot: '/ws', specsDir: 'specs', taskContext: taskCtx });

    if (res.allow) return 'phase_allow';
    if (res.code === 'BLIND_SPEC_READ_BLOCKED') return 'phase_deny_blind_read';
    if (res.reason?.includes('phase: code')) return 'phase_deny_spec_locked';
    return 'phase_deny_code_locked';
  },
);

export const liveCrossAreaMove = memoKeyed(
  (moveKind: string, isAllowWeaken: boolean): string => {
    const baseSrc = 'canon 0.8\narea a\nlaw moved_law [pure] because "L." { 1 == 1 }\n';
    const movedBody =
      moveKind === 'identical_ast_move'
        ? 'law moved_law [pure] because "L." { 1 == 1 }\n'
        : moveKind === 'modified_ast_move'
          ? 'law moved_law [pure] because "L." { 2 == 2 }\n'
          : '';
    const headB = `canon 0.8\narea b\n${movedBody}rule b_only(x: Int) -> Int because "B." = x\n`;
    const baseChk = checkSpecSources([{ path: 'specs/a.canon', content: baseSrc }, { path: 'specs/b.canon', content: 'canon 0.8\narea b\nrule b_only(x: Int) -> Int because "B." = x\n' }]);
    const headChk = checkSpecSources([{ path: 'specs/a.canon', content: 'canon 0.8\narea a\nrule a_only(x: Int) -> Int because "A." = x\n' }, { path: 'specs/b.canon', content: headB }]);
    const allowSpecList =
      moveKind === 'identical_ast_move'
        ? '+rule a, +rule b'
        : 'a::moved_law, +rule a, +rule b, +law b';
    const contract = mkParsedContract(`canon task 0.8
task feature "Cross area move" {
  base: "HEAD"
  scope { allow_spec: [${allowSpecList}] allow_code: [] }
  ${isAllowWeaken ? 'expect_diff { allow_weaken: [a::moved_law] }' : ''}
}
`);
    const res = verifyTaskSpecDiff(contract, baseChk.program, headChk.program, DEFAULT_CANON_CONFIG);
    if (res.diagnostics.some((d) => d.code === 'E705')) return 'weakening_violation_e705';
    if (res.diagnostics.some((d) => d.code === 'E704' || d.code === 'E706')) return 'scope_violation_e704';
    return 'diff_allowed';
  },
);

export const liveTaskAbortVerdict = memoKeyed(
  (targetKind: string, viaHook: boolean, unlocked: boolean): string => {
    const targetPath =
      targetKind === 'valid_task_file'
        ? '.canon/task.canon'
        : targetKind === 'malformed_task_file'
          ? '.canon/bad.task.canon'
          : 'canon.toml';
    if (viaHook) {
      const cmd = targetKind === 'valid_task_file' ? 'canon task abort' : `canon task abort --task ${targetPath}`;
      const baseSpec = 'canon 0.8\narea core\nrule r(x: Int) -> Int because "R." = x\n';
      const files = [{ path: 'specs/core.canon', content: baseSpec }];
      const contract = mkParsedContract('canon task 0.8\ntask feature "T" {\n  base: "HEAD"\n  scope { allow_code: ["src/"] }\n}\n');
      const r = evaluatePreToolHook(
        JSON.stringify({ tool_name: 'Bash', tool_input: { command: cmd } }),
        {
          workspaceRoot: '/ws',
          specsDir: 'specs',
          taskUnlocked: unlocked,
          taskContext: { taskFile: '.canon/task.canon', contract, config: DEFAULT_CANON_CONFIG, baseSpecFiles: files, headSpecFiles: files },
        },
      );
      return r.allow ? 'abort_allowed' : 'abort_blocked_locked';
    }
    return withTempWorkspace(
      'task-abort-probe',
      {
        'canon.toml': '[project]\nspec_version = "0.8"\nspecs_dir = "specs"\n',
        'specs/core.canon': 'canon 0.8\narea core\nrule r(x: Int) -> Int because "R." = x\n',
        '.canon/task.canon': 'canon task 0.8\ntask feature "T" {\n  scope { allow_code: ["src/"] }\n}\n',
        '.canon/bad.task.canon': 'canon 0.8\narea decoy\n',
      },
      (dir) => {
        const res = runCanonCli(
          targetKind === 'valid_task_file' ? ['task', 'abort'] : ['task', 'abort', '--task', targetPath],
          { cwd: dir },
        );
        if (res.status === 0) return 'abort_allowed';
        return readFileSync(join(dir, targetPath), 'utf8').length > 0 ? 'abort_rejected_non_task' : 'abort_allowed';
      },
    );
  },
);
