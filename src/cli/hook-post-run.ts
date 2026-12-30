/**
 * Fast scoped `PostToolUse` `.canon` hygiene runner (`canon hook post-tool`).
 *
 * Designed for low-latency feedback right after agent Write/Edit tool calls:
 * - Header-only `filesByArea` indexing via `parseCanonAreaHeaderName`
 * - BFS-parses only the edited area, sibling `fragment area` files, and transitive `use`/`reads`/`imports_only` deps
 * - Runs static `checkProgram(..., { skipRuntimeChecks: true })` + `analyzeCanonSpecHygiene`
 * - Zero Z3, zero worker pool, zero target analysis/`tsc`, zero codegen freshness, zero secret scan
 * - Always fails open (exit `0`) on malformed stdin or internal errors
 */

import { existsSync, readFileSync } from 'node:fs';
import { basename, dirname, relative, resolve } from 'node:path';
import {
  analyzeCanonSpecHygiene,
  applyHygieneDenyList,
  applyHygieneRatchet,
  checkProgram,
  DEFAULT_CANON_CONFIG,
  parse,
  parseHygieneRatchetJson,
  parseTaskContract,
  toPosixPath,
  type CanonConfig,
  type CheckedFileInput,
  type Diagnostic,
  type SpecFile,
} from '../core/index.ts';
import {
  buildPostToolHostOutput,
  formatPostToolDiagnostics,
  parsePostToolPayload,
  resolvePostEditHygieneMode,
  type PostEditHygieneMode,
  type PostToolHostFormat,
} from '../core/hook-post.ts';
import { canonicalDiskPath, formatCliUsageError, hasHelpFlag, parseCliWithNodeUtil, subcommandUsage } from './args.ts';
import { loadWorkspaceDependencies, mergeLoadedWorkspaceDependencies } from './dependencies.ts';
import { discoverCanonFiles, resolveCliWorkspaceConfig } from './workspace.ts';
import { parseCanonAreaHeaderName } from './workspace-dispatch.ts';

function findAncestorCanonToml(startDir: string, stopDir: string): string | null {
  const canonStop = canonicalDiskPath(stopDir);
  let cur = canonicalDiskPath(startDir);
  for (;;) {
    const cand = resolve(cur, 'canon.toml');
    if (existsSync(cand)) return cand;
    if (cur === canonStop) return null;
    const parent = dirname(cur);
    if (parent === cur) return null;
    cur = parent;
  }
}

function resolveConfigForEditedPath(absPath: string, baseCwd: string, explicitConfig: string | undefined) {
  if (explicitConfig !== undefined) {
    return resolveCliWorkspaceConfig(['--config', explicitConfig], baseCwd);
  }
  const startDir = dirname(absPath);
  const direct = resolveCliWorkspaceConfig([], startDir);
  if (direct.ok && direct.hasConfigFile) return direct;
  const found = findAncestorCanonToml(startDir, baseCwd);
  if (found !== null) {
    return resolveCliWorkspaceConfig(['--config', found], dirname(found));
  }
  return direct;
}

