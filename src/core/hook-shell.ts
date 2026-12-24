/**
 * Pure quote-aware shell command splitter, redirection scanner, and wrapper
 * unwrapper for pre-tool hook analysis (zero `node:` / `bun:` imports).
 */

const SHELL_INTERPRETERS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh']);
export const MAX_SHELL_UNWRAP_DEPTH = 6;

const ENV_VALUE_FLAGS = new Set(['-u', '-C', '--unset', '--chdir']);
const SUDO_VALUE_FLAGS = new Set(['-u', '-g', '-C', '-D', '-h', '-p', '-r', '-t', '-U', '--user', '--group', '--chdir']);

export interface UnwrappedShellSegment {
  readonly cmd: string | undefined;
  readonly baseCmd: string | undefined;
  readonly args: readonly string[];
  readonly hasHuskyOrConfigHooksBypass: boolean;
  readonly inlineScripts: readonly string[];
}

interface QuoteState {
  quote: "'" | '"' | null;
  escape: boolean;
}

function advanceShellQuote(ch: string, st: QuoteState): boolean {
  if (st.escape) {
    st.escape = false;
    return true;
  }
  if (st.quote !== "'" && ch === '\\') {
    st.escape = true;
    return true;
  }
  if (st.quote !== '"' && ch === "'") {
    st.quote = st.quote === "'" ? null : "'";
    return true;
  }
  if (st.quote !== "'" && ch === '"') {
    st.quote = st.quote === '"' ? null : '"';
    return true;
  }
  return false;
}

/** Tokenize a single shell command segment respecting quotes and backslash escapes. */
function tokenizeSegment(seg: string): string[] {
  const tokens: string[] = [];
  let cur = '';
  let inToken = false;
  const st: QuoteState = { quote: null, escape: false };
  for (let i = 0; i < seg.length; i++) {
    const ch = seg[i]!;
    const wasEscaped = st.escape;
    if (advanceShellQuote(ch, st)) {
      if (wasEscaped) cur += ch;
      inToken = true;
      continue;
    }
    if (st.quote === null && /\s/.test(ch)) {
      if (inToken) {
        tokens.push(cur);
        cur = '';
        inToken = false;
      }
      continue;
    }
    cur += ch;
    inToken = true;
  }
  if (inToken) tokens.push(cur);
  return tokens;
}

/** Split a shell command line into top-level segments across `;`, `\n`, `|`, `||`, `&`, `&&`. */
export function splitShellSegments(command: string): string[] {
  const segments: string[] = [];
  let cur = '';
  const st: QuoteState = { quote: null, escape: false };
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    if (advanceShellQuote(ch, st)) {
      cur += ch;
      continue;
    }
    if (st.quote === null) {
      if (ch === ';' || ch === '\n' || ch === '|') {
        if (ch === '|' && cur.endsWith('>')) {
          cur += ch;
          continue;
        }
        segments.push(cur);
        if (ch === '|' && command[i + 1] === '|') i++;
        cur = '';
        continue;
      }
      if (ch === '&') {
        if (command[i + 1] === '>' || cur.endsWith('>')) {
          cur += ch;
          continue;
        }
        segments.push(cur);
        if (command[i + 1] === '&') i++;
        cur = '';
        continue;
      }
    }
    cur += ch;
  }
  if (cur.trim().length > 0) segments.push(cur);
  return segments;
}

function readRedirectionTarget(seg: string, startIdx: number): { target: string; nextIdx: number } {
  let j = startIdx;
  while (j < seg.length && (seg[j] === ' ' || seg[j] === '\t')) j++;
  let target = '';
  let quote: "'" | '"' | null = null;
  let escape = false;
  for (; j < seg.length; j++) {
    const c = seg[j]!;
    if (escape) {
      target += c;
      escape = false;
    } else if (quote === "'") {
      if (c === "'") quote = null;
      else target += c;
    } else if (quote === '"') {
      if (c === '\\' && (seg[j + 1] === '"' || seg[j + 1] === '\\' || seg[j + 1] === '$' || seg[j + 1] === '`')) {
        escape = true;
      } else if (c === '"') {
        quote = null;
      } else {
        target += c;
      }
    } else if (c === '\\') {
      escape = true;
    } else if (c === "'" || c === '"') {
      quote = c;
    } else if (/[\s|;&<>()]/.test(c)) {
      break;
    } else {
      target += c;
    }
  }
  return { target, nextIdx: j };
}

/**
 * Strip output redirections (`>`, `>>`, `>|`, `2>`, `&>`, etc.) from a shell
 * segment and report the first target matching `isProtected`.
 */
export function stripRedirectionsAndCheck(
  seg: string,
  isProtected: (target: string) => boolean,
): { readonly blockedTarget: string | null; readonly cleaned: string } {
  let blockedTarget: string | null = null;
  let out = '';
  const st: QuoteState = { quote: null, escape: false };
  for (let i = 0; i < seg.length; i++) {
    const ch = seg[i]!;
    if (advanceShellQuote(ch, st)) {
      out += ch;
      continue;
    }
    const isFdRedir = (i === 0 || /[\s|;&<>()]/.test(seg[i - 1]!)) && (ch === '&' || /\d/.test(ch)) && seg[i + 1] === '>';
    if (st.quote === null && (ch === '>' || isFdRedir)) {
      let j = i;
      if (isFdRedir) j++;
      if (seg[j] === '>') j++;
      const isAmpRedir = seg[j] === '&';
      if (seg[j] === '>' || seg[j] === '|' || isAmpRedir) j++;
      const { target, nextIdx } = readRedirectionTarget(seg, j);
      const isFdDup = isAmpRedir && /^(?:\d+|-)$/.test(target);
      if (blockedTarget === null && !isFdDup && target.length > 0 && isProtected(target)) {
        blockedTarget = target;
      }
      i = nextIdx - 1;
      out += ' ';
      continue;
    }
    out += ch;
  }
  return { blockedTarget, cleaned: out };
}

