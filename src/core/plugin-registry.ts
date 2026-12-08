export interface RegisteredPluginItem {
  readonly id: string;
  readonly aliases?: readonly string[];
}

export interface AliasRegistryConfig<T extends RegisteredPluginItem> {
  readonly kindLabel: string;
  readonly duplicateNoun: string;
  readonly invalidMessage: string;
  readonly isValid: (value: unknown) => value is T;
}

/**
 * Checks the shared `{ id, description?, aliases? }` plugin metadata shape.
 */
export function hasValidPluginIdentity(value: unknown): value is Record<string, unknown> {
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
  return true;
}

/**
 * Generic alias-aware plugin registry backing {@link EmitterRegistry} and {@link TargetRegistry}.
 */
export class AliasRegistry<T extends RegisteredPluginItem> {
  private readonly itemsById = new Map<string, T>();
  private readonly aliasToId = new Map<string, string>();
  private readonly config: AliasRegistryConfig<T>;

  constructor(config: AliasRegistryConfig<T>) {
    this.config = config;
  }

  register(item: T, options?: { readonly override?: boolean }): void {
    if (!this.config.isValid(item)) {
      throw new Error(this.config.invalidMessage);
    }
    const override = options?.override === true;
    const id = item.id;
    const aliases = [...new Set(item.aliases ?? [])].filter((a) => a !== id);

    const aliasOwner = this.aliasToId.get(id);
    if (aliasOwner !== undefined) {
      throw new Error(
        `${this.config.kindLabel} id "${id}" conflicts with existing alias for target "${aliasOwner}".`,
      );
    }
    if (!override && this.itemsById.has(id)) {
      throw new Error(
        `${this.config.kindLabel} ${this.config.duplicateNoun} "${id}" is already registered.`,
      );
    }

    for (const alias of aliases) {
      const existingOwner = this.itemsById.has(alias) ? alias : this.aliasToId.get(alias);
      if (existingOwner !== undefined && (!override || existingOwner !== id)) {
        throw new Error(
          `${this.config.kindLabel} alias "${alias}" for "${id}" conflicts with existing target "${existingOwner}".`,
        );
      }
    }

    if (override && this.itemsById.has(id)) {
      for (const [alias, owner] of [...this.aliasToId.entries()]) {
        if (owner === id) this.aliasToId.delete(alias);
      }
    }

    this.itemsById.set(id, item);
    for (const alias of aliases) {
      this.aliasToId.set(alias, id);
    }
  }

  get(idOrAlias: string): T | undefined {
    const direct = this.itemsById.get(idOrAlias);
    if (direct !== undefined) return direct;
    const mapped = this.aliasToId.get(idOrAlias);
    return mapped !== undefined ? this.itemsById.get(mapped) : undefined;
  }

  has(idOrAlias: string): boolean {
    return this.get(idOrAlias) !== undefined;
  }

  list(): readonly T[] {
    return [...this.itemsById.values()];
  }

  copyInto(target: AliasRegistry<T>): void {
    for (const item of this.itemsById.values()) {
      target.register(item);
    }
  }
}
