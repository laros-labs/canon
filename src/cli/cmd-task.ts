import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import {
  buildTaskReuseBrief,
  formatDiagnosticsJson,
  formatTaskContract,
  parseTaskContract,
  resolveTaskContract,
  resolveTaskVerifyAreas,
  toPosixPath,
  verifyScopedDraftHoles,
  verifyTaskCodeScope,
  verifyTaskSpecDiff,
  type TaskContractFile,
} from '../core/index.ts';
import { formatCliDiagnosticsHuman, formatCliUsageError, hasHelpFlag, parseCliWithNodeUtil, subcommandUsage } from './args.ts';
import { checkInMemorySpecs } from './cmd-diff.ts';
import { collectTaskGitSnapshot } from './task-git.ts';
import { runTaskInit, TASK_HELP_TEMPLATE } from './task-init.ts';
import { executeTaskVerify, runOptionalTargetReuse, type LoadedTaskSession } from './task-verify.ts';
import { resolveCliWorkspaceConfig } from './workspace.ts';
import { effectiveTaskDraft } from '../core/task/canon_task.rules.canon.ts';

function loadTaskSession(
  subcmd: string,
  restArgs: readonly string[],
):
  | { readonly ok: true; readonly session: LoadedTaskSession; readonly all: boolean; readonly json: boolean }
  | { readonly ok: false; readonly exitCode: number } {
  const cwd = process.cwd();
  const cfgRes = resolveCliWorkspaceConfig(restArgs, cwd);
  if (!cfgRes.ok) {
    console.error(formatCliUsageError(subcmd, cfgRes.error));
    return { ok: false, exitCode: 2 };
  }
  const parsedFlags = parseCliWithNodeUtil(subcmd, cfgRes.restArgs, {
    json: { type: 'boolean' },
    draft: { type: 'boolean' },
    task: { type: 'string' },
    ...(subcmd === 'task context' ? { all: { type: 'boolean' } } : {}),
  });
  if (parsedFlags === null) return { ok: false, exitCode: 2 };
  if (parsedFlags.positionals.length > 0) {
    console.error(formatCliUsageError(subcmd, `unexpected argument "${parsedFlags.positionals[0]}"`));
    return { ok: false, exitCode: 2 };
  }
  const json = parsedFlags.values.json === true;

  const workspaceRoot = cfgRes.workspaceRoot;
  const taskArg = typeof parsedFlags.values.task === 'string' ? parsedFlags.values.task : undefined;
  const taskDiskPath = taskArg !== undefined ? resolve(cwd, taskArg) : resolve(workspaceRoot, '.canon/task.canon');
  if (!existsSync(taskDiskPath)) {
    console.error(`canon ${subcmd}: task contract not found at "${taskDiskPath}"`);
    return { ok: false, exitCode: 2 };
  }

  const taskRelPath = toPosixPath(relative(workspaceRoot, taskDiskPath));
  const taskSource = readFileSync(taskDiskPath, 'utf8');
  const parsed = parseTaskContract(taskSource, taskRelPath);
  if (parsed.ast === null) {
    if (json) console.log(formatDiagnosticsJson(parsed.diagnostics));
    else console.error(formatCliDiagnosticsHuman(parsed.diagnostics, new Map([[taskRelPath, taskSource]])));
    return { ok: false, exitCode: 2 };
  }

  const gitRes = collectTaskGitSnapshot(workspaceRoot, parsed.ast.base, cfgRes.config);
  if (!gitRes.ok) {
    console.error(`canon ${subcmd}: ${gitRes.error}`);
    return { ok: false, exitCode: 2 };
  }

  const effectiveDraft = effectiveTaskDraft(parsed.ast.verify.draft === true, parsedFlags.values.draft === true);
  const opts = { strictImportsOnly: cfgRes.hasConfigFile, draft: effectiveDraft, manifestCodec: cfgRes.config.codec };
  return {
    ok: true,
    all: parsedFlags.values.all === true,
    json,
    session: {
      workspaceRoot,
      hasConfigFile: cfgRes.hasConfigFile,
      config: cfgRes.config,
      draft: effectiveDraft,
      taskDiskPath,
      taskRelPath,
      taskSource,
      contract: parsed.ast,
      git: gitRes.snapshot,
      baseChecked: checkInMemorySpecs(gitRes.snapshot.baseSpecs, opts),
      headChecked: checkInMemorySpecs(gitRes.snapshot.headSpecs, opts),
    },
  };
}

function buildDiagSourceMap(session: LoadedTaskSession): Map<string, string> {
  const m = new Map<string, string>();
  m.set(session.taskRelPath, session.taskSource);
  for (const [k, v] of session.baseChecked.contents) m.set(k, v);
  for (const [k, v] of session.headChecked.contents) m.set(k, v);
  return m;
}

function formatCommitTrailers(contract: TaskContractFile, shortSha: string, areas: readonly string[]): string {
  const lines = [`Canon-Task: ${contract.title} (${contract.mode})`, `Canon-Base: ${contract.base} (${shortSha})`];
  if (contract.decision !== undefined) lines.push(`Canon-Decision: ${contract.decision}`);
  lines.push(`Canon-Verified-Areas: ${areas.join(', ') || '(none)'}`);
  return lines.join('\n');
}

