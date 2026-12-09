import { mkdirSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import {
  buildCanonicalTraceFromExample,
  checkProgram,
  collectBoundSchemaTargets,
  collectExampleBoundSchemaItems,
  exampleUsesBoundSchema,
  exampleUsesExternalBindsFn,
  extractRawCodecOpts,
  getOrLowerArea,
  makeDiagnostic,
  mergeCodecOptions,
  parseAstCodecOpts,
  toPosixPath,
  transplantHeadExampleIntoBase,
  unwrapType,
  verifySingleExample,
  type AreaEnv,
  type CanonConfig,
  type CanonValue,
  type CodecOptions,
  type Diagnostic,
  type ExampleDecl,
  type ProgramEnv,
  type ReproEntry,
  type SemType,
  type SourceFileInput,
  type TaskContractFile,
} from '../../core/index.ts';
import { pyModuleName } from './codegen/context.ts';
import { generatePythonOracleCode } from './emitter.ts';
import { runPythonAreaTests } from './test-runner.ts';

function resolveWireField(name: string, opts: CodecOptions): string {
  const renamed = opts.fields?.[name];
  if (renamed !== undefined) return renamed;
  if (opts.field_case === 'camel') return name.replace(/_+([a-zA-Z0-9])/g, (_, ch: string) => ch.toUpperCase());
  return name;
}

function canonValueToPyJsonWire(val: CanonValue, type: SemType, opts: CodecOptions): unknown {
  if (val.kind === 'option') {
    const ut = unwrapType(type);
    return val.value === null ? null : canonValueToPyJsonWire(val.value, ut.kind === 'option' ? ut.elem : type, opts);
  }
  const u = unwrapType(type);
  switch (u.kind) {
    case 'unit': return null;
    case 'bool': case 'string': case 'refined': case 'opaque':
      return val.kind === 'bool' || val.kind === 'string' ? val.value : val.kind === 'opaque_val' ? val.id : null;
    case 'int': return val.kind === 'int' ? { $int: val.value.toString() } : null;
    case 'timestamp': case 'duration':
      return val.kind === 'timestamp' || val.kind === 'duration' ? { $int: val.ticks.toString() } : null;
    case 'enum': case 'lattice': case 'subset':
      return val.kind === 'enum' || val.kind === 'lattice' ? (opts.enum_variants?.[val.member] ?? val.member) : null;
    case 'result':
      return val.kind === 'result'
        ? { ok: val.ok, value: canonValueToPyJsonWire(val.value, val.ok ? u.ok : u.err, opts) }
        : null;
    case 'list': case 'set':
      return val.kind === 'list' || val.kind === 'set' ? val.elements.map((e) => canonValueToPyJsonWire(e, u.elem, opts)) : [];
    case 'tuple':
      return val.kind === 'tuple' ? val.elements.map((e, i) => canonValueToPyJsonWire(e, u.elems[i] ?? { kind: 'unit' }, opts)) : [];
    case 'map':
      return val.kind === 'map'
        ? val.entries.map((e) => [canonValueToPyJsonWire(e.key, u.key, opts), canonValueToPyJsonWire(e.value, u.value, opts)])
        : [];
    case 'record': {
      if (val.kind !== 'record') return {};
      const out: Record<string, unknown> = {};
      for (const [fn, ft] of u.fields) {
        const f = val.fields.find((x) => x.name === fn);
        if (f === undefined) continue;
        if (unwrapType(ft).kind === 'option' && f.value.kind === 'option' && f.value.value === null) {
          const wf = resolveWireField(fn, opts);
          const fOpt = opts.field_options?.[fn] ?? opts.field_options?.[wf] ?? opts.option;
          if (fOpt === 'omit' || fOpt === 'undefined') continue;
        }
        out[resolveWireField(fn, opts)] = canonValueToPyJsonWire(f.value, ft, opts);
      }
      return out;
    }
    case 'union': {
      if (val.kind !== 'union') return {};
      const argTs = u.variants.get(val.variant) ?? [];
      const vc = opts.variants?.[val.variant];
      if (vc !== undefined) {
        const out: Record<string, unknown> = { [vc.tag_field]: vc.tag };
        for (let i = 0; i < val.args.length && i < argTs.length; i++) {
          out[vc.fields?.[i] ?? resolveWireField(`arg${i}`, opts)] = canonValueToPyJsonWire(val.args[i]!, argTs[i]!, opts);
        }
        return out;
      }
      return val.args.length === 0
        ? { kind: val.variant }
        : { kind: val.variant, args: val.args.map((a, i) => canonValueToPyJsonWire(a, argTs[i]!, opts)) };
    }
    default: return null;
  }
}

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
    const basePassed = baseRes.crashes.length === 0 && baseRes.testsRun > 0 && !baseRes.diagnostics.some((d) => d.severity === 'error');
    if (basePassed) {
      diags.push(makeDiagnostic('E707', taskFile, entry.span, `Repro example ${entry.area}::"${entry.exampleName}" already passes on base adapter "${adapterId}" (${baseSha.slice(0, 7)}).`, { area: entry.area }));
    }
  }
  return diags;
}

