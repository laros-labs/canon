/**
 * Canon `ts-store` emitter (`emitProgram`-only).
 *
 * Emits for every logical StorePort area (`irArea.isStorePort === true`):
 * - `<area>.store.canon.ts` (ghost-erased StorePort declarations)
 * - `<area>.commands.canon.ts` (ghost-erased queries & actions with SimultaneousBatchBuilder)
 * - `<area>.inmemory.canon.ts` (ghost-erased zero-dep InMemory StorePort with async mutex)
 * - `<area>.adapter-hooks.canon.ts` (Track 4B unstripped oracle projection & adapter hooks)
 * Plus a shared `_store_runtime.canon.ts` with zero W515 duplicates.
 */

import type { CanonEmitter, EmittedFile } from '../../core/emitter.ts';
import { isExternalArea, type ProgramEnv } from '../../core/env.ts';
import { lowerProgram } from '../../core/ir/lower.ts';
import { stripGhostIr } from '../../core/ir/strip-ghost.ts';
import { emitAdapterHooksFile } from './codegen/store-adapter-hooks.ts';
import { emitStoreCommandsFile } from './codegen/store-commands.ts';
import { emitInMemoryStoreFile } from './codegen/store-inmemory.ts';
import {
  DEFAULT_TS_STORE_FILE_SUFFIX,
  STORE_RUNTIME_FILE_NAME,
  collectStoreAreaPlan,
  emitStorePortFile,
  emitStoreRuntimeFile,
  relativeImportPath,
  resolveTsStoreConfig,
  storeAreaDir,
  storeAreaFilePath,
  type StoreAreaPlan,
} from './codegen/store-types.ts';

function deriveSiblingSuffix(baseSuffix: string, replacement: string): string {
  if (baseSuffix.endsWith('.store.canon.ts')) {
    return baseSuffix.slice(0, -'.store.canon.ts'.length) + replacement;
  }
  if (baseSuffix.endsWith('.ts')) {
    return baseSuffix.slice(0, -'.ts'.length) + replacement;
  }
  return replacement;
}

/** Generates all `ts-store` files across a Canon `ProgramEnv`. */
export function generateTsStoreProgram(program: ProgramEnv, options?: Readonly<Record<string, unknown>>): readonly EmittedFile[] {
  const cfg = resolveTsStoreConfig(options);
  const defaultOutDir = typeof options?.defaultOutDir === 'string' ? options.defaultOutDir : '';
  const storeSuffix = cfg?.file_suffix ?? DEFAULT_TS_STORE_FILE_SUFFIX;
  const commandsSuffix = deriveSiblingSuffix(storeSuffix, '.commands.canon.ts');
  const inMemorySuffix = deriveSiblingSuffix(storeSuffix, '.inmemory.canon.ts');
  const adapterHooksSuffix = deriveSiblingSuffix(storeSuffix, '.adapter-hooks.canon.ts');
  const pubOnly = cfg?.pub_only ?? true;
  const decimalRuntime = cfg?.decimal_runtime ?? 'builtin';

  const fullProgram = lowerProgram(program);
  const strippedProgram = stripGhostIr(fullProgram);

  const plans: StoreAreaPlan[] = [];
  for (const area of program.areaOrder) {
    if (isExternalArea(area)) continue;
    const irArea = strippedProgram.areas.get(area.areaName);
    const fullIrArea = fullProgram.areas.get(area.areaName);
    if (irArea === undefined || fullIrArea === undefined || irArea.isStorePort !== true) continue;
    plans.push(collectStoreAreaPlan(area, irArea, fullIrArea, program, cfg));
  }
  if (plans.length === 0) return [];

  const dirByArea = new Map<string, string>();
  for (const p of plans) dirByArea.set(p.area.areaName, storeAreaDir(p.area.areaName, cfg, defaultOutDir));
  const runtimeDir = (cfg?.out_dir ?? defaultOutDir).replace(/\\/g, '/').replace(/\/+$/g, '');
  const runtimeFilePath = runtimeDir.length > 0 ? `${runtimeDir}/${STORE_RUNTIME_FILE_NAME}` : STORE_RUNTIME_FILE_NAME;

  const anyDecimal = plans.some(p => p.usesDecimal);
  const anyInterval = plans.some(p => p.usesInterval);
  const files: EmittedFile[] = [{ path: runtimeFilePath, content: emitStoreRuntimeFile(decimalRuntime, anyDecimal, anyInterval) }];

  const planByArea = new Map(plans.map(p => [p.area.areaName, p] as const));
  for (const plan of plans) {
    const dir = dirByArea.get(plan.area.areaName)!;
    const runtimeImport = relativeImportPath(dir, runtimeFilePath);
    const storePath = storeAreaFilePath(dir, plan.area.areaName, storeSuffix);
    const storeImport = `./${plan.area.areaName}${storeSuffix}`;
    const depStoreImports = new Map<string, string>();
    const depInMemoryImports = new Map<string, string>();
    for (const depArea of plan.depAreas) {
      if (!planByArea.has(depArea)) continue;
      const depDir = dirByArea.get(depArea)!;
      depStoreImports.set(depArea, relativeImportPath(dir, storeAreaFilePath(depDir, depArea, storeSuffix)));
      depInMemoryImports.set(depArea, relativeImportPath(dir, storeAreaFilePath(depDir, depArea, inMemorySuffix)));
    }

    files.push({ path: storePath, content: emitStorePortFile(plan, runtimeImport, depStoreImports) });
    files.push({
      path: storeAreaFilePath(dir, plan.area.areaName, commandsSuffix),
      content: emitStoreCommandsFile(plan, storeImport, runtimeImport, pubOnly, program),
    });
    files.push({
      path: storeAreaFilePath(dir, plan.area.areaName, inMemorySuffix),
      content: emitInMemoryStoreFile(plan, storeImport, runtimeImport, depInMemoryImports, program),
    });
    files.push({
      path: storeAreaFilePath(dir, plan.area.areaName, adapterHooksSuffix),
      content: emitAdapterHooksFile(plan, storeImport, runtimeImport),
    });
  }

  return files;
}

/** Built-in Canon emitter producing TypeScript StorePort ports, commands, in-memory stores, and Track 4B adapter hooks (`ts-store`). */
export const tsStoreEmitter: CanonEmitter = {
  id: 'ts-store',
  aliases: ['store', 'ts-storeport'],
  description: 'TypeScript StorePort interfaces, commands, in-memory stores, and adapter hooks',
  emitProgram(program: ProgramEnv, options?: Readonly<Record<string, unknown>>): readonly EmittedFile[] {
    return generateTsStoreProgram(program, options);
  },
};
