import {
  buildCanonicalTraceFromExample,
  clauseMatchesTarget,
  decodeWitness,
  evaluateTransplantedBaseRepro,
  exampleUsesBoundSchema,
  exampleUsesExternalBindsFnForTarget,
  getOrLowerArea,
  makeDiagnostic,
  type CanonConfig,
  type Diagnostic,
  type ExampleDecl,
  type ProgramEnv,
  type ReproEntry,
  type SourceFileInput,
  type TaskContractFile,
} from '../core/index.ts';
import { rsTaskReproDomainVerdict, rsTaskReproRedToGreenPolicy } from '../targets/rust/canon_rust.rules.canon.ts';
import { ensureCachedBaseWorktree } from './task-git.ts';
import { isBindsReproCandidate } from './task-repro-binds.ts';
import { emitAllRustOracles, runRsBindsCheck, withTempRsDir } from './task-repro-rust-helpers.ts';

export type RustReproParams =
  | {
      readonly mode: 'adapter';
      readonly contract: TaskContractFile;
      readonly onlyEntries?: readonly ReproEntry[];
      readonly headProgram: ProgramEnv;
      readonly baseProgram: ProgramEnv;
      readonly baseDiagnostics?: readonly Diagnostic[];
      readonly config: CanonConfig;
      readonly workspaceRoot: string;
      readonly repoRoot: string;
      readonly baseSha: string;
      readonly taskFile: string;
      readonly draft?: boolean;
    }
  | {
      readonly mode: 'binds';
      readonly contract: TaskContractFile;
      readonly onlyEntries?: readonly ReproEntry[];
      readonly headProgram: ProgramEnv;
      readonly baseSpecFiles: readonly SourceFileInput[];
      readonly config: CanonConfig;
      readonly workspaceRoot: string;
      readonly repoRoot: string;
      readonly baseSha: string;
      readonly taskFile: string;
      readonly draft?: boolean;
      readonly resolvedW411ByArea?: Map<string, Set<string>>;
    };

/**
 * Verifies Rust `repro { example ... on adapter("<id>") | on binds }` across HEAD
 * and cached `base` worktrees using `canon_rust`'s `rsTaskReproDomainVerdict` and
 * `rsTaskReproRedToGreenPolicy` rules (`E703` / `E707` / `E708`).
 */
