import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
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
  readonly contents: Map<string, string>;
}

/** Returns top-level CLI usage text. */
export function usage(): string {
  return [
    'Usage:',
    '  canon check [--json] [--draft] [--config <path>] [<files...>]',
    '  canon fmt [--check] [--config <path>] [<files...>]',
    '  canon codegen [--config <path>] [--out-dir <dir>] [--target <id>]... [--emitter <module>]... [--list-targets] [<files...>]',
    '  canon diff [<base_ref>] [--json] [--strict] [--config <path>]',
    '  canon hook pre-tool [--config <path>] [--decision <id>]',
  ].join('\n');
}

/** Formats a subcommand usage error with the CLI usage block appended. */
export function formatCliUsageError(subcmd: string, message: string): string {
  return `canon ${subcmd}: ${message}\n${usage()}`;
}

/** Reads all specified files relative to `baseDir`, logging an error on failure. */
export function readFiles(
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

  const targetFiles =
    parsed.files.length > 0
      ? parsed.files
      : cfgRes.hasConfigFile || discoverWithoutConfig
        ? discoverCanonFiles(cfgRes.workspaceRoot, cfgRes.config.project.specs_dir)
        : [];
  if (targetFiles.length === 0) {
    console.error(
      parsed.files.length === 0 && !cfgRes.hasConfigFile
        ? formatCliUsageError(subcmd, 'expected at least one file')
        : `canon ${subcmd}: no .canon files found under "${cfgRes.config.project.specs_dir}"`,
    );
    return null;
  }

  const filesBaseDir = parsed.files.length > 0 ? cwd : cfgRes.workspaceRoot;
  const { contents, ok } = readFiles(targetFiles, filesBaseDir);
  if (!ok) return null;

  return {
    cwd,
    cfgRes,
    flags: parsed.flags,
    files: targetFiles,
    filesBaseDir,
    contents,
  };
}