function collectPythonSchemaReproSamples(
  irEx: ReturnType<typeof getOrLowerArea>['examples'][number],
  irArea: ReturnType<typeof getOrLowerArea>,
  area: AreaEnv,
  program: ProgramEnv,
  config: CanonConfig,
  fallbackProgram?: ProgramEnv,
): { readonly ok: true; readonly samples: readonly Record<string, unknown>[] } | { readonly ok: false; readonly message: string } {
  const res = collectExampleBoundSchemaItems({ irEx, irArea, area, program });
  if (!res.ok) return res;
  const samples: Record<string, unknown>[] = [];
  for (const item of res.items) {
    for (const target of collectBoundSchemaTargets(item.type, program, fallbackProgram)) {
      const u = unwrapType(item.type);
      if (!('name' in u) || u.name !== target.typeName) continue;
      const areaCodec = parseAstCodecOpts(extractRawCodecOpts(target.ownerArea.header.clauses.find((c) => c.kind === 'codec')));
      const clauseCodec = parseAstCodecOpts(extractRawCodecOpts(target.clause));
      const codecOpts = mergeCodecOptions(config.codec, areaCodec, clauseCodec);
      samples.push({
        targetName: target.typeName,
        modulePath: target.clause.endpoint.module.value,
        exportName: target.clause.endpoint.exportName.name,
        span: target.clause.span,
        wireVal: canonValueToPyJsonWire(item.val, item.type, codecOpts),
      });
    }
  }
  return { ok: true, samples };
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

    const tx = transplantHeadExampleIntoBase(entry.area, entry.exampleName, headArea, exAst, baseSpecFiles);
    if (!tx.transplanted) continue;
    const baseChecked = checkProgram(tx.inputs, { draft });
    if (baseChecked.diagnostics.some((d) => d.severity === 'error' && (d.area === entry.area || d.file === tx.targetFile))) continue;
    const baseArea = baseChecked.program.areas.get(entry.area);
    if (baseArea === undefined) continue;
    const baseIr = getOrLowerArea(baseArea, baseChecked.program);
    const baseIrEx = baseIr.examples.find((e) => e.name === entry.exampleName);
    if (baseIrEx === undefined) continue;

    let basePassed = false;
    try {
      if (exampleUsesExternalBindsFn(baseIrEx, baseIr, baseChecked.program)) {
        const baseGenDir = resolve(wt.worktreeDir, '.canon/cache/repro-base-gen');
        const baseOracles = writePythonOraclesForProgram(baseChecked.program, baseGenDir);
        const bo = baseOracles.get(entry.area)!;
        const basePy = await runPythonAreaTests({
          area: baseArea, program: baseChecked.program, config, workspaceRoot: wt.baseWorkspaceRoot, outGenDir: baseGenDir,
          oracleCode: bo.code, oracleFileName: bo.fileName, draft, onlyExampleName: entry.exampleName, schemaReproSamples: [],
        });
        basePassed = basePy.crashes.length === 0 && basePy.testsRun > 0 && !basePy.diagnostics.some((d) => d.severity === 'error');
      } else {
        const baseExDiags: Diagnostic[] = [];
        const bRes = verifySingleExample(baseIrEx, baseIr, baseArea, baseChecked.program, baseExDiags, undefined, { draft });
        basePassed = bRes.ok && !bRes.skippedW411 && !baseExDiags.some((d) => d.severity === 'error');
        if (basePassed && (usesBoundSchema || exampleUsesBoundSchema(baseIrEx, baseArea, baseChecked.program, headProgram))) {
          const baseSamples = collectPythonSchemaReproSamples(baseIrEx, baseIr, baseArea, baseChecked.program, config, headProgram);
          if (!baseSamples.ok) basePassed = false;
          else if (baseSamples.samples.length > 0) {
            const baseGenDir = resolve(wt.worktreeDir, '.canon/cache/repro-base-gen');
            const baseOracles = writePythonOraclesForProgram(baseChecked.program, baseGenDir);
            const bo = baseOracles.get(entry.area)!;
            const pyBase = await runPythonAreaTests({
              area: baseArea, program: baseChecked.program, config, workspaceRoot: wt.baseWorkspaceRoot, outGenDir: baseGenDir,
              oracleCode: bo.code, oracleFileName: bo.fileName, draft, onlyExampleName: '__schema_only__', schemaReproSamples: baseSamples.samples,
            });
            if (pyBase.crashes.length > 0 || pyBase.diagnostics.some((d) => d.severity === 'error')) basePassed = false;
          }
        }
      }
    } catch { basePassed = false; }

    if (basePassed) {
      diags.push(makeDiagnostic('E707', taskFile, entry.span, `Repro example ${entry.area}::"${entry.exampleName}" already passes on base (${baseSha.slice(0, 7)}).`, { area: entry.area }));
    }
  }
  return diags;
}
