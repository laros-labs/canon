import { checkProgram } from './checker.ts';
import type { CanonConfig } from './config.ts';
import { formatDiagnosticsHuman, type Diagnostic } from './diagnostics.ts';
import type { CheckedFileInput, ProgramEnv } from './env.ts';
import { isOutsideWorkspacePath } from './hook-blind.ts';
import { findBashProtectedWriteTarget } from './hook-rules.ts';
import { parse } from './parser.ts';
import { toPosixPath } from './paths.ts';
import type { SourceFileInput } from './target.ts';
import type { TaskContractFile } from './task/types.ts';
import { verifyTaskCodeScope, verifyTaskSpecDiff } from './task/verify-diff.ts';

export interface TaskHookContext {
  readonly taskFile: string;
  readonly contract: TaskContractFile | null;
  readonly parseDiagnostics?: readonly Diagnostic[];
  readonly config: CanonConfig;
  readonly baseConfig?: CanonConfig;
  readonly resolveRealPath?: (rawPath: string) => string;
  readonly baseSpecFiles: readonly SourceFileInput[];
  readonly headSpecFiles: readonly SourceFileInput[];
  readonly headProgram?: ProgramEnv;
  readonly baseProgram?: ProgramEnv;
}

export interface TaskHookCheckResult {
  readonly allow: boolean;
  readonly code?: 'TASK_LOCKED' | 'TASK_SCOPE_VIOLATION';
  readonly targetPath?: string;
  readonly reason?: string;
}

