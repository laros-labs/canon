import { readFileSync } from 'node:fs';
import {
  DEFAULT_CANON_CONFIG,
  evaluatePreToolHook,
  isValidDecisionId,
  truncateHookOutput,
} from '../core/index.ts';
import { canonicalDiskPath, formatCliUsageError, hasHelpFlag, subcommandUsage } from './args.ts';
import { resolveCliWorkspaceConfig } from './workspace.ts';

/** Runs `canon hook pre-tool` evaluating stdin tool payload against spec protection rules. */
export function runHook(args: readonly string[]): number {
  const [subcmd, ...rest] = args;
  if (subcmd === '--help' || subcmd === '-h') {
    console.log(subcommandUsage('hook'));
    return 0;
  }
  if (subcmd !== 'pre-tool') {
    console.error(`canon hook: unknown hook "${subcmd ?? ''}"\n${subcommandUsage('hook')}`);
    return 2;
  }
  if (hasHelpFlag(rest)) {
    console.log(subcommandUsage('hook pre-tool'));
    return 0;
  }

  const cwd = process.cwd();
  const cfgRes = resolveCliWorkspaceConfig(rest, cwd);
  if (!cfgRes.ok && !cfgRes.isConfigParseError) {
    console.error(formatCliUsageError('hook pre-tool', cfgRes.error));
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
      console.error(formatCliUsageError('hook pre-tool', `unknown option "${arg}"`));
      return 2;
    }
  }

  if (decisionFlag !== undefined && !isValidDecisionId(decisionFlag)) {
    console.error(
      'canon hook pre-tool: invalid "--decision" id; expected ^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$.',
    );
    return 2;
  }

  const envDecisionRaw = process.env.CANON_DECISION_UNLOCK;
  const envDecision =
    envDecisionRaw !== undefined && envDecisionRaw.length > 0 ? envDecisionRaw : undefined;
  if (envDecision !== undefined && !isValidDecisionId(envDecision)) {
    console.error(
      'canon hook pre-tool: invalid CANON_DECISION_UNLOCK id; expected ^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$.',
    );
    return 2;
  }

  const rawStdin = readFileSync(0, 'utf8');
  const activeConfig = cfgRes.ok ? cfgRes.config : DEFAULT_CANON_CONFIG;
  const res = evaluatePreToolHook(rawStdin, {
    specsDir: activeConfig.project.specs_dir,
    workspaceRoot: cfgRes.workspaceRoot,
    canonicalizePath: canonicalDiskPath,
    specUnlocked: process.env.CANON_SPEC_UNLOCK === '1',
    decisionUnlock: decisionFlag ?? envDecision,
  });

  if (!res.allow) {
    const maxLines = activeConfig.governance.max_hook_output_lines ?? 40;
    const out = truncateHookOutput(res.reason ?? 'Blocked by Canon pre-tool hook.', maxLines);
    console.error(out.text);
    return 2;
  }

  return 0;
}
