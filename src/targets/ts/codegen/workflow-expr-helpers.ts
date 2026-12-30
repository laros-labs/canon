/**
 * Emitted TypeScript runtime helpers for workflow `Set` operations and exact
 * scaled-BigInt `Decimal` arithmetic/comparison (zero binary float conversion).
 */

export function emitTsWfDecimalHelpers(): string[] {
  return [
    'function _decParse(s: string): { m: bigint; s: number } {',
    '  const t = s.trim(); const neg = t.startsWith("-");',
    '  const u = (neg || t.startsWith("+")) ? t.slice(1) : t;',
    '  const dot = u.indexOf("."); const ip = dot === -1 ? u : u.slice(0, dot); const fp = dot === -1 ? "" : u.slice(dot + 1);',
    '  const m = BigInt((ip + fp) || "0"); return { m: neg ? -m : m, s: fp.length };',
    '}',
    'function _decFmt(m: bigint, s: number): string {',
    '  const neg = m < 0n; const abs = neg ? -m : m; const raw = abs.toString().padStart(s + 1, "0");',
    '  const out = s === 0 ? raw : `${raw.slice(0, raw.length - s)}.${raw.slice(raw.length - s)}`;',
    '  return neg && abs !== 0n ? `-${out}` : out;',
    '}',
    'function _decAlign(a: string, b: string): [bigint, bigint, number] {',
    '  const pa = _decParse(a); const pb = _decParse(b); const s = Math.max(pa.s, pb.s);',
    '  return [pa.m * (10n ** BigInt(s - pa.s)), pb.m * (10n ** BigInt(s - pb.s)), s];',
    '}',
    'function _decCmp(a: string, b: string): number { const [x, y] = _decAlign(a, b); return x < y ? -1 : x > y ? 1 : 0; }',
    'function _decNeg(a: string): string { const p = _decParse(a); return _decFmt(-p.m, p.s); }',
    'function _decAdd(a: string, b: string): string { const [x, y, s] = _decAlign(a, b); return _decFmt(x + y, s); }',
    'function _decSub(a: string, b: string): string { const [x, y, s] = _decAlign(a, b); return _decFmt(x - y, s); }',
    'function _decMul(a: string, b: string): string { const pa = _decParse(a); const pb = _decParse(b); return _decFmt(pa.m * pb.m, pa.s + pb.s); }',
  ];
}

export function emitTsWfSetHelpers(used: ReadonlySet<string>): string[] {
  const lines: string[] = [];
  if (used.has('_wfCmp')) {
    lines.push(
      'function _wfCmp(a: unknown, b: unknown): number {',
      '  if (a === b) return 0;',
      '  if (typeof a === "bigint" && typeof b === "bigint") return a < b ? -1 : 1;',
      '  if (typeof a === "number" && typeof b === "number") return a < b ? -1 : 1;',
      '  if (typeof a === "string" && typeof b === "string") return a < b ? -1 : 1;',
      '  if (typeof a === "boolean" && typeof b === "boolean") return a ? 1 : -1;',
      '  const sa = String(a); const sb = String(b);',
      '  return sa < sb ? -1 : sa > sb ? 1 : 0;',
      '}',
    );
  }
  if (used.has('_wfSetSort')) {
    lines.push(
      'function _wfSetSort<T>(items: readonly T[]): readonly T[] {',
      '  const out: T[] = [];',
      '  for (const x of items) if (!out.some(y => _canonEq(x, y))) out.push(x);',
      '  return out.sort(_wfCmp);',
      '}',
    );
  }
  if (used.has('_wfSetHas')) {
    lines.push('function _wfSetHas<T>(set: readonly T[], item: T): boolean { return set.some(x => _canonEq(x, item)); }');
  }
  if (used.has('_wfSetUnion')) {
    lines.push('function _wfSetUnion<T>(a: readonly T[], b: readonly T[]): readonly T[] { return _wfSetSort([...a, ...b]); }');
  }
  if (used.has('_wfSetInter')) {
    lines.push('function _wfSetInter<T>(a: readonly T[], b: readonly T[]): readonly T[] { return a.filter(x => _wfSetHas(b, x)); }');
  }
  if (used.has('_wfSetDiff')) {
    lines.push('function _wfSetDiff<T>(a: readonly T[], b: readonly T[]): readonly T[] { return a.filter(x => !_wfSetHas(b, x)); }');
  }
  return lines;
}
