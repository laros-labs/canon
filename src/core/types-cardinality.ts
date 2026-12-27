import { GRID_MAX_CARDINALITY, GRID_SET_ELEM_MAX_CARDINALITY, type SemType } from './types-core.ts';

/**
 * Computes exact finite cardinality per DESIGN.md §4.1 (`Set<U>` with `|U| <= 12`
 * and total grid parameter cardinality `<= 16,384`). Returns `null` if infinite,
 * recursive (`rec`), or exceeding the `|U| <= 12` / `16,384` caps.
 */
export function finiteCardinality(
  t: SemType,
  visited: Set<string> = new Set(),
  maxSetElem: number = GRID_SET_ELEM_MAX_CARDINALITY,
): number | null {
  switch (t.kind) {
    case 'error':
    case 'never':
    case 'unit':
      return 1;
    case 'bool':
      return 2;
    case 'enum':
    case 'subset':
    case 'lattice':
      return t.members.length;
    case 'int':
    case 'decimal':
    case 'interval':
    case 'timestamp':
    case 'duration':
    case 'opaque':
    case 'type_param':
    case 'string':
    case 'bytes':
    case 'refined':
    case 'state':
    case 'any_result':
    case 'list':
    case 'map':
    case 'atom':
    case 'entity':
      return null;
    case 'refined_alias':
      return finiteCardinality(t.base, visited, maxSetElem);
    case 'option': {
      const c = finiteCardinality(t.elem, visited, maxSetElem);
      if (c === null) return null;
      const total = 1 + c;
      return total <= GRID_MAX_CARDINALITY ? total : null;
    }
    case 'result': {
      const co = finiteCardinality(t.ok, visited, maxSetElem);
      const ce = finiteCardinality(t.err, visited, maxSetElem);
      if (co === null || ce === null) return null;
      const total = co + ce;
      return total <= GRID_MAX_CARDINALITY ? total : null;
    }
    case 'set': {
      const c = finiteCardinality(t.elem, visited, maxSetElem);
      if (c === null || c > maxSetElem) return null;
      const total = 2 ** c;
      return total <= GRID_MAX_CARDINALITY ? total : null;
    }
    case 'tuple': {
      let prod = 1;
      for (const el of t.elems) {
        const ec = finiteCardinality(el, visited, maxSetElem);
        if (ec === null) return null;
        prod *= ec;
        if (prod > GRID_MAX_CARDINALITY) return null;
      }
      return prod;
    }
    case 'record': {
      if (t.isRec) return null;
      const key = t.name !== undefined ? `rec:${t.area ?? ''}::${t.name}` : undefined;
      if (key !== undefined) {
        if (visited.has(key)) return null;
        visited.add(key);
      }
      let prod = 1;
      for (const ft of t.fields.values()) {
        const fc = finiteCardinality(ft, visited, maxSetElem);
        if (fc === null) {
          if (key !== undefined) visited.delete(key);
          return null;
        }
        prod *= fc;
        if (prod > GRID_MAX_CARDINALITY) {
          if (key !== undefined) visited.delete(key);
          return null;
        }
      }
      if (key !== undefined) visited.delete(key);
      return prod;
    }
    case 'union': {
      if (t.isRec) return null;
      const key = `union:${t.area}::${t.name}`;
      if (visited.has(key)) return null;
      visited.add(key);
      let sum = 0;
      for (const args of t.variants.values()) {
        let variantProd = 1;
        for (const arg of args) {
          const ac = finiteCardinality(arg, visited, maxSetElem);
          if (ac === null) {
            visited.delete(key);
            return null;
          }
          variantProd *= ac;
          if (sum + variantProd > GRID_MAX_CARDINALITY) {
            visited.delete(key);
            return null;
          }
        }
        sum += variantProd;
      }
      visited.delete(key);
      return sum;
    }
  }
}

export function isFiniteType(t: SemType, maxSetElem: number = GRID_SET_ELEM_MAX_CARDINALITY): boolean {
  if (t.kind === 'error' || t.kind === 'never') return true;
  return finiteCardinality(t, new Set(), maxSetElem) !== null;
}
