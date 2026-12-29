/**
 * Rust LLVM coverage toolchain detection and `llvm-cov export` JSON parsing.
 *
 * When `llvm-profdata` or `llvm-cov` are absent, returns an explicit `W411`
 * diagnostic so Rust areas are never silently dropped from `--coverage`.
 */

import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { DirectLineCoverageFile } from '../../core/coverage-summary.ts';
import { makeDiagnostic, type Diagnostic } from '../../core/diagnostics.ts';
import { toPosixPath } from '../../core/paths.ts';

export interface RustLlvmCovTools {
  readonly llvmProfdata: string;
  readonly llvmCov: string;
}

const ZERO_SPAN = { start: { line: 1, col: 1, offset: 0 }, end: { line: 1, col: 1, offset: 0 } };

function probeExecutable(bin: string): boolean {
  const res = spawnSync(bin, ['--version'], { encoding: 'utf8', timeout: 5000 });
  return res.error === undefined && res.status === 0;
}

/** Detects `llvm-profdata` and `llvm-cov` on `PATH` or inside `$(rustc --print sysroot)/lib/rustlib`. */
export function detectRustLlvmCovTools(rustcBin = 'rustc'): RustLlvmCovTools | null {
  if (probeExecutable('llvm-profdata') && probeExecutable('llvm-cov')) {
    return { llvmProfdata: 'llvm-profdata', llvmCov: 'llvm-cov' };
  }
  const sr = spawnSync(rustcBin, ['--print', 'sysroot'], { encoding: 'utf8', timeout: 5000 });
  if (sr.error !== undefined || sr.status !== 0) return null;
  const rustlib = join((sr.stdout ?? '').trim(), 'lib', 'rustlib');
  if (!existsSync(rustlib)) return null;
  try {
    for (const host of readdirSync(rustlib)) {
      const binDir = join(rustlib, host, 'bin');
      const prof = join(binDir, 'llvm-profdata');
      const cov = join(binDir, 'llvm-cov');
      if (existsSync(prof) && existsSync(cov)) return { llvmProfdata: prof, llvmCov: cov };
    }
  } catch {
    return null;
  }
  return null;
}

/** Parses `llvm-cov export` JSON output into Core {@link DirectLineCoverageFile} records. */
export function parseLlvmCovExportJson(rawJson: string, workspaceRoot: string): readonly DirectLineCoverageFile[] {
  let parsed: {
    readonly data?: readonly {
      readonly files?: readonly {
        readonly filename?: string;
        readonly segments?: readonly (readonly [number, number, number, boolean, boolean, boolean?])[];
      }[];
    }[];
  };
  try {
    parsed = JSON.parse(rawJson) as typeof parsed;
  } catch {
    return [];
  }
  const normRoot = toPosixPath(workspaceRoot).replace(/\/+$/, '');
  const prefix = `${normRoot}/`;
  const out: DirectLineCoverageFile[] = [];
  for (const datum of parsed.data ?? []) {
    for (const file of datum.files ?? []) {
      if (typeof file.filename !== 'string') continue;
      const normFile = toPosixPath(file.filename);
      if (!normFile.startsWith(prefix)) continue;
      const rel = normFile.slice(prefix.length);
      const lineHits: Record<number, number> = {};
      for (const seg of file.segments ?? []) {
        const line = seg[0];
        const count = seg[2];
        const hasCount = seg[3];
        if (!hasCount || typeof line !== 'number' || typeof count !== 'number') continue;
        lineHits[line] = Math.max(lineHits[line] ?? 0, count);
      }
      if (Object.keys(lineHits).length > 0) out.push({ file: rel, lineHits });
    }
  }
  return out;
}

/** Merges `.profraw` via `llvm-profdata` and exports JSON line coverage via `llvm-cov`. */
export function collectRustBinaryCoverage(params: {
  readonly tools: RustLlvmCovTools;
  readonly binaryPath: string;
  readonly profrawPath: string;
  readonly profdataPath: string;
  readonly workspaceRoot: string;
}): readonly DirectLineCoverageFile[] {
  const merge = spawnSync(params.tools.llvmProfdata, ['merge', '-sparse', params.profrawPath, '-o', params.profdataPath], {
    encoding: 'utf8',
    timeout: 30_000,
  });
  if (merge.error !== undefined || merge.status !== 0) return [];
  const exp = spawnSync(params.tools.llvmCov, ['export', params.binaryPath, `--instr-profile=${params.profdataPath}`], {
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
    timeout: 30_000,
  });
  if (exp.error !== undefined || exp.status !== 0 || !exp.stdout) return [];
  return parseLlvmCovExportJson(exp.stdout, params.workspaceRoot);
}

/** Creates an explicit `W411` diagnostic when `--coverage` runs on Rust without `llvm-tools-preview`. */
export function makeRustCoverageUnavailableDiag(specFile: string, areaName: string): Diagnostic {
  return makeDiagnostic(
    'W411',
    specFile,
    ZERO_SPAN,
    `Rust code coverage skipped for area "${areaName}": "llvm-profdata" / "llvm-cov" not found.`,
    {
      area: areaName,
      hint: 'Install LLVM coverage tools via `rustup component add llvm-tools-preview` to collect line coverage for Rust owns code files.',
    },
  );
}
