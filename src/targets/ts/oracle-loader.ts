import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { OracleModuleLike } from '../../core/adapter-step.ts';
import type { Endpoint } from '../../core/ast.ts';
import type { CanonConfig } from '../../core/config.ts';
import { generateOracleCode } from './emitter.ts';
import { makeDiagnostic, type Diagnostic } from '../../core/diagnostics.ts';
import { clauseMatchesTarget } from '../../core/target.ts';
import type { AreaEnv, ProgramEnv } from '../../core/env.ts';
import { wrapAdapterWithCodec } from './adapter-codec.ts';
import { resolveEffectiveCodecOptions } from './codec-marshal.ts';
import type { LoadedBoundAdapter } from './runner-types.ts';
import { isCompiledBunExecutable, patchGeneratedOracleFastCheckImport } from './bundled-globals.ts';
import { isRunningUnderBun } from './config.ts';

let loadNonce = 0;

function collectTransitiveOracleAreas(target: AreaEnv, program: ProgramEnv): AreaEnv[] {
  const needed = new Set<string>(target.transitiveReadsAreas);
  const queue: AreaEnv[] = [target];
  const visited = new Set<string>();
  while (queue.length > 0) {
    const cur = queue.pop()!;
    if (visited.has(cur.areaName)) continue;
    visited.add(cur.areaName);
    needed.add(cur.areaName);
    for (const u of cur.spec.uses) {
      const dep = program.areas.get(u.area.name);
      if (dep !== undefined && !visited.has(dep.areaName)) queue.push(dep);
    }
    for (const r of cur.readsAreas) {
      const dep = program.areas.get(r);
      if (dep !== undefined && !visited.has(dep.areaName)) queue.push(dep);
    }
  }
  return program.areaOrder.filter((a) => needed.has(a.areaName));
}

/**
 * Generates `<outDir>/<area>.oracle.gen.ts` (and upstream `use`/`reads` dependency oracles)
 * and dynamically imports the compiled oracle module.
 * Falls back cleanly when importing from an isolated temporary directory without `node_modules/fast-check`.
 */
