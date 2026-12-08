import {
  checkProgram,
  collectCitedDecisions,
  formatDiagnosticsJson,
  parse,
  type CanonTargetPlugin,
  type CheckedFileInput,
  type Diagnostic,
  type ProgramEnv,
  type TargetRegistry,
} from '../core/index.ts';
import {
  formatCliDiagnosticsHuman,
  hasHelpFlag,
  parseFileCommandArgs,
  subcommandUsage,
} from './args.ts';
import { runGovernanceVerify } from './governance.ts';
import { expandExplicitSpecsWithWorkspaceDeps, type ParsedSpecEntry } from './test-selection.ts';
import { collectWorkspaceTsFiles } from './workspace.ts';

export function shouldRunTargetAnalysis(hasConfigFile: boolean, program: ProgramEnv): boolean {
  return (
    hasConfigFile ||
    program.areaOrder.some((a) =>
      a.header.clauses.some(
        (c) => c.kind === 'owns_code' || c.kind === 'owns_enum' || c.kind === 'binds_schema',
      ),
    )
  );
}

export async function loadTargetPlugin(
  targetId: string,
): Promise<{ readonly ok: true; readonly plugin: CanonTargetPlugin } | { readonly ok: false; readonly error: string }> {
  let registry: TargetRegistry;
  try {
    const mod = await import('../targets/ts/plugin.ts');
    registry = mod.createDefaultTargetRegistry();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const code = (err as { code?: unknown })?.code;
    if (msg.includes('typescript')) {
      return {
        ok: false,
        error:
          'Target analysis requires "typescript" to be installed (npm install -D typescript).',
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

  const plugin = registry.get(targetId);
  if (plugin === undefined) {
    const available = registry.list().map((p) => p.id).join(', ');
    return {
      ok: false,
      error: `Unknown target plugin "${targetId}". Available target(s): ${available || '(none)'}`,
    };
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

/** Runs `canon check` (parse, type/law check, optional target analysis, and governance verify). */
export async function runCheck(args: readonly string[]): Promise<number> {
  if (hasHelpFlag(args)) {
    console.log(subcommandUsage('check'));
    return 0;
  }
  const prep = parseFileCommandArgs('check', args, new Set(['--json', '--draft']), true);
  if (prep === null) return 2;

  const { cfgRes, flags, files: targetFiles, contents } = prep;
  const workspaceRoot = cfgRes.workspaceRoot;
  const json = flags.has('--json');
  const draft = flags.has('--draft');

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
  if (prep.usedExplicitFiles && cfgRes.hasConfigFile) {
    const exp = expandExplicitSpecsWithWorkspaceDeps({
      explicitEntries,
      contents,
      explicitDiskPaths: prep.diskPaths ?? new Map<string, string>(),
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
    strictImportsOnly: cfgRes.hasConfigFile && !prep.usedExplicitFiles,
  });
  for (const d of checkRes.diagnostics) {
    if (requestedAreas !== undefined && d.severity !== 'error' && d.area !== undefined && !requestedAreas.has(d.area)) {
      continue;
    }
    allDiags.push(d);
  }

  if (shouldRunTargetAnalysis(cfgRes.hasConfigFile, checkRes.program)) {
    const loaded = await loadTargetPlugin(cfgRes.config.project.target);
    if (!loaded.ok) {
      console.error(`canon check: ${loaded.error}`);
      return 2;
    }
    const plugin = loaded.plugin;
    const tsFiles = collectWorkspaceTsFiles(workspaceRoot, cfgRes.config.project.gen_dir);
    for (const f of tsFiles) {
      if (!contents.has(f.path)) contents.set(f.path, f.content);
    }
    const ctx = {
      program: checkRes.program,
      config: cfgRes.config,
      workspaceRoot,
      files: tsFiles,
    };
    if (plugin.analyzeBoundaries !== undefined) {
      allDiags.push(...plugin.analyzeBoundaries(ctx));
    }
    if (plugin.analyzeHygiene !== undefined) {
      allDiags.push(...plugin.analyzeHygiene(ctx));
    }
  }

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

  return finalizeCheckOutput(targetFiles, contents, allDiags, json, govFailed);
}
