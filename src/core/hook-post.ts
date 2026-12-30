/**
 * Pure `PostToolUse` payload parser, compact diagnostic formatter, and host
 * wire-output builder for `canon hook post-tool`.
 *
 * Pure module: zero `node:*`, `bun:*`, or `typescript` imports.
 */

import type { HookPostEditHygieneMode } from './config.ts';
import type { Diagnostic } from './diagnostics.ts';
import { truncateHookOutput } from './hook-response.ts';
import { EDIT_TOOLS } from './hook-rules.ts';
import { collectToolInputPaths } from './hook.ts';
import { toPosixPath } from './paths.ts';

export type PostToolHostFormat = 'claude' | 'antigravity' | 'agent-plugin';
export type PostEditHygieneMode = HookPostEditHygieneMode;

export interface ParsedPostToolPayload {
  readonly ok: true;
  readonly hostFormat: PostToolHostFormat;
  readonly toolName: string;
  readonly cwd?: string;
  readonly canonPaths: readonly string[];
  readonly skip: boolean;
  readonly originalResult?: string;
}

export type ParsePostToolResult = ParsedPostToolPayload | { readonly ok: false };

function isRecord(val: unknown): val is Record<string, unknown> {
  return val !== null && typeof val === 'object' && !Array.isArray(val);
}

function readOptionalString(val: unknown): string | undefined {
  return typeof val === 'string' && val.trim().length > 0 ? val : undefined;
}

function extractOriginalResultText(obj: Record<string, unknown>): string | undefined {
  for (const key of ['result', 'toolResult', 'output', 'toolOutput']) {
    const val = obj[key];
    if (typeof val === 'string' && val.length > 0) return val;
  }
  return undefined;
}

/**
 * Parses a `PostToolUse` JSON payload from stdin, auto-detecting Native Antigravity
 * (`protojson`), portable `agent-plugin`, or Claude Code (default fallback).
 * Reuses `EDIT_TOOLS` and `collectToolInputPaths` and marks non-edit, non-`.canon`,
 * or failed tool calls as fast `skip: true` no-ops.
 */
