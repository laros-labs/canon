/**
 * CLI host-layer {@link TargetHostRunner} abstraction decoupling `cmd-test.ts`,
 * `task-verify.ts`, `port-runner.ts`, `task-repro-binds.ts`, and `cmd-codegen.ts`
 * from hardcoded per-target switches while keeping `src/core/` 100% pure.
 */

import type {
  AreaEnv,
  CanonConfig,
  Diagnostic,
  DirectLineCoverageFile,
  FuzzRunSummary,
  ObligationOutcome,
  ProgramEnv,
  ReproEntry,
  SourceFileInput,
  TaskContractFile,
  V8CoveragePayload,
  WitnessFileInput,
} from '../core/index.ts';
import type { PortPlan } from '../core/glue/port-plan.ts';
import type { PortOpRunReport, PortProviderSpec } from '../targets/ts/port-test-runner.ts';
import { emitWorkspaceBindsBarrel } from './binds-barrel.ts';
import { resolveBuiltinTargetKey, type BuiltinTargetId } from './builtin-registry.ts';
import { executeTsAreasTestRun, type CanonTestTsHooks } from './target-select.ts';
import { executePythonAreasTestRun } from './test-python.ts';
import { executeRustAreasTestRun } from './test-rust.ts';

export interface TargetHostTestContext {
  readonly program: ProgramEnv;
  readonly contents: ReadonlyMap<string, string>;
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
  readonly inProcess?: boolean;
  readonly collectCodeCoverage?: boolean;
  readonly onV8Coverage?: (payload: V8CoveragePayload) => void;
  readonly onDirectCodeCoverage?: (files: readonly DirectLineCoverageFile[]) => void;
  readonly coverageGuided?: boolean;
  readonly fuzzCorpusMax?: number;
  readonly onFuzzSummaries?: (summaries: readonly FuzzRunSummary[]) => void;
  readonly progress?: boolean;
  readonly strictImportsOnly: boolean;
  readonly witnesses: readonly WitnessFileInput[];
  readonly hooks?: CanonTestTsHooks;
  readonly allDiags: Diagnostic[];
  readonly crashes: string[];
  readonly onResolvedW411: (areaName: string, resolved: readonly string[]) => void;
  readonly onObligationOutcomes?: (outcomes: readonly ObligationOutcome[]) => void;
  readonly onTelemetry: (t: { readonly concurrencyTrials: number }) => void;
}

export interface TargetHostPortContext {
  readonly area: AreaEnv;
  readonly program: ProgramEnv;
  readonly plans: readonly PortPlan[];
  readonly config: CanonConfig;
  readonly workspaceRoot: string;
  readonly providers: ReadonlyMap<string, PortProviderSpec>;
}

export interface TargetHostPortResult {
  readonly reports: readonly PortOpRunReport[];
  readonly diagnostics: readonly Diagnostic[];
  readonly testsRun: number;
}

export interface TargetHostReproContext {
  readonly contract: TaskContractFile;
  readonly headProgram: ProgramEnv;
  readonly baseSpecFiles: readonly SourceFileInput[];
  readonly config: CanonConfig;
  readonly workspaceRoot: string;
  readonly repoRoot: string;
  readonly baseSha: string;
  readonly taskFile: string;
  readonly draft?: boolean;
  readonly resolvedW411ByArea?: Map<string, Set<string>>;
  readonly onlyEntries: readonly ReproEntry[];
}

export interface TargetHostArtifactsContext {
  readonly program: ProgramEnv;
  readonly outDir: string;
  readonly baseDir: string;
}

/** Host-side execution runner for a language target (tests, port scenarios, binds repro, workspace artifacts). */
export interface TargetHostRunner {
  readonly id: BuiltinTargetId;
  readonly supportsMutationFuzz: boolean;
  runTests(ctx: TargetHostTestContext): Promise<number>;
  runPortScenarios?(ctx: TargetHostPortContext): Promise<TargetHostPortResult>;
  verifyRepro?(ctx: TargetHostReproContext): Promise<readonly Diagnostic[]>;
  emitWorkspaceArtifacts?(ctx: TargetHostArtifactsContext): readonly string[];
}