export async function writeAndLoadAreaOracle(
  area: AreaEnv,
  program: ProgramEnv,
  outDir: string,
  workspaceRoot?: string,
  tsconfigRel: string | readonly string[] = 'tsconfig.json',
): Promise<{ readonly oraclePath: string; readonly oracle: OracleModuleLike }> {
  const absOutDir = resolve(outDir);
  mkdirSync(absOutDir, { recursive: true });
  const transitiveAreas = collectTransitiveOracleAreas(area, program);
  const generatedCodes = new Map<string, string>();
  for (const depArea of transitiveAreas) {
    const depPath = join(absOutDir, `${depArea.areaName}.oracle.gen.ts`);
    const depCode = generateOracleCode(depArea, program);
    generatedCodes.set(depArea.areaName, depCode);
    writeFileSync(depPath, depCode, 'utf8');
  }
  const oraclePath = join(absOutDir, `${area.areaName}.oracle.gen.ts`);
  const code = generatedCodes.get(area.areaName) ?? generateOracleCode(area, program);

  if (!isRunningUnderBun()) {
    const wsRoot = workspaceRoot ?? dirname(absOutDir);
    const { createTsConfigResolver } = await import('./tsconfig-resolver.ts');
    const { transpileAndLoadTsSource } = await import('./ts-node-loader.ts');
    const resolver = createTsConfigResolver(wsRoot, tsconfigRel);
    const mod = (await transpileAndLoadTsSource(
      code,
      oraclePath,
      wsRoot,
      resolver.primaryOptions,
      resolver,
    )) as unknown as OracleModuleLike;
    return { oraclePath, oracle: mod };
  }

  const loadPatchedOracleFromTmp = async (nonce: string): Promise<{ readonly oraclePath: string; readonly oracle: OracleModuleLike }> => {
    const tmpDir = join(tmpdir(), `canon-oracle-load-${nonce}`);
    mkdirSync(tmpDir, { recursive: true });
    for (const [depName, depCode] of generatedCodes) {
      writeFileSync(
        join(tmpDir, `${depName}.oracle.gen.ts`),
        patchGeneratedOracleFastCheckImport(depCode),
        'utf8',
      );
    }
    const tmpFile = join(tmpDir, `${area.areaName}.oracle.gen.ts`);
    try {
      const mod = (await import(`${pathToFileURL(tmpFile).href}?v=${nonce}`)) as OracleModuleLike;
      return { oraclePath, oracle: mod };
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  };

  const nonce = `${Date.now()}-${++loadNonce}`;
  if (isCompiledBunExecutable()) {
    return await loadPatchedOracleFromTmp(nonce);
  }
  try {
    const mod = (await import(`${pathToFileURL(oraclePath).href}?v=${nonce}`)) as OracleModuleLike;
    return { oraclePath, oracle: mod };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (!msg.includes('fast-check') && !msg.includes('$bunfs')) throw err;
    return await loadPatchedOracleFromTmp(nonce);
  }
}

/**
 * Resolves and dynamically imports an external TS/JS bound export declared via `binds fn`,
 * `binds schema`, or `binds adapter`. Emits `E501` if the module or named export is missing.
 */
export async function importBoundExport(
  endpoint: Endpoint,
  area: AreaEnv,
  workspaceRoot: string,
  tsconfigRel: string | readonly string[],
  kindLabel: string,
  symbolLabel: string,
  moduleCache?: Map<string, Record<string, unknown>>,
): Promise<
  | { readonly ok: true; readonly value: unknown; readonly resolvedTarget: string }
  | { readonly ok: false; readonly diagnostic: Diagnostic }
> {
  const modSpec = endpoint.module.value;
  const exportName = endpoint.exportName.name;
  const containingAbs = resolve(workspaceRoot, area.file);
  const { createTsConfigResolver } = await import('./tsconfig-resolver.ts');
  const resolver = createTsConfigResolver(workspaceRoot, tsconfigRel);

  const resolvedFile = resolver.resolveModuleFile(modSpec, containingAbs, {
    fromSpec: true,
    includeExternal: true,
  });
  let importTarget: string = resolvedFile ?? modSpec;

  if (
    resolvedFile === null &&
    (isAbsolute(modSpec) || modSpec.startsWith('./') || modSpec.startsWith('../'))
  ) {
    const direct = isAbsolute(modSpec) ? modSpec : resolve(dirname(containingAbs), modSpec);
    const exts = ['', '.ts', '.tsx', '.mts', '.cts', '.js', '.mjs', '.cjs'];
    const hit = exts.map((ext) => `${direct}${ext}`).find((p) => existsSync(p));
    if (hit === undefined) {
      return {
        ok: false,
        diagnostic: makeDiagnostic(
          'E501',
          area.file,
          endpoint.module.span,
          `Bound ${kindLabel} module "${modSpec}" not found for "${symbolLabel}".`,
          { area: area.areaName },
        ),
      };
    }
    importTarget = hit;
  }

  const cacheKey = isAbsolute(importTarget) || existsSync(importTarget) ? resolve(importTarget) : importTarget;
  let modObj: Record<string, unknown>;
  if (moduleCache !== undefined && moduleCache.has(cacheKey)) {
    modObj = moduleCache.get(cacheKey)!;
  } else {
    try {
      const isTsTarget = /\.[cm]?tsx?$/i.test(importTarget);
      if (!isRunningUnderBun() && isTsTarget) {
        const { createTsConfigResolver } = await import('./tsconfig-resolver.ts');
        const { transpileAndLoadTsFile } = await import('./ts-node-loader.ts');
        const resolver = createTsConfigResolver(workspaceRoot, tsconfigRel);
        const absTarget = resolve(importTarget);
        modObj = await transpileAndLoadTsFile(absTarget, workspaceRoot, resolver.getContextForFile(absTarget).options, resolver);
      } else {
        const href = isAbsolute(importTarget) || existsSync(importTarget)
          ? `${pathToFileURL(resolve(importTarget)).href}?v=${Date.now()}-${++loadNonce}`
          : importTarget;
        try {
          modObj = (await import(href)) as Record<string, unknown>;
        } catch (nativeErr) {
          if (!isTsTarget || (!existsSync(resolve(importTarget)) && !isAbsolute(importTarget))) {
            throw nativeErr;
          }
          const { createTsConfigResolver } = await import('./tsconfig-resolver.ts');
          const { transpileAndLoadTsFile } = await import('./ts-node-loader.ts');
          const resolver = createTsConfigResolver(workspaceRoot, tsconfigRel);
          const absTarget = resolve(importTarget);
          modObj = await transpileAndLoadTsFile(
            absTarget,
            workspaceRoot,
            resolver.getContextForFile(absTarget).options,
            resolver,
          );
        }
      }
      moduleCache?.set(cacheKey, modObj);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        diagnostic: makeDiagnostic(
          'E501',
          area.file,
          endpoint.module.span,
          `Failed to load bound ${kindLabel} module "${modSpec}" for "${symbolLabel}": ${msg}`,
          { area: area.areaName },
        ),
      };
    }
  }

  if (!Object.prototype.hasOwnProperty.call(modObj, exportName) || modObj[exportName] === undefined) {
    return {
      ok: false,
      diagnostic: makeDiagnostic(
        'E501',
        area.file,
        endpoint.exportName.span,
        `Bound export "${exportName}" not found in "${modSpec}".`,
        { area: area.areaName },
      ),
    };
  }

  return { ok: true, value: modObj[exportName], resolvedTarget: importTarget };
}

