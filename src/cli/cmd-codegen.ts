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
import { buildCodegenTargetOptions, isRoutedCodegenTarget } from './codegen-check.ts';
import { verifyCodegenOutputs, writeCodegenOutputs } from './generated-lock.ts';
import { codegenOutputDir } from './canon_cli.rules.canon.ts';
import { expandExplicitSpecsWithWorkspaceDeps, type ParsedSpecEntry } from './test-selection.ts';
import { tsAppCodegenCheckExit } from '../targets/ts/canon_typescript.rules.canon.ts';
import { discoverCanonFiles, isPythonTargetId, resolveCliWorkspaceConfig } from './workspace.ts';

export interface ParsedCodegenArgs {
  readonly outDir: string;
  readonly usedExplicitOutDir: boolean;
  readonly targets: readonly string[];
  readonly emitters: readonly string[];
  readonly listTargets: boolean;
  readonly draft?: boolean;
  readonly check?: boolean;
  readonly files: readonly string[];
  readonly filesBaseDir: string;
  readonly usedExplicitFiles: boolean;
  readonly hasConfigFile: boolean;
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
    const resolved = usedExplicitFiles ? resolveExplicitDiskPath(file, cwd, workspaceRoot, hasConfigFile) : resolve(workspaceRoot, file);
    diskPaths.set(file, resolved);
  }

  return {
    outDir: codegenOutputDir(outDir ?? null, defaultOutDir),
    usedExplicitOutDir: outDir !== undefined,
    targets,
    emitters,
    listTargets,
    draft,
    check,
    files: finalFiles,
    filesBaseDir: usedExplicitFiles ? cwd : workspaceRoot,
    usedExplicitFiles,
    hasConfigFile,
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
  const resolvedTargetIds: string[] = [];
  const seenResolvedIds = new Set<string>();
  for (const t of rawTargets) {
    const clean = t.trim();
    const found = registry.get(clean) ?? registry.get(clean.toLowerCase());
    if (found === undefined) {
      const available = [
        ...new Set([
          'ts',
          'python',
          'ts-app',
          'python-app',
          'ts-zod',
          'py-pydantic',
          'ts-store',
          'py-store',
          'ts-adapter',
          'py-adapter',
          ...registry.list().map(e => e.id),
        ]),
      ].join(', ');
      console.error(`canon codegen: unknown target "${t}". Available target(s): ${available}`);
      return 2;
    }
    if (!seenResolvedIds.has(found.id)) {
      seenResolvedIds.add(found.id);
      resolvedTargetIds.push(found.id);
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

  const manifestCodec = targetOptions?.['ts-app']?.codec as CodecOptions | undefined;
  const checkRes = checkProgram(parsedSpecs, {
    draft: parsed.draft === true,
    strictImportsOnly: parsed.hasConfigFile && !parsed.usedExplicitFiles,
    ...(manifestCodec !== undefined ? { manifestCodec } : {}),
  });
  allDiags.push(...checkRes.diagnostics);
  if (allDiags.some(d => d.severity === 'error')) {
    console.error(formatCliDiagnosticsHuman(allDiags, contents));
    return 1;
  }

  const effectiveTargetOpts = parsed.usedExplicitFiles
    ? { ...targetOptions, 'ts-app': { ...(targetOptions?.['ts-app'] ?? {}), skipRuntimeShake: true } }
    : targetOptions;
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

  const lockWorkspaceRoot = parsed.usedExplicitOutDir ? undefined : parsed.workspaceRoot;
  if (parsed.check === true) {
    const { checked, diffs } = verifyCodegenOutputs(
      outputs,
      resolveFileOutPath,
      lockWorkspaceRoot,
      parsed.projectGenDir,
      parsed.usedExplicitFiles,
    );
    const code = tsAppCodegenCheckExit(
      diffs.some(d => d.startsWith('missing:')),
      diffs.some(d => d.startsWith('stale:')),
    );
    if (code !== 0) {
      for (const d of diffs) console.error(d);
      console.error(`canon codegen --check: ${diffs.length} file(s) missing or stale.`);
      return code;
    }
    console.log(`canon codegen --check: ${checked} file(s) up to date`);
    return code;
  }

  for (const outPath of writeCodegenOutputs(
    outputs,
    resolveFileOutPath,
    lockWorkspaceRoot,
    parsed.projectGenDir,
    parsed.usedExplicitFiles,
  )) {
    console.log(`generated ${outPath}`);
  }
  if (resolvedTargetIds.includes('ts')) {
    const barrelPath = emitWorkspaceBindsBarrel(checkRes.program, parsed.outDir, parsed.filesBaseDir);
    if (barrelPath !== null) console.log(`generated ${barrelPath}`);
  }
  return 0;
}

/** Runs `canon codegen` (resolving config, loading emitters, and emitting target files). */
export async function runCodegen(args: readonly string[]): Promise<number> {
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
  const defaultTarget = defaultTargets[0] ?? 'ts';

  const parsedRaw = parseCodegenArgs(
    cfgRes.restArgs,
    defaultOutDir,
    defaultTarget,
    cwd,
    cfgRes.workspaceRoot,
    () => (cfgRes.hasConfigFile ? discoverCanonFiles(cfgRes.workspaceRoot, cfgRes.config.project.specs_dir) : []),
    cfgRes.hasConfigFile,
  );
  if (parsedRaw === null) return 2;
  const parsed: ParsedCodegenArgs = {
    ...parsedRaw,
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
  const effectiveParsed = { ...parsed, targets: effectiveTargets };
  const wantedTargets = effectiveTargets;
  const lowerTargets = wantedTargets.map(t => t.trim().toLowerCase());
  const wantsTs = parsed.listTargets || lowerTargets.some(t => t === 'ts' || t === 'typescript' || t === 'ts-oracle');
  if (wantsTs && !registry.has('ts') && !registry.has('typescript') && !registry.has('ts-oracle')) {
    const { tsOracleEmitter } = await import('../targets/ts/emitter.ts');
    registry.register(tsOracleEmitter);
  }
  const wantsPy = parsed.listTargets || lowerTargets.some(t => isPythonTargetId(t));
  if (wantsPy && !registry.has('python') && !registry.has('py') && !registry.has('py-oracle')) {
    const { pythonOracleEmitter } = await import('../targets/python/emitter.ts');
    registry.register(pythonOracleEmitter);
  }
  const wantsTsApp = parsed.listTargets || lowerTargets.some(t => ['ts-app', 'ts-contract', 'ts-contracts', 'typescript-app'].includes(t));
  if (wantsTsApp && !registry.has('ts-app')) {
    const { tsAppEmitter } = await import('../targets/ts/app-emitter.ts');
    registry.register(tsAppEmitter);
  }
  const wantsPyApp = parsed.listTargets || lowerTargets.some(t => ['python-app', 'py-app', 'py-contract', 'py-contracts'].includes(t));
  if (wantsPyApp && !registry.has('python-app')) {
    const { pythonAppEmitter } = await import('../targets/python/app-emitter.ts');
    registry.register(pythonAppEmitter);
  }
  const wantsTsZod = parsed.listTargets || lowerTargets.some(t => ['ts-zod', 'zod', 'ts-zod4'].includes(t));
  if (wantsTsZod && !registry.has('ts-zod') && !registry.has('zod') && !registry.has('ts-zod4')) {
    const { tsZodEmitter } = await import('../targets/ts/zod-emitter.ts');
    registry.register(tsZodEmitter);
  }
  const wantsPyPydantic =
    parsed.listTargets || lowerTargets.some(t => ['py-pydantic', 'python-pydantic', 'pydantic'].includes(t));
  if (
    wantsPyPydantic &&
    !registry.has('py-pydantic') &&
    !registry.has('python-pydantic') &&
    !registry.has('pydantic')
  ) {
    const { pythonPydanticEmitter } = await import('../targets/python/pydantic-emitter.ts');
    registry.register(pythonPydanticEmitter);
  }
  const wantsTsStore = parsed.listTargets || lowerTargets.some(t => ['ts-store', 'store', 'ts-storeport'].includes(t));
  if (wantsTsStore && !registry.has('ts-store') && !registry.has('store') && !registry.has('ts-storeport')) {
    const { tsStoreEmitter } = await import('../targets/ts/store-emitter.ts');
    registry.register(tsStoreEmitter);
  }
  const wantsPyStore = parsed.listTargets || lowerTargets.some(t => ['py-store', 'python-store', 'py-storeport'].includes(t));
  if (wantsPyStore && !registry.has('py-store') && !registry.has('python-store') && !registry.has('py-storeport')) {
    const { pythonStoreEmitter } = await import('../targets/python/store-emitter.ts');
    registry.register(pythonStoreEmitter);
  }
  const wantsTsAdapter = parsed.listTargets || lowerTargets.some(t => ['ts-adapter', 'adapter', 'ts-adapter-factory'].includes(t));
  if (wantsTsAdapter && !registry.has('ts-adapter') && !registry.has('adapter') && !registry.has('ts-adapter-factory')) {
    const { tsAdapterEmitter } = await import('../targets/ts/adapter-emitter.ts');
    registry.register(tsAdapterEmitter);
  }
  const wantsPyAdapter =
    parsed.listTargets || lowerTargets.some(t => ['py-adapter', 'python-adapter', 'py-adapter-factory'].includes(t));
  if (wantsPyAdapter && !registry.has('py-adapter') && !registry.has('python-adapter') && !registry.has('py-adapter-factory')) {
    const { pythonAdapterEmitter } = await import('../targets/python/adapter-emitter.ts');
    registry.register(pythonAdapterEmitter);
  }
  const targetOptions = buildCodegenTargetOptions(cfgRes.config, parsed.usedExplicitOutDir, parsed.usedExplicitFiles);
  return executeCodegen(effectiveParsed, registry, loadedIds, targetOptions);
}