function countChar(s: string, target: string): number {
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    if (s[i] === target) n++;
  }
  return n;
}

function isBypassEnvAssignment(tok: string): boolean {
  return (
    /^HUSKY=0$/.test(tok) || /^GIT_CONFIG_PARAMETERS=.*core\.hookspath/i.test(tok) || /^GIT_CONFIG_KEY_\d+=core\.hookspath$/i.test(tok)
  );
}

function skipWrapperValueFlags(
  tokens: readonly string[],
  startIdx: number,
  valueFlags: ReadonlySet<string>,
  inlineScripts?: string[],
): number {
  let idx = startIdx;
  while (idx < tokens.length) {
    const flag = tokens[idx]!;
    if (flag === '--') return idx + 1;
    if (inlineScripts !== undefined) {
      if (flag === '-S' || flag === '--split-string') {
        const script = tokens[idx + 1];
        if (script !== undefined) inlineScripts.push(script);
        idx += 2;
        continue;
      }
      if (flag.startsWith('--split-string=')) {
        inlineScripts.push(flag.slice('--split-string='.length));
        idx++;
        continue;
      }
    }
    if (valueFlags.has(flag)) {
      idx += 2;
      continue;
    }
    if (flag.startsWith('-')) {
      idx++;
      continue;
    }
    break;
  }
  return idx;
}

function trimTrailingSubshellClose(tokens: string[]): void {
  if (tokens.length === 0) return;
  let last = tokens[tokens.length - 1]!;
  while (last.length > 0) {
    if (last.endsWith(')') && countChar(last, ')') > countChar(last, '(')) {
      last = last.slice(0, -1);
    } else if (last.endsWith('}') && countChar(last, '}') > countChar(last, '{')) {
      last = last.slice(0, -1);
    } else {
      break;
    }
  }
  if (last.length === 0) tokens.pop();
  else tokens[tokens.length - 1] = last;
}

/**
 * Unwrap subshell prefixes, env assignments, and command wrappers (`env`,
 * `sudo`, `command`, `nohup`, `time`, `exec`, `export`) to expose the inner command.
 */
export function unwrapShellSegment(seg: string): UnwrappedShellSegment {
  const trimmedSeg = seg.trimStart();
  const tokens = tokenizeSegment(seg);
  if (trimmedSeg.startsWith('(') || trimmedSeg.startsWith('{')) {
    trimTrailingSubshellClose(tokens);
  }

  let idx = 0;
  let hasHuskyOrConfigHooksBypass = false;
  const inlineScripts: string[] = [];

  while (idx < tokens.length) {
    const stripped = tokens[idx]!.replace(/^[({]+/, '');
    if (stripped.length === 0) {
      idx++;
      continue;
    }
    tokens[idx] = stripped;
    const base = stripped.split('/').pop() ?? stripped;

    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(stripped)) {
      if (isBypassEnvAssignment(stripped)) hasHuskyOrConfigHooksBypass = true;
      idx++;
    } else if (base === 'export') {
      idx++;
      while (idx < tokens.length && /^-[A-Za-z]+$/.test(tokens[idx]!)) idx++;
    } else if (base === 'command' || base === 'nohup' || base === 'time') {
      idx++;
      while (idx < tokens.length && (tokens[idx] === '--' || /^-[pvV]+$/.test(tokens[idx]!))) {
        const flag = tokens[idx++]!;
        if (flag === '--') break;
      }
    } else if (base === 'exec') {
      idx++;
      while (idx < tokens.length) {
        const flag = tokens[idx]!;
        if (flag === '--') {
          idx++;
          break;
        }
        if (flag === '-a') idx += 2;
        else if (/^-[cl]+$/.test(flag)) idx++;
        else break;
      }
    } else if (base === 'env') {
      idx = skipWrapperValueFlags(tokens, idx + 1, ENV_VALUE_FLAGS, inlineScripts);
    } else if (base === 'sudo') {
      idx = skipWrapperValueFlags(tokens, idx + 1, SUDO_VALUE_FLAGS);
    } else {
      break;
    }
  }

  const cmd = tokens[idx];
  if (cmd === undefined) {
    return { cmd: undefined, baseCmd: undefined, args: [], hasHuskyOrConfigHooksBypass, inlineScripts };
  }
  const baseCmd = cmd.split('/').pop() ?? cmd;
  const args = tokens.slice(idx + 1);

  if (SHELL_INTERPRETERS.has(baseCmd)) {
    for (let i = 0; i < args.length; i++) {
      const a = args[i]!;
      if (a === '--') break;
      if (a === '-c' || /^-[A-Za-z]*c[A-Za-z]*$/.test(a)) {
        let nextIdx = i + 1;
        if (args[nextIdx] === '--') nextIdx++;
        const script = args[nextIdx];
        if (script !== undefined) inlineScripts.push(script);
        break;
      }
    }
  }

  return { cmd, baseCmd, args, hasHuskyOrConfigHooksBypass, inlineScripts };
}

/** POSIX single-quote escape an argument when reconstructing a command string. */
export function shellQuoteArg(arg: string): string {
  if (arg.length === 0) return "''";
  if (/[^A-Za-z0-9_@%+=:,./-]/.test(arg)) {
    return `'${arg.replace(/'/g, "'\\''")}'`;
  }
  return arg;
}
