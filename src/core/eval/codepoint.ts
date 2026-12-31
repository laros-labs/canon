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

/**
 * Unicode scalar value (code-point) string slicing:
 * `n = len_cp(s)`, `lo = clamp(start, 0, n)`, `hi = clamp(end, lo, n)`, returning code points `[lo, hi)`.
 */
export function sliceCodePoints(s: string, start: bigint, end: bigint): string {
  const cps = Array.from(s);
  const n = BigInt(cps.length);
  const lo = start < 0n ? 0n : start > n ? n : start;
  const hi = end < lo ? lo : end > n ? n : end;
  return cps.slice(Number(lo), Number(hi)).join('');
}

/**
 * Unicode scalar value (code-point) substring search:
 * `n = len_cp(s)`, `start = max(0, fromCp)`. Returns `null` if `start > n`, `start` if `sub == ""`,
 * else first code-point index `>= start` where `sub` occurs in `s`, or `null`.
 */
export function indexOfCodePoints(s: string, sub: string, fromCp: bigint = 0n): bigint | null {
  const cps = Array.from(s);
  const n = BigInt(cps.length);
  const start = fromCp < 0n ? 0n : fromCp;
  if (start > n) return null;
  if (sub.length === 0) return start;
  const subCps = Array.from(sub);
  const m = subCps.length;
  const limit = cps.length - m;
  for (let i = Number(start); i <= limit; i++) {
    let match = true;
    for (let j = 0; j < m; j++) {
      if (cps[i + j] !== subCps[j]) {
        match = false;
        break;
      }
    }
    if (match) return BigInt(i);
  }
  return null;
}