/** Loads and validates `binds adapter` exports for `area`. */
export async function loadAreaBoundAdapters(
  area: AreaEnv,
  workspaceRoot: string,
  tsconfigRel: string | readonly string[],
  selectedAdapterIds?: readonly string[],
  moduleCache?: Map<string, Record<string, unknown>>,
  codecCtx?: { readonly config: CanonConfig; readonly program: ProgramEnv },
): Promise<{ readonly adapters: readonly LoadedBoundAdapter[]; readonly diagnostics: readonly Diagnostic[] }> {
  const adapters: LoadedBoundAdapter[] = [];
  const diagnostics: Diagnostic[] = [];
  const want = selectedAdapterIds !== undefined && selectedAdapterIds.length > 0 ? new Set(selectedAdapterIds) : null;

  for (const clause of area.header.clauses) {
    if (clause.kind !== 'binds_adapter') continue;
    if (!clauseMatchesTarget(clause.forTarget?.name, 'typescript')) continue;
    const loaded = await importBoundExport(
      clause.endpoint,
      area,
      workspaceRoot,
      tsconfigRel,
      'adapter',
      clause.name.name,
      moduleCache,
    );
    if (!loaded.ok) {
      diagnostics.push(loaded.diagnostic);
      continue;
    }
    const candidate = loaded.value as Record<string, unknown> | null;
    if (
      candidate === null ||
      typeof candidate !== 'object' ||
      typeof candidate.init !== 'function' ||
      typeof candidate.step !== 'function'
    ) {
      diagnostics.push(
        makeDiagnostic(
          'E502',
          area.file,
          clause.span,
          `Bound adapter "${clause.endpoint.exportName.name}" for "${clause.name.name}" must implement init() and step().`,
          { area: area.areaName },
        ),
      );
      continue;
    }
    const adapterName = typeof candidate.name === 'string' && candidate.name.length > 0 ? candidate.name : clause.name.name;
    if (want !== null && !want.has(clause.name.name) && !want.has(adapterName)) {
      continue;
    }
    const rawAdapter = candidate as unknown as LoadedBoundAdapter['adapter'];
    // SpecAdapter defaults to spec-shaped preserve/null (inheriting only workspace [codec].int).
    const adapter =
      codecCtx !== undefined
        ? wrapAdapterWithCodec(
            rawAdapter,
            area,
            codecCtx.program,
            resolveEffectiveCodecOptions(
              {
                ...codecCtx.config,
                codec: { field_case: 'preserve', option: 'null', int: codecCtx.config.codec.int },
              },
              area.header,
              clause,
            ),
          )
        : rawAdapter;
    adapters.push({
      specName: clause.name.name,
      exportName: clause.endpoint.exportName.name,
      moduleSpec: clause.endpoint.module.value,
      endpoint: clause.endpoint,
      adapter,
    });
  }

  return { adapters, diagnostics };
}
