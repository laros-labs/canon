import { existsSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import {
  canonicalTargetId,
  createDefaultEmitterRegistry,
  emitProgram,
  GENERATED_LOCK_REL_PATH,
  makeDiagnostic,
  makeSpan,
  parseGeneratedLock,
  resolveWorkspaceTargets,
  toPosixPath,
  type CanonConfig,
  type Diagnostic,
  type ProgramEnv,
} from '../core/index.ts';
import { tsAppCodegenCheckExit, tsAppOutRootMode } from '../targets/ts/canon_typescript.rules.canon.ts';
import { verifyCodegenOutputs } from './generated-lock.ts';
import { isPythonTargetId } from './workspace.ts';

const CODEGEN_ALIAS_MAP: Readonly<Record<string, string>> = {
  ts: 'ts',
  typescript: 'ts',
  'ts-oracle': 'ts',
  python: 'python',
  py: 'python',
  'py-oracle': 'python',
  'ts-app': 'ts-app',
  'ts-contract': 'ts-app',
  'ts-contracts': 'ts-app',
  'typescript-app': 'ts-app',
  'python-app': 'python-app',
  'py-app': 'python-app',
  'py-contract': 'python-app',
  'py-contracts': 'python-app',
  'ts-zod': 'ts-zod',
  zod: 'ts-zod',
  'ts-zod4': 'ts-zod',
  'py-pydantic': 'py-pydantic',
  'python-pydantic': 'py-pydantic',
  pydantic: 'py-pydantic',
  'ts-store': 'ts-store',
  store: 'ts-store',
  'ts-storeport': 'ts-store',
  'py-store': 'py-store',
  'python-store': 'py-store',
  'py-storeport': 'py-store',
  'ts-adapter': 'ts-adapter',
  adapter: 'ts-adapter',
  'ts-adapter-factory': 'ts-adapter',
  'py-adapter': 'py-adapter',
  'python-adapter': 'py-adapter',
  'py-adapter-factory': 'py-adapter',
};

/** Builds per-target emitter options with matching `out_dir`/`areas` routing semantics for app and schema targets. */
export function buildCodegenTargetOptions(
  config: CanonConfig,
  usedExplicitOutDir: boolean,
  usedExplicitFiles = false,
): Readonly<Record<string, Readonly<Record<string, unknown>>>> {
  const stripRouting = <T extends { readonly out_dir?: string; readonly areas: Readonly<Record<string, string>> }>(
    cfg: T,
  ): Omit<T, 'out_dir'> & { readonly areas: Readonly<Record<string, string>> } => {
    const { out_dir: _drop, ...rest } = cfg;
    return { ...rest, areas: {} };
  };
  const needsFallbackDir = (
    cfg: { readonly out_dir?: string; readonly areas: Readonly<Record<string, string>> } | undefined,
  ): boolean => !usedExplicitOutDir && cfg !== undefined && cfg.out_dir === undefined && Object.keys(cfg.areas).length > 0;

  const rawTsApp = config.codegen.ts_app;
  const tsAppCodegen =
    rawTsApp !== undefined && usedExplicitOutDir ? { ...stripRouting(rawTsApp), runtime_roots: [] } : rawTsApp;
  const rawTsZod = config.codegen.ts_zod;
  const tsZodCodegen = rawTsZod !== undefined && usedExplicitOutDir ? stripRouting(rawTsZod) : rawTsZod;
  const rawPyPydantic = config.codegen.py_pydantic;
  const pyPydanticCodegen = rawPyPydantic !== undefined && usedExplicitOutDir ? stripRouting(rawPyPydantic) : rawPyPydantic;
  const rawTsStore = config.codegen.ts_store;
  const tsStoreCodegen = rawTsStore !== undefined && usedExplicitOutDir ? stripRouting(rawTsStore) : rawTsStore;
  const rawPyStore = config.codegen.py_store;
  const pyStoreCodegen = rawPyStore !== undefined && usedExplicitOutDir ? stripRouting(rawPyStore) : rawPyStore;
  const rawTsAdapter = config.codegen.ts_adapter;
  const tsAdapterCodegen = rawTsAdapter !== undefined && usedExplicitOutDir ? stripRouting(rawTsAdapter) : rawTsAdapter;
  const rawPyAdapter = config.codegen.py_adapter;
  const pyAdapterCodegen = rawPyAdapter !== undefined && usedExplicitOutDir ? stripRouting(rawPyAdapter) : rawPyAdapter;

  return {
    'ts-app': {
      codec: config.codec,
      ...(tsAppCodegen !== undefined ? { codegen: tsAppCodegen } : {}),
      ...(needsFallbackDir(rawTsApp) ? { defaultOutDir: config.project.gen_dir } : {}),
      ...(usedExplicitFiles ? { skipRuntimeShake: true } : {}),
    },
    'python-app': { codec: config.codec },
    'ts-zod': {
      codec: config.codec,
      ...(tsZodCodegen !== undefined ? { codegen: tsZodCodegen } : {}),
      ...(needsFallbackDir(rawTsZod) ? { defaultOutDir: config.project.gen_dir } : {}),
    },
    'py-pydantic': {
      codec: config.codec,
      ...(pyPydanticCodegen !== undefined ? { codegen: pyPydanticCodegen } : {}),
      ...(needsFallbackDir(rawPyPydantic) ? { defaultOutDir: config.project.gen_dir } : {}),
    },
    'ts-store': {
      codec: config.codec,
      ...(tsStoreCodegen !== undefined ? { codegen: tsStoreCodegen } : {}),
      ...(needsFallbackDir(rawTsStore) ? { defaultOutDir: config.project.gen_dir } : {}),
    },
    'py-store': {
      codec: config.codec,
      ...(pyStoreCodegen !== undefined ? { codegen: pyStoreCodegen } : {}),
      ...(needsFallbackDir(rawPyStore) ? { defaultOutDir: config.project.gen_dir } : {}),
    },
    'ts-adapter': {
      codec: config.codec,
      ...(tsAdapterCodegen !== undefined ? { codegen: tsAdapterCodegen } : {}),
      ...(needsFallbackDir(rawTsAdapter) ? { defaultOutDir: config.project.gen_dir } : {}),
    },
    'py-adapter': {
      codec: config.codec,
      ...(pyAdapterCodegen !== undefined ? { codegen: pyAdapterCodegen } : {}),
      ...(needsFallbackDir(rawPyAdapter) ? { defaultOutDir: config.project.gen_dir } : {}),
    },
  };
}

/** Returns true when a codegen target writes paths rooted at the workspace rather than `gen_dir`/`--out-dir`. */
export function isRoutedCodegenTarget(
  targetId: string,
  targetOptions: Readonly<Record<string, Readonly<Record<string, unknown>>>> | undefined,
  usedExplicitOutDir: boolean,
): boolean {
  if (
    targetId !== 'ts-app' &&
    targetId !== 'ts-zod' &&
    targetId !== 'py-pydantic' &&
    targetId !== 'ts-store' &&
    targetId !== 'py-store' &&
    targetId !== 'ts-adapter' &&
    targetId !== 'py-adapter'
  ) {
    return false;
  }
  const cfg = targetOptions?.[targetId]?.codegen as
    | { readonly out_dir?: string; readonly areas?: Readonly<Record<string, string>> }
    | undefined;
  return (
    tsAppOutRootMode(
      usedExplicitOutDir,
      cfg !== undefined && (cfg.out_dir !== undefined || Object.keys(cfg.areas ?? {}).length > 0),
    ) === 'workspace_routed'
  );
}

/** Maps a `--target` flag value to an emitter ID when recognized for `--codegen`, else null. */
export function mapCodegenTargetAlias(rawTarget: string): string | null {
  return CODEGEN_ALIAS_MAP[rawTarget.trim().toLowerCase()] ?? null;
}

/** Filters `--target` arguments for `canon check`, returning an error message if invalid. */
export function splitCheckAndCodegenTargets(
  cliTargets: readonly string[],
  codegenFlag: boolean,
):
  | { readonly ok: true; readonly analyzerTargets: readonly string[]; readonly skipTargetAnalysis: boolean }
  | { readonly ok: false; readonly error: string } {
  const analyzerTargets: string[] = [];
  for (const t of cliTargets) {
    const clean = t.trim().toLowerCase();
    if (isPythonTargetId(clean) || clean === 'typescript' || clean === 'ts' || clean === 'ts-oracle') {
      analyzerTargets.push(t);
      continue;
    }
    if (codegenFlag && mapCodegenTargetAlias(clean) !== null) {
      continue;
    }
    const avail = codegenFlag
      ? 'typescript, python, ts-app, python-app, ts-zod, py-pydantic, ts-store, py-store, ts-adapter, py-adapter'
      : 'typescript, python';
    return { ok: false, error: `canon check: Unknown target plugin "${t}". Available target(s): ${avail}` };
  }
  return { ok: true, analyzerTargets, skipTargetAnalysis: cliTargets.length > 0 && analyzerTargets.length === 0 };
}

function resolveCheckCodegenTargetIds(
  workspaceRoot: string,
  hasConfigFile: boolean,
  config: CanonConfig,
  cliTargets: readonly string[],
): { readonly targetIds: readonly string[]; readonly corruptLock: boolean } {
  if (cliTargets.length > 0) {
    const out: string[] = [];
    const seen = new Set<string>();
    for (const raw of cliTargets) {
      const mapped = mapCodegenTargetAlias(raw) ?? raw.trim();
      if (!seen.has(mapped)) {
        seen.add(mapped);
        out.push(mapped);
      }
    }
    return { targetIds: out, corruptLock: false };
  }
  const configured: string[] = [];
  const seen = new Set<string>();
  const addId = (id: string): void => {
    if (!seen.has(id)) {
      seen.add(id);
      configured.push(id);
    }
  };
  if (config.codegen.ts_app !== undefined) addId('ts-app');
  if (config.codegen.ts_zod !== undefined) addId('ts-zod');
  if (config.codegen.py_pydantic !== undefined) addId('py-pydantic');
  if (config.codegen.ts_store !== undefined) addId('ts-store');
  if (config.codegen.py_store !== undefined) addId('py-store');
  if (config.codegen.ts_adapter !== undefined) addId('ts-adapter');
  if (config.codegen.py_adapter !== undefined) addId('py-adapter');
  let corruptLock = false;
  const lockPath = join(workspaceRoot, GENERATED_LOCK_REL_PATH);
  if (existsSync(lockPath)) {
    const parsedLock = parseGeneratedLock(readFileSync(lockPath, 'utf8'));
    if (parsedLock === null) {
      corruptLock = true;
    } else {
      for (const id of Object.keys(parsedLock.targets).sort()) {
        addId(mapCodegenTargetAlias(id) ?? id);
      }
    }
  }
  if (configured.length > 0) return { targetIds: configured, corruptLock };
  const defaults = hasConfigFile ? resolveWorkspaceTargets(config) : ['ts'];
  for (const t of defaults) {
    const canon = canonicalTargetId(t);
    addId(canon === 'python' ? 'python' : 'ts');
  }
  return { targetIds: configured, corruptLock };
}

/** Verifies generated artifact and `canon.lock.json` freshness for `canon check --codegen` without writing files. */
export async function checkWorkspaceCodegenFreshness(params: {
  readonly workspaceRoot: string;
  readonly cwd: string;
  readonly hasConfigFile: boolean;
  readonly config: CanonConfig;
  readonly program: ProgramEnv;
  readonly cliTargets: readonly string[];
  readonly usedExplicitFiles: boolean;
}): Promise<readonly Diagnostic[]> {
  const { workspaceRoot, cwd, hasConfigFile, config, program, cliTargets, usedExplicitFiles } = params;
  const { targetIds, corruptLock } = resolveCheckCodegenTargetIds(workspaceRoot, hasConfigFile, config, cliTargets);
  const zeroSpan = makeSpan({ line: 1, col: 1, offset: 0 }, { line: 1, col: 1, offset: 0 });
  const regenCmd = targetIds.length > 0 ? `canon codegen --target ${targetIds.join(',')}` : 'canon codegen';
  if (corruptLock) {
    return [
      makeDiagnostic('E523', GENERATED_LOCK_REL_PATH, zeroSpan, `Generated lockfile "${GENERATED_LOCK_REL_PATH}" is invalid or stale.`, {
        because: 'canon.lock.json could not be parsed as a valid generated lockfile.',
        hint: `Run "${regenCmd}" to regenerate.`,
      }),
    ];
  }
  const registry = createDefaultEmitterRegistry();
  if (targetIds.includes('ts')) registry.register((await import('../targets/ts/emitter.ts')).tsOracleEmitter);
  if (targetIds.includes('python')) registry.register((await import('../targets/python/emitter.ts')).pythonOracleEmitter);
  if (targetIds.includes('ts-app')) registry.register((await import('../targets/ts/app-emitter.ts')).tsAppEmitter);
  if (targetIds.includes('python-app')) registry.register((await import('../targets/python/app-emitter.ts')).pythonAppEmitter);
  if (targetIds.includes('ts-zod')) registry.register((await import('../targets/ts/zod-emitter.ts')).tsZodEmitter);
  if (targetIds.includes('py-pydantic')) registry.register((await import('../targets/python/pydantic-emitter.ts')).pythonPydanticEmitter);
  if (targetIds.includes('ts-store')) registry.register((await import('../targets/ts/store-emitter.ts')).tsStoreEmitter);
  if (targetIds.includes('py-store')) registry.register((await import('../targets/python/store-emitter.ts')).pythonStoreEmitter);
  if (targetIds.includes('ts-adapter')) registry.register((await import('../targets/ts/adapter-emitter.ts')).tsAdapterEmitter);
  if (targetIds.includes('py-adapter')) registry.register((await import('../targets/python/adapter-emitter.ts')).pythonAdapterEmitter);

  const missingEmitters = targetIds.filter(id => !registry.has(id));
  const checkableTargets = targetIds.filter(id => registry.has(id));
  const diags: Diagnostic[] = missingEmitters.map(id =>
    makeDiagnostic(
      'W524',
      GENERATED_LOCK_REL_PATH,
      zeroSpan,
      `Generated lockfile target "${id}" uses a custom emitter that cannot be checked by "canon check --codegen".`,
      {
        severity: 'warning',
        because: `Target "${id}" is recorded in ${GENERATED_LOCK_REL_PATH} but has no built-in emitter.`,
        hint: `Run "canon codegen --emitter <module> --target ${id} --check" to verify custom emitter output.`,
      },
    ),
  );
  if (checkableTargets.length === 0) return diags;

  const defaultOutDir = hasConfigFile
    ? workspaceRoot === cwd
      ? config.project.gen_dir
      : resolve(workspaceRoot, config.project.gen_dir)
    : '.';
  const targetOptions = buildCodegenTargetOptions(config, false, usedExplicitFiles);
  let outputs;
  try {
    outputs = emitProgram(program, { registry, targets: checkableTargets, targetOptions });
  } catch (err) {
    return [
      ...diags,
      makeDiagnostic(
        'E523',
        GENERATED_LOCK_REL_PATH,
        zeroSpan,
        `Codegen verification failed: ${err instanceof Error ? err.message : String(err)}`,
        { because: 'Emitting target codegen artifacts threw an error.', hint: `Run "${regenCmd}" to inspect or regenerate.` },
      ),
    ];
  }
  const resolveFileOutPath = (targetId: string, relPath: string): string =>
    join(isRoutedCodegenTarget(targetId, targetOptions, false) ? workspaceRoot : defaultOutDir, relPath);
  const { diffs } = verifyCodegenOutputs(
    outputs,
    resolveFileOutPath,
    hasConfigFile ? workspaceRoot : undefined,
    config.project.gen_dir,
    usedExplicitFiles,
  );
  if (diffs.length === 0) return diags;
  void tsAppCodegenCheckExit(
    diffs.some(d => d.startsWith('missing:')),
    diffs.some(d => d.startsWith('stale:')),
  );
  return [
    ...diags,
    ...diffs.map(entry => {
      const colon = entry.indexOf(': ');
      const status = colon > 0 ? entry.slice(0, colon) : 'stale';
      const absPath = colon > 0 ? entry.slice(colon + 2) : entry;
      const rel = toPosixPath(relative(workspaceRoot, absPath)).replace(/^(?:\.\/)+/, '');
      const filePath = rel.length > 0 && !rel.startsWith('..') ? rel : absPath;
      return makeDiagnostic('E523', filePath, zeroSpan, `Generated artifact "${filePath}" is ${status}.`, {
        because: 'Generated code is missing or out of sync with the specification.',
        hint: `Run "${regenCmd}" to regenerate.`,
      });
    }),
  ];
}
