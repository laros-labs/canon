#!/usr/bin/env node
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  VERSION,
  checkProgram,
  createDefaultEmitterRegistry,
  emitProgram,
  format,
  formatDiagnosticsHuman,
  formatDiagnosticsJson,
  isCanonEmitter,
  parse,
  type CheckedFileInput,
  type Diagnostic,
  type EmitterRegistry,
} from '../core/index.ts';

function usage(): string {
  return [
    'Usage:',
    '  canon check [--json] [--draft] <files...>',
    '  canon fmt [--check] <files...>',
    '  canon codegen [--out-dir <dir>] [--target <id>]... [--emitter <module>]... [--list-targets] <files...>',
  ].join('\n');
}

interface ParsedCliArgs {
  readonly flags: ReadonlySet<string>;
  readonly files: readonly string[];
}

function parseFileCommandArgs(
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

  if (files.length === 0) {
    console.error(`canon ${subcmd}: expected at least one file\n${usage()}`);
    return null;
  }

  return { flags, files };
}

function readFiles(files: readonly string[]): { contents: Map<string, string>; ok: boolean } {
  const contents = new Map<string, string>();
  for (const file of files) {
    try {
      contents.set(file, readFileSync(file, 'utf8'));
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`canon: cannot read "${file}": ${msg}`);
      return { contents, ok: false };
    }
  }
  return { contents, ok: true };
}

function runCheck(args: readonly string[]): number {
  const parsed = parseFileCommandArgs('check', args, new Set(['--json', '--draft']));
  if (parsed === null) return 2;

  const json = parsed.flags.has('--json');
  const draft = parsed.flags.has('--draft');
  const { contents, ok } = readFiles(parsed.files);
  if (!ok) return 2;

  const allDiags: Diagnostic[] = [];
  const parsedSpecs: CheckedFileInput[] = [];
  for (const file of parsed.files) {
    const src = contents.get(file)!;
    const { ast, diagnostics } = parse(src, file);
    if (ast !== null) {
      parsedSpecs.push({ file, ast });
    }
    allDiags.push(...diagnostics);
  }

  const checkRes = checkProgram(parsedSpecs, { draft });
  allDiags.push(...checkRes.diagnostics);

  const hasErrors = allDiags.some((d) => d.severity === 'error');
  if (json) {
    console.log(formatDiagnosticsJson(allDiags));
  } else if (allDiags.length > 0) {
    console.error(formatDiagnosticsHuman(allDiags, contents));
    if (!hasErrors) {
      console.log(`canon check: ${parsed.files.length} file(s) ok`);
    }
  } else {
    console.log(`canon check: ${parsed.files.length} file(s) ok`);
  }

  return hasErrors ? 1 : 0;
}

function runFmt(args: readonly string[]): number {
  const parsed = parseFileCommandArgs('fmt', args, new Set(['--check']));
  if (parsed === null) return 2;

  const checkOnly = parsed.flags.has('--check');
  const { contents, ok } = readFiles(parsed.files);
  if (!ok) return 2;

  // Phase 1: Validate and format ALL files in memory before touching disk.
  const pendingWrites: { readonly file: string; readonly formatted: string; readonly changed: boolean }[] = [];
  const syntaxErrors: Diagnostic[] = [];

  for (const file of parsed.files) {
    const src = contents.get(file)!;
    const { ast, diagnostics } = parse(src, file);
    const errors = diagnostics.filter((d) => d.severity === 'error');
    if (ast === null || errors.length > 0) {
      syntaxErrors.push(...errors);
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
      writeFileSync(w.file, w.formatted, 'utf8');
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
}

function parseCodegenArgs(args: readonly string[]): ParsedCodegenArgs | null {
  let outDir = '.';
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

  if (!listTargets && files.length === 0) {
    console.error(`canon codegen: expected at least one file\n${usage()}`);
    return null;
  }

  return { outDir, targets, emitters, listTargets, files };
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
      : [...new Set(['ts', ...loadedIds])];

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

  const { contents, ok } = readFiles(parsed.files);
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

function runCodegenSync(args: readonly string[]): number {
  const parsed = parseCodegenArgs(args);
  if (parsed === null) return 2;
  if (parsed.emitters.length > 0) {
    console.error('canon codegen: "--emitter" requires async execution via mainAsync().');
    return 2;
  }
  return executeCodegen(parsed, createDefaultEmitterRegistry(), []);
}

async function runCodegenAsync(args: readonly string[]): Promise<number> {
  const parsed = parseCodegenArgs(args);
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
  if (cmd === 'check') return runCheck(rest);
  if (cmd === 'fmt') return runFmt(rest);
  if (cmd === 'codegen') return runCodegenAsync(rest);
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
