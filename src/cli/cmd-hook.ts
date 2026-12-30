import { existsSync, readFileSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import {
  DEFAULT_CANON_CONFIG,
  evaluatePreToolHook,
  isValidDecisionId,
  parseTaskContract,
  resolveHookWireResponse,
  toPosixPath,
  type CanonConfig,
  type HookSpecLockMode,
  type SourceFileInput,
  type TaskHookContext,
} from '../core/index.ts';
import { canonicalDiskPath, formatCliUsageError, hasHelpFlag, parseCliWithNodeUtil, subcommandUsage } from './args.ts';
import { runHookInstall } from './hook-install.ts';
import { runHookPostTool } from './hook-post-run.ts';
import { makeRealPathResolver } from './task-git.ts';
import { discoverCanonFiles, readGitCanonConfig, readGitCanonSpecs, resolveCliWorkspaceConfig, resolveGitTopLevel } from './workspace.ts';

function loadActiveTaskHookContext(
  workspaceRoot: string,
  config: CanonConfig,
): { readonly ok: true; readonly context?: TaskHookContext } | { readonly ok: false; readonly error: string } {
  const envTask = process.env.CANON_TASK_FILE;
  const taskDiskPath =
    envTask !== undefined && envTask.length > 0 ? resolve(workspaceRoot, envTask) : resolve(workspaceRoot, '.canon/task.canon');
  if (!existsSync(taskDiskPath)) return { ok: true };

  const taskRel = toPosixPath(relative(workspaceRoot, taskDiskPath));
  const rawTask = readFileSync(taskDiskPath, 'utf8');
  const parsed = parseTaskContract(rawTask, taskRel);
  const headPaths = discoverCanonFiles(workspaceRoot, config.project.specs_dir);
  const headSpecFiles: SourceFileInput[] = headPaths.map(p => ({ path: p, content: readFileSync(resolve(workspaceRoot, p), 'utf8') }));
  let baseSpecFiles: readonly SourceFileInput[] = [];
  let baseConfig: CanonConfig | undefined;
  if (parsed.ast !== null && resolveGitTopLevel(workspaceRoot) !== null) {
    const baseCfgRes = readGitCanonConfig(workspaceRoot, parsed.ast.base, config);
    if (!baseCfgRes.ok) {
      return { ok: false, error: `failed to read baseline manifest at "${parsed.ast.base}": ${baseCfgRes.error}` };
    }
    baseConfig = baseCfgRes.missing === true ? { ...baseCfgRes.config, code_areas: {} } : baseCfgRes.config;
    const baseSpecsDir = baseConfig.project.specs_dir;
    const baseRes = readGitCanonSpecs(workspaceRoot, parsed.ast.base, baseSpecsDir);
    if (!baseRes.ok) {
      return { ok: false, error: `failed to read baseline specs at "${parsed.ast.base}": ${baseRes.error}` };
    }
    baseSpecFiles = baseRes.files;
  }

  return {
    ok: true,
    context: {
      taskFile: taskRel,
      contract: parsed.ast,
      parseDiagnostics: parsed.diagnostics,
      config,
      ...(baseConfig !== undefined ? { baseConfig } : {}),
      resolveRealPath: makeRealPathResolver(workspaceRoot),
      baseSpecFiles,
      headSpecFiles,
    },
  };
}

function parseHookEnvelopeHint(rawStdin: string): { readonly cwd?: string; readonly isAntigravityEnvelope: boolean } {
  try {
    const parsed = JSON.parse(rawStdin) as unknown;
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const rec = parsed as Record<string, unknown>;
      const cwd = typeof rec.cwd === 'string' && rec.cwd.trim().length > 0 ? rec.cwd : undefined;
      const hasToolCall = rec.toolCall !== null && typeof rec.toolCall === 'object' && !Array.isArray(rec.toolCall);
      return { cwd, isAntigravityEnvelope: rec.hookEventName === 'PreToolUse' && hasToolCall };
    }
  } catch {
    // Handled cleanly by evaluatePreToolHook
  }
  return { isAntigravityEnvelope: false };
}

