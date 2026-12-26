import type { CanonEmitter, EmittedFile } from '../../core/emitter.ts';
import { isExternalArea, type ProgramEnv } from '../../core/env.ts';
import { lowerProgram } from '../../core/ir/lower.ts';
import { stripGhostIr } from '../../core/ir/strip-ghost.ts';
import { emitStoreAdapterHooksPy } from './codegen/store-adapter-hooks.ts';
import { emitStoreCommandsPy } from './codegen/store-commands.ts';
import { emitStoreInMemoryPy } from './codegen/store-inmemory.ts';
import { collectStoreAreaMeta, emitStoreTypesPy } from './codegen/store-types.ts';

export interface PyStoreEmitterConfig {
  readonly out_dir?: string;
  readonly pub_only?: boolean;
  readonly file_suffix?: string;
  readonly areas?: Readonly<Record<string, string>>;
  readonly int?: 'bigint' | 'number';
}

function readPyStoreConfig(options?: Readonly<Record<string, unknown>>): PyStoreEmitterConfig {
  const nested = options?.codegen;
  if (nested !== undefined && typeof nested === 'object' && nested !== null) {
    return nested as PyStoreEmitterConfig;
  }
  return (options ?? {}) as PyStoreEmitterConfig;
}

function joinDir(dir: string, file: string): string {
  const clean = dir.replace(/\/+$/, '');
  return clean.length > 0 ? `${clean}/${file}` : file;
}

/**
 * Generates the 4 Python 3.12+ StorePort & Track 4B AdapterHooks modules for
 * every logical area with `irArea.isStorePort === true`.
 *
 * Uses `stripGhostIr(lowerProgram(program))` for production `_store_canon.py`,
 * `_commands_canon.py`, and `_inmemory_canon.py`, and preserves unstripped IR
 * for `_adapter_hooks_canon.py`.
 */
export function generatePythonStoreFiles(program: ProgramEnv, options?: Readonly<Record<string, unknown>>): readonly EmittedFile[] {
  const cfg = readPyStoreConfig(options);
  const pubOnly = cfg.pub_only ?? true;
  const fileSuffix = cfg.file_suffix ?? '_store_canon.py';
  const fallbackOutDir = typeof options?.defaultOutDir === 'string' ? options.defaultOutDir : '';
  const defaultDir = cfg.out_dir ?? fallbackOutDir;

  const unstrippedProgram = lowerProgram(program);
  const strippedProgram = stripGhostIr(unstrippedProgram);

  const files: EmittedFile[] = [];
  for (const area of program.areaOrder) {
    if (isExternalArea(area)) continue;
    const unstrippedIrArea = unstrippedProgram.areas.get(area.areaName);
    const strippedIrArea = strippedProgram.areas.get(area.areaName);
    if (unstrippedIrArea === undefined || strippedIrArea === undefined) continue;
    if (unstrippedIrArea.isStorePort !== true) continue;

    const meta = collectStoreAreaMeta(area, strippedIrArea, unstrippedIrArea, program, fileSuffix);
    const dir = cfg.areas?.[area.areaName] ?? defaultDir;

    files.push(
      { path: joinDir(dir, meta.storeFileName), content: emitStoreTypesPy(meta, program) },
      { path: joinDir(dir, meta.commandsFileName), content: emitStoreCommandsPy(meta, program, pubOnly) },
      { path: joinDir(dir, meta.inmemoryFileName), content: emitStoreInMemoryPy(meta, program) },
      { path: joinDir(dir, meta.adapterHooksFileName), content: emitStoreAdapterHooksPy(meta, program) },
    );
  }
  return files;
}

/** Built-in Canon emitter producing Python 3.12+ StorePort, commands, InMemory store, and Track 4B AdapterHooks (`py-store`). */
export const pythonStoreEmitter: CanonEmitter = {
  id: 'py-store',
  aliases: ['python-store', 'py-storeport'],
  description: 'Python 3.12+ StorePort Protocol, async commands, InMemory store, and AdapterHooks',
  emitProgram(program: ProgramEnv, options?: Readonly<Record<string, unknown>>): readonly EmittedFile[] {
    return generatePythonStoreFiles(program, options);
  },
};
