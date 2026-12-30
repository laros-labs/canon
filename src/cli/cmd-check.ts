import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  analyzeCanonSpecHygiene,
  applyHygieneDenyList,
  checkProgram,
  collectCitedDecisions,
  formatDiagnosticsJson,
  isExternalArea,
  parse,
  toPosixPath,
  type CheckedFileInput,
  type Diagnostic,
} from '../core/index.ts';
import {
  canonicalDiskPath,
  cliExitCodeNumber,
  formatCliDiagnosticsHuman,
  formatCliUsageError,
  hasHelpFlag,
  parseCliWithNodeUtil,
  readFiles,
  resolveExplicitDiskPath,
  subcommandUsage,
} from './args.ts';
import { loadCheckCache, saveCheckCache } from './check-cache.ts';
import { collectSpecExternConsumers } from '../core/checker/extern-check.ts';
import { buildGlueOwnershipIndex } from '../core/glue/ownership-index.ts';
import { formatPortSymbols } from '../core/glue/port-codegen-plan.ts';
import { checkUnusedPublicExternDecls } from '../core/glue/extern-plan.ts';
import {
  hasTargetBindingsOrOwnership,
  loadTargetPlugin,
  needsTargetBoundaryCheck,
  needsTargetHygieneCheck,
  runTargetAnalysisChecks,
  shouldRunTargetAnalysis,
} from './check-targets.ts';
import { formatCheckProfileReport, handleCheckRatchet, resolveCheckJobCount, runParallelAreaRuntimeChecks } from './check-parallel.ts';
import { runGovernanceVerify } from './governance.ts';
import { diagnosticSummary } from '../core/canon_core.rules.canon.ts';
import {
  checkCodegenCustomEmitterVerdict,
  checkCodegenFreshnessVerdict,
  checkExitCode,
  governanceVerifierCalled,
} from './canon_cli.rules.canon.ts';
import { checkWorkspaceCodegenFreshness, splitCheckAndCodegenTargets } from './codegen-check.ts';
import { loadWorkspaceDependencies, mergeLoadedWorkspaceDependencies } from './dependencies.ts';
import { CHECK_CLI_OPTIONS } from './option-schemas.ts';
import { runWorkspaceSecretScan } from './secret-scan.ts';
import {
  createCliVerificationSetup,
  emitSolverSetupWarnings,
  parseSolverCliFlag,
  resolveCliCheckDiagnostics,
} from './solver-setup.ts';
import { parseTargetListFlag } from './target-select.ts';
import { expandExplicitSpecsWithWorkspaceDeps, parseCsvCliFlag, type ParsedSpecEntry } from './test-selection.ts';
import { discoverCanonFiles, resolveCliWorkspaceConfig } from './workspace.ts';
import { maybeDispatchWorkspaceCommand } from './workspace-dispatch.ts';

export {
  hasTargetBindingsOrOwnership,
  loadTargetPlugin,
  needsTargetBoundaryCheck,
  needsTargetHygieneCheck,
  runTargetAnalysisChecks,
  shouldRunTargetAnalysis,
};

export function finalizeCheckOutput(
  targetFiles: readonly string[],
  contents: Map<string, string>,
  allDiags: Diagnostic[],
  json: boolean,
  govFailed: boolean,
): number {
  const hasErrorsOnly = allDiags.some(d => d.severity === 'error');
  const hasWarnings = allDiags.some(d => d.severity === 'warning');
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
  const wsExit = await maybeDispatchWorkspaceCommand('check', args, runCheckSingle);
  return wsExit !== null ? wsExit : runCheckSingle(args);
}

