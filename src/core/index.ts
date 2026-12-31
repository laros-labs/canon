export const VERSION = '1.0.0-rc4';

export { codecForTypeEntry } from './app-codec.ts';
export {
  applyHygieneDenyList,
  attachCloneMembers,
  attachContractRatchetKey,
  attachSpecHygieneRatchetKey,
  getCloneMembers,
  getContractRatchetKey,
  getSpecHygieneRatchetKey,
} from './hygiene-ratchet.ts';

export * from './adapter.ts';
export * from './adapter-step.ts';
export * from './lockdir.ts';
export * from './runtime/coverage-witness.ts';
export * from './runtime/witness-decode.ts';
export * from './runtime/witness-replay.ts';
export * from './runtime/witness-trace.ts';
export * from './ast.ts';
export * from './ast-visit.ts';
export * from './checker.ts';
export * from './codegen-auto.ts';
export * from './config.ts';
export * from './config-codec.ts';
export * from './config-codegen.ts';
export * from './coverage-summary.ts';
export * from './fuzz-corpus.ts';
export * from './mutation-plan.ts';
export * from './decision.ts';
export * from './doc-routing.ts';
export * from './diagnostics.ts';
export * from './diff.ts';
export * from './emitter.ts';
export * from './env.ts';
export * from './evaluator.ts';
export * from './expr.ts';
export * from './formatter.ts';
export * from './generated-lock.ts';
export * from './hook.ts';
export * from './hygiene-canon.ts';
export * from './hygiene-ratchet.ts';
export * from './hygiene-secrets.ts';
export * from './code-hygiene/code-ast.ts';
export * from './code-hygiene/code-egraph.ts';
export * from './code-hygiene/code-twins-and-tests.ts';
export * from './code-hygiene/code-pragmas.ts';
export * from './code-hygiene/adapter-lints.ts';
export {
  effectiveCodeHygieneMode,
  effectiveSpecHygieneMode,
  hasAnyCodeHygieneEnabled,
  isCodeHygieneAllowlisted,
  isDiagnosticCodeDenied,
  isValidHygieneDenyEntry,
} from './config-hygiene.ts';
export * from './law-coverage.ts';
export * from './law-obligations.ts';
export * from './ir/index.ts';
export * from './lexer.ts';
export * from './naming.ts';
export * from './parser.ts';
export * from './paths.ts';
export * from './pub-reach.ts';
export * from './resolver.ts';
export * from './runtime.ts';
export * from './sourcemap.ts';
export * from './span-files.ts';
export * from './string-formats.ts';
export * from './target.ts';
export * from './task/index.ts';
export * from './tokens.ts';
export * from './types.ts';
export * from './verification/index.ts';
export * from './smt/index.ts';

import { EmitterRegistry, emitWithRegistry, type EmitProgramOptions, type TargetEmitOutput } from './emitter.ts';
import type { ProgramEnv } from './env.ts';

export function createDefaultEmitterRegistry(): EmitterRegistry {
  return new EmitterRegistry();
}

export const defaultEmitterRegistry: EmitterRegistry = createDefaultEmitterRegistry();

export function emitProgram(program: ProgramEnv, options?: EmitProgramOptions): readonly TargetEmitOutput[] {
  const registry = options?.registry ?? defaultEmitterRegistry;
  const targets = options?.targets ?? ['ts'];
  if (options?.registry === undefined && registry.list().length === 0 && targets.some(t => typeof t === 'string')) {
    throw new Error(
      'emitProgram() requires an explicit EmitterRegistry (or inline CanonEmitter targets) because @laros/canon core is target-agnostic. Register built-in emitters (ts, js, python, rust, json-schema, markdown) or a custom CanonEmitter on an EmitterRegistry and pass { registry }.',
    );
  }
  return emitWithRegistry(program, registry, options);
}
