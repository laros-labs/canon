import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { LegacyTargetName } from '../../src/cli/canon_cli.types.canon.ts';
import { checkProgram } from '../../src/core/checker.ts';
import type { EmittedFile } from '../../src/core/emitter.ts';
import type { ProgramEnv } from '../../src/core/env.ts';
import { parse } from '../../src/core/parser.ts';
import { compilePythonFamily, PY_SHARED_TEMPORAL_HELPER_SRC } from '../../src/targets/python/index.ts';
import { compileTsFamily, TS_SHARED_TEMPORAL_HELPER_SRC } from '../../src/targets/ts/index.ts';
import { inspectTsModuleSymbols } from '../../src/targets/ts/shared/ast-inspect.ts';
import { runPyGeneratedModule, runTsGeneratedModule } from '../consolidation/observation-runner.ts';
import { runCanonCli, withTempWorkspace } from './probe-helpers.ts';

export type CliTargetProbe =
  | 'probe_ts_full'
  | 'probe_py_full'
  | 'probe_ts_app_only'
  | 'probe_py_app_only'
  | 'probe_ts_reject_pydantic'
  | 'probe_py_reject_zod'
  | 'probe_rust_full'
  | 'probe_rust_app_only'
  | 'probe_rust_reject_zod'
  | 'probe_rust_reject_pydantic'
  | 'probe_ts_reject_serde'
  | 'probe_py_reject_serde';

export type TsIsolationCase =
  | 'ts_iso_app_only_zero_dep'
  | 'ts_iso_zod_only_standalone'
  | 'ts_iso_app_plus_zod_bytes'
  | 'ts_iso_app_plus_store_bytes'
  | 'ts_iso_zod_plus_app_reversed'
  | 'ts_iso_shared_temporal_provenance'
  | 'ts_iso_family_import_boundaries';

export type PyIsolationCase =
  | 'py_iso_app_only_stdlib'
  | 'py_iso_pydantic_only_standalone'
  | 'py_iso_app_plus_pydantic_bytes'
  | 'py_iso_app_plus_store_bytes'
  | 'py_iso_pydantic_plus_app_reversed'
  | 'py_iso_shared_temporal_provenance'
  | 'py_iso_family_import_boundaries';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

const LEGACY_NAME_MAP: Readonly<Record<LegacyTargetName, string>> = {
  leg_ts_app: 'ts-app',
  leg_ts_zod: 'ts-zod',
  leg_ts_store: 'ts-store',
  leg_python_app: 'python-app',
  leg_py_app: 'py-app',
  leg_py_pydantic: 'py-pydantic',
  leg_py_store: 'py-store',
};

const CLI_MINI_SPEC = `
canon 0.9
area mini
pub type Code = String where len(self) > 0
pub rule echo(c: Code) -> Code because "Echoes code value." = c
`;

const ISOLATION_SPEC = `
canon 0.9
area iso
pub type Note = String where len(self) > 0
pub record Event {
  id: String
  when: Timestamp
  span: Duration
  note: Note
}
entity Item bound 4 {
  key id: String
}
state {
  var count: Int = 1
}
pub rule bump(x: Int) -> Int because "Adds one to input." = x + 1
`;

const B01_SPEC = `
canon 0.9
area b01
pub type ImpossibleCode = String where self == "a" and self == "b"
`;

function compileSpec(source: string, file = 'iso.canon'): ProgramEnv {
  const res = parse(source, file, { checkFileName: false });
  if (res.ast === null || res.diagnostics.some(d => d.severity === 'error')) {
    throw new Error(`Parse failed: ${res.diagnostics.map(d => `${d.code}:${d.message}`).join('; ')}`);
  }
  const checked = checkProgram([{ file, ast: res.ast }], { skipRuntimeChecks: true });
  const errs = checked.diagnostics.filter(d => d.severity === 'error');
  if (errs.length > 0) throw new Error(`Check failed: ${errs.map(d => `${d.code}:${d.message}`).join('; ')}`);
  return checked.program;
}

function toRecord(files: readonly EmittedFile[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const f of files) out[f.path] = f.content;
  return out;
}

function sameFileSet(a: readonly EmittedFile[], b: readonly EmittedFile[]): boolean {
  const mb = new Map(b.map(f => [f.path, f.content] as const));
  return a.every(f => mb.get(f.path) === f.content);
}

