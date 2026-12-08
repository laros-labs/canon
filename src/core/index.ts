export const VERSION = '0.8.1-next.2';

export * from './adapter.ts';
export * from './adapter-step.ts';
export * from './lockdir.ts';
export * from './runtime/witness-replay.ts';
export * from './ast.ts';
export * from './ast-visit.ts';
export * from './checker.ts';
export * from './codegen.ts';
export * from './config.ts';
export * from './config-codec.ts';
export * from './decision.ts';
export * from './diagnostics.ts';
export * from './diff.ts';
export * from './emitter.ts';
export * from './env.ts';
export * from './evaluator.ts';
export * from './expr.ts';
export * from './formatter.ts';
export * from './hook.ts';
export * from './ir/index.ts';
export * from './lexer.ts';
export * from './parser.ts';
export * from './paths.ts';
export * from './resolver.ts';
export * from './runtime.ts';
export * from './target.ts';
export * from './task/index.ts';
export * from './tokens.ts';
export * from './types.ts';

import { tsOracleEmitter } from './codegen.ts';
import {
  EmitterRegistry,
  emitWithRegistry,
  type EmitProgramOptions,
  type TargetEmitOutput,
} from './emitter.ts';
import type { ProgramEnv } from './env.ts';

export function createDefaultEmitterRegistry(): EmitterRegistry {
  return new EmitterRegistry().register(tsOracleEmitter);
}

export const defaultEmitterRegistry: EmitterRegistry = createDefaultEmitterRegistry();

export function emitProgram(
  program: ProgramEnv,
  options?: EmitProgramOptions,
): readonly TargetEmitOutput[] {
  return emitWithRegistry(
    program,
    options?.registry ?? defaultEmitterRegistry,
    options,
  );
}
