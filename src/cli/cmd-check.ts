import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import {
  analyzeCanonSpecHygiene,
  applyHygieneRatchet,
  buildRatchetBaselineFromDiagnostics,
  CanonConfigError,
  checkProgram,
  collectCitedDecisions,
  formatDiagnosticsJson,
  parse,
  parseHygieneRatchetJson,
  resolveWorkspaceTargets,
  serializeHygieneRatchetJson,
  type CanonConfig,
  type CanonTargetPlugin,
  type CheckedFileInput,
  type Diagnostic,
  type ProgramEnv,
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
import { runGovernanceVerify } from './governance.ts';
import { parseTargetListFlag } from './target-select.ts';
import { expandExplicitSpecsWithWorkspaceDeps, type ParsedSpecEntry } from './test-selection.ts';
import {
  collectWorkspaceTargetFiles,
  discoverCanonFiles,
  isPythonTargetId,
  resolveCliWorkspaceConfig,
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
  return hasConfigFile || hasTargetBindingsOrOwnership(program);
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
  return (
    max_code_lines !== undefined ||
    max_test_lines !== undefined ||
    max_adapter_lines !== undefined ||
    min_clone_nodes !== undefined
  );
}

export async function runTargetAnalysisChecks(params: {
  readonly hasConfigFile: boolean;
  readonly program: ProgramEnv;
  readonly config: CanonConfig;
  readonly workspaceRoot: string;
  readonly contents?: Map<string, string>;
  readonly targets?: readonly string[];
}): Promise<{ readonly ok: true; readonly diagnostics: readonly Diagnostic[] } | { readonly ok: false; readonly error: string }> {
  const { hasConfigFile, program, config, workspaceRoot, contents, targets } = params;
  if (!shouldRunTargetAnalysis(hasConfigFile, program)) {
    return { ok: true, diagnostics: [] };
  }
  const activeTargets = resolveWorkspaceTargets(config, targets);
  const runBoundaries = needsTargetBoundaryCheck(program, config);
  const runHygiene = needsTargetHygieneCheck(config);
  const diagnostics: Diagnostic[] = [];

  for (const targetId of activeTargets) {
    const loaded = await loadTargetPlugin(targetId, config);
    if (!loaded.ok) {
      return { ok: false, error: loaded.error };
    }
    if (!runBoundaries && !runHygiene) continue;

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
        diagnostics.push(...plugin.analyzeBoundaries(ctx));
      }
      if (runHygiene && plugin.analyzeHygiene !== undefined) {
        diagnostics.push(...plugin.analyzeHygiene(ctx));
      }
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }
  return { ok: true, diagnostics };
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
  const hasErrors = allDiags.some((d) => d.severity === 'error') || govFailed;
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

  return hasErrors ? 1 : 0;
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
    ratchet: { type: 'boolean' },
    'ratchet-update': { type: 'boolean' },
    'ratchet-file': { type: 'string' },
    target: { type: 'string', multiple: true },
  });
  if (parsed === null) return 2;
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
  const explicitEntries: ParsedSpecEntry[] = [];
  for (const file of targetFiles) {
    const src = contents.get(file)!;
    const { ast, diagnostics } = parse(src, file);
    explicitEntries.push({ file, ast, diagnostics });
    allDiags.push(...diagnostics);
  }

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

  const checkRes = checkProgram(parsedSpecs, {
    draft,
    strictImportsOnly: cfgRes.hasConfigFile && !usedExplicitFiles,
  });
  for (const d of checkRes.diagnostics) {
    if (requestedAreas !== undefined && d.severity !== 'error' && d.area !== undefined && !requestedAreas.has(d.area)) {
      continue;
    }
    allDiags.push(d);
  }
  allDiags.push(...analyzeCanonSpecHygiene(checkRes.program, cfgRes.config, contents));

  const targetRes = await runTargetAnalysisChecks({
    hasConfigFile: cfgRes.hasConfigFile,
    program: checkRes.program,
    config: cfgRes.config,
    workspaceRoot,
    contents,
    targets: cliTargets,
  });
  if (!targetRes.ok) {
    console.error(`canon check: ${targetRes.error}`);
    return 2;
  }
  allDiags.push(...targetRes.diagnostics);

  let govFailed = false;
  if (cfgRes.config.governance.enabled && cfgRes.config.governance.verify_cmd !== undefined) {
    const gov = runGovernanceVerify(
      cfgRes.config.governance.verify_cmd,
      { cited_decisions: collectCitedDecisions(checkRes.program) },
      workspaceRoot,
    );
    allDiags.push(...gov.diagnostics);
    govFailed = !gov.ok;
  }

  const ratchetRel = ratchetFileFlag ?? cfgRes.config.hygiene.ratchet_file ?? '.canon/hygiene-ratchet.json';
  const ratchetDiskPath = resolve(workspaceRoot, ratchetRel);
  if (ratchetUpdate) {
    if (usedExplicitFiles || cliTargets.length > 0 || allDiags.some((d) => d.severity === 'error')) {
      console.error('canon check: --ratchet-update requires a full workspace check with zero errors.');
      return 2;
    }
    const baseline = buildRatchetBaselineFromDiagnostics(allDiags);
    mkdirSync(dirname(ratchetDiskPath), { recursive: true });
    writeFileSync(ratchetDiskPath, serializeHygieneRatchetJson(baseline), 'utf8');
    if (!json) {
      console.log(
        `canon check: updated ratchet baseline "${ratchetRel}" (${Object.keys(baseline.line_budgets).length} line budget(s), ${baseline.clones.length} clone(s))`,
      );
    }
  } else if (ratchetFlag || cfgRes.config.hygiene.ratchet_file !== undefined || ratchetFileFlag !== undefined) {
    if (!existsSync(ratchetDiskPath)) {
      console.error(`canon check: ratchet baseline not found: "${ratchetRel}" (run with --ratchet-update to initialize)`);
      return 2;
    }
    let baseline;
    try {
      baseline = parseHygieneRatchetJson(readFileSync(ratchetDiskPath, 'utf8'), ratchetRel);
    } catch (err) {
      console.error(`canon check: ${err instanceof Error ? err.message : String(err)}`);
      return 2;
    }
    const ratcheted = applyHygieneRatchet(allDiags, baseline);
    allDiags.splice(0, allDiags.length, ...ratcheted.diagnostics);
  }

  return finalizeCheckOutput(targetFiles, contents, allDiags, json, govFailed);
}