const cliProbeCache = new Map<CliTargetProbe, boolean>();
/** Spawns live CLI `canon codegen` to verify Option A target/feature resolution. */
export function liveCliTargetResolution(p: CliTargetProbe): boolean {
  const cached = cliProbeCache.get(p);
  if (cached !== undefined) return cached;
  const ok = withTempWorkspace('t1a-cli-res', { 'specs/mini.canon': CLI_MINI_SPEC }, dir => {
    const cases: Readonly<Record<CliTargetProbe, { args: string[]; expectOk: boolean }>> = {
      probe_ts_full: {
        args: ['codegen', '--target', 'ts', '--features', 'app,zod,oracle', '--out-dir', 'gen', 'specs/mini.canon'],
        expectOk: true,
      },
      probe_py_full: {
        args: ['codegen', '--target', 'python', '--features', 'app,pydantic,oracle', '--out-dir', 'gen', 'specs/mini.canon'],
        expectOk: true,
      },
      probe_ts_app_only: {
        args: ['codegen', '--target', 'ts', '--features', 'app', '--out-dir', 'gen', 'specs/mini.canon'],
        expectOk: true,
      },
      probe_py_app_only: {
        args: ['codegen', '--target', 'python', '--features', 'app', '--out-dir', 'gen', 'specs/mini.canon'],
        expectOk: true,
      },
      probe_ts_reject_pydantic: {
        args: ['codegen', '--target', 'ts', '--features', 'pydantic', '--out-dir', 'gen', 'specs/mini.canon'],
        expectOk: false,
      },
      probe_py_reject_zod: {
        args: ['codegen', '--target', 'python', '--features', 'zod', '--out-dir', 'gen', 'specs/mini.canon'],
        expectOk: false,
      },
      probe_rust_full: {
        args: ['codegen', '--target', 'rust', '--features', 'app,serde,oracle', '--out-dir', 'gen', 'specs/mini.canon'],
        expectOk: true,
      },
      probe_rust_app_only: {
        args: ['codegen', '--target', 'rust', '--features', 'app', '--out-dir', 'gen', 'specs/mini.canon'],
        expectOk: true,
      },
      probe_rust_reject_zod: {
        args: ['codegen', '--target', 'rust', '--features', 'zod', '--out-dir', 'gen', 'specs/mini.canon'],
        expectOk: false,
      },
      probe_rust_reject_pydantic: {
        args: ['codegen', '--target', 'rust', '--features', 'pydantic', '--out-dir', 'gen', 'specs/mini.canon'],
        expectOk: false,
      },
      probe_ts_reject_serde: {
        args: ['codegen', '--target', 'ts', '--features', 'serde', '--out-dir', 'gen', 'specs/mini.canon'],
        expectOk: false,
      },
      probe_py_reject_serde: {
        args: ['codegen', '--target', 'python', '--features', 'serde', '--out-dir', 'gen', 'specs/mini.canon'],
        expectOk: false,
      },
    };
    const spec = cases[p];
    const res = runCanonCli(spec.args, { cwd: dir });
    if (spec.expectOk) return res.status === 0;
    return res.status !== 0 && `${res.stderr}\n${res.stdout}`.trim().length > 0;
  });
  cliProbeCache.set(p, ok);
  return ok;
}

const legacyRejectCache = new Map<LegacyTargetName, boolean>();
/** Spawns live CLI `canon codegen` asserting every legacy target alias is rejected. */
export function liveCliRejectsLegacyTarget(l: LegacyTargetName): boolean {
  const cached = legacyRejectCache.get(l);
  if (cached !== undefined) return cached;
  const legacy = LEGACY_NAME_MAP[l];
  const ok = withTempWorkspace('t1a-cli-legacy', { 'specs/mini.canon': CLI_MINI_SPEC }, dir => {
    const res = runCanonCli(['codegen', '--target', legacy, '--out-dir', 'gen', 'specs/mini.canon'], { cwd: dir });
    const msg = `${res.stderr}\n${res.stdout}`;
    return res.status !== 0 && (msg.includes('--target ts') || msg.includes('--target python'));
  });
  legacyRejectCache.set(l, ok);
  return ok;
}

