import type { HookSpecLockMode } from './config.ts';
import type { PreToolHookResult } from './hook.ts';

export type HookHostFormat = 'claude' | 'antigravity';

export type HookWireVerdict =
  | 'emit_allow'
  | 'emit_agy_force_ask'
  | 'emit_agy_deny'
  | 'emit_claude_ask'
  | 'emit_claude_deny';

export interface HookWireResponse {
  readonly verdict: HookWireVerdict;
  readonly exitCode: number;
  readonly stdout?: string;
  readonly stderr?: string;
}

/** Middle-truncates hook failure text when it exceeds `maxLines`. */
export function truncateHookOutput(
  text: string,
  maxLines: number,
): { readonly text: string; readonly truncated: boolean; readonly omittedLines: number } {
  if (maxLines < 2) return { text, truncated: false, omittedLines: 0 };
  const lines = text.split('\n');
  if (lines.length <= maxLines) {
    return { text, truncated: false, omittedLines: 0 };
  }
  const headCount = Math.ceil(maxLines / 2);
  const tailCount = Math.floor(maxLines / 2);
  const omitted = lines.length - headCount - tailCount;
  const kept = [
    ...lines.slice(0, headCount),
    `... [${omitted} lines truncated by canon hook (max_hook_output_lines=${maxLines})] ...`,
    ...lines.slice(lines.length - tailCount),
  ];
  return { text: kept.join('\n'), truncated: true, omittedLines: omitted };
}

/** Formats a `PreToolHookResult` into the host wire protocol, honoring `spec_lock_mode = "ask"`. */
export function resolveHookWireResponse(
  res: PreToolHookResult,
  specLockMode: HookSpecLockMode,
  hostFormat: HookHostFormat,
  maxHookOutputLines = 40,
): HookWireResponse {
  if (res.allow) {
    return { verdict: 'emit_allow', exitCode: 0 };
  }
  const reason = truncateHookOutput(
    res.reason ?? 'Blocked by Canon pre-tool hook.',
    maxHookOutputLines,
  ).text;
  const canAsk =
    specLockMode === 'ask' &&
    (res.code === 'SPEC_LOCKED' ||
      res.code === 'TASK_LOCKED' ||
      res.code === 'TASK_SCOPE_VIOLATION');

  if (hostFormat === 'antigravity') {
    return canAsk
      ? {
          verdict: 'emit_agy_force_ask',
          exitCode: 0,
          stdout: JSON.stringify({ decision: 'force_ask', reason }),
        }
      : {
          verdict: 'emit_agy_deny',
          exitCode: 0,
          stdout: JSON.stringify({ decision: 'deny', reason }),
        };
  }

  if (canAsk) {
    return {
      verdict: 'emit_claude_ask',
      exitCode: 0,
      stdout: JSON.stringify({
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'ask',
          permissionDecisionReason: reason,
        },
      }),
    };
  }

  return { verdict: 'emit_claude_deny', exitCode: 2, stderr: reason };
}
