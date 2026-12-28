import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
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
  type EmittedFile,
  type EmitterRegistry,
  type ProgramEnv,
} from '../core/index.ts';
import { tsAppCodegenCheckExit, tsAppOutRootMode } from '../targets/ts/canon_typescript.rules.canon.ts';
import { collectDiskPackageJsonFiles } from '../targets/ts/workspace-pkg-files.ts';
import { buildTargetLockEntries, isFeatureScopedLockKey, sha256Text, verifyCodegenOutputs } from './generated-lock.ts';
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
    const available = [...new Set(['ts', 'python', 'rust', 'json-schema', ...registry.list().map(e => e.id)])].join(', ');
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
      if (id !== 'ts' && id !== 'python' && id !== 'rust') continue;
      const prev = out[id] ?? {};
      const prevCodegen = (typeof prev.codegen === 'object' && prev.codegen !== null ? prev.codegen : {}) as Record<string, unknown>;
      const { area_features: _overrideAreaFeatures, ...restCodegen } = prevCodegen;
      out[id] = { ...prev, features: cliFeatures, codegen: { ...restCodegen, features: cliFeatures } };
    }
  }
  return out;
}

/** Returns absolute paths of previously locked files for active targets that are no longer emitted and still exist on disk. */
export function findOrphanedLockedFiles(
  outputs: readonly { readonly targetId: string; readonly files: readonly EmittedFile[] }[],
  resolveFileOutPath: (targetId: string, relPath: string) => string,
  workspaceRoot: string | undefined,
  projectGenDir?: string,
  partial = false,
): readonly string[] {
  if (partial || workspaceRoot === undefined) return [];
  const lockPath = join(workspaceRoot, GENERATED_LOCK_REL_PATH);
  if (!existsSync(lockPath)) return [];
  const parsed = parseGeneratedLock(readFileSync(lockPath, 'utf8'));
  if (parsed === null) return [];
  const expectedLock = buildTargetLockEntries(outputs, resolveFileOutPath, workspaceRoot, projectGenDir);
  const rootAbs = resolve(workspaceRoot);
  let rootReal = rootAbs;
  try {
    rootReal = realpathSync(rootAbs);
  } catch {
    rootReal = rootAbs;
  }
  const orphans = new Set<string>();
  for (const targetOut of outputs) {
    const prevFiles = parsed.targets[targetOut.targetId];
    if (prevFiles === undefined) continue;
    const nextFiles = expectedLock[targetOut.targetId];
    for (const relPath of Object.keys(prevFiles).sort()) {
      if (relPath.length === 0 || relPath.startsWith('/') || /^[A-Za-z]:/.test(relPath) || relPath.includes('\0')) continue;
      const absPath = resolve(rootAbs, relPath);
      const normRel = toPosixPath(relative(rootAbs, absPath));
      if (
        normRel.length === 0 ||
        normRel === '..' ||
        normRel.startsWith('../') ||
        /^[A-Za-z]:/.test(normRel) ||
        normRel === GENERATED_LOCK_REL_PATH
      ) {
        continue;
      }
      if (nextFiles !== undefined && (Object.hasOwn(nextFiles, relPath) || Object.hasOwn(nextFiles, normRel))) continue;
      try {
        const parentRel = toPosixPath(relative(rootReal, realpathSync(dirname(absPath))));
        if (parentRel === '..' || parentRel.startsWith('../') || /^[A-Za-z]:/.test(parentRel)) continue;
        if (!lstatSync(absPath).isFile()) continue;
      } catch {
        continue;
      }
      orphans.add(absPath);
    }
  }
  return [...orphans].sort();
}

