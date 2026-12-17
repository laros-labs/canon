import { resolve } from 'node:path';
import {
  analyzeCanonSpecHygiene,
  CanonConfigError,
  checkProgram,
  collectCitedDecisions,
  formatDiagnosticsJson,
  parse,
  resolveWorkspaceTargets,
  type CanonConfig,
  type CanonTargetPlugin,
  type CheckedFileInput,
  type Diagnostic,
  type ProgramEnv,
} from '../core/index.ts';
import {
  cliExitCodeNumber,
  formatCliDiagnosticsHuman,
  formatCliUsageError,
  hasHelpFlag,
  parseCliWithNodeUtil,
  readFiles,
  resolveExplicitDiskPath,
  subcommandUsage,
} from './args.ts';
import {
  computeTargetBoundariesCacheKey, computeTargetHygieneCacheKey,
  loadCheckCache, runCachedTargetStep, saveCheckCache, type CheckCacheStore,
} from './check-cache.ts';
import {
  formatCheckProfileReport, handleCheckRatchet,
  resolveCheckJobCount, runParallelAreaRuntimeChecks,
} from './check-parallel.ts';
import { runGovernanceVerify } from './governance.ts';
import { diagnosticSummary } from '../core/canon_core.rules.canon.ts';
import { checkExitCode, governanceVerifierCalled, needsSourceDiscovery, shouldRunTargetAnalysis as shouldRunTargetAnalysisRule } from './canon_cli.rules.canon.ts';
import { parseTargetListFlag } from './target-select.ts';
import { expandExplicitSpecsWithWorkspaceDeps, type ParsedSpecEntry } from './test-selection.ts';
import {
  collectWorkspaceTargetFiles, discoverCanonFiles, isPythonTargetId, resolveCliWorkspaceConfig,
} from './workspace.ts';

export function hasTargetBindingsOrOwnership(program: ProgramEnv): boolean {
  return program.areaOrder.some((a) =>
    a.header.clauses.some(
      (c) =>
        c.kind === 'owns_code' ||
        c.kind === 'owns_enum' ||
        c.kind === 'binds_schema' ||
        c.kind === 'binds_fn' ||
        c.kind === 'binds_adapter',
    ),
  );
}

export function shouldRunTargetAnalysis(hasConfigFile: boolean, program: ProgramEnv): boolean {
  return shouldRunTargetAnalysisRule(hasConfigFile, hasTargetBindingsOrOwnership(program));
}

export function needsTargetBoundaryCheck(program: ProgramEnv, config: CanonConfig): boolean {
  return (
    hasTargetBindingsOrOwnership(program) ||
    Object.keys(config.code_areas).length > 0 ||
    config.boundaries.siblings_isolated.length > 0 ||
    config.boundaries.only_in.length > 0 ||
    config.boundaries.banned_calls.length > 0 ||
    config.boundaries.no_cycles === true ||
    config.boundaries.barrel !== undefined
  );
}

export function needsTargetHygieneCheck(config: CanonConfig): boolean {
  const { max_code_lines, max_test_lines, max_adapter_lines, min_clone_nodes } = config.hygiene;
  const unusedPub = config.codegen.ts_app?.unused_pub;
  return (
    max_code_lines !== undefined || max_test_lines !== undefined ||
    max_adapter_lines !== undefined || min_clone_nodes !== undefined ||
    unusedPub === 'warn' || unusedPub === 'error'
  );
}

export async function runTargetAnalysisChecks(params: {
  readonly hasConfigFile: boolean;
  readonly program: ProgramEnv;
  readonly config: CanonConfig;
  readonly workspaceRoot: string;
  readonly contents?: Map<string, string>;
  readonly targets?: readonly string[];
  readonly cache?: CheckCacheStore;
}): Promise<
  | { readonly ok: true; readonly diagnostics: readonly Diagnostic[]; readonly cacheHits?: number; readonly cacheTotal?: number }
  | { readonly ok: false; readonly error: string }
