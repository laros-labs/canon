import { unlinkSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  checkProgram,
  createDefaultEmitterRegistry,
  emitProgram,
  isCanonEmitter,
  parse,
  resolveWorkspaceTargets,
  type CheckedFileInput,
  type CodecOptions,
  type Diagnostic,
  type EmitterRegistry,
} from '../core/index.ts';
import {
  formatCliDiagnosticsHuman,
  formatCliUsageError,
  hasHelpFlag,
  parseCliWithNodeUtil,
  readFiles,
  resolveExplicitDiskPath,
  subcommandUsage,
} from './args.ts';
import { emitWorkspaceBindsBarrel } from './binds-barrel.ts';
import { codegenOutputDir } from './canon_cli.rules.canon.ts';
import {
  applyCliCodegenFeatures,
  buildCodegenTargetOptions,
  findOrphanedLockedFiles,
  isRoutedCodegenTarget,
  resolveRequestedCodegenTargets,
} from './codegen-check.ts';
import { buildTargetLockEntries, resolveCodegenLockTargetKey, verifyCodegenOutputs, writeCodegenOutputs } from './generated-lock.ts';
import { loadWorkspaceDependencies } from './dependencies.ts';
import { parseCliFeaturesFlag, resolveCliCodegenTarget, validateFeaturesForTarget } from './target-resolve.ts';
import { expandExplicitSpecsWithWorkspaceDeps, type ParsedSpecEntry } from './test-selection.ts';
import { tsAppCodegenCheckExit } from '../targets/ts/canon_typescript.rules.canon.ts';
import { discoverCanonFiles, resolveCliWorkspaceConfig } from './workspace.ts';
import { maybeDispatchWorkspaceCommand } from './workspace-dispatch.ts';

export interface ParsedCodegenArgs {
  readonly outDir: string;
  readonly usedExplicitOutDir: boolean;
  readonly targets: readonly string[];
  readonly features?: readonly string[];
  readonly emitters: readonly string[];
  readonly listTargets: boolean;
  readonly draft?: boolean;
  readonly check?: boolean;
  readonly config?: import('../core/index.ts').CanonConfig;
  readonly files: readonly string[];
  readonly filesBaseDir: string;
  readonly usedExplicitFiles: boolean;
  readonly hasConfigFile: boolean;
  readonly cwd?: string;
  readonly workspaceRoot?: string;
  readonly specsDir?: string;
  readonly projectGenDir?: string;
  readonly diskPaths?: ReadonlyMap<string, string>;
  readonly defaultTarget: string;
}