function directCov(ctx: TargetHostTestContext) {
  return ctx.collectCodeCoverage && ctx.onDirectCodeCoverage
    ? { collectCodeCoverage: true, onDirectCodeCoverage: ctx.onDirectCodeCoverage }
    : {};
}

function makeTsFamilyRunner(activeTarget: 'typescript' | 'javascript'): TargetHostRunner {
  return {
    id: activeTarget,
    supportsMutationFuzz: true,
    runTests: ctx =>
      executeTsAreasTestRun({
        ...ctx,
        activeTarget,
        ...(ctx.collectCodeCoverage && ctx.onV8Coverage ? { collectV8Coverage: true, onV8Coverage: ctx.onV8Coverage } : {}),
      }),
    ...(activeTarget === 'typescript'
      ? {
          async runPortScenarios(ctx: TargetHostPortContext): Promise<TargetHostPortResult> {
            const { runTsPortScenarios } = await import('../targets/ts/port-test-runner.ts');
            return runTsPortScenarios({
              area: ctx.area,
              program: ctx.program,
              plans: ctx.plans,
              providers: ctx.providers,
              codec: ctx.config.codec,
              ...(ctx.config.codegen.ts?.enum_strip_prefix !== undefined ? { enumStripPrefix: ctx.config.codegen.ts.enum_strip_prefix } : {}),
              ...(ctx.config.codegen.ts?.enum_prefixes !== undefined ? { enumPrefixes: ctx.config.codegen.ts.enum_prefixes } : {}),
            });
          },
        }
      : {}),
    verifyRepro: async ctx => (await import('./task-repro-binds.ts')).verifyTsFamilyBindsReproEntries({ ...ctx, activeTarget }),
    emitWorkspaceArtifacts(ctx) {
      const p = emitWorkspaceBindsBarrel(ctx.program, ctx.outDir, ctx.baseDir, activeTarget);
      return p !== null ? [p] : [];
    },
  };
}

const HOST_RUNNERS: Readonly<Record<BuiltinTargetId, TargetHostRunner>> = Object.freeze({
  typescript: makeTsFamilyRunner('typescript'),
  javascript: makeTsFamilyRunner('javascript'),
  python: {
    id: 'python',
    supportsMutationFuzz: false,
    runTests: ctx => executePythonAreasTestRun({ ...ctx, ...directCov(ctx) }),
    async runPortScenarios(ctx) {
      const pyCfg = (await import('../targets/python/py-exec.ts')).resolvePythonTargetConfig(ctx.config);
      return (await import('../targets/python/py-port-test-runner.ts')).runPythonPortScenarios({
        ...ctx,
        ...(pyCfg.python !== undefined ? { configuredPython: pyCfg.python } : {}),
      });
    },
    verifyRepro: async ctx => (await import('./task-repro-python.ts')).verifyPythonReproEntries({ ...ctx, mode: 'binds' }),
  },
  rust: {
    id: 'rust',
    supportsMutationFuzz: false,
    runTests: ctx => executeRustAreasTestRun({ ...ctx, ...directCov(ctx) }),
    verifyRepro: async ctx => (await import('./task-repro-rust.ts')).verifyRustReproEntries({ ...ctx, mode: 'binds' }),
  },
});

/** Resolves the host execution runner for a language target id or alias. */
export function getTargetHostRunner(targetId: string): TargetHostRunner | undefined {
  const key = resolveBuiltinTargetKey(targetId);
  return key !== undefined ? HOST_RUNNERS[key] : undefined;
}

/** Lists all registered built-in host target runners. */
export function listTargetHostRunners(): readonly TargetHostRunner[] {
  return Object.values(HOST_RUNNERS);
}
