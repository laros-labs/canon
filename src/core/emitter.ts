import { emittedPathOk, emittedPathsUnique } from './canon_registry.rules.canon.ts';
import type { AreaEnv, ProgramEnv } from './env.ts';
import { AliasRegistry, hasValidPluginIdentity } from './plugin-registry.ts';

/**
 * Per-area input passed to pluggable {@link CanonEmitter} implementations.
 */
export interface EmitContext {
  readonly area: AreaEnv;
  readonly program: ProgramEnv;
  readonly options?: Readonly<Record<string, unknown>>;
}

/**
 * Single generated file produced by an emitter relative to the output directory.
 */
export interface EmittedFile {
  readonly path: string;
  readonly content: string;
}

/**
 * Generic pluggable target-language emitter contract.
 *
 * Implementations must define a unique {@link id} and provide at least one of
 * {@link emitArea} (invoked per checked area) or {@link emitProgram} (invoked once
 * for the whole checked program).
 */
export interface CanonEmitter {
  readonly id: string;
  readonly description?: string;
  readonly aliases?: readonly string[];
  emitArea?(ctx: EmitContext): readonly EmittedFile[];
  emitProgram?(
    program: ProgramEnv,
    options?: Readonly<Record<string, unknown>>,
  ): readonly EmittedFile[];
}

export interface TargetEmitOutput {
  readonly targetId: string;
  readonly files: readonly EmittedFile[];
}

export interface EmitProgramOptions {
  readonly targets?: readonly (string | CanonEmitter)[];
  readonly registry?: EmitterRegistry;
  readonly targetOptions?: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
}

/**
 * Validates that an emitted file path is a safe relative POSIX path under `--out-dir`.
 */
export function validateEmittedPath(relPath: string): void {
  const segments = relPath.split('/');
  const hasDrive = /^[A-Za-z]:/.test(relPath);
  if (!relPath.endsWith('/') && !relPath.startsWith('/') && emittedPathOk(relPath, segments, hasDrive)) return;
  if (relPath.length === 0) {
    throw new Error('Emitted file path cannot be empty.');
  }
  if (relPath.includes('\0')) {
    throw new Error(`Emitted file path "${relPath}" cannot contain NUL bytes.`);
  }
  if (relPath.includes('\\')) {
    throw new Error(`Emitted file path "${relPath}" must use forward slashes ("/"), not backslashes.`);
  }
  if (relPath.startsWith('/')) {
    throw new Error(`Emitted file path "${relPath}" must be relative (cannot start with "/").`);
  }
  if (/^[A-Za-z]:/.test(relPath)) {
    throw new Error(`Emitted file path "${relPath}" must be relative (cannot contain a drive prefix).`);
  }
  if (relPath.endsWith('/')) {
    throw new Error(`Emitted file path "${relPath}" must name a file (cannot end with "/").`);
  }
  for (const seg of segments) {
    if (seg.length === 0 || seg === '.' || seg === '..') {
      throw new Error(
        `Emitted file path "${relPath}" contains invalid path segment "${seg}".`,
      );
    }
  }
}

/**
 * Runtime type guard verifying that an unknown value satisfies {@link CanonEmitter}.
 */
export function isCanonEmitter(value: unknown): value is CanonEmitter {
  if (!hasValidPluginIdentity(value)) return false;
  const hasArea = typeof value.emitArea === 'function';
  const hasProgram = typeof value.emitProgram === 'function';
  return hasArea || hasProgram;
}

/**
 * Registry of named {@link CanonEmitter} targets and their aliases.
 */
export class EmitterRegistry {
  private readonly inner = new AliasRegistry<CanonEmitter>({
    kindLabel: 'Emitter',
    duplicateNoun: 'target',
    invalidMessage:
      'Invalid CanonEmitter: expected non-empty string "id" and at least one of emitArea or emitProgram.',
    isValid: isCanonEmitter,
  });

  register(emitter: CanonEmitter, options?: { readonly override?: boolean }): this {
    this.inner.register(emitter, options);
    return this;
  }

  get(idOrAlias: string): CanonEmitter | undefined {
    return this.inner.get(idOrAlias);
  }

  has(idOrAlias: string): boolean {
    return this.inner.has(idOrAlias);
  }

  list(): readonly CanonEmitter[] {
    return this.inner.list();
  }

  clone(): EmitterRegistry {
    const copy = new EmitterRegistry();
    this.inner.copyInto(copy.inner);
    return copy;
  }
}

/**
 * Emits all requested targets for a checked {@link ProgramEnv} using the supplied registry.
 */
export function emitWithRegistry(
  program: ProgramEnv,
  registry: EmitterRegistry,
  options?: Omit<EmitProgramOptions, 'registry'>,
): readonly TargetEmitOutput[] {
  const requestedTargets = options?.targets ?? ['ts'];
  const resolvedEmitters: CanonEmitter[] = [];
  const seenTargetIds = new Set<string>();

  for (const target of requestedTargets) {
    let resolved: CanonEmitter;
    if (typeof target === 'string') {
      const found = registry.get(target);
      if (found === undefined) {
        const available = registry
          .list()
          .map((e) => e.id)
          .join(', ');
        throw new Error(
          `Unknown emitter target "${target}". Available target(s): ${available || '(none)'}.`,
        );
      }
      resolved = found;
    } else {
      if (!isCanonEmitter(target)) {
        throw new Error(
          'Invalid inline CanonEmitter: expected non-empty string "id" and at least one of emitArea or emitProgram.',
        );
      }
      resolved = target;
    }
    if (!seenTargetIds.has(resolved.id)) {
      seenTargetIds.add(resolved.id);
      resolvedEmitters.push(resolved);
    }
  }

  const seenPaths = new Map<string, string>();
  const outputs: TargetEmitOutput[] = [];

  for (const emitter of resolvedEmitters) {
    const targetOpts = options?.targetOptions?.[emitter.id];
    const targetFiles: EmittedFile[] = [];

    const recordFile = (file: EmittedFile): void => {
      validateEmittedPath(file.path);
      const prevTarget = seenPaths.get(file.path);
      if (prevTarget !== undefined) {
        throw new Error(
          `Duplicate emitted file path "${file.path}" produced by target "${emitter.id}" (already emitted by "${prevTarget}").`,
        );
      }
      seenPaths.set(file.path, emitter.id);
      targetFiles.push(file);
    };

    if (emitter.emitArea !== undefined) {
      for (const area of program.areaOrder) {
        for (const f of emitter.emitArea({
          area,
          program,
          ...(targetOpts !== undefined ? { options: targetOpts } : {}),
        })) {
          recordFile(f);
        }
      }
    }

    if (emitter.emitProgram !== undefined) {
      for (const f of emitter.emitProgram(program, targetOpts)) {
        recordFile(f);
      }
    }

    outputs.push({ targetId: emitter.id, files: targetFiles });
  }

  if (!emittedPathsUnique(outputs.flatMap((o) => o.files.map((f) => f.path)))) {
    throw new Error('Duplicate emitted file path.');
  }
  return outputs;
}
