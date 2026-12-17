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

/** Returns top-level CLI usage text. */
export function usage(): string {
  return [
    'Usage:',
    '  canon [--help | -h] [--version | -V]',
    '  canon check [--json] [--draft] [--jobs <n>] [--profile] [--no-cache] [--ratchet] [--ratchet-update] [--ratchet-file <path>] [--target <id>]... [--config <path>] [<files...>]',
    "  canon fmt [--check] [--write] [--config <path>] [<files...>]",
    '  canon codegen [--config <path>] [--out-dir <dir>] [--target <id>]... [--emitter <module>]... [--list-targets] [--draft] [--check] [<files...>]',
    '  canon test [--json] [--draft] [--area <name>]... [--adapter <id>]... [--target <id>]... [--all] [--runs <n>] [--seed <n>] [--concurrency] [--replay-witnesses <path>] [--config <path>] [<files...>]',
    "  canon task <init|status|context|lock-spec|verify|finish|abort> [--json] [--draft] [--all] [--task <path>] [--config <path>]",
    '  canon diff [<base_ref>] [--json] [--strict] [--config <path>]',
    '  canon hook pre-tool [--config <path>] [--decision <id>] [--format <claude|antigravity>] [--spec-lock-mode <deny|ask>]',
    '  canon docs [--skill | --review]',
    '  canon skill [print | install [--global] [--dir <path>]]',
    '',
    'AI agents: run "canon docs" for the offline .canon language reference, or "canon skill install" to install the agent skill.',
  ].join('\n');
}

