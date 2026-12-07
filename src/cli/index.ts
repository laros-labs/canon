#!/usr/bin/env node
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { VERSION } from '../core/index.ts';
import { usage } from './args.ts';
import { runCheck } from './cmd-check.ts';
import { runCodegen } from './cmd-codegen.ts';
import { runDiff } from './cmd-diff.ts';
import { runFmt } from './cmd-fmt.ts';
import { runHook } from './cmd-hook.ts';

/** Unified async entrypoint for the Canon CLI. */
export async function main(argv: readonly string[]): Promise<number> {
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
  if (cmd === 'codegen') return runCodegen(rest);
  if (cmd === 'diff') return runDiff(rest);
  if (cmd === 'hook') return runHook(rest);
  console.error(`canon: unknown subcommand "${cmd}"\n${usage()}`);
  return 2;
}

/** Backwards-compatible alias for {@link main}. */
export const mainAsync = main;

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
  process.exit(await main(process.argv.slice(2)));
}
