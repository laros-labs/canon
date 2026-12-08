import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import {
  discoverCanonFiles,
  resolveCliWorkspaceConfig,
  type CliWorkspaceConfig,
} from './workspace.ts';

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

/** Returns top-level CLI usage text. */
export function usage(): string {
  return [
    'Usage:',
    '  canon [--help | -h] [--version | -V]',
    '  canon check [--json] [--draft] [--config <path>] [<files...>]',
    '  canon fmt [--check] [--config <path>] [<files...>]',
    '  canon codegen [--config <path>] [--out-dir <dir>] [--target <id>]... [--emitter <module>]... [--list-targets] [<files...>]',
    '  canon diff [<base_ref>] [--json] [--strict] [--config <path>]',
    '  canon hook pre-tool [--config <path>] [--decision <id>]',
  ].join('\n');
}

const SUBCOMMAND_USAGE: Readonly<Record<string, readonly string[]>> = {
  check: [
    'Usage:',
    '  canon check [--json] [--draft] [--config <path>] [<files...>]',
    '',
    'Options:',
    '  --json           Emit diagnostics as JSON',
    '  --draft          Allow unresolved ?holes (E305) during drafting',
    '  --config <path>  Path to canon.toml',
    '  -h, --help       Show this help message',
  ],
  fmt: [
    'Usage:',
    '  canon fmt [--check] [--config <path>] [<files...>]',
    '',
    'Options:',
    '  --check          Exit non-zero if any file is not formatted',
    '  --config <path>  Path to canon.toml',
    '  -h, --help       Show this help message',
  ],
  codegen: [
    'Usage:',
    '  canon codegen [--config <path>] [--out-dir <dir>] [--target <id>]... [--emitter <module>]... [--list-targets] [<files...>]',
    '',
    'Options:',
    '  --config <path>      Path to canon.toml',
    '  --out-dir <dir>      Output directory for generated files',
    '  --target <id>        Target emitter id (repeatable or comma-separated)',
    '  --emitter <module>   Load custom emitter module path or specifier',
    '  --list-targets       List available target emitters and exit',
    '  -h, --help           Show this help message',
  ],
  diff: [
    'Usage:',
    '  canon diff [<base_ref>] [--json] [--strict] [--config <path>]',
    '',
    'Options:',
    '  --json           Emit diff report as JSON',
    '  --strict         Enforce governance & require_decisions checks',
    '  --config <path>  Path to canon.toml',
    '  -h, --help       Show this help message',
  ],
  hook: [
    'Usage:',
    '  canon hook pre-tool [--config <path>] [--decision <id>]',
    '',
    'Subcommands:',
    '  pre-tool         Evaluate PreToolUse JSON on stdin against spec protection rules',
    '  -h, --help       Show this help message',
  ],
  'hook pre-tool': [
    'Usage:',
    '  canon hook pre-tool [--config <path>] [--decision <id>]',
    '',
    'Options:',
    '  --config <path>    Path to canon.toml',
    '  --decision <id>    Unlock protected spec paths for this decision ID',
    '  -h, --help         Show this help message',
  ],
};

/** Returns concise usage text for a specific CLI subcommand. */
export function subcommandUsage(subcmd: string): string {
  const lines = SUBCOMMAND_USAGE[subcmd];
  return lines !== undefined ? lines.join('\n') : usage();
}

/** Returns `true` when `--help` or `-h` appears in `args`. */
export function hasHelpFlag(args: readonly string[]): boolean {
  return args.includes('--help') || args.includes('-h');
}

/** Formats a subcommand usage error with the CLI usage block appended. */
export function formatCliUsageError(subcmd: string, message: string): string {
  return `canon ${subcmd}: ${message}\n${usage()}`;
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

/** Parses allowed boolean flags and positional file arguments for a subcommand. */
export function parseOptionalFilesCommandArgs(
  subcmd: string,
  args: readonly string[],
  allowedFlags: ReadonlySet<string>,
): ParsedCliArgs | null {
  const flags = new Set<string>();
  const files: string[] = [];

  for (const arg of args) {
    if (arg.startsWith('-')) {
      if (!allowedFlags.has(arg)) {
        console.error(formatCliUsageError(subcmd, `unknown option "${arg}"`));
        return null;
      }
      flags.add(arg);
    } else {
      files.push(arg);
    }
  }

  return { flags, files };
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