export function parseCodegenArgs(
  args: readonly string[],
  defaultOutDir: string,
  defaultTarget: string,
  cwd: string,
  workspaceRoot: string,
  discoverFiles: () => readonly string[],
  hasConfigFile = false,
): ParsedCodegenArgs | null {
  const parsed = parseCliWithNodeUtil('codegen', args, {
    'out-dir': { type: 'string' },
    target: { type: 'string', multiple: true },
    features: { type: 'string', multiple: true },
    emitter: { type: 'string', multiple: true },
    'list-targets': { type: 'boolean' },
    draft: { type: 'boolean' },
    check: { type: 'boolean' },
  });
  if (parsed === null) return null;

  const outDir = typeof parsed.values['out-dir'] === 'string' ? parsed.values['out-dir'] : undefined;
  const targets: string[] = [];
  const rawTargets = Array.isArray(parsed.values.target) ? parsed.values.target : [];
  for (const val of rawTargets) {
    if (typeof val !== 'string') continue;
    const parts = val.split(',').map(s => s.trim());
    if (parts.some(p => p.length === 0)) {
      console.error(formatCliUsageError('codegen', '"--target" requires a non-empty target id'));
      return null;
    }
    targets.push(...parts);
  }
  const rawFeatures = (Array.isArray(parsed.values.features) ? parsed.values.features : []).filter(
    (s): s is string => typeof s === 'string',
  );
  const featuresRes = parseCliFeaturesFlag(rawFeatures);
  if (!featuresRes.ok) {
    console.error(formatCliUsageError('codegen', featuresRes.error));
    return null;
  }

  const emitters = (Array.isArray(parsed.values.emitter) ? parsed.values.emitter : []).filter((s): s is string => typeof s === 'string');
  const listTargets = parsed.values['list-targets'] === true;
  const draft = parsed.values.draft === true;
  const check = parsed.values.check === true;
  const files = parsed.positionals;

  const usedExplicitFiles = files.length > 0;
  const finalFiles = usedExplicitFiles ? files : [...discoverFiles()];
  if (!listTargets && finalFiles.length === 0) {
    console.error(formatCliUsageError('codegen', 'expected at least one file'));
    return null;
  }

  const diskPaths = new Map<string, string>();
  for (const file of finalFiles) {
    diskPaths.set(
      file,
      usedExplicitFiles ? resolveExplicitDiskPath(file, cwd, workspaceRoot, hasConfigFile) : resolve(workspaceRoot, file),
    );
  }

  return {
    outDir: codegenOutputDir(outDir ?? null, defaultOutDir),
    usedExplicitOutDir: outDir !== undefined,
    targets,
    ...(featuresRes.features !== undefined ? { features: featuresRes.features } : {}),
    emitters,
    listTargets,
    draft,
    check,
    files: finalFiles,
    filesBaseDir: usedExplicitFiles ? cwd : workspaceRoot,
    usedExplicitFiles,
    hasConfigFile,
    cwd,
    workspaceRoot,
    diskPaths,
    defaultTarget,
  };
}

export async function loadEmitterModule(specifier: string, registry: EmitterRegistry): Promise<readonly string[]> {
  const isPath = specifier.startsWith('.') || specifier.startsWith('/') || /^[A-Za-z]:/.test(specifier);
  const importRef = isPath ? pathToFileURL(resolve(specifier)).href : specifier;

  const mod = (await import(importRef)) as Record<string, unknown>;
  const addedIds: string[] = [];
  const registeredObjs = new Set<unknown>();

  const registerOne = (candidate: unknown): void => {
    if (registeredObjs.has(candidate)) return;
    if (!isCanonEmitter(candidate)) {
      throw new Error(`Module "${specifier}" exported an invalid CanonEmitter (requires non-empty id and emitArea or emitProgram).`);
    }
    registeredObjs.add(candidate);
    registry.register(candidate);
    addedIds.push(candidate.id);
  };

  let handled = false;
  if (typeof mod.registerEmitters === 'function') {
    const before = new Set(registry.list().map(e => e.id));
    await (mod.registerEmitters as (reg: EmitterRegistry) => unknown)(registry);
    for (const e of registry.list()) {
      if (!before.has(e.id)) addedIds.push(e.id);
    }
    handled = true;
  }

  if (mod.default !== undefined) {
    handled = true;
    for (const item of Array.isArray(mod.default) ? mod.default : [mod.default]) registerOne(item);
  }
  if (mod.emitter !== undefined) {
    handled = true;
    registerOne(mod.emitter);
  }
  if (mod.emitters !== undefined) {
    handled = true;
    if (!Array.isArray(mod.emitters)) {
      throw new Error(`Module "${specifier}" export "emitters" must be an array of CanonEmitter.`);
    }
    for (const item of mod.emitters) registerOne(item);
  }
  if (!handled) {
    throw new Error(`Module "${specifier}" does not export default, emitter, emitters, or registerEmitters(registry).`);
  }
  return addedIds;
}

