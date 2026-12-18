import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { parseArgs, styleText } from 'node:util';
import { formatDiagnosticsHuman, type Diagnostic } from '../core/index.ts';
import type { CliExitCode } from './canon_cli.types.canon.ts';
import {
  discoverCanonFiles,
  resolveCliWorkspaceConfig,
  type CliWorkspaceConfig,
} from './workspace.ts';

const CLI_EXIT_CODES: Record<CliExitCode, number> = { exit_ok: 0, exit_spec_failure: 1, exit_usage_or_block: 2 };
export const cliExitCodeNumber = (code: CliExitCode): number => CLI_EXIT_CODES[code];

export interface CliOptionSchema {
  readonly type: 'boolean' | 'string';
  readonly short?: string;
  readonly multiple?: boolean;
}

export interface ParsedCliArgs {
  readonly flags: ReadonlySet<string>;
  readonly files: readonly string[];
}

export interface PreparedFileCommand {
  readonly cwd: string;
  readonly cfgRes: Extract<CliWorkspaceConfig, { readonly ok: true }>;
  readonly flags: ReadonlySet<string>;
  readonly files: readonly string[];
  readonly filesBaseDir: string;
  readonly usedExplicitFiles: boolean;
  readonly diskPaths?: ReadonlyMap<string, string>;
  readonly contents: Map<string, string>;
}

import { subcommandUsage, usage } from './usage.ts';

export { subcommandUsage, usage };


/** Returns `true` when `--help` or `-h` appears in `args`. */
export function hasHelpFlag(args: readonly string[]): boolean {
  return args.includes('--help') || args.includes('-h');
}

/** Formats a subcommand usage error with the CLI usage block appended. */
export function formatCliUsageError(subcmd: string, message: string): string {
  return `canon ${subcmd}: ${message}\n${usage()}`;
}

/** Returns `true` when stderr is a TTY and `NO_COLOR` is unset. */
export function shouldColorCliStderr(): boolean {
  return Boolean(process.stderr.isTTY) && !process.env.NO_COLOR;
}

/** Formats diagnostics for stderr, applying `styleText` colors only on an interactive TTY without `NO_COLOR`. */
export function formatCliDiagnosticsHuman(
  diagnostics: readonly Diagnostic[],
  sources?: ReadonlyMap<string, string>,
): string {
  const plain = formatDiagnosticsHuman(diagnostics, sources);
  if (plain.length === 0 || !shouldColorCliStderr()) return plain;
  return plain
    .split('\n')
    .map((line) => {
      if (/: error [EW]\d{3}:/.test(line)) return styleText('red', line);
      if (/: warning [EW]\d{3}:/.test(line)) return styleText('yellow', line);
      if (/^\s+(?:because|hint):/.test(line)) return styleText('cyan', line);
      return line;
    })
    .join('\n');
}

/**
 * Parses CLI options via `node:util` `parseArgs`, mapping `ERR_PARSE_ARGS_*` and empty/flag-like
 * option values to Canon exit-2 usage errors.
 */
export function parseCliWithNodeUtil(
  subcmd: string,
  args: readonly string[],
  options: Readonly<Record<string, CliOptionSchema>>,
): { readonly values: Readonly<Record<string, unknown>>; readonly positionals: readonly string[] } | null {
  try {
    const res = parseArgs({
      args: [...args],
      options: options as Record<string, { type: 'boolean' | 'string'; short?: string; multiple?: boolean }>,
      strict: true,
      allowPositionals: true,
      tokens: true,
    });
    for (const tok of res.tokens) {
      if (tok.kind !== 'option') continue;
      if (options[tok.name]?.type === 'string') {
        const val = typeof tok.value === 'string' ? tok.value : '';
        if (val.length === 0) {
          console.error(formatCliUsageError(subcmd, `"--${tok.name}" requires a non-empty value`));
          return null;
        }
        if (!tok.inlineValue && val.startsWith('-')) {
          console.error(formatCliUsageError(subcmd, `"--${tok.name}" requires a value`));
          return null;
        }
      }
    }
    return { values: res.values as Readonly<Record<string, unknown>>, positionals: res.positionals };
  } catch (err) {
    const code = (err as { code?: unknown })?.code;
    if (typeof code === 'string' && code.startsWith('ERR_PARSE_ARGS_')) {
      const rawMsg = err instanceof Error ? err.message : String(err);
      const cleanMsg = rawMsg.replace(/\. To specify .*$/, '');
      console.error(formatCliUsageError(subcmd, cleanMsg));
      return null;
    }
    throw err;
  }
}

/**
 * Resolves an explicit CLI file path against `cwd`, falling back to `workspaceRoot`
 * when a config file was loaded and the file does not exist relative to `cwd`.
 */
