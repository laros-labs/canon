/**
 * Pure pre-tool hook validator enforcing Canon's read-only spec lock and
 * `--no-verify` protection (Claude Code & generic agent `PreToolUse` JSON).
 */

import {
  BASH_TOOLS,
  EDIT_TOOLS,
  PATH_INPUT_KEYS,
  findBashProtectedWriteTarget,
  hasGitNoVerifyBypass,
} from './hook-rules.ts';
import { shellQuoteArg } from './hook-shell.ts';
import {
  evaluateTaskBashTool,
  evaluateTaskEditTool,
  type TaskHookContext,
} from './hook-task.ts';
import { toPosixPath } from './paths.ts';

export type { TaskHookContext };

/** Allowed pattern for `--decision` / `CANON_DECISION_UNLOCK` identifiers. */
export const DECISION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/** Returns `true` when `id` is a valid Canon decision unlock identifier. */
export function isValidDecisionId(id: string): boolean {
  return DECISION_ID_RE.test(id);
}

export interface PreToolHookOptions {
  readonly specsDir?: string;
  readonly workspaceRoot?: string;
  /** Resolve a path on the host filesystem, relative to baseDir when supplied. */
  readonly canonicalizePath?: (path: string, baseDir?: string) => string;
  readonly specUnlocked?: boolean;
  readonly taskUnlocked?: boolean;
  readonly decisionUnlock?: string;
  readonly maxHookOutputLines?: number;
  readonly taskContext?: TaskHookContext;
}

export interface PreToolHookResult {
  readonly allow: boolean;
  readonly code?:
    | 'SPEC_LOCKED'
    | 'TASK_LOCKED'
    | 'TASK_SCOPE_VIOLATION'
    | 'NO_VERIFY_BLOCKED'
    | 'INVALID_HOOK_INPUT';
  readonly targetPath?: string;
  readonly reason?: string;
}

