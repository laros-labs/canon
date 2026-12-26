import {
  evaluateTransplantedBaseRepro,
  exampleUsesExternalBindsFn,
  exampleUsesExternalBindsFnForTarget,
  getOrLowerArea,
  makeDiagnostic,
  resolveWorkspaceTargets,
  verifySingleExample,
  type CanonConfig,
  type Diagnostic,
  type ExampleDecl,
  type ProgramEnv,
  type ReproEntry,
  type SourceFileInput,
  type TaskContractFile,
} from '../core/index.ts';
import { ensureCachedBaseWorktree } from './task-git.ts';
import { isPythonTargetId, isRustTargetId } from './workspace.ts';

/** Returns `true` when `entry` uses external TS bindings (`on binds`, or `on spec` with `binds fn` / `binds schema`). */
export function isBindsReproCandidate(
  entry: ReproEntry,
  headProgram: ProgramEnv,
  usesSchemaFn: (
    ex: ReturnType<typeof getOrLowerArea>['examples'][number],
    a: NonNullable<ReturnType<ProgramEnv['areas']['get']>>,
    p: ProgramEnv,
    fallback?: ProgramEnv,
    targetFilter?: string,
  ) => boolean,
  targetFilter?: string,
): boolean {
  if (entry.kind === 'law') return false;
  if (entry.target.kind !== 'binds' && entry.target.kind !== 'spec') return false;
  const headArea = headProgram.areas.get(entry.area);
  if (headArea === undefined) return false;
  const headIr = getOrLowerArea(headArea, headProgram);
  const headIrEx = headIr.examples.find(e => e.name === entry.exampleName);
  if (headIrEx === undefined) return entry.target.kind === 'binds';
  const usesFn =
    targetFilter !== undefined
      ? exampleUsesExternalBindsFnForTarget(headIrEx, headIr, headProgram, targetFilter)
      : exampleUsesExternalBindsFn(headIrEx, headIr, headProgram);
  return usesFn || usesSchemaFn(headIrEx, headArea, headProgram, undefined, targetFilter);
}

/**
 * Verifies `repro { example ... on binds }` and `on spec` examples that use `binds fn` or `binds schema`
 * against HEAD and cached `base` detached worktrees (`E703` / `E707` / `E708`).
 */
