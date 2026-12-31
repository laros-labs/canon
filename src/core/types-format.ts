/**
 * Formatting, alias unwrapping, and structural equality helpers for `SemType`.
 *
 * Pure module (zero `node:` / `bun:` / `typescript` imports).
 */

import type { SemType } from './types-core.ts';

export function unwrapType(t: SemType): SemType {
  let cur = t;
  while (cur.kind === 'refined_alias') {
    cur = cur.base;
  }
  return cur;
}

export function formatSemType(t: SemType, seen?: ReadonlySet<string>): string {
  if (seen !== undefined && 'name' in t && typeof t.name === 'string') {
    const key = `${t.kind}:${'area' in t ? t.area : ''}:${t.name}`;
    if (seen.has(key)) return t.name;
  }
  switch (t.kind) {
    case 'error':
      return '<error>';
    case 'never':
      return '<never>';
    case 'unit':
      return 'Unit';
    case 'bool':
      return 'Bool';
    case 'int':
      return 'Int';
    case 'decimal':
      return `Decimal(${t.precision}, ${t.scale})`;
    case 'timestamp':
      return 'Timestamp';
    case 'duration':
      return 'Duration';
    case 'string':
      return 'String';
    case 'bytes':
      return t.lenBounds !== undefined ? `Bytes(len: ${t.lenBounds.min}..${t.lenBounds.max})` : 'Bytes';
    case 'state':
      return 'state';
    case 'any_result':
      return 'AnyResult';
    case 'enum':
    case 'lattice':
    case 'type_param':
    case 'atom':
    case 'entity':
    case 'refined_alias':
      return t.name;
    case 'opaque':
      return t.displayName ?? t.name;
    case 'union':
      return t.displayName ?? t.name;
    case 'tuple':
      return `(${t.elems.map(el => formatSemType(el, seen)).join(', ')})`;
    case 'subset':
      return t.isInline ? `${t.parentEnum.name}(${t.members.join(', ')})` : t.name;
    case 'refined': {
      if (t.base === 'int') return `Int(${t.min}..${t.max})`;
      const parts: string[] = [];
      if (t.min > 0 || t.max < Number.MAX_SAFE_INTEGER) parts.push(`len: ${t.min}..${t.max}`);
      if (t.alphabet !== undefined) parts.push(`alphabet: ${t.alphabet}`);
      if (t.format !== undefined) parts.push(`format: ${t.format}`);
      if (t.pattern !== undefined) parts.push(`pattern: ${JSON.stringify(t.pattern)}`);
      if (t.sample !== undefined) parts.push(`sample: [${t.sample.map(s => JSON.stringify(s)).join(', ')}]`);
      return parts.length > 0 ? `String(${parts.join(', ')})` : `String(len: ${t.min}..${t.max})`;
    }
    case 'record': {
      if (t.displayName !== undefined) return t.displayName;
      if (t.name !== undefined) return t.name;
      return `{ ${[...t.fields.entries()].map(([k, v]) => `${k}: ${formatSemType(v)}`).join(', ')} }`;
    }
    case 'option':
      return `Option<${formatSemType(t.elem)}>`;
    case 'result':
      return `Result<${formatSemType(t.ok)}, ${formatSemType(t.err)}>`;
    case 'set':
      return `Set<${formatSemType(t.elem)}>`;
    case 'list':
      return t.lenBounds !== undefined
        ? `List<${formatSemType(t.elem)}>(len: ${t.lenBounds.min}..${t.lenBounds.max})`
        : `List<${formatSemType(t.elem)}>`;
    case 'interval':
      return `Interval<${formatSemType(t.elem)}>`;
    case 'map':
      return t.lenBounds !== undefined
        ? `Map<${formatSemType(t.key, seen)}, ${formatSemType(t.value, seen)}>(len: ${t.lenBounds.min}..${t.lenBounds.max})`
        : `Map<${formatSemType(t.key, seen)}, ${formatSemType(t.value, seen)}>`;
  }
}

