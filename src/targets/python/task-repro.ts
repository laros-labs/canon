import { mkdirSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import {
  buildCanonicalTraceFromExample,
  evaluateTransplantedBaseRepro,
  exampleUsesBoundSchema,
  exampleUsesExternalBindsFn,
  getOrLowerArea,
  makeDiagnostic,
  toPosixPath,
  verifySingleExample,
  type AreaEnv,
  type CanonConfig,
  type Diagnostic,
  type ExampleDecl,
  type ProgramEnv,
  type ReproEntry,
  type SourceFileInput,
  type TaskContractFile,
} from '../../core/index.ts';
import { pyModuleName } from './codegen/context.ts';
import { generatePythonOracleCode } from './emitter.ts';
import { collectPythonSchemaReproSamples } from './task-repro-wire.ts';
import { runPythonAreaTests } from './test-runner.ts';

function writePythonOraclesForProgram(program: ProgramEnv, outDir: string): Map<string, { fileName: string; code: string }> {
  mkdirSync(outDir, { recursive: true });
  const generated = new Map<string, { fileName: string; code: string }>();
  for (const area of program.areaOrder) {
    const fileName = `${pyModuleName(area.areaName)}.py`;
    const code = generatePythonOracleCode(area, program);
    generated.set(area.areaName, { fileName, code });
    writeFileSync(join(outDir, fileName), code, 'utf8');
  }
  return generated;
}

function toWorkspaceRelativeSpecPath(filePath: string, workspaceRoot: string): string {
  return isAbsolute(filePath) ? toPosixPath(relative(workspaceRoot, filePath)) : toPosixPath(filePath);
}

/** Verifies Python `repro { example ... on adapter("<id>") }` against HEAD and cached `base` worktrees. */
export async function verifyPythonAdapterReproEntries(params: {
  readonly contract: TaskContractFile;
  readonly headProgram: ProgramEnv;
  readonly baseProgram: ProgramEnv;
  readonly config: CanonConfig;
  readonly workspaceRoot: string;
  readonly repoRoot: string;
  readonly baseSha: string;
  readonly taskFile: string;
  readonly draft?: boolean;
  readonly ensureBaseWorktree: (ws: string, repo: string, sha: string) => { readonly ok: true; readonly worktreeDir: string; readonly baseWorkspaceRoot: string } | { readonly ok: false; readonly error: string };
}): Promise<readonly Diagnostic[]> {
  const { contract, headProgram, baseProgram, config, workspaceRoot, repoRoot, baseSha, taskFile, draft, ensureBaseWorktree } = params;
  const entries = contract.repro.filter((r) => r.target.kind === 'adapter');
  if (entries.length === 0) return [];

  const diags: Diagnostic[] = [];
  const headGenDir = resolve(workspaceRoot, config.project.gen_dir);
  const headOracles = writePythonOraclesForProgram(headProgram, headGenDir);

  for (const entry of entries) {
    if (entry.target.kind !== 'adapter') continue;
    const adapterId = entry.target.adapterId;
    const headArea = headProgram.areas.get(entry.area);
    const exAst = headArea?.spec.decls.find((d) => d.kind === 'ExampleDecl' && d.name.value === entry.exampleName);
    if (headArea === undefined || exAst === undefined) {
      diags.push(makeDiagnostic('E703', taskFile, entry.span, `Repro example ${entry.area}::"${entry.exampleName}" not found in HEAD.`, { area: entry.area }));
      continue;
    }

    const headIrEx = getOrLowerArea(headArea, headProgram).examples.find((e) => e.name === entry.exampleName);
    if (headIrEx === undefined) {
      diags.push(makeDiagnostic('E708', headArea.file, exAst.span, `Failed to lower repro example "${entry.exampleName}".`, { area: entry.area }));
      continue;
    }
    const built = buildCanonicalTraceFromExample(headIrEx, headArea, headProgram, { draft });
    if (!built.ok) {
      diags.push(makeDiagnostic('E708', headArea.file, exAst.span, `Adapter repro example fails on HEAD: ${built.message}`, { area: entry.area }));
      continue;
    }
    if (!headArea.header.clauses.some((c) => c.kind === 'binds_adapter' && c.name.name === adapterId)) {
      diags.push(makeDiagnostic('E708', headArea.file, exAst.span, `HEAD adapter "${adapterId}" is not bound in area "${entry.area}".`, { area: entry.area }));
      continue;
    }

    const oracle = headOracles.get(entry.area)!;
    const headRes = await runPythonAreaTests({
      area: headArea, program: headProgram, config, workspaceRoot, outGenDir: headGenDir,
      oracleCode: oracle.code, oracleFileName: oracle.fileName, selectedAdapterIds: [adapterId], draft,
      witnesses: [{ path: entry.exampleName, trace: built.trace }], onlyWitnesses: true,
    });
    if (headRes.crashes.length > 0 || headRes.testsRun === 0 || headRes.diagnostics.some((d) => d.severity === 'error')) {
      const msg = [...headRes.crashes, ...headRes.diagnostics.map((d) => d.message)].join('; ') || `Adapter "${adapterId}" failed repro.`;
      diags.push(makeDiagnostic('E708', headArea.file, exAst.span, `Python adapter "${adapterId}" fails repro "${entry.exampleName}" on HEAD: ${msg}`, { area: entry.area }));
      continue;
    }

    const wt = ensureBaseWorktree(workspaceRoot, repoRoot, baseSha);
    if (!wt.ok) {
      diags.push(makeDiagnostic('E703', taskFile, entry.span, wt.error, { area: entry.area }));
      continue;
    }

    const baseArea = baseProgram.areas.get(entry.area);
    const baseAdClause = baseArea?.header.clauses.find((c) => c.kind === 'binds_adapter' && c.name.name === adapterId);
    if (baseArea === undefined || baseAdClause === undefined) continue;

    const mergedClauses = [...headArea.header.clauses.filter((c) => c.kind !== 'binds_adapter'), baseAdClause];
    const baseReplayArea: AreaEnv = {
      ...headArea,
      file: toWorkspaceRelativeSpecPath(baseArea.file, workspaceRoot),
      header: { ...headArea.header, clauses: mergedClauses },
    };
    const baseRes = await runPythonAreaTests({
      area: baseReplayArea, program: headProgram, config,
      workspaceRoot: wt.baseWorkspaceRoot, outGenDir: headGenDir,
      oracleCode: oracle.code, oracleFileName: oracle.fileName, selectedAdapterIds: [adapterId], draft,
      witnesses: [{ path: entry.exampleName, trace: built.trace }], onlyWitnesses: true,
    });
    const setupErr = baseRes.diagnostics.find((d) => d.code === 'E501');
    if (baseRes.crashes.length > 0 || setupErr !== undefined || baseRes.testsRun === 0) {
      const detail = [...baseRes.crashes, ...(setupErr ? [setupErr.message] : [])].join('; ') || 'runner produced 0 runs';
      diags.push(makeDiagnostic('E703', taskFile, entry.span, `Baseline evaluation failed on base (${baseSha.slice(0, 7)}) for repro ${entry.area}::"${entry.exampleName}": ${detail}`, { area: entry.area }));
      continue;
    }
    const basePassed = !baseRes.diagnostics.some((d) => d.severity === 'error');
    if (basePassed) {
      diags.push(makeDiagnostic('E707', taskFile, entry.span, `Repro example ${entry.area}::"${entry.exampleName}" already passes on base adapter "${adapterId}" (${baseSha.slice(0, 7)}).`, { area: entry.area }));
    }
  }
  return diags;
}

/** Verifies Python `repro { example ... on binds }` and `on spec` examples referencing `binds fn`/`binds schema`. */
export async function verifyPythonBindsReproEntries(params: {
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
  readonly isBindsCandidate: (entry: ReproEntry, headProgram: ProgramEnv, fn: typeof exampleUsesBoundSchema) => boolean;
  readonly ensureBaseWorktree: (ws: string, repo: string, sha: string) => { readonly ok: true; readonly worktreeDir: string; readonly baseWorkspaceRoot: string } | { readonly ok: false; readonly error: string };
}): Promise<readonly Diagnostic[]> {
  const { contract, headProgram, baseSpecFiles, config, workspaceRoot, repoRoot, baseSha, taskFile, draft, resolvedW411ByArea, isBindsCandidate, ensureBaseWorktree } = params;
  const entries = contract.repro.filter((r) => isBindsCandidate(r, headProgram, exampleUsesBoundSchema));
  if (entries.length === 0) return [];

  const diags: Diagnostic[] = [];
  const headGenDir = resolve(workspaceRoot, config.project.gen_dir);
  const headOracles = writePythonOraclesForProgram(headProgram, headGenDir);

  for (const entry of entries) {
    const headArea = headProgram.areas.get(entry.area);
    const exAst = headArea?.spec.decls.find((d): d is ExampleDecl => d.kind === 'ExampleDecl' && d.name.value === entry.exampleName);
    if (headArea === undefined || exAst === undefined) {
      if (entry.target.kind === 'binds') diags.push(makeDiagnostic('E703', taskFile, entry.span, `Repro example ${entry.area}::"${entry.exampleName}" not found in HEAD.`, { area: entry.area }));
      continue;
    }

    const headIr = getOrLowerArea(headArea, headProgram);
    const headIrEx = headIr.examples.find((e) => e.name === entry.exampleName);
    if (headIrEx === undefined) {
      diags.push(makeDiagnostic('E708', headArea.file, exAst.span, `Repro example "${entry.exampleName}" could not be lowered on HEAD.`, { area: entry.area }));
      continue;
    }

    const usesExtFn = exampleUsesExternalBindsFn(headIrEx, headIr, headProgram);
    const usesBoundSchema = exampleUsesBoundSchema(headIrEx, headArea, headProgram);
    if (entry.target.kind === 'binds' && !usesExtFn && !usesBoundSchema) {
      diags.push(makeDiagnostic('E703', taskFile, entry.target.span, `Repro example ${entry.area}::"${entry.exampleName}" specifies "on binds" but neither calls external "binds fn" nor references a "binds schema" type.`, { area: entry.area }));
      continue;
    }

    if (usesExtFn) {
      const oracle = headOracles.get(entry.area)!;
      const headRes = await runPythonAreaTests({
        area: headArea, program: headProgram, config, workspaceRoot, outGenDir: headGenDir,
        oracleCode: oracle.code, oracleFileName: oracle.fileName, draft, onlyExampleName: entry.exampleName, schemaReproSamples: [],
      });
      if (headRes.crashes.length > 0 || headRes.testsRun === 0 || headRes.diagnostics.some((d) => d.severity === 'error')) {
        const msg = [...headRes.crashes, ...headRes.diagnostics.map((d) => d.message)].join('; ') || 'failed on HEAD';
        diags.push(makeDiagnostic('E708', headArea.file, exAst.span, `Repro example ${entry.area}::"${entry.exampleName}" fails on HEAD: ${msg}`, { area: entry.area }));
        continue;
      }
      if (resolvedW411ByArea !== undefined && headRes.resolvedW411Examples.includes(entry.exampleName)) {
        const set = resolvedW411ByArea.get(entry.area) ?? new Set<string>();
        set.add(`Example "${entry.exampleName}" skipped`);
        resolvedW411ByArea.set(entry.area, set);
      }
    } else {
      const headExDiags: Diagnostic[] = [];
      const headRes = verifySingleExample(headIrEx, headIr, headArea, headProgram, headExDiags, undefined, { draft });
      if (!headRes.ok || headRes.skippedW411 || headExDiags.some((d) => d.severity === 'error')) {
        diags.push(makeDiagnostic('E708', headArea.file, exAst.span, `Repro example ${entry.area}::"${entry.exampleName}" fails on HEAD: ${headExDiags.map((d) => d.message).join('; ')}`, { area: entry.area }));
        continue;
      }
      if (usesBoundSchema) {
        const schemaSamples = collectPythonSchemaReproSamples(headIrEx, headIr, headArea, headProgram, config);
        if (!schemaSamples.ok) {
          diags.push(makeDiagnostic('E708', headArea.file, exAst.span, `Repro example ${entry.area}::"${entry.exampleName}" fails schema validation on HEAD: ${schemaSamples.message}`, { area: entry.area }));
          continue;
        }
        if (schemaSamples.samples.length > 0) {
          const oracle = headOracles.get(entry.area)!;
          const pyRes = await runPythonAreaTests({
            area: headArea, program: headProgram, config, workspaceRoot, outGenDir: headGenDir,
            oracleCode: oracle.code, oracleFileName: oracle.fileName, draft, onlyExampleName: '__schema_only__', schemaReproSamples: schemaSamples.samples,
          });
          if (pyRes.crashes.length > 0 || pyRes.diagnostics.some((d) => d.severity === 'error')) {
            const msg = [...pyRes.crashes, ...pyRes.diagnostics.map((d) => d.message)].join('; ');
            diags.push(makeDiagnostic('E708', headArea.file, exAst.span, `Repro example ${entry.area}::"${entry.exampleName}" fails Python schema validation on HEAD: ${msg}`, { area: entry.area }));
            continue;
          }
        }
      }
    }

    const wt = ensureBaseWorktree(workspaceRoot, repoRoot, baseSha);
    if (!wt.ok) {
      diags.push(makeDiagnostic('E703', taskFile, entry.span, wt.error, { area: entry.area }));
      continue;
    }

    const baseEval = evaluateTransplantedBaseRepro({
      entry, headArea, headExampleAst: exAst, baseSpecFiles, baseSha, taskFile, draft,
    });
    if (baseEval.kind === 'baseline_error') {
      diags.push(baseEval.diagnostic);
      continue;
    }
    if (baseEval.kind === 'example_static_fail') continue;
    const { program: baseProg, area: baseArea, irArea: baseIr, irEx: baseIrEx } = baseEval;

    let basePassed = false;
    let baselineErr: string | undefined;
    try {
      if (exampleUsesExternalBindsFn(baseIrEx, baseIr, baseProg)) {
        const baseGenDir = resolve(wt.worktreeDir, '.canon/cache/repro-base-gen');
        const baseOracles = writePythonOraclesForProgram(baseProg, baseGenDir);
        const bo = baseOracles.get(entry.area)!;
        const basePy = await runPythonAreaTests({
          area: baseArea, program: baseProg, config, workspaceRoot: wt.baseWorkspaceRoot, outGenDir: baseGenDir,
          oracleCode: bo.code, oracleFileName: bo.fileName, draft, onlyExampleName: entry.exampleName, schemaReproSamples: [],
        });
        const setupDiag = basePy.diagnostics.find((d) => d.code === 'E501');
        if (basePy.crashes.length > 0 || setupDiag !== undefined || basePy.testsRun === 0) {
          baselineErr = [...basePy.crashes, ...(setupDiag ? [setupDiag.message] : [])].join('; ') || 'runner produced 0 runs';
        } else {
          basePassed = !basePy.diagnostics.some((d) => d.severity === 'error');
        }
      } else {
        const baseExDiags: Diagnostic[] = [];
        const bRes = verifySingleExample(baseIrEx, baseIr, baseArea, baseProg, baseExDiags, undefined, { draft });
        basePassed = bRes.ok && !bRes.skippedW411 && !baseExDiags.some((d) => d.severity === 'error');
        if (basePassed && (usesBoundSchema || exampleUsesBoundSchema(baseIrEx, baseArea, baseProg, headProgram))) {
          const baseSamples = collectPythonSchemaReproSamples(baseIrEx, baseIr, baseArea, baseProg, config, headProgram);
          if (!baseSamples.ok) basePassed = false;
          else if (baseSamples.samples.length > 0) {
            const baseGenDir = resolve(wt.worktreeDir, '.canon/cache/repro-base-gen');
            const baseOracles = writePythonOraclesForProgram(baseProg, baseGenDir);
            const bo = baseOracles.get(entry.area)!;
            const pyBase = await runPythonAreaTests({
              area: baseArea, program: baseProg, config, workspaceRoot: wt.baseWorkspaceRoot, outGenDir: baseGenDir,
              oracleCode: bo.code, oracleFileName: bo.fileName, draft, onlyExampleName: '__schema_only__', schemaReproSamples: baseSamples.samples,
            });
            const setupDiag = pyBase.diagnostics.find((d) => d.code === 'E501');
            if (pyBase.crashes.length > 0 || setupDiag !== undefined) {
              baselineErr = [...pyBase.crashes, ...(setupDiag ? [setupDiag.message] : [])].join('; ');
            } else if (pyBase.diagnostics.some((d) => d.severity === 'error')) {
              basePassed = false;
            }
          }
        }
      }
    } catch (err) {
      baselineErr = err instanceof Error ? err.message : String(err);
    }

    if (baselineErr !== undefined) {
      diags.push(makeDiagnostic('E703', taskFile, entry.span, `Baseline evaluation failed on base (${baseSha.slice(0, 7)}) for repro ${entry.area}::"${entry.exampleName}": ${baselineErr}`, { area: entry.area }));
    } else if (basePassed) {
      diags.push(makeDiagnostic('E707', taskFile, entry.span, `Repro example ${entry.area}::"${entry.exampleName}" already passes on base (${baseSha.slice(0, 7)}).`, { area: entry.area }));
    }
  }
  return diags;
}
