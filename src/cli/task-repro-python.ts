import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  collectCalledBindsFnEndpointKeys,
  exampleUsesExternalBindsFnForTarget,
  verifySingleExample,
  type AreaEnv,
  type CanonConfig,
  type Diagnostic,
  type IrArea,
  type IrExample,
  type ProgramEnv,
} from '../core/index.ts';
import { pyModuleName } from '../targets/python/codegen/context.ts';
import { generatePythonOracleCode } from '../targets/python/emitter.ts';
import { resolvePythonExecutable, resolvePythonTargetConfig } from '../targets/python/py-exec.ts';
import { runPythonAreaTests } from '../targets/python/test-runner.ts';
import { collectExampleSchemaTargets, groupExampleSchemaWireSamples } from './task-repro-python-wire.ts';
import { verifyTargetReproEntries, type TargetReproBindsResult, type TargetReproParams } from './task-repro-runner.ts';

export type PythonReproParams = TargetReproParams;

async function withTempPyDir<T>(fn: (outDir: string) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), 'canon-py-repro-'));
  try {
    return await fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function emitAllPythonOracles(program: ProgramEnv, targetAreaName: string, outGenDir: string) {
  let oracleCode = '',
    oracleFileName = '';
  for (const a of program.areaOrder) {
    const fileName = `${pyModuleName(a.areaName)}.py`,
      code = generatePythonOracleCode(a, program);
    writeFileSync(join(outGenDir, fileName), code, 'utf8');
    if (a.areaName === targetAreaName) {
      oracleCode = code;
      oracleFileName = fileName;
    }
  }
  return { oracleCode, oracleFileName };
}

async function runPyBindsCheck(
  irEx: IrExample,
  irArea: IrArea,
  area: AreaEnv,
  program: ProgramEnv,
  config: CanonConfig,
  wsRoot: string,
  pyBin: string,
  checkSchemas: boolean,
  draft?: boolean,
  fallbackProgram?: ProgramEnv,
): Promise<TargetReproBindsResult> {
  return withTempPyDir(async tmpDir => {
    if (exampleUsesExternalBindsFnForTarget(irEx, irArea, program, 'python')) {
      const { oracleCode, oracleFileName } = emitAllPythonOracles(program, area.areaName, tmpDir);
      const calledFnEndpoints = collectCalledBindsFnEndpointKeys(irEx, irArea, program, 'python');
      const schemaTargets = checkSchemas
        ? collectExampleSchemaTargets(irEx, program, fallbackProgram).filter(
            t => !calledFnEndpoints.has(`${t.ownerArea.file}::${t.clause.endpoint.module.value}::${t.clause.endpoint.exportName.name}`),
          )
        : [];
      const extraSchemaClauses = schemaTargets
        .filter(t => !area.header.clauses.includes(t.clause))
        .map(t => ({ ownerArea: t.ownerArea, clause: t.clause }));
      const onlySchemaNames = schemaTargets.map(t => t.typeName);
      const res = await runPythonAreaTests({
        area,
        program,
        config,
        workspaceRoot: wsRoot,
        outGenDir: tmpDir,
        oracleCode,
        oracleFileName,
        reproMode: 'binds-example-only',
        onlyExampleName: irEx.name,
        onlySchemaNames,
        ...(extraSchemaClauses.length > 0 ? { extraSchemaClauses } : {}),
        draft,
        pythonBinOverride: pyBin,
      });
      const badLoad = res.crashes.length > 0 || res.diagnostics.some(d => d.code === 'E501');
      return {
        ok: !badLoad && !res.diagnostics.some(d => d.severity === 'error'),
        ...(badLoad ? { crashesOrLoadErr: true } : {}),
        msg: res.crashes[0] ?? res.diagnostics.map(d => d.message).join('; '),
        resolvedW411: res.resolvedW411Examples,
      };
    }
    const exDiags: Diagnostic[] = [];
    const specRes = verifySingleExample(irEx, irArea, area, program, exDiags, undefined, { draft });
    if (!specRes.ok || specRes.skippedW411 || exDiags.some(d => d.severity === 'error'))
      return { ok: false, msg: exDiags.map(d => d.message).join('; '), resolvedW411: [] };
    if (!checkSchemas) return { ok: true, msg: '', resolvedW411: [] };
    const samples = groupExampleSchemaWireSamples(irEx, irArea, area, program, config, fallbackProgram);
    if (!samples.ok) return { ok: false, msg: samples.message, resolvedW411: [] };
    for (const b of samples.byArea.values()) {
      const targetArea =
        b.extraClauses.length > 0
          ? { ...b.area, header: { ...b.area.header, clauses: [...b.area.header.clauses, ...b.extraClauses] } }
          : b.area;
      const { oracleCode, oracleFileName } = emitAllPythonOracles(program, b.area.areaName, tmpDir);
      const res = await runPythonAreaTests({
        area: targetArea,
        program,
        config,
        workspaceRoot: wsRoot,
        outGenDir: tmpDir,
        oracleCode,
        oracleFileName,
        reproMode: 'binds-example-only',
        onlyExampleName: '__none__',
        onlySchemaNames: Object.keys(b.bySchema),
        customWireSamplesBySchema: b.bySchema,
        draft,
        pythonBinOverride: pyBin,
      });
      if (res.crashes.length > 0 || res.diagnostics.some(d => d.code === 'E501'))
        return {
          ok: false,
          crashesOrLoadErr: true,
          msg: res.crashes[0] ?? res.diagnostics.map(d => d.message).join('; '),
          resolvedW411: [],
        };
      if (res.diagnostics.some(d => d.severity === 'error'))
        return { ok: false, msg: res.diagnostics.map(d => d.message).join('; '), resolvedW411: [] };
    }
    return { ok: true, msg: '', resolvedW411: [] };
  });
}

/** Verifies Python `repro { example ... on adapter("<id>") | on binds }` across HEAD and cached `base` worktrees. */
export async function verifyPythonReproEntries(params: PythonReproParams): Promise<readonly Diagnostic[]> {
  const pyBin = resolvePythonExecutable(params.workspaceRoot, resolvePythonTargetConfig(params.config).python);
  return verifyTargetReproEntries(params, {
    target: 'python',
    displayName: 'Python',
    withTempDir: withTempPyDir,
    emitOracles: async (program, areaName, outGenDir) => emitAllPythonOracles(program, areaName, outGenDir),
    runAdapterTest: opts =>
      runPythonAreaTests({
        area: opts.area,
        program: opts.program,
        config: opts.config,
        workspaceRoot: opts.workspaceRoot,
        outGenDir: opts.outGenDir,
        oracleCode: opts.oracleCode,
        oracleFileName: opts.oracleFileName,
        ...(opts.adapterClauseOverrideArea !== undefined ? { adapterClauseOverrideArea: opts.adapterClauseOverrideArea } : {}),
        reproMode: 'witness-only',
        selectedAdapterIds: [opts.adapterId],
        witnesses: [{ path: opts.exampleName, trace: opts.trace }],
        draft: opts.draft,
        pythonBinOverride: pyBin,
      }),
    runBindsCheck: opts =>
      runPyBindsCheck(
        opts.irEx,
        opts.irArea,
        opts.area,
        opts.program,
        opts.config,
        opts.workspaceRoot,
        pyBin,
        opts.checkSchemas,
        opts.draft,
        opts.fallbackProgram,
      ),
    separateBaseCrashAndE501: true,
    passFallbackProgramToBaseBinds: true,
  });
}
