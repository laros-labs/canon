/**
 * Pure shell token filtering and search-argument analysis helpers for
 * blind-to-code spec phase enforcement (zero `node:` / `bun:` imports).
 */

import { splitShellSegments } from './hook-shell.ts';

const SEARCH_FILE_VALUE_FLAGS = new Set(['-f', '--file', '--ignore-file']);

const SEARCH_NON_FILE_VALUE_FLAGS = new Set([
  '-e',
  '--regexp',
  '-g',
  '--glob',
  '--iglob',
  '--glob-case-insensitive',
  '-t',
  '--type',
  '-T',
  '--type-not',
  '-A',
  '-B',
  '-C',
  '--context',
  '-m',
  '--max-count',
  '-j',
  '--threads',
  '-d',
  '--max-depth',
]);

const SEARCH_CMD_VALUE_FLAGS = new Set([...SEARCH_FILE_VALUE_FLAGS, ...SEARCH_NON_FILE_VALUE_FLAGS]);
const SEARCH_PATTERN_FLAGS = new Set(['-e', '--regexp', '-f', '--file']);
const SHELL_SEARCH_CMDS = new Set(['rg', 'grep', 'egrep', 'fgrep', 'find', 'fd', 'ag', 'ack', 'tree', 'ls']);
const PATTERN_ARG_CMDS = new Set(['rg', 'grep', 'egrep', 'fgrep', 'ag', 'ack', 'fd']);

export const NON_FILE_READING_CMDS = new Set(['echo', 'printf', 'true', 'false']);
export const GIT_COLON_PATH_SUBCMDS = new Set(['show', 'cat-file', 'diff', 'grep', 'archive']);

function isInlineNonFileSearchFlag(tok: string): boolean {
  if (
    tok.startsWith('--regexp=') ||
    tok.startsWith('--glob=') ||
    tok.startsWith('--iglob=') ||
    tok.startsWith('--glob-case-insensitive=') ||
    tok.startsWith('--type=') ||
    tok.startsWith('--type-not=') ||
    tok.startsWith('--context=') ||
    tok.startsWith('--max-count=') ||
    tok.startsWith('--threads=') ||
    tok.startsWith('--max-depth=')
  ) {
    return true;
  }
  return /^-[egGtTABCmjd].+/.test(tok);
}

/** Extracts the git subcommand name from `git` argument tokens (skipping leading global options). */
export function extractGitSubcommand(args: readonly string[]): string | undefined {
  let i = 0;
  while (i < args.length) {
    const t = args[i]!;
    if (t === '-c' || t === '-C' || t === '--git-dir' || t === '--work-tree' || t === '--namespace' || t === '--config-env') {
      i += 2;
      continue;
    }
    if (t.startsWith('-')) {
      i += 1;
      continue;
    }
    return t;
  }
  return undefined;
}

/** Expands a shell token into candidate path strings (only splitting `rev:path` for git subcommands). */
export function expandShellTokenCandidates(tok: string, allowGitColonSplit = false): string[] {
  const cands: string[] = [];
  if (tok.includes('<')) {
    const parts = tok.split('<');
    for (let i = 1; i < parts.length; i++) {
      if (parts[i]!.length > 0) cands.push(parts[i]!);
    }
  }
  if (tok.startsWith('-')) {
    const eqIdx = tok.indexOf('=');
    if (eqIdx === -1) return cands;
    cands.push(tok.slice(eqIdx + 1));
  } else {
    cands.push(tok);
  }
  const expanded: string[] = [];
  for (const c of cands) {
    if (c.length === 0) continue;
    expanded.push(c);
    if (allowGitColonSplit && c.includes(':') && !/^[A-Za-z]:[\\/]/.test(c)) {
      const colonPath = c.slice(c.indexOf(':') + 1);
      if (colonPath.length > 0) expanded.push(colonPath);
    }
  }
  return expanded;
}

/** Returns true when a search command omits explicit path operands and implicitly scans the workspace. */
export function unpathedSearchTargetsWorkspace(baseCmd: string | undefined, args: readonly string[], hasStdinPipe: boolean): boolean {
  if (baseCmd === undefined || !SHELL_SEARCH_CMDS.has(baseCmd)) return false;
  const hasRecFlag = args.some(
    a => a === '-r' || a === '-R' || a === '--recursive' || a === '--dereference-recursive' || /^-[A-Za-z]*[rR]/.test(a),
  );
  if ((baseCmd === 'grep' || baseCmd === 'egrep' || baseCmd === 'fgrep') && !hasRecFlag) return false;
  if (baseCmd === 'ls' && !args.some(a => a === '-R' || a === '--recursive' || /^-[A-Za-z]*R/.test(a))) return false;
  if ((baseCmd === 'rg' || baseCmd === 'ag' || baseCmd === 'ack') && hasStdinPipe) return false;
  if (baseCmd === 'find') {
    return args.length === 0 || args[0]!.startsWith('-') || args[0] === '!' || args[0] === '(';
  }
  let skipNext = false;
  let afterDoubleDash = false;
  let hasPatternFlag = false;
  let posCount = 0;
  for (const a of args) {
    if (skipNext) {
      skipNext = false;
      continue;
    }
    if (!afterDoubleDash && a === '--') {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash) {
      if (SEARCH_PATTERN_FLAGS.has(a) || a.startsWith('--regexp=') || a.startsWith('--file=') || /^-e.+/.test(a)) {
        hasPatternFlag = true;
      }
      if (SEARCH_CMD_VALUE_FLAGS.has(a)) {
        skipNext = true;
        continue;
      }
      if (a.startsWith('-')) continue;
    }
    posCount++;
  }
  if (baseCmd === 'tree' || baseCmd === 'ls') return posCount === 0;
  if (baseCmd === 'fd') return posCount < 2;
  return hasPatternFlag ? posCount === 0 : posCount < 2;
}

