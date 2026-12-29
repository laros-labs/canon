/**
 * Isolated TypeScript mutation testing runner.
 *
 * Stages a temporary copy of the workspace (never modifying user files on disk),
 * preserves symlinks, rewrites relative `tsconfig.json` `extends` escaping the
 * workspace root, applies one AST mutant at a time with guaranteed restore in
 * `finally`, and classifies worker outcomes via Core's spec-backed classifier.
 */

import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { CanonConfig } from '../../core/config.ts';
import {
  applyMutationSiteToSource,
  buildMutationReport,
  classifyTsMutantWorkerOutcome,
  selectMutationSites,
  summarizeMutationResults,
  type AreaMutationSummary,
  type MutantExecutionResult,
  type MutantOutcome,
  type MutationReport,
  type MutationSite,
} from '../../core/mutation-plan.ts';
import { matchesFolderPrefix, toPosixPath } from '../../core/paths.ts';
import type { WitnessFileInput } from '../../core/runtime/witness-replay.ts';
import { resolveTsTargetConfig } from './config.ts';
import { extractTsMutationSites } from './mutation-engine.ts';
import { executeTsAreasInSubprocess } from './ts-exec.ts';

const SKIP_STAGE_DIRS = new Set(['node_modules', '.git', '.canon', '.venv', 'venv', '__pycache__', 'target', 'dist']);

function findNearestNodeModules(startDir: string): string | null {
  let cur = resolve(startDir);
  while (true) {
    const candidate = join(cur, 'node_modules');
    if (existsSync(candidate)) return candidate;
    const parent = dirname(cur);
    if (parent === cur) return null;
    cur = parent;
  }
}

function isInsideRoot(absPath: string, rootPrefix: string): boolean {
  return absPath === rootPrefix || absPath.startsWith(rootPrefix + sep);
}

function copyWorkspaceIntoStage(workspaceRoot: string, stageDir: string, genDir: string): void {
  const walk = (srcDir: string, dstDir: string): void => {
    let entries;
    try {
      entries = readdirSync(srcDir, { withFileTypes: true });
    } catch {
      return;
    }
    mkdirSync(dstDir, { recursive: true });
    for (const ent of entries) {
      const srcPath = join(srcDir, ent.name);
      const dstPath = join(dstDir, ent.name);
      if (ent.isSymbolicLink()) {
        try {
          const linkTarget = readlinkSync(srcPath);
          const absTarget = isAbsolute(linkTarget) ? linkTarget : resolve(dirname(srcPath), linkTarget);
          symlinkSync(absTarget, dstPath);
        } catch {
          // Skip broken symlinks.
        }
        continue;
      }
      if (ent.isDirectory()) {
        if (SKIP_STAGE_DIRS.has(ent.name)) continue;
        const relDir = toPosixPath(relative(workspaceRoot, srcPath));
        if (genDir.length > 0 && matchesFolderPrefix(relDir, genDir)) continue;
        walk(srcPath, dstPath);
        continue;
      }
      if (ent.isFile()) {
        cpSync(srcPath, dstPath);
      }
    }
  };
  walk(workspaceRoot, stageDir);
}

function rewriteStagedTsConfigExtends(workspaceRoot: string, stageDir: string, config: CanonConfig): void {
  const rootPrefix = resolve(workspaceRoot);
  const rawTsconfig = resolveTsTargetConfig(config).tsconfig;
  const tsconfigList = Array.isArray(rawTsconfig) ? rawTsconfig : [rawTsconfig];
  for (const relCfg of tsconfigList) {
    const origCfgPath = resolve(rootPrefix, relCfg);
    const stageCfgPath = join(stageDir, relCfg);
    if (!existsSync(origCfgPath) || !existsSync(stageCfgPath)) continue;
    try {
      const parsed = JSON.parse(readFileSync(stageCfgPath, 'utf8')) as { extends?: unknown };
      if (typeof parsed.extends !== 'string' || !parsed.extends.startsWith('.')) continue;
      const targetAbs = resolve(dirname(origCfgPath), parsed.extends);
      if (!isInsideRoot(targetAbs, rootPrefix) && existsSync(targetAbs)) {
        parsed.extends = targetAbs;
        writeFileSync(stageCfgPath, JSON.stringify(parsed, null, 2), 'utf8');
      }
    } catch {
      // Leave JSONC or unparseable tsconfig untouched.
    }
  }
}

function rewriteSpecFilesForStage(
  specFiles: readonly { readonly file: string; readonly content: string }[],
  workspaceRoot: string,
  stageDir: string,
): readonly { readonly file: string; readonly content: string }[] {
  const rootPrefix = resolve(workspaceRoot);
  return specFiles.map(sf => {
    const abs = resolve(sf.file);
    if (isInsideRoot(abs, rootPrefix)) {
      return { file: join(stageDir, relative(rootPrefix, abs)), content: sf.content };
    }
    return sf;
  });
}

function rewriteWitnessesForStage(
  witnesses: readonly WitnessFileInput[],
  workspaceRoot: string,
  stageDir: string,
): readonly WitnessFileInput[] {
  const rootPrefix = resolve(workspaceRoot);
  return witnesses.map(w => {
    const abs = resolve(w.path);
    if (isInsideRoot(abs, rootPrefix)) {
      return { ...w, path: join(stageDir, relative(rootPrefix, abs)) };
    }
    return w;
  });
}

