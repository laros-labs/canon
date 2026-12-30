/**
 * Idempotent installer for Canon's `PreToolUse` and `PostToolUse` agent hooks
 * (`canon hook install [--host claude|antigravity|all] [--config <path>]`).
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import { toPosixPath } from '../core/index.ts';
import { formatCliUsageError, hasHelpFlag, parseCliWithNodeUtil, subcommandUsage } from './args.ts';
import { resolveCliWorkspaceConfig } from './workspace.ts';

export type HookInstallHost = 'claude' | 'antigravity' | 'all';

function isPlainRecord(val: unknown): val is Record<string, unknown> {
  return val !== null && typeof val === 'object' && !Array.isArray(val);
}

function jsonContainsCommandNeedle(node: unknown, needle: string): boolean {
  if (typeof node === 'string') return node.includes(needle);
  if (Array.isArray(node)) return node.some(el => jsonContainsCommandNeedle(el, needle));
  if (isPlainRecord(node)) {
    for (const v of Object.values(node)) {
      if (jsonContainsCommandNeedle(v, needle)) return true;
    }
  }
  return false;
}

function readJsonObjectOrEmpty(filePath: string): { readonly ok: true; readonly data: Record<string, unknown> } | { readonly ok: false; readonly error: string } {
  if (!existsSync(filePath)) return { ok: true, data: {} };
  try {
    const raw = readFileSync(filePath, 'utf8').trim();
    if (raw.length === 0) return { ok: true, data: {} };
    const parsed = JSON.parse(raw) as unknown;
    if (!isPlainRecord(parsed)) return { ok: false, error: `expected JSON object in "${filePath}"` };
    return { ok: true, data: parsed };
  } catch (err) {
    return { ok: false, error: `failed to parse "${filePath}": ${err instanceof Error ? err.message : String(err)}` };
  }
}

const CLAUDE_PRE_ENTRY = {
  matcher: 'Edit|Write|MultiEdit|Bash',
  hooks: [{ type: 'command', command: 'canon hook pre-tool' }],
};

const CLAUDE_POST_ENTRY = {
  matcher: 'Edit|Write|MultiEdit',
  hooks: [{ type: 'command', command: 'canon hook post-tool' }],
};

const AGY_PRE_ENTRY = {
  matcher: 'edit_file|write_file|replace_file_content|multi_replace_file_content|write_to_file|run_command',
  hooks: [{ type: 'command', command: 'canon hook pre-tool --format antigravity', timeout: 5 }],
};

const AGY_POST_ENTRY = {
  matcher: 'edit_file|write_file|replace_file_content|multi_replace_file_content|write_to_file',
  hooks: [{ type: 'command', command: 'canon hook post-tool --format antigravity', timeout: 10 }],
};

function mergeClaudeSettings(filePath: string): { readonly ok: true; readonly changed: boolean } | { readonly ok: false; readonly error: string } {
  const loaded = readJsonObjectOrEmpty(filePath);
  if (!loaded.ok) return loaded;
  const root: Record<string, unknown> = { ...loaded.data };
  const hooksObj: Record<string, unknown> = isPlainRecord(root.hooks) ? { ...root.hooks } : {};

  let changed = false;
  if (!jsonContainsCommandNeedle(hooksObj.PreToolUse, 'hook pre-tool')) {
    const existing = Array.isArray(hooksObj.PreToolUse) ? [...hooksObj.PreToolUse] : [];
    existing.push(CLAUDE_PRE_ENTRY);
    hooksObj.PreToolUse = existing;
    changed = true;
  }
  if (!jsonContainsCommandNeedle(hooksObj.PostToolUse, 'hook post-tool')) {
    const existing = Array.isArray(hooksObj.PostToolUse) ? [...hooksObj.PostToolUse] : [];
    existing.push(CLAUDE_POST_ENTRY);
    hooksObj.PostToolUse = existing;
    changed = true;
  }

  if (changed) {
    root.hooks = hooksObj;
    mkdirSync(dirname(filePath), { recursive: true });
    writeFileSync(filePath, `${JSON.stringify(root, null, 2)}\n`, 'utf8');
  }
  return { ok: true, changed };
}

function mergeAntigravityHooks(filePath: string): { readonly ok: true; readonly changed: boolean } | { readonly ok: false; readonly error: string } {
  const loaded = readJsonObjectOrEmpty(filePath);
  if (!loaded.ok) return loaded;
  const root: Record<string, unknown> = { ...loaded.data };

  const hasPre = jsonContainsCommandNeedle(root, 'hook pre-tool');
  const hasPost = jsonContainsCommandNeedle(root, 'hook post-tool');
  if (hasPre && hasPost) return { ok: true, changed: false };

  // Reuse an existing Canon hook group (e.g. "canon-spec-lock" or "canon") if present, otherwise create "canon".
  let groupKey = 'canon';
  for (const [k, v] of Object.entries(root)) {
    if (isPlainRecord(v) && (k === 'canon' || k === 'canon-spec-lock' || jsonContainsCommandNeedle(v, 'hook pre-tool'))) {
      groupKey = k;
      break;
    }
  }
  const groupObj: Record<string, unknown> = isPlainRecord(root[groupKey]) ? { ...(root[groupKey] as Record<string, unknown>) } : {};

  let changed = false;
  if (!hasPre) {
    const existing = Array.isArray(groupObj.PreToolUse) ? [...groupObj.PreToolUse] : [];
    existing.push(AGY_PRE_ENTRY);
    groupObj.PreToolUse = existing;
    changed = true;
  }
  if (!hasPost) {
    const existing = Array.isArray(groupObj.PostToolUse) ? [...groupObj.PostToolUse] : [];
    existing.push(AGY_POST_ENTRY);
    groupObj.PostToolUse = existing;
    changed = true;
  }

  if (changed) {
    root[groupKey] = groupObj;
    mkdirSync(dirname(filePath), { recursive: true });
    writeFileSync(filePath, `${JSON.stringify(root, null, 2)}\n`, 'utf8');
  }
  return { ok: true, changed };
}

/** Runs `canon hook install [--host claude|antigravity|all] [--config <path>]`. */
export function runHookInstall(rest: readonly string[]): number {
  if (hasHelpFlag(rest)) {
    console.log(subcommandUsage('hook install'));
    return 0;
  }

  const cwd = process.cwd();
  const cfgRes = resolveCliWorkspaceConfig(rest, cwd);
  if (!cfgRes.ok && rest.includes('--config')) {
    console.error(cfgRes.error);
    return 2;
  }
  const workspaceRoot = cfgRes.ok ? cfgRes.workspaceRoot : cwd;
  const remainingArgs = cfgRes.ok ? cfgRes.restArgs : rest;

  const parsed = parseCliWithNodeUtil('hook install', remainingArgs, {
    host: { type: 'string' },
  });
  if (parsed === null) return 2;
  if (parsed.positionals.length > 0) {
    console.error(formatCliUsageError('hook install', `unexpected argument "${parsed.positionals[0]}"`));
    return 2;
  }
  const rawHost = typeof parsed.values.host === 'string' ? parsed.values.host : 'all';
  if (rawHost !== 'claude' && rawHost !== 'antigravity' && rawHost !== 'all') {
    console.error(formatCliUsageError('hook install', `invalid --host "${rawHost}"; expected "claude", "antigravity", or "all"`));
    return 2;
  }

  const targets: { readonly file: string; readonly apply: (p: string) => { readonly ok: true; readonly changed: boolean } | { readonly ok: false; readonly error: string } }[] = [];
  if (rawHost === 'claude' || rawHost === 'all') {
    targets.push({ file: resolve(workspaceRoot, '.claude/settings.json'), apply: mergeClaudeSettings });
  }
  if (rawHost === 'antigravity' || rawHost === 'all') {
    targets.push({ file: resolve(workspaceRoot, '.agents/hooks.json'), apply: mergeAntigravityHooks });
  }

  for (const t of targets) {
    const res = t.apply(t.file);
    if (!res.ok) {
      console.error(`canon hook install: ${res.error}`);
      return 1;
    }
    const rel = toPosixPath(relative(workspaceRoot, t.file));
    console.log(res.changed ? `Installed Canon hooks in ${rel}` : `Canon hooks already installed in ${rel}`);
  }
  return 0;
}