export function typeEquals(a: SemType, b: SemType, seen?: ReadonlySet<string>): boolean {
  if (a === b) return true;
  if (a.kind !== b.kind) return false;
  if (seen !== undefined && 'name' in a && typeof a.name === 'string' && 'name' in b && typeof b.name === 'string') {
    const key = `${a.kind}:${a.name}=${b.name}`;
    if (seen.has(key)) return true;
  }
  switch (a.kind) {
    case 'error':
    case 'never':
    case 'unit':
    case 'bool':
    case 'int':
    case 'timestamp':
    case 'duration':
    case 'string':
    case 'state':
    case 'any_result':
      return true;
    case 'bytes': {
      const other = b as typeof a;
      if (a.lenBounds === undefined && other.lenBounds === undefined) return true;
      if (a.lenBounds === undefined || other.lenBounds === undefined) return false;
      return a.lenBounds.min === other.lenBounds.min && a.lenBounds.max === other.lenBounds.max;
    }
    case 'type_param':
      return a.name === (b as typeof a).name;
    case 'decimal': {
      const other = b as typeof a;
      return a.precision === other.precision && a.scale === other.scale;
    }
    case 'tuple': {
      const other = b as typeof a;
      return a.elems.length === other.elems.length && a.elems.every((el, i) => typeEquals(el, other.elems[i]!));
    }
    case 'enum':
    case 'lattice':
    case 'opaque':
    case 'union':
    case 'atom':
    case 'entity':
    case 'refined_alias': {
      const other = b as typeof a;
      return a.area === other.area && a.name === other.name;
    }
    case 'subset': {
      const other = b as typeof a;
      if (!a.isInline && !other.isInline) {
        return a.area === other.area && a.name === other.name;
      }
      if (a.parentEnum.area !== other.parentEnum.area || a.parentEnum.name !== other.parentEnum.name) {
        return false;
      }
      if (a.members.length !== other.members.length) return false;
      const setB = new Set(other.members);
      return a.members.every(m => setB.has(m));
    }
    case 'refined': {
      const other = b as typeof a;
      return (
        a.base === other.base &&
        a.min === other.min &&
        a.max === other.max &&
        (a.base === 'int' ||
          ((a.alphabet ?? 'utf8') === (other.alphabet ?? 'utf8') && a.format === other.format && a.pattern === other.pattern))
      );
    }
    case 'record': {
      const other = b as typeof a;
      if (a.name !== undefined || other.name !== undefined) {
        return a.area === other.area && a.name === other.name;
      }
      if (a.fields.size !== other.fields.size) return false;
      for (const [k, v] of a.fields) {
        const ov = other.fields.get(k);
        if (ov === undefined || !typeEquals(v, ov)) return false;
      }
      return true;
    }
    case 'option':
      return typeEquals(a.elem, (b as typeof a).elem);
    case 'result': {
      const other = b as typeof a;
      return typeEquals(a.ok, other.ok) && typeEquals(a.err, other.err);
    }
    case 'set':
      return typeEquals(a.elem, (b as typeof a).elem);
    case 'interval':
      return typeEquals(a.elem, (b as typeof a).elem);
    case 'list': {
      const other = b as typeof a;
      if (!typeEquals(a.elem, other.elem)) return false;
      if (a.lenBounds === undefined && other.lenBounds === undefined) return true;
      if (a.lenBounds === undefined || other.lenBounds === undefined) return false;
      return a.lenBounds.min === other.lenBounds.min && a.lenBounds.max === other.lenBounds.max;
    }
    case 'map': {
      const other = b as typeof a;
      if (!typeEquals(a.key, other.key) || !typeEquals(a.value, other.value)) return false;
      if (a.lenBounds === undefined && other.lenBounds === undefined) return true;
      if (a.lenBounds === undefined || other.lenBounds === undefined) return false;
      return a.lenBounds.min === other.lenBounds.min && a.lenBounds.max === other.lenBounds.max;
    }
  }
}
