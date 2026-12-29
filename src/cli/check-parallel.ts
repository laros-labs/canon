import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  applyHygieneRatchet,
  areaNeedsRuntimeCheck,
  buildRatchetBaselineFromDiagnostics,
  checkProgram,
  parse,
  parseHygieneRatchetJson,
  serializeHygieneRatchetJson,
  type AreaCheckTiming,
  type AreaEnv,
  type CanonConfig,
  type CheckedFileInput,
  type Diagnostic,
  type HygieneRatchetBaseline,
  type ProgramEnv,
  type SpecOriginMeta,
} from '../core/index.ts';
import { areaObligationsForOrigin } from '../core/canon_core.rules.canon.ts';
import { computeAreaRuntimeCacheKey, deserializeCachedDiags, serializeCachedDiags, type CheckCacheStore } from './check-cache.ts';
import type { DepDigestInput } from './dependencies.ts';

export interface CheckWorkerInput {
  readonly files: readonly { readonly file: string; readonly content: string }[];
  readonly areas: readonly string[];
  readonly draft: boolean;
  readonly strictImportsOnly: boolean;
  readonly collectTimings: boolean;
  readonly originByFile?: Readonly<Record<string, SpecOriginMeta>>;
}

export interface CheckWorkerOutput {
  readonly diagnostics: readonly Diagnostic[];
  readonly areaTimings: readonly AreaCheckTiming[];
}

export interface CheckProfileReport {
  readonly totalMs: number;
  readonly parseMs: number;
  readonly resolveMs: number;
  readonly declsMs: number;
  readonly decisionsMs: number;
  readonly runtimeWallMs: number;
  readonly hygieneMs: number;
  readonly targetWallMs: number;
  readonly workerCount: number;
  readonly cacheSummary?: string;
  readonly areas: readonly AreaCheckTiming[];
}

function resolveWorkerCommand(): { readonly cmd: string; readonly prefixArgs: readonly string[] } | null {
  const entry = import.meta.url;
  const arg1 = process.argv[1] ?? '';
  if (
    entry.includes('/$bunfs/') ||
    entry.includes('/~BUN/') ||
    entry.includes('\\~BUN\\') ||
    arg1.startsWith('/$bunfs/') ||
    arg1.includes('/~BUN/') ||
    arg1.includes('\\~BUN\\')
  ) {
    return { cmd: process.execPath, prefixArgs: ['__check-worker'] };
  }
  const here = dirname(fileURLToPath(import.meta.url));
  const execFlags = process.execArgv;
  const jsBin = resolve(here, 'bin.js');
  if (existsSync(jsBin)) return { cmd: process.execPath, prefixArgs: [...execFlags, jsBin, '__check-worker'] };
  const tsBin = resolve(here, 'bin.ts');
  if (existsSync(tsBin)) return { cmd: process.execPath, prefixArgs: [...execFlags, tsBin, '__check-worker'] };
  return null;
}

async function readStdinUtf8(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : (chunk as Buffer));
  }
  return Buffer.concat(chunks).toString('utf8');
}

function parseCheckWorkerInput(raw: string): CheckWorkerInput {
  const parsed: unknown = JSON.parse(raw);
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('Invalid __check-worker input: expected JSON object.');
  }
  const obj = parsed as Record<string, unknown>;
  if (
    !Array.isArray(obj.files) ||
    !obj.files.every(
      f =>
        typeof f === 'object' &&
        f !== null &&
        typeof (f as Record<string, unknown>).file === 'string' &&
        typeof (f as Record<string, unknown>).content === 'string',
    )
  ) {
    throw new Error('Invalid __check-worker input: "files" must be an array of { file, content } strings.');
  }
  if (!Array.isArray(obj.areas) || !obj.areas.every(a => typeof a === 'string')) {
    throw new Error('Invalid __check-worker input: "areas" must be a string array.');
  }
  if (typeof obj.draft !== 'boolean' || typeof obj.strictImportsOnly !== 'boolean' || typeof obj.collectTimings !== 'boolean') {
    throw new Error('Invalid __check-worker input: "draft", "strictImportsOnly", and "collectTimings" must be booleans.');
  }
  if (
    obj.originByFile !== undefined &&
    (typeof obj.originByFile !== 'object' || obj.originByFile === null || Array.isArray(obj.originByFile))
  ) {
    throw new Error('Invalid __check-worker input: "originByFile" must be a JSON object when provided.');
  }
  return obj as unknown as CheckWorkerInput;
}

