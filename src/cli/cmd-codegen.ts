import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  checkProgram,
  createDefaultEmitterRegistry,
  emitProgram,
  formatDiagnosticsHuman,
  isCanonEmitter,
  parse,
  type CheckedFileInput,
  type Diagnostic,
  type EmitterRegistry,
} from '../core/index.ts';
import {
  formatCliUsageError,
  hasHelpFlag,
  readFiles,
  resolveExplicitDiskPath,
  subcommandUsage,
} from './args.ts';
import { discoverCanonFiles, resolveCliWorkspaceConfig } from './workspace.ts';

export interface ParsedCodegenArgs {
  readonly outDir: string;
  readonly targets: readonly string[];
  readonly emitters: readonly string[];
  readonly listTargets: boolean;
  readonly files: readonly string[];
  readonly filesBaseDir: string;
  readonly usedExplicitFiles: boolean;
  readonly hasConfigFile: boolean;
  readonly diskPaths?: ReadonlyMap<string, string>;
  readonly defaultTarget: string;
}

function readOptionValue(
  args: readonly string[],
  index: number,
  flag: string,
  errMsg: string,
): { readonly value: string; readonly nextIndex: number } | null {
  const arg = args[index]!;
  const value = arg === flag ? args[index + 1] : arg.slice(flag.length + 1);
  if (value === undefined || value.length === 0) {
    console.error(formatCliUsageError('codegen', errMsg));
    return null;
  }
  return { value, nextIndex: arg === flag ? index + 1 : index };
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
  let outDir: string | undefined;
  const targets: string[] = [];
  const emitters: string[] = [];
  let listTargets = false;
  const files: string[] = [];

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--out-dir' || arg.startsWith('--out-dir=')) {
      const res = readOptionValue(args, i, '--out-dir', '"--out-dir" requires a directory path');
      if (res === null) return null;
      outDir = res.value;
      i = res.nextIndex;
    } else if (arg === '--target' || arg.startsWith('--target=')) {
      const res = readOptionValue(args, i, '--target', '"--target" requires a non-empty target id');
      if (res === null) return null;
      const parts = res.value.split(',').map((s) => s.trim());
      if (parts.some((p) => p.length === 0)) {
        console.error(formatCliUsageError('codegen', '"--target" requires a non-empty target id'));
        return null;
      }
      targets.push(...parts);
      i = res.nextIndex;
    } else if (arg === '--emitter' || arg.startsWith('--emitter=')) {
      const res = readOptionValue(args, i, '--emitter', '"--emitter" requires a module path or specifier');
      if (res === null) return null;
      emitters.push(res.value);
      i = res.nextIndex;
    } else if (arg === '--list-targets') {
      listTargets = true;
    } else if (arg.startsWith('-')) {
      console.error(formatCliUsageError('codegen', `unknown option "${arg}"`));
      return null;
    } else {
      files.push(arg);
    }
  }

  const usedExplicitFiles = files.length > 0;
  const finalFiles = usedExplicitFiles ? files : [...discoverFiles()];
  if (!listTargets && finalFiles.length === 0) {
    console.error(formatCliUsageError('codegen', 'expected at least one file'));
    return null;
  }

  const diskPaths = new Map<string, string>();
  for (const file of finalFiles) {
    const resolved = usedExplicitFiles
      ? resolveExplicitDiskPath(file, cwd, workspaceRoot, hasConfigFile)
      : resolve(workspaceRoot, file);
    diskPaths.set(file, resolved);
  }

  return {
    outDir: outDir ?? defaultOutDir,
    targets,
    emitters,
    listTargets,
    files: finalFiles,
    filesBaseDir: usedExplicitFiles ? cwd : workspaceRoot,
    usedExplicitFiles,
    hasConfigFile,
    diskPaths,
    defaultTarget,
  };
}

export async function loadEmitterModule(
  specifier: string,
  registry: EmitterRegistry,
): Promise<readonly string[]> {
  const isPath = specifier.startsWith('.') || specifier.startsWith('/') || /^[A-Za-z]:/.test(specifier);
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
    throw new Error(
      `Module "${specifier}" does not export default, emitter, emitters, or registerEmitters(registry).`,
    );
  }
  return addedIds;
}

export function executeCodegen(
  parsed: ParsedCodegenArgs,
  registry: EmitterRegistry,
  loadedIds: readonly string[],
): number {
  if (parsed.listTargets) {
    for (const e of registry.list()) {
      const aliasText = e.aliases?.length ? ` (aliases: ${e.aliases.join(', ')})` : '';
      const descText = e.description !== undefined ? ` — ${e.description}` : '';
      console.log(`${e.id}${aliasText}${descText}`);
    }
    return 0;
  }

  const rawTargets =
    parsed.targets.length > 0 ? parsed.targets : [...new Set([parsed.defaultTarget, ...loadedIds])];
  const resolvedTargetIds: string[] = [];
  const seenResolvedIds = new Set<string>();
  for (const t of rawTargets) {
    const found = registry.get(t);
    if (found === undefined) {
      const available = registry.list().map((e) => e.id).join(', ');
      console.error(`canon codegen: unknown target "${t}". Available target(s): ${available || '(none)'}`);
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
  const parsedSpecs: CheckedFileInput[] = [];
  for (const file of parsed.files) {
    const { ast, diagnostics } = parse(contents.get(file)!, file);
    if (ast !== null) parsedSpecs.push({ file, ast });
    allDiags.push(...diagnostics);
  }

  const checkRes = checkProgram(parsedSpecs, {
    draft: false,
    strictImportsOnly: parsed.hasConfigFile && !parsed.usedExplicitFiles,
  });
  allDiags.push(...checkRes.diagnostics);
  if (allDiags.some((d) => d.severity === 'error')) {
    console.error(formatDiagnosticsHuman(allDiags, contents));
    return 1;
  }

  let outputs;
  try {
    outputs = emitProgram(checkRes.program, { registry, targets: resolvedTargetIds });
  } catch (err) {
    console.error(`canon codegen: ${err instanceof Error ? err.message : String(err)}`);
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
  const defaultTarget = cfgRes.hasConfigFile ? cfgRes.config.project.target : 'ts';

  const parsed = parseCodegenArgs(
    cfgRes.restArgs,
    defaultOutDir,
    defaultTarget,
    cwd,
    cfgRes.workspaceRoot,
    () => (cfgRes.hasConfigFile ? discoverCanonFiles(cfgRes.workspaceRoot, cfgRes.config.project.specs_dir) : []),
    cfgRes.hasConfigFile,
  );
  if (parsed === null) return 2;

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
  return executeCodegen(parsed, registry, loadedIds);
}
