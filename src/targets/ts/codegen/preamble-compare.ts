/** Emits canonical UTF-32, handle, structural equality, and sorting runtime helpers. */
export function emitPreambleCompare(lines: string[], decimalRuntime: 'builtin' | 'metior' = 'builtin'): void {
  if (decimalRuntime === 'metior') {
    lines.push('function _isMetiorDec(v: unknown): v is Dec {');
    lines.push("  return typeof v === 'object' && v !== null && 's' in v && 'e' in v && Array.isArray((v as { readonly d?: unknown }).d);");
    lines.push('}');
    lines.push('');
  }
  lines.push('export function compareCodePoints(a: string, b: string): number {');
  lines.push('  const iterA = a[Symbol.iterator]();');
  lines.push('  const iterB = b[Symbol.iterator]();');
  lines.push('  while (true) {');
  lines.push('    const nA = iterA.next();');
  lines.push('    const nB = iterB.next();');
  lines.push('    if (nA.done && nB.done) return 0;');
  lines.push('    if (nA.done) return -1;');
  lines.push('    if (nB.done) return 1;');
  lines.push('    const cpA = nA.value.codePointAt(0)!;');
  lines.push('    const cpB = nB.value.codePointAt(0)!;');
  lines.push('    if (cpA !== cpB) return cpA - cpB;');
  lines.push('  }');
  lines.push('}');
  lines.push('');
  lines.push('const HANDLE_RE = /^([A-Za-z_][A-Za-z0-9_]*)#([1-9][0-9]*)$/;');
  lines.push('');
  lines.push('export function compareHandles(a: string, b: string): number {');
  lines.push('  const ma = HANDLE_RE.exec(a);');
  lines.push('  const mb = HANDLE_RE.exec(b);');
  lines.push('  if (ma !== null && mb !== null) {');
  lines.push('    const kc = compareCodePoints(ma[1]!, mb[1]!);');
  lines.push('    return kc !== 0 ? kc : Number(ma[2]) - Number(mb[2]);');
  lines.push('  }');
  lines.push('  return compareCodePoints(a, b);');
  lines.push('}');
  lines.push('');
  lines.push('export function compareBigInt(a: bigint, b: bigint): number {');
  lines.push('  return a < b ? -1 : a > b ? 1 : 0;');
  lines.push('}');
  lines.push('');
  lines.push('function typeTag(v: unknown): number {');
  lines.push('  if (v === undefined) return 0;');
  lines.push('  if (v === null) return 1;');
  lines.push("  if (typeof v === 'boolean') return 2;");
  lines.push("  if (typeof v === 'bigint') return 3;");
  lines.push("  if (typeof v === 'number') return 4;");
  lines.push("  if (typeof v === 'string') return 5;");
  lines.push('  if (Array.isArray(v)) return 6;');
  lines.push('  if (v instanceof Map) return 7;');
  lines.push('  if (v instanceof Uint8Array) return 9;');
  lines.push('  return 8;');
  lines.push('}');
  lines.push('');
  lines.push('export function canonCompare(a: unknown, b: unknown): number {');
  lines.push('  if (a === b) return 0;');
  lines.push('  const ta = typeTag(a);');
  lines.push('  const tb = typeTag(b);');
  lines.push('  if (ta !== tb) return ta - tb;');
  lines.push('  switch (ta) {');
  lines.push('    case 0: case 1: return 0;');
  lines.push('    case 2: return (a ? 1 : 0) - (b ? 1 : 0);');
  lines.push('    case 3: return (a as bigint) < (b as bigint) ? -1 : (a as bigint) > (b as bigint) ? 1 : 0;');
  lines.push('    case 4: return (a as number) - (b as number);');
  lines.push('    case 5:');
  lines.push('      return compareCodePoints(a as string, b as string);');
  lines.push('    case 6: {');
  lines.push('      const aa = a as readonly unknown[];');
  lines.push('      const ab = b as readonly unknown[];');
  lines.push('      const len = Math.min(aa.length, ab.length);');
  lines.push('      for (let i = 0; i < len; i++) {');
  lines.push('        const c = canonCompare(aa[i], ab[i]);');
  lines.push('        if (c !== 0) return c;');
  lines.push('      }');
  lines.push('      return aa.length - ab.length;');
  lines.push('    }');
  lines.push('    case 7: {');
  lines.push('      const ma = [...(a as ReadonlyMap<unknown, unknown>).entries()].sort((x, y) => canonCompare(x[0], y[0]));');
  lines.push('      const mb = [...(b as ReadonlyMap<unknown, unknown>).entries()].sort((x, y) => canonCompare(x[0], y[0]));');
  lines.push('      const len = Math.min(ma.length, mb.length);');
  lines.push('      for (let i = 0; i < len; i++) {');
  lines.push('        const kc = canonCompare(ma[i]![0], mb[i]![0]);');
  lines.push('        if (kc !== 0) return kc;');
  lines.push('        const vc = canonCompare(ma[i]![1], mb[i]![1]);');
  lines.push('        if (vc !== 0) return vc;');
  lines.push('      }');
  lines.push('      return ma.length - mb.length;');
  lines.push('    }');
  lines.push('    case 9: {');
  lines.push('      const ba = a as Uint8Array;');
  lines.push('      const bb = b as Uint8Array;');
  lines.push('      const len = Math.min(ba.byteLength, bb.byteLength);');
  lines.push('      for (let i = 0; i < len; i++) {');
  lines.push('        const d = (ba[i] ?? 0) - (bb[i] ?? 0);');
  lines.push('        if (d !== 0) return d;');
  lines.push('      }');
  lines.push('      return ba.byteLength - bb.byteLength;');
  lines.push('    }');
  lines.push('    default: {');
  lines.push('      const oa = a as Record<string, unknown>;');
  lines.push('      const ob = b as Record<string, unknown>;');
  if (decimalRuntime === 'metior') {
    lines.push('      if (_isMetiorDec(a) && _isMetiorDec(b)) {');
    lines.push('        return _mCmp(a, b);');
    lines.push('      }');
  } else {
    lines.push(
      "      if (oa['kind'] === 'decimal' && ob['kind'] === 'decimal' && typeof oa['mantissa'] === 'bigint' && typeof ob['mantissa'] === 'bigint' && typeof oa['scale'] === 'number' && typeof ob['scale'] === 'number') {",
    );
    lines.push(
      "        const am = oa['scale'] < ob['scale'] ? oa['mantissa'] * (10n ** BigInt(ob['scale'] - oa['scale'])) : oa['mantissa'];",
    );
    lines.push(
      "        const bm = oa['scale'] > ob['scale'] ? ob['mantissa'] * (10n ** BigInt(oa['scale'] - ob['scale'])) : ob['mantissa'];",
    );
    lines.push('        return am < bm ? -1 : am > bm ? 1 : 0;');
    lines.push('      }');
  }
  lines.push('      if (CANON_OPTION_BRAND in oa && CANON_OPTION_BRAND in ob) {');
  lines.push("        if (oa['tag'] !== ob['tag']) return oa['tag'] === 'none' ? -1 : 1;");
  lines.push("        if (oa['tag'] === 'none') return 0;");
  lines.push("        return canonCompare(oa['value'], ob['value']);");
  lines.push('      }');
  lines.push('      if (CANON_RESULT_BRAND in oa && CANON_RESULT_BRAND in ob) {');
  lines.push("        if (oa['ok'] !== ob['ok']) return (oa['ok'] ? 1 : 0) - (ob['ok'] ? 1 : 0);");
  lines.push("        return canonCompare(oa['value'], ob['value']);");
  lines.push('      }');
  lines.push('      const ka = Object.keys(oa);');
  lines.push('      const kb = Object.keys(ob);');
  lines.push('      const kl = Math.min(ka.length, kb.length);');
  lines.push('      for (let i = 0; i < kl; i++) {');
  lines.push('        const kc = compareCodePoints(ka[i]!, kb[i]!);');
  lines.push('        if (kc !== 0) return kc;');
  lines.push('        const vc = canonCompare(oa[ka[i]!], ob[kb[i]!]);');
  lines.push('        if (vc !== 0) return vc;');
  lines.push('      }');
  lines.push('      return ka.length - kb.length;');
  lines.push('    }');
  lines.push('  }');
  lines.push('}');
  lines.push('');
  lines.push('export function canonEq(a: unknown, b: unknown): boolean {');
  lines.push('  if (a === b) return true;');
  lines.push("  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false;");
  lines.push('  if (Array.isArray(a) && Array.isArray(b)) {');
  lines.push('    if (a.length !== b.length) return false;');
  lines.push('    for (let i = 0; i < a.length; i++) if (!canonEq(a[i], b[i])) return false;');
  lines.push('    return true;');
  lines.push('  }');
  lines.push('  if (Array.isArray(a) || Array.isArray(b)) return false;');
  lines.push('  if (a instanceof Uint8Array && b instanceof Uint8Array) {');
  lines.push('    if (a.byteLength !== b.byteLength) return false;');
  lines.push('    for (let i = 0; i < a.byteLength; i++) if (a[i] !== b[i]) return false;');
  lines.push('    return true;');
  lines.push('  }');
  lines.push('  if (a instanceof Uint8Array || b instanceof Uint8Array) return false;');
  lines.push('  if (a instanceof Map && b instanceof Map) {');
  lines.push('    if (a.size !== b.size) return false;');
  lines.push('    for (const [k, v] of a) {');
  lines.push('      if (!b.has(k) || !canonEq(v, b.get(k))) return false;');
  lines.push('    }');
  lines.push('    return true;');
  lines.push('  }');
  lines.push('  if (a instanceof Map || b instanceof Map) return false;');
  lines.push('  const oa = a as Record<string, unknown>;');
  lines.push('  const ob = b as Record<string, unknown>;');
  if (decimalRuntime === 'metior') {
    lines.push('  if (_isMetiorDec(a) && _isMetiorDec(b)) {');
    lines.push('    return _mCmp(a, b) === 0;');
    lines.push('  }');
  } else {
    lines.push(
      "  if (oa['kind'] === 'decimal' && ob['kind'] === 'decimal' && typeof oa['mantissa'] === 'bigint' && typeof ob['mantissa'] === 'bigint' && typeof oa['scale'] === 'number' && typeof ob['scale'] === 'number') {",
    );
    lines.push("    const am = oa['scale'] < ob['scale'] ? oa['mantissa'] * (10n ** BigInt(ob['scale'] - oa['scale'])) : oa['mantissa'];");
    lines.push("    const bm = oa['scale'] > ob['scale'] ? ob['mantissa'] * (10n ** BigInt(oa['scale'] - ob['scale'])) : ob['mantissa'];");
    lines.push('    return am === bm;');
    lines.push('  }');
  }
  lines.push('  const ka = Object.keys(oa);');
  lines.push('  const kb = Object.keys(ob);');
  lines.push('  if (ka.length !== kb.length) return false;');
  lines.push('  for (const k of ka) {');
  lines.push('    if (!Object.prototype.hasOwnProperty.call(ob, k) || !canonEq(oa[k], ob[k])) return false;');
  lines.push('  }');
  lines.push('  return true;');
  lines.push('}');
  lines.push('');
  lines.push('export function canonSort<T>(arr: readonly T[], cmp: (a: T, b: T) => number = canonCompare): readonly T[] {');
  lines.push('  const sorted = [...arr].sort(cmp);');
  lines.push('  const out: T[] = [];');
  lines.push('  for (const el of sorted) {');
  lines.push('    if (out.length === 0 || cmp(out[out.length - 1]!, el) !== 0) out.push(el);');
  lines.push('  }');
  lines.push('  return out;');
  lines.push('}');
  lines.push('');
  lines.push('export function canonSortEntries<K, V>(');
  lines.push('  entries: readonly (readonly [K, V])[],');
  lines.push('  keyCmp: (a: K, b: K) => number = canonCompare,');
  lines.push('): readonly (readonly [K, V])[] {');
  lines.push('  const deduped: (readonly [K, V])[] = [];');
  lines.push('  for (const entry of entries) {');
  lines.push('    const idx = deduped.findIndex(([k]) => keyCmp(k, entry[0]) === 0);');
  lines.push('    if (idx >= 0) deduped[idx] = entry;');
  lines.push('    else deduped.push(entry);');
  lines.push('  }');
  lines.push('  deduped.sort((a, b) => keyCmp(a[0], b[0]));');
  lines.push('  return deduped;');
  lines.push('}');
  lines.push('');
}