export function executeCodegen(
  parsed: ParsedCodegenArgs,
  registry: EmitterRegistry,
  loadedIds: readonly string[],
  targetOptions?: Readonly<Record<string, Readonly<Record<string, unknown>>>>,
): number {
  if (parsed.listTargets) {
    for (const e of registry.list()) {
      const aliasText = e.aliases?.length ? ` (aliases: ${e.aliases.join(', ')})` : '';
      const descText = e.description !== undefined ? ` — ${e.description}` : '';
      console.log(`${e.id}${aliasText}${descText}`);
    }
    return 0;
  }

  const rawTargets = parsed.targets.length > 0 ? parsed.targets : [...new Set([parsed.defaultTarget, ...loadedIds])];
  const resolved = resolveRequestedCodegenTargets(rawTargets, registry);
  if (!resolved.ok) {
    console.error(resolved.error);
    return 2;
  }
  const resolvedTargetIds = resolved.ids;

  if (parsed.features !== undefined) {
    for (const id of resolvedTargetIds) {
      if (id !== 'ts' && id !== 'python' && id !== 'rust') continue;
      const featCheck = validateFeaturesForTarget(id, parsed.features);
      if (!featCheck.ok) {
        console.error(`canon codegen: ${featCheck.error}`);
        return 2;
      }
    }
  }

  const { contents, ok } = readFiles(parsed.files, parsed.filesBaseDir, parsed.diskPaths);
  if (!ok) return 2;

  const allDiags: Diagnostic[] = [];
  const explicitEntries: ParsedSpecEntry[] = [];
  for (const file of parsed.files) {
    const { ast, diagnostics } = parse(contents.get(file)!, file);
    explicitEntries.push({ file, ast, diagnostics });
    allDiags.push(...diagnostics);
  }
  let parsedSpecs: CheckedFileInput[];
  if (parsed.usedExplicitFiles && parsed.hasConfigFile && parsed.workspaceRoot !== undefined && parsed.specsDir !== undefined) {
    const exp = expandExplicitSpecsWithWorkspaceDeps({
      explicitEntries,
      contents,
      explicitDiskPaths: parsed.diskPaths ?? new Map(),
      workspaceRoot: parsed.workspaceRoot,
      hasConfigFile: parsed.hasConfigFile,
      specsDir: parsed.specsDir,
    });
    parsedSpecs = [...exp.checkedSpecs];
    allDiags.push(...exp.extraDiags);
  } else {
    parsedSpecs = explicitEntries
      .filter((e): e is ParsedSpecEntry & { readonly ast: NonNullable<ParsedSpecEntry['ast']> } => e.ast !== null)
      .map(e => ({ file: e.file, ast: e.ast }));
  }

  const depRes =
    parsed.hasConfigFile && parsed.workspaceRoot !== undefined && parsed.config !== undefined
      ? loadWorkspaceDependencies(parsed.config, parsed.workspaceRoot)
      : undefined;
  if (depRes !== undefined && !depRes.ok) {
    console.error(`canon codegen: ${depRes.error}`);
    return 2;
  }
  const originByFile = depRes?.ok ? depRes.originByFile : undefined;
  if (depRes !== undefined && depRes.ok && depRes.checkedSpecs.length > 0) {
    const seenFiles = new Set(parsedSpecs.map(s => s.file));
    for (const s of depRes.checkedSpecs) {
      if (!seenFiles.has(s.file)) {
        seenFiles.add(s.file);
        parsedSpecs.push(s);
      }
    }
    for (const [k, v] of depRes.contents) {
      if (!contents.has(k)) contents.set(k, v);
    }
    allDiags.push(...depRes.diagnostics);
  }

  const manifestCodec = targetOptions?.ts?.codec as CodecOptions | undefined;
  const checkRes = checkProgram(parsedSpecs, {
    draft: parsed.draft === true,
    strictImportsOnly: parsed.hasConfigFile && !parsed.usedExplicitFiles,
    ...(manifestCodec !== undefined ? { manifestCodec } : {}),
    ...(originByFile !== undefined && originByFile.size > 0 ? { originByFile } : {}),
  });
  allDiags.push(...checkRes.diagnostics);
  if (allDiags.some(d => d.severity === 'error')) {
    console.error(formatCliDiagnosticsHuman(allDiags, contents));
    return 1;
  }

  const effectiveTargetOpts = applyCliCodegenFeatures(targetOptions, resolvedTargetIds, parsed.features, parsed.usedExplicitFiles);
  let outputs;
  try {
    outputs = emitProgram(checkRes.program, {
      registry,
      targets: resolvedTargetIds,
      ...(effectiveTargetOpts !== undefined ? { targetOptions: effectiveTargetOpts } : {}),
    });
  } catch (err) {
    console.error(`canon codegen: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }

  const resolveFileOutPath = (targetId: string, relPath: string): string => {
    const base = isRoutedCodegenTarget(targetId, targetOptions, parsed.usedExplicitOutDir)
      ? (parsed.workspaceRoot ?? parsed.outDir)
      : parsed.outDir;
    return join(base, relPath);
  };

  const lockTargetByOrig = new Map<string, string>();
  const origTargetByLock = new Map<string, string>();
  for (const o of outputs) {
    const rawCg = targetOptions?.[o.targetId]?.codegen as { readonly features?: unknown } | undefined;
    const manifestFeatures = Array.isArray(rawCg?.features) ? rawCg.features.filter((f): f is string => typeof f === 'string') : undefined;
    const lockKey = resolveCodegenLockTargetKey(o.targetId, parsed.features, manifestFeatures, parsed.usedExplicitOutDir);
    lockTargetByOrig.set(o.targetId, lockKey);
    origTargetByLock.set(lockKey, o.targetId);
  }
  const lockOutputs = outputs.map(o => ({ targetId: lockTargetByOrig.get(o.targetId) ?? o.targetId, files: o.files }));
  const resolveLockFileOutPath = (lockTargetId: string, relPath: string): string =>
    resolveFileOutPath(origTargetByLock.get(lockTargetId) ?? lockTargetId, relPath);
  const resolveLockAbsOutPath = (lockTargetId: string, relPath: string): string =>
    resolve(parsed.cwd ?? process.cwd(), resolveLockFileOutPath(lockTargetId, relPath));

  let lockWorkspaceRoot = parsed.hasConfigFile ? parsed.workspaceRoot : undefined;
  if (parsed.usedExplicitOutDir && lockWorkspaceRoot !== undefined) {
    const exp = buildTargetLockEntries(lockOutputs, resolveLockAbsOutPath, lockWorkspaceRoot, parsed.projectGenDir);
    if (Object.keys(exp).length === 0) lockWorkspaceRoot = undefined;
  }
  const orphans = findOrphanedLockedFiles(
    lockOutputs,
    resolveLockAbsOutPath,
    lockWorkspaceRoot,
    parsed.projectGenDir,
    parsed.usedExplicitFiles,
  );
  if (parsed.check === true) {
    const verified = verifyCodegenOutputs(
      lockOutputs,
      resolveLockFileOutPath,
      lockWorkspaceRoot,
      parsed.projectGenDir,
      parsed.usedExplicitFiles,
      resolveLockAbsOutPath,
    );
    const diffs = [...verified.diffs, ...orphans.map(p => `stale: ${p}`)];
    const code = tsAppCodegenCheckExit(
      diffs.some(d => d.startsWith('missing:')),
      diffs.some(d => d.startsWith('stale:')),
    );
    if (code !== 0) {
      for (const d of diffs) console.error(d);
      console.error(`canon codegen --check: ${diffs.length} file(s) missing or stale.`);
      return code;
    }
    console.log(`canon codegen --check: ${verified.checked} file(s) up to date`);
    return code;
  }

  for (const orphanPath of orphans) {
    unlinkSync(orphanPath);
    console.log(`removed ${orphanPath}`);
  }
  for (const outPath of writeCodegenOutputs(
    lockOutputs,
    resolveLockFileOutPath,
    lockWorkspaceRoot,
    parsed.projectGenDir,
    parsed.usedExplicitFiles,
    resolveLockAbsOutPath,
  )) {
    console.log(`generated ${outPath}`);
  }
  if (resolvedTargetIds.includes('ts')) {
    const barrelOutDir = parsed.usedExplicitOutDir ? resolve(parsed.cwd ?? process.cwd(), parsed.outDir) : parsed.outDir;
    const barrelPath = emitWorkspaceBindsBarrel(checkRes.program, barrelOutDir, parsed.filesBaseDir);
    if (barrelPath !== null) console.log(`generated ${barrelPath}`);
  }
  return 0;
}

/** Runs `canon codegen` (resolving config, loading unified target families, and emitting files). */
export async function runCodegen(args: readonly string[]): Promise<number> {
  const wsExit = await maybeDispatchWorkspaceCommand('codegen', args, runCodegenSingle);
  return wsExit !== null ? wsExit : runCodegenSingle(args);
}

async function runCodegenSingle(args: readonly string[]): Promise<number> {
  if (hasHelpFlag(args)) {
    console.log(subcommandUsage('codegen'));
    return 0;
  }
  const cwd = process.cwd();
  const cfgRes = resolveCliWorkspaceConfig(args, cwd);
  if (!cfgRes.ok) {
    console.error(formatCliUsageError('codegen', cfgRes.error));
    return 2;
  }

  const defaultOutDir = cfgRes.hasConfigFile
    ? cfgRes.workspaceRoot === cwd
      ? cfgRes.config.project.gen_dir
      : resolve(cfgRes.workspaceRoot, cfgRes.config.project.gen_dir)
    : '.';
  const defaultTargets = cfgRes.hasConfigFile ? resolveWorkspaceTargets(cfgRes.config) : ['ts'];
  const parsedRaw = parseCodegenArgs(
    cfgRes.restArgs,
    defaultOutDir,
    defaultTargets[0] ?? 'ts',
    cwd,
    cfgRes.workspaceRoot,
    () => (cfgRes.hasConfigFile ? discoverCanonFiles(cfgRes.workspaceRoot, cfgRes.config.project.specs_dir) : []),
    cfgRes.hasConfigFile,
  );
  if (parsedRaw === null) return 2;
  const parsed: ParsedCodegenArgs = {
    ...parsedRaw,
    config: cfgRes.config,
    specsDir: cfgRes.config.project.specs_dir,
    projectGenDir: cfgRes.config.project.gen_dir,
  };

  const registry = createDefaultEmitterRegistry();
  const loadedIds: string[] = [];
  for (const spec of parsed.emitters) {
    try {
      loadedIds.push(...(await loadEmitterModule(spec, registry)));
    } catch (err) {
      console.error(`canon codegen: failed to load emitter "${spec}": ${err instanceof Error ? err.message : String(err)}`);
      return 2;
    }
  }
  const effectiveTargets = parsed.targets.length > 0 ? parsed.targets : [...new Set([...defaultTargets, ...loadedIds])];
  const resolvedSet = new Set(
    effectiveTargets.map(t => {
      const res = resolveCliCodegenTarget(t);
      return res.ok ? res.id : '';
    }),
  );
  if ((parsed.listTargets || resolvedSet.has('ts')) && !registry.has('ts')) {
    const { tsFamilyEmitter } = await import('../targets/ts/family.ts');
    registry.register(tsFamilyEmitter);
  }
  if ((parsed.listTargets || resolvedSet.has('python')) && !registry.has('python')) {
    const { pythonFamilyEmitter } = await import('../targets/python/family.ts');
    registry.register(pythonFamilyEmitter);
  }
  if ((parsed.listTargets || resolvedSet.has('rust')) && !registry.has('rust')) {
    const { rustFamilyEmitter } = await import('../targets/rust/family.ts');
    registry.register(rustFamilyEmitter);
  }
  const lowerTargets = new Set(effectiveTargets.map(t => t.trim().toLowerCase()));
  if ((parsed.listTargets || lowerTargets.has('json-schema') || lowerTargets.has('jsonschema')) && !registry.has('json-schema')) {
    const { jsonSchemaEmitter } = await import('../targets/json-schema/emitter.ts');
    registry.register(jsonSchemaEmitter);
  }
  const targetOptions = buildCodegenTargetOptions(cfgRes.config, parsed.usedExplicitOutDir, parsed.usedExplicitFiles);
  return executeCodegen({ ...parsed, targets: effectiveTargets }, registry, loadedIds, targetOptions);
}