/** Splits a shell command into segments while recording whether each segment receives piped stdin. */
export function splitSegmentsWithPipeInfo(command: string): { readonly seg: string; readonly hasStdinPipe: boolean }[] {
  const raw = splitShellSegments(command);
  const out: { readonly seg: string; readonly hasStdinPipe: boolean }[] = [];
  let searchFrom = 0;
  let prevEndedWithPipe = false;
  for (const seg of raw) {
    out.push({ seg, hasStdinPipe: prevEndedWithPipe });
    const idx = command.indexOf(seg, searchFrom);
    if (idx === -1) {
      prevEndedWithPipe = false;
      continue;
    }
    let after = idx + seg.length;
    while (after < command.length && /\s/.test(command[after]!)) after++;
    prevEndedWithPipe = command[after] === '|' && command[after + 1] !== '|';
    searchFrom = after + 1;
  }
  return out;
}

/** Filters non-path search pattern/glob/type arguments out of search command tokens, respecting `--`. */
export function skipSearchPatternPositional(baseCmd: string | undefined, tokens: readonly string[]): readonly string[] {
  if (baseCmd === undefined || !PATTERN_ARG_CMDS.has(baseCmd)) return tokens;
  let skipNext = false;
  let dropNext = false;
  let afterDoubleDash = false;
  let hasPatternFlag = false;
  let skippedPositional = false;
  const out: string[] = [];
  for (const tok of tokens) {
    if (dropNext) {
      dropNext = false;
      continue;
    }
    if (skipNext) {
      skipNext = false;
      out.push(tok);
      continue;
    }
    if (!afterDoubleDash && tok === '--') {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash) {
      if (tok === '-e' || tok === '--regexp') {
        hasPatternFlag = true;
        dropNext = true;
        continue;
      }
      if (tok.startsWith('--regexp=') || /^-e.+/.test(tok)) {
        hasPatternFlag = true;
        continue;
      }
      if (SEARCH_NON_FILE_VALUE_FLAGS.has(tok)) {
        dropNext = true;
        continue;
      }
      if (isInlineNonFileSearchFlag(tok)) {
        continue;
      }
      if (SEARCH_FILE_VALUE_FLAGS.has(tok) || tok.startsWith('--file=')) {
        if (tok === '-f' || tok === '--file' || tok.startsWith('--file=')) hasPatternFlag = true;
        if (SEARCH_FILE_VALUE_FLAGS.has(tok)) {
          skipNext = true;
          out.push(tok);
          continue;
        }
      }
      if (tok.startsWith('-')) {
        out.push(tok);
        continue;
      }
    }
    if (!skippedPositional && !hasPatternFlag && !tok.includes('<')) {
      skippedPositional = true;
      continue;
    }
    out.push(tok);
  }
  return out;
}

/** Filters `jq` filter positional and non-file flag arguments while keeping input file paths. */
export function filterJqTokens(tokens: readonly string[]): readonly string[] {
  let dropCount = 0;
  let keepNext = false;
  let afterDoubleDash = false;
  let hasFilterFile = false;
  let skippedFilter = false;
  const out: string[] = [];
  for (const tok of tokens) {
    if (dropCount > 0) {
      dropCount--;
      continue;
    }
    if (keepNext) {
      keepNext = false;
      out.push(tok);
      continue;
    }
    if (!afterDoubleDash && tok === '--') {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash) {
      if (tok === '--arg' || tok === '--argjson') {
        dropCount = 2;
        continue;
      }
      if (tok === '--indent' || tok === '-L') {
        dropCount = 1;
        continue;
      }
      if (tok === '-f' || tok === '--from-file') {
        hasFilterFile = true;
        keepNext = true;
        continue;
      }
      if (tok.startsWith('--from-file=')) {
        hasFilterFile = true;
        out.push(tok);
        continue;
      }
      if (tok.startsWith('-')) {
        out.push(tok);
        continue;
      }
    }
    if (!skippedFilter && !hasFilterFile && !tok.includes('<')) {
      skippedFilter = true;
      continue;
    }
    out.push(tok);
  }
  return out;
}

/** Strips `-m`/`--message` commit-message values from `git commit` tokens so message prose is not treated as paths. */
export function filterGitCommitMessageTokens(tokens: readonly string[]): readonly string[] {
  const out: string[] = [];
  let dropNext = false;
  let afterDoubleDash = false;
  for (const tok of tokens) {
    if (dropNext) {
      dropNext = false;
      continue;
    }
    if (!afterDoubleDash && tok === '--') {
      afterDoubleDash = true;
      out.push(tok);
      continue;
    }
    if (!afterDoubleDash) {
      if (tok === '-m' || tok === '--message') {
        dropNext = true;
        continue;
      }
      if (tok.startsWith('--message=') || (tok.startsWith('-m') && tok.length > 2)) {
        continue;
      }
    }
    out.push(tok);
  }
  return out;
}