export const OPTIONAL_FILTER_HELPER = {
  name: '$canonFilter',
  deps: [] as readonly string[],
  lines: [
    'class $CanonFilterArbitrary<T> extends fc.Arbitrary<T> {',
    '  private readonly base: fc.Arbitrary<T>;',
    '  private readonly pred: (v: T) => boolean;',
    '  private readonly maxTries: number;',
    '  private readonly seeds: readonly T[];',
    '  constructor(base: fc.Arbitrary<T>, pred: (v: T) => boolean, maxTries = 256, seeds: readonly T[] = []) {',
    '    super();',
    '    this.base = base;',
    '    this.pred = pred;',
    '    this.maxTries = maxTries;',
    '    this.seeds = seeds;',
    '  }',
    '  generate(mrng: fc.Random, biasFactor: number | undefined): fc.Value<T> {',
    '    for (let i = 0; i < this.maxTries; i++) {',
    '      const g = this.base.generate(mrng, biasFactor);',
    '      if (this.pred(g.value)) return g;',
    '    }',
    '    if (this.seeds.length > 0) {',
    '      const idx = mrng.nextInt(0, this.seeds.length - 1);',
    '      return new fc.Value(this.seeds[idx]!, undefined);',
    '    }',
    '    throw new SpecRefinementError(`Refinement filter exhausted after ${this.maxTries} attempts`);',
    '  }',
    '  canShrinkWithoutContext(value: unknown): value is T {',
    '    return this.base.canShrinkWithoutContext(value) && this.pred(value);',
    '  }',
    '  shrink(value: T, context: unknown): fc.Stream<fc.Value<T>> {',
    '    if (context === undefined && !this.base.canShrinkWithoutContext(value)) return fc.Stream.nil();',
    '    return this.base.shrink(value, context).filter((v) => this.pred(v.value));',
    '  }',
    '}',
    'function $canonFilter<T>(arb: fc.Arbitrary<T>, pred: (v: T) => boolean, maxTries = 256, seeds: readonly T[] = []): fc.Arbitrary<T> {',
    '  return new $CanonFilterArbitrary(arb, pred, maxTries, seeds);',
    '}',
  ],
};
