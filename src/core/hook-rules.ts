/**
 * Declarative tool/verb sets and adversarial shell/git inspection rules for
 * Canon's pre-tool hook validator (zero `node:` / `bun:` imports).
 */
import { inspectInlineWriteCalls } from './hook-inline.ts';

import { extractShellHeredocs, hasInlineRuntimeNoVerify, INLINE_RUNTIME_RE, SHELL_INTERPRETERS } from './hook-heredoc.ts';
import { MAX_SHELL_UNWRAP_DEPTH, splitShellSegments, stripRedirectionsAndCheck, unwrapShellSegment } from './hook-shell.ts';

export const EDIT_TOOLS = new Set([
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

export const PATH_INPUT_KEYS = new Set([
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

export const BASH_TOOLS = new Set([
  'bash',
  'sh',
  'shell',
  'run_command',
  'run_shell_command',
  'shell_command',
  'terminal',
  'execute_command',
]);

const FILE_MUTATOR_VERBS = new Set(['mv', 'rm', 'truncate', 'touch', 'chmod', 'chown', 'tee', 'ln', 'install']);

export interface ProtectedTargetCheckers {
  readonly isProtected: (target: string) => boolean;
  readonly isFindTargetProtected: (rawPath: string) => boolean;
  readonly ratchetFile?: string;
}

function isNoVerifyFlag(tok: string): boolean {
  return /^--no-ver(?:i(?:f(?:y)?)?)?$/.test(tok);
}

/** Parse leading git global options before the subcommand and detect `core.hookspath` overrides. */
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
    if (t === '-C' || t === '--git-dir' || t === '--work-tree' || t === '--namespace' || t === '--config-env') {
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

/** Detect attempts to bypass git commit/push hooks (`--no-verify`, `-n`, `HUSKY=0`, `core.hookspath`). */
export function hasGitNoVerifyBypass(command: string, depth = 0): boolean {
  if (depth > MAX_SHELL_UNWRAP_DEPTH) return false;
  const { stripped, bodies } = extractShellHeredocs(command);
  for (const seg of splitShellSegments(stripped)) {
    const unwrapped = unwrapShellSegment(seg);
    if (unwrapped.hasHuskyOrConfigHooksBypass) return true;

    for (const script of unwrapped.inlineScripts) {
      if (hasGitNoVerifyBypass(script, depth + 1)) return true;
    }

    const baseCmd = unwrapped.baseCmd;
    if (baseCmd === undefined) continue;

    if (bodies.length > 0 && SHELL_INTERPRETERS.has(baseCmd) && bodies.some(b => hasGitNoVerifyBypass(b, depth + 1))) {
      return true;
    }

    if (INLINE_RUNTIME_RE.test(baseCmd)) {
      if (unwrapped.args.some(a => /^-[A-Za-z]*[ecE]$/.test(a)) && hasInlineRuntimeNoVerify(unwrapped.args.join(' '))) {
        return true;
      }
      if (bodies.length > 0 && bodies.some(b => hasInlineRuntimeNoVerify(b))) return true;
    }

    if (baseCmd !== 'git') continue;

    const gitParsed = parseGitCommandTokens(unwrapped.args);
    if (gitParsed.hasHooksPathOverride) return true;
    if (gitParsed.subcmd === 'push') {
      if (gitParsed.subArgs.some(a => isNoVerifyFlag(a))) return true;
    } else if (gitParsed.subcmd === 'commit') {
      for (const a of gitParsed.subArgs) {
        if (a === '--') break;
        if (isNoVerifyFlag(a) || /^-[A-Za-z]*n[A-Za-z]*$/.test(a)) return true;
      }
    }
  }
  return false;
}

/** Extract `-t` / `--target-directory` argument from coreutils-style command args. */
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

function collectFindSearchPaths(args: readonly string[]): string[] {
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
  return findPaths.length > 0 ? findPaths : ['.'];
}

function findInlineRuntimeProtectedTarget(
  verb: string,
  args: readonly string[],
  isProtected: (target: string) => boolean,
  hasHeredocBody = false,
): string | null {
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
    (hasHeredocBody || args.some(a => a === '-e' || a === '-E' || /^-[A-Za-z]*[eE]/.test(a))) &&
    /(?:\bunlink\b|\brename\b|\btruncate\b|\bchmod\b|\bsysopen\b|\bspew\b|\bFile::Copy\b|\bopen\s*\([^)]*(?:>|>>|\+>|\+<))/.test(
      scriptBody,
    );

  if (!isJsInlineWrite && !isPyInlineWrite && !isRubyInlineWrite && !isPerlInlineWrite) {
    return null;
  }
  if (isJsInlineWrite) {
    const verdict = inspectInlineWriteCalls('js', scriptBody, isProtected);
    if (verdict === 'safe') return null;
    if (verdict !== 'dynamic') return verdict.blocked;
  }
  if (isPyInlineWrite) {
    const verdict = inspectInlineWriteCalls('py', scriptBody, isProtected);
    if (verdict === 'safe') return null;
    if (verdict !== 'dynamic') return verdict.blocked;
  }
  const subRe = /['"]([^'"]+)['"]|([^\s()'"`,;]+)/g;
  let m: RegExpExecArray | null;
  while ((m = subRe.exec(scriptBody)) !== null) {
    const rawCand = m[1] ?? m[2] ?? '';
    const cand = isPerlInlineWrite ? rawCand.replace(/^[<>+]+/, '') : rawCand;
    if (cand.length > 0 && isProtected(cand)) return cand;
  }
  return null;
}

/** Inspect a shell command (recursing into wrapped sub-scripts) for writes targeting protected paths. */
export function findBashProtectedWriteTarget(command: string, checkers: ProtectedTargetCheckers, depth = 0): string | null {
  if (depth > MAX_SHELL_UNWRAP_DEPTH) return null;
  const { stripped, bodies } = extractShellHeredocs(command);
  for (const seg of splitShellSegments(stripped)) {
    const { blockedTarget, cleaned } = stripRedirectionsAndCheck(seg, checkers.isProtected);
    if (blockedTarget !== null) return blockedTarget;

    const unwrapped = unwrapShellSegment(cleaned);
    for (const script of unwrapped.inlineScripts) {
      const nestedHit = findBashProtectedWriteTarget(script, checkers, depth + 1);
      if (nestedHit !== null) return nestedHit;
    }

    const verb = unwrapped.baseCmd;
    if (verb === undefined) continue;
    const args = unwrapped.args;
    if (bodies.length > 0 && SHELL_INTERPRETERS.has(verb)) {
      for (const body of bodies) {
        const bodyHit = findBashProtectedWriteTarget(body, checkers, depth + 1);
        if (bodyHit !== null) return bodyHit;
      }
    }
    const nonFlagArgs = collectNonFlagArgs(args);

    if (verb === 'cp') {
      const dest = extractTargetDirectory(args) ?? (nonFlagArgs.length >= 2 ? nonFlagArgs[nonFlagArgs.length - 1] : undefined);
      if (dest !== undefined && checkers.isProtected(dest)) return dest;
      continue;
    }
    if (verb === 'dd') {
      for (const a of args) {
        if (a.startsWith('of=')) {
          const dest = a.slice(3);
          if (checkers.isProtected(dest)) return dest;
        }
      }
      continue;
    }
    if (verb === 'find' && args.includes('-delete')) {
      for (const p of collectFindSearchPaths(args)) {
        if (checkers.isFindTargetProtected(p)) return p;
      }
      continue;
    }

    const inlineHit = findInlineRuntimeProtectedTarget(
      verb,
      bodies.length > 0 ? [...args, ...bodies] : args,
      checkers.isProtected,
      bodies.length > 0,
    );
    if (inlineHit !== null) return inlineHit;

    if (['canon', 'bun', 'node', 'npx', 'bunx', 'pnpm', 'npm'].includes(verb)) {
      if (args.includes('--ratchet-update') || args.includes('--coverage-ratchet-update')) {
        const rfIdx = args.findIndex(a => a === '--ratchet-file' || a.startsWith('--ratchet-file='));
        const rfTarget =
          rfIdx >= 0
            ? args[rfIdx]!.includes('=')
              ? args[rfIdx]!.slice('--ratchet-file='.length)
              : (args[rfIdx + 1] ?? '')
            : (checkers.ratchetFile ?? '.canon/hygiene-ratchet.json');
        if (rfTarget.length > 0 && checkers.isProtected(rfTarget)) return rfTarget;
        continue;
      }
      const taskIdx = args.indexOf('task');
      if (
        taskIdx >= 0 &&
        !args.includes('--help') &&
        !args.includes('-h') &&
        (args[taskIdx + 1] === 'abort' || (args[taskIdx + 1] === 'init' && args.includes('--force')))
      ) {
        const tIdx = args.findIndex(a => a === '--task' || a.startsWith('--task='));
        const tTarget =
          tIdx >= 0 ? (args[tIdx]!.includes('=') ? args[tIdx]!.slice('--task='.length) : (args[tIdx + 1] ?? '')) : '.canon/task.canon';
        if (tTarget.length > 0 && checkers.isProtected(tTarget)) return tTarget;
        continue;
      }
    }

    if (verb === 'git') {
      const gitParsed = parseGitCommandTokens(args);
      if (gitParsed.subcmd === 'checkout' || gitParsed.subcmd === 'restore' || gitParsed.subcmd === 'reset') {
        let afterDoubleDash = false;
        let skipNext = false;
        for (const a of gitParsed.subArgs) {
          if (!afterDoubleDash && a === '--') {
            afterDoubleDash = true;
            continue;
          }
          if (afterDoubleDash) {
            if (checkers.isProtected(a)) return a;
            continue;
          }
          if (skipNext) {
            skipNext = false;
            continue;
          }
          if (a.startsWith('-')) {
            if (a === '-b' || a === '-B' || a === '--orphan' || a === '-s' || a === '--source' || a === '--conflict') {
              skipNext = true;
            }
            continue;
          }
          if (gitParsed.subcmd === 'restore') {
            if (checkers.isProtected(a)) return a;
            continue;
          }
          const isBareRevRef =
            (!a.includes('/') && !a.includes('.')) || /^(?:HEAD(?:[~^]\d*)*|refs\/.+|(?:origin|upstream)\/[^.]+)$/.test(a);
          if (!isBareRevRef && checkers.isProtected(a)) return a;
        }
      } else if (gitParsed.subcmd !== undefined && /^(?:rm|mv|clean|apply)$/.test(gitParsed.subcmd)) {
        for (const a of gitParsed.subArgs) {
          if (!a.startsWith('-') && checkers.isProtected(a)) return a;
        }
      }
      continue;
    }

    if (verb === 'mv' || verb === 'ln' || verb === 'install') {
      const targetDir = extractTargetDirectory(args);
      if (targetDir !== undefined && checkers.isProtected(targetDir)) return targetDir;
    }

    const isInPlaceScripted =
      (verb === 'sed' || verb === 'perl') && args.some(a => a === '--in-place' || a.startsWith('--in-place=') || /^-[A-Za-z]*i/.test(a));
    const isFileMutator = FILE_MUTATOR_VERBS.has(verb) || isInPlaceScripted;

    if (isFileMutator) {
      let mutTargets = nonFlagArgs;
      if (verb === 'chmod' || verb === 'chown') {
        mutTargets = nonFlagArgs.slice(1);
      } else if (isInPlaceScripted) {
        const hasInlineFlag = args.some(a => a === '-e' || a === '-f' || a.startsWith('-e') || a.startsWith('-f'));
        if (!hasInlineFlag) {
          mutTargets = nonFlagArgs.slice(1);
        } else {
          const filtered: string[] = [];
          let skipNext = false;
          let afterDash = false;
          for (const a of args) {
            if (skipNext) {
              skipNext = false;
              continue;
            }
            if (!afterDash && a === '--') {
              afterDash = true;
              continue;
            }
            if (!afterDash && (a === '-e' || a === '-f')) {
              skipNext = true;
              continue;
            }
            if (afterDash || !a.startsWith('-')) filtered.push(a);
          }
          mutTargets = filtered;
        }
      }
      for (const a of mutTargets) {
        if (checkers.isProtected(a)) return a;
      }
    }
  }
  return null;
}
