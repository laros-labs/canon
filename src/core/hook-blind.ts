import type { CanonConfig } from './config.ts';
import type { ProgramEnv } from './env.ts';
import {
  expandShellTokenCandidates,
  extractGitSubcommand,
  filterGitCommitMessageTokens,
  filterJqTokens,
  GIT_COLON_PATH_SUBCMDS,
  NON_FILE_READING_CMDS,
  skipSearchPatternPositional,
  splitSegmentsWithPipeInfo,
  unpathedSearchTargetsWorkspace,
} from './hook-blind-tokens.ts';
import { unwrapShellSegment } from './hook-shell.ts';
import { getOrBuildHeadProgram, type TaskHookContext } from './hook-task.ts';
import { matchesOwnedPathPattern, toPosixPath } from './paths.ts';
import type { TaskContractFile } from './task/types.ts';

export const READ_TOOLS = new Set([
  'read',
  'read_file',
  'view_file',
  'view_file_outline',
  'view_code_item',
  'grep',
  'grep_search',
  'glob',
  'find_by_name',
  'list_dir',
  'ls',
  'search_files',
]);

const UNPATHED_SEARCH_TOOLS = new Set(['grep', 'grep_search', 'glob', 'find_by_name', 'list_dir', 'ls', 'search_files']);

export const READ_PATH_INPUT_KEYS = new Set([
  'file_path',
  'filepath',
  'path',
  'target_file',
  'targetfile',
  'absolutepath',
  'absolute_path',
  'searchpath',
  'search_path',
  'searchdirectory',
  'search_directory',
  'directorypath',
  'directory_path',
  'dir',
  'directory',
  'file',
  'filename',
]);

