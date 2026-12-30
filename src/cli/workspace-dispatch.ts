import { existsSync, readFileSync } from 'node:fs';
import { basename, relative, resolve } from 'node:path';
import { format, parseArgs } from 'node:util';
import { toPosixPath } from '../core/paths.ts';
import { formatCliUsageError, hasHelpFlag } from './args.ts';
import { multiMemberExitCode } from './canon_cli_workspace.rules.canon.ts';
import { deriveCliValueOptionFlags } from './option-schemas.ts';
import { discoverCanonFiles, resolveCliWorkspaceConfig } from './workspace.ts';
import { discoverWorkspaceMembers, filterWorkspaceMembers, type WorkspaceMember } from './workspace-members.ts';

export type WorkspaceDispatchCommand = 'check' | 'codegen' | 'test' | 'fmt' | 'diff' | 'exports';

export type ExtractedMemberFlags =
  | {
      readonly ok: true;
      readonly members: readonly string[];
      readonly restArgs: readonly string[];
      readonly positionals: readonly string[];
    }
  | { readonly ok: false; readonly error: string };

const VALUE_OPTIONS: ReadonlySet<string> = deriveCliValueOptionFlags();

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

const AREA_DISPATCH_COMMANDS: ReadonlySet<WorkspaceDispatchCommand> = new Set(['check', 'codegen', 'test']);

type ExtractedAreaFlags =
  | { readonly ok: true; readonly areas: readonly string[]; readonly restArgs: readonly string[] }
  | { readonly ok: false; readonly error: string };

/** Extracts repeatable/comma-separated `--area` flags while preserving all other arguments. */
function extractAreaFlags(args: readonly string[]): ExtractedAreaFlags {
  const areas: string[] = [];
  const skipIndexes = new Set<number>();
  let flagError: string | undefined;

  try {
    const parsed = parseArgs({
      args: [...args],
      options: { area: { type: 'string', multiple: true } },
      strict: false,
      allowPositionals: true,
      tokens: true,
    });
    for (const tok of parsed.tokens) {
      if (tok.kind !== 'option' || tok.name !== 'area') continue;
      skipIndexes.add(tok.index);
      const val = typeof tok.value === 'string' ? tok.value : '';
      if (val.length === 0 || (!tok.inlineValue && val.startsWith('-'))) {
        flagError ??= '"--area" requires a non-empty area name';
        continue;
      }
      if (!tok.inlineValue) skipIndexes.add(tok.index + 1);
      const parts = val.split(',').map(s => s.trim());
      if (parts.some(p => p.length === 0)) {
        flagError ??= '"--area" requires non-empty area names';
        continue;
      }
      for (const p of parts) {
        if (!areas.includes(p)) areas.push(p);
      }
    }
  } catch (err) {
    const code = (err as { code?: unknown })?.code;
    if (typeof code === 'string' && code.startsWith('ERR_PARSE_ARGS_')) {
      flagError ??= '"--area" requires a non-empty area name';
    } else {
      throw err;
    }
  }

  if (flagError !== undefined) return { ok: false, error: flagError };
  return { ok: true, areas, restArgs: args.filter((_, idx) => !skipIndexes.has(idx)) };
}

export function parseCanonAreaHeaderName(source: string): string | undefined {
  let i = 0;
  const n = source.length;
  const skipTrivia = (): void => {
    while (i < n) {
      const ch = source[i]!;
      if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
        i++;
      } else if (ch === '/' && source[i + 1] === '/') {
        i += 2;
        while (i < n && source[i] !== '\n') i++;
      } else if (ch === '-' && source[i + 1] === '-') {
        i += 2;
        while (i < n && source[i] !== '\n') i++;
      } else if (ch === '/' && source[i + 1] === '*') {
        i += 2;
        while (i + 1 < n && !(source[i] === '*' && source[i + 1] === '/')) i++;
        i = Math.min(n, i + 2);
      } else if (ch === '#') {
        i++;
        while (i < n && source[i] !== '\n') i++;
      } else {
        break;
      }
    }
  };
  skipTrivia();
  const restAfterLeading = source.slice(i);
  const canonHeader = /^canon\s+[0-9]+(?:\.[0-9]+)*\b/.exec(restAfterLeading);
  if (canonHeader !== null) {
    i += canonHeader[0].length;
    skipTrivia();
  }
  const areaMatch = /^(?:fragment\s+)?area\s+([A-Za-z_][A-Za-z0-9_]*)\b/.exec(source.slice(i));
  return areaMatch?.[1];
}