function parseCheckWorkerOutput(raw: string): CheckWorkerOutput {
  const parsed: unknown = JSON.parse(raw);
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('expected JSON object.');
  }
  const obj = parsed as Record<string, unknown>;
  if (
    !Array.isArray(obj.diagnostics) ||
    !obj.diagnostics.every(d => typeof d === 'object' && d !== null && typeof (d as Record<string, unknown>).code === 'string')
  ) {
    throw new Error('"diagnostics" must be an array of diagnostic objects.');
  }
  if (
    !Array.isArray(obj.areaTimings) ||
    !obj.areaTimings.every(t => typeof t === 'object' && t !== null && typeof (t as Record<string, unknown>).area === 'string')
  ) {
    throw new Error('"areaTimings" must be an array of timing objects.');
  }
  return obj as unknown as CheckWorkerOutput;
}

/** Subprocess worker entrypoint (`canon __check-worker`) executing runtime checks for assigned areas. */
export async function runCheckWorkerFromStdin(): Promise<number> {
  const raw = await readStdinUtf8();
  const payload = parseCheckWorkerInput(raw);
  const parsedSpecs: CheckedFileInput[] = [];
  for (const f of payload.files) {
    const res = parse(f.content, f.file);
    if (res.ast !== null) parsedSpecs.push({ file: f.file, ast: res.ast });
  }
  const originByFile =
    payload.originByFile !== undefined ? new Map<string, SpecOriginMeta>(Object.entries(payload.originByFile)) : undefined;
  const checkRes = checkProgram(parsedSpecs, {
    draft: payload.draft,
    strictImportsOnly: payload.strictImportsOnly,
    skipStaticChecks: true,
    onlyAreas: new Set(payload.areas),
    collectTimings: payload.collectTimings,
    ...(originByFile !== undefined && originByFile.size > 0 ? { originByFile } : {}),
  });
  const out: CheckWorkerOutput = { diagnostics: checkRes.diagnostics, areaTimings: checkRes.timings?.areas ?? [] };
  process.stdout.write(JSON.stringify(out));
  return 0;
}

function spawnCheckWorker(cmd: string, prefixArgs: readonly string[], input: CheckWorkerInput): Promise<CheckWorkerOutput> {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(cmd, [...prefixArgs], { env: { ...process.env, CANON_CHECK_WORKER: '1' }, stdio: ['pipe', 'pipe', 'pipe'] });
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    child.stdout.on('data', (d: Buffer) => stdoutChunks.push(d));
    child.stderr.on('data', (d: Buffer) => stderrChunks.push(d));
    child.on('error', rejectPromise);
    child.on('close', code => {
      const stderr = Buffer.concat(stderrChunks).toString('utf8').trim();
      if (code !== 0) {
        rejectPromise(new Error(`canon __check-worker exited with ${code}${stderr ? `: ${stderr}` : ''}`));
        return;
      }
      try {
        const stdout = Buffer.concat(stdoutChunks).toString('utf8');
        resolvePromise(parseCheckWorkerOutput(stdout));
      } catch (err) {
        rejectPromise(new Error(`Invalid JSON from __check-worker: ${err instanceof Error ? err.message : String(err)}`));
      }
    });
    child.stdin.end(JSON.stringify(input), 'utf8');
  });
}