const SUBCOMMAND_USAGE: Readonly<Record<string, readonly string[]>> = {
  check: [
    'Usage:',
    '  canon check [--json] [--draft] [--jobs <n>] [--profile] [--no-cache] [--ratchet] [--ratchet-update] [--ratchet-file <path>] [--target <id>]... [--config <path>] [<files...>]',
    '',
    'Options:',
    '  --json                  Emit diagnostics as JSON',
    '  --draft                 Allow unresolved ?holes (E305) during drafting',
    '  --jobs <n>              Parallel worker processes for area checks',
    '  --profile               Print phase and per-area timing breakdown to stderr',
    '  --no-cache              Disable .canon/cache incremental check cache',
    '  --ratchet               Fail on W514/W515 regressions against baseline',
    '  --ratchet-update        Write current W514/W515 counts/clones as baseline',
    '  --ratchet-file <path>   Path to ratchet JSON (default .canon/hygiene-ratchet.json)',
    '  --target <id>           Target plugin id to analyze (repeatable)',
    '  --config <path>         Path to canon.toml',
    '  -h, --help              Show this help message',
  ],
  fmt: [
    'Usage:',
    '  canon fmt [--check] [--write] [--config <path>] [<files...>]',
    '',
    'Options:',
    '  --check          Exit non-zero if any file is not formatted',
    '  --write          Format files in place (default behavior; no-op alias)',
    '  --config <path>  Path to canon.toml',
    '  -h, --help       Show this help message',
  ],
  codegen: [
    'Usage:',
    '  canon codegen [--config <path>] [--out-dir <dir>] [--target <id>]... [--emitter <module>]... [--list-targets] [--draft] [--check] [<files...>]',
    '',
    'Options:',
    '  --config <path>      Path to canon.toml',
    '  --out-dir <dir>      Output directory for generated files',
    '  --target <id>        Target emitter id (repeatable or comma-separated)',
    '  --emitter <module>   Load custom emitter module path or specifier',
    '  --list-targets       List available target emitters and exit',
    '  --draft              Allow unresolved ?holes (E305) when emitting oracles',
    '  --check              Exit non-zero if any generated file is missing or stale',
    '  -h, --help           Show this help message',
  ],
  test: [
    'Usage:',
    '  canon test [--json] [--draft] [--area <name>]... [--adapter <id>]... [--target <id>]... [--all] [--runs <n>] [--seed <n>] [--concurrency] [--replay-witnesses <path>] [--config <path>] [<files...>]',
    '',
    'Options:',
    '  --json                      Emit test diagnostics and summary as JSON',
    '  --draft                     Allow unresolved ?holes (E305) during drafting',
    '  --area <name>               Run only the named spec area(s) (repeatable or comma-separated)',
    '  --adapter <id>              Run only matching adapter area(s) (use --all for other areas)',
    '  --target <id>               Target plugin id(s) to execute (repeatable or comma-separated)',
    '  --all                       Run all workspace areas even when --adapter is specified',
    '  --runs <n>                  Override fast-check run budget per suite',
    '  --seed <n>                  Override fast-check PRNG seed (default: verification.fc_seed or 42)',
    '  --concurrency               Run 2-way concurrency linearizability checks',
    '  --replay-witnesses <path>   Replay committed CanonicalTrace JSON witness file or directory',
    '  --config <path>             Path to canon.toml',
    '  -h, --help                  Show this help message',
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
    '  canon hook pre-tool [--config <path>] [--decision <id>] [--format <claude|antigravity>] [--spec-lock-mode <deny|ask>]',
    '',
    'Subcommands:',
    '  pre-tool         Evaluate PreToolUse JSON on stdin against spec protection rules',
    '  -h, --help       Show this help message',
  ],
  'hook pre-tool': [
    'Usage:',
    '  canon hook pre-tool [--config <path>] [--decision <id>] [--format <claude|antigravity>] [--spec-lock-mode <deny|ask>]',
    '',
    'Options:',
    '  --config <path>                 Path to canon.toml',
    '  --decision <id>                 Unlock protected spec paths for this decision ID',
    '  --format <claude|antigravity>   Hook payload format (default: auto-detect)',
    '  --spec-lock-mode <deny|ask>     Override [hook].spec_lock_mode ("deny" or "ask")',
    '  -h, --help                      Show this help message',
  ],
  task: [
    'Usage:',
    '  canon task <init|status|context|lock-spec|verify|finish|abort> [--json] [--draft] [--all] [--task <path>] [--config <path>]',
    '',
    'Subcommands:',
    '  init               Scaffold a new .canon/task.canon contract',
    '  status             Show task diff, changed files, and contract status',
    '  context            Print focused Hoogle Reuse Brief (--all for full catalog)',
    '  lock-spec          Verify specs and transition a feature task from phase: spec to phase: code',
    '  verify             Verify scope, anti-weakening, reuse, repro, canon check, and canon test',
    '  finish             Verify, remove .canon/task.canon, and print commit trailers',
    '  abort              Remove active .canon/task.canon contract without verifying',
    '  -h, --help         Show command help and .canon/task.canon template',
  ],
  'task init': [
    'Usage:',
    '  canon task init [<bugfix|feature|refactor>] [<title>] [--mode <mode>] [--title <title>] [--base <ref>] [--phase <spec|code>] [--blind-spec-reads] [--area <name>]... [--allow-spec <items>]... [--allow-code <globs>]... [--allow-weaken <refs>]... [--concurrency] [--draft] [--force] [--task <path>] [--config <path>]',
  ],
  'task lock-spec': [
    'Usage:',
    '  canon task lock-spec [--json] [--draft] [--task <path>] [--config <path>]',
  ],
  'task abort': [
    'Usage:',
    '  canon task abort [--json] [--task <path>] [--config <path>]',
  ],
  'task status': [
    'Usage:',
    '  canon task status [--json] [--draft] [--task <path>] [--config <path>]',
  ],
  'task context': [
    'Usage:',
    '  canon task context [--json] [--draft] [--all] [--task <path>] [--config <path>]',
  ],
  'task verify': [
    'Usage:',
    '  canon task verify [--json] [--draft] [--task <path>] [--config <path>]',
  ],
  'task finish': [
    'Usage:',
    '  canon task finish [--json] [--draft] [--task <path>] [--config <path>]',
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
