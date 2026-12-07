/**
 * Pure pre-tool hook validator enforcing Canon's read-only spec lock and
 * `--no-verify` protection (Claude Code & generic agent `PreToolUse` JSON).
 */

export interface PreToolHookOptions {
  readonly specsDir?: string;
  readonly workspaceRoot?: string;
  readonly specUnlocked?: boolean;
  readonly decisionUnlock?: string;
  readonly maxHookOutputLines?: number;
}

export interface PreToolHookResult {
  readonly allow: boolean;
  readonly code?: 'SPEC_LOCKED' | 'NO_VERIFY_BLOCKED' | 'INVALID_HOOK_INPUT';
  readonly targetPath?: string;
  readonly reason?: string;
}

const EDIT_TOOLS = new Set([
  'edit',
  'write',
  'write_file',
  'multiedit',
  'notebookedit',
  'write_to_file',
  'replace_file_content',
  'multi_replace_file_content',
  'edit_file',
  'create_file',
  'replace',
  'apply_patch',
  'patch_file',
  'create_or_update_file',
]);

const PATH_INPUT_KEYS = new Set([
  'file_path',
  'filepath',
  'path',
  'target_file',
  'targetfile',
  'notebook_path',
  'notebookpath',
  'absolutepath',
  'absolute_path',
  'file',
  'filename',
  'destination',
  'dest',
]);

const SHELL_INTERPRETERS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh']);
const MAX_SHELL_UNWRAP_DEPTH = 6;

const BASH_TOOLS = new Set([
  'bash',
  'sh',
  'shell',
  'run_command',
  'run_shell_command',
  'shell_command',
  'terminal',
  'execute_command',
]);

