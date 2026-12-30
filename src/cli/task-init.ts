import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import {
  formatTaskContract,
  makeZeroReproSpan,
  parse,
  parseTaskContract,
  toPosixPath,
  type AllowCodeItem,
  type AllowSpecItem,
  type TaskContractFile,
  type TaskMode,
  type TaskPhase,
  type TaskSymbolRef,
} from '../core/index.ts';
import { formatCliUsageError, hasHelpFlag, parseCliWithNodeUtil, subcommandUsage } from './args.ts';
import { discoverCanonFiles, resolveCliWorkspaceConfig, resolveGitTopLevel, runGit } from './workspace.ts';

export const TASK_HELP_TEMPLATE = `Template (.canon/task.canon):
  canon task 1.0

  task feature "Short task title" {   # modes: bugfix | feature | refactor
    base: "origin/main"               # git base ref (commit/branch/tag)
    decision: "ADR-001"               # optional rationale ID

    scope {
      allow_spec: [                   # omit in refactor mode; use <area>::area_header for header edits
        +rule <area>                  # allow adding rules; or <area>::sym, +<area>::sym, +example <area>
      ]
      allow_code: [owns(<area>), "tests/"]
    }

    repro {                           # required for bugfix; forbidden for refactor
      example <area>::"repro name" on spec          # or: on binds | on adapter("<id>")
    }

    expect_diff {
      must_modify: [<area>::existing_rule]          # optional completeness gate
      must_add: [<area>::new_rule]
      must_reuse: [<area>::shared_rule]
      forbid_reimplementation: true                 # E709 on IR/TS clones
    }

    verify {
      areas: [<area>]
      concurrency: false
      draft: true                     # enforce E305 only on scoped/modified symbols
    }
  }`;

function detectDefaultBase(workspaceRoot: string): string {
  const repoRoot = resolveGitTopLevel(workspaceRoot);
  if (repoRoot === null) return 'origin/main';
  for (const cand of ['origin/main', 'main', 'HEAD']) {
    if (runGit(repoRoot, ['rev-parse', '--verify', '--quiet', `${cand}^{commit}`]).ok) {
      return cand;
    }
  }
  return 'origin/main';
}

function discoverFirstAreaAndExample(
  workspaceRoot: string,
  specsDir: string,
  preferredAreas: readonly string[],
): { readonly areas: readonly string[]; readonly exampleName: string } {
  const files = discoverCanonFiles(workspaceRoot, specsDir);
  const discovered: string[] = [];
  let exampleName = 'reproduces bug';
  const targetSet = new Set(preferredAreas);

  for (const rel of files) {
    const abs = resolve(workspaceRoot, rel);
    if (!existsSync(abs)) continue;
    const parsed = parse(readFileSync(abs, 'utf8'), rel);
    if (parsed.ast === null) continue;
    const areaName = parsed.ast.area.name.name;
    discovered.push(areaName);
    if (targetSet.size === 0 || targetSet.has(areaName)) {
      const firstEx = parsed.ast.decls.find(d => d.kind === 'ExampleDecl');
      if (firstEx?.kind === 'ExampleDecl' && exampleName === 'reproduces bug') {
        exampleName = firstEx.name.value;
      }
    }
  }
  const areas = preferredAreas.length > 0 ? preferredAreas : discovered.slice(0, 1);
  return { areas, exampleName };
}

function collectFlagItems(raw: unknown): string[] {
  const out: string[] = [];
  for (const val of Array.isArray(raw) ? raw : []) {
    if (typeof val !== 'string') continue;
    for (const part of val
      .split(',')
      .map(s => s.trim())
      .filter(s => s.length > 0)) {
      out.push(part);
    }
  }
  return out;
}

