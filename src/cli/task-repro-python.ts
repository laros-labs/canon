import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildCanonicalTraceFromExample,
  clauseMatchesTarget,
  collectBoundSchemaTargets,
  collectCalledBindsFnEndpointKeys,
  collectExampleEvaluatedValues,
  collectMatchingSchemaValues,
  evaluateTransplantedBaseRepro,
  exampleUsesBoundSchema,
  exampleUsesExternalBindsFnForTarget,
  extractRawCodecOpts,
  getOrLowerArea,
  makeDiagnostic,
  mergeCodecOptions,
  parseAstCodecOpts,
  resolveFieldOptionMode,
  resolveWireFieldName,
  resolveWireMemberName,
  unwrapType,
  verifySingleExample,
  type AreaEnv,
  type BoundSchemaTarget,
  type CanonConfig,
  type CanonValue,
  type CodecOptions,
  type Diagnostic,
  type ExampleDecl,
  type IrArea,
  type IrExample,
  type ProgramEnv,
  type ReproEntry,
  type SemType,
  type SourceFileInput,
  type TaskContractFile,
} from '../core/index.ts';
import { pyModuleName } from '../targets/python/codegen/context.ts';
import { generatePythonOracleCode } from '../targets/python/emitter.ts';
import { resolvePythonExecutable, resolvePythonTargetConfig } from '../targets/python/py-exec.ts';
import { runPythonAreaTests } from '../targets/python/test-runner.ts';
import { ensureCachedBaseWorktree } from './task-git.ts';
import { isBindsReproCandidate } from './task-repro-binds.ts';

type BindsSchemaClause = BoundSchemaTarget['clause'];

export type PythonReproParams =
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

function canonValToPyWire(v: CanonValue, type: SemType, opts: CodecOptions): unknown {
  const u = unwrapType(type);
  switch (v.kind) {
    case 'unit':
      return null;
    case 'bool':
    case 'string':
      return v.value;
    case 'int':
      return { $int: v.value.toString() };
    case 'timestamp':
      return opts.wire === 'string' ? v.ticks.toString() : { $int: v.ticks.toString() };
    case 'duration':
      return { $int: v.ticks.toString() };
    case 'enum':
    case 'lattice':
      return resolveWireMemberName(v.member, opts);
    case 'handle':
      return `${v.entityKind}#${v.id}`;
    case 'opaque_val':
      return v.id;
    case 'opaque':
      return v.typeLabel;
    case 'option':
      return v.value === null ? null : canonValToPyWire(v.value, u.kind === 'option' ? u.elem : type, opts);
    case 'result':
      return { ok: v.ok, value: canonValToPyWire(v.value, u.kind === 'result' ? (v.ok ? u.ok : u.err) : type, opts) };
    case 'set':
    case 'list':
      return v.elements.map(e => canonValToPyWire(e, u.kind === 'list' || u.kind === 'set' ? u.elem : type, opts));
    case 'tuple':
      return v.elements.map((e, i) => canonValToPyWire(e, u.kind === 'tuple' ? (u.elems[i] ?? type) : type, opts));
    case 'map':
      return {
        $map: v.entries.map(e => [
          canonValToPyWire(e.key, u.kind === 'map' ? u.key : type, opts),
          canonValToPyWire(e.value, u.kind === 'map' ? u.value : type, opts),
        ]),
      };
    case 'union': {
      const ats = u.kind === 'union' ? (u.variants.get(v.variant) ?? []) : [];
      const args = v.args.map((a, i) => canonValToPyWire(a, ats[i] ?? type, opts));
      return args.length > 0 ? { kind: v.variant, args } : { kind: v.variant };
    }
    case 'record': {
      const out: Record<string, unknown> = {};
      for (const f of v.fields) {
        const ft = u.kind === 'record' ? (u.fields.get(f.name) ?? type) : type;
        const wf = resolveWireFieldName(f.name, opts);
        if (
          unwrapType(ft).kind === 'option' &&
          f.value.kind === 'option' &&
          f.value.value === null &&
          ['omit', 'undefined'].includes(resolveFieldOptionMode(f.name, wf, opts))
        )
          continue;
        out[wf] = canonValToPyWire(f.value, ft, opts);
      }
      return out;
    }
  }
}

function groupExampleSchemaWireSamples(
  irEx: IrExample,
  irArea: IrArea,
  area: AreaEnv,
  program: ProgramEnv,
  config: CanonConfig,
  fallbackProgram?: ProgramEnv,
) {
  const evaluated = collectExampleEvaluatedValues(irEx, irArea, area, program);
  if (!evaluated.ok) return evaluated;
  const byArea = new Map<
    string,
    { readonly area: AreaEnv; readonly bySchema: Record<string, unknown[]>; readonly extraClauses: BindsSchemaClause[] }
  >();
  for (const item of evaluated.values) {
    for (const target of collectBoundSchemaTargets(item.type, program, fallbackProgram, 'python')) {
      const matches: { readonly val: CanonValue; readonly type: SemType }[] = [];
      collectMatchingSchemaValues(item.val, item.type, target.ownerArea.areaName, target.typeName, matches);
      if (matches.length === 0) continue;
      const opts = mergeCodecOptions(
        config.codec,
        parseAstCodecOpts(extractRawCodecOpts(target.ownerArea.header.clauses.find(c => c.kind === 'codec'))),
        parseAstCodecOpts(extractRawCodecOpts(target.clause)),
      );
      let b = byArea.get(target.ownerArea.areaName);
      if (b === undefined) {
        b = { area: target.ownerArea, bySchema: {}, extraClauses: [] };
        byArea.set(target.ownerArea.areaName, b);
      }
      if (!target.ownerArea.header.clauses.includes(target.clause) && !b.extraClauses.includes(target.clause))
        b.extraClauses.push(target.clause);
      b.bySchema[target.typeName] = [...(b.bySchema[target.typeName] ?? []), ...matches.map(m => canonValToPyWire(m.val, m.type, opts))];
    }
  }
  return { ok: true as const, byArea };
}

