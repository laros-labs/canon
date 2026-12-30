/**
 * Canon `rust-store` emitter (`emitProgram`-only).
 *
 * Emits 100% `std`-only Edition 2024 `<area>.store.canon.rs` modules using
 * `stripGhostIr(lowerProgram(program))` so ghost entities, ghost entity fields,
 * and ghost state fields are completely erased from production store code (F01).
 */

import type { EmittedFile } from '../../core/emitter.ts';
import { isExternalArea, type ProgramEnv } from '../../core/env.ts';
import { lowerProgram } from '../../core/ir/lower.ts';
import { stripGhostIr } from '../../core/ir/strip-ghost.ts';
import {
  DEFAULT_RS_STORE_FILE_SUFFIX,
  collectStoreAreaPlan,
  readRsCodegenOpts,
  rsAreaFilePath,
  type RsStoreCodegenOptions,
} from './codegen/store-context.ts';
import { emitInMemoryStore } from './codegen/store-inmemory.ts';
import { emitStoreTraitsAndTypes } from './codegen/store-traits.ts';

/** Generates 100% `std`-only Rust Edition 2024 `<area>.store.canon.rs` files across a Canon `ProgramEnv`. */
export function generateRustStoreFiles(
  program: ProgramEnv,
  options?: Readonly<Record<string, unknown>>,
): readonly EmittedFile[] {
  const cfg = readRsCodegenOpts<RsStoreCodegenOptions>(options);
  const fileSuffix = cfg.file_suffix ?? DEFAULT_RS_STORE_FILE_SUFFIX;
  const fallbackOutDir = typeof options?.defaultOutDir === 'string' ? options.defaultOutDir : '';
  const defaultDir = cfg.out_dir ?? fallbackOutDir;

  const fullProgram = lowerProgram(program);
  const strippedProgram = stripGhostIr(fullProgram);

  const fallbackRuntimeMod = typeof options?.runtimeModPath === 'string' ? options.runtimeModPath : undefined;
  const effectiveCfg =
    cfg.runtime_mod_path === undefined && fallbackRuntimeMod !== undefined
      ? { ...cfg, runtime_mod_path: fallbackRuntimeMod }
      : cfg;
  const files: EmittedFile[] = [];
  for (const area of program.areaOrder) {
    if (isExternalArea(area)) continue;
    const strippedIrArea = strippedProgram.areas.get(area.areaName);
    if (strippedIrArea === undefined) continue;
    const plan = collectStoreAreaPlan(area, strippedIrArea, program, effectiveCfg);
    const dir = cfg.areas?.[area.areaName] ?? defaultDir;
    const path = rsAreaFilePath(dir, area.areaName, fileSuffix);
    const content = [...emitStoreTraitsAndTypes(plan), ...emitInMemoryStore(plan)].join('\n');
    files.push({ path, content });
  }
  return files;
}