function areaRuntimeWeight(area: AreaEnv): number {
  return area.spec.decls.length + area.transitiveReadsAreas.size * 50 + area.stateFields.size * 5;
}

function partitionAreasLpt(areas: readonly AreaEnv[], workerCount: number): readonly (readonly string[])[] {
  const buckets: { weight: number; names: string[] }[] = Array.from({ length: workerCount }, () => ({ weight: 0, names: [] }));
  const sorted = [...areas].sort((a, b) => areaRuntimeWeight(b) - areaRuntimeWeight(a));
  for (const area of sorted) {
    let best = buckets[0]!;
    for (let i = 1; i < buckets.length; i++) {
      if (buckets[i]!.weight < best.weight) best = buckets[i]!;
    }
    best.weight += Math.max(1, areaRuntimeWeight(area));
    best.names.push(area.areaName);
  }
  return buckets.filter(b => b.names.length > 0).map(b => b.names);
}

/** Resolves worker count from `--jobs` / `CANON_JOBS`, defaulting to `1` so `SEEDED_IMPORT_CACHE` stays warm. */
export function resolveCheckJobCount(cliJobsRaw: unknown): number | null {
  if (typeof cliJobsRaw === 'string') {
    const rawJobs = cliJobsRaw.trim();
    const n = Number(rawJobs);
    if (!/^\d+$/.test(rawJobs) || !Number.isInteger(n) || n < 1) return null;
    return n;
  }
  const envRaw = process.env.CANON_JOBS;
  if (envRaw !== undefined && /^\d+$/.test(envRaw.trim())) {
    const parsed = Number(envRaw.trim());
    if (parsed >= 1) return parsed;
  }
  return 1;
}