function parseScopeOverrides(
  allowSpecRaw: string[],
  allowCodeRaw: string[],
  allowWeakenRaw: string[],
):
  | {
      readonly ok: true;
      readonly allowSpec?: readonly AllowSpecItem[];
      readonly allowCode?: readonly AllowCodeItem[];
      readonly allowWeaken?: readonly TaskSymbolRef[];
    }
  | { readonly ok: false; readonly message: string } {
  if (allowSpecRaw.length === 0 && allowCodeRaw.length === 0 && allowWeakenRaw.length === 0) return { ok: true };
  const quotedCode = allowCodeRaw.map(item => (item.startsWith('owns(') || item.startsWith('"') ? item : JSON.stringify(item)));
  const snippet = `canon task 1.0
task feature "init" {
  scope {
    ${allowSpecRaw.length > 0 ? `allow_spec: [${allowSpecRaw.join(', ')}]` : ''}
    ${quotedCode.length > 0 ? `allow_code: [${quotedCode.join(', ')}]` : ''}
  }
  ${allowWeakenRaw.length > 0 ? `expect_diff {\n    allow_weaken: [${allowWeakenRaw.join(', ')}]\n  }` : ''}
}
`;
  const parsed = parseTaskContract(snippet, 'canon task init');
  if (parsed.ast === null || parsed.diagnostics.some(d => d.severity === 'error')) {
    return { ok: false, message: parsed.diagnostics.map(d => d.message).join('; ') || 'invalid scope item' };
  }
  return {
    ok: true,
    ...(allowSpecRaw.length > 0 ? { allowSpec: parsed.ast.scope.allowSpec } : {}),
    ...(quotedCode.length > 0 ? { allowCode: parsed.ast.scope.allowCode } : {}),
    ...(allowWeakenRaw.length > 0 ? { allowWeaken: parsed.ast.expectDiff.allowWeaken } : {}),
  };
}

