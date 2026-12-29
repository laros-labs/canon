import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isExternalArea } from '../core/env.ts';
import {
  clauseMatchesTarget,
  type CanonConfig,
  type Diagnostic,
  type DirectLineCoverageFile,
  type ObligationOutcome,
  type ProgramEnv,
  type WitnessFileInput,
} from '../core/index.ts';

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
  readonly witnessCacheDir?: string;
  readonly disableWitnessCache?: boolean;
  readonly coverageEnabled?: boolean;
  readonly collectCodeCoverage?: boolean;
  readonly onDirectCodeCoverage?: (files: readonly DirectLineCoverageFile[]) => void;
  readonly progress?: boolean;
  readonly witnesses?: readonly WitnessFileInput[];
  readonly allDiags: Diagnostic[];
  readonly crashes: string[];
  readonly onResolvedW411?: (areaName: string, resolved: readonly string[]) => void;
  readonly onObligationOutcomes?: (outcomes: readonly ObligationOutcome[]) => void;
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
    witnessCacheDir,
    disableWitnessCache,
    coverageEnabled,
    collectCodeCoverage,
    onDirectCodeCoverage,
    progress,
    witnesses,
    allDiags,
    crashes,
    onResolvedW411,
    onObligationOutcomes,
    onTelemetry,
  } = params;

  const { compilePythonFamily } = await import('../targets/python/family.ts');
  const { pyModuleName } = await import('../targets/python/codegen/context.ts');
  const { runPythonAreaTests } = await import('../targets/python/test-runner.ts');

  mkdirSync(outGenDir, { recursive: true });
  const emittedOracleFiles = compilePythonFamily(program, { features: ['oracle'] });
  const emittedByPath = new Map(emittedOracleFiles.map(f => [f.path, f.content] as const));
  const generatedCodes = new Map<string, { readonly fileName: string; readonly code: string }>();
  for (const area of program.areaOrder) {
    if (isExternalArea(area)) continue;
    const fileName = `${pyModuleName(area.areaName)}.py`;
    const code = emittedByPath.get(fileName);
    if (code === undefined) {
      throw new Error(`Python oracle compilation omitted expected module "${fileName}" for area "${area.areaName}".`);
    }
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
      ...(collectCodeCoverage ? { collectCodeCoverage: true } : {}),
      ...(witnesses !== undefined ? { witnesses } : {}),
    });
    if (res.resolvedW411Examples.length > 0 && onResolvedW411 !== undefined) {
      onResolvedW411(area.areaName, res.resolvedW411Examples);
    }
    if (res.codeCoverageFiles !== undefined && res.codeCoverageFiles.length > 0 && onDirectCodeCoverage !== undefined) {
      onDirectCodeCoverage(res.codeCoverageFiles);
    }
    if (coverageEnabled && onObligationOutcomes !== undefined) {
      const { buildPythonAreaCoverageReport } = await import('../targets/python/py-witness-out.ts');
      const hasAdapterCrash = res.crashes.length > 0;
      const boundPyAdapters: string[] = [];
      for (const c of area.header.clauses) {
        if (c.kind === 'binds_adapter' && clauseMatchesTarget(c.forTarget?.name, 'python')) {
          boundPyAdapters.push(c.name.name);
        }
      }
      const selectedPyAdapters =
        selectedAdapters.length > 0 ? boundPyAdapters.filter(id => selectedAdapters.includes(id)) : boundPyAdapters;
      const erroredAdapters = new Set<string>();
      for (const d of res.diagnostics) {
        if (d.code === 'E501' || d.code === 'E509' || d.code === 'E510') {
          for (const id of selectedPyAdapters) {
            if (d.message.includes(`'${id}'`) || d.message.includes(`"${id}"`)) erroredAdapters.add(id);
          }
        }
      }
      const executedAdapters = hasAdapterCrash ? [] : selectedPyAdapters.filter(id => !erroredAdapters.has(id));
      const executedModel = !hasAdapterCrash && !res.diagnostics.some(d => d.code === 'E501' || d.code === 'E509' || d.code === 'E510');
      const cov = buildPythonAreaCoverageReport({
        area,
        program,
        workspaceRoot,
        outGenDir,
        ...(witnessCacheDir !== undefined && !disableWitnessCache ? { witnessCacheDir } : {}),
        ...(selectedAdapters.length > 0 ? { selectedAdapterIds: selectedAdapters } : {}),
        executedModel,
        executedAdapters,
        ...(cliRuns !== undefined ? { cliRuns } : {}),
        ...(cliSeed !== undefined ? { cliSeed } : {}),
        diagnostics: res.diagnostics,
        ...(res.vacuousLaws !== undefined ? { vacuousLaws: res.vacuousLaws } : {}),
        ...(res.lawHits !== undefined ? { lawHits: res.lawHits } : {}),
        ...(res.failedWitnesses !== undefined ? { failedWitnesses: res.failedWitnesses } : {}),
      });
      onObligationOutcomes(cov.report.obligations);
    }
    allDiags.push(...res.diagnostics);
    crashes.push(...res.crashes);
    totalRuns += res.testsRun;
    if (onTelemetry !== undefined) onTelemetry({ concurrencyTrials: res.concurrencyTrials ?? 0 });
  }
  return totalRuns;
}