/** Runs per-area runtime checks (`examples` + `dead-actions`) with incremental cache lookup and optional `--jobs` fan-out. */
export async function runParallelAreaRuntimeChecks(params: {
  readonly program: ProgramEnv;
  readonly parsedSpecs: readonly CheckedFileInput[];
  readonly contents: ReadonlyMap<string, string>;
  readonly staticDiags: readonly Diagnostic[];
  readonly draft: boolean;
  readonly strictImportsOnly: boolean;
  readonly jobs: number;
  readonly collectTimings: boolean;
  readonly cache?: CheckCacheStore;
  readonly originByFile?: ReadonlyMap<string, SpecOriginMeta>;
  readonly depDigestInputs?: readonly DepDigestInput[];
}): Promise<{
  readonly diagnostics: readonly Diagnostic[];
  readonly areaTimings: readonly AreaCheckTiming[];
  readonly workerCount: number;
  readonly cacheHits: number;
  readonly cacheTotal: number;
}> {
  const {
    program,
    parsedSpecs,
    contents,
    staticDiags,
    draft,
    strictImportsOnly,
    jobs,
    collectTimings,
    cache,
    originByFile,
    depDigestInputs,
  } = params;
  const isBlocked = (area: AreaEnv): boolean =>
    staticDiags.some(
      d => d.severity === 'error' && (d.area === area.areaName || area.fileSet.has(d.file)) && !(draft && d.code === 'E305'),
    );

  const runtimeAreas = program.areaOrder.filter(
    a => !isBlocked(a) && areaObligationsForOrigin(a.origin ?? 'area_local').run_tests_and_examples && areaNeedsRuntimeCheck(a),
  );
  if (runtimeAreas.length === 0) {
    return { diagnostics: [], areaTimings: [], workerCount: 0, cacheHits: 0, cacheTotal: 0 };
  }

  const byArea = new Map<string, Diagnostic[]>();
  const keyByArea = new Map<string, string>();
  const missAreas: AreaEnv[] = [];
  let cacheHits = 0;

  for (const area of runtimeAreas) {
    if (cache !== undefined) {
      const key = computeAreaRuntimeCacheKey(area, program, contents, draft, strictImportsOnly, depDigestInputs);
      keyByArea.set(area.areaName, key);
      const cached = cache.data.areaRuntime[key];
      if (cached !== undefined) {
        byArea.set(area.areaName, [...deserializeCachedDiags(cached)]);
        cacheHits++;
        continue;
      }
    }
    missAreas.push(area);
  }

  let workerCount = 0;
  let missTimings: readonly AreaCheckTiming[] = [];
  const trailing: Diagnostic[] = [];

  if (missAreas.length > 0) {
    const workerCmd = resolveWorkerCommand();
    const canParallel = jobs > 1 && missAreas.length > 1 && process.env.CANON_CHECK_WORKER !== '1' && workerCmd !== null;
    const missOutputs: CheckWorkerOutput[] = [];
    if (!canParallel) {
      workerCount = 1;
      const res = checkProgram(parsedSpecs, {
        draft,
        strictImportsOnly,
        skipStaticChecks: true,
        onlyAreas: new Set(missAreas.map(a => a.areaName)),
        collectTimings,
        ...(originByFile !== undefined && originByFile.size > 0 ? { originByFile } : {}),
      });
      missOutputs.push({ diagnostics: res.diagnostics, areaTimings: res.timings?.areas ?? [] });
    } else {
      const buckets = partitionAreasLpt(missAreas, Math.min(jobs, missAreas.length));
      workerCount = buckets.length;
      const files = parsedSpecs.map(s => ({ file: s.file, content: contents.get(s.file) ?? '' }));
      const originRecord = originByFile !== undefined && originByFile.size > 0 ? Object.fromEntries(originByFile.entries()) : undefined;
      const outputs = await Promise.all(
        buckets.map(areas =>
          spawnCheckWorker(workerCmd.cmd, workerCmd.prefixArgs, {
            files,
            areas,
            draft,
            strictImportsOnly,
            collectTimings,
            ...(originRecord !== undefined ? { originByFile: originRecord } : {}),
          }),
        ),
      );
      missOutputs.push(...outputs);
    }

    const missByArea = new Map<string, Diagnostic[]>(missAreas.map(a => [a.areaName, []]));
    for (const out of missOutputs) {
      for (const d of out.diagnostics) {
        if (d.area !== undefined) {
          const list = missByArea.get(d.area);
          if (list !== undefined) list.push(d);
          else missByArea.set(d.area, [d]);
        } else {
          trailing.push(d);
        }
      }
    }
    for (const [areaName, list] of missByArea) {
      byArea.set(areaName, list);
      if (cache !== undefined) {
        const key = keyByArea.get(areaName);
        if (key !== undefined) {
          cache.data.areaRuntime[key] = serializeCachedDiags(list);
          cache.dirty = true;
        }
      }
    }
    const timingByArea = new Map<string, AreaCheckTiming>();
    for (const out of missOutputs) {
      for (const t of out.areaTimings) timingByArea.set(t.area, t);
    }
    missTimings = program.areaOrder.map(a => timingByArea.get(a.areaName)).filter((t): t is AreaCheckTiming => t !== undefined);
  }

  const mergedDiags: Diagnostic[] = [];
  for (const area of program.areaOrder) {
    const list = byArea.get(area.areaName);
    if (list !== undefined) mergedDiags.push(...list);
  }
  mergedDiags.push(...trailing);
  return { diagnostics: mergedDiags, areaTimings: missTimings, workerCount, cacheHits, cacheTotal: runtimeAreas.length };
}

