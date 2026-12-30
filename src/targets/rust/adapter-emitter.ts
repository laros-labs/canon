/**
 * Canon `rust-adapter` emitter (`emitProgram`-only).
 *
 * Emits 100% `std`-only Edition 2024 `<area>.adapter.canon.rs` modules communicating
 * via `WireValue` JSON IPC with `HandleTracker`, F02 pre-`BTreeMap` collision checks,
 * F10 type-directed value remapping, conditional `GhostWitnesses<Driver>`, and
 * `E506`-before-`E509` / `E510` enforcement.
 */

import type { EmittedFile } from '../../core/emitter.ts';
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
  const fileSuffix = cfg.file_suffix ?? DEFAULT_RS_ADAPTER_FILE_SUFFIX;
  const fallbackOutDir = typeof options?.defaultOutDir === 'string' ? options.defaultOutDir : '';
  const defaultDir = cfg.out_dir ?? fallbackOutDir;

  const fullProgram = lowerProgram(program);
  const files: EmittedFile[] = [];
  for (const area of program.areaOrder) {
    if (isExternalArea(area)) continue;
    const irArea = fullProgram.areas.get(area.areaName);
    if (irArea === undefined) continue;
    const hasPub = area.spec.decls.some(d => (d.kind === 'ActionDecl' || d.kind === 'QueryDecl') && d.isPub === true);
    const pubOnly = cfg.exports === 'pub_only' || hasPub;
    const plan = collectAdapterAreaPlan(area, irArea, program, pubOnly);
    const dir = cfg.areas?.[area.areaName] ?? defaultDir;
    const path = rsAreaFilePath(dir, area.areaName, fileSuffix);
    files.push({ path, content: emitRustAdapterModule(plan) });
  }
  return files;
}
