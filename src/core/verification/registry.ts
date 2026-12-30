/**
 * Alias-aware registry for pluggable {@link VerificationBackend} implementations.
 *
 * Built on {@link AliasRegistry} alongside `EmitterRegistry` and `TargetRegistry`.
 * Pure module — zero `node:*`, `bun:*`, or `typescript` imports.
 */

import { AliasRegistry } from '../plugin-registry.ts';
import { nativeVerificationBackend } from './native-backend.ts';
import {
  backendSupportsCapability,
  isVerificationBackend,
  type VerificationBackend,
  type VerificationCapability,
} from './types.ts';

export const NATIVE_BACKEND_ID = 'native';

/**
 * Registry of named {@link VerificationBackend} plugins and their aliases.
 */
export class VerificationBackendRegistry {
  private readonly inner = new AliasRegistry<VerificationBackend>({
    kindLabel: 'VerificationBackend',
    duplicateNoun: 'backend',
    invalidMessage:
      'Invalid VerificationBackend: expected non-empty string "id", non-empty valid "capabilities", and at least one of verifySync or verify.',
    isValid: isVerificationBackend,
  });

  register(backend: VerificationBackend, options?: { readonly override?: boolean }): this {
    this.inner.register(backend, options);
    return this;
  }

  get(idOrAlias: string): VerificationBackend | undefined {
    return this.inner.get(idOrAlias);
  }

  has(idOrAlias: string): boolean {
    return this.inner.has(idOrAlias);
  }

  list(): readonly VerificationBackend[] {
    return this.inner.list();
  }

  listByCapability(
    capability: VerificationCapability,
    options?: { readonly excludeIds?: readonly string[]; readonly syncOnly?: boolean },
  ): readonly VerificationBackend[] {
    const excluded = options?.excludeIds !== undefined ? new Set(options.excludeIds) : undefined;
    return this.inner.list().filter(b => {
      if (excluded !== undefined && excluded.has(b.id)) return false;
      if (options?.syncOnly === true && typeof b.verifySync !== 'function') return false;
      return backendSupportsCapability(b, capability);
    });
  }

  /**
   * Resolves the best registered solver backend for `capability`, honoring `preferredId`
   * when supplied and optionally skipping the native fast-path backend.
   */
  findSolverFor(
    capability: VerificationCapability,
    options?: { readonly preferredId?: string; readonly excludeNative?: boolean; readonly syncOnly?: boolean },
  ): VerificationBackend | undefined {
    const excludeNative = options?.excludeNative ?? true;
    if (options?.preferredId !== undefined) {
      const preferred = this.get(options.preferredId);
      if (
        preferred !== undefined &&
        (!excludeNative || preferred.id !== NATIVE_BACKEND_ID) &&
        backendSupportsCapability(preferred, capability) &&
        (options.syncOnly !== true || typeof preferred.verifySync === 'function')
      ) {
        return preferred;
      }
      return undefined;
    }
    const candidates = this.listByCapability(capability, {
      ...(excludeNative ? { excludeIds: [NATIVE_BACKEND_ID] } : {}),
      ...(options?.syncOnly === true ? { syncOnly: true } : {}),
    });
    return candidates[0];
  }

  clone(): VerificationBackendRegistry {
    const copy = new VerificationBackendRegistry();
    this.inner.copyInto(copy.inner);
    return copy;
  }
}

/** Creates a fresh {@link VerificationBackendRegistry} pre-registered with the native Canon backend. */
export function createDefaultVerificationBackendRegistry(
  nativeBackend: VerificationBackend = nativeVerificationBackend,
): VerificationBackendRegistry {
  return new VerificationBackendRegistry().register(nativeBackend);
}

export const defaultVerificationBackendRegistry: VerificationBackendRegistry = createDefaultVerificationBackendRegistry();