function normalizeRelativeToRoot(
  rawPath: string,
  workspaceRoot: string | undefined,
  canonicalize?: (p: string, baseDir?: string) => string,
): string {
  const cleaned = toPosixPath(rawPath.trim().replace(/^['"]|['"]$/g, ''));
  const resolved = canonicalize !== undefined && workspaceRoot !== undefined ? toPosixPath(canonicalize(cleaned, workspaceRoot)) : cleaned;
  let rel = resolved;
  if (workspaceRoot !== undefined) {
    const rootPosix = toPosixPath(canonicalize !== undefined ? canonicalize(workspaceRoot) : workspaceRoot).replace(/\/+$/, '');
    const lowerRes = resolved.toLowerCase(),
      lowerRoot = rootPosix.toLowerCase();
    if (lowerRes === lowerRoot) return '.';
    rel = lowerRes.startsWith(`${lowerRoot}/`) ? resolved.slice(rootPosix.length + 1) : cleaned;
  }
  return rel.replace(/^(?:\.\/)+/, '');
}

export function isTaskContractSelfPath(pathStr: string, taskFile?: string): boolean {
  const norm = toPosixPath(pathStr.trim().replace(/^['"]|['"]$/g, '')).toLowerCase();
  if (norm.endsWith('.task.canon') || norm === '.canon/task.canon' || norm.endsWith('/.canon/task.canon')) {
    return true;
  }
  if (taskFile !== undefined && norm === toPosixPath(taskFile).toLowerCase()) return true;
  return false;
}

export function isActiveTaskProtectedSelfPath(
  pathStr: string,
  workspaceRoot?: string,
  canonicalize?: (p: string, baseDir?: string) => string,
  taskFile?: string,
  ratchetFile?: string,
): boolean {
  const rel = normalizeRelativeToRoot(pathStr, workspaceRoot, canonicalize).toLowerCase();
  const base = rel.split('/').pop() ?? rel;
  if (ratchetFile !== undefined && rel === normalizeRelativeToRoot(ratchetFile, workspaceRoot, canonicalize).toLowerCase()) return true;
  return (
    isTaskContractSelfPath(rel, taskFile) ||
    base === 'canon.toml' ||
    rel === 'canon.lock.json' ||
    rel.endsWith('.known.json') ||
    rel.endsWith('.ratchet.json') ||
    base === 'hygiene-ratchet.json'
  );
}

function applySingleReplacement(text: string, oldStr: string, newStr: string, replaceAll: boolean): string | null {
  if (oldStr.length === 0) {
    return text.length === 0 ? newStr : null;
  }
  if (!text.includes(oldStr)) return null;
  return replaceAll ? text.replaceAll(oldStr, newStr) : text.replace(oldStr, newStr);
}

function simulatePatchForFile(
  inputObj: Record<string, unknown>,
  currentContent: string | undefined,
): { readonly ok: true; readonly content: string } | { readonly ok: false; readonly reason: string } {
  if (typeof inputObj.content === 'string') {
    return { ok: true, content: inputObj.content };
  }
  if (typeof inputObj.CodeContent === 'string') {
    return { ok: true, content: inputObj.CodeContent };
  }
  if (typeof inputObj.Content === 'string') {
    return { ok: true, content: inputObj.Content };
  }

  const applyPatchEditList = (
    rawEdits: readonly unknown[],
    getOld: (ed: Record<string, unknown>) => string | undefined,
    getNew: (ed: Record<string, unknown>) => string | undefined,
    getReplaceAll: (ed: Record<string, unknown>) => boolean,
    missingMsg: string,
    notFoundMsg: string,
  ): { ok: true; content: string } | { ok: false; reason: string } => {
    let working = currentContent ?? '';
    for (const rawEd of rawEdits) {
      if (rawEd === null || typeof rawEd !== 'object') continue;
      const ed = rawEd as Record<string, unknown>;
      const oldStr = getOld(ed);
      const newStr = getNew(ed);
      if (oldStr === undefined || newStr === undefined) {
        return { ok: false, reason: missingMsg };
      }
      const next = applySingleReplacement(working, oldStr, newStr, getReplaceAll(ed));
      if (next === null) {
        return { ok: false, reason: notFoundMsg };
      }
      working = next;
    }
    return { ok: true, content: working };
  };

  if (Array.isArray(inputObj.edits)) {
    return applyPatchEditList(
      inputObj.edits,
      ed => (typeof ed.old_string === 'string' ? ed.old_string : typeof ed.oldString === 'string' ? ed.oldString : undefined),
      ed => (typeof ed.new_string === 'string' ? ed.new_string : typeof ed.newString === 'string' ? ed.newString : undefined),
      ed => ed.replace_all === true,
      'Cannot simulate spec edit: missing old_string/new_string in edits.',
      'Cannot simulate spec edit in memory: old_string not found in file.',
    );
  }

  if (Array.isArray(inputObj.ReplacementChunks)) {
    return applyPatchEditList(
      inputObj.ReplacementChunks,
      ch => (typeof ch.TargetContent === 'string' ? ch.TargetContent : undefined),
      ch => (typeof ch.ReplacementContent === 'string' ? ch.ReplacementContent : undefined),
      ch => ch.AllowMultiple === true,
      'Cannot simulate spec edit: missing TargetContent/ReplacementContent.',
      'Cannot simulate spec edit in memory: TargetContent not found in file.',
    );
  }

  const pickString = (...keys: string[]): string | undefined => {
    for (const k of keys) {
      if (typeof inputObj[k] === 'string') return inputObj[k] as string;
    }
    return undefined;
  };
  const oldSingle = pickString('old_string', 'oldString', 'TargetContent', 'Target');
  const newSingle = pickString('new_string', 'newString', 'ReplacementContent', 'Replacement');
  if (oldSingle !== undefined && newSingle !== undefined) {
    const isTargetEdit = typeof inputObj.Target === 'string' && typeof inputObj.Replacement === 'string';
    const replaceAll = isTargetEdit || inputObj.replace_all === true || inputObj.AllowMultiple === true;
    const next = applySingleReplacement(currentContent ?? '', oldSingle, newSingle, replaceAll);
    if (next === null) {
      return { ok: false, reason: 'Cannot simulate spec edit in memory: target string not found in file.' };
    }
    return { ok: true, content: next };
  }

  return { ok: false, reason: 'Cannot verify spec mutation in memory for this patch payload under active task contract.' };
}

function parseAndCheckSpecSet(
  files: readonly SourceFileInput[],
  draft = false,
  manifestCodec?: CanonConfig['codec'],
): { readonly diagnostics: readonly Diagnostic[]; readonly program: ProgramEnv } {
  const parsed: CheckedFileInput[] = [];
  const diags: Diagnostic[] = [];
  for (const f of files) {
    const res = parse(f.content, f.path);
    diags.push(...res.diagnostics);
    if (res.ast !== null) parsed.push({ file: f.path, ast: res.ast });
  }
  const checked = checkProgram(parsed, { draft, ...(manifestCodec !== undefined ? { manifestCodec } : {}) });
  diags.push(...checked.diagnostics);
  return { diagnostics: diags, program: checked.program };
}

export function getOrBuildHeadProgram(ctx: TaskHookContext): ProgramEnv {
  if (ctx.headProgram !== undefined) return ctx.headProgram;
  return parseAndCheckSpecSet(ctx.headSpecFiles, ctx.contract?.verify.draft === true, ctx.config.codec).program;
}

function getOrBuildBaseProgram(ctx: TaskHookContext): ProgramEnv {
  if (ctx.baseProgram !== undefined) return ctx.baseProgram;
  return parseAndCheckSpecSet(ctx.baseSpecFiles, ctx.contract?.verify.draft === true, ctx.config.codec).program;
}

/** Evaluates an Edit/Write/patch tool call against active task self-locks, code scope, and in-memory spec AST diff. */
export function evaluateTaskEditTool(
  paths: readonly string[],
  inputObj: Record<string, unknown>,
  ctx: TaskHookContext | undefined,
  options: {
    readonly specsDir: string;
    readonly workspaceRoot?: string;
    readonly canonicalizePath?: (p: string, baseDir?: string) => string;
    readonly taskUnlocked?: boolean;
    readonly isProtectedSpec: (p: string) => boolean;
  },
): TaskHookCheckResult | null {
  const taskUnlocked = options.taskUnlocked === true;
  for (const p of paths) {
    if (!taskUnlocked && isTaskContractSelfPath(p, ctx?.taskFile)) {
      return {
        allow: false,
        code: 'TASK_LOCKED',
        targetPath: p,
        reason: `Task contract files (${p}) are locked. Set CANON_TASK_UNLOCK=1 to modify task contracts.`,
      };
    }
    if (
      ctx !== undefined &&
      !taskUnlocked &&
      isActiveTaskProtectedSelfPath(p, options.workspaceRoot, options.canonicalizePath, ctx.taskFile, ctx.config.hygiene.ratchet_file)
    ) {
      return {
        allow: false,
        code: 'TASK_LOCKED',
        targetPath: p,
        reason: `File "${p}" is locked while a task contract is active. Set CANON_TASK_UNLOCK=1 to modify it.`,
      };
    }
  }

  if (ctx === undefined) return null;

  if (ctx.contract === null) {
    const detail = ctx.parseDiagnostics ? formatDiagnosticsHuman(ctx.parseDiagnostics) : 'Invalid task contract.';
    return {
      allow: false,
      code: 'TASK_SCOPE_VIOLATION',
      reason: `Active task contract "${ctx.taskFile}" has E703 errors; edits blocked until fixed:\n${detail}`,
    };
  }

  const headProgram = getOrBuildHeadProgram(ctx);
  const isSelfProtected = (t: string): boolean =>
    isActiveTaskProtectedSelfPath(t, options.workspaceRoot, options.canonicalizePath, ctx.taskFile, ctx.config.hygiene.ratchet_file);
  for (const rawPath of paths) {
    if (isSelfProtected(rawPath) && taskUnlocked) continue;
    const relPath = normalizeRelativeToRoot(rawPath, options.workspaceRoot, options.canonicalizePath);
    if (options.isProtectedSpec(rawPath)) {
      if (ctx.contract.phase === 'code') {
        return {
          allow: false,
          code: 'TASK_SCOPE_VIOLATION',
          targetPath: rawPath,
          reason: `Specs are frozen in "phase: code" (after canon task lock-spec): cannot modify "${relPath}".`,
        };
      }
      const existing = ctx.headSpecFiles.find(f => toPosixPath(f.path) === relPath);
      const sim = simulatePatchForFile(inputObj, existing?.content);
      if (!sim.ok) {
        return { allow: false, code: 'TASK_SCOPE_VIOLATION', targetPath: rawPath, reason: sim.reason };
      }
      const nextFiles = existing
        ? ctx.headSpecFiles.map(f => (toPosixPath(f.path) === relPath ? { path: f.path, content: sim.content } : f))
        : [...ctx.headSpecFiles, { path: relPath, content: sim.content }];
      const proposed = parseAndCheckSpecSet(nextFiles, ctx.contract.verify.draft === true, ctx.config.codec);
      const isSpecPhase = ctx.contract.phase === 'spec';
      const parseErrors = proposed.diagnostics.filter(
        d => d.severity === 'error' && (d.code.startsWith('E1') || (!isSpecPhase && d.code.startsWith('E2'))),
      );
      if (parseErrors.length > 0) {
        const srcMap = new Map(nextFiles.map(f => [f.path, f.content]));
        return {
          allow: false,
          code: 'TASK_SCOPE_VIOLATION',
          targetPath: rawPath,
          reason: `Proposed spec edit to "${relPath}" failed validation:\n${formatDiagnosticsHuman(parseErrors, srcMap)}`,
        };
      }
      const baseProgram = getOrBuildBaseProgram(ctx);
      const diffRes = verifyTaskSpecDiff(ctx.contract, baseProgram, proposed.program, ctx.config, {
        checkCompleteness: false,
        taskFile: ctx.taskFile,
      });
      const scopeErrors = diffRes.diagnostics.filter(d => d.severity === 'error');
      if (scopeErrors.length > 0) {
        const srcMap = new Map(nextFiles.map(f => [f.path, f.content]));
        return {
          allow: false,
          code: 'TASK_SCOPE_VIOLATION',
          targetPath: rawPath,
          reason: `Spec edit to "${relPath}" violates task contract:\n${formatDiagnosticsHuman(scopeErrors, srcMap)}`,
        };
      }
    } else {
      if (isOutsideWorkspacePath(rawPath, options.workspaceRoot, options.canonicalizePath)) continue;
      const baseProgram = getOrBuildBaseProgram(ctx);
      const codeDiags = verifyTaskCodeScope(
        ctx.contract,
        [relPath],
        headProgram,
        ctx.config,
        ctx.taskFile,
        baseProgram,
        ctx.baseConfig,
        ctx.resolveRealPath,
      );
      if (codeDiags.length > 0) {
        return {
          allow: false,
          code: 'TASK_SCOPE_VIOLATION',
          targetPath: rawPath,
          reason: codeDiags.map(d => `${d.code}: ${d.message}`).join('\n'),
        };
      }
    }
  }

  return { allow: true };
}

/** Evaluates a Bash tool call against active task self-locks, spec-path locks, and `scope.allow_code`. */
export function evaluateTaskBashTool(
  command: string,
  ctx: TaskHookContext | undefined,
  options: {
    readonly workspaceRoot?: string;
    readonly canonicalizePath?: (p: string, baseDir?: string) => string;
    readonly taskUnlocked?: boolean;
    readonly isProtectedSpec: (p: string) => boolean;
    readonly isFindSpecProtected: (p: string) => boolean;
  },
): TaskHookCheckResult | null {
  const taskUnlocked = options.taskUnlocked === true;
  if (!taskUnlocked) {
    const selfHit = findBashProtectedWriteTarget(command, {
      isProtected: t =>
        ctx !== undefined
          ? isActiveTaskProtectedSelfPath(t, options.workspaceRoot, options.canonicalizePath, ctx.taskFile, ctx.config.hygiene.ratchet_file)
          : isTaskContractSelfPath(t),
      isFindTargetProtected: t =>
        ctx !== undefined
          ? isActiveTaskProtectedSelfPath(t, options.workspaceRoot, options.canonicalizePath, ctx.taskFile, ctx.config.hygiene.ratchet_file)
          : isTaskContractSelfPath(t),
      ratchetFile: ctx?.config.hygiene.ratchet_file,
    });
    if (selfHit !== null) {
      return {
        allow: false,
        code: 'TASK_LOCKED',
        targetPath: selfHit,
        reason: `Blocked shell mutation targeting locked task/manifest path "${selfHit}". Set CANON_TASK_UNLOCK=1 to modify it.`,
      };
    }
  }

  if (ctx === undefined) return null;

  if (ctx.contract === null) {
    return {
      allow: false,
      code: 'TASK_SCOPE_VIOLATION',
      reason: `Active task contract "${ctx.taskFile}" has E703 errors; mutating shell commands are blocked.`,
    };
  }

  const isSelfProtected = (t: string): boolean =>
    isActiveTaskProtectedSelfPath(t, options.workspaceRoot, options.canonicalizePath, ctx.taskFile, ctx.config.hygiene.ratchet_file);
  const specHit = findBashProtectedWriteTarget(command, {
    isProtected: t => !(taskUnlocked && isSelfProtected(t)) && options.isProtectedSpec(t),
    isFindTargetProtected: p => !(taskUnlocked && isSelfProtected(p)) && options.isFindSpecProtected(p),
    ratchetFile: ctx.config.hygiene.ratchet_file,
  });
  if (specHit !== null) {
    return {
      allow: false,
      code: 'TASK_SCOPE_VIOLATION',
      targetPath: specHit,
      reason:
        ctx.contract.phase === 'code'
          ? `Specs are frozen in "phase: code" (after canon task lock-spec): cannot modify "${specHit}".`
          : `Blocked mutating shell command targeting spec path "${specHit}" under active task contract. Use Edit/Write so Canon can verify the symbol diff in memory.`,
    };
  }

  const headProgram = getOrBuildHeadProgram(ctx);
  const baseProgram = getOrBuildBaseProgram(ctx);
  const isNonFileTarget = (raw: string): boolean => {
    const t = raw.trim().replace(/^['"]|['"]$/g, '');
    return t.length === 0 || t === '-' || t === '/dev/null' || t === '/dev/stdout' || t === '/dev/stderr' || /^&\d+$/.test(t);
  };
  const isOutsideCodeScope = (raw: string): boolean => {
    if (isNonFileTarget(raw)) return false;
    if (isOutsideWorkspacePath(raw, options.workspaceRoot, options.canonicalizePath)) return false;
    const rel = normalizeRelativeToRoot(raw, options.workspaceRoot, options.canonicalizePath);
    if (isSelfProtected(rel) && taskUnlocked) return false;
    return (
      verifyTaskCodeScope(ctx.contract!, [rel], headProgram, ctx.config, ctx.taskFile, baseProgram, ctx.baseConfig, ctx.resolveRealPath)
        .length > 0
    );
  };
  const codeHit = findBashProtectedWriteTarget(command, {
    isProtected: isOutsideCodeScope,
    isFindTargetProtected: isOutsideCodeScope,
    ratchetFile: ctx.config.hygiene.ratchet_file,
  });
  if (codeHit !== null) {
    return {
      allow: false,
      code: 'TASK_SCOPE_VIOLATION',
      targetPath: codeHit,
      reason: `E704: Blocked shell write to "${codeHit}" outside task scope.allow_code.`,
    };
  }

  return { allow: true };
}
