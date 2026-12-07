#!/usr/bin/env node
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  DEFAULT_CANON_CONFIG,
  VERSION,
  checkProgram,
  collectCitedDecisions,
  createDefaultEmitterRegistry,
  diffPrograms,
  emitProgram,
  evaluatePreToolHook,
  format,
  formatDiagnosticsHuman,
  formatDiagnosticsJson,
  isCanonEmitter,
  makeDiagnostic,
  makeSpan,
  parse,
  truncateHookOutput,
  type CanonConfig,
  type CanonDiffReport,
  type CanonTargetPlugin,
  type CheckedFileInput,
  type Decl,
  type Diagnostic,
  type EmitterRegistry,
  type ProgramEnv,
  type SourceFileInput,
  type TargetRegistry,
} from '../core/index.ts';
import { runGovernanceVerify } from './governance.ts';
import {
  collectWorkspaceTsFiles,
  discoverCanonFiles,
  readChangedTsFiles,
  readGitCanonSpecs,
  resolveWorkspaceConfig,
  runGit,
} from './workspace.ts';

function usage(): string {
  return [
    'Usage:',
    '  canon check [--json] [--draft] [--config <path>] [<files...>]',
    '  canon fmt [--check] [--config <path>] [<files...>]',
    '  canon codegen [--config <path>] [--out-dir <dir>] [--target <id>]... [--emitter <module>]... [--list-targets] [<files...>]',
    '  canon diff [<base_ref>] [--json] [--strict] [--config <path>]',
    '  canon hook pre-tool [--config <path>] [--decision <id>]',
  ].join('\n');
}

interface ParsedCliArgs {
  readonly flags: ReadonlySet<string>;
  readonly files: readonly string[];
}

type CliWorkspaceResolution =
  | {
      readonly ok: true;
      readonly config: CanonConfig;
      readonly hasConfigFile: boolean;
      readonly workspaceRoot: string;
      readonly restArgs: readonly string[];
    }
  | {
      readonly ok: false;
      readonly error: string;
      readonly isConfigParseError: boolean;
      readonly workspaceRoot: string;
      readonly restArgs: readonly string[];
    };

function resolveCliWorkspaceConfig(args: readonly string[], cwd: string): CliWorkspaceResolution {
  let explicitPath: string | undefined;
  let flagSyntaxError = false;
  const restArgs: string[] = [];

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--config') {
      const next = args[++i];
      if (next === undefined || next.startsWith('-')) {
        flagSyntaxError = true;
      } else {
        explicitPath = next;
      }
    } else if (arg.startsWith('--config=')) {
      const val = arg.slice('--config='.length);
      if (val.length === 0) {
        flagSyntaxError = true;
      } else {
        explicitPath = val;
      }
    } else {
      restArgs.push(arg);
    }
  }

  const targetPath =
    explicitPath !== undefined ? resolve(cwd, explicitPath) : resolve(cwd, 'canon.toml');
  const res = resolveWorkspaceConfig(args, cwd);
  if (res.ok) {
    return {
      ok: true,
      config: res.config,
      hasConfigFile: res.hasConfigFile,
      workspaceRoot: res.hasConfigFile ? dirname(targetPath) : cwd,
      restArgs: res.restArgs,
    };
  }

  const hasTargetFile = !flagSyntaxError && existsSync(targetPath);
  const isConfigParseError =
    hasTargetFile && res.error.startsWith('Failed to parse config ');
  return {
    ok: false,
    error: res.error,
    isConfigParseError,
    workspaceRoot: hasTargetFile ? dirname(targetPath) : cwd,
    restArgs,
  };
}

function readFiles(
  files: readonly string[],
  baseDir: string = process.cwd(),
): { contents: Map<string, string>; ok: boolean } {
  const contents = new Map<string, string>();
  for (const file of files) {
    try {
      contents.set(file, readFileSync(resolve(baseDir, file), 'utf8'));
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`canon: cannot read "${file}": ${msg}`);
      return { contents, ok: false };
    }
  }
  return { contents, ok: true };
}