export async function verifyRustReproEntries(params: RustReproParams): Promise<readonly Diagnostic[]> {
  const { contract, headProgram, config, workspaceRoot, repoRoot, baseSha, taskFile, draft } = params;
  const diags: Diagnostic[] = [];

  if (params.mode === 'adapter') {
    const { runRustAreaTests } = await import('../targets/rust/test-runner.ts');
    for (const entry of params.onlyEntries ?? contract.repro) {
      if (entry.target.kind !== 'adapter' || entry.kind === 'law') continue;
      const adapterId = entry.target.adapterId;
      const headArea = headProgram.areas.get(entry.area);
      const exAst = headArea?.spec.decls.find(d => d.kind === 'ExampleDecl' && d.name.value === entry.exampleName);
      if (headArea === undefined || exAst === undefined) {
        diags.push(
          makeDiagnostic('E703', taskFile, entry.span, `Repro example ${entry.area}::"${entry.exampleName}" not found in HEAD.`, {
            area: entry.area,
          }),
        );
        continue;
      }
      const headIrEx = getOrLowerArea(headArea, headProgram).examples.find(e => e.name === entry.exampleName);
      if (headIrEx === undefined) {
        diags.push(
          makeDiagnostic('E708', headArea.file, exAst.span, `Failed to lower repro example "${entry.exampleName}".`, { area: entry.area }),
        );
        continue;
      }
      const built = buildCanonicalTraceFromExample(headIrEx, headArea, headProgram, { draft });
      if (!built.ok) {
        diags.push(
          makeDiagnostic('E708', headArea.file, exAst.span, `Adapter repro example fails on HEAD: ${built.message}`, { area: entry.area }),
        );
        continue;
      }
      const decoded = decodeWitness({
        raw: {
          version: 1,
          obligationId: `repro:${entry.area}:${entry.exampleName}`,
          area: entry.area,
          law: entry.exampleName,
          mode: 'stateful',
          stateOrigin: 'init',
          guardFingerprint: `repro:${entry.area}:${entry.exampleName}`,
          trace: built.trace,
        },
        expectedFingerprint: `repro:${entry.area}:${entry.exampleName}`,
        expectedArea: entry.area,
        expectedLaw: entry.exampleName,
        handlesLive: true,
        traceLegal: true,
      });
      const domainStatus = rsTaskReproDomainVerdict(
        decoded.flags.fingerprintMatches,
        decoded.flags.argsInDomain,
        decoded.flags.handlesLive,
        true,
      );
      if (domainStatus !== 'task_repro_domain_ok') {
        diags.push(
          makeDiagnostic('E703', taskFile, entry.span, `Repro witness ${entry.area}::"${entry.exampleName}" failed domain validation (${domainStatus}).`, {
            area: entry.area,
          }),
        );
        continue;
      }
      if (
        !headArea.header.clauses.some(
          c => c.kind === 'binds_adapter' && c.name.name === adapterId && clauseMatchesTarget(c.forTarget?.name, 'rust'),
        )
      ) {
        diags.push(
          makeDiagnostic('E708', headArea.file, exAst.span, `HEAD adapter "${adapterId}" not bound in area "${entry.area}".`, {
            area: entry.area,
          }),
        );
        continue;
      }
      await withTempRsDir(async tmpOutDir => {
        const { oracleCode, oracleFileName } = await emitAllRustOracles(headProgram, headArea.areaName, tmpOutDir);
        const headRes = await runRustAreaTests({
          area: headArea,
          program: headProgram,
          config,
          workspaceRoot,
          outGenDir: tmpOutDir,
          oracleCode,
          oracleFileName,
          reproMode: 'witness-only',
          selectedAdapterIds: [adapterId],
          witnesses: [{ path: entry.exampleName, trace: built.trace }],
          ...(draft ? { draft: true } : {}),
        });
        const headPasses = headRes.crashes.length === 0 && !headRes.diagnostics.some((d: Diagnostic) => d.severity === 'error');
        if (!headPasses) {
          diags.push(
            makeDiagnostic(
              'E708',
              headArea.file,
              exAst.span,
              `Adapter "${adapterId}" fails repro "${entry.exampleName}" on HEAD: ${headRes.crashes[0] ?? headRes.diagnostics.map((d: Diagnostic) => d.message).join('; ')}`,
              { area: entry.area },
            ),
          );
          return;
        }
        const wt = ensureCachedBaseWorktree(workspaceRoot, repoRoot, baseSha);
        if (!wt.ok) {
          diags.push(makeDiagnostic('E703', taskFile, entry.span, wt.error, { area: entry.area }));
          return;
        }
        const baseArea = params.baseProgram.areas.get(entry.area);
        if (baseArea === undefined) {
          const baseErrs = (params.baseDiagnostics ?? []).filter(d => d.severity === 'error' && !d.code.startsWith('E4'));
          if (baseErrs.length > 0) {
            diags.push(
              makeDiagnostic(
                'E703',
                taskFile,
                entry.span,
                `Baseline spec error at "${baseSha.slice(0, 7)}" prevents evaluating repro ${entry.area}::"${entry.exampleName}": ${baseErrs.map(d => d.message).join('; ')}`,
                { area: entry.area },
              ),
            );
          }
          return;
        }
        if (
          !baseArea.header.clauses.some(
            c => c.kind === 'binds_adapter' && c.name.name === adapterId && clauseMatchesTarget(c.forTarget?.name, 'rust'),
          )
        ) {
          return;
        }
        const baseRes = await runRustAreaTests({
          area: headArea,
          program: headProgram,
          config,
          workspaceRoot: wt.baseWorkspaceRoot,
          outGenDir: tmpOutDir,
          oracleCode,
          oracleFileName,
          adapterClauseOverrideArea: baseArea,
          reproMode: 'witness-only',
          selectedAdapterIds: [adapterId],
          witnesses: [{ path: entry.exampleName, trace: built.trace }],
          ...(draft ? { draft: true } : {}),
        });
        if (baseRes.crashes.length > 0 || baseRes.diagnostics.some((d: Diagnostic) => d.code === 'E501')) {
          diags.push(
            makeDiagnostic(
              'E703',
              taskFile,
              entry.span,
              `Baseline Rust adapter "${adapterId}" failed at base (${baseSha.slice(0, 7)}) for repro "${entry.exampleName}": ${baseRes.crashes[0] ?? baseRes.diagnostics.map((d: Diagnostic) => d.message).join('; ')}`,
              { area: entry.area },
            ),
          );
          return;
        }
        const basePasses = !baseRes.diagnostics.some((d: Diagnostic) => d.severity === 'error');
        const verdict = rsTaskReproRedToGreenPolicy(basePasses, headPasses);
        if (verdict === 'rs_repro_base_passes_e707') {
          diags.push(
            makeDiagnostic(
              'E707',
              taskFile,
              entry.span,
              `Repro example ${entry.area}::"${entry.exampleName}" already passes on base adapter "${adapterId}" (${baseSha.slice(0, 7)}).`,
              { area: entry.area },
            ),
          );
        }
      });
    }
    return diags;
  }

  const bindsEntries =
    params.onlyEntries ?? contract.repro.filter(r => isBindsReproCandidate(r, headProgram, exampleUsesBoundSchema, 'rust'));
  for (const entry of bindsEntries) {
    if (entry.kind === 'law') continue;
    const headArea = headProgram.areas.get(entry.area);
    const exAst = headArea?.spec.decls.find((d): d is ExampleDecl => d.kind === 'ExampleDecl' && d.name.value === entry.exampleName);
    if (headArea === undefined || exAst === undefined) {
      if (entry.target.kind === 'binds') {
        diags.push(
          makeDiagnostic('E703', taskFile, entry.span, `Repro example ${entry.area}::"${entry.exampleName}" not found in HEAD.`, {
            area: entry.area,
          }),
        );
      }
      continue;
    }
    const headIr = getOrLowerArea(headArea, headProgram);
    const headIrEx = headIr.examples.find(e => e.name === entry.exampleName);
    if (headIrEx === undefined) {
      diags.push(
        makeDiagnostic('E708', headArea.file, exAst.span, `Repro example "${entry.exampleName}" could not be lowered on HEAD.`, {
          area: entry.area,
        }),
      );
      continue;
    }
    const usesExtFn = exampleUsesExternalBindsFnForTarget(headIrEx, headIr, headProgram, 'rust');
    const usesBoundSchema = exampleUsesBoundSchema(headIrEx, headArea, headProgram, undefined, 'rust');
    if (entry.target.kind === 'binds' && !usesExtFn && !usesBoundSchema) {
      diags.push(
        makeDiagnostic(
          'E703',
          taskFile,
          entry.target.span,
          `Repro example ${entry.area}::"${entry.exampleName}" specifies "on binds" but neither calls external "binds fn" nor references a "binds schema" type; use "on spec" or "on adapter(...)" instead.`,
          { area: entry.area },
        ),
      );
      continue;
    }
    const headRes = await runRsBindsCheck(headIrEx, headIr, headArea, headProgram, config, workspaceRoot, usesBoundSchema, draft);
    if (!headRes.ok) {
      diags.push(
        makeDiagnostic(
          'E708',
          headArea.file,
          exAst.span,
          `Repro example ${entry.area}::"${entry.exampleName}" fails on HEAD: ${headRes.msg}`,
          { area: entry.area },
        ),
      );
      continue;
    }
    if (usesExtFn && headRes.resolvedW411.includes(entry.exampleName) && params.resolvedW411ByArea !== undefined) {
      const set = params.resolvedW411ByArea.get(entry.area) ?? new Set<string>();
      set.add(`Example "${entry.exampleName}" skipped`);
      params.resolvedW411ByArea.set(entry.area, set);
    }
    const wt = ensureCachedBaseWorktree(workspaceRoot, repoRoot, baseSha);
    if (!wt.ok) {
      diags.push(makeDiagnostic('E703', taskFile, entry.span, wt.error, { area: entry.area }));
      continue;
    }
    const baseEval = evaluateTransplantedBaseRepro({
      entry,
      headArea,
      headExampleAst: exAst,
      baseSpecFiles: params.baseSpecFiles,
      baseSha,
      taskFile,
      draft,
    });
    if (baseEval.kind === 'baseline_error') {
      diags.push(baseEval.diagnostic);
      continue;
    }
    if (baseEval.kind === 'example_static_fail') continue;
    const { program: baseProg, area: baseArea, irArea: baseIr, irEx: baseIrEx } = baseEval;
    const baseRes = await runRsBindsCheck(
      baseIrEx,
      baseIr,
      baseArea,
      baseProg,
      config,
      wt.baseWorkspaceRoot,
      usesBoundSchema || exampleUsesBoundSchema(baseIrEx, baseArea, baseProg, headProgram, 'rust'),
      draft,
    );
    if (baseRes.crashesOrLoadErr) {
      diags.push(
        makeDiagnostic(
          'E703',
          taskFile,
          entry.span,
          `Baseline Rust bindings failed at base (${baseSha.slice(0, 7)}) for repro ${entry.area}::"${entry.exampleName}": ${baseRes.msg}`,
          { area: entry.area },
        ),
      );
      continue;
    }
    const verdict = rsTaskReproRedToGreenPolicy(baseRes.ok, headRes.ok);
    if (verdict === 'rs_repro_base_passes_e707') {
      diags.push(
        makeDiagnostic(
          'E707',
          taskFile,
          entry.span,
          `Repro example ${entry.area}::"${entry.exampleName}" already passes on base (${baseSha.slice(0, 7)}).`,
          { area: entry.area },
        ),
      );
    }
  }

  return diags;
}
