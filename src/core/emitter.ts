import type { AreaEnv, ProgramEnv } from './env.ts';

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
  const segments = relPath.split('/');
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
  if (value === null || typeof value !== 'object') return false;
  const obj = value as Record<string, unknown>;
  if (typeof obj.id !== 'string' || obj.id.trim().length === 0) return false;
  if (obj.description !== undefined && typeof obj.description !== 'string') return false;
  if (obj.aliases !== undefined) {
    if (!Array.isArray(obj.aliases)) return false;
    for (const a of obj.aliases) {
      if (typeof a !== 'string' || a.trim().length === 0) return false;
    }
  }
  const hasArea = typeof obj.emitArea === 'function';
  const hasProgram = typeof obj.emitProgram === 'function';
  return hasArea || hasProgram;
}

/**
 * Registry of named {@link CanonEmitter} targets and their aliases.
 */
export class EmitterRegistry {
  private readonly emittersById = new Map<string, CanonEmitter>();
  private readonly aliasToId = new Map<string, string>();

  register(emitter: CanonEmitter, options?: { readonly override?: boolean }): this {
    if (!isCanonEmitter(emitter)) {
      throw new Error(
        'Invalid CanonEmitter: expected non-empty string "id" and at least one of emitArea or emitProgram.',
      );
    }
    const override = options?.override === true;
    const id = emitter.id;
    const aliases = [...new Set(emitter.aliases ?? [])].filter((a) => a !== id);

    const aliasOwner = this.aliasToId.get(id);
    if (aliasOwner !== undefined) {
      throw new Error(
        `Emitter id "${id}" conflicts with existing alias for target "${aliasOwner}".`,
      );
    }
    if (!override && this.emittersById.has(id)) {
      throw new Error(`Emitter target "${id}" is already registered.`);
    }

    for (const alias of aliases) {
      const existingOwner = this.emittersById.has(alias)
        ? alias
        : this.aliasToId.get(alias);
      if (existingOwner !== undefined && (!override || existingOwner !== id)) {
        throw new Error(
          `Emitter alias "${alias}" for "${id}" conflicts with existing target "${existingOwner}".`,
        );
      }
    }

    if (override && this.emittersById.has(id)) {
      for (const [alias, owner] of [...this.aliasToId.entries()]) {
        if (owner === id) this.aliasToId.delete(alias);
      }
    }

    this.emittersById.set(id, emitter);
    for (const alias of aliases) {
      this.aliasToId.set(alias, id);
    }
    return this;
  }

  get(idOrAlias: string): CanonEmitter | undefined {
    const direct = this.emittersById.get(idOrAlias);
    if (direct !== undefined) return direct;
    const mapped = this.aliasToId.get(idOrAlias);
    return mapped !== undefined ? this.emittersById.get(mapped) : undefined;
  }

  has(idOrAlias: string): boolean {
    return this.get(idOrAlias) !== undefined;
  }

  list(): readonly CanonEmitter[] {
    return [...this.emittersById.values()];
  }

  clone(): EmitterRegistry {
    const copy = new EmitterRegistry();
    for (const emitter of this.emittersById.values()) {
      copy.register(emitter);
    }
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

  return outputs;
}
