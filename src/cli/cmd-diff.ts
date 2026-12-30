import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  checkProgram,
  diffPrograms,
  makeDiagnostic,
  makeSpan,
  parse,
  parseCoverageWitnessJson,
  resolveWorkspaceTargets,
  type CanonDiffReport,
  type CheckedFileInput,
  type CheckOptions,
  type Decl,
  type Diagnostic,
  type DiffWitnessInput,
  type SourceFileInput,
} from '../core/index.ts';
import { parseExternProvenance, type ExternProvenance } from '../core/glue/extern-plan.ts';
import {
  cliExitCodeNumber,
  formatCliDiagnosticsHuman,
  formatCliUsageError,
  hasHelpFlag,
  parseCliWithNodeUtil,
  subcommandUsage,
} from './args.ts';
import { diffExitCode, governanceVerifierCalled } from './canon_cli.rules.canon.ts';
import { loadTargetPlugin } from './cmd-check.ts';
import { loadWorkspaceDependencies } from './dependencies.ts';
import { runGovernanceVerify } from './governance.ts';
import { DIFF_CLI_OPTIONS } from './option-schemas.ts';
import { parseTargetListFlag } from './target-select.ts';
import { maybeDispatchWorkspaceCommand } from './workspace-dispatch.ts';
import {
  collectWorkspaceTargetFiles,
  discoverCanonFiles,
  readChangedTargetFiles,
  readGitCanonConfig,
  readGitCanonSpecs,
  resolveCliWorkspaceConfig,
  resolveGitTopLevel,
  runGit,
} from './workspace.ts';

export const DECLS_WITH_BECAUSE = new Set(['rule', 'grid', 'action', 'law', 'assume', 'invariant', 'sweep', 'example']);

export function checkInMemorySpecs(
  files: readonly SourceFileInput[],
  options?: CheckOptions,
): {
  readonly specs: readonly CheckedFileInput[];
  readonly contents: Map<string, string>;
  readonly diags: readonly Diagnostic[];
  readonly draftHoles: readonly Diagnostic[];
  readonly program: ReturnType<typeof checkProgram>['program'];
} {
  const contents = new Map<string, string>();
  const specs: CheckedFileInput[] = [];
  const diags: Diagnostic[] = [];

  for (const f of files) {
    contents.set(f.path, f.content);
    const { ast, diagnostics } = parse(f.content, f.path);
    if (ast !== null) specs.push({ file: f.path, ast });
    diags.push(...diagnostics);
  }
  const checked = checkProgram(specs, options);
  diags.push(...checked.diagnostics);
  return { specs, contents, diags, draftHoles: checked.draftHoles ?? [], program: checked.program };
}

export function formatHumanDiff(report: CanonDiffReport): string {
  const lines: string[] = [`canon diff (vs ${report.base_ref}):`];
  if (report.changed_symbols.length === 0) {
    lines.push('  no changed symbols');
  } else {
    for (const s of report.changed_symbols) {
      const decs = s.new_decisions.length > 0 ? ` [${s.new_decisions.join(', ')}]` : '';
      lines.push(`  ${s.change} ${s.area}::${s.name} (${s.kind})${decs}`);
      if (s.grid_flips !== undefined) {
        for (const flip of s.grid_flips) {
          lines.push(`    cell (${flip.inputs.join(', ')}): ${flip.old_outcome} -> ${flip.new_outcome}`);
        }
      }
    }
  }
  if (report.provider_profile_changes !== undefined && report.provider_profile_changes.length > 0) {
    for (const p of report.provider_profile_changes) {
      lines.push(
        `  provider profile ${p.change} ${p.key} (${p.changed_fields.join(', ')}; exact_replay=${p.exact_replay_compatible ? 'ok' : 'incompatible'})`,
      );
    }
  }
  if (report.affected_witnesses !== undefined && report.affected_witnesses.length > 0) {
    for (const w of report.affected_witnesses) {
      const label = w.path ?? `${w.area}${w.law !== undefined ? `::${w.law}` : ''}`;
      lines.push(`  affected witness ${label}: ${w.reason}`);
    }
  }
  if (report.code_surface !== undefined) {
    const cs = report.code_surface;
    if (cs.newExports.length > 0) lines.push(`  new exports: ${cs.newExports.join(', ')}`);
    if (cs.newTypes.length > 0) lines.push(`  new types: ${cs.newTypes.join(', ')}`);
    if (cs.newTables.length > 0) lines.push(`  new tables: ${cs.newTables.join(', ')}`);
    for (const w of cs.warnings) lines.push(`  smell: ${w}`);
  }
  return lines.join('\n');
}