function normalizeCandidate(
  rawPath: string,
  workspaceRoot: string | undefined,
  canonicalize?: (p: string, baseDir?: string) => string,
): { readonly posixRel: string; readonly outsideWorkspace: boolean } {
  const cleaned = toPosixPath(rawPath.trim().replace(/^['"]|['"]$/g, ''));
  if (cleaned.length === 0) return { posixRel: '', outsideWorkspace: false };
  const resolved = canonicalize !== undefined && workspaceRoot !== undefined ? toPosixPath(canonicalize(cleaned, workspaceRoot)) : cleaned;
  const resolvedIsAbs = resolved.startsWith('/') || /^[A-Za-z]:\//.test(resolved);
  if (workspaceRoot !== undefined && resolvedIsAbs) {
    const rootPosix = toPosixPath(canonicalize !== undefined ? canonicalize(workspaceRoot) : workspaceRoot).replace(/\/+$/, '');
    const lowerRes = resolved.toLowerCase();
    const lowerRoot = rootPosix.toLowerCase();
    if (lowerRes === lowerRoot) return { posixRel: '.', outsideWorkspace: false };
    if (lowerRes.startsWith(`${lowerRoot}/`)) {
      return { posixRel: resolved.slice(rootPosix.length + 1), outsideWorkspace: false };
    }
    return { posixRel: resolved, outsideWorkspace: true };
  }
  const rel = resolved.replace(/^(?:\.\/)+/, '');
  return { posixRel: rel === '' ? '.' : rel, outsideWorkspace: rel === '..' || rel.startsWith('../') };
}

/** Returns true when `rawPath` is an absolute or traversing path outside `workspaceRoot` (e.g. `/tmp/...` scratch). */
export function isOutsideWorkspacePath(
  rawPath: string,
  workspaceRoot: string | undefined,
  canonicalize?: (p: string, baseDir?: string) => string,
): boolean {
  if (workspaceRoot === undefined || workspaceRoot.trim().length === 0) return false;
  const cleaned = toPosixPath(rawPath.trim().replace(/^['"]|['"]$/g, ''));
  if (cleaned.length === 0) return false;
  if (!(cleaned.startsWith('/') || /^[A-Za-z]:\//.test(cleaned) || cleaned === '..' || cleaned.startsWith('../'))) {
    return false;
  }
  return normalizeCandidate(cleaned, workspaceRoot, canonicalize).outsideWorkspace;
}

/** Collects owned code prefixes referenced by `contract` (falling back to all workspace `owns code` entries). */
export function collectTaskOwnedCodePrefixes(contract: TaskContractFile, headProgram: ProgramEnv, config: CanonConfig): readonly string[] {
  const targetAreas = new Set<string>();
  for (const s of contract.scope.allowSpec) targetAreas.add(s.area);
  for (const a of contract.scope.allowCode) {
    if (a.kind === 'owns' || a.kind === 'owns_glue' || a.kind === 'owns_all') targetAreas.add(a.area);
  }
  for (const a of contract.verify.areas ?? []) targetAreas.add(a);

  const prefixes = new Set<string>();
  const addForAreas = (areaFilter: ReadonlySet<string> | null): void => {
    for (const area of headProgram.areaOrder) {
      if (areaFilter !== null && !areaFilter.has(area.areaName)) continue;
      for (const c of area.header.clauses) {
        if (c.kind === 'owns_code' || c.kind === 'owns_glue') {
          for (const p of c.paths) prefixes.add(p.value);
        }
      }
    }
    for (const [areaName, paths] of Object.entries(config.code_areas)) {
      if (areaFilter !== null && !areaFilter.has(areaName)) continue;
      for (const p of paths) prefixes.add(p);
    }
  };

  if (targetAreas.size > 0) addForAreas(targetAreas);
  if (prefixes.size === 0) addForAreas(null);
  return [...prefixes];
}

function globTargetMatchesOwned(relClean: string, prefClean: string): boolean {
  const relSegs = relClean.split('/').filter(s => s.length > 0 && s !== '.');
  const prefSegs = prefClean.split('/').filter(s => s.length > 0 && s !== '.');
  if (prefSegs.length === 0) return false;
  for (let i = 0; i < relSegs.length; i++) {
    const seg = relSegs[i]!;
    if (seg === '**') return true;
    if (i >= prefSegs.length) return true;
    const target = prefSegs[i]!;
    if (!/[*?[]/.test(seg)) {
      if (seg !== target) return false;
    } else {
      try {
        const rx = new RegExp(
          `^${seg
            .replace(/[.+^${}()|\\]/g, '\\$&')
            .replace(/\*/g, '.*')
            .replace(/\?/g, '.')}$`,
        );
        if (!rx.test(target)) return false;
      } catch {
        return false;
      }
    }
  }
  return true;
}

/** Checks whether `rawPath` falls inside `ownedPrefixes` or is an ancestor directory covering them (like `.` or `src`). */
export function isPathTargetingOwnedCode(
  rawPath: string,
  ownedPrefixes: readonly string[],
  workspaceRoot: string | undefined,
  canonicalize?: (p: string, baseDir?: string) => string,
): boolean {
  if (ownedPrefixes.length === 0) return false;
  const norm = normalizeCandidate(rawPath, workspaceRoot, canonicalize);
  if (norm.outsideWorkspace || norm.posixRel.length === 0) return false;
  const rel = norm.posixRel;
  if (rel === '.' || rel === '/') return true;
  const relClean = rel.replace(/\/+$/, '');
  const hasGlob = /[*?[]/.test(relClean);
  for (const rawPref of ownedPrefixes) {
    if (matchesOwnedPathPattern(rel, rawPref)) return true;
    const prefClean = toPosixPath(rawPref)
      .replace(/^(?:\.\/)+/, '')
      .replace(/\/+$/, '');
    if (prefClean.length === 0) continue;
    if (prefClean === relClean || prefClean.startsWith(`${relClean}/`)) return true;
    if (hasGlob && globTargetMatchesOwned(relClean, prefClean)) return true;
  }
  return false;
}

export function collectReadInputPaths(input: Record<string, unknown>, toolLower: string): string[] {
  const paths: string[] = [];
  for (const [k, v] of Object.entries(input)) {
    if (READ_PATH_INPUT_KEYS.has(k.toLowerCase()) && typeof v === 'string' && v.trim().length > 0) {
      paths.push(v);
    }
  }
  if (paths.length === 0 && UNPATHED_SEARCH_TOOLS.has(toolLower)) paths.push('.');
  return paths;
}

function findShellOwnedCodeReadTarget(
  command: string,
  ownedPrefixes: readonly string[],
  workspaceRoot: string | undefined,
  canonicalize?: (p: string, baseDir?: string) => string,
): string | null {
  for (const { seg, hasStdinPipe } of splitSegmentsWithPipeInfo(command)) {
    const unwrapped = unwrapShellSegment(seg);
    if (unwrapped.baseCmd === 'canon') continue;
    const rawTokens = unwrapped.cmd !== undefined && unwrapped.cmd.includes('<') ? [unwrapped.cmd, ...unwrapped.args] : unwrapped.args;
    if (unwrapped.baseCmd !== undefined && NON_FILE_READING_CMDS.has(unwrapped.baseCmd)) {
      let expectRedirPath = false;
      for (const tok of rawTokens) {
        if (expectRedirPath) {
          expectRedirPath = false;
          for (const cand of expandShellTokenCandidates(tok, false)) {
            if (isPathTargetingOwnedCode(cand, ownedPrefixes, workspaceRoot, canonicalize)) return cand;
          }
          continue;
        }
        if (tok === '<' || tok === '0<' || tok === '<>') {
          expectRedirPath = true;
          continue;
        }
        if (!tok.includes('<')) continue;
        for (const cand of expandShellTokenCandidates(tok, false)) {
          if (isPathTargetingOwnedCode(cand, ownedPrefixes, workspaceRoot, canonicalize)) return cand;
        }
      }
      continue;
    }
    const gitSubcmd = unwrapped.baseCmd === 'git' ? extractGitSubcommand(unwrapped.args) : undefined;
    const allowGitColonSplit = gitSubcmd !== undefined && GIT_COLON_PATH_SUBCMDS.has(gitSubcmd);
    let scanTokens: readonly string[] = skipSearchPatternPositional(unwrapped.baseCmd, rawTokens);
    if (unwrapped.baseCmd === 'jq') {
      scanTokens = filterJqTokens(scanTokens);
    } else if (gitSubcmd === 'commit') {
      scanTokens = filterGitCommitMessageTokens(scanTokens);
    }
    for (const tok of scanTokens) {
      for (const cand of expandShellTokenCandidates(tok, allowGitColonSplit)) {
        if (isPathTargetingOwnedCode(cand, ownedPrefixes, workspaceRoot, canonicalize)) return cand;
      }
    }
    if (unpathedSearchTargetsWorkspace(unwrapped.baseCmd, unwrapped.args, hasStdinPipe)) {
      if (isPathTargetingOwnedCode('.', ownedPrefixes, workspaceRoot, canonicalize)) return unwrapped.baseCmd ?? '.';
    }
    for (const inline of unwrapped.inlineScripts) {
      const hit = findShellOwnedCodeReadTarget(inline, ownedPrefixes, workspaceRoot, canonicalize);
      if (hit !== null) return hit;
    }
  }
  return null;
}

/** Enforces blind-to-code reads during `task feature` `phase: spec` when `blind_spec_reads` is enabled. */
export function evaluateTaskBlindReadTool(
  toolLower: string,
  inputObj: Record<string, unknown>,
  bashCommand: string | undefined,
  ctx: TaskHookContext | undefined,
  headProgram: ProgramEnv,
  options: { readonly workspaceRoot?: string; readonly canonicalizePath?: (p: string, baseDir?: string) => string },
): { readonly allow: false; readonly code: 'BLIND_SPEC_READ_BLOCKED'; readonly targetPath: string; readonly reason: string } | null {
  if (ctx?.contract == null || ctx.contract.phase !== 'spec') return null;
  const blindEnabled = ctx.contract.blindSpecReads === true || ctx.config.hook.blind_spec_reads === true;
  if (!blindEnabled) return null;

  const owned = collectTaskOwnedCodePrefixes(ctx.contract, headProgram, ctx.config);
  if (owned.length === 0) return null;

  if (READ_TOOLS.has(toolLower)) {
    for (const p of collectReadInputPaths(inputObj, toolLower)) {
      if (isPathTargetingOwnedCode(p, owned, options.workspaceRoot, options.canonicalizePath)) {
        return {
          allow: false,
          code: 'BLIND_SPEC_READ_BLOCKED',
          targetPath: p,
          reason: `Blind-to-code spec phase ("phase: spec", blind_spec_reads): reading "${p}" under owned code is blocked until "canon task lock-spec".`,
        };
      }
    }
  } else if (bashCommand !== undefined) {
    const hit = findShellOwnedCodeReadTarget(bashCommand, owned, options.workspaceRoot, options.canonicalizePath);
    if (hit !== null) {
      return {
        allow: false,
        code: 'BLIND_SPEC_READ_BLOCKED',
        targetPath: hit,
        reason: `Blind-to-code spec phase ("phase: spec", blind_spec_reads): shell access to owned code "${hit}" is blocked until "canon task lock-spec".`,
      };
    }
  }
  return null;
}

/** Convenience wrapper calling `evaluateTaskBlindReadTool` when `ctx?.contract?.phase === 'spec'`. */
export function checkHookBlindAccess(
  toolLower: string,
  inputObj: Record<string, unknown>,
  bashCommand: string | undefined,
  ctx: TaskHookContext | undefined,
  workspaceRoot: string | undefined,
  canonicalizePath?: (p: string, baseDir?: string) => string,
): { readonly allow: false; readonly code: 'BLIND_SPEC_READ_BLOCKED'; readonly targetPath: string; readonly reason: string } | null {
  if (ctx?.contract?.phase !== 'spec') return null;
  return evaluateTaskBlindReadTool(toolLower, inputObj, bashCommand, ctx, getOrBuildHeadProgram(ctx), { workspaceRoot, canonicalizePath });
}
