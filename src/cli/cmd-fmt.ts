import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { format, formatDiagnosticsHuman, parse, type Diagnostic } from '../core/index.ts';
import { parseFileCommandArgs } from './args.ts';

const FMT_IGNORED_PARSE_CODES = new Set(['E105', 'E108']);

/** Runs `canon fmt` with two-phase in-memory validation before atomic writes. */
export function runFmt(args: readonly string[]): number {
  const prep = parseFileCommandArgs('fmt', args, new Set(['--check']), false);
  if (prep === null) return 2;

  const { flags, files: targetFiles, filesBaseDir, contents } = prep;
  const checkOnly = flags.has('--check');

  // Phase 1: Validate and format ALL files in memory before touching disk.
  const pendingWrites: { readonly file: string; readonly formatted: string; readonly changed: boolean }[] = [];
  const syntaxErrors: Diagnostic[] = [];

  for (const file of targetFiles) {
    const src = contents.get(file)!;
    const { ast, diagnostics } = parse(src, file);
    const errors = diagnostics.filter(
      (d) => d.severity === 'error' && !FMT_IGNORED_PARSE_CODES.has(d.code),
    );
    if (ast === null || errors.length > 0) {
      syntaxErrors.push(...(errors.length > 0 ? errors : diagnostics.filter((d) => d.severity === 'error')));
    } else {
      const formatted = format(ast);
      pendingWrites.push({ file, formatted, changed: formatted !== src });
    }
  }

  if (syntaxErrors.length > 0) {
    console.error(formatDiagnosticsHuman(syntaxErrors, contents));
    return 2;
  }

  if (checkOnly) {
    const unformatted = pendingWrites.filter((w) => w.changed);
    for (const w of unformatted) {
      console.error(`canon fmt: ${w.file} is not formatted`);
    }
    return unformatted.length > 0 ? 1 : 0;
  }

  // Phase 2: All files validated cleanly — commit writes.
  for (const w of pendingWrites) {
    if (w.changed) {
      writeFileSync(resolve(filesBaseDir, w.file), w.formatted, 'utf8');
      console.log(`formatted ${w.file}`);
    }
  }
  return 0;
}
