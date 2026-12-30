import { randomUUID } from 'node:crypto';
import { accessSync, constants, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { format, formatTaskContract, makeDiagnostic, parse, parseTaskContract, type Diagnostic } from '../core/index.ts';
import {
  canonicalDiskPath,
  cliExitCodeNumber,
  formatCliDiagnosticsHuman,
  hasHelpFlag,
  parseFileCommandArgs,
  subcommandUsage,
} from './args.ts';
import { fmtExitCode } from './canon_cli.rules.canon.ts';
import { maybeDispatchWorkspaceCommand } from './workspace-dispatch.ts';

const FMT_IGNORED_PARSE_CODES = new Set(['E105', 'E108']);

/** Runs `canon fmt` with two-phase in-memory validation before atomic writes. */
export async function runFmt(args: readonly string[]): Promise<number> {
  const wsExit = await maybeDispatchWorkspaceCommand('fmt', args, async memberArgs => runFmtSingle(memberArgs));
  return wsExit !== null ? wsExit : runFmtSingle(args);
}

function runFmtSingle(args: readonly string[]): number {
  if (hasHelpFlag(args)) {
    console.log(subcommandUsage('fmt'));
    return 0;
  }
  const prep = parseFileCommandArgs('fmt', args, new Set(['--check']), false);
  if (prep === null) return 2;

  const { flags, files: rawTargetFiles, filesBaseDir, diskPaths, contents } = prep;
  const checkOnly = flags.has('--check');

  const seenPaths = new Set<string>();
  const targetFiles: { readonly file: string; readonly diskPath: string }[] = [];
  for (const file of rawTargetFiles) {
    const diskPath = diskPaths?.get(file) ?? resolve(filesBaseDir, file);
    const canonPath = canonicalDiskPath(diskPath);
    if (seenPaths.has(canonPath)) continue;
    seenPaths.add(canonPath);
    targetFiles.push({ file, diskPath });
  }

  // Phase 1: Validate and format ALL files in memory before touching disk.
  const pendingWrites: { readonly file: string; readonly diskPath: string; readonly formatted: string; readonly changed: boolean }[] = [];
  const syntaxErrors: Diagnostic[] = [];

  for (const { file, diskPath } of targetFiles) {
    const src = contents.get(file)!;
    const isTaskFile = file.endsWith('.task.canon') || /^\s*(?:--[^\n]*\n\s*)*canon\s+task\b/.test(src);
    if (isTaskFile) {
      const { ast, diagnostics } = parseTaskContract(src, file);
      const errors = diagnostics.filter(d => d.severity === 'error');
      if (ast === null || errors.length > 0) {
        syntaxErrors.push(...errors);
      } else {
        const formatted = formatTaskContract(ast);
        pendingWrites.push({ file, diskPath, formatted, changed: formatted !== src });
      }
      continue;
    }
    const { ast, diagnostics } = parse(src, file);
    const errors = diagnostics.filter(d => d.severity === 'error' && !FMT_IGNORED_PARSE_CODES.has(d.code));
    if (ast !== null) {
      for (const decl of ast.decls) {
        if ('invalidPhaseStmts' in decl && decl.invalidPhaseStmts !== undefined) {
          for (const inv of decl.invalidPhaseStmts) {
            errors.push(makeDiagnostic('E101', file, inv.span, inv.message));
          }
        }
      }
    }
    if (ast === null || errors.length > 0) {
      syntaxErrors.push(...(errors.length > 0 ? errors : diagnostics.filter(d => d.severity === 'error')));
    } else {
      const formatted = format(ast);
      pendingWrites.push({ file, diskPath, formatted, changed: formatted !== src });
    }
  }

  if (syntaxErrors.length > 0) {
    console.error(formatCliDiagnosticsHuman(syntaxErrors, contents));
    return 2;
  }

  if (checkOnly) {
    const unformatted = pendingWrites.filter(w => w.changed);
    for (const w of unformatted) {
      console.error(`canon fmt: ${w.file} is not formatted`);
    }
    return cliExitCodeNumber(fmtExitCode(true, true, unformatted.length > 0, false));
  }

  // Phase 2: All files validated cleanly — replace each changed file atomically via temp file + rename.
  const modifiedFiles: string[] = [];
  for (const w of pendingWrites) {
    if (!w.changed) continue;
    let tmpPath: string | undefined;
    try {
      const realTarget = realpathSync(w.diskPath);
      accessSync(realTarget, constants.W_OK);
      const mode = statSync(realTarget).mode & 0o777;
      tmpPath = join(dirname(realTarget), `.canon-fmt-${process.pid}-${randomUUID()}.tmp`);
      writeFileSync(tmpPath, w.formatted, { encoding: 'utf8', mode });
      renameSync(tmpPath, realTarget);
      tmpPath = undefined;
      modifiedFiles.push(w.file);
      console.log(`formatted ${w.file}`);
    } catch (err) {
      if (tmpPath !== undefined) {
        try {
          unlinkSync(tmpPath);
        } catch {
          /* ignore cleanup failure */
        }
      }
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`canon fmt: failed to write "${w.file}": ${msg}`);
      console.error(
        modifiedFiles.length > 0
          ? `canon fmt: ${modifiedFiles.length} file(s) already modified (${modifiedFiles.join(', ')})`
          : 'canon fmt: no files were modified',
      );
      return 2;
    }
  }
  return 0;
}