function runTaskAbort(restArgs: readonly string[]): number {
  if (hasHelpFlag(restArgs)) {
    console.log(subcommandUsage('task abort'));
    return 0;
  }
  const cwd = process.cwd();
  const cfgRes = resolveCliWorkspaceConfig(restArgs, cwd);
  if (!cfgRes.ok) {
    console.error(formatCliUsageError('task abort', cfgRes.error));
    return 2;
  }
  const parsed = parseCliWithNodeUtil('task abort', cfgRes.restArgs, { json: { type: 'boolean' }, task: { type: 'string' } });
  if (parsed === null) return 2;
  if (parsed.positionals.length > 0) {
    console.error(formatCliUsageError('task abort', `unexpected argument "${parsed.positionals[0]}"`));
    return 2;
  }
  const json = parsed.values.json === true;
  const taskArg = typeof parsed.values.task === 'string' ? parsed.values.task : undefined;
  const taskDiskPath = taskArg !== undefined ? resolve(cwd, taskArg) : resolve(cfgRes.workspaceRoot, '.canon/task.canon');
  if (!existsSync(taskDiskPath)) {
    console.error(`canon task abort: task contract not found at "${taskDiskPath}"`);
    return 2;
  }
  const taskRel = toPosixPath(relative(cfgRes.workspaceRoot, taskDiskPath));
  const lowerBase = (taskRel.split('/').pop() ?? taskRel).toLowerCase();
  if (lowerBase !== 'task.canon' && !lowerBase.endsWith('.task.canon')) {
    console.error(`canon task abort: refusing to delete "${taskRel}" (not a task.canon or *.task.canon contract file).`);
    return 2;
  }
  const rawTaskText = readFileSync(taskDiskPath, 'utf8');
  if (parseTaskContract(rawTaskText, taskRel).ast === null && !/^\s*(?:#[^\n]*\n|\s)*canon\s+task\b/.test(rawTaskText)) {
    console.error(`canon task abort: "${taskRel}" is not a canon task contract; refusing to delete.`);
    return 2;
  }
  rmSync(taskDiskPath, { force: true });
  if (json) console.log(JSON.stringify({ ok: true, aborted: taskRel }, null, 2));
  else console.log(`canon task abort: removed ${taskRel}`);
  return 0;
}

/** Runs `canon task <init|status|context|lock-spec|verify|finish|abort>`. */
export async function runTask(args: readonly string[]): Promise<number> {
  const [subcmd, ...rest] = args;
  if (subcmd === '--help' || subcmd === '-h') {
    console.log(`${subcommandUsage('task')}\n\n${TASK_HELP_TEMPLATE}`);
    return 0;
  }
  if (subcmd === 'init') return runTaskInit(rest);
  if (subcmd === 'abort') return runTaskAbort(rest);
  if (subcmd !== 'status' && subcmd !== 'context' && subcmd !== 'lock-spec' && subcmd !== 'verify' && subcmd !== 'finish') {
    console.error(`canon task: unknown subcommand "${subcmd ?? ''}"\n${subcommandUsage('task')}`);
    return 2;
  }
  if (hasHelpFlag(rest)) {
    console.log(subcommandUsage(`task ${subcmd}`));
    return 0;
  }

  const loaded = loadTaskSession(`task ${subcmd}`, rest);
  if (!loaded.ok) return loaded.exitCode;
  const { session, json } = loaded;

  if (subcmd === 'status') {
    const resolveDiags = resolveTaskContract(
      session.contract,
      session.headChecked.program,
      session.baseChecked.program,
      session.config,
      session.taskRelPath,
    );
    const codeDiags = verifyTaskCodeScope(
      session.contract,
      session.git.changedPaths,
      session.headChecked.program,
      session.config,
      session.taskRelPath,
      session.baseChecked.program,
      session.git.baseConfig,
      session.git.resolveRealPath,
    );
    const specRes = verifyTaskSpecDiff(session.contract, session.baseChecked.program, session.headChecked.program, session.config, {
      checkCompleteness: true,
      taskFile: session.taskRelPath,
    });
    const holeDiags = verifyScopedDraftHoles(session.contract, specRes.diff, session.headChecked.program, session.headChecked.draftHoles);
    const allDiags = [...resolveDiags, ...codeDiags, ...specRes.diagnostics, ...holeDiags];
    const verifiedAreas = resolveTaskVerifyAreas(session.contract, session.headChecked.program);
    if (json) {
      console.log(
        JSON.stringify(
          {
            title: session.contract.title,
            mode: session.contract.mode,
            base: session.contract.base,
            base_sha: session.git.shortSha,
            draft: session.draft,
            decision: session.contract.decision ?? null,
            changed_files: session.git.changedPaths,
            changed_symbols: specRes.diff.changed_symbols,
            verify_areas: verifiedAreas,
            diagnostics: allDiags,
          },
          null,
          2,
        ),
      );
    } else {
      const draftTag = session.draft ? ' [draft]' : '';
      console.log(
        `canon task status: "${session.contract.title}" (${session.contract.mode}${draftTag}) base=${session.contract.base} (${session.git.shortSha})`,
      );
      console.log(`  changed files (${session.git.changedPaths.length}): ${session.git.changedPaths.join(', ') || '(none)'}`);
      console.log(
        `  changed spec symbols (${specRes.diff.changed_symbols.length}): ${specRes.diff.changed_symbols.map(s => `${s.change} ${s.area}::${s.name}`).join(', ') || '(none)'}`,
      );
      console.log(`  verify areas: ${verifiedAreas.join(', ') || '(none)'}`);
      if (allDiags.length > 0) console.error(formatCliDiagnosticsHuman(allDiags, buildDiagSourceMap(session)));
    }
    return 0;
  }

  if (subcmd === 'context') {
    let targetReuse;
    try {
      targetReuse = await runOptionalTargetReuse(session, []);
    } catch (err) {
      console.error(`canon task context: ${err instanceof Error ? err.message : String(err)}`);
      return 2;
    }
    const brief = buildTaskReuseBrief(session.contract, session.headChecked.program, targetReuse?.suggestions ?? [], {
      all: loaded.all,
      baseProgram: session.baseChecked.program,
      config: session.config,
      baseConfig: session.git.baseConfig,
    });
    if (json) console.log(JSON.stringify(brief, null, 2));
    else console.log(brief.text);
    return 0;
  }

  if (subcmd === 'lock-spec') {
    if (session.contract.mode !== 'feature' || session.contract.phase !== 'spec') {
      console.error(`canon task lock-spec: requires a "feature" task currently in "phase: spec".`);
      return 2;
    }
    const resolveDiags = resolveTaskContract(
      session.contract,
      session.headChecked.program,
      session.baseChecked.program,
      session.config,
      session.taskRelPath,
    );
    const specRes = verifyTaskSpecDiff(session.contract, session.baseChecked.program, session.headChecked.program, session.config, {
      checkCompleteness: true,
      taskFile: session.taskRelPath,
    });
    const holeDiags = verifyScopedDraftHoles(session.contract, specRes.diff, session.headChecked.program, session.headChecked.draftHoles);
    const checkErrors = session.headChecked.diags.filter(d => d.severity === 'error' && !(session.draft && d.code === 'E305'));
    const lockErrors = [...checkErrors, ...resolveDiags, ...specRes.diagnostics, ...holeDiags].filter(d => d.severity === 'error');
    if (lockErrors.length > 0) {
      if (json) console.log(formatDiagnosticsJson(lockErrors));
      else console.error(formatCliDiagnosticsHuman(lockErrors, buildDiagSourceMap(session)));
      return 1;
    }
    const lockedText = formatTaskContract({ ...session.contract, phase: 'code' });
    writeFileSync(session.taskDiskPath, lockedText, 'utf8');
    if (json) console.log(JSON.stringify({ ok: true, task: session.taskRelPath, phase: 'code' }, null, 2));
    else console.log(`canon task lock-spec: locked specs and transitioned "${session.contract.title}" to phase: code`);
    return 0;
  }

  if (subcmd === 'finish' && session.contract.phase === 'spec') {
    console.error(
      `canon task finish: task "${session.contract.title}" is still in "phase: spec"; run "canon task lock-spec" before finishing.`,
    );
    return 1;
  }

  const verified = await executeTaskVerify(session);
  if (subcmd === 'verify') {
    if (json) console.log(formatDiagnosticsJson(verified.diagnostics));
    else if (verified.diagnostics.length > 0) console.error(formatCliDiagnosticsHuman(verified.diagnostics, buildDiagSourceMap(session)));
    else
      console.log(
        `canon task verify: "${session.contract.title}" (${session.contract.mode}) ok (${verified.verifiedAreas.length} area(s), ${verified.testsRun} run(s))`,
      );
    for (const c of verified.crashes) console.error(`canon task verify crash: ${c}`);
    return verified.exitCode;
  }

  if (verified.exitCode !== 0) {
    if (json) console.log(formatDiagnosticsJson(verified.diagnostics));
    else if (verified.diagnostics.length > 0) console.error(formatCliDiagnosticsHuman(verified.diagnostics, buildDiagSourceMap(session)));
    for (const c of verified.crashes) console.error(`canon task finish crash: ${c}`);
    return verified.exitCode;
  }

  rmSync(session.taskDiskPath, { force: true });
  const trailers = formatCommitTrailers(session.contract, session.git.shortSha, verified.verifiedAreas);
  if (json) {
    console.log(
      JSON.stringify(
        { ok: true, removed: session.taskRelPath, trailers: trailers.split('\n'), verified_areas: verified.verifiedAreas },
        null,
        2,
      ),
    );
  } else {
    console.log(`Removed ${session.taskRelPath}`);
    console.log(trailers);
  }
  return 0;
}
