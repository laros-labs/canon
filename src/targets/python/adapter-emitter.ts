import type { EmittedFile } from '../../core/emitter.ts';
import type { ProgramEnv } from '../../core/env.ts';
import { buildPythonAdapterFiles, type PyAdapterCodegenOptions } from './codegen/adapter-factory.ts';

export type { PyAdapterCodegenOptions };

/**
 * Generates general Python 3.12+ adapter factory modules (`<area>_adapter_canon.py`)
 * for every area in `program`. Works for keyed or unkeyed, stateless or stateful areas,
 * with conditional `ghost_witnesses` enforcement.
 */
export function generatePythonAdapterProgram(program: ProgramEnv, options?: Readonly<Record<string, unknown>>): readonly EmittedFile[] {
  return buildPythonAdapterFiles(program, options);
}
