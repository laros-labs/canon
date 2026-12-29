/**
 * CLI orchestration for `canon test` port scenarios (TS & Python) and `--port-provider`.
 * Keeps `src/cli/cmd-test.ts` compact and <= 600 lines.
 */

import { resolve } from 'node:path';
import { buildAreaPortPlans } from '../core/checker/port-check.ts';
import type { CanonConfig } from '../core/config.ts';
import type { Diagnostic } from '../core/diagnostics.ts';
import type { ProgramEnv } from '../core/env.ts';
import { canonicalTargetId } from '../core/target.ts';
import { resolvePythonTargetConfig } from '../targets/python/py-exec.ts';
import { runPythonPortScenarios } from '../targets/python/py-port-test-runner.ts';
import type { PortOpRunReport, PortProviderSpec } from '../targets/ts/port-test-runner.ts';

export type { PortOpRunReport, PortProviderSpec };

/** Parses repeatable `--port-provider <Port>=<path>::<export>` CLI flags. */
export function parsePortProviderFlags(
  rawValues: readonly string[] | undefined,
  cwd: string,
): { readonly ok: true; readonly providers: ReadonlyMap<string, PortProviderSpec> } | { readonly ok: false; readonly error: string } {
  const map = new Map<string, PortProviderSpec>();
  if (rawValues === undefined) return { ok: true, providers: map };
  for (const raw of rawValues) {
    const eqIdx = raw.indexOf('=');
    if (eqIdx <= 0) {
      return { ok: false, error: `"--port-provider" expects <Port>=<path>::<export> (got "${raw}")` };
    }
    const port = raw.slice(0, eqIdx).trim();
    const rhs = raw.slice(eqIdx + 1).trim();
    const sepIdx = rhs.lastIndexOf('::');
    if (port.length === 0 || sepIdx <= 0 || sepIdx + 2 >= rhs.length) {
      return { ok: false, error: `"--port-provider" expects <Port>=<path>::<export> (got "${raw}")` };
    }
    const modPath = rhs.slice(0, sepIdx).trim();
    const exportName = rhs.slice(sepIdx + 2).trim();
    if (modPath.length === 0 || exportName.length === 0) {
      return { ok: false, error: `"--port-provider" requires non-empty path and export name (got "${raw}")` };
    }
    map.set(port, { port, modulePath: resolve(cwd, modPath), exportName });
  }
  return { ok: true, providers: map };
}

/** Runs port scenario verification across all active areas declaring `port`s on TS/Python targets. */
export async function runCliPortScenarios(params: {
  readonly program: ProgramEnv;
  readonly activeAreaNames: ReadonlySet<string>;
  readonly activeTargets: readonly string[];
  readonly config: CanonConfig;
  readonly workspaceRoot: string;
  readonly providers: ReadonlyMap<string, PortProviderSpec>;
}): Promise<{ readonly reports: readonly PortOpRunReport[]; readonly diagnostics: readonly Diagnostic[]; readonly testsRun: number }> {
  const { program, activeAreaNames, activeTargets, config, workspaceRoot, providers } = params;
  const reports: PortOpRunReport[] = [];
  const diagnostics: Diagnostic[] = [];
  let testsRun = 0;

  const hasTs = activeTargets.some(t => canonicalTargetId(t) === 'typescript');
  const hasPy = activeTargets.some(t => canonicalTargetId(t) === 'python');
  if (!hasTs && !hasPy) return { reports, diagnostics, testsRun };

  const pyCfg = hasPy ? resolvePythonTargetConfig(config) : undefined;
  const tsProviders = new Map<string, PortProviderSpec>();
  const pyProviders = new Map<string, PortProviderSpec>();
  for (const [port, spec] of providers) {
    if (spec.modulePath.endsWith('.py')) pyProviders.set(port, spec);
    else tsProviders.set(port, spec);
  }

  for (const areaName of activeAreaNames) {
    const area = program.areas.get(areaName);
    if (area === undefined) continue;
    const plans = [...buildAreaPortPlans(area, program, []).values()];
    if (plans.length === 0) continue;

    if (hasTs) {
      const { runTsPortScenarios } = await import('../targets/ts/port-test-runner.ts');
      const res = runTsPortScenarios({
        area,
        program,
        plans,
        providers: tsProviders,
        codec: config.codec,
        ...(config.codegen.ts?.enum_strip_prefix !== undefined ? { enumStripPrefix: config.codegen.ts.enum_strip_prefix } : {}),
        ...(config.codegen.ts?.enum_prefixes !== undefined ? { enumPrefixes: config.codegen.ts.enum_prefixes } : {}),
      });
      reports.push(...res.reports);
      diagnostics.push(...res.diagnostics);
      testsRun += res.testsRun;
    }
    if (hasPy) {
      const res = runPythonPortScenarios({
        area,
        program,
        plans,
        providers: pyProviders,
        workspaceRoot,
        ...(pyCfg?.python !== undefined ? { configuredPython: pyCfg.python } : {}),
      });
      reports.push(...res.reports);
      diagnostics.push(...res.diagnostics);
      testsRun += res.testsRun;
    }
  }
  return { reports, diagnostics, testsRun };
}

/** Formats `canon test --json` output when port scenarios ran (preserves existing shape when empty). */
export function formatPortTestJsonOutput(params: {
  readonly diagnostics: readonly Diagnostic[];
  readonly portReports: readonly PortOpRunReport[];
  readonly coverageReport?: unknown;
}): string {
  return JSON.stringify(
    {
      diagnostics: params.diagnostics,
      ...(params.coverageReport !== undefined ? { coverageReport: params.coverageReport } : {}),
      portResults: params.portReports,
    },
    null,
    2,
  );
}

/** Formats concise human summary lines explicitly labeling simulated fake schedules vs live providers. */
export function formatPortRunnerSummary(reports: readonly PortOpRunReport[]): string {
  if (reports.length === 0) return '';
  const fakeCount = reports.filter(r => r.evidence === 'port_fake_schedule').length;
  const liveCount = reports.filter(r => r.evidence === 'live_port_provider').length;
  const parts: string[] = [];
  if (liveCount > 0) parts.push(`${liveCount} live_port_provider`);
  if (fakeCount > 0) parts.push(`${fakeCount} port_fake_schedule (simulated)`);
  return `ports: ${reports.length} op(s) [${parts.join(', ')}]`;
}
