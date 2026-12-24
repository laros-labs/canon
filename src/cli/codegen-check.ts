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
  type EmitterRegistry,
  type ProgramEnv,
} from '../core/index.ts';
import { tsAppCodegenCheckExit, tsAppOutRootMode } from '../targets/ts/canon_typescript.rules.canon.ts';
import { verifyCodegenOutputs } from './generated-lock.ts';
import { resolveCliCodegenTarget } from './target-resolve.ts';

/** Resolves CLI `--target` names against built-in Option A targets and custom registered emitters. */
export function resolveRequestedCodegenTargets(
  rawTargets: readonly string[],
  registry: EmitterRegistry,
): { readonly ok: true; readonly ids: readonly string[] } | { readonly ok: false; readonly error: string } {
  const ids: string[] = [];
  const seen = new Set<string>();
  const pushUnique = (id: string): void => {
    if (!seen.has(id)) {
      seen.add(id);
      ids.push(id);
    }
  };
  for (const t of rawTargets) {
    const clean = t.trim();
    const res = resolveCliCodegenTarget(clean);
    if (res.ok) {
      const found = registry.get(res.id);
      if (found !== undefined) {
        pushUnique(found.id);
        continue;
      }
    } else if (res.resolution === 'res_rejected_legacy') {
      return { ok: false, error: `canon codegen: ${res.error}` };
    }
    const custom = registry.get(clean) ?? registry.get(clean.toLowerCase());
    if (custom !== undefined) {
      pushUnique(custom.id);
      continue;
    }
    const available = [...new Set(['ts', 'python', ...registry.list().map(e => e.id)])].join(', ');
    return { ok: false, error: `canon codegen: unknown target "${t}". Available target(s): ${available}` };
  }
  return { ok: true, ids };
}

/** Merges explicit CLI `--features` and partial-run shaking flags into family target options. */
export function applyCliCodegenFeatures(
  targetOptions: Readonly<Record<string, Readonly<Record<string, unknown>>>> | undefined,
  targetIds: readonly string[],
  cliFeatures: readonly string[] | undefined,
  usedExplicitFiles: boolean,
): Readonly<Record<string, Readonly<Record<string, unknown>>>> | undefined {
  let out: Record<string, Record<string, unknown>> | undefined = targetOptions
    ? Object.fromEntries(Object.entries(targetOptions).map(([k, v]) => [k, { ...v }]))
    : undefined;
  if (usedExplicitFiles) {
    out ??= {};
    out.ts = { ...(out.ts ?? {}), skipRuntimeShake: true };
  }
  if (cliFeatures !== undefined) {
    out ??= {};
    for (const id of targetIds) {
      if (id !== 'ts' && id !== 'python') continue;
      const prev = out[id] ?? {};
      const prevCodegen = (typeof prev.codegen === 'object' && prev.codegen !== null ? prev.codegen : {}) as Record<string, unknown>;
      const { area_features: _overrideAreaFeatures, ...restCodegen } = prevCodegen;
      out[id] = { ...prev, features: cliFeatures, codegen: { ...restCodegen, features: cliFeatures } };
    }
  }
  return out;
}

/** Builds per-family emitter options with matching `out_dir`/`areas` routing semantics. */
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

  const rawTs = config.codegen.ts;
  const tsCodegen = rawTs !== undefined && usedExplicitOutDir ? { ...stripRouting(rawTs), runtime_roots: [] } : rawTs;
  const rawPy = config.codegen.python;
  const pyCodegen = rawPy !== undefined && usedExplicitOutDir ? stripRouting(rawPy) : rawPy;

  return {
    ts: {
      codec: config.codec,
      ...(tsCodegen !== undefined ? { codegen: tsCodegen } : {}),
      ...(needsFallbackDir(rawTs) ? { defaultOutDir: config.project.gen_dir } : {}),
      ...(usedExplicitFiles ? { skipRuntimeShake: true } : {}),
    },
    python: {
      codec: config.codec,
      ...(pyCodegen !== undefined ? { codegen: pyCodegen } : {}),
      ...(needsFallbackDir(rawPy) ? { defaultOutDir: config.project.gen_dir } : {}),
    },
  };
}

/** Returns true when a codegen target writes paths rooted at the workspace rather than `gen_dir`/`--out-dir`. */
export function isRoutedCodegenTarget(
  targetId: string,
  targetOptions: Readonly<Record<string, Readonly<Record<string, unknown>>>> | undefined,
  usedExplicitOutDir: boolean,
): boolean {
  if (targetId !== 'ts' && targetId !== 'python') return false;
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

/** Filters `--target` arguments for `canon check`, returning an error message if invalid. */
export function splitCheckAndCodegenTargets(
  cliTargets: readonly string[],
  _codegenFlag: boolean,
):
  | { readonly ok: true; readonly analyzerTargets: readonly string[]; readonly skipTargetAnalysis: boolean }
  | { readonly ok: false; readonly error: string } {
  const analyzerTargets: string[] = [];
  for (const t of cliTargets) {
    const res = resolveCliCodegenTarget(t);
    if (res.ok) {
      analyzerTargets.push(t);
      continue;
    }
    if (res.resolution === 'res_rejected_legacy') {
      return { ok: false, error: `canon check: ${res.error}` };
    }
    return { ok: false, error: `canon check: Unknown target plugin "${t}". Available target(s): ts, python` };
  }
  return { ok: true, analyzerTargets, skipTargetAnalysis: cliTargets.length > 0 && analyzerTargets.length === 0 };
}

function resolveCheckCodegenTargetIds(
  workspaceRoot: string,
  hasConfigFile: boolean,
  config: CanonConfig,
  cliTargets: readonly string[],
): { readonly targetIds: readonly string[]; readonly corruptLock: boolean } {
  const out: string[] = [];
  const seen = new Set<string>();
  const addId = (id: string): void => {
    if (!seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  };
  if (cliTargets.length > 0) {
    for (const raw of cliTargets) {
      const res = resolveCliCodegenTarget(raw);
      addId(res.ok ? res.id : raw.trim());
    }
    return { targetIds: out, corruptLock: false };
  }
  if (config.codegen.ts !== undefined) addId('ts');
  if (config.codegen.python !== undefined) addId('python');
  let corruptLock = false;
  const lockPath = join(workspaceRoot, GENERATED_LOCK_REL_PATH);
  if (existsSync(lockPath)) {
    const parsedLock = parseGeneratedLock(readFileSync(lockPath, 'utf8'));
    if (parsedLock === null) {
      corruptLock = true;
    } else {
      for (const id of Object.keys(parsedLock.targets).sort()) {
        const res = resolveCliCodegenTarget(id);
        addId(res.ok ? res.id : id);
      }
    }
  }
  if (out.length > 0) return { targetIds: out, corruptLock };
  const defaults = hasConfigFile ? resolveWorkspaceTargets(config) : ['ts'];
  for (const t of defaults) {
    addId(canonicalTargetId(t) === 'python' ? 'python' : 'ts');
  }
  return { targetIds: out, corruptLock };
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
  if (targetIds.includes('ts')) {
    registry.register((await import('../targets/ts/family.ts')).tsFamilyEmitter);
  }
  if (targetIds.includes('python')) {
    registry.register((await import('../targets/python/family.ts')).pythonFamilyEmitter);
  }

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