function discoverMemberOwnedAreas(
  member: WorkspaceMember,
  allMembers: readonly WorkspaceMember[],
  rootSpecsDir: string,
): ReadonlySet<string> {
  const owned = new Set<string>();
  let specsDir = rootSpecsDir;
  if (!member.isRoot) {
    const mCfg = resolveCliWorkspaceConfig(['--config', member.configPath], member.dir);
    if (mCfg.ok) specsDir = mCfg.config.project.specs_dir;
  }
  const files = discoverCanonFiles(member.dir, specsDir);
  const nonRootPrefixes = member.isRoot
    ? allMembers.filter(m => !m.isRoot).map(m => `${toPosixPath(m.relPath).replace(/\/+$/, '')}/`)
    : [];
  for (const relFile of files) {
    if (member.isRoot) {
      const norm = toPosixPath(relFile).replace(/^(?:\.\/)+/, '');
      if (nonRootPrefixes.some(p => norm.startsWith(p))) continue;
    }
    try {
      const areaName = parseCanonAreaHeaderName(readFileSync(resolve(member.dir, relFile), 'utf8'));
      if (areaName !== undefined) owned.add(areaName);
    } catch {
      // Ignore unreadable files here; member command execution will report any real I/O error.
    }
  }
  return owned;
}

function appendAreaFlags(args: readonly string[], areas: readonly string[]): readonly string[] {
  const extra = areas.flatMap(a => ['--area', a]);
  const ddIdx = args.indexOf('--');
  if (ddIdx < 0) return [...args, ...extra];
  return [...args.slice(0, ddIdx), ...extra, ...args.slice(ddIdx)];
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

  if (subcmd !== 'diff' && flagRes.members.length === 0 && flagRes.positionals.length > 0) {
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

  let dispatchEntries: { readonly member: WorkspaceMember; readonly args: readonly string[] }[] = filtered.selected.map(member => ({
    member,
    args: flagRes.restArgs,
  }));

  if (flagRes.members.length === 0 && AREA_DISPATCH_COMMANDS.has(subcmd)) {
    const areaFlagRes = extractAreaFlags(flagRes.restArgs);
    if (!areaFlagRes.ok) {
      console.error(formatCliUsageError(subcmd, areaFlagRes.error));
      return multiMemberExitCode(false, false, true);
    }
    if (areaFlagRes.areas.length > 0) {
      const ownedByMember = new Map<WorkspaceMember, ReadonlySet<string>>();
      const allOwnedAreas = new Set<string>();
      for (const member of filtered.selected) {
        const owned = discoverMemberOwnedAreas(member, discovered.members, cfgRes.config.project.specs_dir);
        ownedByMember.set(member, owned);
        for (const a of owned) allOwnedAreas.add(a);
      }
      for (const areaName of areaFlagRes.areas) {
        if (!allOwnedAreas.has(areaName)) {
          console.error(`canon ${subcmd}: unknown area "${areaName}"`);
          return multiMemberExitCode(false, false, true);
        }
      }
      dispatchEntries = [];
      for (const member of filtered.selected) {
        const owned = ownedByMember.get(member)!;
        const memberAreas = areaFlagRes.areas.filter(a => owned.has(a));
        if (memberAreas.length === 0) continue;
        dispatchEntries.push({
          member,
          args: appendAreaFlags(areaFlagRes.restArgs, memberAreas),
        });
      }
    }
  }

  const isJson = flagRes.restArgs.includes('--json');
  const jsonEntries: { readonly member: WorkspaceMember; readonly exitCode: number; readonly stdout: string }[] = [];
  let allPassed = true;
  let hasUsageError = false;
  let crashed = false;

  for (const entry of dispatchEntries) {
    const { member } = entry;
    if (!isJson) console.log(`==> ${member.relPath}`);
    const prevCwd = process.cwd();
    const memberArgs = subcmd === 'diff' ? entry.args : rebaseMemberPositionalArgs(entry.args, prevCwd, member.dir);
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
