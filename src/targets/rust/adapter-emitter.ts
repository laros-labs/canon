/**
 * Canon `rust-adapter` emitter (`emitProgram`-only).
 *
 * Emits 100% `std`-only Edition 2024 `<area>.adapter.canon.rs` modules communicating
 * via `WireValue` JSON IPC with `HandleTracker`, F02 pre-`BTreeMap` collision checks,
 * F10 type-directed value remapping, conditional `GhostWitnesses<Driver>`, and
 * `E506`-before-`E509` / `E510` enforcement.
 */

import type { CanonEmitter, EmittedFile } from '../../core/emitter.ts';
import { isExternalArea, type ProgramEnv } from '../../core/env.ts';
import { lowerProgram } from '../../core/ir/lower.ts';
import { emitRustAdapterModule } from './codegen/adapter-factory.ts';
import { collectAdapterAreaPlan, type RsAdapterCodegenOptions } from './codegen/adapter-plan.ts';
import { DEFAULT_RS_ADAPTER_FILE_SUFFIX, readRsCodegenOpts, rsAreaFilePath } from './codegen/store-context.ts';

export type { RsAdapterCodegenOptions };

/** Generates 100% `std`-only Rust Edition 2024 `<area>.adapter.canon.rs` files across a Canon `ProgramEnv`. */
export function generateRustAdapterProgram(
  program: ProgramEnv,
  options?: Readonly<Record<string, unknown>>,
): readonly EmittedFile[] {
  const cfg = readRsCodegenOpts<RsAdapterCodegenOptions>(options);
  const pubOnly = cfg.pub_only ?? true;
  const fileSuffix = cfg.file_suffix ?? DEFAULT_RS_ADAPTER_FILE_SUFFIX;
  const fallbackOutDir = typeof options?.defaultOutDir === 'string' ? options.defaultOutDir : '';
  const defaultDir = cfg.out_dir ?? fallbackOutDir;

  const fullProgram = lowerProgram(program);
  const files: EmittedFile[] = [];
  for (const area of program.areaOrder) {
    if (isExternalArea(area)) continue;
    const irArea = fullProgram.areas.get(area.areaName);
    if (irArea === undefined) continue;
    const plan = collectAdapterAreaPlan(area, irArea, program, pubOnly);
    const dir = cfg.areas?.[area.areaName] ?? defaultDir;
    const path = rsAreaFilePath(dir, area.areaName, fileSuffix);
    files.push({ path, content: emitRustAdapterModule(plan) });
  }
  return files;
}

/** Built-in Canon emitter producing 100% `std`-only Rust Edition 2024 SpecAdapter factories (`rs-adapter`). */
export const rustAdapterEmitter: CanonEmitter = {
  id: 'rs-adapter',
  aliases: ['rust-adapter', 'rs-adapter-factory'],
  description: 'Rust Edition 2024 std-only SpecAdapter factories with HandleTracker and conditional GhostWitnesses',
  emitProgram(program: ProgramEnv, options?: Readonly<Record<string, unknown>>): readonly EmittedFile[] {
    return generateRustAdapterProgram(program, options);
  },
};
