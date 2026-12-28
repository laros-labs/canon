/**
 * Single pure Core source of truth for identifier case conversions across specs,
 * codecs, codegen emitters, and target adapters.
 *
 * Pure module: zero `node:*`, `bun:*`, or `typescript` imports.
 */

/** Converts a Canon `snake_case` field name to `camelCase` (preserving leading `_`). */
export function snakeToCamel(name: string): string {
  return name.replace(/(?!^)_+([a-zA-Z0-9])/g, (_, ch: string) => ch.toUpperCase());
}

/** Converts `snake_case` (or `kebab-case`) to `PascalCase` (e.g. `foo_bar` -> `FooBar`). */
export function snakeToPascal(name: string): string {
  return name
    .split(/[_-]+/)
    .filter(s => s.length > 0)
    .map(s => s[0]!.toUpperCase() + s.slice(1))
    .join('');
}

/** Converts a `snake_case` Canon symbol name to `camelCase` while keeping leading/trailing `_` intact. */
export function toCamelFunctionName(name: string): string {
  const lead = name.match(/^_+/)?.[0] ?? '';
  const trail = name.slice(lead.length).match(/_+$/)?.[0] ?? '';
  const core = name.slice(lead.length, name.length - trail.length);
  if (core.length === 0) return name;
  const camel = core.replace(/_+([a-zA-Z0-9])/g, (_, ch: string) => ch.toUpperCase());
  return `${lead}${camel}${trail}`;
}

/** Converts `PascalCase` / `camelCase` to `snake_case` (e.g. `ModelProvider` -> `model_provider`). */
export function toSnakeCase(name: string): string {
  return name.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase();
}

/** Converts an area name (`snake_case` or `kebab-case`) to `PascalCase` for contract symbol prefixes. */
export function pascalAreaName(areaName: string): string {
  return (
    areaName
      .split(/[^A-Za-z0-9]+/)
      .filter(p => p.length > 0)
      .map(p => p.charAt(0).toUpperCase() + p.slice(1))
      .join('') || 'Area'
  );
}
