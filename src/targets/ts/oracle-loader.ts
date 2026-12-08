import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import ts from 'typescript';
import type { OracleModuleLike } from '../../core/adapter-step.ts';
import type { Endpoint } from '../../core/ast.ts';
import { generateOracleCode } from '../../core/codegen.ts';
import { makeDiagnostic, type Diagnostic } from '../../core/diagnostics.ts';
import type { AreaEnv, ProgramEnv } from '../../core/env.ts';
import type { LoadedBoundAdapter } from './runner-types.ts';

import { isRunningUnderBun, transpileAndLoadTsFile, transpileAndLoadTsSource } from './ts-node-loader.ts';

let loadNonce = 0;

function loadTsCompilerOptions(workspaceRoot: string, tsconfigRel: string): ts.CompilerOptions {
  const tsconfigAbs = resolve(workspaceRoot, tsconfigRel);
  if (!existsSync(tsconfigAbs)) {
    return {
      target: ts.ScriptTarget.ES2023,
      module: ts.ModuleKind.Preserve,
      moduleResolution: ts.ModuleResolutionKind.Bundler,
      allowImportingTsExtensions: true,
    };
  }
  const readRes = ts.readConfigFile(tsconfigAbs, (p) => readFileSync(p, 'utf8'));
  if (readRes.error !== undefined || readRes.config === undefined) {
    return {};
  }
  const parsed = ts.parseJsonConfigFileContent(readRes.config, ts.sys, dirname(tsconfigAbs));
  return parsed.options;
}

/**
 * Generates `<outDir>/<area>.oracle.gen.ts` and dynamically imports the compiled oracle module.
 * Falls back cleanly when importing from an isolated temporary directory without `node_modules/fast-check`.
 */
export async function writeAndLoadAreaOracle(
  area: AreaEnv,
  program: ProgramEnv,
  outDir: string,
  workspaceRoot?: string,
  tsconfigRel = 'tsconfig.json',
): Promise<{ readonly oraclePath: string; readonly oracle: OracleModuleLike }> {
  const absOutDir = resolve(outDir);
  mkdirSync(absOutDir, { recursive: true });
  const oraclePath = join(absOutDir, `${area.areaName}.oracle.gen.ts`);
  const code = generateOracleCode(area, program);
  writeFileSync(oraclePath, code, 'utf8');

  if (!isRunningUnderBun()) {
    const wsRoot = workspaceRoot ?? dirname(absOutDir);
    const opts = loadTsCompilerOptions(wsRoot, tsconfigRel);
    const mod = (await transpileAndLoadTsSource(code, oraclePath, wsRoot, opts)) as unknown as OracleModuleLike;
    return { oraclePath, oracle: mod };
  }

  const nonce = `${Date.now()}-${++loadNonce}`;
  try {
    const mod = (await import(`${pathToFileURL(oraclePath).href}?v=${nonce}`)) as OracleModuleLike;
    return { oraclePath, oracle: mod };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (!msg.includes('fast-check')) throw err;
    const fcUrl = import.meta.resolve('fast-check');
    const patched = code.replace(
      "import * as fc from 'fast-check';",
      `import * as fc from ${JSON.stringify(fcUrl)};`,
    );
    const tmpDir = join(tmpdir(), `canon-oracle-load-${nonce}`);
    mkdirSync(tmpDir, { recursive: true });
    const tmpFile = join(tmpDir, `${area.areaName}.oracle.gen.ts`);
    writeFileSync(tmpFile, patched, 'utf8');
    try {
      const mod = (await import(`${pathToFileURL(tmpFile).href}?v=${nonce}`)) as OracleModuleLike;
      return { oraclePath, oracle: mod };
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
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
  tsconfigRel: string,
  kindLabel: string,
  symbolLabel: string,
): Promise<
  | { readonly ok: true; readonly value: unknown; readonly resolvedTarget: string }
  | { readonly ok: false; readonly diagnostic: Diagnostic }
> {
  const modSpec = endpoint.module.value;
  const exportName = endpoint.exportName.name;
  const containingAbs = resolve(workspaceRoot, area.file);
  const opts = loadTsCompilerOptions(workspaceRoot, tsconfigRel);

  let importTarget: string = modSpec;
  if (isAbsolute(modSpec) || modSpec.startsWith('./') || modSpec.startsWith('../')) {
    const tsResolved = ts.resolveModuleName(modSpec, containingAbs, opts, ts.sys);
    const fileCandidate = tsResolved.resolvedModule?.resolvedFileName;
    if (fileCandidate !== undefined && existsSync(fileCandidate) && !fileCandidate.endsWith('.d.ts')) {
      importTarget = fileCandidate;
    } else {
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
  } else {
    const tsResolved = ts.resolveModuleName(modSpec, containingAbs, opts, ts.sys);
    const fileCandidate = tsResolved.resolvedModule?.resolvedFileName;
    if (fileCandidate !== undefined && existsSync(fileCandidate) && !fileCandidate.endsWith('.d.ts')) {
      importTarget = fileCandidate;
    }
  }

  let modObj: Record<string, unknown>;
  try {
    if (!isRunningUnderBun() && /\.[cm]?tsx?$/i.test(importTarget)) {
      modObj = await transpileAndLoadTsFile(resolve(importTarget), workspaceRoot, opts);
    } else {
      const href = isAbsolute(importTarget) || existsSync(importTarget)
        ? `${pathToFileURL(resolve(importTarget)).href}?v=${Date.now()}-${++loadNonce}`
        : importTarget;
      modObj = (await import(href)) as Record<string, unknown>;
    }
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
  tsconfigRel: string,
  selectedAdapterIds?: readonly string[],
): Promise<{ readonly adapters: readonly LoadedBoundAdapter[]; readonly diagnostics: readonly Diagnostic[] }> {
  const adapters: LoadedBoundAdapter[] = [];
  const diagnostics: Diagnostic[] = [];
  const want = selectedAdapterIds !== undefined && selectedAdapterIds.length > 0 ? new Set(selectedAdapterIds) : null;

  for (const clause of area.header.clauses) {
    if (clause.kind !== 'binds_adapter') continue;
    const loaded = await importBoundExport(
      clause.endpoint,
      area,
      workspaceRoot,
      tsconfigRel,
      'adapter',
      clause.name.name,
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
    adapters.push({
      specName: clause.name.name,
      exportName: clause.endpoint.exportName.name,
      moduleSpec: clause.endpoint.module.value,
      endpoint: clause.endpoint,
      adapter: candidate as unknown as LoadedBoundAdapter['adapter'],
    });
  }

  return { adapters, diagnostics };
}