function matchesDeclName(d: Decl, kind: string, name: string): boolean {
  if (d.kind === 'SectionDecl' || d.kind === 'ProseDecl') return false;
  if (d.kind === 'StateDecl') return kind === 'state' && name === 'state';
  if (d.kind === 'ExampleDecl') return kind === 'example' && d.name.value === name;
  return d.kind.slice(0, -4).toLowerCase() === kind && d.name.name === name;
}

function loadDiffWitnesses(workspaceRoot: string, genDir: string): readonly DiffWitnessInput[] {
  const dir = resolve(workspaceRoot, genDir, 'witnesses');
  if (!existsSync(dir)) return [];
  const out: DiffWitnessInput[] = [];
  let entries: string[];
  try {
    entries = readdirSync(dir)
      .filter(f => f.endsWith('.witness.json'))
      .sort();
  } catch {
    return [];
  }
  for (const name of entries) {
    const full = join(dir, name);
    try {
      const w = parseCoverageWitnessJson(readFileSync(full, 'utf8'), full);
      out.push({
        area: w.area,
        path: `${genDir}/witnesses/${name}`,
        law: w.law,
        obligationId: w.obligationId,
        ...(w.externProvenance !== undefined ? { externProvenance: w.externProvenance } : {}),
      });
    } catch {
      // Ignore malformed witness files during diff discovery.
    }
  }
  return out;
}

function parseExternProfilesJson(
  raw: string,
  label: string,
): { ok: true; profiles: Record<string, ExternProvenance> } | { ok: false; error: string } {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, error: `invalid extern profiles JSON in "${label}": expected an object map` };
    }
    const out: Record<string, ExternProvenance> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      out[k] = parseExternProvenance(v, `${label}#${k}`);
    }
    return { ok: true, profiles: out };
  } catch (err) {
    return { ok: false, error: `failed to parse extern profiles in "${label}": ${err instanceof Error ? err.message : String(err)}` };
  }
}

function loadDiffExternProfiles(
  workspaceRoot: string,
  ref: string,
  genDir: string,
):
  | {
      readonly ok: true;
      readonly baseExternProfiles?: Readonly<Record<string, ExternProvenance>>;
      readonly headExternProfiles?: Readonly<Record<string, ExternProvenance>>;
    }
  | { readonly ok: false; readonly error: string } {
  const relPath = `${genDir}/extern-profiles.json`;
  const gitRes = runGit(workspaceRoot, ['show', `${ref}:${relPath}`]);
  let baseExternProfiles: Record<string, ExternProvenance> | undefined;
  if (gitRes.ok) {
    const parsed = parseExternProfilesJson(gitRes.stdout, `${ref}:${relPath}`);
    if (!parsed.ok) return parsed;
    baseExternProfiles = parsed.profiles;
  }
  const fullHead = resolve(workspaceRoot, relPath);
  let headExternProfiles: Record<string, ExternProvenance> | undefined;
  if (existsSync(fullHead)) {
    const parsed = parseExternProfilesJson(readFileSync(fullHead, 'utf8'), relPath);
    if (!parsed.ok) return parsed;
    headExternProfiles = parsed.profiles;
  } else if (baseExternProfiles !== undefined) {
    // Deleting the baseline profiles file removes every provider profile rather than disabling checks.
    headExternProfiles = {};
  }
  return {
    ok: true,
    ...(baseExternProfiles !== undefined ? { baseExternProfiles } : {}),
    ...(headExternProfiles !== undefined ? { headExternProfiles } : {}),
  };
}

/** Runs `canon diff` comparing HEAD specs and code surface against `<base_ref>`. */
export async function runDiff(args: readonly string[]): Promise<number> {
  const wsExit = await maybeDispatchWorkspaceCommand('diff', args, runDiffSingle);
  return wsExit !== null ? wsExit : runDiffSingle(args);
}