async function runCheckSingle(args: readonly string[]): Promise<number> {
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
  const parsed = parseCliWithNodeUtil('check', cfgRes.restArgs, CHECK_CLI_OPTIONS);
  if (parsed === null) return 2;
  const cliSolver = parseSolverCliFlag(parsed.values.solver, 'check');
  if (cliSolver === null) return 2;
  const jobs = resolveCheckJobCount(parsed.values.jobs);
  if (jobs === null) {
    console.error(formatCliUsageError('check', '"--jobs" requires a positive integer'));
    return 2;
  }
  const codegenFlag = parsed.values.codegen === true;
  const changedFlag = parsed.values.changed === true;
  const profile = parsed.values.profile === true || process.env.CANON_PROFILE === '1';
  const noCache = parsed.values['no-cache'] === true || process.env.CANON_NO_CACHE === '1';
  const tTotalStart = profile ? Date.now() : 0;
  const cliAreas = parseCsvCliFlag(parsed.values.area, 'check', '--area');
  if (cliAreas === null) return 2;
  const cliTargets = parseTargetListFlag(parsed.values.target, 'check');
  if (cliTargets === null) return 2;
  const targetSplit = splitCheckAndCodegenTargets(cliTargets, codegenFlag);
  if (!targetSplit.ok) {
    console.error(targetSplit.error);
    return 2;
  }

  const usedExplicitFiles = parsed.positionals.length > 0;
  const targetFiles = usedExplicitFiles ? parsed.positionals : discoverCanonFiles(cfgRes.workspaceRoot, cfgRes.config.project.specs_dir);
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
      .map(e => ({ file: e.file, ast: e.ast }));
  }

  const depRes = cfgRes.hasConfigFile ? loadWorkspaceDependencies(cfgRes.config, workspaceRoot) : undefined;
  if (depRes !== undefined && !depRes.ok) {
    console.error(`canon check: ${depRes.error}`);
    return 2;
  }
  const originByFile = depRes?.ok ? depRes.originByFile : undefined;
  const depDigestInputs = depRes?.ok ? depRes.depDigestInputs : undefined;
  mergeLoadedWorkspaceDependencies(depRes, parsedSpecs, contents, allDiags);

  const strictImportsOnly = cfgRes.hasConfigFile && !usedExplicitFiles;
  const checkCache = cfgRes.hasConfigFile && !noCache ? loadCheckCache(workspaceRoot) : undefined;
  const resolveRealPath = (rawPath: string): string => {
    const posix = toPosixPath(rawPath);
    if (posix.startsWith('/')) return posix;
    const canon = toPosixPath(canonicalDiskPath(rawPath, workspaceRoot));
    const rootPosix = toPosixPath(canonicalDiskPath(workspaceRoot)).replace(/\/+$/, '');
    return canon.startsWith(`${rootPosix}/`) ? canon.slice(rootPosix.length + 1) : posix;
  };
  const solverSetup = await createCliVerificationSetup({ config: cfgRes.config, cliSolver });
  emitSolverSetupWarnings(solverSetup, cfgRes.configFileName, allDiags);
  const staticRes = checkProgram(parsedSpecs, {
    draft,
    strictImportsOnly,
    skipRuntimeChecks: true,
    collectTimings: profile,
    manifestCodec: cfgRes.config.codec,
    codeAreas: cfgRes.config.code_areas,
    resolveRealPath,
    verificationBackends: solverSetup.registry,
    ...(solverSetup.solverBackendId !== undefined ? { solverBackendId: solverSetup.solverBackendId } : {}),
    verificationBudget: solverSetup.budget,
    ...(originByFile !== undefined && originByFile.size > 0 ? { originByFile } : {}),
  });
  const resolvedStaticDiags = await resolveCliCheckDiagnostics({
    setup: solverSetup,
    program: staticRes.program,
    staticDiags: staticRes.diagnostics,
    ...(staticRes.collectedMatches !== undefined ? { collectedMatches: staticRes.collectedMatches } : {}),
    includeView2Safety: true,
  });

  if (cliAreas.length > 0) {
    for (const areaName of cliAreas) {
      const env = staticRes.program.areas.get(areaName);
      if (env === undefined || isExternalArea(env)) {
        console.error(`canon check: unknown area "${areaName}"`);
        return 2;
      }
    }
    requestedAreas = new Set(cliAreas);
  }

  const glueIdxForW831 = buildGlueOwnershipIndex(staticRes.program, cfgRes.config, { resolveRealPath });
  const hasAnyExternFn = staticRes.program.areaOrder.some(a => a.spec.decls.some(d => d.kind === 'ExternFnDecl' || d.kind === 'PortDecl'));
  if (hasAnyExternFn) {
    const specConsumers = collectSpecExternConsumers(staticRes.program);
    const glueConsumers = new Set<string>();
    const packageConsumers = new Set<string>();
    const skipDirs = new Set(['node_modules', '.git', 'dist', 'target', '__pycache__', '.venv']);
    const scanDirs: Array<{ readonly dir: string; readonly isGlue: boolean }> = [];
    for (const e of glueIdxForW831.entries) {
      if (e.isGlue) scanDirs.push({ dir: resolve(workspaceRoot, e.normalizedPath), isGlue: true });
    }
    if (depRes?.ok) {
      const seenPkgRoots = new Set<string>();
      for (const meta of depRes.originByFile.values()) {
        if (meta.canonicalPackageId !== undefined && !seenPkgRoots.has(meta.canonicalPackageId)) {
          seenPkgRoots.add(meta.canonicalPackageId);
          scanDirs.push({ dir: meta.canonicalPackageId, isGlue: false });
        }
      }
      for (const f of depRes.files) {
        if (!f.file.endsWith('.canon')) scanDirs.push({ dir: f.file, isGlue: false });
      }
    }
    let collectTsIds: ((fp: string, text: string) => ReadonlySet<string>) | null = null;
    try {
      const mod = await import('../targets/ts/glue-w831.ts');
      collectTsIds = mod.collectTsReferencedIdentifiers;
    } catch {
      collectTsIds = null;
    }
    const stripForNonTs = (content: string): ReadonlySet<string> => {
      const out = new Set<string>();
      const cleaned = content
        .replace(/\/\*[\s\S]*?\*\//g, ' ')
        .replace(/\/\/[^\n]*/g, ' ')
        .replace(/(^|\s)#[^\n]*/g, '$1 ')
        .replace(/"""[\s\S]*?"""|'''[\s\S]*?'''/g, ' ')
        .replace(/(["'`])(?:\\.|(?!\1)[^\\\n])*\1/g, ' ');
      const re = /\b[A-Za-z_][A-Za-z0-9_]*\b/g;
      let m: RegExpExecArray | null;
      while ((m = re.exec(cleaned)) !== null) out.add(m[0]);
      return out;
    };
    const scanFileText = (fp: string, text: string, isGlue: boolean): void => {
      if (fp.endsWith('.canon')) return;
      const isTsFile = /\.(?:[cm]?[tj]sx?)$/.test(fp);
      const idents = isTsFile && collectTsIds !== null ? collectTsIds(fp, text) : stripForNonTs(text);
      for (const a of staticRes.program.areaOrder) {
        for (const d of a.spec.decls) {
          if (d.kind !== 'ExternFnDecl' && d.kind !== 'PortDecl') continue;
          const camel = d.name.name.replace(/_([a-z])/g, (_, ch: string) => ch.toUpperCase());
          const matched =
            idents.has(d.name.name) ||
            idents.has(camel) ||
            (d.kind === 'PortDecl' &&
              (() => {
                const ps = formatPortSymbols(d.name.name);
                return idents.has(ps.interfaceName) || idents.has(ps.guardFn) || idents.has(ps.fakeFn);
              })());
          if (matched) {
            if (isGlue || glueIdxForW831.entries.some(e => e.isGlue && fp.startsWith(e.normalizedPath))) {
              glueConsumers.add(`${a.areaName}::${d.name.name}`);
            } else {
              packageConsumers.add(`${a.areaName}::${d.name.name}`);
            }
          }
        }
      }
    };
    const visitedDirs = new Set<string>();
    const walkScan = (p: string, isGlue: boolean, rootReal: string): void => {
      if (!existsSync(p)) return;
      let lst;
      try {
        lst = lstatSync(p);
      } catch {
        return;
      }
      let real: string;
      try {
        real = realpathSync(p);
      } catch {
        return;
      }
      if (lst.isSymbolicLink() && !real.startsWith(rootReal)) return;
      let st;
      try {
        st = statSync(real);
      } catch {
        return;
      }
      if (st.isFile()) {
        try {
          scanFileText(p, readFileSync(real, 'utf8'), isGlue);
        } catch {
          // ignore unreadable binary
        }
        return;
      }
      if (!st.isDirectory()) return;
      if (visitedDirs.has(real)) return;
      visitedDirs.add(real);
      let entries;
      try {
        entries = readdirSync(real, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (skipDirs.has(entry.name)) continue;
        walkScan(resolve(real, entry.name), isGlue, rootReal);
      }
    };
    for (const [fp, text] of contents) scanFileText(fp, text, false);
    for (const s of scanDirs) {
      let rootReal = s.dir;
      try {
        rootReal = realpathSync(s.dir);
      } catch {
        continue;
      }
      walkScan(s.dir, s.isGlue, rootReal);
    }
    allDiags.push(
      ...checkUnusedPublicExternDecls({
        program: staticRes.program,
        glueIndex: glueIdxForW831,
        specConsumers,
        packageConsumers,
        glueConsumers,
      }),
    );
  }

  const tParallelStart = profile ? Date.now() : 0;
  let runtimeWallMs = 0;
  let targetWallMs = 0;
  const [runtimeRes, targetRes] = await Promise.all([
    runParallelAreaRuntimeChecks({
      program: staticRes.program,
      parsedSpecs,
      contents,
      staticDiags: resolvedStaticDiags,
      draft,
      strictImportsOnly,
      jobs,
      collectTimings: profile,
      cache: checkCache,
      ...(originByFile !== undefined && originByFile.size > 0 ? { originByFile } : {}),
      ...(depDigestInputs !== undefined && depDigestInputs.length > 0 ? { depDigestInputs } : {}),
    }).then(r => {
      if (profile) runtimeWallMs = Date.now() - tParallelStart;
      return r;
    }),
    targetSplit.skipTargetAnalysis
      ? Promise.resolve({ ok: true as const, diagnostics: [] as readonly Diagnostic[], cacheHits: 0, cacheTotal: 0 })
      : runTargetAnalysisChecks({
          hasConfigFile: cfgRes.hasConfigFile,
          program: staticRes.program,
          config: cfgRes.config,
          workspaceRoot,
          contents,
          targets: targetSplit.analyzerTargets,
          skipImportBoundaries: cliAreas.length > 0,
          cache: checkCache,
          ...(depDigestInputs !== undefined && depDigestInputs.length > 0 ? { depDigestInputs } : {}),
        }).then(r => {
          if (profile) targetWallMs = Date.now() - tParallelStart;
          return r;
        }),
  ]);
  if (checkCache !== undefined) saveCheckCache(workspaceRoot, checkCache);
  for (const d of [...resolvedStaticDiags, ...runtimeRes.diagnostics]) {
    if (requestedAreas !== undefined && d.area !== undefined && !requestedAreas.has(d.area)) {
      if (cliAreas.length > 0 || d.severity !== 'error') continue;
    }
    allDiags.push(d);
  }
  const tHygieneStart = profile ? Date.now() : 0;
  for (const d of analyzeCanonSpecHygiene(staticRes.program, cfgRes.config, contents)) {
    if (cliAreas.length > 0 && d.area !== undefined && !requestedAreas!.has(d.area)) continue;
    allDiags.push(d);
  }
  if (cfgRes.config.hygiene.scan_secrets) {
    const secretRes = await runWorkspaceSecretScan({
      workspaceRoot,
      hygiene: cfgRes.config.hygiene,
      ...(changedFlag ? { changedBaseRef: 'HEAD' } : {}),
      ...(noCache ? { noCache: true } : {}),
    });
    if (!secretRes.ok) {
      console.error(`canon check: secret scan failed: ${secretRes.error}`);
      return 2;
    }
    allDiags.push(...secretRes.diagnostics);
  }
  const hygieneMs = profile ? Date.now() - tHygieneStart : 0;

  if (!targetRes.ok) {
    console.error(`canon check: ${targetRes.error}`);
    return 2;
  }
  allDiags.push(...targetRes.diagnostics);
  const codegenDiags =
    codegenFlag && !allDiags.some(d => d.severity === 'error')
      ? await checkWorkspaceCodegenFreshness({
          workspaceRoot,
          cwd,
          hasConfigFile: cfgRes.hasConfigFile,
          config: cfgRes.config,
          program: staticRes.program,
          cliTargets,
          usedExplicitFiles,
        })
      : [];
  const codegenErrs = codegenDiags.filter(d => d.severity === 'error');
  const codegenWarns = codegenDiags.filter(d => d.severity === 'warning');
  if (checkCodegenFreshnessVerdict(codegenFlag, codegenErrs.length > 0) === 'codegen_stale_e523') {
    allDiags.push(...codegenErrs);
  }
  if (checkCodegenCustomEmitterVerdict(codegenFlag, codegenWarns.length > 0) === 'custom_emitter_warn_w524') {
    allDiags.push(...codegenWarns);
  }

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
    console.error(
      formatCheckProfileReport({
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
      }),
    );
  }

  if ((cfgRes.config.hygiene.deny?.length ?? 0) > 0) {
    const denied = applyHygieneDenyList(allDiags, cfgRes.config.hygiene.deny);
    allDiags.length = 0;
    allDiags.push(...denied);
  }

  const ratchetExit = handleCheckRatchet({
    workspaceRoot,
    config: cfgRes.config,
    ratchetFlag,
    ratchetUpdate,
    ratchetFileFlag,
    usedExplicitFiles,
    cliTargets,
    json,
    allDiags,
  });
  if (ratchetExit !== 0) return ratchetExit;
  if (ratchetUpdate) return 0;

  return finalizeCheckOutput(targetFiles, contents, allDiags, json, govFailed);
}
