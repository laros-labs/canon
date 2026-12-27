import {
  buildCanonicalTraceFromExample,
  clauseMatchesTarget,
  evaluateTransplantedBaseRepro,
  exampleUsesBoundSchema,
  exampleUsesExternalBindsFnForTarget,
  getOrLowerArea,
  makeDiagnostic,
  type AreaEnv,
  type CanonConfig,
  type CanonicalTrace,
  type Diagnostic,
  type ExampleDecl,
  type IrArea,
  type IrExample,
  type ProgramEnv,
  type ReproEntry,
  type SourceFileInput,
  type TaskContractFile,
} from '../core/index.ts';
import { ensureCachedBaseWorktree } from './task-git.ts';
import { isBindsReproCandidate } from './task-repro-binds.ts';

export type TargetReproParams =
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

export interface TargetReproBindsResult {
  readonly ok: boolean;
  readonly crashesOrLoadErr?: boolean;
  readonly msg: string;
  readonly resolvedW411: readonly string[];
}

export interface TargetReproDriver {
  readonly target: 'python' | 'rust';
  readonly displayName: string;
  readonly withTempDir: <T>(fn: (outDir: string) => Promise<T>) => Promise<T>;
  readonly emitOracles: (
    program: ProgramEnv,
    targetAreaName: string,
    outGenDir: string,
  ) => Promise<{ readonly oracleCode: string; readonly oracleFileName: string }>;
  readonly runAdapterTest: (opts: {
    readonly area: AreaEnv;
    readonly program: ProgramEnv;
    readonly config: CanonConfig;
    readonly workspaceRoot: string;
    readonly outGenDir: string;
    readonly oracleCode: string;
    readonly oracleFileName: string;
    readonly adapterClauseOverrideArea?: AreaEnv;
    readonly adapterId: string;
    readonly exampleName: string;
    readonly trace: CanonicalTrace;
    readonly draft?: boolean;
  }) => Promise<{ readonly crashes: readonly string[]; readonly diagnostics: readonly Diagnostic[] }>;
  readonly runBindsCheck: (opts: {
    readonly irEx: IrExample;
    readonly irArea: IrArea;
    readonly area: AreaEnv;
    readonly program: ProgramEnv;
    readonly config: CanonConfig;
    readonly workspaceRoot: string;
    readonly checkSchemas: boolean;
    readonly draft?: boolean;
    readonly fallbackProgram?: ProgramEnv;
  }) => Promise<TargetReproBindsResult>;
  readonly validateTraceDomain?: (
    entry: Exclude<ReproEntry, { readonly kind: 'law' }>,
    trace: CanonicalTrace,
    taskFile: string,
  ) => Diagnostic | null;
  readonly shouldEmitE707?: (basePasses: boolean, headPasses: boolean) => boolean;
  readonly separateBaseCrashAndE501?: boolean;
  readonly passFallbackProgramToBaseBinds?: boolean;
}

/**
 * Shared target-agnostic runner verifying `repro { example ... on adapter("<id>") | on binds }`
 * across HEAD and cached `base` worktrees for Python and Rust (`E703` / `E707` / `E708`).
 */