function stripOuterQuotes(p: string): string {
  return p.trim().replace(/^['"]|['"]$/g, '');
}

function normalizePosix(p: string): string {
  const stripped = stripOuterQuotes(p);
  if (stripped.length === 0) return '';
  const cleaned = toPosixPath(stripped);
  let prefix = '';
  let rest = cleaned;
  if (rest.startsWith('/')) {
    prefix = '/';
    rest = rest.slice(1);
  } else if (/^[A-Za-z]:\//.test(rest)) {
    prefix = rest.slice(0, 3);
    rest = rest.slice(3);
  }
  const stack: string[] = [];
  for (const part of rest.split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') {
      if (stack.length > 0 && stack[stack.length - 1] !== '..') {
        stack.pop();
      } else if (prefix === '') {
        stack.push('..');
      }
      continue;
    }
    stack.push(part);
  }
  if (prefix !== '') {
    return stack.length > 0 ? `${prefix}${stack.join('/')}` : prefix;
  }
  return stack.length > 0 ? stack.join('/') : '.';
}

function isAbsolutePosixOrDrive(p: string): boolean {
  return p.startsWith('/') || /^[A-Za-z]:\//.test(p);
}

function normalizeRootPrefix(workspaceRoot?: string): string | undefined {
  if (workspaceRoot === undefined || workspaceRoot.trim().length === 0) return undefined;
  const norm = normalizePosix(workspaceRoot).toLowerCase().replace(/\/$/, '');
  return norm.length > 0 ? norm : undefined;
}

function normalizeCleanSpecsDir(specsDir: string, rootNorm: string | undefined): string {
  let cleanDir = normalizePosix(specsDir).toLowerCase().replace(/\/$/, '');
  if (rootNorm !== undefined && isAbsolutePosixOrDrive(cleanDir)) {
    if (cleanDir === rootNorm) cleanDir = '.';
    else if (cleanDir.startsWith(`${rootNorm}/`)) cleanDir = cleanDir.slice(rootNorm.length + 1);
  }
  return cleanDir;
}

/** Determine whether `pathStr` refers to `canon.toml`, a `.canon`/`.known.json` file, or inside `specsDir`. */
export function isProtectedSpecPath(
  pathStr: string,
  specsDir = 'specs',
  workspaceRoot?: string,
): boolean {
  const norm = normalizePosix(pathStr);
  if (norm.length === 0) return false;
  const rootNorm = normalizeRootPrefix(workspaceRoot);
  let lower = norm.toLowerCase();
  if (rootNorm !== undefined && isAbsolutePosixOrDrive(lower)) {
    if (lower !== rootNorm && !lower.startsWith(`${rootNorm}/`)) {
      return false;
    }
    lower = lower === rootNorm ? '' : lower.slice(rootNorm.length + 1);
  }
  if (lower.length === 0) return false;

  const cleanDir = normalizeCleanSpecsDir(specsDir, rootNorm);
  if (lower === 'canon.toml') return true;
  if (lower.endsWith('.canon') || lower.endsWith('.known.json')) return true;
  if (cleanDir.length > 0 && cleanDir !== '.') {
    if (lower === cleanDir || lower.startsWith(`${cleanDir}/`)) {
      return true;
    }
  }
  return false;
}

function isFindPathTargetingProtected(
  rawPath: string,
  specsDir: string,
  workspaceRoot?: string,
): boolean {
  if (isProtectedSpecPath(rawPath, specsDir, workspaceRoot)) return true;
  let norm = normalizePosix(rawPath).toLowerCase();
  if (norm === '.' || norm === '/') return true;

  const rootNorm = normalizeRootPrefix(workspaceRoot);
  if (rootNorm !== undefined && isAbsolutePosixOrDrive(norm)) {
    if (norm === rootNorm) return true;
    if (rootNorm.startsWith(norm === '/' ? '/' : `${norm}/`)) return true;
    if (!norm.startsWith(`${rootNorm}/`)) return false;
    norm = norm.slice(rootNorm.length + 1);
  }
  if (norm === '' || norm === '.') return true;

  const cleanDir = normalizeCleanSpecsDir(specsDir, rootNorm);
  return cleanDir.length > 0 && cleanDir !== '.' && cleanDir.startsWith(`${norm}/`);
}

/** Collect all file path targets from an edit/write/patch tool input payload. */
export function collectToolInputPaths(input: Record<string, unknown>): string[] {
  const paths: string[] = [];
  const collectFromRecord = (rec: Record<string, unknown>) => {
    for (const [key, val] of Object.entries(rec)) {
      if (PATH_INPUT_KEYS.has(key.toLowerCase()) && typeof val === 'string') {
        paths.push(val);
      }
    }
  };
  collectFromRecord(input);
  if (Array.isArray(input.edits)) {
    for (const ed of input.edits) {
      if (ed !== null && typeof ed === 'object' && !Array.isArray(ed)) {
        collectFromRecord(ed as Record<string, unknown>);
      }
    }
  }
  const patchText =
    typeof input.patch === 'string'
      ? input.patch
      : typeof input.input === 'string'
        ? input.input
        : undefined;
  if (patchText !== undefined) {
    for (const m of patchText.matchAll(/^\*\*\*\s+(?:Update|Add|Delete)\s+File:\s*(.+)$|^\*\*\*\s+Move\s+to:\s*(.+)$/gm)) {
      const p = (m[1] ?? m[2] ?? '').trim();
      if (p.length > 0) paths.push(p);
    }
  }
  return paths;
}

/** Evaluate a `PreToolUse` JSON payload against Canon's spec lock and `--no-verify` rules. */
export function evaluatePreToolHook(
  rawInput: string,
  options?: PreToolHookOptions,
): PreToolHookResult {
  if (options?.decisionUnlock !== undefined && !isValidDecisionId(options.decisionUnlock)) {
    return {
      allow: false,
      code: 'INVALID_HOOK_INPUT',
      reason: 'canon hook pre-tool: invalid decision unlock ID; expected ^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$.',
    };
  }
  const specsDir = options?.specsDir ?? 'specs';
  const workspaceRoot = options?.workspaceRoot;
  const canonicalize = options?.canonicalizePath;
  const unlocked =
    options?.specUnlocked === true ||
    options?.decisionUnlock !== undefined;
  const canonRoot =
    canonicalize !== undefined && workspaceRoot !== undefined
      ? canonicalize(workspaceRoot)
      : undefined;
  const canonSpecsDir = canonRoot !== undefined ? canonicalize!(specsDir, workspaceRoot) : undefined;

  const matchesProtectedPath = (
    path: string,
    test: (path: string, specsDir: string, workspaceRoot?: string) => boolean,
  ): boolean => {
    if (test(path, specsDir, workspaceRoot)) return true;
    if (canonRoot === undefined) return false;
    const stripped = stripOuterQuotes(path);
    if (stripped.length === 0) return false;
    return test(canonicalize!(stripped), canonSpecsDir!, canonRoot);
  };

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawInput);
  } catch (err) {
    return {
      allow: false,
      code: 'INVALID_HOOK_INPUT',
      reason: `canon hook pre-tool: invalid JSON payload on stdin (${err instanceof Error ? err.message : String(err)}).`,
    };
  }

  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return {
      allow: false,
      code: 'INVALID_HOOK_INPUT',
      reason: 'canon hook pre-tool: expected JSON object payload.',
    };
  }

  const obj = parsed as Record<string, unknown>;
  const toolCallObj =
    obj.toolCall !== null && typeof obj.toolCall === 'object' && !Array.isArray(obj.toolCall)
      ? (obj.toolCall as Record<string, unknown>)
      : undefined;
  const toolNameRaw =
    typeof toolCallObj?.name === 'string'
      ? toolCallObj.name
      : typeof obj.tool_name === 'string'
        ? obj.tool_name
        : typeof obj.tool === 'string'
          ? obj.tool
          : typeof obj.name === 'string'
            ? obj.name
            : '';
  if (toolNameRaw.trim().length === 0) {
    return {
      allow: false,
      code: 'INVALID_HOOK_INPUT',
      reason: 'canon hook pre-tool: missing tool name in payload.',
    };
  }
  const toolLower = toolNameRaw.toLowerCase();
  const inputObj =
    toolCallObj !== undefined &&
    toolCallObj.args !== null &&
    typeof toolCallObj.args === 'object' &&
    !Array.isArray(toolCallObj.args)
      ? (toolCallObj.args as Record<string, unknown>)
      : obj.tool_input !== null && typeof obj.tool_input === 'object' && !Array.isArray(obj.tool_input)
        ? (obj.tool_input as Record<string, unknown>)
        : obj.input !== null && typeof obj.input === 'object' && !Array.isArray(obj.input)
          ? (obj.input as Record<string, unknown>)
          : {};

  if (EDIT_TOOLS.has(toolLower)) {
    const paths = collectToolInputPaths(inputObj);
    const taskRes = evaluateTaskEditTool(paths, inputObj, options?.taskContext, {
      specsDir,
      workspaceRoot,
      canonicalizePath: canonicalize,
      taskUnlocked: options?.taskUnlocked,
      isProtectedSpec: (p) => matchesProtectedPath(p, isProtectedSpecPath),
    });
    if (taskRes !== null) return taskRes;
    for (const p of paths) {
      if (!unlocked && matchesProtectedPath(p, isProtectedSpecPath)) {
        return {
          allow: false,
          code: 'SPEC_LOCKED',
          targetPath: p,
          reason:
            `Spec files and canon.toml are read-only during implementation (${p}). ` +
            'Re-run with CANON_SPEC_UNLOCK=1 or --decision <id> only during an intentional spec-authoring pass.',
        };
      }
    }
    return { allow: true };
  }

  if (BASH_TOOLS.has(toolLower)) {
    const rawCmd = inputObj.command ?? inputObj.CommandLine ?? inputObj.cmd;
    const command = Array.isArray(rawCmd)
      ? rawCmd.map((x) => shellQuoteArg(String(x))).join(' ')
      : typeof rawCmd === 'string'
        ? rawCmd
        : '';
    if (hasGitNoVerifyBypass(command)) {
      return {
        allow: false,
        code: 'NO_VERIFY_BLOCKED',
        reason: 'Blocked git commit --no-verify / -n / HUSKY=0: verification hooks cannot be bypassed.',
      };
    }
    const taskBashRes = evaluateTaskBashTool(command, options?.taskContext, {
      workspaceRoot,
      canonicalizePath: canonicalize,
      taskUnlocked: options?.taskUnlocked,
      isProtectedSpec: (t) => matchesProtectedPath(t, isProtectedSpecPath),
      isFindSpecProtected: (p) => matchesProtectedPath(p, isFindPathTargetingProtected),
    });
    if (taskBashRes !== null) return taskBashRes;
    if (!unlocked) {
      const protectedHit = findBashProtectedWriteTarget(command, {
        isProtected: (t) => matchesProtectedPath(t, isProtectedSpecPath),
        isFindTargetProtected: (p) => matchesProtectedPath(p, isFindPathTargetingProtected),
      });
      if (protectedHit !== null) {
        return {
          allow: false,
          code: 'SPEC_LOCKED',
          targetPath: protectedHit,
          reason:
            `Blocked shell mutation targeting protected spec/manifest path "${protectedHit}". ` +
            'Set CANON_SPEC_UNLOCK=1 or pass --decision <id> for explicit spec changes.',
        };
      }
    }
    return { allow: true };
  }

  return { allow: true };
}

/** Middle-truncate hook output when it exceeds `maxLines`. */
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
