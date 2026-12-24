import { describe, expect, test } from 'bun:test';
import { DEFAULT_CANON_CONFIG } from '../src/core/config.ts';
import { stripRedirectionsAndCheck } from '../src/core/hook-shell.ts';
import { evaluateTaskEditTool, type TaskHookContext } from '../src/core/hook-task.ts';
import { parseTaskContract } from '../src/core/task/parser.ts';

const isProtected = (target: string): boolean => target !== '/tmp/a.log' && target !== '/dev/null';

const BASE_SPEC = `canon 0.9\narea demo\n`;
const E201_SPEC = `canon 0.9\narea demo\nrule pending_check() -> Bool because "Ref pending bind." = missing_fn()\n`;
const E1XX_SPEC = `canon 0.9\narea demo\nrule broken( -> Bool\n`;

function makeTaskCtx(mode: 'feature' | 'bugfix', phase?: 'spec' | 'code'): TaskHookContext {
  const src =
    mode === 'feature'
      ? `canon task 0.8\ntask feature "Test" {\n  base: "HEAD"\n  ${phase ? `phase: ${phase}\n` : ''}  scope {\n    allow_spec: [+rule demo]\n    allow_code: ["tests/"]\n  }\n  verify { areas: [demo] }\n}\n`
      : `canon task 0.8\ntask bugfix "Test" {\n  base: "HEAD"\n  scope {\n    allow_spec: [+rule demo]\n    allow_code: ["tests/"]\n  }\n  repro {\n    example demo::"r" on spec\n  }\n  verify { areas: [demo] }\n}\n`;
  const parsed = parseTaskContract(src, '.canon/task.canon');
  if (parsed.ast === null) throw new Error(parsed.diagnostics.map(d => d.message).join('; '));
  return {
    taskFile: '.canon/task.canon',
    contract: parsed.ast,
    config: DEFAULT_CANON_CONFIG,
    baseSpecFiles: [{ path: 'specs/demo.canon', content: BASE_SPEC }],
    headSpecFiles: [{ path: 'specs/demo.canon', content: BASE_SPEC }],
  };
}

describe('stripRedirectionsAndCheck FD duplication', () => {
  test('does not treat FD duplication targets as file writes', () => {
    for (const cmd of ['echo hi 2>&1', 'cmd >/tmp/a.log 2>&1', 'cmd 1>&2', 'cmd 2>&-']) {
      expect(stripRedirectionsAndCheck(cmd, isProtected).blockedTarget, cmd).toBeNull();
    }
  });

  test('still flags real file redirections to protected paths', () => {
    for (const cmd of [
      'echo hi > specs/a.canon',
      'echo hi 2> specs/a.canon',
      'echo hi &> specs/a.canon',
      'echo hi >& specs/a.canon',
    ]) {
      expect(stripRedirectionsAndCheck(cmd, isProtected).blockedTarget, cmd).toBe('specs/a.canon');
    }
  });
});

describe('evaluateTaskEditTool phase: spec transient E2xx handling', () => {
  const opts = { specsDir: 'specs', isProtectedSpec: (p: string) => p.startsWith('specs/') };

  test('allows transient E2xx during phase: spec while still blocking E1xx syntax errors', () => {
    const ctx = makeTaskCtx('feature', 'spec');
    const e201Res = evaluateTaskEditTool(['specs/demo.canon'], { Content: E201_SPEC }, ctx, opts);
    expect(e201Res?.allow).toBe(true);
    const e1xxRes = evaluateTaskEditTool(['specs/demo.canon'], { Content: E1XX_SPEC }, ctx, opts);
    expect(e1xxRes?.allow).toBe(false);
  });

  test('still blocks E2xx outside phase: spec', () => {
    const ctx = makeTaskCtx('bugfix');
    const e201Res = evaluateTaskEditTool(['specs/demo.canon'], { Content: E201_SPEC }, ctx, opts);
    expect(e201Res?.allow).toBe(false);
  });
});