function isTaskContractFile(absPath: string, content: string): boolean {
  const norm = toPosixPath(absPath).toLowerCase();
  const base = basename(norm);
  if (norm.endsWith('/.canon/task.canon') || base.endsWith('.task.canon')) return true;
  const trimmed = content
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(?:--|\/\/|#)[^\n]*/g, '')
    .trimStart();
  return /^canon\s+task\b/.test(trimmed);
}

function detectAutoDraftFromActiveTask(workspaceRoot: string): boolean {
  const envTask = process.env.CANON_TASK_FILE;
  const taskPath =
    envTask !== undefined && envTask.length > 0 ? resolve(workspaceRoot, envTask) : resolve(workspaceRoot, '.canon/task.canon');
  if (!existsSync(taskPath)) return false;
  try {
    const raw = readFileSync(taskPath, 'utf8');
    const parsed = parseTaskContract(raw, toPosixPath(relative(workspaceRoot, taskPath)));
    if (parsed.ast === null) return false;
    return parsed.ast.phase === 'spec' || parsed.ast.verify.draft === true;
  } catch {
    return false;
  }
}

function collectReferencedAreasFromAst(ast: SpecFile): readonly string[] {
  const refs = new Set<string>();
  for (const u of ast.uses) refs.add(u.area.name);
  for (const cl of ast.area.clauses) {
    if (cl.kind === 'reads' || cl.kind === 'imports_only') {
      for (const a of cl.areas) refs.add(a.name);
    }
  }
  return [...refs];
}

function loadRatchetIfPresent(workspaceRoot: string, config: CanonConfig) {
  const rel = config.hygiene.ratchet_file;
  if (rel === undefined) return null;
  const abs = resolve(workspaceRoot, rel);
  if (!existsSync(abs)) return null;
  try {
    return parseHygieneRatchetJson(readFileSync(abs, 'utf8'), rel);
  } catch {
    return null;
  }
}

interface PackageEditGroup {
  readonly workspaceRoot: string;
  readonly config: CanonConfig;
  readonly hasConfigFile: boolean;
  readonly editedAbsPaths: string[];
}

function evaluateSpecGroup(
  group: PackageEditGroup,
  cliMode: string | undefined,
  envMode: string | undefined,
): { readonly diags: readonly Diagnostic[]; readonly areaNames: readonly string[]; readonly mode: PostEditHygieneMode; readonly maxLines: number } | null {
  const { workspaceRoot, config, hasConfigFile, editedAbsPaths } = group;
  const mode = resolvePostEditHygieneMode(cliMode, envMode, config.hook.post_edit_hygiene) ?? 'warn';
  if (mode === 'off') return null;

  const maxLines = config.governance.max_hook_output_lines ?? 40;
  const discoveredRel = discoverCanonFiles(workspaceRoot, config.project.specs_dir);
  const specsRelSet = new Set<string>(discoveredRel.map(p => toPosixPath(p).replace(/^(?:\.\/)+/, '')));
  const editedRelSet = new Set<string>();
  const outsideSpecsRelSet = new Set<string>();
  for (const abs of editedAbsPaths) {
    const rel = toPosixPath(relative(workspaceRoot, abs)).replace(/^(?:\.\/)+/, '');
    editedRelSet.add(rel);
    if (!specsRelSet.has(rel)) outsideSpecsRelSet.add(rel);
  }

  // Header-only index over specs_dir only so outside fixture/scratch files never collide with specs_dir areas
  const filesByArea = new Map<string, string[]>();
  const areaByFile = new Map<string, string>();
  const rawContents = new Map<string, string>();

  for (const rel of specsRelSet) {
    const abs = resolve(workspaceRoot, rel);
    if (!existsSync(abs)) continue;
    let text: string;
    try {
      text = readFileSync(abs, 'utf8');
    } catch {
      continue;
    }
    rawContents.set(rel, text);
    const areaName = parseCanonAreaHeaderName(text);
    if (areaName !== undefined) {
      areaByFile.set(rel, areaName);
      const list = filesByArea.get(areaName) ?? [];
      list.push(rel);
      filesByArea.set(areaName, list);
    }
  }

  for (const rel of outsideSpecsRelSet) {
    const abs = resolve(workspaceRoot, rel);
    if (!existsSync(abs)) continue;
    try {
      rawContents.set(rel, readFileSync(abs, 'utf8'));
    } catch {
      continue;
    }
  }

  const editedAreas = new Set<string>();
  const headerlessEditedFiles: string[] = [];
  for (const rel of editedRelSet) {
    if (outsideSpecsRelSet.has(rel)) {
      if (rawContents.has(rel)) headerlessEditedFiles.push(rel);
      continue;
    }
    const a = areaByFile.get(rel);
    if (a !== undefined) editedAreas.add(a);
    else if (rawContents.has(rel)) headerlessEditedFiles.push(rel);
  }

  const parseDiagsByArea = new Map<string, Diagnostic[]>();
  const brokenEditedAreas = new Set<string>();
  const looseParseDiags: Diagnostic[] = [];
  const parsedByFile = new Map<string, { readonly ast: SpecFile; readonly rel: string }>();

  for (const rel of headerlessEditedFiles) {
    const p = parse(rawContents.get(rel)!, rel);
    looseParseDiags.push(...p.diagnostics.filter(d => d.severity === 'error'));
  }

  // BFS-parse only edited areas + sibling fragments + transitive local use/reads/imports_only deps
  const visitedAreas = new Set<string>();
  const queue: string[] = [...editedAreas];
  while (queue.length > 0) {
    const areaName = queue.shift()!;
    if (visitedAreas.has(areaName)) continue;
    visitedAreas.add(areaName);
    const areaFiles = filesByArea.get(areaName) ?? [];
    for (const rel of areaFiles) {
      const content = rawContents.get(rel);
      if (content === undefined) continue;
      const p = parse(content, rel);
      const errs = p.diagnostics.filter(d => d.severity === 'error');
      if (errs.length > 0) {
        const list = parseDiagsByArea.get(areaName) ?? [];
        list.push(...errs);
        parseDiagsByArea.set(areaName, list);
      }
      if (p.ast === null || (editedAreas.has(areaName) && errs.length > 0)) {
        if (editedAreas.has(areaName)) brokenEditedAreas.add(areaName);
        if (p.ast === null) continue;
      }
      parsedByFile.set(rel, { ast: p.ast, rel });
      for (const depArea of collectReferencedAreasFromAst(p.ast)) {
        if (!visitedAreas.has(depArea) && filesByArea.has(depArea)) {
          queue.push(depArea);
        }
      }
    }
  }

  const outDiags: Diagnostic[] = [...looseParseDiags];
  for (const areaName of brokenEditedAreas) {
    outDiags.push(...(parseDiagsByArea.get(areaName) ?? []));
  }

  const cleanEditedAreas = new Set<string>([...editedAreas].filter(a => !brokenEditedAreas.has(a)));
  if (cleanEditedAreas.size > 0) {
    for (const areaName of cleanEditedAreas) {
      const pErrs = parseDiagsByArea.get(areaName);
      if (pErrs !== undefined && pErrs.length > 0) outDiags.push(...pErrs);
    }
    const localInputs: CheckedFileInput[] = [];
    const contentsMap = new Map<string, string>();
    for (const [rel, item] of parsedByFile) {
      const owner = areaByFile.get(rel);
      if (owner !== undefined && brokenEditedAreas.has(owner)) continue;
      localInputs.push({ file: rel, ast: item.ast });
      const text = rawContents.get(rel);
      if (text !== undefined) contentsMap.set(rel, text);
    }

    const checkInputs: CheckedFileInput[] = [...localInputs];
    const depDiags: Diagnostic[] = [];
    const depRes =
      hasConfigFile && Object.keys(config.dependencies).length > 0
        ? loadWorkspaceDependencies(config, workspaceRoot)
        : undefined;
    mergeLoadedWorkspaceDependencies(depRes, checkInputs, contentsMap, depDiags);

    const draft = detectAutoDraftFromActiveTask(workspaceRoot);
    const checked = checkProgram(checkInputs, {
      draft,
      skipRuntimeChecks: true,
      manifestCodec: config.codec,
      targetId: config.project.target,
      onlyAreas: cleanEditedAreas,
      ...(depRes !== undefined && depRes.ok ? { originByFile: depRes.originByFile } : {}),
    });

    const hygieneDiags = analyzeCanonSpecHygiene(checked.program, config, contentsMap);
    const scoped: Diagnostic[] = [];
    for (const d of [...checked.diagnostics, ...hygieneDiags]) {
      const normFile = toPosixPath(d.file).replace(/^(?:\.\/)+/, '');
      const inEditedArea = d.area !== undefined && cleanEditedAreas.has(d.area);
      const inEditedFile = editedRelSet.has(normFile);
      const fileArea = areaByFile.get(normFile);
      const inEditedSibling = fileArea !== undefined && cleanEditedAreas.has(fileArea);
      if (inEditedArea || inEditedFile || inEditedSibling) {
        scoped.push(d);
      }
    }

    const afterDeny = applyHygieneDenyList(scoped, config.hygiene.deny);
    const baseline = loadRatchetIfPresent(workspaceRoot, config);
    const finalDiags = baseline !== null ? applyHygieneRatchet(afterDeny, baseline).diagnostics : afterDeny;
    outDiags.push(...finalDiags);
  }

  return {
    diags: outDiags,
    areaNames: [...editedAreas],
    mode,
    maxLines,
  };
}

/** Runs `canon hook post-tool` for fast per-edit `.canon` static + hygiene checks. */
export function runHookPostTool(rest: readonly string[]): number {
  if (hasHelpFlag(rest)) {
    console.log(subcommandUsage('hook post-tool'));
    return 0;
  }

  const parsedArgs = parseCliWithNodeUtil('hook post-tool', rest, {
    config: { type: 'string' },
    format: { type: 'string' },
    mode: { type: 'string' },
  });
  if (parsedArgs === null) return 2;
  if (parsedArgs.positionals.length > 0) {
    console.error(formatCliUsageError('hook post-tool', `unexpected argument "${parsedArgs.positionals[0]}"`));
    return 2;
  }

  const formatFlag = typeof parsedArgs.values.format === 'string' ? parsedArgs.values.format : undefined;
  if (formatFlag !== undefined && formatFlag !== 'claude' && formatFlag !== 'antigravity' && formatFlag !== 'agent-plugin') {
    console.error(formatCliUsageError('hook post-tool', `invalid --format "${formatFlag}"; expected "claude", "antigravity", or "agent-plugin"`));
    return 2;
  }
  const modeFlag = typeof parsedArgs.values.mode === 'string' ? parsedArgs.values.mode : undefined;
  if (modeFlag !== undefined && modeFlag !== 'off' && modeFlag !== 'warn' && modeFlag !== 'block') {
    console.error(formatCliUsageError('hook post-tool', `invalid --mode "${modeFlag}"; expected "off", "warn", or "block"`));
    return 2;
  }
  const explicitConfig = typeof parsedArgs.values.config === 'string' ? parsedArgs.values.config : undefined;

  const emitClean = (hostFormat?: PostToolHostFormat): number => {
    if (hostFormat === 'antigravity' || hostFormat === 'agent-plugin') console.log('{}');
    return 0;
  };

  try {
    const rawStdin = readFileSync(0, 'utf8');
    const payload = parsePostToolPayload(rawStdin, formatFlag);
    if (!payload.ok) return emitClean(formatFlag);
    if (payload.skip) return emitClean(payload.hostFormat);

    const baseCwd = payload.cwd ?? process.cwd();
    const envMode = process.env.CANON_HOOK_POST_EDIT_MODE;
    const allDiags: Diagnostic[] = [];
    const areaLabels = new Set<string>();
    const groupsByRoot = new Map<string, PackageEditGroup>();
    let effectiveMode: PostEditHygieneMode = resolvePostEditHygieneMode(modeFlag, envMode, undefined) ?? 'warn';
    let maxLines = 40;

    for (const rawPath of payload.canonPaths) {
      const absPath = canonicalDiskPath(rawPath, baseCwd);
      if (!existsSync(absPath)) continue;
      let content: string;
      try {
        content = readFileSync(absPath, 'utf8');
      } catch {
        continue;
      }

      if (isTaskContractFile(absPath, content)) {
        const cfgRes = resolveConfigForEditedPath(absPath, baseCwd, explicitConfig);
        const root = cfgRes.ok ? cfgRes.workspaceRoot : baseCwd;
        const cfg = cfgRes.ok ? cfgRes.config : DEFAULT_CANON_CONFIG;
        const taskMode = resolvePostEditHygieneMode(modeFlag, envMode, cfg.hook.post_edit_hygiene) ?? 'warn';
        if (taskMode === 'off') continue;
        effectiveMode = taskMode;
        maxLines = cfg.governance.max_hook_output_lines ?? 40;
        const rel = toPosixPath(relative(root, absPath)).replace(/^(?:\.\/)+/, '');
        const parsedTask = parseTaskContract(content, rel);
        const errs = parsedTask.diagnostics.filter(d => d.severity === 'error');
        if (errs.length > 0) {
          allDiags.push(...errs);
          areaLabels.add('task');
        }
        continue;
      }

      const cfgRes = resolveConfigForEditedPath(absPath, baseCwd, explicitConfig);
      const root = cfgRes.ok ? cfgRes.workspaceRoot : dirname(absPath);
      const cfg = cfgRes.ok ? cfgRes.config : DEFAULT_CANON_CONFIG;
      let group = groupsByRoot.get(root);
      if (group === undefined) {
        group = { workspaceRoot: root, config: cfg, hasConfigFile: cfgRes.ok && cfgRes.hasConfigFile, editedAbsPaths: [] };
        groupsByRoot.set(root, group);
      }
      group.editedAbsPaths.push(absPath);
    }

    for (const group of groupsByRoot.values()) {
      const res = evaluateSpecGroup(group, modeFlag, envMode);
      if (res === null) continue;
      allDiags.push(...res.diags);
      for (const a of res.areaNames) areaLabels.add(a);
      if (res.mode === 'block') effectiveMode = 'block';
      maxLines = res.maxLines;
    }

    const label = areaLabels.size > 0 ? [...areaLabels].sort().join(', ') : 'spec';
    const formatted = formatPostToolDiagnostics(allDiags, label, maxLines);
    const out = buildPostToolHostOutput({
      hostFormat: payload.hostFormat,
      mode: effectiveMode,
      formattedText: formatted?.text ?? null,
      hasErrors: (formatted?.errorCount ?? 0) > 0,
      ...(payload.originalResult !== undefined ? { originalResult: payload.originalResult } : {}),
    });
    if (out.stdout !== undefined) console.log(out.stdout);
    return out.exitCode;
  } catch {
    return emitClean(formatFlag);
  }
}
