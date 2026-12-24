import { PY_SYNTAX_KEYWORDS } from '../codegen/context.ts';

export const pySafeStem = (raw: string): string => {
  const clean = raw.replace(/[^A-Za-z0-9_]/g, '_');
  return clean.length === 0 || /^[0-9]/.test(clean) ? `_${clean}` : clean;
};

export const pySafeIdent = (raw: string): string => {
  const clean = pySafeStem(raw);
  return PY_SYNTAX_KEYWORDS.has(clean) ? `${clean}_` : clean;
};

export const entityKeyStr = (area: string, name: string): string => `${area}::${name}`;

export const toPascal = (raw: string): string => {
  const parts = raw.split(/[^A-Za-z0-9]+/).filter(p => p.length > 0);
  return parts.length === 0 ? 'Item' : parts.map(p => p[0]!.toUpperCase() + p.slice(1)).join('');
};

export const toSnake = (raw: string): string => {
  const s = raw
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/[^A-Za-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .toLowerCase();
  return pySafeIdent(s.length === 0 ? 'item' : s);
};