export async function verifyTargetReproEntries(
  params: TargetReproParams,
  driver: TargetReproDriver,
): Promise<readonly Diagnostic[]> {
  const { contract, headProgram, config, workspaceRoot, repoRoot, baseSha, taskFile, draft } = params;
  const shouldE707 = driver.shouldEmitE707 ?? ((basePasses: boolean) => basePasses);
  const diags: Diagnostic[] = [];

  if (params.mode === 'adapter') {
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
      const domainDiag = driver.validateTraceDomain?.(entry, built.trace, taskFile) ?? null;
      if (domainDiag !== null) {
        diags.push(domainDiag);
        continue;
      }
      if (
        !headArea.header.clauses.some(
          c => c.kind === 'binds_adapter' && c.name.name === adapterId && clauseMatchesTarget(c.forTarget?.name, driver.target),
        )
      ) {
        diags.push(
          makeDiagnostic('E708', headArea.file, exAst.span, `HEAD adapter "${adapterId}" not bound in area "${entry.area}".`, {
            area: entry.area,
          }),
        );
        continue;
      }
      await driver.withTempDir(async tmpOutDir => {
        const { oracleCode, oracleFileName } = await driver.emitOracles(headProgram, headArea.areaName, tmpOutDir);
        const headRes = await driver.runAdapterTest({
          area: headArea,
          program: headProgram,
          config,
          workspaceRoot,
          outGenDir: tmpOutDir,
          oracleCode,
          oracleFileName,
          adapterId,
          exampleName: entry.exampleName,
          trace: built.trace,
          draft,
        });
        const headPasses = headRes.crashes.length === 0 && !headRes.diagnostics.some(d => d.severity === 'error');
        if (!headPasses) {
          diags.push(
            makeDiagnostic(
              'E708',
              headArea.file,
              exAst.span,
              `Adapter "${adapterId}" fails repro "${entry.exampleName}" on HEAD: ${headRes.crashes[0] ?? headRes.diagnostics.map(d => d.message).join('; ')}`,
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
            c => c.kind === 'binds_adapter' && c.name.name === adapterId && clauseMatchesTarget(c.forTarget?.name, driver.target),
          )
        ) {
          return;
        }
        const baseRes = await driver.runAdapterTest({
          area: headArea,
          program: headProgram,
          config,
          workspaceRoot: wt.baseWorkspaceRoot,
          outGenDir: tmpOutDir,
          oracleCode,
          oracleFileName,
          adapterClauseOverrideArea: baseArea,
          adapterId,
          exampleName: entry.exampleName,
          trace: built.trace,
          draft,
        });
        if (driver.separateBaseCrashAndE501) {
          if (baseRes.crashes.length > 0) {
            diags.push(
              makeDiagnostic(
                'E703',
                taskFile,
                entry.span,
                `Baseline ${driver.displayName} adapter "${adapterId}" crashed at base (${baseSha.slice(0, 7)}) for repro "${entry.exampleName}": ${baseRes.crashes[0]}`,
                { area: entry.area },
              ),
            );
            return;
          }
          if (baseRes.diagnostics.some(d => d.code === 'E501')) {
            const msg = baseRes.diagnostics
              .filter(d => d.code === 'E501')
              .map(d => d.message)
              .join('; ');
            diags.push(
              makeDiagnostic(
                'E703',
                taskFile,
                entry.span,
                `Baseline ${driver.displayName} adapter "${adapterId}" failed to load at base (${baseSha.slice(0, 7)}) for repro "${entry.exampleName}": ${msg}`,
                { area: entry.area },
              ),
            );
            return;
          }
        } else if (baseRes.crashes.length > 0 || baseRes.diagnostics.some(d => d.code === 'E501')) {
          diags.push(
            makeDiagnostic(
              'E703',
              taskFile,
              entry.span,
              `Baseline ${driver.displayName} adapter "${adapterId}" failed at base (${baseSha.slice(0, 7)}) for repro "${entry.exampleName}": ${baseRes.crashes[0] ?? baseRes.diagnostics.map(d => d.message).join('; ')}`,
              { area: entry.area },
            ),
          );
          return;
        }
        const basePasses = !baseRes.diagnostics.some(d => d.severity === 'error');
        if (shouldE707(basePasses, headPasses)) {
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
    params.onlyEntries ?? contract.repro.filter(r => isBindsReproCandidate(r, headProgram, exampleUsesBoundSchema, driver.target));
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
    const usesExtFn = exampleUsesExternalBindsFnForTarget(headIrEx, headIr, headProgram, driver.target);
    const usesBoundSchema = exampleUsesBoundSchema(headIrEx, headArea, headProgram, undefined, driver.target);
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
    const headRes = await driver.runBindsCheck({
      irEx: headIrEx,
      irArea: headIr,
      area: headArea,
      program: headProgram,
      config,
      workspaceRoot,
      checkSchemas: usesBoundSchema,
      draft,
    });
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
    const baseRes = await driver.runBindsCheck({
      irEx: baseIrEx,
      irArea: baseIr,
      area: baseArea,
      program: baseProg,
      config,
      workspaceRoot: wt.baseWorkspaceRoot,
      checkSchemas: usesBoundSchema || exampleUsesBoundSchema(baseIrEx, baseArea, baseProg, headProgram, driver.target),
      draft,
      ...(driver.passFallbackProgramToBaseBinds ? { fallbackProgram: headProgram } : {}),
    });
    if (baseRes.crashesOrLoadErr) {
      diags.push(
        makeDiagnostic(
          'E703',
          taskFile,
          entry.span,
          `Baseline ${driver.displayName} bindings failed at base (${baseSha.slice(0, 7)}) for repro ${entry.area}::"${entry.exampleName}": ${baseRes.msg}`,
          { area: entry.area },
        ),
      );
      continue;
    }
    if (shouldE707(baseRes.ok, headRes.ok)) {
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
