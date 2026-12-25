import { existsSync } from 'node:fs';
import { basename, relative, resolve } from 'node:path';
import { format, parseArgs } from 'node:util';
import { toPosixPath } from '../core/paths.ts';
import { formatCliUsageError, hasHelpFlag } from './args.ts';
import { multiMemberExitCode } from './canon_cli_workspace.rules.canon.ts';
import { discoverCanonFiles, resolveCliWorkspaceConfig } from './workspace.ts';
import { discoverWorkspaceMembers, filterWorkspaceMembers, type WorkspaceMember } from './workspace-members.ts';

export type WorkspaceDispatchCommand = 'check' | 'codegen' | 'test';

export type ExtractedMemberFlags =
  | {
      readonly ok: true;
      readonly members: readonly string[];
      readonly restArgs: readonly string[];
      readonly positionals: readonly string[];
    }
  | { readonly ok: false; readonly error: string };

const VALUE_OPTIONS = new Set([
  '--config',
  '--jobs',
  '--ratchet-file',
  '--target',
  '--out-dir',
  '--features',
  '--emitter',
  '--area',
  '--adapter',
  '--runs',
  '--seed',
  '--replay-witnesses',
  '--witness-cache',
  '-p',
  '--member',
]);

function extractTruePositionals(args: readonly string[]): readonly string[] {
  const out: string[] = [];
  let afterDoubleDash = false;
  for (let i = 0; i < args.length; i++) {
    const tok = args[i]!;
    if (afterDoubleDash) {
      out.push(tok);
      continue;
    }
    if (tok === '--') {
      afterDoubleDash = true;
      continue;
    }
    if (VALUE_OPTIONS.has(tok)) {
      i++;
      continue;
    }
    if (tok.startsWith('-')) continue;
    out.push(tok);
  }
  return out;
}

function rebaseMemberPositionalArgs(args: readonly string[], origCwd: string, memberDir: string): readonly string[] {
  const out: string[] = [];
  let afterDoubleDash = false;
  for (let i = 0; i < args.length; i++) {
    const tok = args[i]!;
    if (!afterDoubleDash) {
      if (tok === '--') {
        afterDoubleDash = true;
        out.push(tok);
        continue;
      }
      if (VALUE_OPTIONS.has(tok)) {
        out.push(tok);
        if (i + 1 < args.length) out.push(args[++i]!);
        continue;
      }
      if (tok.startsWith('-')) {
        out.push(tok);
        continue;
      }
    }
    const absFromOrig = resolve(origCwd, tok);
    if (!existsSync(absFromOrig) && existsSync(resolve(memberDir, tok))) {
      out.push(tok);
    } else {
      out.push(toPosixPath(relative(memberDir, absFromOrig)) || '.');
    }
  }
  return out;
}

/** Extracts repeatable/comma-separated `-p` / `--member` flags without touching other command options. */
export function extractMemberFlags(args: readonly string[]): ExtractedMemberFlags {
  const members: string[] = [];
  const skipIndexes = new Set<number>();
  let flagError: string | undefined;

  try {
    const parsed = parseArgs({
      args: [...args],
      options: { member: { type: 'string', short: 'p', multiple: true } },
      strict: false,
      allowPositionals: true,
      tokens: true,
    });
    for (const tok of parsed.tokens) {
      if (tok.kind !== 'option' || tok.name !== 'member') continue;
      skipIndexes.add(tok.index);
      const val = typeof tok.value === 'string' ? tok.value : '';
      if (val.length === 0) {
        flagError ??= '"--member" requires a non-empty member name or path';
        continue;
      }
      if (!tok.inlineValue && val.startsWith('-')) {
        flagError ??= '"--member" requires a member name or path';
        continue;
      }
      if (!tok.inlineValue) skipIndexes.add(tok.index + 1);
      const parts = val.split(',').map(s => s.trim());
      if (parts.some(p => p.length === 0)) {
        flagError ??= '"--member" requires non-empty member names';
        continue;
      }
      members.push(...parts);
    }
  } catch (err) {
    const code = (err as { code?: unknown })?.code;
    if (typeof code === 'string' && code.startsWith('ERR_PARSE_ARGS_')) {
      flagError ??= '"--member" requires a member name or path';
    } else {
      throw err;
    }
  }

  if (flagError !== undefined) return { ok: false, error: flagError };
  const restArgs = args.filter((_, idx) => !skipIndexes.has(idx));
  return { ok: true, members, restArgs, positionals: extractTruePositionals(restArgs) };
}