/** Builds per-family emitter options with matching `out_dir`/`areas` routing semantics. */
export function buildCodegenTargetOptions(
  config: CanonConfig,
  usedExplicitOutDir: boolean,
  usedExplicitFiles = false,
  workspaceRoot?: string,
): Readonly<Record<string, Readonly<Record<string, unknown>>>> {
  const stripRouting = <
    T extends {
      readonly out_dir?: string;
      readonly areas: Readonly<Record<string, string>>;
      readonly imports?: Readonly<Record<string, string>>;
      readonly auto_areas?: boolean;
      readonly auto_imports?: boolean;
    },
  >(
    cfg: T,
  ): Omit<T, 'out_dir'> & {
    readonly areas: Readonly<Record<string, string>>;
    readonly imports?: Readonly<Record<string, string>>;
    readonly auto_areas?: boolean;
    readonly auto_imports?: boolean;
  } => {
    const { out_dir: _drop, ...rest } = cfg;
    return {
      ...rest,
      areas: {},
      ...(rest.imports !== undefined ? { imports: {} } : {}),
      ...(rest.auto_areas !== undefined ? { auto_areas: false } : {}),
      ...(rest.auto_imports !== undefined ? { auto_imports: false } : {}),
    };
  };
  const needsFallbackDir = (
    cfg: { readonly out_dir?: string; readonly areas: Readonly<Record<string, string>>; readonly auto_areas?: boolean } | undefined,
  ): boolean =>
    !usedExplicitOutDir && cfg !== undefined && cfg.out_dir === undefined && (Object.keys(cfg.areas).length > 0 || cfg.auto_areas === true);

  const rawTs = config.codegen.ts;
  const tsCodegen = rawTs !== undefined && usedExplicitOutDir ? { ...stripRouting(rawTs), runtime_roots: [] } : rawTs;
  const rawPy = config.codegen.python;
  const pyCodegen = rawPy !== undefined && usedExplicitOutDir ? stripRouting(rawPy) : rawPy;
  const rawRust = config.codegen.rust;
  const rustCodegen = rawRust !== undefined && usedExplicitOutDir ? { ...stripRouting(rawRust), runtime_roots: [] } : rawRust;

  return {
    ts: {
      codec: config.codec,
      ...(tsCodegen !== undefined ? { codegen: tsCodegen } : {}),
      ...(needsFallbackDir(rawTs) ? { defaultOutDir: config.project.gen_dir } : {}),
      ...(usedExplicitFiles ? { skipRuntimeShake: true } : {}),
      ...(!usedExplicitOutDir && tsCodegen?.auto_imports === true && workspaceRoot !== undefined
        ? { packageJsonFiles: collectDiskPackageJsonFiles(workspaceRoot) }
        : {}),
    },
    python: {
      codec: config.codec,
      ...(pyCodegen !== undefined ? { codegen: pyCodegen } : {}),
      ...(needsFallbackDir(rawPy) ? { defaultOutDir: config.project.gen_dir } : {}),
    },
    rust: {
      codec: config.codec,
      ...(rustCodegen !== undefined ? { codegen: rustCodegen } : {}),
      ...(needsFallbackDir(rawRust) ? { defaultOutDir: config.project.gen_dir } : {}),
    },
    'json-schema': { codec: config.codec, ...(usedExplicitOutDir ? {} : { defaultOutDir: config.project.gen_dir }) },
  };
}