> {
  const { hasConfigFile, program, config, workspaceRoot, contents, targets, cache } = params;
  if (!shouldRunTargetAnalysis(hasConfigFile, program)) {
    return { ok: true, diagnostics: [] };
  }
  const activeTargets = resolveWorkspaceTargets(config, targets);
  const runBoundaries = needsTargetBoundaryCheck(program, config);
  const runHygiene = needsTargetHygieneCheck(config);
  const diagnostics: Diagnostic[] = [];
  const targetStats = { hits: 0, total: 0 };

  for (const targetId of activeTargets) {
    const loaded = await loadTargetPlugin(targetId, config);
    if (!loaded.ok) {
      return { ok: false, error: loaded.error };
    }
    if (!needsSourceDiscovery(hasTargetBindingsOrOwnership(program), runBoundaries, runHygiene)) continue;

    const plugin = loaded.plugin;
    const targetFilesFound = collectWorkspaceTargetFiles(workspaceRoot, config.project.gen_dir, targetId);
    if (contents !== undefined) {
      for (const f of targetFilesFound) {
        if (!contents.has(f.path)) contents.set(f.path, f.content);
      }
    }
    const ctx = { program, config, workspaceRoot, files: targetFilesFound };
    try {
      if (runBoundaries && plugin.analyzeBoundaries !== undefined) {
        const bKey = computeTargetBoundariesCacheKey(targetId, config, workspaceRoot, targetFilesFound, program);
        diagnostics.push(...runCachedTargetStep(cache, 'targetBoundaries', bKey, () => plugin.analyzeBoundaries!(ctx), targetStats));
      }
      if (runHygiene && plugin.analyzeHygiene !== undefined) {
        const hKey = computeTargetHygieneCacheKey(targetId, config, targetFilesFound, program, workspaceRoot);
        diagnostics.push(...runCachedTargetStep(cache, 'targetHygiene', hKey, () => plugin.analyzeHygiene!(ctx), targetStats));
      }
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }
  return { ok: true, diagnostics, cacheHits: targetStats.hits, cacheTotal: targetStats.total };
}

export async function loadTargetPlugin(
  targetId: string,
  config?: CanonConfig,
): Promise<{ readonly ok: true; readonly plugin: CanonTargetPlugin } | { readonly ok: false; readonly error: string }> {
  const normId = targetId.trim().toLowerCase();
  let plugin: CanonTargetPlugin;
  try {
    if (isPythonTargetId(normId)) {
      const mod = await import('../targets/python/plugin.ts');
      plugin = mod.pythonTargetPlugin;
    } else if (normId === 'typescript' || normId === 'ts' || normId === 'ts-oracle') {
      const mod = await import('../targets/ts/plugin.ts');
      plugin = mod.createDefaultTargetRegistry().get(normId) ?? mod.tsTargetPlugin;
    } else {
      return {
        ok: false,
        error: `Unknown target plugin "${targetId}". Available target(s): typescript, python`,
      };
    }
    if (config !== undefined && plugin.validateConfig !== undefined) {
      plugin.validateConfig(config);
    }
  } catch (err) {
    if (err instanceof CanonConfigError) {
      return { ok: false, error: err.message };
    }
    const msg = err instanceof Error ? err.message : String(err);
    const code = (err as { code?: unknown })?.code;
    if (msg.includes('typescript')) {
      return {
        ok: false,
        error:
          'Target analysis requires "typescript" to be installed (bun add -d typescript or npm install -D typescript).',
      };
    }
    if (code === 'ERR_MODULE_NOT_FOUND') {
      const missingMatch = /Cannot find package ['"]([^'"]+)['"]/.exec(msg);
      const pkg = missingMatch?.[1];
      return {
        ok: false,
        error:
          pkg !== undefined
            ? `Failed to load target plugin: missing package "${pkg}" (${msg}).`
            : `Failed to load target plugin: ${msg}`,
      };
    }
    return { ok: false, error: `Failed to load target plugin: ${msg}` };
  }

  return { ok: true, plugin };
}

export function finalizeCheckOutput(
  targetFiles: readonly string[],
  contents: Map<string, string>,
  allDiags: Diagnostic[],
  json: boolean,
  govFailed: boolean,
): number {
  const hasErrorsOnly = allDiags.some((d) => d.severity === 'error');
  const hasWarnings = allDiags.some((d) => d.severity === 'warning');
  const exitCode = cliExitCodeNumber(checkExitCode(true, diagnosticSummary(hasErrorsOnly, hasWarnings), govFailed));
  const hasErrors = exitCode !== 0;
  if (json) {
    console.log(formatDiagnosticsJson(allDiags));
  } else if (allDiags.length > 0) {
    console.error(formatCliDiagnosticsHuman(allDiags, contents));
    if (!hasErrors) {
      console.log(`canon check: ${targetFiles.length} file(s) ok`);
    }
  } else {
    console.log(`canon check: ${targetFiles.length} file(s) ok`);
  }

  return exitCode;
}

/** Runs `canon check` (parse, type/law check, optional target analysis, hygiene ratchet, and governance verify). */
export async function runCheck(args: readonly string[]): Promise<number> {
  if (hasHelpFlag(args)) {
    console.log(subcommandUsage('check'));
    return 0;
  }
  const cwd = process.cwd();
  const cfgRes = resolveCliWorkspaceConfig(args, cwd);
  if (!cfgRes.ok) {
    console.error(formatCliUsageError('check', cfgRes.error));
    return 2;
  }
  const parsed = parseCliWithNodeUtil('check', cfgRes.restArgs, {
    json: { type: 'boolean' },
    draft: { type: 'boolean' },
    jobs: { type: 'string' },
    profile: { type: 'boolean' },
    'no-cache': { type: 'boolean' },
    ratchet: { type: 'boolean' },
    'ratchet-update': { type: 'boolean' },
    'ratchet-file': { type: 'string' },
    target: { type: 'string', multiple: true },
  });
  if (parsed === null) return 2;
  const jobs = resolveCheckJobCount(parsed.values.jobs);
  if (jobs === null) {
    console.error(formatCliUsageError('check', '"--jobs" requires a positive integer'));
    return 2;
  }
  const profile = parsed.values.profile === true || process.env.CANON_PROFILE === '1';
  const noCache = parsed.values['no-cache'] === true || process.env.CANON_NO_CACHE === '1';
  const tTotalStart = profile ? Date.now() : 0;
  const cliTargets = parseTargetListFlag(parsed.values.target, 'check');
  if (cliTargets === null) return 2;
  for (const t of cliTargets) {
    const clean = t.trim().toLowerCase();
    if (!isPythonTargetId(clean) && clean !== 'typescript' && clean !== 'ts' && clean !== 'ts-oracle') {
      console.error(`canon check: Unknown target plugin "${t}". Available target(s): typescript, python`);
      return 2;
    }
  }

  const usedExplicitFiles = parsed.positionals.length > 0;
  const targetFiles = usedExplicitFiles
    ? parsed.positionals
    : discoverCanonFiles(cfgRes.workspaceRoot, cfgRes.config.project.specs_dir);
  if (targetFiles.length === 0) {
    console.error(
      !usedExplicitFiles && !cfgRes.hasConfigFile
        ? formatCliUsageError('check', 'expected at least one file')
        : `canon check: no .canon files found under "${cfgRes.config.project.specs_dir}"`,
    );
    return 2;
  }
  const filesBaseDir = usedExplicitFiles ? cwd : cfgRes.workspaceRoot;
  const diskPaths = new Map<string, string>();
  for (const file of targetFiles) {
    diskPaths.set(
      file,
      usedExplicitFiles
        ? resolveExplicitDiskPath(file, cwd, cfgRes.workspaceRoot, cfgRes.hasConfigFile)
        : resolve(cfgRes.workspaceRoot, file),
    );
  }
  const { contents, ok } = readFiles(targetFiles, filesBaseDir, diskPaths);
  if (!ok) return 2;

  const workspaceRoot = cfgRes.workspaceRoot;
  const json = parsed.values.json === true;
  const draft = parsed.values.draft === true;
  const ratchetFlag = parsed.values.ratchet === true;
  const ratchetUpdate = parsed.values['ratchet-update'] === true;
  const ratchetFileFlag =
    typeof parsed.values['ratchet-file'] === 'string' && parsed.values['ratchet-file'].length > 0
      ? parsed.values['ratchet-file']
      : undefined;

  const allDiags: Diagnostic[] = [];
  const tParseStart = profile ? Date.now() : 0;
  const explicitEntries: ParsedSpecEntry[] = [];
  for (const file of targetFiles) {
    const src = contents.get(file)!;
    const { ast, diagnostics } = parse(src, file);
    explicitEntries.push({ file, ast, diagnostics });
    allDiags.push(...diagnostics);
  }
  const parseMs = profile ? Date.now() - tParseStart : 0;

  let parsedSpecs: CheckedFileInput[];
  let requestedAreas: ReadonlySet<string> | undefined;
  if (usedExplicitFiles && cfgRes.hasConfigFile) {
    const exp = expandExplicitSpecsWithWorkspaceDeps({
      explicitEntries,
      contents,
      explicitDiskPaths: diskPaths,
      workspaceRoot,
      hasConfigFile: cfgRes.hasConfigFile,
      specsDir: cfgRes.config.project.specs_dir,
    });
    parsedSpecs = [...exp.checkedSpecs];
    requestedAreas = exp.requestedAreas;
    allDiags.push(...exp.extraDiags);
  } else {
    parsedSpecs = explicitEntries
      .filter((e): e is ParsedSpecEntry & { readonly ast: NonNullable<ParsedSpecEntry['ast']> } => e.ast !== null)
      .map((e) => ({ file: e.file, ast: e.ast }));
  }

  const strictImportsOnly = cfgRes.hasConfigFile && !usedExplicitFiles;
  const checkCache = cfgRes.hasConfigFile && !noCache ? loadCheckCache(workspaceRoot) : undefined;
  const staticRes = checkProgram(parsedSpecs, { draft, strictImportsOnly, skipRuntimeChecks: true, collectTimings: profile });

  const tParallelStart = profile ? Date.now() : 0;
  let runtimeWallMs = 0;
  let targetWallMs = 0;
  const [runtimeRes, targetRes] = await Promise.all([
    runParallelAreaRuntimeChecks({
      program: staticRes.program, parsedSpecs, contents, staticDiags: staticRes.diagnostics,
      draft, strictImportsOnly, jobs, collectTimings: profile, cache: checkCache,
    }).then((r) => {
      if (profile) runtimeWallMs = Date.now() - tParallelStart;
      return r;
    }),
    runTargetAnalysisChecks({
      hasConfigFile: cfgRes.hasConfigFile, program: staticRes.program, config: cfgRes.config,
      workspaceRoot, contents, targets: cliTargets, cache: checkCache,
    }).then((r) => {
      if (profile) targetWallMs = Date.now() - tParallelStart;
      return r;
    }),
  ]);
  if (checkCache !== undefined) saveCheckCache(workspaceRoot, checkCache);
  for (const d of [...staticRes.diagnostics, ...runtimeRes.diagnostics]) {
    if (requestedAreas !== undefined && d.severity !== 'error' && d.area !== undefined && !requestedAreas.has(d.area)) {
      continue;
    }
    allDiags.push(d);
  }
  const tHygieneStart = profile ? Date.now() : 0;
  allDiags.push(...analyzeCanonSpecHygiene(staticRes.program, cfgRes.config, contents));
  const hygieneMs = profile ? Date.now() - tHygieneStart : 0;

  if (!targetRes.ok) {
    console.error(`canon check: ${targetRes.error}`);
    return 2;
  }
  allDiags.push(...targetRes.diagnostics);

  let govFailed = false;
  if (governanceVerifierCalled(cfgRes.config.governance.enabled, cfgRes.config.governance.verify_cmd !== undefined, false, false)) {
    const gov = runGovernanceVerify(
      cfgRes.config.governance.verify_cmd!,
      { cited_decisions: collectCitedDecisions(staticRes.program) },
      workspaceRoot,
    );
    allDiags.push(...gov.diagnostics);
    govFailed = !gov.ok;
  }

  if (profile) {
    const cacheSummary =
      checkCache !== undefined
        ? `area:${runtimeRes.cacheHits}/${runtimeRes.cacheTotal},target:${targetRes.cacheHits ?? 0}/${targetRes.cacheTotal ?? 0}`
        : undefined;
    console.error(formatCheckProfileReport({
      totalMs: Date.now() - tTotalStart,
      parseMs,
      resolveMs: staticRes.timings?.resolveMs ?? 0,
      declsMs: staticRes.timings?.declsMs ?? 0,
      decisionsMs: staticRes.timings?.decisionsMs ?? 0,
      runtimeWallMs,
      hygieneMs,
      targetWallMs,
      workerCount: runtimeRes.workerCount,
      ...(cacheSummary !== undefined ? { cacheSummary } : {}),
      areas: runtimeRes.areaTimings,
    }));
  }

  const ratchetExit = handleCheckRatchet({
    workspaceRoot, config: cfgRes.config, ratchetFlag, ratchetUpdate, ratchetFileFlag,
    usedExplicitFiles, cliTargets, json, allDiags,
  });
  if (ratchetExit !== 0) return ratchetExit;

  return finalizeCheckOutput(targetFiles, contents, allDiags, json, govFailed);
}
