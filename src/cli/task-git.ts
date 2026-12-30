import { existsSync, mkdirSync, readFileSync, realpathSync, statSync, symlinkSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import {
  buildCanonicalTraceFromExample,
  clauseMatchesTarget,
  makeDiagnostic,
  replayCanonicalTrace,
  resolveWorkspaceTargets,
  type CanonConfig,
  type ChangedSourceFile,
  type Diagnostic,
  type ProgramEnv,
  type SourceFileInput,
  type TaskContractFile,
} from '../core/index.ts';
import { toPosixPath } from '../core/paths.ts';
import {
  discoverCanonFiles,
  isJsTargetId,
  isPythonTargetId,
  isRustTargetId,
  parseGitNameStatusZ,
  readChangedTargetFiles,
  readGitCanonConfig,
  readGitCanonSpecs,
  resolveGitTopLevel,
  runGit,
} from './workspace.ts';

export interface TaskGitSnapshot {
  readonly repoRoot: string;
  readonly baseSha: string;
  readonly shortSha: string;
  readonly changedPaths: readonly string[];
  readonly baseConfig: CanonConfig;
  readonly resolveRealPath?: (rawPath: string) => string;
  readonly baseSpecs: readonly SourceFileInput[];
  readonly headSpecs: readonly SourceFileInput[];
  readonly changedTargetFiles: readonly ChangedSourceFile[];
}

export function makeRealPathResolver(workspaceRoot: string): (rawPath: string) => string {
  let realWs = resolve(workspaceRoot);
  try {
    realWs = realpathSync(realWs);
  } catch {
    // keep resolved workspaceRoot
  }
  const rootPosix = toPosixPath(realWs).replace(/\/+$/, '');
  return (rawPath: string): string => {
    const posix = toPosixPath(rawPath);
    const abs = resolve(realWs, posix);
    // Walk up to the nearest existing ancestor so nonexistent files under symlinked dirs resolve physically.
    let probe = abs;
    while (!existsSync(probe)) {
      const parent = dirname(probe);
      if (parent === probe) return posix;
      probe = parent;
    }
    try {
      const resolvedBase = realpathSync(probe);
      const relTail = relative(probe, abs);
      const full = relTail.length > 0 ? join(resolvedBase, relTail) : resolvedBase;
      const fullPosix = toPosixPath(full);
      if (fullPosix === rootPosix) return '.';
      return fullPosix.startsWith(`${rootPosix}/`) ? fullPosix.slice(rootPosix.length + 1) : fullPosix;
    } catch {
      return posix;
    }
  };
}

function repoRelToWorkspaceRel(workspaceRoot: string, repoRoot: string, repoRel: string): string {
  let realWs = resolve(workspaceRoot);
  try {
    realWs = realpathSync(realWs);
  } catch {
    // keep resolved workspaceRoot
  }
  const abs = join(repoRoot, repoRel);
  return toPosixPath(relative(realWs, abs));
}

function isIgnoredGeneratedOrCachePath(relPath: string, genDir: string): boolean {
  const clean = toPosixPath(relPath);
  const genClean = toPosixPath(genDir).replace(/\/+$/, '');
  if (genClean !== '' && genClean !== '.' && (clean === genClean || clean.startsWith(`${genClean}/`))) {
    return true;
  }
  if (clean === '.canon/cache' || clean.startsWith('.canon/cache/')) return true;
  if (clean === '.canon/locks' || clean.startsWith('.canon/locks/')) return true;
  return false;
}

/** Collects git base SHA, changed working-tree paths (tracked + untracked), and base/HEAD spec snapshots. */
export function collectTaskGitSnapshot(
  workspaceRoot: string,
  baseRef: string,
  config: CanonConfig,
): { readonly ok: true; readonly snapshot: TaskGitSnapshot } | { readonly ok: false; readonly error: string } {
  const repoRoot = resolveGitTopLevel(workspaceRoot);
  if (repoRoot === null) {
    return { ok: false, error: `Not a git repository ("${workspaceRoot}").` };
  }
  const rev = runGit(repoRoot, ['rev-parse', '--verify', '--quiet', `${baseRef}^{commit}`]);
  if (!rev.ok) {
    return { ok: false, error: `Unknown git ref "${baseRef}".` };
  }
  const baseSha = rev.stdout.trim();
  const shortSha = baseSha.slice(0, 7);

  const diffRes = runGit(repoRoot, ['diff', '--name-status', '-M', '-z', baseSha]);
  const cachedRes = runGit(repoRoot, ['diff', '--name-status', '-M', '-z', '--cached', baseSha]);
  const untrackedRes = runGit(repoRoot, ['ls-files', '--others', '--exclude-standard', '-z']);
  const relSet = new Set<string>();
  const addRepoRel = (repoRel: string): void => {
    if (repoRel.length === 0) return;
    const wsRel = repoRelToWorkspaceRel(workspaceRoot, repoRoot, repoRel);
    if (wsRel.startsWith('..')) return;
    if (isIgnoredGeneratedOrCachePath(wsRel, config.project.gen_dir)) return;
    relSet.add(wsRel);
  };
  for (const ch of [...parseGitNameStatusZ(diffRes.stdout), ...parseGitNameStatusZ(cachedRes.stdout)]) {
    addRepoRel(ch.repoRel);
    if (ch.status.startsWith('R') && ch.oldRepoRel !== undefined) {
      addRepoRel(ch.oldRepoRel);
    }
  }
  for (const repoRel of untrackedRes.stdout.split('\0')) {
    addRepoRel(repoRel);
  }

  const baseCfgRes = readGitCanonConfig(workspaceRoot, baseSha, config);
  if (!baseCfgRes.ok) {
    return { ok: false, error: `Failed to read baseline manifest at "${baseSha}": ${baseCfgRes.error}` };
  }
  const baseConfig: CanonConfig = baseCfgRes.missing === true ? { ...baseCfgRes.config, code_areas: {} } : baseCfgRes.config;
  const baseSpecsDir = baseConfig.project.specs_dir;
  const baseSpecsRes = readGitCanonSpecs(workspaceRoot, baseSha, baseSpecsDir);
  if (!baseSpecsRes.ok) {
    return { ok: false, error: `Failed to read baseline specs at "${baseSha}": ${baseSpecsRes.error}` };
  }
  const baseSpecs = baseSpecsRes.files;
  const headPaths = discoverCanonFiles(workspaceRoot, config.project.specs_dir);
  const headSpecs: SourceFileInput[] = [];
  for (const p of headPaths) {
    const abs = resolve(workspaceRoot, p);
    if (existsSync(abs) && statSync(abs).isFile()) {
      headSpecs.push({ path: p, content: readFileSync(abs, 'utf8') });
    }
  }
  const changedByPath = new Map<string, ChangedSourceFile>();
  for (const targetId of resolveWorkspaceTargets(config)) {
    const changedRes = readChangedTargetFiles(workspaceRoot, baseSha, config.project.gen_dir, targetId);
    if (!changedRes.ok) {
      return { ok: false, error: `Failed to read baseline source files at "${baseSha}": ${changedRes.error}` };
    }
    for (const f of changedRes.files) changedByPath.set(f.path, f);
  }
  const changedTargetFiles = [...changedByPath.values()];

  return {
    ok: true,
    snapshot: {
      repoRoot,
      baseSha,
      shortSha,
      changedPaths: [...relSet].sort(),
      baseConfig,
      resolveRealPath: makeRealPathResolver(workspaceRoot),
      baseSpecs,
      headSpecs,
      changedTargetFiles,
    },
  };
}

/** Creates or reuses a cached detached worktree at `<workspaceRoot>/.canon/cache/worktrees/<sha>`. */
export function ensureCachedBaseWorktree(
  workspaceRoot: string,
  repoRoot: string,
  baseSha: string,
):
  { readonly ok: true; readonly worktreeDir: string; readonly baseWorkspaceRoot: string } | { readonly ok: false; readonly error: string } {
  const worktreeDir = resolve(workspaceRoot, '.canon/cache/worktrees', baseSha);
  if (!existsSync(join(worktreeDir, '.git'))) {
    mkdirSync(dirname(worktreeDir), { recursive: true });
    let addRes = runGit(repoRoot, ['worktree', 'add', '--detach', worktreeDir, baseSha]);
    if (!addRes.ok) {
      runGit(repoRoot, ['worktree', 'prune']);
      addRes = runGit(repoRoot, ['worktree', 'add', '--detach', '--force', worktreeDir, baseSha]);
    }
    if (!addRes.ok) {
      return { ok: false, error: `Failed to create cached base worktree at "${worktreeDir}": ${addRes.stderr}` };
    }
  }
  const relWs = relative(repoRoot, workspaceRoot);
  const baseWorkspaceRoot = relWs === '' || relWs === '.' ? worktreeDir : resolve(worktreeDir, relWs);
  const linkNm = (srcDir: string, dstDir: string): void => {
    const srcNm = resolve(srcDir, 'node_modules');
    const dstNm = join(dstDir, 'node_modules');
    if (existsSync(srcNm) && existsSync(dstDir) && !existsSync(dstNm)) {
      try {
        symlinkSync(srcNm, dstNm, 'dir');
      } catch {
        // Ignore concurrent symlink race
      }
    }
  };
  linkNm(repoRoot, worktreeDir);
  if (baseWorkspaceRoot !== worktreeDir) {
    linkNm(workspaceRoot, baseWorkspaceRoot);
  }
  return { ok: true, worktreeDir, baseWorkspaceRoot };
}

/** Verifies `repro { example ... on adapter("<id>") }` against HEAD and cached `base` worktree. */
export async function verifyAdapterReproEntries(params: {
  readonly contract: TaskContractFile;
  readonly headProgram: ProgramEnv;
  readonly baseProgram: ProgramEnv;
  readonly baseDiagnostics?: readonly Diagnostic[];
  readonly config: CanonConfig;
  readonly workspaceRoot: string;
  readonly repoRoot: string;
  readonly baseSha: string;
  readonly taskFile: string;
  readonly draft?: boolean;
}): Promise<readonly Diagnostic[]> {
  const { contract, headProgram, baseProgram, baseDiagnostics, config, workspaceRoot, repoRoot, baseSha, taskFile, draft } = params;
  const adapterEntries = contract.repro.filter(r => r.target.kind === 'adapter');
  if (adapterEntries.length === 0) return [];
  const wsTargets = resolveWorkspaceTargets(config);
  const wsHasPy = wsTargets.some(t => isPythonTargetId(t));
  const wsHasRs = wsTargets.some(t => isRustTargetId(t));
  const wsHasJs = wsTargets.some(t => isJsTargetId(t));
  const wsHasTs = wsTargets.some(t => !isPythonTargetId(t) && !isRustTargetId(t) && !isJsTargetId(t));
  const hasBoundAdapter = (areaName: string, id: string, tgt: string) =>
    headProgram.areas
      .get(areaName)
      ?.header.clauses.some(c => c.kind === 'binds_adapter' && c.name.name === id && clauseMatchesTarget(c.forTarget?.name, tgt)) === true;
  const diags: Diagnostic[] = [];
  const pyEntries = [];
  const rsEntries = [];
  const tsEntries: { readonly entry: (typeof adapterEntries)[number]; readonly activeTarget: 'typescript' | 'javascript' }[] = [];
  for (const entry of adapterEntries) {
    if (entry.target.kind !== 'adapter' || entry.kind === 'law') continue;
    const headArea = headProgram.areas.get(entry.area);
    const exAst = headArea?.spec.decls.find(d => d.kind === 'ExampleDecl' && d.name.value === entry.exampleName);
    const id = entry.target.adapterId;
    const forPy = wsHasPy && hasBoundAdapter(entry.area, id, 'python');
    const forRs = wsHasRs && hasBoundAdapter(entry.area, id, 'rust');
    const matchTs = wsHasTs && hasBoundAdapter(entry.area, id, 'typescript');
    const matchJs = wsHasJs && hasBoundAdapter(entry.area, id, 'javascript');
    const forTs = matchTs || matchJs;
    if (headArea === undefined || exAst === undefined) {
      diags.push(
        makeDiagnostic('E703', taskFile, entry.span, `Repro example ${entry.area}::"${entry.exampleName}" not found in HEAD.`, {
          area: entry.area,
        }),
      );
    } else if (!forPy && !forRs && !forTs) {
      diags.push(
        makeDiagnostic('E708', headArea.file, exAst.span, `HEAD adapter "${id}" not bound in area "${entry.area}".`, { area: entry.area }),
      );
    } else {
      if (forPy) pyEntries.push(entry);
      if (forRs) rsEntries.push(entry);
      if (matchTs) tsEntries.push({ entry, activeTarget: 'typescript' });
      if (matchJs) tsEntries.push({ entry, activeTarget: 'javascript' });
    }
  }
  if (pyEntries.length > 0) {
    const { verifyPythonReproEntries } = await import('./task-repro-python.ts');
    diags.push(...(await verifyPythonReproEntries({ ...params, mode: 'adapter', onlyEntries: pyEntries })));
  }
  if (rsEntries.length > 0) {
    const { verifyRustReproEntries } = await import('./task-repro-rust.ts');
    diags.push(...(await verifyRustReproEntries({ ...params, mode: 'adapter', onlyEntries: rsEntries })));
  }
  if (tsEntries.length === 0) return diags;

  const { loadAreaBoundAdapters, resolveTsTargetConfig, writeAndLoadAreaOracle } = await import('../targets/ts/index.ts');
  const tsConfigPath = resolveTsTargetConfig(config).tsconfig;
  const outGenDir = resolve(workspaceRoot, config.project.gen_dir);

  for (const { entry, activeTarget } of tsEntries) {
    if (entry.target.kind !== 'adapter' || entry.kind === 'law') continue;
    const adapterId = entry.target.adapterId;
    const headArea = headProgram.areas.get(entry.area)!;
    const exAst = headArea.spec.decls.find(d => d.kind === 'ExampleDecl' && d.name.value === entry.exampleName)!;

    const lowerMod = await import('../core/ir/lower.ts');
    const headIrArea = lowerMod.getOrLowerArea(headArea, headProgram);
    const headIrEx = headIrArea.examples.find(e => e.name === entry.exampleName);
    if (headIrEx === undefined) {
      diags.push(
        makeDiagnostic('E708', headArea.file, exAst.span, `Failed to lower repro example "${entry.exampleName}".`, { area: entry.area }),
      );
      continue;
    }

    const built = buildCanonicalTraceFromExample(headIrEx, headArea, headProgram, { draft });
    if (!built.ok) {
      diags.push(
        makeDiagnostic('E708', headArea.file, exAst.span, `Adapter repro example fails on HEAD: ${built.message}`, { area: entry.area }),
      );
      continue;
    }

    const { oracle } = await writeAndLoadAreaOracle(headArea, headProgram, outGenDir, workspaceRoot, tsConfigPath);
    const headAdapters = await loadAreaBoundAdapters(headArea, workspaceRoot, tsConfigPath, [adapterId], undefined, {
      config,
      program: headProgram,
    });
    if (headAdapters.diagnostics.length > 0 || headAdapters.adapters.length === 0) {
      const msg = headAdapters.diagnostics.map(d => d.message).join('; ') || `Adapter "${adapterId}" not found.`;
      diags.push(
        makeDiagnostic('E708', headArea.file, exAst.span, `HEAD adapter "${adapterId}" failed to load: ${msg}`, { area: entry.area }),
      );
      continue;
    }

    try {
      const headReplay = await replayCanonicalTrace({
        trace: built.trace,
        filePath: entry.exampleName,
        area: headArea,
        oracle,
        adapter: headAdapters.adapters[0]!.adapter,
      });
      if (headReplay.diagnostics.some(d => d.severity === 'error')) {
        diags.push(
          makeDiagnostic(
            'E708',
            headArea.file,
            exAst.span,
            `Adapter "${adapterId}" fails repro "${entry.exampleName}" on HEAD: ${headReplay.diagnostics.map(d => d.message).join('; ')}`,
            { area: entry.area },
          ),
        );
        continue;
      }
    } catch (err) {
      diags.push(
        makeDiagnostic(
          'E708',
          headArea.file,
          exAst.span,
          `Adapter "${adapterId}" threw on HEAD repro "${entry.exampleName}": ${err instanceof Error ? err.message : String(err)}`,
          { area: entry.area },
        ),
      );
      continue;
    }

    // Run against base in cached detached worktree
    const wt = ensureCachedBaseWorktree(workspaceRoot, repoRoot, baseSha);
    if (!wt.ok) {
      diags.push(makeDiagnostic('E703', taskFile, entry.span, wt.error, { area: entry.area }));
      continue;
    }

    const baseArea = baseProgram.areas.get(entry.area);
    if (baseArea === undefined) {
      const baseErrs = (baseDiagnostics ?? []).filter(d => d.severity === 'error' && !d.code.startsWith('E4'));
      if (baseErrs.length > 0) {
        diags.push(
          makeDiagnostic(
            'E703',
            taskFile,
            entry.span,
            `Baseline spec error at "${baseSha.slice(0, 7)}" prevents evaluating repro ${entry.area}::"${entry.exampleName}": ${baseErrs.map(d => d.message).join('; ')}`,
            { area: entry.area },
          ),
        );
      }
      continue;
    }
    if (
      !baseArea.header.clauses.some(
        c => c.kind === 'binds_adapter' && c.name.name === adapterId && clauseMatchesTarget(c.forTarget?.name, activeTarget),
      )
    ) {
      continue;
    }
    const baseAdapters = await loadAreaBoundAdapters(
      baseArea,
      wt.baseWorkspaceRoot,
      tsConfigPath,
      [adapterId],
      undefined,
      { config, program: baseProgram },
      activeTarget,
    );
    if (baseAdapters.diagnostics.length > 0 || baseAdapters.adapters.length === 0) {
      const msg = baseAdapters.diagnostics.map(d => d.message).join('; ') || `Adapter "${adapterId}" not found.`;
      diags.push(
        makeDiagnostic(
          'E703',
          taskFile,
          entry.span,
          `Baseline adapter "${adapterId}" failed to load at base (${baseSha.slice(0, 7)}) for repro ${entry.area}::"${entry.exampleName}": ${msg}`,
          { area: entry.area },
        ),
      );
      continue;
    }

    let basePassed: boolean;
    try {
      const baseReplay = await replayCanonicalTrace({
        trace: built.trace,
        filePath: entry.exampleName,
        area: headArea,
        oracle,
        adapter: baseAdapters.adapters[0]!.adapter,
      });
      basePassed = !baseReplay.diagnostics.some(d => d.severity === 'error');
    } catch (err) {
      diags.push(
        makeDiagnostic(
          'E703',
          taskFile,
          entry.span,
          `Baseline adapter "${adapterId}" crashed at base (${baseSha.slice(0, 7)}) for repro "${entry.exampleName}": ${err instanceof Error ? err.message : String(err)}`,
          { area: entry.area },
        ),
      );
      continue;
    }

    if (basePassed) {
      diags.push(
        makeDiagnostic(
          'E707',
          taskFile,
          entry.span,
          `Repro example ${entry.area}::"${entry.exampleName}" already passes on base adapter "${adapterId}" (${baseSha.slice(0, 7)}).`,
          { area: entry.area },
        ),
      );
    }
  }

  return diags;
}
