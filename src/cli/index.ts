import { VERSION } from '../core/index.ts';
import { usage } from './args.ts';
import { runCheck } from './cmd-check.ts';
import { runCheckWorkerFromStdin } from './check-parallel.ts';
import { runCodegen } from './cmd-codegen.ts';
import { runDiff } from './cmd-diff.ts';
import { runDocs, runSkill } from './cmd-docs.ts';
import { runExports } from './cmd-exports.ts';
import { runFmt } from './cmd-fmt.ts';
import { runHook } from './cmd-hook.ts';
import { runTask } from './cmd-task.ts';
import { runTest } from './cmd-test.ts';

/** Unified async entrypoint for the Canon CLI. */
export async function main(argv: readonly string[]): Promise<number> {
  const [cmd, ...rest] = argv;
  if (cmd === undefined) {
    console.error(usage());
    return 2;
  }
  if (cmd === '--help' || cmd === '-h') {
    console.log(usage());
    return 0;
  }
  if (cmd === '--version' || cmd === '-V') {
    console.log(VERSION);
    return 0;
  }
  if (cmd === 'check') return runCheck(rest);
  if (cmd === '__check-worker') return runCheckWorkerFromStdin();
  if (cmd === 'fmt') return runFmt(rest);
  if (cmd === 'codegen') return runCodegen(rest);
  if (cmd === 'test') return runTest(rest);
  if (cmd === 'task') return runTask(rest);
  if (cmd === 'diff') return runDiff(rest);
  if (cmd === 'hook') return runHook(rest);
  if (cmd === 'docs' || cmd === 'llms') return runDocs(rest);
  if (cmd === 'exports') return runExports(rest);
  if (cmd === 'skill') return runSkill(rest);
  console.error(`canon: unknown subcommand "${cmd}"\n${usage()}`);
  return 2;
}

/** Backwards-compatible alias for {@link main}. */
export const mainAsync = main;