async function runDiffSingle(args: readonly string[]): Promise<number> {
  if (hasHelpFlag(args)) {
    console.log(subcommandUsage('diff'));
    return 0;
  }
  const cwd = process.cwd();
  const cfgRes = resolveCliWorkspaceConfig(args, cwd);
  if (!cfgRes.ok) {
    console.error(formatCliUsageError('diff', cfgRes.error));
    return 2;
  }

  const parsed = parseCliWithNodeUtil('diff', cfgRes.restArgs, DIFF_CLI_OPTIONS);
  if (parsed === null) return 2;
  if (parsed.positionals.length > 1) {
    console.error(formatCliUsageError('diff', `unexpected extra argument "${parsed.positionals[1]}"`));
    return 2;
  }
  const cliTargets = parseTargetListFlag(parsed.values.target, 'diff');
  if (cliTargets === null) return 2;
  const json = parsed.values.json === true;
  const strict = parsed.values.strict === true;
  const baseRef = parsed.positionals[0];

  const workspaceRoot = cfgRes.workspaceRoot;
  if (resolveGitTopLevel(workspaceRoot) === null) {
    console.error(`canon diff: not a git repository ("${workspaceRoot}")`);
    return 2;
  }
  const ref = baseRef ?? 'origin/main';
  const refCheck = runGit(workspaceRoot, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
  if (!refCheck.ok) {
    console.error(`canon diff: unknown git ref "${ref}"`);
    return 2;
  }

  const zeroSpan = makeSpan({ line: 1, col: 1, offset: 0 }, { line: 1, col: 1, offset: 0 });
  const baseConfigRes = readGitCanonConfig(workspaceRoot, ref, cfgRes.config, cfgRes.configFileName);
  const baseSpecsDir = baseConfigRes.ok ? baseConfigRes.config.project.specs_dir : cfgRes.config.project.specs_dir;
  const baseRes = readGitCanonSpecs(workspaceRoot, ref, baseSpecsDir);
  if (!baseRes.ok) {
    console.error(`canon diff: failed to read baseline specs at "${ref}": ${baseRes.error}`);
    return 2;
  }
  const baseSpecs = baseRes.files;
  const headPaths = discoverCanonFiles(workspaceRoot, cfgRes.config.project.specs_dir);
  const headFiles: SourceFileInput[] = headPaths.map(p => ({ path: p, content: readFileSync(resolve(workspaceRoot, p), 'utf8') }));

  const depRes = cfgRes.hasConfigFile ? loadWorkspaceDependencies(cfgRes.config, workspaceRoot) : undefined;
  if (depRes !== undefined && !depRes.ok) {
    console.error(`canon diff: ${depRes.error}`);
    return 2;
  }
  const depSourceFiles: SourceFileInput[] = depRes?.ok === true ? depRes.files.map(f => ({ path: f.file, content: f.content })) : [];
  const originByFile = depRes?.ok === true && depRes.originByFile.size > 0 ? depRes.originByFile : undefined;

  const baseCheckOpts: CheckOptions = {
    strictImportsOnly: cfgRes.hasConfigFile,
    manifestCodec: baseConfigRes.ok ? baseConfigRes.config.codec : cfgRes.config.codec,
    ...(originByFile !== undefined ? { originByFile } : {}),
  };
  const headCheckOpts: CheckOptions = {
    strictImportsOnly: cfgRes.hasConfigFile,
    manifestCodec: cfgRes.config.codec,
    ...(originByFile !== undefined ? { originByFile } : {}),
  };
  const baseChecked = checkInMemorySpecs([...baseSpecs, ...depSourceFiles], baseCheckOpts);
  const headChecked = checkInMemorySpecs([...headFiles, ...depSourceFiles], headCheckOpts);
  const witnesses = loadDiffWitnesses(workspaceRoot, cfgRes.config.project.gen_dir);
  const profiles = loadDiffExternProfiles(workspaceRoot, ref, cfgRes.config.project.gen_dir);
  if (!profiles.ok) {
    console.error(`canon diff: ${profiles.error}`);
    return 2;
  }
  const diffOpts = {
    ...(witnesses.length > 0 ? { witnesses } : {}),
    ...(profiles.baseExternProfiles !== undefined ? { baseExternProfiles: profiles.baseExternProfiles } : {}),
    ...(profiles.headExternProfiles !== undefined ? { headExternProfiles: profiles.headExternProfiles } : {}),
  };
  const report = diffPrograms(baseChecked.program, headChecked.program, ref, Object.keys(diffOpts).length > 0 ? diffOpts : undefined);

  const baselineErrors: Diagnostic[] = [];
  const baseDiagSet = new Set<Diagnostic>();
  const pushBaseErr = (file: string, message: string, span = zeroSpan, code: Diagnostic['code'] = 'E701', area?: string) => {
    const diag = makeDiagnostic(code, file, span, `[base ${ref}] ${message}`, {
      severity: strict ? 'error' : 'warning',
      ...(area !== undefined ? { area } : {}),
    });
    baselineErrors.push(diag);
    baseDiagSet.add(diag);
  };
  if (!baseConfigRes.ok) pushBaseErr(cfgRes.configFileName, baseConfigRes.error);
  for (const bd of baseChecked.diags) {
    if (bd.severity === 'error') pushBaseErr(bd.file, bd.message, bd.span, bd.code, bd.area);
  }

  const wsTargets = resolveWorkspaceTargets(cfgRes.config, cliTargets);
  const changedTargetFiles = [];
  let codeSurface: { newExports: string[]; newTypes: string[]; newTables: string[]; warnings: string[] } | undefined;
  for (const targetId of wsTargets) {
    const changedRes = readChangedTargetFiles(workspaceRoot, ref, cfgRes.config.project.gen_dir, targetId);
    if (!changedRes.ok) {
      console.error(`canon diff: failed to read baseline source files at "${ref}": ${changedRes.error}`);
      return 2;
    }
    changedTargetFiles.push(...changedRes.files);
    if (changedRes.files.length > 0 || cfgRes.hasConfigFile) {
      const loaded = await loadTargetPlugin(targetId, cfgRes.config);
      if (!loaded.ok) {
        console.error(`canon diff: ${loaded.error}`);
        return 2;
      }
      if (loaded.plugin.analyzeCodeSurface !== undefined && changedRes.files.length > 0) {
        try {
          const delta = loaded.plugin.analyzeCodeSurface({
            program: headChecked.program,
            config: cfgRes.config,
            workspaceRoot,
            baseRef: ref,
            changedFiles: changedRes.files,
            workspaceFiles: collectWorkspaceTargetFiles(workspaceRoot, cfgRes.config.project.gen_dir, targetId),
          });
          codeSurface ??= { newExports: [], newTypes: [], newTables: [], warnings: [] };
          codeSurface.newExports.push(...delta.newExports);
          codeSurface.newTypes.push(...delta.newTypes);
          codeSurface.newTables.push(...delta.newTables);
          codeSurface.warnings.push(...delta.warnings);
        } catch (err) {
          console.error(`canon diff: ${err instanceof Error ? err.message : String(err)}`);
          return 2;
        }
      }
    }
  }

  const extraDiags: Diagnostic[] = [...baselineErrors, ...report.diagnostics, ...headChecked.diags];
  let govFailed = false;
  if (strict) {
    if (cfgRes.config.governance.enabled && cfgRes.config.governance.require_decisions) {
      for (const sym of report.changed_symbols) {
        const isUnapprovedAddOrMod =
          (sym.change === 'added' || sym.change === 'modified') && DECLS_WITH_BECAUSE.has(sym.kind) && sym.new_decisions.length === 0;
        const isRemoved = sym.change === 'removed';
        if (isUnapprovedAddOrMod || isRemoved) {
          const areaEnv = isRemoved ? baseChecked.program.areas.get(sym.area) : headChecked.program.areas.get(sym.area);
          const file = areaEnv?.file ?? 'canon.toml';
          const matchedDecl = areaEnv?.spec.decls.find(d => matchesDeclName(d, sym.kind, sym.name));
          const span =
            matchedDecl?.span ??
            (sym.kind === 'area_header' ? areaEnv?.header.span : undefined) ??
            makeSpan({ line: 1, col: 1, offset: 0 }, { line: 1, col: 1, offset: 0 });
          const message = isRemoved
            ? `Removed ${sym.kind} "${sym.area}::${sym.name}" requires governance approval when require_decisions is enabled.`
            : `Changed ${sym.kind} "${sym.area}::${sym.name}" must cite at least one decision ID in "because [...]".`;
          extraDiags.push(makeDiagnostic('E701', file, span, message, { severity: 'error', area: sym.area }));
        }
      }
    }

    if (governanceVerifierCalled(cfgRes.config.governance.enabled, cfgRes.config.governance.verify_cmd !== undefined, true, strict)) {
      const gov = runGovernanceVerify(
        cfgRes.config.governance.verify_cmd!,
        {
          diff: { ...report, ...(codeSurface !== undefined ? { code_surface: codeSurface } : {}) },
          cited_decisions: report.cited_decisions,
        },
        workspaceRoot,
      );
      extraDiags.push(...gov.diagnostics);
      govFailed = !gov.ok;
    }
  }

  const finalReport: CanonDiffReport = {
    ...report,
    diagnostics: extraDiags,
    ...(codeSurface !== undefined ? { code_surface: codeSurface } : {}),
  };

  if (json) {
    console.log(JSON.stringify(finalReport, null, 2));
  } else {
    console.log(formatHumanDiff(finalReport));
    if (extraDiags.length > 0) {
      const baseDiags = extraDiags.filter(d => baseDiagSet.has(d));
      const otherDiags = extraDiags.filter(d => !baseDiagSet.has(d));
      if (baseDiags.length > 0) {
        const baseContents = new Map(headChecked.contents);
        for (const [k, v] of baseChecked.contents) baseContents.set(k, v);
        console.error(formatCliDiagnosticsHuman(baseDiags, baseContents));
      }
      if (otherDiags.length > 0) {
        const diagContents = new Map(baseChecked.contents);
        for (const [k, v] of headChecked.contents) diagContents.set(k, v);
        console.error(formatCliDiagnosticsHuman(otherDiags, diagContents));
      }
    }
  }

  return cliExitCodeNumber(diffExitCode(true, strict, extraDiags.some(d => d.severity === 'error') || govFailed));
}
