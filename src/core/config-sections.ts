import { CanonConfigError, isTomlTable, type TomlTable, type TomlValue } from './toml.ts';

export function asTable(val: TomlValue | undefined, name: string): TomlTable {
  if (val === undefined) return {};
  if (!isTomlTable(val)) {
    throw new CanonConfigError(`Expected [${name}] to be a TOML table.`);
  }
  return val;
}

export type TomlScalarKind = 'string' | 'opt_string' | 'boolean' | 'pos_int' | 'opt_pos_int' | 'seed_int';

export function readTomlScalar(val: TomlValue | undefined, path: string, kind: 'string', fallback: string): string;
export function readTomlScalar(val: TomlValue | undefined, path: string, kind: 'opt_string'): string | undefined;
export function readTomlScalar(val: TomlValue | undefined, path: string, kind: 'boolean', fallback: boolean): boolean;
export function readTomlScalar(val: TomlValue | undefined, path: string, kind: 'pos_int', fallback: number): number;
export function readTomlScalar(val: TomlValue | undefined, path: string, kind: 'opt_pos_int' | 'seed_int'): number | undefined;
export function readTomlScalar(
  val: TomlValue | undefined,
  path: string,
  kind: TomlScalarKind,
  fallback?: string | boolean | number,
): string | boolean | number | undefined {
  if (val === undefined) return fallback;
  if (kind === 'string' || kind === 'opt_string') {
    if (typeof val !== 'string') throw new CanonConfigError(`Expected "${path}" to be a string.`);
    return val;
  }
  if (kind === 'boolean') {
    if (typeof val !== 'boolean') throw new CanonConfigError(`Expected "${path}" to be a boolean.`);
    return val;
  }
  if (kind === 'seed_int') {
    if (typeof val !== 'number' || !Number.isSafeInteger(val)) {
      throw new CanonConfigError(`Expected "${path}" to be a safe integer.`);
    }
    return val;
  }
  if (typeof val !== 'number' || !Number.isInteger(val) || val < 1) {
    throw new CanonConfigError(`Expected "${path}" to be a positive integer.`);
  }
  return val;
}

export function asStringArray(
  val: TomlValue | undefined,
  path: string,
  fallback: readonly string[],
): readonly string[] {
  if (val === undefined) return fallback;
  if (!Array.isArray(val) || val.some((x) => typeof x !== 'string')) {
    throw new CanonConfigError(`Expected "${path}" to be an array of strings.`);
  }
  return val as readonly string[];
}

export function assertKnownKeys(
  table: TomlTable,
  allowed: ReadonlySet<string>,
  sectionName: string,
): void {
  for (const key of Object.keys(table)) {
    if (!allowed.has(key)) {
      throw new CanonConfigError(`Unknown canon.toml key "${sectionName ? `${sectionName}.` : ''}${key}".`);
    }
  }
}

export function parseRuleArray<T>(
  rawVal: TomlValue | undefined,
  fieldPath: string,
  allowedKeys: ReadonlySet<string>,
  mapRule: (table: TomlTable, itemPath: string) => T,
): T[] {
  if (rawVal === undefined) return [];
  if (!Array.isArray(rawVal)) {
    throw new CanonConfigError(`Expected "${fieldPath}" to be an array of inline tables.`);
  }
  return rawVal.map((item, i) => {
    const itemPath = `${fieldPath}[${i}]`;
    const ruleT = asTable(item, itemPath);
    assertKnownKeys(ruleT, allowedKeys, itemPath);
    return mapRule(ruleT, itemPath);
  });
}

export function validateBarrelFilename(raw: TomlValue | undefined): string | undefined {
  const barrel = readTomlScalar(raw, 'boundaries.barrel', 'opt_string');
  if (barrel === undefined) return undefined;
  if (barrel.length === 0 || barrel.includes('/') || barrel.includes('\\') || barrel === '.' || barrel === '..') {
    throw new CanonConfigError(
      `Invalid "boundaries.barrel = ${JSON.stringify(barrel)}": expected a basename like "index.ts" or "__init__.py".`,
    );
  }
  return barrel;
}