export async function verifyBindsReproEntries(params: {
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
}): Promise<readonly Diagnostic[]> {
  const { contract, headProgram, baseSpecFiles, config, workspaceRoot, repoRoot, baseSha, taskFile, draft, resolvedW411ByArea } = params;
  const hasBindsOrSpec = contract.repro.some(r => r.target.kind === 'binds' || r.target.kind === 'spec');
  if (!hasBindsOrSpec) return [];
  const { exampleUsesBoundSchema, loadBoundExternalFns, resolveTsTargetConfig, validateExampleBoundSchemas } =
    await import('../targets/ts/index.ts');
  void resolveTsTargetConfig(config);
  const wsTargets = resolveWorkspaceTargets(config);
  const wsHasPy = wsTargets.some(t => isPythonTargetId(t));
  const wsHasRs = wsTargets.some(t => isRustTargetId(t));
  const wsHasTs = wsTargets.some(t => !isPythonTargetId(t) && !isRustTargetId(t));
  const diags: Diagnostic[] = [];
  const pyEntries: ReproEntry[] = [];
  const rsEntries: ReproEntry[] = [];
  const tsEntries: ReproEntry[] = [];
  for (const r of contract.repro) {
    if (r.kind === 'law' || (r.target.kind !== 'binds' && r.target.kind !== 'spec')) continue;
    const forPy = wsHasPy && isBindsReproCandidate(r, headProgram, exampleUsesBoundSchema, 'python');
    const forRs = wsHasRs && isBindsReproCandidate(r, headProgram, exampleUsesBoundSchema, 'rust');
    const forTs = wsHasTs && isBindsReproCandidate(r, headProgram, exampleUsesBoundSchema, 'typescript');
    if (r.target.kind === 'binds' && !forPy && !forRs && !forTs) {
      diags.push(
        makeDiagnostic(
          'E703',
          taskFile,
          r.target.span,
          `Repro example ${r.area}::"${r.exampleName}" specifies "on binds" but neither calls external "binds fn" nor references a "binds schema" type; use "on spec" or "on adapter(...)" instead.`,
          { area: r.area },
        ),
      );
    } else {
      if (forPy) pyEntries.push(r);
      if (forRs) rsEntries.push(r);
      if (forTs) tsEntries.push(r);
    }
  }
  if (pyEntries.length > 0) {
    const { verifyPythonReproEntries } = await import('./task-repro-python.ts');
    diags.push(...(await verifyPythonReproEntries({ ...params, mode: 'binds', onlyEntries: pyEntries })));
  }
  if (rsEntries.length > 0) {
    const { verifyRustReproEntries } = await import('./task-repro-rust.ts');
    diags.push(...(await verifyRustReproEntries({ ...params, mode: 'binds', onlyEntries: rsEntries })));
  }
  if (tsEntries.length === 0) return diags;

  for (const entry of tsEntries) {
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

    const usesExtFn = exampleUsesExternalBindsFnForTarget(headIrEx, headIr, headProgram, 'typescript');
    const usesBoundSchema = exampleUsesBoundSchema(headIrEx, headArea, headProgram, undefined, 'typescript');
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

    let headCallExt:
      | (Parameters<typeof verifySingleExample>[6] extends infer O ? (O extends { callExternalFn?: infer F } ? F : never) : never)
      | undefined = undefined;
    if (usesExtFn) {
      const headLoadDiags: Diagnostic[] = [];
      const headLoaded = await loadBoundExternalFns({ area: headArea, program: headProgram, config, workspaceRoot }, headLoadDiags);
      if (exampleUsesExternalBindsFn(headIrEx, headIr, headProgram, headLoaded.failedFns) || headLoaded.callExternalFn === undefined) {
        const msg = headLoadDiags.map(d => d.message).join('; ') || 'missing bound export';
        diags.push(
          makeDiagnostic('E708', headArea.file, exAst.span, `HEAD bound function failed to load for repro "${entry.exampleName}": ${msg}`, {
            area: entry.area,
          }),
        );
        continue;
      }
      headCallExt = headLoaded.callExternalFn;
    }

    try {
      const headExDiags: Diagnostic[] = [];
      const headRes = verifySingleExample(headIrEx, headIr, headArea, headProgram, headExDiags, undefined, {
        ...(headCallExt !== undefined ? { callExternalFn: headCallExt } : {}),
        draft,
      });
      if (usesExtFn && !headRes.skippedW411 && resolvedW411ByArea !== undefined) {
        const set = resolvedW411ByArea.get(entry.area) ?? new Set<string>();
        set.add(`Example "${entry.exampleName}" skipped`);
        resolvedW411ByArea.set(entry.area, set);
      }
      if (!headRes.ok || headRes.skippedW411 || headExDiags.some(d => d.severity === 'error')) {
        diags.push(
          makeDiagnostic(
            'E708',
            headArea.file,
            exAst.span,
            `Repro example ${entry.area}::"${entry.exampleName}" fails on HEAD: ${headExDiags.map(d => d.message).join('; ')}`,
            { area: entry.area },
          ),
        );
        continue;
      }
      if (usesBoundSchema) {
        const schemaRes = await validateExampleBoundSchemas({
          irEx: headIrEx,
          irArea: headIr,
          area: headArea,
          program: headProgram,
          config,
          workspaceRoot,
          callExternalFn: headCallExt,
        });
        if (!schemaRes.ok) {
          diags.push(
            makeDiagnostic(
              'E708',
              headArea.file,
              exAst.span,
              `Repro example ${entry.area}::"${entry.exampleName}" fails schema validation on HEAD: ${schemaRes.message}`,
              { area: entry.area },
            ),
          );
          continue;
        }
      }
    } catch (err) {
      diags.push(
        makeDiagnostic(
          'E708',
          headArea.file,
          exAst.span,
          `Repro example ${entry.area}::"${entry.exampleName}" threw on HEAD: ${err instanceof Error ? err.message : String(err)}`,
          { area: entry.area },
        ),
      );
      continue;
    }

    const wt = ensureCachedBaseWorktree(workspaceRoot, repoRoot, baseSha);
    if (!wt.ok) {
      diags.push(makeDiagnostic('E703', taskFile, entry.span, wt.error, { area: entry.area }));
      continue;
    }

    const baseEval = evaluateTransplantedBaseRepro({ entry, headArea, headExampleAst: exAst, baseSpecFiles, baseSha, taskFile, draft });
    if (baseEval.kind === 'baseline_error') {
      diags.push(baseEval.diagnostic);
      continue;
    }
    if (baseEval.kind === 'example_static_fail') continue;
    const { program: baseProg, area: baseArea, irArea: baseIr, irEx: baseIrEx } = baseEval;

    let basePassed = false;
    let baselineErr: string | undefined;
    try {
      const baseExDiags: Diagnostic[] = [];
      let baseCallExt: typeof headCallExt = undefined;
      if (exampleUsesExternalBindsFnForTarget(baseIrEx, baseIr, baseProg, 'typescript')) {
        const baseLoadDiags: Diagnostic[] = [];
        const baseLoaded = await loadBoundExternalFns(
          { area: baseArea, program: baseProg, config, workspaceRoot: wt.baseWorkspaceRoot },
          baseLoadDiags,
        );
        if (exampleUsesExternalBindsFn(baseIrEx, baseIr, baseProg, baseLoaded.failedFns) || baseLoaded.callExternalFn === undefined) {
          baselineErr = baseLoadDiags.map(d => d.message).join('; ') || 'missing bound export on base';
        } else {
          baseCallExt = baseLoaded.callExternalFn;
          const baseRes = verifySingleExample(baseIrEx, baseIr, baseArea, baseProg, baseExDiags, undefined, {
            callExternalFn: baseCallExt,
            draft,
          });
          basePassed = baseRes.ok && !baseRes.skippedW411 && !baseExDiags.some(d => d.severity === 'error');
        }
      } else {
        const baseRes = verifySingleExample(baseIrEx, baseIr, baseArea, baseProg, baseExDiags, undefined, { draft });
        basePassed = baseRes.ok && !baseRes.skippedW411 && !baseExDiags.some(d => d.severity === 'error');
      }
      if (
        baselineErr === undefined &&
        basePassed &&
        (usesBoundSchema || exampleUsesBoundSchema(baseIrEx, baseArea, baseProg, headProgram, 'typescript'))
      ) {
        const baseSchemaRes = await validateExampleBoundSchemas({
          irEx: baseIrEx,
          irArea: baseIr,
          area: baseArea,
          program: baseProg,
          config,
          workspaceRoot: wt.baseWorkspaceRoot,
          callExternalFn: baseCallExt,
          fallbackProgram: headProgram,
        });
        if (!baseSchemaRes.ok) {
          if (baseSchemaRes.message.includes('Missing') || baseSchemaRes.message.includes('Failed to load')) {
            baselineErr = baseSchemaRes.message;
          } else {
            basePassed = false;
          }
        }
      }
    } catch (err) {
      baselineErr = err instanceof Error ? err.message : String(err);
    }

    if (baselineErr !== undefined) {
      diags.push(
        makeDiagnostic(
          'E703',
          taskFile,
          entry.span,
          `Baseline bindings failed at base (${baseSha.slice(0, 7)}) for repro ${entry.area}::"${entry.exampleName}": ${baselineErr}`,
          { area: entry.area },
        ),
      );
      continue;
    }

    if (basePassed) {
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