/** Returns true when a codegen target writes paths rooted at the workspace rather than `gen_dir`/`--out-dir`. */
export function isRoutedCodegenTarget(
  targetId: string,
  targetOptions: Readonly<Record<string, Readonly<Record<string, unknown>>>> | undefined,
  usedExplicitOutDir: boolean,
): boolean {
  if (targetId !== 'ts' && targetId !== 'python' && targetId !== 'rust') return false;
  const cfg = targetOptions?.[targetId]?.codegen as
    { readonly out_dir?: string; readonly areas?: Readonly<Record<string, string>>; readonly auto_areas?: boolean } | undefined;
  return (
    tsAppOutRootMode(
      usedExplicitOutDir,
      cfg !== undefined && (cfg.out_dir !== undefined || Object.keys(cfg.areas ?? {}).length > 0 || cfg.auto_areas === true),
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
    return { ok: false, error: `canon check: Unknown target plugin "${t}". Available target(s): ts, python, rust` };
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
  if (config.codegen.rust !== undefined) addId('rust');
  let corruptLock = false;
  const lockPath = join(workspaceRoot, GENERATED_LOCK_REL_PATH);
  if (existsSync(lockPath)) {
    const parsedLock = parseGeneratedLock(readFileSync(lockPath, 'utf8'));
    if (parsedLock === null) {
      corruptLock = true;
    } else {
      for (const id of Object.keys(parsedLock.targets).sort()) {
        if (isFeatureScopedLockKey(id)) {
          addId(id);
          continue;
        }
        const res = resolveCliCodegenTarget(id);
        addId(res.ok ? res.id : id);
      }
    }
  }
  if (out.length > 0) return { targetIds: out, corruptLock };
  const defaults = hasConfigFile ? resolveWorkspaceTargets(config) : ['ts'];
  for (const t of defaults) {
    const canon = canonicalTargetId(t);
    addId(canon === 'python' ? 'python' : canon === 'rust' ? 'rust' : 'ts');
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
  if (targetIds.includes('rust')) {
    registry.register((await import('../targets/rust/family.ts')).rustFamilyEmitter);
  }

  const scopedLockTargets = targetIds.filter(id => isFeatureScopedLockKey(id));
  const missingEmitters = targetIds.filter(id => !isFeatureScopedLockKey(id) && !registry.has(id));
  const checkableTargets = targetIds.filter(id => !isFeatureScopedLockKey(id) && registry.has(id));
  const diags: Diagnostic[] = [];
  if (scopedLockTargets.length > 0) {
    const lockPath = join(workspaceRoot, GENERATED_LOCK_REL_PATH);
    const parsedLock = existsSync(lockPath) ? parseGeneratedLock(readFileSync(lockPath, 'utf8')) : null;
    if (parsedLock !== null) {
      const rootAbs = resolve(workspaceRoot);
      for (const scopedId of scopedLockTargets) {
        const filesMap = parsedLock.targets[scopedId];
        if (filesMap === undefined) continue;
        for (const [relPath, expectedHash] of Object.entries(filesMap).sort(([a], [b]) => a.localeCompare(b))) {
          const absPath = resolve(rootAbs, relPath);
          const normRel = toPosixPath(relative(rootAbs, absPath));
          if (normRel.length === 0 || normRel === '..' || normRel.startsWith('../') || /^[A-Za-z]:/.test(normRel)) {
            diags.push(
              makeDiagnostic('E523', relPath, zeroSpan, `Generated artifact "${relPath}" escapes workspace root.`, {
                because: `Locked entry under "${scopedId}" must stay inside the workspace.`,
              }),
            );
            continue;
          }
          if (!existsSync(absPath)) {
            diags.push(
              makeDiagnostic('E523', normRel, zeroSpan, `Generated artifact "${normRel}" is missing.`, {
                because: `Locked entry under "${scopedId}" is missing from disk.`,
                hint: `Run "canon codegen --target ${scopedId.split(':')[0]} --features ${scopedId.split(':')[1]!.replaceAll('+', ',')}" to regenerate.`,
              }),
            );
          } else if (sha256Text(readFileSync(absPath, 'utf8')) !== expectedHash) {
            diags.push(
              makeDiagnostic('E523', normRel, zeroSpan, `Generated artifact "${normRel}" is stale.`, {
                because: `File digest does not match ${GENERATED_LOCK_REL_PATH} target "${scopedId}".`,
                hint: `Run "canon codegen --target ${scopedId.split(':')[0]} --features ${scopedId.split(':')[1]!.replaceAll('+', ',')}" to regenerate.`,
              }),
            );
          }
        }
      }
    }
  }
  diags.push(
    ...missingEmitters.map(id =>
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
    ),
  );
  if (checkableTargets.length === 0) return diags;

  const defaultOutDir = hasConfigFile
    ? workspaceRoot === cwd
      ? config.project.gen_dir
      : resolve(workspaceRoot, config.project.gen_dir)
    : '.';
  const targetOptions = buildCodegenTargetOptions(config, false, usedExplicitFiles, workspaceRoot);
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
  const verified = verifyCodegenOutputs(
    outputs,
    resolveFileOutPath,
    hasConfigFile ? workspaceRoot : undefined,
    config.project.gen_dir,
    usedExplicitFiles,
  );
  const orphans = findOrphanedLockedFiles(
    outputs,
    resolveFileOutPath,
    hasConfigFile ? workspaceRoot : undefined,
    config.project.gen_dir,
    usedExplicitFiles,
  );
  const diffs = [...verified.diffs, ...orphans.map(p => `stale: ${p}`)];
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