const DECLS_WITH_BECAUSE = new Set([
  'rule',
  'grid',
  'action',
  'law',
  'assume',
  'invariant',
  'sweep',
  'example',
]);

function parseOptionalFilesCommandArgs(
  subcmd: string,
  args: readonly string[],
  allowedFlags: ReadonlySet<string>,
): ParsedCliArgs | null {
  const flags = new Set<string>();
  const files: string[] = [];

  for (const arg of args) {
    if (arg.startsWith('-')) {
      if (!allowedFlags.has(arg)) {
        console.error(`canon ${subcmd}: unknown option "${arg}"\n${usage()}`);
        return null;
      }
      flags.add(arg);
    } else {
      files.push(arg);
    }
  }

  return { flags, files };
}

function shouldRunTargetAnalysis(hasConfigFile: boolean, program: ProgramEnv): boolean {
  return (
    hasConfigFile ||
    program.areaOrder.some((a) =>
      a.header.clauses.some(
        (c) => c.kind === 'owns_code' || c.kind === 'owns_enum' || c.kind === 'binds_schema',
      ),
    )
  );
}

async function loadTargetPlugin(
  targetId: string,
): Promise<{ readonly ok: true; readonly plugin: CanonTargetPlugin } | { readonly ok: false; readonly error: string }> {
  let registry: TargetRegistry;
  try {
    const mod = await import('../targets/ts/index.ts');
    registry = mod.createDefaultTargetRegistry();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const code = (err as { code?: unknown })?.code;
    if (code === 'ERR_MODULE_NOT_FOUND' || msg.includes('typescript')) {
      return {
        ok: false,
        error:
          'Target analysis requires "typescript" to be installed (npm install -D typescript).',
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

function finalizeCheckOutput(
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
    console.error(formatDiagnosticsHuman(allDiags, contents));
    if (!hasErrors) {
      console.log(`canon check: ${targetFiles.length} file(s) ok`);
    }
  } else {
    console.log(`canon check: ${targetFiles.length} file(s) ok`);
  }

  return hasErrors ? 1 : 0;
}

function prepareCheck(args: readonly string[]) {
  const cwd = process.cwd();
  const cfgRes = resolveCliWorkspaceConfig(args, cwd);
  if (!cfgRes.ok) {
    console.error(`canon check: ${cfgRes.error}\n${usage()}`);
    return { exitCode: 2 as const };
  }

  const parsed = parseOptionalFilesCommandArgs(
    'check',
    cfgRes.restArgs,
    new Set(['--json', '--draft']),
  );
  if (parsed === null) return { exitCode: 2 as const };

  const workspaceRoot = cfgRes.workspaceRoot;
  const targetFiles =
    parsed.files.length > 0
      ? parsed.files
      : discoverCanonFiles(workspaceRoot, cfgRes.config.project.specs_dir);
  if (targetFiles.length === 0) {
    console.error(
      parsed.files.length === 0 && !cfgRes.hasConfigFile
        ? `canon check: expected at least one file\n${usage()}`
        : `canon check: no .canon files found under "${cfgRes.config.project.specs_dir}"`,
    );
    return { exitCode: 2 as const };
  }

  const json = parsed.flags.has('--json');
  const draft = parsed.flags.has('--draft');
  const filesBaseDir = parsed.files.length > 0 ? cwd : workspaceRoot;
  const { contents, ok } = readFiles(targetFiles, filesBaseDir);
  if (!ok) return { exitCode: 2 as const };

  const allDiags: Diagnostic[] = [];
  const parsedSpecs: CheckedFileInput[] = [];
  for (const file of targetFiles) {
    const src = contents.get(file)!;
    const { ast, diagnostics } = parse(src, file);
    if (ast !== null) {
      parsedSpecs.push({ file, ast });
    }
    allDiags.push(...diagnostics);
  }

  const checkRes = checkProgram(parsedSpecs, { draft });
  allDiags.push(...checkRes.diagnostics);

  return {
    workspaceRoot,
    cfgRes,
    targetFiles,
    json,
    contents,
    allDiags,
    checkRes,
  };
}

function runCheck(args: readonly string[]): number {
  const prep = prepareCheck(args);
  if ('exitCode' in prep && prep.exitCode !== undefined) return prep.exitCode;
  const { workspaceRoot, cfgRes, targetFiles, json, contents, allDiags, checkRes } = prep;
  if (shouldRunTargetAnalysis(cfgRes.hasConfigFile, checkRes.program)) {
    console.error('canon check: target plugin checks require async execution via mainAsync().');
    return 2;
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

async function runCheckAsync(args: readonly string[]): Promise<number> {
  const prep = prepareCheck(args);
  if ('exitCode' in prep && prep.exitCode !== undefined) return prep.exitCode;
  const { workspaceRoot, cfgRes, targetFiles, json, contents, allDiags, checkRes } = prep;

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

const FMT_IGNORED_PARSE_CODES = new Set(['E105', 'E108']);

function runFmt(args: readonly string[]): number {
  const cwd = process.cwd();
  const cfgRes = resolveCliWorkspaceConfig(args, cwd);
  if (!cfgRes.ok) {
    console.error(`canon fmt: ${cfgRes.error}\n${usage()}`);
    return 2;
  }

  const parsed = parseOptionalFilesCommandArgs(
    'fmt',
    cfgRes.restArgs,
    new Set(['--check']),
  );
  if (parsed === null) return 2;

  const targetFiles =
    parsed.files.length > 0
      ? parsed.files
      : cfgRes.hasConfigFile
        ? discoverCanonFiles(cfgRes.workspaceRoot, cfgRes.config.project.specs_dir)
        : [];
  if (targetFiles.length === 0) {
    console.error(
      parsed.files.length === 0 && !cfgRes.hasConfigFile
        ? `canon fmt: expected at least one file\n${usage()}`
        : `canon fmt: no .canon files found under "${cfgRes.config.project.specs_dir}"`,
    );
    return 2;
  }

  const checkOnly = parsed.flags.has('--check');
  const filesBaseDir = parsed.files.length > 0 ? cwd : cfgRes.workspaceRoot;
  const { contents, ok } = readFiles(targetFiles, filesBaseDir);
  if (!ok) return 2;

  // Phase 1: Validate and format ALL files in memory before touching disk.
  const pendingWrites: { readonly file: string; readonly formatted: string; readonly changed: boolean }[] = [];
  const syntaxErrors: Diagnostic[] = [];

  for (const file of targetFiles) {
    const src = contents.get(file)!;
    const { ast, diagnostics } = parse(src, file);
    const errors = diagnostics.filter(
      (d) => d.severity === 'error' && !FMT_IGNORED_PARSE_CODES.has(d.code),
    );
    if (ast === null || errors.length > 0) {
      syntaxErrors.push(...(errors.length > 0 ? errors : diagnostics.filter((d) => d.severity === 'error')));
    } else {
      const formatted = format(ast);
      pendingWrites.push({ file, formatted, changed: formatted !== src });
    }
  }

  if (syntaxErrors.length > 0) {
    console.error(formatDiagnosticsHuman(syntaxErrors, contents));
    return 2;
  }

  if (checkOnly) {
    const unformatted = pendingWrites.filter((w) => w.changed);
    for (const w of unformatted) {
      console.error(`canon fmt: ${w.file} is not formatted`);
    }
    return unformatted.length > 0 ? 1 : 0;
  }

  // Phase 2: All files validated cleanly — commit writes.
  for (const w of pendingWrites) {
    if (w.changed) {
      writeFileSync(resolve(filesBaseDir, w.file), w.formatted, 'utf8');
      console.log(`formatted ${w.file}`);
    }
  }
  return 0;
}

interface ParsedCodegenArgs {
  readonly outDir: string;
  readonly targets: readonly string[];
  readonly emitters: readonly string[];
  readonly listTargets: boolean;
  readonly files: readonly string[];
  readonly filesBaseDir: string;
  readonly defaultTarget: string;
}

function parseCodegenArgs(
  args: readonly string[],
  defaultOutDir: string,
  defaultTarget: string,
  cwd: string,
  workspaceRoot: string,
  discoverFiles: () => readonly string[],
): ParsedCodegenArgs | null {
  let outDir: string | undefined;
  const targets: string[] = [];
  const emitters: string[] = [];
  let listTargets = false;
  const files: string[] = [];

  const pushTargets = (raw: string): boolean => {
    const parts = raw.split(',').map((s) => s.trim());
    if (parts.length === 0 || parts.some((p) => p.length === 0)) {
      console.error(`canon codegen: "--target" requires a non-empty target id\n${usage()}`);
      return false;
    }
    targets.push(...parts);
    return true;
  };

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--out-dir') {
      const next = args[++i];
      if (next === undefined || next.length === 0) {
        console.error(`canon codegen: "--out-dir" requires a directory path\n${usage()}`);
        return null;
      }
      outDir = next;
    } else if (arg.startsWith('--out-dir=')) {
      outDir = arg.slice('--out-dir='.length);
      if (outDir.length === 0) {
        console.error(`canon codegen: "--out-dir" requires a non-empty directory path\n${usage()}`);
        return null;
      }
    } else if (arg === '--target') {
      const next = args[++i];
      if (next === undefined || !pushTargets(next)) return null;
    } else if (arg.startsWith('--target=')) {
      if (!pushTargets(arg.slice('--target='.length))) return null;
    } else if (arg === '--emitter') {
      const next = args[++i];
      if (next === undefined || next.length === 0) {
        console.error(`canon codegen: "--emitter" requires a module path or specifier\n${usage()}`);
        return null;
      }
      emitters.push(next);
    } else if (arg.startsWith('--emitter=')) {
      const val = arg.slice('--emitter='.length);
      if (val.length === 0) {
        console.error(`canon codegen: "--emitter" requires a non-empty module path or specifier\n${usage()}`);
        return null;
      }
      emitters.push(val);
    } else if (arg === '--list-targets') {
      listTargets = true;
    } else if (arg.startsWith('-')) {
      console.error(`canon codegen: unknown option "${arg}"\n${usage()}`);
      return null;
    } else {
      files.push(arg);
    }
  }

  const finalFiles = files.length > 0 ? files : [...discoverFiles()];
  if (!listTargets && finalFiles.length === 0) {
    console.error(`canon codegen: expected at least one file\n${usage()}`);
    return null;
  }

  return {
    outDir: outDir ?? defaultOutDir,
    targets,
    emitters,
    listTargets,
    files: finalFiles,
    filesBaseDir: files.length > 0 ? cwd : workspaceRoot,
    defaultTarget,
  };
}

async function loadEmitterModule(
  specifier: string,
  registry: EmitterRegistry,
): Promise<readonly string[]> {
  const isPath =
    specifier.startsWith('.') ||
    specifier.startsWith('/') ||
    /^[A-Za-z]:/.test(specifier);
  const importRef = isPath ? pathToFileURL(resolve(specifier)).href : specifier;

  const mod = (await import(importRef)) as Record<string, unknown>;
  const addedIds: string[] = [];
  const registeredObjs = new Set<unknown>();

  const registerOne = (candidate: unknown): void => {
    if (registeredObjs.has(candidate)) return;
    if (!isCanonEmitter(candidate)) {
      throw new Error(
        `Module "${specifier}" exported an invalid CanonEmitter (requires non-empty id and emitArea or emitProgram).`,
      );
    }
    registeredObjs.add(candidate);
    registry.register(candidate);
    addedIds.push(candidate.id);
  };

  let handled = false;
  if (typeof mod.registerEmitters === 'function') {
    const before = new Set(registry.list().map((e) => e.id));
    await (mod.registerEmitters as (reg: EmitterRegistry) => unknown)(registry);
    for (const e of registry.list()) {
      if (!before.has(e.id)) addedIds.push(e.id);
    }
    handled = true;
  }

  if (mod.default !== undefined) {
    handled = true;
    if (Array.isArray(mod.default)) {
      for (const item of mod.default) registerOne(item);
    } else {
      registerOne(mod.default);
    }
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
    throw new Error(
      `Module "${specifier}" does not export default, emitter, emitters, or registerEmitters(registry).`,
    );
  }

  return addedIds;
}

function executeCodegen(
  parsed: ParsedCodegenArgs,
  registry: EmitterRegistry,
  loadedIds: readonly string[],
): number {
  if (parsed.listTargets) {
    for (const e of registry.list()) {
      const aliasText =
        e.aliases !== undefined && e.aliases.length > 0
          ? ` (aliases: ${e.aliases.join(', ')})`
          : '';
      const descText = e.description !== undefined ? ` — ${e.description}` : '';
      console.log(`${e.id}${aliasText}${descText}`);
    }
    return 0;
  }

  const rawTargets =
    parsed.targets.length > 0
      ? parsed.targets
      : [...new Set([parsed.defaultTarget, ...loadedIds])];

  const resolvedTargetIds: string[] = [];
  const seenResolvedIds = new Set<string>();
  for (const t of rawTargets) {
    const found = registry.get(t);
    if (found === undefined) {
      const available = registry.list().map((e) => e.id).join(', ');
      console.error(
        `canon codegen: unknown target "${t}". Available target(s): ${available || '(none)'}`,
      );
      return 2;
    }
    if (!seenResolvedIds.has(found.id)) {
      seenResolvedIds.add(found.id);
      resolvedTargetIds.push(found.id);
    }
  }

  const { contents, ok } = readFiles(parsed.files, parsed.filesBaseDir);
  if (!ok) return 2;

  const allDiags: Diagnostic[] = [];
  const parsedSpecs: CheckedFileInput[] = [];
  for (const file of parsed.files) {
    const src = contents.get(file)!;
    const { ast, diagnostics } = parse(src, file);
    if (ast !== null) parsedSpecs.push({ file, ast });
    allDiags.push(...diagnostics);
  }

  const checkRes = checkProgram(parsedSpecs, { draft: false });
  allDiags.push(...checkRes.diagnostics);

  const hasErrors = allDiags.some((d) => d.severity === 'error');
  if (hasErrors) {
    console.error(formatDiagnosticsHuman(allDiags, contents));
    return 1;
  }

  let outputs;
  try {
    outputs = emitProgram(checkRes.program, { registry, targets: resolvedTargetIds });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`canon codegen: ${msg}`);
    return 1;
  }

  for (const targetOut of outputs) {
    for (const file of targetOut.files) {
      const outPath = join(parsed.outDir, file.path);
      mkdirSync(dirname(outPath), { recursive: true });
      writeFileSync(outPath, file.content, 'utf8');
      console.log(`generated ${outPath}`);
    }
  }
  return 0;
}

function resolveCodegenWithConfig(args: readonly string[]): ParsedCodegenArgs | null {
  const cwd = process.cwd();
  const cfgRes = resolveCliWorkspaceConfig(args, cwd);
  if (!cfgRes.ok) {
    console.error(`canon codegen: ${cfgRes.error}\n${usage()}`);
    return null;
  }
  const defaultOutDir = cfgRes.hasConfigFile
    ? cfgRes.workspaceRoot === cwd
      ? cfgRes.config.project.gen_dir
      : resolve(cfgRes.workspaceRoot, cfgRes.config.project.gen_dir)
    : '.';
  const defaultTarget = cfgRes.hasConfigFile ? cfgRes.config.project.target : 'ts';
  return parseCodegenArgs(
    cfgRes.restArgs,
    defaultOutDir,
    defaultTarget,
    cwd,
    cfgRes.workspaceRoot,
    () =>
      cfgRes.hasConfigFile
        ? discoverCanonFiles(cfgRes.workspaceRoot, cfgRes.config.project.specs_dir)
        : [],
  );
}

function runCodegenSync(args: readonly string[]): number {
  const parsed = resolveCodegenWithConfig(args);
  if (parsed === null) return 2;
  if (parsed.emitters.length > 0) {
    console.error('canon codegen: "--emitter" requires async execution via mainAsync().');
    return 2;
  }
  return executeCodegen(parsed, createDefaultEmitterRegistry(), []);
}

async function runCodegenAsync(args: readonly string[]): Promise<number> {
  const parsed = resolveCodegenWithConfig(args);
  if (parsed === null) return 2;

  const registry = createDefaultEmitterRegistry();
  const loadedIds: string[] = [];
  for (const spec of parsed.emitters) {
    try {
      loadedIds.push(...(await loadEmitterModule(spec, registry)));
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`canon codegen: failed to load emitter "${spec}": ${msg}`);
      return 2;
    }
  }

  return executeCodegen(parsed, registry, loadedIds);
}

function checkInMemorySpecs(files: readonly SourceFileInput[]): {
  readonly specs: readonly CheckedFileInput[];
  readonly contents: Map<string, string>;
  readonly diags: readonly Diagnostic[];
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
  const checked = checkProgram(specs);
  diags.push(...checked.diagnostics);
  return { specs, contents, diags, program: checked.program };
}

function formatHumanDiff(report: CanonDiffReport): string {
  const lines: string[] = [`canon diff (vs ${report.base_ref}):`];
  if (report.changed_symbols.length === 0) {
    lines.push('  no changed symbols');
  } else {
    for (const s of report.changed_symbols) {
      const decs =
        s.new_decisions.length > 0 ? ` [${s.new_decisions.join(', ')}]` : '';
      lines.push(`  ${s.change} ${s.area}::${s.name} (${s.kind})${decs}`);
      if (s.grid_flips !== undefined) {
        for (const flip of s.grid_flips) {
          lines.push(
            `    cell (${flip.inputs.join(', ')}): ${flip.old_outcome} -> ${flip.new_outcome}`,
          );
        }
      }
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

function runDiff(args: readonly string[]): number {
  console.error('canon diff: target analysis requires async execution via mainAsync().');
  void args;
  return 2;
}

function matchesDeclName(d: Decl, kind: string, name: string): boolean {
  switch (d.kind) {
    case 'LatticeDecl':
      return kind === 'lattice' && d.name.name === name;
    case 'EnumDecl':
      return kind === 'enum' && d.name.name === name;
    case 'RecordDecl':
      return kind === 'record' && d.name.name === name;
    case 'TypeDecl':
      return kind === 'type' && d.name.name === name;
    case 'AtomDecl':
      return kind === 'atom' && d.name.name === name;
    case 'EntityDecl':
      return kind === 'entity' && d.name.name === name;
    case 'StateDecl':
      return kind === 'state' && name === 'state';
    case 'AssumeDecl':
      return kind === 'assume' && d.name.name === name;
    case 'InvariantDecl':
      return kind === 'invariant' && d.name.name === name;
    case 'RuleDecl':
      return kind === 'rule' && d.name.name === name;
    case 'GridDecl':
      return kind === 'grid' && d.name.name === name;
    case 'ActionDecl':
      return kind === 'action' && d.name.name === name;
    case 'LawDecl':
      return kind === 'law' && d.name.name === name;
    case 'SweepDecl':
      return kind === 'sweep' && d.name.name === name;
    case 'ExampleDecl':
      return kind === 'example' && d.name.value === name;
  }
}

async function runDiffAsync(args: readonly string[]): Promise<number> {
  const cwd = process.cwd();
  const cfgRes = resolveCliWorkspaceConfig(args, cwd);
  if (!cfgRes.ok) {
    console.error(`canon diff: ${cfgRes.error}\n${usage()}`);
    return 2;
  }

  let json = false;
  let strict = false;
  let baseRef: string | undefined;

  for (const arg of cfgRes.restArgs) {
    if (arg === '--json') {
      json = true;
    } else if (arg === '--strict') {
      strict = true;
    } else if (arg.startsWith('-')) {
      console.error(`canon diff: unknown option "${arg}"\n${usage()}`);
      return 2;
    } else if (baseRef === undefined) {
      baseRef = arg;
    } else {
      console.error(`canon diff: unexpected extra argument "${arg}"\n${usage()}`);
      return 2;
    }
  }

  const workspaceRoot = cfgRes.workspaceRoot;
  const ref = baseRef ?? 'origin/main';
  const refCheck = runGit(workspaceRoot, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
  if (!refCheck.ok) {
    console.error(`canon diff: unknown git ref "${ref}"`);
    return 2;
  }

  const baseSpecs = readGitCanonSpecs(workspaceRoot, ref, cfgRes.config.project.specs_dir).files;
  const headPaths = discoverCanonFiles(workspaceRoot, cfgRes.config.project.specs_dir);
  const headFiles: SourceFileInput[] = [];
  for (const p of headPaths) {
    headFiles.push({ path: p, content: readFileSync(resolve(workspaceRoot, p), 'utf8') });
  }

  const baseChecked = checkInMemorySpecs(baseSpecs);
  const headChecked = checkInMemorySpecs(headFiles);
  const report = diffPrograms(baseChecked.program, headChecked.program, ref);

  const changedTs = readChangedTsFiles(workspaceRoot, ref, cfgRes.config.project.gen_dir);
  let codeSurface;
  if (changedTs.length > 0 || cfgRes.hasConfigFile) {
    const loaded = await loadTargetPlugin(cfgRes.config.project.target);
    if (!loaded.ok) {
      console.error(`canon diff: ${loaded.error}`);
      return 2;
    }
    if (loaded.plugin.analyzeCodeSurface !== undefined && changedTs.length > 0) {
      codeSurface = loaded.plugin.analyzeCodeSurface({
        program: headChecked.program,
        config: cfgRes.config,
        baseRef: ref,
        changedFiles: changedTs,
      });
    }
  }

  const extraDiags: Diagnostic[] = [...report.diagnostics, ...headChecked.diags];
  let govFailed = false;
  if (strict) {
    if (cfgRes.config.governance.enabled && cfgRes.config.governance.require_decisions) {
      for (const sym of report.changed_symbols) {
        const isUnapprovedAddOrMod =
          (sym.change === 'added' || sym.change === 'modified') &&
          DECLS_WITH_BECAUSE.has(sym.kind) &&
          sym.new_decisions.length === 0;
        const isRemoved = sym.change === 'removed';
        if (isUnapprovedAddOrMod || isRemoved) {
          const areaEnv = isRemoved
            ? baseChecked.program.areas.get(sym.area)
            : headChecked.program.areas.get(sym.area);
          const file = areaEnv?.file ?? 'canon.toml';
          const matchedDecl = areaEnv?.spec.decls.find((d) =>
            matchesDeclName(d, sym.kind, sym.name),
          );
          const span =
            matchedDecl?.span ??
            makeSpan({ line: 1, col: 1, offset: 0 }, { line: 1, col: 1, offset: 0 });
          const message = isRemoved
            ? `Removed ${sym.kind} "${sym.area}::${sym.name}" requires governance approval when require_decisions is enabled.`
            : `Changed ${sym.kind} "${sym.area}::${sym.name}" must cite at least one decision ID in "because [...]".`;
          extraDiags.push(
            makeDiagnostic('E701', file, span, message, {
              severity: 'error',
              area: sym.area,
            }),
          );
        }
      }
    }

    if (cfgRes.config.governance.enabled && cfgRes.config.governance.verify_cmd !== undefined) {
      const gov = runGovernanceVerify(
        cfgRes.config.governance.verify_cmd,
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
      const diagContents = new Map(baseChecked.contents);
      for (const [k, v] of headChecked.contents) diagContents.set(k, v);
      console.error(formatDiagnosticsHuman(extraDiags, diagContents));
    }
  }

  return strict && (extraDiags.some((d) => d.severity === 'error') || govFailed) ? 1 : 0;
}

function runHook(args: readonly string[]): number {
  const [subcmd, ...rest] = args;
  if (subcmd !== 'pre-tool') {
    console.error(`canon hook: unknown hook "${subcmd ?? ''}"\n${usage()}`);
    return 2;
  }

  const cwd = process.cwd();
  const cfgRes = resolveCliWorkspaceConfig(rest, cwd);
  if (!cfgRes.ok && !cfgRes.isConfigParseError) {
    console.error(`canon hook pre-tool: ${cfgRes.error}\n${usage()}`);
    return 2;
  }

  let decisionFlag: string | undefined;
  for (let i = 0; i < cfgRes.restArgs.length; i++) {
    const arg = cfgRes.restArgs[i]!;
    if (arg === '--decision') {
      const val = cfgRes.restArgs[++i];
      if (val === undefined || val.length === 0) {
        console.error('canon hook pre-tool: "--decision" requires an id');
        return 2;
      }
      decisionFlag = val;
    } else if (arg.startsWith('--decision=')) {
      const val = arg.slice('--decision='.length);
      if (val.length === 0) {
        console.error('canon hook pre-tool: "--decision=" requires an id');
        return 2;
      }
      decisionFlag = val;
    } else {
      console.error(`canon hook pre-tool: unknown option "${arg}"\n${usage()}`);
      return 2;
    }
  }

  const rawStdin = readFileSync(0, 'utf8');
  const activeConfig = cfgRes.ok ? cfgRes.config : DEFAULT_CANON_CONFIG;
  const res = evaluatePreToolHook(rawStdin, {
    specsDir: activeConfig.project.specs_dir,
    workspaceRoot: cfgRes.workspaceRoot,
    specUnlocked: process.env.CANON_SPEC_UNLOCK === '1',
    decisionUnlock: decisionFlag ?? process.env.CANON_DECISION_UNLOCK,
  });

  if (!res.allow) {
    const maxLines = activeConfig.governance.max_hook_output_lines ?? 40;
    const out = truncateHookOutput(res.reason ?? 'Blocked by Canon pre-tool hook.', maxLines);
    console.error(out.text);
    return 2;
  }

  return 0;
}

export function main(argv: readonly string[]): number {
  const [cmd, ...rest] = argv;
  if (cmd === undefined || cmd === '--help' || cmd === '-h') {
    console.log(usage());
    return cmd === undefined ? 2 : 0;
  }
  if (cmd === '--version' || cmd === '-V') {
    console.log(VERSION);
    return 0;
  }
  if (cmd === 'check') return runCheck(rest);
  if (cmd === 'fmt') return runFmt(rest);
  if (cmd === 'codegen') return runCodegenSync(rest);
  if (cmd === 'diff') return runDiff(rest);
  if (cmd === 'hook') return runHook(rest);
  console.error(`canon: unknown subcommand "${cmd}"\n${usage()}`);
  return 2;
}

export async function mainAsync(argv: readonly string[]): Promise<number> {
  const [cmd, ...rest] = argv;
  if (cmd === undefined || cmd === '--help' || cmd === '-h') {
    console.log(usage());
    return cmd === undefined ? 2 : 0;
  }
  if (cmd === '--version' || cmd === '-V') {
    console.log(VERSION);
    return 0;
  }
  if (cmd === 'check') return runCheckAsync(rest);
  if (cmd === 'fmt') return runFmt(rest);
  if (cmd === 'codegen') return runCodegenAsync(rest);
  if (cmd === 'diff') return runDiffAsync(rest);
  if (cmd === 'hook') return runHook(rest);
  console.error(`canon: unknown subcommand "${cmd}"\n${usage()}`);
  return 2;
}

function isDirectExecution(): boolean {
  const meta = import.meta as { readonly url?: string; readonly main?: boolean };
  if (typeof meta.main === 'boolean') return meta.main;
  const entry = process.argv[1];
  if (entry === undefined) return false;
  try {
    return meta.url === pathToFileURL(realpathSync(entry)).href;
  } catch {
    return meta.url === pathToFileURL(resolve(entry)).href;
  }
}

if (isDirectExecution()) {
  process.exit(await mainAsync(process.argv.slice(2)));
}
