import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { CanonConfig, Diagnostic, ProgramEnv, WitnessFileInput } from '../core/index.ts';

export interface PythonAreasTestParams {
  readonly program: ProgramEnv;
  readonly activeAreaNames: ReadonlySet<string>;
  readonly config: CanonConfig;
  readonly workspaceRoot: string;
  readonly outGenDir: string;
  readonly selectedAdapters: readonly string[];
  readonly cliRuns?: number;
  readonly cliSeed?: number;
  readonly draft?: boolean;
  readonly concurrency?: boolean;
  readonly progress?: boolean;
  readonly witnesses?: readonly WitnessFileInput[];
  readonly allDiags: Diagnostic[];
  readonly crashes: string[];
  readonly onResolvedW411?: (areaName: string, resolved: readonly string[]) => void;
  readonly onTelemetry?: (t: { readonly concurrencyTrials: number }) => void;
}

/**
 * Generates Python oracle files for all active areas (plus their `reads`/`use`
 * dependencies) and runs `runPythonAreaTests` for each active area.
 */
export async function executePythonAreasTestRun(params: PythonAreasTestParams): Promise<number> {
  const {
    program,
    activeAreaNames,
    config,
    workspaceRoot,
    outGenDir,
    selectedAdapters,
    cliRuns,
    cliSeed,
    draft,
    concurrency,
    progress,
    witnesses,
    allDiags,
    crashes,
    onResolvedW411,
    onTelemetry,
  } = params;

  const { generatePythonOracleCode } = await import('../targets/python/emitter.ts');
  const { pyModuleName } = await import('../targets/python/codegen/context.ts');
  const { runPythonAreaTests } = await import('../targets/python/test-runner.ts');

  mkdirSync(outGenDir, { recursive: true });
  const generatedCodes = new Map<string, { readonly fileName: string; readonly code: string }>();
  for (const area of program.areaOrder) {
    const fileName = `${pyModuleName(area.areaName)}.py`;
    const code = generatePythonOracleCode(area, program);
    generatedCodes.set(area.areaName, { fileName, code });
    writeFileSync(join(outGenDir, fileName), code, 'utf8');
  }

  let totalRuns = 0;
  for (const area of program.areaOrder) {
    if (!activeAreaNames.has(area.areaName)) continue;
    const entry = generatedCodes.get(area.areaName)!;
    const res = await runPythonAreaTests({
      area,
      program,
      config,
      workspaceRoot,
      outGenDir,
      oracleCode: entry.code,
      oracleFileName: entry.fileName,
      ...(selectedAdapters.length > 0 ? { selectedAdapterIds: selectedAdapters } : {}),
      ...(cliRuns !== undefined ? { cliRuns } : {}),
      ...(cliSeed !== undefined ? { cliSeed } : {}),
      ...(draft ? { draft: true } : {}),
      ...(concurrency ? { concurrency: true } : {}),
      ...(progress ? { progress: true } : {}),
      ...(witnesses !== undefined ? { witnesses } : {}),
    });
    if (res.resolvedW411Examples.length > 0 && onResolvedW411 !== undefined) {
      onResolvedW411(area.areaName, res.resolvedW411Examples);
    }
    allDiags.push(...res.diagnostics);
    crashes.push(...res.crashes);
    totalRuns += res.testsRun;
    if (onTelemetry !== undefined) onTelemetry({ concurrencyTrials: res.concurrencyTrials ?? 0 });
  }
  return totalRuns;
}