/** Scaffolds `.canon/task.canon` via `canon task init`. */
export function runTaskInit(args: readonly string[]): number {
  if (hasHelpFlag(args)) {
    console.log(`${subcommandUsage('task init')}\n\n${TASK_HELP_TEMPLATE}`);
    return 0;
  }

  const cwd = process.cwd();
  const cfgRes = resolveCliWorkspaceConfig(args, cwd);
  if (!cfgRes.ok) {
    console.error(formatCliUsageError('task init', cfgRes.error));
    return 2;
  }

  const parsed = parseCliWithNodeUtil('task init', cfgRes.restArgs, {
    mode: { type: 'string' },
    title: { type: 'string' },
    base: { type: 'string' },
    area: { type: 'string', multiple: true },
    'allow-spec': { type: 'string', multiple: true },
    'allow-code': { type: 'string', multiple: true },
    'allow-weaken': { type: 'string', multiple: true },
    phase: { type: 'string' },
    'blind-spec-reads': { type: 'boolean' },
    concurrency: { type: 'boolean' },
    draft: { type: 'boolean' },
    force: { type: 'boolean' },
    task: { type: 'string' },
  });
  if (parsed === null) return 2;

  const rawMode = typeof parsed.values.mode === 'string' ? parsed.values.mode : (parsed.positionals[0] ?? 'feature');
  if (rawMode !== 'bugfix' && rawMode !== 'feature' && rawMode !== 'refactor') {
    console.error(formatCliUsageError('task init', `invalid mode "${rawMode}"; expected bugfix, feature, or refactor`));
    return 2;
  }
  const mode: TaskMode = rawMode;
  const rawPhase = typeof parsed.values.phase === 'string' ? parsed.values.phase.trim() : undefined;
  let phase: TaskPhase | undefined;
  if (rawPhase !== undefined) {
    if (rawPhase !== 'spec' && rawPhase !== 'code') {
      console.error(formatCliUsageError('task init', `invalid --phase "${rawPhase}"; expected spec or code`));
      return 2;
    }
    if (mode !== 'feature') {
      console.error(formatCliUsageError('task init', `"--phase ${rawPhase}" is only supported for feature tasks`));
      return 2;
    }
    phase = rawPhase;
  }
  const blindSpecReads = parsed.values['blind-spec-reads'] === true;
  if (blindSpecReads && phase !== 'spec') {
    console.error(formatCliUsageError('task init', '"--blind-spec-reads" requires "--phase spec"'));
    return 2;
  }

  const titlePositionalIdx = typeof parsed.values.mode === 'string' ? 0 : 1;
  const title =
    typeof parsed.values.title === 'string' ? parsed.values.title : (parsed.positionals[titlePositionalIdx] ?? `Task (${mode})`);

  if (parsed.positionals.length > titlePositionalIdx + 1) {
    console.error(formatCliUsageError('task init', `unexpected argument "${parsed.positionals[titlePositionalIdx + 1]}"`));
    return 2;
  }

  const requestedAreas = collectFlagItems(parsed.values.area);
  const allowSpecRaw = collectFlagItems(parsed.values['allow-spec']);
  const allowCodeRaw = collectFlagItems(parsed.values['allow-code']);
  const allowWeakenRaw = collectFlagItems(parsed.values['allow-weaken']);
  const scopeOverrides = parseScopeOverrides(allowSpecRaw, allowCodeRaw, allowWeakenRaw);
  if (!scopeOverrides.ok) {
    console.error(formatCliUsageError('task init', scopeOverrides.message));
    return 2;
  }

  const workspaceRoot = cfgRes.workspaceRoot;
  const taskArg = typeof parsed.values.task === 'string' ? parsed.values.task : undefined;
  const taskDiskPath = taskArg !== undefined ? resolve(cwd, taskArg) : resolve(workspaceRoot, '.canon/task.canon');
  if (existsSync(taskDiskPath) && parsed.values.force !== true) {
    console.error(`canon task init: "${taskDiskPath}" already exists (pass --force to overwrite).`);
    return 2;
  }

  const base = typeof parsed.values.base === 'string' ? parsed.values.base : detectDefaultBase(workspaceRoot);
  const { areas, exampleName } = discoverFirstAreaAndExample(workspaceRoot, cfgRes.config.project.specs_dir, requestedAreas);
  const primaryArea = areas[0] ?? 'core';
  const span = makeZeroReproSpan();

  const allowSpec: readonly AllowSpecItem[] =
    scopeOverrides.allowSpec ?? (mode === 'feature' ? [{ kind: 'add_kind', declKind: 'rule', area: primaryArea, span }] : []);
  const allowCode: readonly AllowCodeItem[] = scopeOverrides.allowCode ?? [
    ...(areas.length > 0
      ? areas.map((area): AllowCodeItem => ({ kind: 'owns', area, span }))
      : [{ kind: 'pattern' as const, pattern: 'src/', span }]),
    { kind: 'pattern', pattern: 'tests/', span },
  ];

  const contract: TaskContractFile = {
    version: { major: '1', minor: '0', span },
    mode,
    ...(phase !== undefined ? { phase } : {}),
    ...(blindSpecReads ? { blindSpecReads: true } : {}),
    title,
    base,
    scope: { allowSpecExplicit: mode === 'feature' || scopeOverrides.allowSpec !== undefined, allowSpec, allowCode },
    repro: mode === 'bugfix' ? [{ area: primaryArea, exampleName, target: { kind: 'spec' }, span }] : [],
    expectDiff: {
      mustModify: [],
      mustAdd: [],
      mustReuse: [],
      preserveLaws: true,
      preserveInvariants: true,
      preserveExamples: true,
      noWildcardAbsorptions: true,
      forbidReimplementation: true,
      allowWeaken: scopeOverrides.allowWeaken ?? [],
    },
    verify: { areas, concurrency: parsed.values.concurrency === true, draft: parsed.values.draft === true },
    comments: [],
    span,
  };

  const rendered = formatTaskContract(contract);
  const checkParsed = parseTaskContract(rendered, taskDiskPath);
  if (checkParsed.ast === null) {
    console.error(`canon task init: failed to build valid contract.`);
    return 2;
  }

  mkdirSync(dirname(taskDiskPath), { recursive: true });
  writeFileSync(taskDiskPath, rendered, 'utf8');
  const taskRel = toPosixPath(relative(workspaceRoot, taskDiskPath));
  console.log(`Created ${taskRel}`);
  const hasPostToolHook = ['.claude/settings.json', '.agents/hooks.json'].some(rel => {
    const p = resolve(workspaceRoot, rel);
    if (!existsSync(p)) return false;
    try {
      return readFileSync(p, 'utf8').includes('hook post-tool');
    } catch {
      return false;
    }
  });
  if (!hasPostToolHook) {
    console.log('Hint: run "canon hook install" to enable fast post-edit .canon hygiene feedback.');
  }
  return 0;
}
