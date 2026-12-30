import type { AnySpecAdapter, OracleModuleLike } from '../../core/adapter-step.ts';
import type { Endpoint } from '../../core/ast.ts';
import type { CanonConfig } from '../../core/config.ts';
import type { Diagnostic } from '../../core/diagnostics.ts';
import type { AreaEnv, ProgramEnv } from '../../core/env.ts';
import type { CoverageReport, ObligationOutcome } from '../../core/law-obligations.ts';
import type { V8CoveragePayload } from '../../core/coverage-summary.ts';
import type { FuzzRunSummary } from '../../core/fuzz-corpus.ts';

export interface LoadedBoundAdapter {
  readonly specName: string;
  readonly exportName: string;
  readonly moduleSpec: string;
  readonly endpoint: Endpoint;
  readonly adapter: AnySpecAdapter;
}

export interface AreaRunnerContext {
  readonly area: AreaEnv;
  readonly program: ProgramEnv;
  readonly config: CanonConfig;
  readonly activeTarget?: 'typescript' | 'javascript';
  readonly workspaceRoot: string;
  readonly oracle: OracleModuleLike;
  readonly oraclePath: string;
  readonly outGenDir?: string;
  readonly cliRuns?: number;
  readonly cliSeed?: number;
  readonly draft?: boolean;
  readonly progress?: boolean;
  readonly selectedAdapterIds?: readonly string[];
  readonly boundAdapters: readonly LoadedBoundAdapter[];
  readonly boundModuleCache?: Map<string, Record<string, unknown>>;
  readonly witnessCacheDir?: string;
  readonly disableWitnessCache?: boolean;
  readonly collectCoverage?: boolean;
  readonly coverageGuided?: boolean;
  readonly fuzzCorpusMax?: number;
  readonly takeV8CoverageDelta?: () => Promise<V8CoveragePayload | null>;
  readonly failFast?: boolean;
}

export interface SuiteRunSummary {
  readonly diagnostics: readonly Diagnostic[];
  readonly testsRun: number;
  readonly crashes: readonly string[];
  readonly resolvedW411Examples?: readonly string[];
  readonly actionsRun?: number;
  readonly queriesRun?: number;
  readonly concurrencyTrials?: number;
  readonly obligationOutcomes?: readonly ObligationOutcome[];
  readonly coverageReport?: CoverageReport;
  readonly fuzzSummary?: FuzzRunSummary;
}