export interface RunTsMutationParams {
  readonly specFiles: readonly { readonly file: string; readonly content: string }[];
  readonly ownedFilesByArea: ReadonlyMap<string, readonly { readonly relPath: string; readonly source: string }[]>;
  readonly activeAreas: readonly string[];
  readonly config: CanonConfig;
  readonly workspaceRoot: string;
  readonly selectedAdapters: readonly string[];
  readonly maxMutants: number;
  readonly timeoutMs: number;
  readonly minScorePct?: number;
  readonly cliRuns?: number;
  readonly cliSeed?: number;
  readonly draft?: boolean;
  readonly concurrency?: boolean;
  readonly coverageGuided?: boolean;
  readonly fuzzCorpusMax?: number;
  readonly strictImportsOnly?: boolean;
  readonly witnesses: readonly WitnessFileInput[];
  readonly emitBindsBarrel?: (outGenDir: string, rootDir: string) => void;
  readonly onProgress?: (area: string, index: number, total: number, site: MutationSite, outcome: MutantOutcome) => void;
}

export interface RunTsMutationResult {
  readonly report: MutationReport;
  readonly infraError?: string;
}

/** Runs isolated AST mutation testing for one or more active TypeScript areas. */
export async function runTsAreaMutationTesting(params: RunTsMutationParams): Promise<RunTsMutationResult> {
  const {
    specFiles,
    ownedFilesByArea,
    activeAreas,
    config,
    workspaceRoot,
    selectedAdapters,
    maxMutants,
    timeoutMs,
    minScorePct,
    cliRuns,
    cliSeed,
    draft,
    concurrency,
    coverageGuided,
    fuzzCorpusMax,
    strictImportsOnly,
    witnesses,
    emitBindsBarrel,
    onProgress,
  } = params;

  const seed = cliSeed ?? config.verification.fc_seed ?? 42;
  const stageDir = mkdtempSync(join(tmpdir(), 'canon-mut-'));
  const stageOutGenDir = join(stageDir, '.canon', 'gen');

  try {
    copyWorkspaceIntoStage(workspaceRoot, stageDir, config.project.gen_dir);
    rewriteStagedTsConfigExtends(workspaceRoot, stageDir, config);
    const nodeModules = findNearestNodeModules(workspaceRoot);
    if (nodeModules !== null) {
      const targetLink = join(stageDir, 'node_modules');
      if (!existsSync(targetLink)) {
        symlinkSync(nodeModules, targetLink, 'dir');
      }
    }
    mkdirSync(stageOutGenDir, { recursive: true });
    emitBindsBarrel?.(stageOutGenDir, stageDir);

    const stagedSpecs = rewriteSpecFilesForStage(specFiles, workspaceRoot, stageDir);
    const stagedWitnesses = rewriteWitnessesForStage(witnesses, workspaceRoot, stageDir);
    const areaSummaries: AreaMutationSummary[] = [];

    for (const areaName of activeAreas) {
      const files = ownedFilesByArea.get(areaName) ?? [];
      const candidates: MutationSite[] = [];
      for (const f of files) {
        candidates.push(...extractTsMutationSites({ file: f.relPath, area: areaName, source: f.source }));
      }
      const selected = selectMutationSites(candidates, maxMutants, seed);
      const results: MutantExecutionResult[] = [];

      for (let i = 0; i < selected.length; i++) {
        const site = selected[i]!;
        const targetPath = join(stageDir, site.file);
        const origSource = readFileSync(targetPath, 'utf8');
        const patchedSource = applyMutationSiteToSource(origSource, site);
        const t0 = Date.now();
        let outcome: MutantOutcome;
        let detail: string | undefined;

        try {
          writeFileSync(targetPath, patchedSource, 'utf8');
          const subRes = executeTsAreasInSubprocess({
            specFiles: stagedSpecs,
            config,
            workspaceRoot: stageDir,
            outGenDir: stageOutGenDir,
            activeAreaNames: [areaName],
            selectedAdapters,
            ...(cliRuns !== undefined ? { cliRuns } : {}),
            ...(cliSeed !== undefined ? { cliSeed } : {}),
            ...(draft ? { draft: true } : {}),
            ...(concurrency ? { concurrency: true } : {}),
            ...(coverageGuided ? { coverageGuided: true } : {}),
            ...(fuzzCorpusMax !== undefined ? { fuzzCorpusMax } : {}),
            ...(strictImportsOnly ? { strictImportsOnly: true } : {}),
            disableWitnessCache: true,
            failFast: true,
            timeoutMs,
            witnesses: stagedWitnesses,
          });
          const cls = classifyTsMutantWorkerOutcome(subRes);
          if (cls.action === 'mut_act_abort_infra') {
            return {
              report: buildMutationReport(areaSummaries, minScorePct),
              infraError: `Mutation worker infrastructure failure: ${cls.detail ?? 'unknown error'}`,
            };
          }
          outcome = cls.outcome!;
          detail = cls.detail;
        } finally {
          writeFileSync(targetPath, origSource, 'utf8');
        }

        const durationMs = Date.now() - t0;
        results.push({ site, outcome, durationMs, ...(detail !== undefined ? { detail } : {}) });
        onProgress?.(areaName, i + 1, selected.length, site, outcome);
      }

      areaSummaries.push(
        summarizeMutationResults({
          area: areaName,
          totalCandidates: candidates.length,
          results,
          ...(minScorePct !== undefined ? { minScorePct } : {}),
        }),
      );
    }

    return { report: buildMutationReport(areaSummaries, minScorePct) };
  } finally {
    rmSync(stageDir, { recursive: true, force: true });
  }
}