let tsIsoCache: Record<TsIsolationCase, boolean> | null = null;
function runTsIsoSuite(): Record<TsIsolationCase, boolean> {
  if (tsIsoCache !== null) return tsIsoCache;
  const program = compileSpec(ISOLATION_SPEC);
  const codec = { field_case: 'preserve', option: 'null', int: 'bigint', temporal: 'iso_string' } as const;
  const appOnly = compileTsFamily(program, { features: ['app'], codec });
  const zodOnly = compileTsFamily(program, { features: ['zod'], codec });
  const appZod = compileTsFamily(program, { features: ['app', 'zod'], codec });
  const zodApp = compileTsFamily(program, { features: ['zod', 'app'], codec });
  const appStore = compileTsFamily(program, { features: ['app', 'store'], codec });

  const appFile = appOnly.find(
    f => (f.path.endsWith('.gen.ts') || f.path.endsWith('.canon.ts')) && !f.path.includes('zod') && !f.path.includes('store'),
  );
  const zodFile = zodOnly.find(f => f.path.includes('zod'));
  const appHasNoExternalImports = appOnly.every(f => {
    const syms = f.content;
    return !syms.includes('from "zod"') && !syms.includes("from 'zod'") && !syms.includes('fast-check') && !syms.includes('@laros/canon');
  });
  const tsAppRun = appFile
    ? runTsGeneratedModule(
        toRecord(appOnly),
        `import { bump } from './${appFile.path}';\nconsole.log(JSON.stringify({ v: bump(41n).toString() }));`,
        { checkDeclarations: true, runtime: 'bun' },
      )
    : null;
  const zodRun = zodFile
    ? runTsGeneratedModule(toRecord(zodOnly), `import './${zodFile.path}';\nconsole.log(JSON.stringify({ ok: true }));`, {
        linkZod: true,
        checkDeclarations: true,
        runtime: 'bun',
      })
    : null;

  const tsSharedFiles = [
    'src/targets/ts/shared/emit-value.ts',
    'src/targets/ts/shared/temporal.ts',
    'src/targets/ts/shared/ast-inspect.ts',
  ];
  const tsSharedClean = tsSharedFiles.every(rel => {
    const s = inspectTsModuleSymbols(join(REPO_ROOT, rel));
    return s.importedSpecifiers.every(sp => !sp.includes('-emitter') && !sp.includes('codegen/'));
  });
  const tsAppSyms = inspectTsModuleSymbols(join(REPO_ROOT, 'src/targets/ts/app-emitter.ts'));
  const tsZodSyms = inspectTsModuleSymbols(join(REPO_ROOT, 'src/targets/ts/zod-emitter.ts'));
  const tsProfilesIsolated =
    tsAppSyms.importedSpecifiers.every(sp => !sp.includes('zod')) && tsZodSyms.importedSpecifiers.every(sp => !sp.includes('app-emitter'));

  const durFnLine = 'function _canonParseIsoDurationMs(';
  const appTemporalOk = appOnly.some(f => f.content.includes(durFnLine));
  const zodTemporalOk = zodOnly.some(f => f.content.includes(durFnLine));

  tsIsoCache = {
    ts_iso_app_only_zero_dep: appOnly.length > 0 && appHasNoExternalImports && Boolean(tsAppRun?.tscOk && tsAppRun.runStatus === 0),
    ts_iso_zod_only_standalone:
      zodOnly.length > 0 && zodOnly.every(f => !f.path.endsWith('.app.canon.ts')) && Boolean(zodRun?.tscOk && zodRun.runStatus === 0),
    ts_iso_app_plus_zod_bytes: sameFileSet(appOnly, appZod),
    ts_iso_app_plus_store_bytes: sameFileSet(appOnly, appStore),
    ts_iso_zod_plus_app_reversed: sameFileSet(appOnly, zodApp) && sameFileSet(appZod, zodApp),
    ts_iso_shared_temporal_provenance: TS_SHARED_TEMPORAL_HELPER_SRC.includes(durFnLine) && appTemporalOk && zodTemporalOk,
    ts_iso_family_import_boundaries: tsSharedClean && tsProfilesIsolated,
  };
  return tsIsoCache;
}

/** Runs TypeScript family isolation matrix checks for `c`. */
export function liveTsIsolationCase(c: TsIsolationCase): boolean {
  return runTsIsoSuite()[c];
}

let b01Cache: boolean | null = null;
/** Verifies B01 (`wf_ImpossibleCode`) compiles under `tsc --strict` with zero `TS2367`. */
export function liveTsB01ImpossibleCodeNoTs2367(): boolean {
  if (b01Cache !== null) return b01Cache;
  const program = compileSpec(B01_SPEC, 'b01.canon');
  const emitted = compileTsFamily(program, { features: ['oracle'] });
  const oracleFile = emitted.find(f => f.path.endsWith('.oracle.gen.ts') || f.path.endsWith('.oracle.ts')) ?? emitted[0];
  if (!oracleFile) return (b01Cache = false);
  const tscRes = runTsGeneratedModule(
    toRecord(emitted),
    `import { wf_ImpossibleCode } from './${oracleFile.path}';\nvoid wf_ImpossibleCode("a");`,
    { checkDeclarations: true, runtime: 'bun' },
  );
  // Filter out missing fast-check ambient error when run inside isolated temp dir; assert zero TS2367.
  const hasTs2367 = tscRes.tscOutput.includes('TS2367');
  const nonExternalErrors = tscRes.tscOutput
    .split('\n')
    .filter(line => line.includes('error TS') && !line.includes("Cannot find module 'fast-check'"));
  b01Cache = !hasTs2367 && nonExternalErrors.length === 0;
  return b01Cache;
}