function collectExampleSchemaTargets(irEx: IrExample, program: ProgramEnv, fallbackProgram?: ProgramEnv): BoundSchemaTarget[] {
  const seen = new Set<string>();
  const out: BoundSchemaTarget[] = [];
  const addType = (t: SemType | undefined) => {
    if (t === undefined) return;
    for (const target of collectBoundSchemaTargets(t, program, fallbackProgram, 'python')) {
      const k = `${target.ownerArea.areaName}::${target.typeName}`;
      if (!seen.has(k)) {
        seen.add(k);
        out.push(target);
      }
    }
  };
  for (const g of irEx.givens) if (g.kind !== 'create') addType(g.type);
  for (const st of irEx.stmts) {
    if (st.kind === 'let') addType(st.declaredType ?? st.type);
    else if (st.kind === 'step' && st.bind !== undefined) addType(st.bind.type);
  }
  return out;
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
): Promise<{
  readonly ok: boolean;
  readonly crashesOrImportErr?: boolean;
  readonly msg: string;
  readonly resolvedW411: readonly string[];
}> {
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
        ...(badLoad ? { crashesOrImportErr: true } : {}),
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
          crashesOrImportErr: true,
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
  const { contract, headProgram, config, workspaceRoot, repoRoot, baseSha, taskFile, draft } = params;
  const pyBin = resolvePythonExecutable(workspaceRoot, resolvePythonTargetConfig(config).python);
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
      if (
        !headArea.header.clauses.some(
          c => c.kind === 'binds_adapter' && c.name.name === adapterId && clauseMatchesTarget(c.forTarget?.name, 'python'),
        )
      ) {
        diags.push(
          makeDiagnostic('E708', headArea.file, exAst.span, `HEAD adapter "${adapterId}" not bound in area "${entry.area}".`, {
            area: entry.area,
          }),
        );
        continue;
      }
      await withTempPyDir(async tmpOutDir => {
        const { oracleCode, oracleFileName } = emitAllPythonOracles(headProgram, headArea.areaName, tmpOutDir);
        const headRes = await runPythonAreaTests({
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
          draft,
          pythonBinOverride: pyBin,
        });
        if (headRes.crashes.length > 0 || headRes.diagnostics.some(d => d.severity === 'error')) {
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
            c => c.kind === 'binds_adapter' && c.name.name === adapterId && clauseMatchesTarget(c.forTarget?.name, 'python'),
          )
        )
          return;
        const baseRes = await runPythonAreaTests({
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
          draft,
          pythonBinOverride: pyBin,
        });
        if (baseRes.crashes.length > 0) {
          diags.push(
            makeDiagnostic(
              'E703',
              taskFile,
              entry.span,
              `Baseline Python adapter "${adapterId}" crashed at base (${baseSha.slice(0, 7)}) for repro "${entry.exampleName}": ${baseRes.crashes[0]}`,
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
              `Baseline Python adapter "${adapterId}" failed to load at base (${baseSha.slice(0, 7)}) for repro "${entry.exampleName}": ${msg}`,
              { area: entry.area },
            ),
          );
          return;
        }
        if (!baseRes.diagnostics.some(d => d.severity === 'error'))
          diags.push(
            makeDiagnostic(
              'E707',
              taskFile,
              entry.span,
              `Repro example ${entry.area}::"${entry.exampleName}" already passes on base adapter "${adapterId}" (${baseSha.slice(0, 7)}).`,
              { area: entry.area },
            ),
          );
      });
    }
    return diags;
  }

  const bindsEntries =
    params.onlyEntries ?? contract.repro.filter(r => isBindsReproCandidate(r, headProgram, exampleUsesBoundSchema, 'python'));
  for (const entry of bindsEntries) {
    if (entry.kind === 'law') continue;
    const headArea = headProgram.areas.get(entry.area);
    const exAst = headArea?.spec.decls.find((d): d is ExampleDecl => d.kind === 'ExampleDecl' && d.name.value === entry.exampleName);
    if (headArea === undefined || exAst === undefined) {
      if (entry.target.kind === 'binds')
        diags.push(
          makeDiagnostic('E703', taskFile, entry.span, `Repro example ${entry.area}::"${entry.exampleName}" not found in HEAD.`, {
            area: entry.area,
          }),
        );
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
    const usesExtFn = exampleUsesExternalBindsFnForTarget(headIrEx, headIr, headProgram, 'python');
    const usesBoundSchema = exampleUsesBoundSchema(headIrEx, headArea, headProgram, undefined, 'python');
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
    const headRes = await runPyBindsCheck(headIrEx, headIr, headArea, headProgram, config, workspaceRoot, pyBin, usesBoundSchema, draft);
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
    const baseRes = await runPyBindsCheck(
      baseIrEx,
      baseIr,
      baseArea,
      baseProg,
      config,
      wt.baseWorkspaceRoot,
      pyBin,
      usesBoundSchema || exampleUsesBoundSchema(baseIrEx, baseArea, baseProg, headProgram, 'python'),
      draft,
      headProgram,
    );
    if (baseRes.crashesOrImportErr) {
      diags.push(
        makeDiagnostic(
          'E703',
          taskFile,
          entry.span,
          `Baseline Python bindings failed at base (${baseSha.slice(0, 7)}) for repro ${entry.area}::"${entry.exampleName}": ${baseRes.msg}`,
          { area: entry.area },
        ),
      );
      continue;
    }
    if (baseRes.ok)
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

  return diags;
}
