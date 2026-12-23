/**
 * Unicode scalar value (code-point) string comparison for Canon 0.9.
 * Avoids UTF-16 surrogate-pair ordering inversions between BMP (e.g. U+FF00)
 * and astral characters (e.g. U+1F600), matching Python str ordering.
 */

export function cmpCodePoint(a: string, b: string): -1 | 0 | 1 {
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    const cpA = a.codePointAt(i)!;
    const cpB = b.codePointAt(j)!;
    if (cpA !== cpB) return cpA < cpB ? -1 : 1;
    i += cpA > 0xffff ? 2 : 1;
    j += cpB > 0xffff ? 2 : 1;
  }
  if (i < a.length) return 1;
  if (j < b.length) return -1;
  return 0;
}

export function minCodePoint(a: string, b: string): string {
  return cmpCodePoint(a, b) <= 0 ? a : b;
}

export function maxCodePoint(a: string, b: string): string {
  return cmpCodePoint(a, b) >= 0 ? a : b;
}