let pyIsoCache: Record<PyIsolationCase, boolean> | null = null;
function runPyIsoSuite(): Record<PyIsolationCase, boolean> {
  if (pyIsoCache !== null) return pyIsoCache;
  const program = compileSpec(ISOLATION_SPEC);
  const codec = { field_case: 'preserve', option: 'null', int: 'bigint', temporal: 'iso_string' } as const;
  const appOnly = compilePythonFamily(program, { features: ['app'], codec });
  const pydOnly = compilePythonFamily(program, { features: ['pydantic'], codec });
  const appPyd = compilePythonFamily(program, { features: ['app', 'pydantic'], codec });
  const pydApp = compilePythonFamily(program, { features: ['pydantic', 'app'], codec });
  const appStore = compilePythonFamily(program, { features: ['app', 'store'], codec });

  const appHasNoExternalImports = appOnly.every(
    f => !f.content.includes('from pydantic') && !f.content.includes('import pydantic') && !f.content.includes('hypothesis'),
  );
  const appMod = appOnly.find(f => f.path.endsWith('_contract.py'));
  const appStem = appMod?.path.replace(/\.py$/, '') ?? 'iso_contract';
  const pyAppRun = appMod
    ? runPyGeneratedModule(toRecord(appOnly), `import json\nfrom ${appStem} import bump\nprint(json.dumps({"v": bump(41)}))`)
    : null;
  const pydMod = pydOnly.find(f => f.path.includes('pydantic'));
  const pydStem = pydMod?.path.replace(/\.py$/, '') ?? '';
  const pyPydRun = pydMod
    ? runPyGeneratedModule(toRecord(pydOnly), `import json\nimport ${pydStem}\nprint(json.dumps({"ok": True}))`, {
        requireModules: ['pydantic'],
      })
    : null;

  const pySharedFiles = ['src/targets/python/shared/emit-value.ts', 'src/targets/python/shared/temporal.ts'];
  const pySharedClean = pySharedFiles.every(rel => {
    const s = inspectTsModuleSymbols(join(REPO_ROOT, rel));
    return s.importedSpecifiers.every(sp => !sp.includes('-emitter') && !sp.includes('codegen/store-types'));
  });
  const pyAppSyms = inspectTsModuleSymbols(join(REPO_ROOT, 'src/targets/python/app-emitter.ts'));
  const pyPydSyms = inspectTsModuleSymbols(join(REPO_ROOT, 'src/targets/python/pydantic-emitter.ts'));
  const pyProfilesIsolated =
    pyAppSyms.importedSpecifiers.every(sp => !sp.includes('pydantic')) &&
    pyPydSyms.importedSpecifiers.every(sp => !sp.includes('app-emitter'));

  const helperMarker = 'def _canon_parse_iso_duration_ms(';
  const pyAppTemporalOk = appOnly.some(f => f.content.includes(helperMarker));
  const pyPydTemporalOk = pydOnly.some(f => f.content.includes(helperMarker));

  pyIsoCache = {
    py_iso_app_only_stdlib: appOnly.length > 0 && appHasNoExternalImports && Boolean(pyAppRun?.compileOk && pyAppRun.runStatus === 0),
    py_iso_pydantic_only_standalone:
      pydOnly.length > 0 &&
      pydOnly.every(f => !f.path.endsWith('_contract.py')) &&
      Boolean(pyPydRun?.compileOk && pyPydRun.runStatus === 0),
    py_iso_app_plus_pydantic_bytes: sameFileSet(appOnly, appPyd),
    py_iso_app_plus_store_bytes: sameFileSet(appOnly, appStore),
    py_iso_pydantic_plus_app_reversed: sameFileSet(appOnly, pydApp) && sameFileSet(appPyd, pydApp),
    py_iso_shared_temporal_provenance: PY_SHARED_TEMPORAL_HELPER_SRC.includes(helperMarker) && pyAppTemporalOk && pyPydTemporalOk,
    py_iso_family_import_boundaries: pySharedClean && pyProfilesIsolated,
  };
  return pyIsoCache;
}

/** Runs Python family isolation matrix checks for `c`. */
export function livePyIsolationCase(c: PyIsolationCase): boolean {
  return runPyIsoSuite()[c];
}