export function resolveExplicitDiskPath(
  file: string,
  cwd: string,
  workspaceRoot: string,
  hasConfigFile: boolean,
): string {
  const fromCwd = resolve(cwd, file);
  if (existsSync(fromCwd) || !hasConfigFile) return fromCwd;
  const fromWorkspace = resolve(workspaceRoot, file);
  return existsSync(fromWorkspace) ? fromWorkspace : fromCwd;
}

/** Returns a canonical disk path via `realpathSync`, walking up missing parents on ENOENT. */
export function canonicalDiskPath(diskPath: string, baseDir = process.cwd()): string {
  const abs = resolve(baseDir, diskPath);
  try {
    return realpathSync(abs);
  } catch (err) {
    const parent = dirname(abs);
    if ((err as NodeJS.ErrnoException).code === 'ENOENT' && parent !== abs) {
      return join(canonicalDiskPath(parent), basename(abs));
    }
    return abs;
  }
}

/** Reads all specified files relative to `baseDir` (or resolved `diskPaths`), logging an error on failure. */
export function readFiles(
  files: readonly string[],
  baseDir: string = process.cwd(),
  diskPaths?: ReadonlyMap<string, string>,
): { contents: Map<string, string>; ok: boolean } {
  const contents = new Map<string, string>();
  for (const file of files) {
    const diskPath = diskPaths?.get(file) ?? resolve(baseDir, file);
    try {
      contents.set(file, readFileSync(diskPath, 'utf8'));
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`canon: cannot read "${file}": ${msg}`);
      return { contents, ok: false };
    }
  }
  return { contents, ok: true };
}

/** Parses allowed boolean flags and positional file arguments for a subcommand via `node:util` `parseArgs`. */
export function parseOptionalFilesCommandArgs(
  subcmd: string,
  args: readonly string[],
  allowedFlags: ReadonlySet<string>,
): ParsedCliArgs | null {
  const optSchema: Record<string, CliOptionSchema> = {};
  for (const f of allowedFlags) {
    if (f.startsWith('--')) optSchema[f.slice(2)] = { type: 'boolean' };
  }
  const parsed = parseCliWithNodeUtil(subcmd, args, optSchema);
  if (parsed === null) return null;

  const flags = new Set<string>();
  for (const [k, v] of Object.entries(parsed.values)) {
    if (v === true) flags.add(`--${k}`);
  }
  return { flags, files: parsed.positionals };
}

/**
 * Resolves workspace config, parses flags/files, discovers `.canon` files when omitted,
 * and reads all target spec files for file-based commands (`check`, `fmt`).
 */
export function parseFileCommandArgs(
  subcmd: string,
  args: readonly string[],
  allowedFlags: ReadonlySet<string>,
  discoverWithoutConfig: boolean,
): PreparedFileCommand | null {
  const cwd = process.cwd();
  const cfgRes = resolveCliWorkspaceConfig(args, cwd);
  if (!cfgRes.ok) {
    console.error(formatCliUsageError(subcmd, cfgRes.error));
    return null;
  }

  const parsed = parseOptionalFilesCommandArgs(subcmd, cfgRes.restArgs, allowedFlags);
  if (parsed === null) return null;

  const usedExplicitFiles = parsed.files.length > 0;
  const targetFiles = usedExplicitFiles
    ? parsed.files
    : cfgRes.hasConfigFile || discoverWithoutConfig
      ? discoverCanonFiles(cfgRes.workspaceRoot, cfgRes.config.project.specs_dir)
      : [];
  if (targetFiles.length === 0) {
    console.error(
      !usedExplicitFiles && !cfgRes.hasConfigFile
        ? formatCliUsageError(subcmd, 'expected at least one file')
        : `canon ${subcmd}: no .canon files found under "${cfgRes.config.project.specs_dir}"`,
    );
    return null;
  }

  const filesBaseDir = usedExplicitFiles ? cwd : cfgRes.workspaceRoot;
  const diskPaths = new Map<string, string>();
  for (const file of targetFiles) {
    const resolved = usedExplicitFiles
      ? resolveExplicitDiskPath(file, cwd, cfgRes.workspaceRoot, cfgRes.hasConfigFile)
      : resolve(cfgRes.workspaceRoot, file);
    diskPaths.set(file, resolved);
  }

  const { contents, ok } = readFiles(targetFiles, filesBaseDir, diskPaths);
  if (!ok) return null;

  return {
    cwd,
    cfgRes,
    flags: parsed.flags,
    files: targetFiles,
    filesBaseDir,
    usedExplicitFiles,
    diskPaths,
    contents,
  };
}