/** Formats phase and per-area timing breakdown for `canon check --profile` (printed to stderr). */
export function formatCheckProfileReport(report: CheckProfileReport): string {
  const cachePart = report.cacheSummary !== undefined ? ` cache=(${report.cacheSummary})` : '';
  const lines = [
    `[profile] canon check total=${report.totalMs}ms parse=${report.parseMs}ms resolve=${report.resolveMs}ms decls=${report.declsMs}ms decisions=${report.decisionsMs}ms runtime_wall=${report.runtimeWallMs}ms (workers=${report.workerCount}) target_wall=${report.targetWallMs}ms hygiene=${report.hygieneMs}ms${cachePart}`,
  ];
  const slowest = [...report.areas]
    .sort((a, b) => b.totalMs - a.totalMs)
    .slice(0, 10)
    .filter(a => a.totalMs >= 1);
  if (slowest.length > 0) {
    lines.push('[profile] top areas:');
    for (const a of slowest) {
      lines.push(`  - ${a.area}: ${a.totalMs}ms (examples=${a.examplesMs}ms, dead_actions=${a.deadActionsMs}ms)`);
    }
  }
  return lines.join('\n');
}

/** Handles `--ratchet-update` and `--ratchet` filtering for `canon check`. */
export function handleCheckRatchet(params: {
  readonly workspaceRoot: string;
  readonly config: CanonConfig;
  readonly ratchetFlag: boolean;
  readonly ratchetUpdate: boolean;
  readonly ratchetFileFlag: string | undefined;
  readonly usedExplicitFiles: boolean;
  readonly cliTargets: readonly string[];
  readonly json: boolean;
  readonly allDiags: Diagnostic[];
}): number {
  const { workspaceRoot, config, ratchetFlag, ratchetUpdate, ratchetFileFlag, usedExplicitFiles, cliTargets, json, allDiags } = params;
  const ratchetRel = ratchetFileFlag ?? config.hygiene.ratchet_file ?? '.canon/hygiene-ratchet.json';
  const ratchetDiskPath = resolve(workspaceRoot, ratchetRel);
  if (ratchetUpdate) {
    if (usedExplicitFiles || cliTargets.length > 0 || allDiags.some(d => d.severity === 'error')) {
      console.error('canon check: --ratchet-update requires a full workspace check with zero errors.');
      return 2;
    }
    const baseline = buildRatchetBaselineFromDiagnostics(allDiags);
    let existingCoverageFloors: HygieneRatchetBaseline['coverage_floors'];
    if (existsSync(ratchetDiskPath)) {
      try {
        existingCoverageFloors = parseHygieneRatchetJson(readFileSync(ratchetDiskPath, 'utf8'), ratchetRel).coverage_floors;
      } catch {
        // Ignore corrupt existing baseline when explicitly overwriting via --ratchet-update.
      }
    }
    const nextBaseline: HygieneRatchetBaseline =
      existingCoverageFloors !== undefined ? { ...baseline, coverage_floors: existingCoverageFloors } : baseline;
    mkdirSync(dirname(ratchetDiskPath), { recursive: true });
    writeFileSync(ratchetDiskPath, serializeHygieneRatchetJson(nextBaseline), 'utf8');
    if (!json) {
      console.log(
        `canon check: updated ratchet baseline "${ratchetRel}" (${Object.keys(baseline.line_budgets).length} line budget(s), ${baseline.clones.length} clone(s), ${baseline.contract_clones?.length ?? 0} contract clone(s))`,
      );
    }
    return 0;
  }
  if (ratchetFlag || config.hygiene.ratchet_file !== undefined || ratchetFileFlag !== undefined) {
    if (!existsSync(ratchetDiskPath)) {
      console.error(`canon check: ratchet baseline not found: "${ratchetRel}" (run with --ratchet-update to initialize)`);
      return 2;
    }
    try {
      const baseline = parseHygieneRatchetJson(readFileSync(ratchetDiskPath, 'utf8'), ratchetRel);
      const ratcheted = applyHygieneRatchet(allDiags, baseline);
      allDiags.splice(0, allDiags.length, ...ratcheted.diagnostics);
    } catch (err) {
      console.error(`canon check: ${err instanceof Error ? err.message : String(err)}`);
      return 2;
    }
  }
  return 0;
}