export function parsePostToolPayload(rawInput: string, explicitFormat?: PostToolHostFormat): ParsePostToolResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawInput);
  } catch {
    return { ok: false };
  }
  if (!isRecord(parsed)) return { ok: false };

  const obj = parsed;
  const toolCallObj = isRecord(obj.toolCall) ? obj.toolCall : undefined;
  const isAntigravity = obj.hookEventName === 'PostToolUse' || toolCallObj !== undefined;
  const isAgentPlugin =
    !isAntigravity && obj.hook_event_name === 'PostToolUse' && 'tool_result' in obj && !('tool_response' in obj);
  const detectedFormat: PostToolHostFormat = isAntigravity ? 'antigravity' : isAgentPlugin ? 'agent-plugin' : 'claude';
  const hostFormat = explicitFormat ?? detectedFormat;

  const cwd = readOptionalString(obj.cwd);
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
  const toolLower = toolNameRaw.trim().toLowerCase();

  let failedEdit = false;
  if (isAntigravity || hostFormat === 'antigravity') {
    if ((typeof obj.error === 'string' && obj.error.trim().length > 0) || isRecord(obj.error)) failedEdit = true;
  }
  if (isAgentPlugin || hostFormat === 'agent-plugin') {
    if ((typeof obj.error === 'string' && obj.error.trim().length > 0) || isRecord(obj.error)) failedEdit = true;
    const tr = isRecord(obj.tool_result) ? obj.tool_result : undefined;
    if (tr !== undefined && (tr.is_error === true || tr.success === false || (typeof tr.error === 'string' && tr.error.length > 0))) {
      failedEdit = true;
    }
  }
  if (detectedFormat === 'claude' || hostFormat === 'claude') {
    const tr = isRecord(obj.tool_response) ? obj.tool_response : undefined;
    if (tr !== undefined && (tr.is_error === true || tr.success === false || (typeof tr.error === 'string' && tr.error.length > 0))) {
      failedEdit = true;
    }
  }

  const originalResult = extractOriginalResultText(obj);
  if (failedEdit || toolLower.length === 0 || !EDIT_TOOLS.has(toolLower)) {
    return {
      ok: true,
      hostFormat,
      toolName: toolNameRaw,
      ...(cwd !== undefined ? { cwd } : {}),
      canonPaths: [],
      skip: true,
      ...(originalResult !== undefined ? { originalResult } : {}),
    };
  }

  const inputObj =
    (toolCallObj !== undefined && isRecord(toolCallObj.args) ? toolCallObj.args : undefined) ??
    (toolCallObj !== undefined && isRecord(toolCallObj.arguments) ? toolCallObj.arguments : undefined) ??
    (isRecord(obj.tool_input) ? obj.tool_input : undefined) ??
    (isRecord(obj.input) ? obj.input : undefined) ??
    (isRecord(obj.args) ? obj.args : undefined) ??
    {};

  const seen = new Set<string>();
  const canonPaths: string[] = [];
  for (const rawPath of collectToolInputPaths(inputObj)) {
    const trimmed = rawPath.trim().replace(/^['"]|['"]$/g, '');
    if (trimmed.length === 0 || !trimmed.toLowerCase().endsWith('.canon')) continue;
    if (seen.has(trimmed)) continue;
    seen.add(trimmed);
    canonPaths.push(trimmed);
  }

  return {
    ok: true,
    hostFormat,
    toolName: toolNameRaw,
    ...(cwd !== undefined ? { cwd } : {}),
    canonPaths,
    skip: canonPaths.length === 0,
    ...(originalResult !== undefined ? { originalResult } : {}),
  };
}

/** Resolves effective `post-tool` mode: CLI `--mode` > `CANON_HOOK_POST_EDIT_MODE` > `[hook].post_edit_hygiene` > `'warn'`. */
export function resolvePostEditHygieneMode(
  cliMode?: string,
  envMode?: string,
  configMode?: PostEditHygieneMode,
): PostEditHygieneMode | null {
  const raw =
    cliMode !== undefined && cliMode.length > 0
      ? cliMode
      : envMode !== undefined && envMode.length > 0
        ? envMode
        : (configMode ?? 'warn');
  if (raw === 'off' || raw === 'warn' || raw === 'block') return raw;
  return null;
}

const W5XX_CODE_RE = /^W5\d\d$/;

/**
 * Formats diagnostics errors-first in compact single-line format with hints on all errors
 * and on the first occurrence of each distinct `W5xx` code, capped via `truncateHookOutput`
 * while always preserving the trailing summary line.
 */
export function formatPostToolDiagnostics(
  diags: readonly Diagnostic[],
  areaLabel: string,
  maxLines = 40,
): { readonly text: string; readonly errorCount: number; readonly warningCount: number } | null {
  const relevant = diags.filter(d => d.severity === 'error' || d.severity === 'warning');
  if (relevant.length === 0) return null;

  const sorted = [...relevant].sort((a, b) => {
    const sevA = a.severity === 'error' ? 0 : 1;
    const sevB = b.severity === 'error' ? 0 : 1;
    if (sevA !== sevB) return sevA - sevB;
    const fCmp = a.file.localeCompare(b.file);
    if (fCmp !== 0) return fCmp;
    if (a.span.start.line !== b.span.start.line) return a.span.start.line - b.span.start.line;
    if (a.span.start.col !== b.span.start.col) return a.span.start.col - b.span.start.col;
    return a.code.localeCompare(b.code);
  });

  let errorCount = 0;
  let warningCount = 0;
  const seenW5xxHints = new Set<string>();
  const bodyLines: string[] = [];

  for (const d of sorted) {
    if (d.severity === 'error') errorCount += 1;
    else warningCount += 1;
    const relFile = toPosixPath(d.file).replace(/^(?:\.\/)+/, '');
    const line = d.span.start.line > 0 ? d.span.start.line : 1;
    const col = d.span.start.col > 0 ? d.span.start.col : 1;
    bodyLines.push(`${relFile}:${line}:${col}: ${d.severity}[${d.code}] ${d.message}`);
    if (d.hint !== undefined && d.hint.trim().length > 0) {
      if (d.severity === 'error') {
        bodyLines.push(`  hint: ${d.hint.trim()}`);
      } else if (W5XX_CODE_RE.test(d.code) && !seenW5xxHints.has(d.code)) {
        seenW5xxHints.add(d.code);
        bodyLines.push(`  hint: ${d.hint.trim()}`);
      }
    }
  }

  const summary = `canon check (${areaLabel}): ${errorCount} error(s), ${warningCount} hygiene warning(s)`;
  const effectiveMax = Math.max(2, maxLines);
  if (bodyLines.length + 1 <= effectiveMax) {
    return { text: [...bodyLines, summary].join('\n'), errorCount, warningCount };
  }
  const truncatedBody = truncateHookOutput(bodyLines.join('\n'), Math.max(2, effectiveMax - 2)).text;
  return { text: `${truncatedBody}\n${summary}`, errorCount, warningCount };
}

export interface PostToolHostOutput {
  readonly stdout?: string;
  readonly exitCode: number;
}

/**
 * Builds host-specific stdout JSON for `PostToolUse`:
 * - Antigravity (`protojson`): `{}` when clean, `{"overwriteResult": ...}` when diagnostics exist (NEVER `decision`).
 * - `agent-plugin`: `{}` when clean, `{"additional_context": ...}` when diagnostics exist.
 * - Claude Code: empty stdout when clean, `hookSpecificOutput.additionalContext` advisory, or `{"decision":"block","reason":...}` in `block` mode on errors.
 */
export function buildPostToolHostOutput(params: {
  readonly hostFormat: PostToolHostFormat;
  readonly mode: PostEditHygieneMode;
  readonly formattedText: string | null;
  readonly hasErrors: boolean;
  readonly originalResult?: string;
}): PostToolHostOutput {
  const { hostFormat, mode, formattedText, hasErrors, originalResult } = params;
  if (formattedText === null) {
    if (hostFormat === 'antigravity' || hostFormat === 'agent-plugin') {
      return { stdout: '{}', exitCode: 0 };
    }
    return { exitCode: 0 };
  }

  if (hostFormat === 'antigravity') {
    const block = `[canon check]\n${formattedText}`;
    const overwriteResult =
      originalResult !== undefined && originalResult.length > 0 ? `${originalResult}\n\n${block}` : block;
    return { stdout: JSON.stringify({ overwriteResult }), exitCode: 0 };
  }

  if (hostFormat === 'agent-plugin') {
    return { stdout: JSON.stringify({ additional_context: formattedText }), exitCode: 0 };
  }

  if (mode === 'block' && hasErrors) {
    return { stdout: JSON.stringify({ decision: 'block', reason: formattedText }), exitCode: 0 };
  }
  return {
    stdout: JSON.stringify({
      hookSpecificOutput: {
        hookEventName: 'PostToolUse',
        additionalContext: formattedText,
      },
    }),
    exitCode: 0,
  };
}
