/**
 * Canon `ts-adapter` emitter (`emitProgram`-only).
 *
 * Emits `<area>.adapter.canon.ts` for every Canon area — keyed or unkeyed,
 * stateless or stateful, with conditional `ghostWitnesses` when ghost fields exist.
 */

import type { CodecOptions } from '../../core/config-codec.ts';
import type { CanonEmitter, EmittedFile } from '../../core/emitter.ts';
import type { ProgramEnv } from '../../core/env.ts';
import { lowerProgram } from '../../core/ir/lower.ts';
import {
  DEFAULT_TS_ADAPTER_FILE_SUFFIX,
  emitGeneralAdapterFile,
  type TsAdapterCodegenOptions,
} from './codegen/adapter-factory.ts';
import { storeAreaDir, storeAreaFilePath } from './codegen/store-types.ts';

export type { TsAdapterCodegenOptions };

function resolveAdapterCfg(options?: Readonly<Record<string, unknown>>): TsAdapterCodegenOptions | undefined {
  return (options?.codegen as TsAdapterCodegenOptions | undefined) ?? (options?.ts_adapter as TsAdapterCodegenOptions | undefined);
}

/** Generates `<area>.adapter.canon.ts` files across a Canon `ProgramEnv`. */
export function generateTsAdapterProgram(
  program: ProgramEnv,
  options?: Readonly<Record<string, unknown>>,
): readonly EmittedFile[] {
  const cfg = resolveAdapterCfg(options);
  const manifestCodec = options?.codec as CodecOptions | undefined;
  const defaultOutDir = typeof options?.defaultOutDir === 'string' ? options.defaultOutDir : '';
  const suffix = cfg?.file_suffix ?? DEFAULT_TS_ADAPTER_FILE_SUFFIX;
  const fullProgram = lowerProgram(program);

  const files: EmittedFile[] = [];
  for (const area of program.areaOrder) {
    const fullIrArea = fullProgram.areas.get(area.areaName);
    if (fullIrArea === undefined) continue;
    const dir = storeAreaDir(area.areaName, cfg, defaultOutDir);
    files.push({
      path: storeAreaFilePath(dir, area.areaName, suffix),
      content: emitGeneralAdapterFile(area, fullIrArea, program, manifestCodec, cfg),
    });
  }
  return files;
}

/** Built-in Canon emitter producing general TypeScript SpecAdapter factories (`ts-adapter`). */
export const tsAdapterEmitter: CanonEmitter = {
  id: 'ts-adapter',
  aliases: ['adapter', 'ts-adapter-factory'],
  description: 'General TypeScript SpecAdapter factories for any keyed or unkeyed Canon area',
  emitProgram(program: ProgramEnv, options?: Readonly<Record<string, unknown>>): readonly EmittedFile[] {
    return generateTsAdapterProgram(program, options);
  },
};
