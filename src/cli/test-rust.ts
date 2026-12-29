import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  clauseMatchesTarget,
  type CanonConfig,
  type Diagnostic,
  type DirectLineCoverageFile,
  type ObligationOutcome,
  type ProgramEnv,
  type WitnessFileInput,
} from '../core/index.ts';

export interface RustAreasTestParams {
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
 * Generates Rust oracle modules for all active areas (plus their `reads`/`use`
 * dependencies) and runs `runRustAreaTests` for each active area.
 */
export async function executeRustAreasTestRun(params: RustAreasTestParams): Promise<number> {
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

  const { compileRustFamily } = await import('../targets/rust/family.ts');
  const { runRustAreaTests } = await import('../targets/rust/test-runner.ts');

  mkdirSync(outGenDir, { recursive: true });
  const emittedOracleFiles = compileRustFamily(program, { features: ['oracle'] });
  const oracleByArea = new Map<string, { readonly fileName: string; readonly code: string }>();
  for (const file of emittedOracleFiles) {
    writeFileSync(join(outGenDir, file.path), file.content, 'utf8');
    if (file.path.endsWith('.oracle.canon.rs')) {
      const stem = file.path.slice(0, -'.oracle.canon.rs'.length);
      oracleByArea.set(stem, { fileName: file.path, code: file.content });
    }
  }

  let totalRuns = 0;
  for (const area of program.areaOrder) {
    if (!activeAreaNames.has(area.areaName)) continue;
    const modKey = area.areaName.toLowerCase().replace(/[^a-z0-9_]/g, '_');
    const entry = oracleByArea.get(modKey) ?? oracleByArea.get(area.areaName);
    if (entry === undefined) {
      throw new Error(`Rust oracle compilation omitted expected module "${modKey}.oracle.canon.rs" for area "${area.areaName}".`);
    }
    const res = await runRustAreaTests({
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
      ...(witnessCacheDir !== undefined && !disableWitnessCache ? { witnessCacheDir } : {}),
      witnessCache: !disableWitnessCache,
      coverageReport: coverageEnabled === true,
      ...(collectCodeCoverage ? { collectCodeCoverage: true } : {}),
    });
    if (res.resolvedW411Examples.length > 0 && onResolvedW411 !== undefined) {
      onResolvedW411(area.areaName, res.resolvedW411Examples);
    }
    if (res.codeCoverageFiles !== undefined && res.codeCoverageFiles.length > 0 && onDirectCodeCoverage !== undefined) {
      onDirectCodeCoverage(res.codeCoverageFiles);
    }
    if (coverageEnabled && onObligationOutcomes !== undefined && res.obligations !== undefined) {
      const hasAdapterCrash = res.crashes.length > 0;
      const boundRsAdapters: string[] = [];
      for (const c of area.header.clauses) {
        if (c.kind === 'binds_adapter' && clauseMatchesTarget(c.forTarget?.name, 'rust')) {
          boundRsAdapters.push(c.name.name);
        }
      }
      const selectedRsAdapters =
        selectedAdapters.length > 0 ? boundRsAdapters.filter(id => selectedAdapters.includes(id)) : boundRsAdapters;
      void hasAdapterCrash;
      void selectedRsAdapters;
      onObligationOutcomes(res.obligations);
    }
    allDiags.push(...res.diagnostics);
    crashes.push(...res.crashes);
    totalRuns += res.testsRun;
    if (onTelemetry !== undefined) onTelemetry({ concurrencyTrials: res.concurrencyTrials ?? 0 });
  }
  return totalRuns;
}
