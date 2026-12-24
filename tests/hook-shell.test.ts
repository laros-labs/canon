import { describe, expect, test } from 'bun:test';
import { stripRedirectionsAndCheck } from '../src/core/hook-shell.ts';

const isProtected = (target: string): boolean => target !== '/tmp/a.log' && target !== '/dev/null';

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