function hasRootLocalSpecs(workspaceRoot: string, specsDir: string, members: readonly WorkspaceMember[]): boolean {
  const files = discoverCanonFiles(workspaceRoot, specsDir);
  if (files.length === 0) return false;
  const memberPrefixes = members.map(m => `${toPosixPath(m.relPath).replace(/\/+$/, '')}/`);
  return files.some(f => {
    const norm = toPosixPath(f).replace(/^(?:\.\/)+/, '');
    return !memberPrefixes.some(p => norm.startsWith(p));
  });
}

function prefixDiagnosticFile(diag: unknown, member: WorkspaceMember): unknown {
  if (member.isRoot || typeof diag !== 'object' || diag === null || Array.isArray(diag)) return diag;
  const rec = diag as Record<string, unknown>;
  if (typeof rec.file !== 'string' || rec.file.length === 0) return diag;
  const norm = toPosixPath(rec.file).replace(/^(?:\.\/)+/, '');
  if (norm.startsWith('/') || /^[A-Za-z]:\//.test(norm) || norm.startsWith(`${member.relPath}/`)) return diag;
  return { ...rec, file: `${member.relPath}/${norm}` };
}

function prefixJsonResultDiagnostics(parsed: unknown, member: WorkspaceMember): unknown {
  if (Array.isArray(parsed)) return parsed.map(d => prefixDiagnosticFile(d, member));
  if (typeof parsed === 'object' && parsed !== null) {
    const rec = parsed as Record<string, unknown>;
    if (Array.isArray(rec.diagnostics)) {
      return { ...rec, diagnostics: rec.diagnostics.map(d => prefixDiagnosticFile(d, member)) };
    }
  }
  return parsed;
}

async function captureMemberStdout<T>(fn: () => Promise<T>): Promise<{ readonly value: T; readonly stdout: string }> {
  const chunks: string[] = [];
  const origWrite = process.stdout.write.bind(process.stdout);
  const origLog = console.log;
  const intercept: typeof process.stdout.write = (chunk: string | Uint8Array): boolean => {
    chunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
    return true;
  };
  process.stdout.write = intercept;
  console.log = (...args: unknown[]): void => {
    chunks.push(`${format(...args)}\n`);
  };
  try {
    const value = await fn();
    return { value, stdout: chunks.join('') };
  } finally {
    console.log = origLog;
    process.stdout.write = origWrite;
  }
}

function emitAggregatedWorkspaceJson(
  subcmd: WorkspaceDispatchCommand,
  entries: readonly { readonly member: WorkspaceMember; readonly exitCode: number; readonly stdout: string }[],
): void {
  const parsedEntries = entries.map(e => {
    const trimmed = e.stdout.trim();
    if (trimmed.length === 0) return { member: e.member, exitCode: e.exitCode, result: null as unknown };
    try {
      return { member: e.member, exitCode: e.exitCode, result: prefixJsonResultDiagnostics(JSON.parse(trimmed), e.member) };
    } catch {
      return { member: e.member, exitCode: e.exitCode, result: null as unknown };
    }
  });
  if (subcmd === 'check') {
    const combined: unknown[] = [];
    for (const entry of parsedEntries) {
      if (Array.isArray(entry.result)) combined.push(...entry.result);
    }
    console.log(JSON.stringify(combined, null, 2));
    return;
  }
  console.log(
    JSON.stringify({ members: parsedEntries.map(e => ({ member: e.member.relPath, exitCode: e.exitCode, result: e.result })) }, null, 2),
  );
}

/**
 * Dispatches `canon check`, `canon codegen`, or `canon test` across `[workspace]` members
 * when invoked at a workspace root. Returns `null` when normal single-package execution should run.
 */
export async function maybeDispatchWorkspaceCommand(
  subcmd: WorkspaceDispatchCommand,
  args: readonly string[],
  runSingle: (memberArgs: readonly string[]) => Promise<number>,
): Promise<number | null> {
  if (hasHelpFlag(args) || (subcmd === 'codegen' && args.includes('--list-targets'))) return null;

  const cwd = process.cwd();
  const cfgRes = resolveCliWorkspaceConfig(args, cwd);
  if (!cfgRes.ok) return null;

  const flagRes = extractMemberFlags(cfgRes.restArgs);
  if (!flagRes.ok) {
    console.error(formatCliUsageError(subcmd, flagRes.error));
    return multiMemberExitCode(false, false, true);
  }

  if (cfgRes.config.workspace === undefined) {
    if (flagRes.members.length > 0) {
      console.error(formatCliUsageError(subcmd, `"-p"/"--member" requires a [workspace] table in ${cfgRes.configFileName}`));
      return multiMemberExitCode(false, false, true);
    }
    return null;
  }

  if (flagRes.members.length === 0 && flagRes.positionals.length > 0) {
    return null;
  }

  const discovered = discoverWorkspaceMembers(cfgRes.workspaceRoot, cfgRes.config);
  if (!discovered.ok) {
    console.error(`canon ${subcmd}: ${discovered.error}`);
    return multiMemberExitCode(true, false, true);
  }

  const candidates: WorkspaceMember[] = [...discovered.members];
  if (hasRootLocalSpecs(cfgRes.workspaceRoot, cfgRes.config.project.specs_dir, discovered.members)) {
    candidates.unshift({
      relPath: '.',
      name: basename(cfgRes.workspaceRoot),
      dir: cfgRes.workspaceRoot,
      configPath: resolve(cfgRes.workspaceRoot, cfgRes.configFileName),
      isRoot: true,
    });
  }

  const filtered = filterWorkspaceMembers(candidates, flagRes.members);
  if (!filtered.ok) {
    console.error(`canon ${subcmd}: ${filtered.error}`);
    return multiMemberExitCode(false, false, false);
  }
  if (filtered.selected.length === 0) {
    console.error(`canon ${subcmd}: no workspace members matched [workspace].members`);
    return multiMemberExitCode(false, false, true);
  }

  const isJson = flagRes.restArgs.includes('--json');
  const jsonEntries: { readonly member: WorkspaceMember; readonly exitCode: number; readonly stdout: string }[] = [];
  let allPassed = true;
  let hasUsageError = false;
  let crashed = false;

  for (const member of filtered.selected) {
    if (!isJson) console.log(`==> ${member.relPath}`);
    const prevCwd = process.cwd();
    const memberArgs = rebaseMemberPositionalArgs(flagRes.restArgs, prevCwd, member.dir);
    let code: number;
    let memberStdout = '';
    try {
      process.chdir(member.dir);
      if (isJson) {
        const cap = await captureMemberStdout(() => runSingle(['--config', member.configPath, ...memberArgs]));
        code = cap.value;
        memberStdout = cap.stdout;
      } else {
        code = await runSingle(['--config', member.configPath, ...memberArgs]);
      }
    } finally {
      process.chdir(prevCwd);
    }
    if (isJson) jsonEntries.push({ member, exitCode: code, stdout: memberStdout });
    if (code === 3) crashed = true;
    else if (code === 2) hasUsageError = true;
    else if (code !== 0) allPassed = false;
  }

  if (isJson) emitAggregatedWorkspaceJson(subcmd, jsonEntries);
  if (crashed) return 3;
  return multiMemberExitCode(true, allPassed, hasUsageError);
}