function normalizePosix(p: string): string {
  const cleaned = p
    .trim()
    .replace(/^['"]|['"]$/g, '')
    .replace(/\\/g, '/')
    .replace(/\/+/g, '/');
  if (cleaned.length === 0) return '';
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

  let cleanDir = normalizePosix(specsDir).toLowerCase().replace(/\/$/, '');
  if (rootNorm !== undefined && isAbsolutePosixOrDrive(cleanDir)) {
    if (cleanDir === rootNorm) {
      cleanDir = '.';
    } else if (cleanDir.startsWith(`${rootNorm}/`)) {
      cleanDir = cleanDir.slice(rootNorm.length + 1);
    }
  }

  if (lower === 'canon.toml') return true;
  if (lower.endsWith('.canon') || lower.endsWith('.known.json')) return true;
  if (cleanDir.length > 0 && cleanDir !== '.') {
    if (lower === cleanDir || lower.startsWith(`${cleanDir}/`)) {
      return true;
    }
  }
  return false;
}

function tokenizeSegment(seg: string): string[] {
  const tokens: string[] = [];
  let cur = '';
  let inToken = false;
  let inSingle = false;
  let inDouble = false;
  let escape = false;
  for (let i = 0; i < seg.length; i++) {
    const ch = seg[i]!;
    if (escape) {
      cur += ch;
      inToken = true;
      escape = false;
      continue;
    }
    if (!inSingle && ch === '\\') {
      escape = true;
      inToken = true;
      continue;
    }
    if (!inDouble && ch === "'") {
      inSingle = !inSingle;
      inToken = true;
      continue;
    }
    if (!inSingle && ch === '"') {
      inDouble = !inDouble;
      inToken = true;
      continue;
    }
    if (!inSingle && !inDouble && /\s/.test(ch)) {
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

function isNoVerifyFlag(tok: string): boolean {
  if (/^--no-ver(?:i(?:f(?:y)?)?)?$/.test(tok)) return true;
  return false;
}

function parseGitCommandTokens(tokens: readonly string[]): {
  readonly hasHooksPathOverride: boolean;
  readonly subcmd: string | undefined;
  readonly subArgs: readonly string[];
} {
  let hasHooksPathOverride = false;
  let i = 0;
  while (i < tokens.length) {
    const t = tokens[i]!;
    if (t === '-c') {
      const next = tokens[i + 1] ?? '';
      if (/^core\.hookspath=/i.test(next)) hasHooksPathOverride = true;
      i += 2;
      continue;
    }
    if (t.startsWith('-c') && t.length > 2) {
      if (/^core\.hookspath=/i.test(t.slice(2))) hasHooksPathOverride = true;
      i += 1;
      continue;
    }
    if (
      t === '-C' ||
      t === '--git-dir' ||
      t === '--work-tree' ||
      t === '--namespace' ||
      t === '--config-env'
    ) {
      if (t === '--config-env') {
        const next = tokens[i + 1] ?? '';
        if (/core\.hookspath/i.test(next)) hasHooksPathOverride = true;
      }
      i += 2;
      continue;
    }
    if (
      t.startsWith('--git-dir=') ||
      t.startsWith('--work-tree=') ||
      t.startsWith('--namespace=') ||
      t.startsWith('--config-env=') ||
      t.startsWith('-')
    ) {
      if (t.startsWith('--config-env=') && /core\.hookspath/i.test(t)) {
        hasHooksPathOverride = true;
      }
      i += 1;
      continue;
    }
    return { hasHooksPathOverride, subcmd: t, subArgs: tokens.slice(i + 1) };
  }
  return { hasHooksPathOverride, subcmd: undefined, subArgs: [] };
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
    /^HUSKY=0$/.test(tok) ||
    /^GIT_CONFIG_PARAMETERS=.*core\.hookspath/i.test(tok) ||
    /^GIT_CONFIG_KEY_\d+=core\.hookspath$/i.test(tok)
  );
}

interface UnwrappedShellSegment {
  readonly cmd: string | undefined;
  readonly baseCmd: string | undefined;
  readonly args: readonly string[];
  readonly hasHuskyOrConfigHooksBypass: boolean;
  readonly inlineScripts: readonly string[];
}

function unwrapShellSegment(seg: string): UnwrappedShellSegment {
  const trimmedSeg = seg.trimStart();
  const hasSubshellPrefix = trimmedSeg.startsWith('(') || trimmedSeg.startsWith('{');
  const tokens = tokenizeSegment(seg);

  if (hasSubshellPrefix && tokens.length > 0) {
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
      if (isBypassEnvAssignment(stripped)) {
        hasHuskyOrConfigHooksBypass = true;
      }
      idx++;
      continue;
    }

    if (base === 'export') {
      idx++;
      while (idx < tokens.length && /^-[A-Za-z]+$/.test(tokens[idx]!)) idx++;
      continue;
    }

    if (base === 'command' || base === 'nohup' || base === 'time') {
      idx++;
      while (idx < tokens.length && (tokens[idx] === '--' || /^-[pvV]+$/.test(tokens[idx]!))) {
        const flag = tokens[idx]!;
        idx++;
        if (flag === '--') break;
      }
      continue;
    }

    if (base === 'exec') {
      idx++;
      while (idx < tokens.length) {
        const flag = tokens[idx]!;
        if (flag === '--') {
          idx++;
          break;
        }
        if (flag === '-a') {
          idx += 2;
          continue;
        }
        if (/^-[cl]+$/.test(flag)) {
          idx++;
          continue;
        }
        break;
      }
      continue;
    }

    if (base === 'env') {
      idx++;
      while (idx < tokens.length) {
        const flag = tokens[idx]!;
        if (flag === '--') {
          idx++;
          break;
        }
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
        if (flag === '-u' || flag === '-C' || flag === '--unset' || flag === '--chdir') {
          idx += 2;
          continue;
        }
        if (flag.startsWith('-')) {
          idx++;
          continue;
        }
        break;
      }
      continue;
    }

    if (base === 'sudo') {
      idx++;
      while (idx < tokens.length) {
        const flag = tokens[idx]!;
        if (flag === '--') {
          idx++;
          break;
        }
        if (
          flag === '-u' ||
          flag === '-g' ||
          flag === '-C' ||
          flag === '-D' ||
          flag === '-h' ||
          flag === '-p' ||
          flag === '-r' ||
          flag === '-t' ||
          flag === '-U' ||
          flag === '--user' ||
          flag === '--group' ||
          flag === '--chdir'
        ) {
          idx += 2;
          continue;
        }
        if (flag.startsWith('-')) {
          idx++;
          continue;
        }
        break;
      }
      continue;
    }

    break;
  }

  const cmd = tokens[idx];
  if (cmd === undefined) {
    return {
      cmd: undefined,
      baseCmd: undefined,
      args: [],
      hasHuskyOrConfigHooksBypass,
      inlineScripts,
    };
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

  return {
    cmd,
    baseCmd,
    args,
    hasHuskyOrConfigHooksBypass,
    inlineScripts,
  };
}

function hasGitNoVerifyBypass(command: string, depth = 0): boolean {
  if (depth > MAX_SHELL_UNWRAP_DEPTH) return false;
  for (const seg of splitShellSegments(command)) {
    const unwrapped = unwrapShellSegment(seg);
    if (unwrapped.hasHuskyOrConfigHooksBypass) return true;

    for (const script of unwrapped.inlineScripts) {
      if (hasGitNoVerifyBypass(script, depth + 1)) return true;
    }

    const baseCmd = unwrapped.baseCmd;
    if (baseCmd === undefined) continue;

    if (
      /^(?:node|bun|python(?:\d+(?:\.\d+)*)?|perl|ruby)$/.test(baseCmd) &&
      unwrapped.args.some((a) => /^-[A-Za-z]*[ecE]$/.test(a))
    ) {
      const body = unwrapped.args.join(' ');
      if (
        /\bgit\b[\s\S]{0,120}(?:--no-ver(?:i(?:f(?:y)?)?)?|core\.hookspath|\bcommit\b[\s\S]{0,80}(?:['"]-n['"]|\s-n\b))/i.test(
          body,
        ) ||
        /\bHUSKY['"]?\s*[:=]\s*['"]?0\b/.test(body)
      ) {
        return true;
      }
    }

    if (baseCmd !== 'git') continue;

    const gitParsed = parseGitCommandTokens(unwrapped.args);
    if (gitParsed.hasHooksPathOverride) return true;
    if (gitParsed.subcmd === 'push') {
      if (gitParsed.subArgs.some((a) => isNoVerifyFlag(a))) return true;
    } else if (gitParsed.subcmd === 'commit') {
      for (const a of gitParsed.subArgs) {
        if (a === '--') break;
        if (isNoVerifyFlag(a) || /^-[A-Za-z]*n[A-Za-z]*$/.test(a)) return true;
      }
    }
  }
  return false;
}

function splitShellSegments(command: string): string[] {
  const segments: string[] = [];
  let cur = '';
  let inSingle = false;
  let inDouble = false;
  let escape = false;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    if (escape) {
      cur += ch;
      escape = false;
      continue;
    }
    if (!inSingle && ch === '\\') {
      cur += ch;
      escape = true;
      continue;
    }
    if (!inDouble && ch === "'") {
      inSingle = !inSingle;
      cur += ch;
      continue;
    }
    if (!inSingle && ch === '"') {
      inDouble = !inDouble;
      cur += ch;
      continue;
    }
    if (!inSingle && !inDouble) {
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
        if (command[i + 1] === '>') {
          cur += ch;
          continue;
        }
        if (cur.endsWith('>')) {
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

function stripRedirectionsAndCheck(
  seg: string,
  specsDir: string,
  workspaceRoot?: string,
): {
  readonly blockedTarget: string | null;
  readonly cleaned: string;
} {
  let blockedTarget: string | null = null;
  let out = '';
  let inSingle = false;
  let inDouble = false;
  let escape = false;
  for (let i = 0; i < seg.length; i++) {
    const ch = seg[i]!;
    if (escape) {
      out += ch;
      escape = false;
      continue;
    }
    if (!inSingle && ch === '\\') {
      out += ch;
      escape = true;
      continue;
    }
    if (!inDouble && ch === "'") {
      inSingle = !inSingle;
      out += ch;
      continue;
    }
    if (!inSingle && ch === '"') {
      inDouble = !inDouble;
      out += ch;
      continue;
    }
    const isFdRedir =
      (i === 0 || /[\s|;&<>()]/.test(seg[i - 1]!)) &&
      (ch === '&' || /\d/.test(ch)) &&
      seg[i + 1] === '>';
    if (!inSingle && !inDouble && (ch === '>' || isFdRedir)) {
      let j = i;
      if (isFdRedir) j++;
      if (seg[j] === '>') j++;
      if (seg[j] === '>' || seg[j] === '|' || seg[j] === '&') j++;
      while (j < seg.length && (seg[j] === ' ' || seg[j] === '\t')) j++;

      let target = '';
      let wordInSingle = false;
      let wordInDouble = false;
      let wordEscape = false;
      while (j < seg.length) {
        const c = seg[j]!;
        if (wordEscape) {
          target += c;
          wordEscape = false;
          j++;
          continue;
        }
        if (wordInSingle) {
          if (c === "'") wordInSingle = false;
          else target += c;
          j++;
          continue;
        }
        if (wordInDouble) {
          if (c === '\\') {
            const next = seg[j + 1];
            if (next === '"' || next === '\\' || next === '$' || next === '`') {
              wordEscape = true;
            } else {
              target += c;
            }
          } else if (c === '"') {
            wordInDouble = false;
          } else {
            target += c;
          }
          j++;
          continue;
        }
        if (c === '\\') {
          wordEscape = true;
          j++;
          continue;
        }
        if (c === "'") {
          wordInSingle = true;
          j++;
          continue;
        }
        if (c === '"') {
          wordInDouble = true;
          j++;
          continue;
        }
        if (/[\s|;&<>()]/.test(c)) break;
        target += c;
        j++;
      }

      if (
        blockedTarget === null &&
        target.length > 0 &&
        isProtectedSpecPath(target, specsDir, workspaceRoot)
      ) {
        blockedTarget = target;
      }
      i = j - 1;
      out += ' ';
      continue;
    }
    out += ch;
  }
  return { blockedTarget, cleaned: out };
}

function extractTargetDirectory(args: readonly string[]): string | undefined {
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === '-t' || a === '--target-directory') {
      return args[i + 1];
    }
    if (a.startsWith('--target-directory=')) {
      return a.slice('--target-directory='.length);
    }
    if (a.startsWith('-t') && a.length > 2) {
      return a.slice(2);
    }
  }
  return undefined;
}

function collectNonFlagArgs(args: readonly string[]): string[] {
  const out: string[] = [];
  let afterDoubleDash = false;
  for (const a of args) {
    if (!afterDoubleDash && a === '--') {
      afterDoubleDash = true;
      continue;
    }
    if (afterDoubleDash || !a.startsWith('-')) {
      out.push(a);
    }
  }
  return out;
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

  let cleanDir = normalizePosix(specsDir).toLowerCase().replace(/\/$/, '');
  if (rootNorm !== undefined && isAbsolutePosixOrDrive(cleanDir)) {
    if (cleanDir === rootNorm) cleanDir = '.';
    else if (cleanDir.startsWith(`${rootNorm}/`)) cleanDir = cleanDir.slice(rootNorm.length + 1);
  }
  return cleanDir.length > 0 && cleanDir !== '.' && cleanDir.startsWith(`${norm}/`);
}

function findBashProtectedWriteTarget(
  command: string,
  specsDir: string,
  workspaceRoot?: string,
  depth = 0,
): string | null {
  if (depth > MAX_SHELL_UNWRAP_DEPTH) return null;
  for (const seg of splitShellSegments(command)) {
    const { blockedTarget, cleaned } = stripRedirectionsAndCheck(seg, specsDir, workspaceRoot);
    if (blockedTarget !== null) return blockedTarget;

    const unwrapped = unwrapShellSegment(cleaned);
    for (const script of unwrapped.inlineScripts) {
      const nestedHit = findBashProtectedWriteTarget(script, specsDir, workspaceRoot, depth + 1);
      if (nestedHit !== null) return nestedHit;
    }

    const verb = unwrapped.baseCmd;
    if (verb === undefined) continue;
    const args = unwrapped.args;
    const nonFlagArgs = collectNonFlagArgs(args);

    if (verb === 'cp') {
      const dest =
        extractTargetDirectory(args) ??
        (nonFlagArgs.length >= 2 ? nonFlagArgs[nonFlagArgs.length - 1] : undefined);
      if (dest !== undefined && isProtectedSpecPath(dest, specsDir, workspaceRoot)) return dest;
      continue;
    }

    if (verb === 'dd') {
      for (const a of args) {
        if (a.startsWith('of=')) {
          const dest = a.slice(3);
          if (isProtectedSpecPath(dest, specsDir, workspaceRoot)) return dest;
        }
      }
      continue;
    }

    if (verb === 'find' && args.includes('-delete')) {
      const findPaths: string[] = [];
      let i = 0;
      while (i < args.length) {
        const a = args[i]!;
        if (a === '-H' || a === '-L' || a === '-P' || a.startsWith('-O')) {
          i++;
          continue;
        }
        if (a === '-D') {
          i += 2;
          continue;
        }
        break;
      }
      while (i < args.length) {
        const a = args[i]!;
        if (a === '(' || a === '!' || a.startsWith('-')) break;
        findPaths.push(a);
        i++;
      }
      const candidates = findPaths.length > 0 ? findPaths : ['.'];
      for (const p of candidates) {
        if (isFindPathTargetingProtected(p, specsDir, workspaceRoot)) return p;
      }
      continue;
    }

    const scriptBody = args.join(' ');
    const isJsInlineWrite =
      (verb === 'node' || verb === 'bun') &&
      /(?:\bBun\.write\b|\b(?:fs\.(?:promises\.)?)?(?:writeFile|writeFileSync|rm|rmSync|unlink|unlinkSync|rename|renameSync|copyFile|copyFileSync|appendFile|appendFileSync|truncate|truncateSync|createWriteStream|rmdir|rmdirSync)\b)/.test(
        scriptBody,
      );
    const isPyInlineWrite =
      /^python(?:\d+(?:\.\d+)*)?$/.test(verb) &&
      /(?:write_text|write_bytes|shutil\.|os\.(?:remove|unlink|rename|replace)|(?:Path\s*\([\s\S]*(?:write_text|write_bytes|unlink|rename|replace|touch|chmod|rmdir|\bopen\s*\())|(?:open\s*\([^,)]*,\s*['"][^'"]*[wa+]|open\s*\([^)]*mode\s*=\s*['"][^'"]*[wa+])|(?:open\s*\([\s\S]*\b(?:write|writelines|truncate)\b))/.test(
        scriptBody,
      );
    const isRubyInlineWrite =
      verb === 'ruby' &&
      /(?:\bFileUtils\.|\b(?:File|IO)\.(?:write|binwrite|delete|unlink|rename|truncate|chmod|copy_stream)\b|\bFile\.open\s*\([^,)]*,\s*['"][^'"]*[wa+])/.test(
        scriptBody,
      );
    const isPerlInlineWrite =
      verb === 'perl' &&
      args.some((a) => a === '-e' || a === '-E' || /^-[A-Za-z]*[eE]/.test(a)) &&
      /(?:\bunlink\b|\brename\b|\btruncate\b|\bchmod\b|\bsysopen\b|\bspew\b|\bFile::Copy\b|\bopen\s*\([^)]*(?:>|>>|\+>|\+<))/.test(
        scriptBody,
      );

    if (isJsInlineWrite || isPyInlineWrite || isRubyInlineWrite || isPerlInlineWrite) {
      const subRe = /['"]([^'"]+)['"]|([^\s()'"`,;]+)/g;
      let m: RegExpExecArray | null;
      while ((m = subRe.exec(scriptBody)) !== null) {
        const rawCand = m[1] ?? m[2] ?? '';
        const cand = isPerlInlineWrite ? rawCand.replace(/^[<>+]+/, '') : rawCand;
        if (cand.length > 0 && isProtectedSpecPath(cand, specsDir, workspaceRoot)) return cand;
      }
      continue;
    }

    if (verb === 'git') {
      const gitParsed = parseGitCommandTokens(args);
      if (
        gitParsed.subcmd !== undefined &&
        /^(?:checkout|restore|rm|mv|reset|clean|apply)$/.test(gitParsed.subcmd)
      ) {
        for (const a of gitParsed.subArgs) {
          if (!a.startsWith('-') && isProtectedSpecPath(a, specsDir, workspaceRoot)) return a;
        }
      }
      continue;
    }

    if (verb === 'mv' || verb === 'ln' || verb === 'install') {
      const targetDir = extractTargetDirectory(args);
      if (targetDir !== undefined && isProtectedSpecPath(targetDir, specsDir, workspaceRoot)) {
        return targetDir;
      }
    }

    const isFileMutator =
      verb === 'mv' ||
      verb === 'rm' ||
      verb === 'truncate' ||
      verb === 'touch' ||
      verb === 'chmod' ||
      verb === 'chown' ||
      verb === 'tee' ||
      verb === 'ln' ||
      verb === 'install' ||
      ((verb === 'sed' || verb === 'perl') &&
        args.some((a) => a === '--in-place' || a.startsWith('--in-place=') || /^-[A-Za-z]*i/.test(a)));

    if (isFileMutator) {
      for (const a of nonFlagArgs) {
        if (isProtectedSpecPath(a, specsDir, workspaceRoot)) return a;
      }
    }
  }
  return null;
}

function collectToolInputPaths(input: Record<string, unknown>): string[] {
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

function shellQuoteArg(arg: string): string {
  if (arg.length === 0) return "''";
  if (/[^A-Za-z0-9_@%+=:,./-]/.test(arg)) {
    return `'${arg.replace(/'/g, "'\\''")}'`;
  }
  return arg;
}

export function evaluatePreToolHook(
  rawInput: string,
  options?: PreToolHookOptions,
): PreToolHookResult {
  const specsDir = options?.specsDir ?? 'specs';
  const workspaceRoot = options?.workspaceRoot;
  const unlocked =
    options?.specUnlocked === true ||
    (options?.decisionUnlock !== undefined && options.decisionUnlock.trim().length > 0);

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
  const toolNameRaw =
    typeof obj.tool_name === 'string'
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
    obj.tool_input !== null && typeof obj.tool_input === 'object' && !Array.isArray(obj.tool_input)
      ? (obj.tool_input as Record<string, unknown>)
      : obj.input !== null && typeof obj.input === 'object' && !Array.isArray(obj.input)
        ? (obj.input as Record<string, unknown>)
        : {};

  if (EDIT_TOOLS.has(toolLower)) {
    const paths = collectToolInputPaths(inputObj);
    for (const p of paths) {
      if (isProtectedSpecPath(p, specsDir, workspaceRoot) && !unlocked) {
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
    if (!unlocked) {
      const protectedHit = findBashProtectedWriteTarget(command, specsDir, workspaceRoot);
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