/** Runs `canon hook <pre-tool|post-tool|install>`. */
export function runHook(args: readonly string[]): number {
  const [subcmd, ...rest] = args;
  if (subcmd === '--help' || subcmd === '-h') {
    console.log(subcommandUsage('hook'));
    return 0;
  }
  if (subcmd === 'post-tool') return runHookPostTool(rest);
  if (subcmd === 'install') return runHookInstall(rest);
  if (subcmd !== 'pre-tool') {
    console.error(`canon hook: unknown hook "${subcmd ?? ''}"\n${subcommandUsage('hook')}`);
    return 2;
  }
  if (hasHelpFlag(rest)) {
    console.log(subcommandUsage('hook pre-tool'));
    return 0;
  }

  const rawStdin = readFileSync(0, 'utf8');
  const envelope = parseHookEnvelopeHint(rawStdin);
  const explicitConfigFlag = rest.some(a => a === '--config' || a.startsWith('--config='));
  const cfgBaseCwd = !explicitConfigFlag && envelope.cwd !== undefined ? envelope.cwd : process.cwd();
  const cfgRes = resolveCliWorkspaceConfig(rest, cfgBaseCwd);
  if (!cfgRes.ok && !cfgRes.isConfigParseError) {
    console.error(formatCliUsageError('hook pre-tool', cfgRes.error));
    return 2;
  }

  const parsed = parseCliWithNodeUtil('hook pre-tool', cfgRes.restArgs, {
    decision: { type: 'string' },
    format: { type: 'string' },
    'spec-lock-mode': { type: 'string' },
  });
  if (parsed === null) return 2;
  if (parsed.positionals.length > 0) {
    console.error(formatCliUsageError('hook pre-tool', `unexpected argument "${parsed.positionals[0]}"`));
    return 2;
  }
  const formatFlag = typeof parsed.values.format === 'string' ? parsed.values.format : undefined;
  if (formatFlag !== undefined && formatFlag !== 'claude' && formatFlag !== 'antigravity') {
    console.error(formatCliUsageError('hook pre-tool', `invalid --format "${formatFlag}"; expected "claude" or "antigravity"`));
    return 2;
  }
  const isAntigravity = formatFlag === 'antigravity' || (formatFlag === undefined && envelope.isAntigravityEnvelope);
  const specLockFlag = typeof parsed.values['spec-lock-mode'] === 'string' ? parsed.values['spec-lock-mode'] : undefined;
  const envLockRaw = process.env.CANON_HOOK_SPEC_LOCK_MODE;
  const envLock = envLockRaw !== undefined && envLockRaw.length > 0 ? envLockRaw : undefined;
  const rawSpecLockMode = specLockFlag ?? envLock;
  if (rawSpecLockMode !== undefined && rawSpecLockMode !== 'deny' && rawSpecLockMode !== 'ask') {
    const msg = `canon hook pre-tool: invalid spec lock mode "${rawSpecLockMode}"; expected "deny" or "ask".`;
    if (isAntigravity) {
      console.log(JSON.stringify({ decision: 'deny', reason: msg }));
      return 0;
    }
    console.error(msg);
    return 2;
  }
  const decisionFlag = typeof parsed.values.decision === 'string' ? parsed.values.decision : undefined;

  if (decisionFlag !== undefined && !isValidDecisionId(decisionFlag)) {
    const msg = 'canon hook pre-tool: invalid "--decision" id; expected ^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$.';
    if (isAntigravity) {
      console.log(JSON.stringify({ decision: 'deny', reason: msg }));
      return 0;
    }
    console.error(msg);
    return 2;
  }

  const envDecisionRaw = process.env.CANON_DECISION_UNLOCK;
  const envDecision = envDecisionRaw !== undefined && envDecisionRaw.length > 0 ? envDecisionRaw : undefined;
  if (envDecision !== undefined && !isValidDecisionId(envDecision)) {
    const msg = 'canon hook pre-tool: invalid CANON_DECISION_UNLOCK id; expected ^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$.';
    if (isAntigravity) {
      console.log(JSON.stringify({ decision: 'deny', reason: msg }));
      return 0;
    }
    console.error(msg);
    return 2;
  }

  const activeConfig = cfgRes.ok ? cfgRes.config : DEFAULT_CANON_CONFIG;
  const specLockMode: HookSpecLockMode =
    !cfgRes.ok && cfgRes.isConfigParseError ? 'deny' : (rawSpecLockMode ?? (cfgRes.ok ? activeConfig.hook.spec_lock_mode : 'deny'));
  try {
    const taskCtxRes = loadActiveTaskHookContext(cfgRes.workspaceRoot, activeConfig);
    if (!taskCtxRes.ok) {
      const msg = `canon hook pre-tool: ${taskCtxRes.error}`;
      if (isAntigravity) {
        console.log(JSON.stringify({ decision: 'deny', reason: msg }));
        return 0;
      }
      console.error(msg);
      return 2;
    }
    const taskContext = taskCtxRes.context;
    const res = evaluatePreToolHook(rawStdin, {
      specsDir: activeConfig.project.specs_dir,
      workspaceRoot: cfgRes.workspaceRoot,
      canonicalizePath: canonicalDiskPath,
      specUnlocked: process.env.CANON_SPEC_UNLOCK === '1',
      taskUnlocked: process.env.CANON_TASK_UNLOCK === '1',
      decisionUnlock: decisionFlag ?? envDecision,
      ...(activeConfig.hygiene.ratchet_file !== undefined ? { ratchetFile: activeConfig.hygiene.ratchet_file } : {}),
      ...(taskContext !== undefined ? { taskContext } : {}),
    });

    if (!res.allow) {
      const maxLines = activeConfig.governance.max_hook_output_lines ?? 40;
      const wire = resolveHookWireResponse(res, specLockMode, isAntigravity ? 'antigravity' : 'claude', maxLines);
      if (wire.stdout !== undefined) console.log(wire.stdout);
      if (wire.stderr !== undefined) console.error(wire.stderr);
      return wire.exitCode;
    }

    if (isAntigravity) {
      console.log(JSON.stringify({ decision: 'allow' }));
    }
    return 0;
  } catch (err) {
    const msg = `canon hook pre-tool: internal error (${err instanceof Error ? err.message : String(err)}).`;
    if (isAntigravity) {
      console.log(JSON.stringify({ decision: 'deny', reason: msg }));
      return 0;
    }
    console.error(msg);
    return 2;
  }
}
