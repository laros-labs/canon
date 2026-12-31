import { buildBytesHelperBlocks } from './bytes-runtime.ts';
import { OPTIONAL_FILTER_HELPER } from './preamble-compare.ts';
import { METIOR_DECIMAL_RUNTIME_BLOCKS } from './metior-runtime.ts';
import { V09_ALL_RUNTIME_BLOCKS, V09_INTERVAL_RUNTIME_BLOCKS, V09_LIST_RUNTIME_BLOCKS } from './runtime-v09.ts';
import { TS_CHECK_STRING_FORMAT_HELPER } from './string-formats.ts';

/** Emits core Canon runtime types, option/result constructors, and error classes. */
export function emitPreambleCore(lines: string[]): void {
  lines.push(`export type EntityHandle<Kind extends string = string> = \`\${Kind}#\${number}\`;`);
  lines.push('');
  lines.push("const CANON_RESULT_BRAND = Symbol('CanonResult');");
  lines.push('export type CanonResult<T, E> =');
  lines.push('  | { readonly ok: true; readonly value: T }');
  lines.push('  | { readonly ok: false; readonly value: E };');
  lines.push('');
  lines.push(
    'export const ok = <T, E = never>(value: T): CanonResult<T, E> => Object.defineProperty({ ok: true as const, value }, CANON_RESULT_BRAND, { value: true });',
  );
  lines.push(
    'export const err = <E, T = never>(value: E): CanonResult<T, E> => Object.defineProperty({ ok: false as const, value }, CANON_RESULT_BRAND, { value: true });',
  );
  lines.push('');
  lines.push("const CANON_OPTION_BRAND = Symbol('CanonOption');");
  lines.push('export type CanonOption<T> =');
  lines.push("  | { readonly tag: 'none' }");
  lines.push("  | { readonly tag: 'some'; readonly value: T };");
  lines.push('');
  lines.push(
    "export const canonSome = <T>(value: T): CanonOption<T> => Object.assign({ tag: 'some' as const, value }, { [CANON_OPTION_BRAND]: true });",
  );
  lines.push(
    "export const canonNone = <T = never>(): CanonOption<T> => Object.assign({ tag: 'none' as const }, { [CANON_OPTION_BRAND]: true });",
  );
  lines.push('');
  lines.push('export class SpecRefinementError extends Error {');
  lines.push('  constructor(message: string) {');
  lines.push('    super(message);');
  lines.push("    this.name = 'SpecRefinementError';");
  lines.push('  }');
  lines.push('}');
  lines.push('');
  lines.push('export class SpecDuplicateWriteError extends Error {');
  lines.push('  constructor(message: string) {');
  lines.push('    super(message);');
  lines.push("    this.name = 'SpecDuplicateWriteError';");
  lines.push('  }');
  lines.push('}');
  lines.push('');
  lines.push('export class SpecDanglingReferenceError extends Error {');
  lines.push('  constructor(message: string) {');
  lines.push('    super(message);');
  lines.push("    this.name = 'SpecDanglingReferenceError';");
  lines.push('  }');
  lines.push('}');
  lines.push('');
  lines.push('export class SpecChooseWitnessError extends Error {');
  lines.push('  constructor(message: string) {');
  lines.push('    super(message);');
  lines.push("    this.name = 'SpecChooseWitnessError';");
  lines.push('  }');
  lines.push('}');
  lines.push('');
  lines.push('export class SpecExecutionAbortError extends Error {');
  lines.push('  constructor(message: string) {');
  lines.push('    super(message);');
  lines.push("    this.name = 'SpecExecutionAbortError';");
  lines.push('  }');
  lines.push('}');
  lines.push('');
}

interface OptionalHelperSpec {
  readonly name: string;
  readonly deps: readonly string[];
  readonly lines: readonly string[];
}

const OPTIONAL_HELPERS: readonly OptionalHelperSpec[] = [
  {
    name: '$isOk',
    deps: [],
    lines: [
      'function $isOk(v: unknown): boolean {',
      "  return v !== null && typeof v === 'object' && CANON_RESULT_BRAND in v && 'ok' in v ? v.ok === true : true;",
      '}',
    ],
  },
  {
    name: '$isErr',
    deps: [],
    lines: [
      'function $isErr(v: unknown): boolean {',
      "  return v !== null && typeof v === 'object' && CANON_RESULT_BRAND in v && 'ok' in v ? v.ok !== true : false;",
      '}',
    ],
  },
  {
    name: 'canonSliceStr',
    deps: [],
    lines: [
      'function canonSliceStr(s: string, start: bigint, end: bigint): string {',
      '  const cps = Array.from(s);',
      '  const n = BigInt(cps.length);',
      '  const lo = start < 0n ? 0n : start > n ? n : start;',
      '  const hi = end < lo ? lo : end > n ? n : end;',
      "  return cps.slice(Number(lo), Number(hi)).join('');",
      '}',
    ],
  },
  {
    name: 'canonIndexOfStr',
    deps: [],
    lines: [
      'function canonIndexOfStr(s: string, sub: string, fromCp: bigint): bigint | null {',
      '  const cps = Array.from(s);',
      '  const n = BigInt(cps.length);',
      '  const start = fromCp < 0n ? 0n : fromCp;',
      '  if (start > n) return null;',
      '  if (sub.length === 0) return start;',
      '  const subCps = Array.from(sub);',
      '  const m = subCps.length;',
      '  const limit = cps.length - m;',
      '  for (let i = Number(start); i <= limit; i++) {',
      '    let match = true;',
      '    for (let j = 0; j < m; j++) {',
      '      if (cps[i + j] !== subCps[j]) { match = false; break; }',
      '    }',
      '    if (match) return BigInt(i);',
      '  }',
      '  return null;',
      '}',
    ],
  },
  {
    name: 'setUnion',
    deps: [],
    lines: [
      'function setUnion<T>(a: readonly T[], b: readonly T[], cmp: (x: T, y: T) => number): readonly T[] {',
      '  return canonSort([...a, ...b], cmp);',
      '}',
    ],
  },
  {
    name: 'setInter',
    deps: [],
    lines: [
      'function setInter<T>(a: readonly T[], b: readonly T[], cmp: (x: T, y: T) => number): readonly T[] {',
      '  return canonSort(a.filter((x) => b.some((y) => cmp(x, y) === 0)), cmp);',
      '}',
    ],
  },
  {
    name: 'setDiff',
    deps: [],
    lines: [
      'function setDiff<T>(a: readonly T[], b: readonly T[], cmp: (x: T, y: T) => number): readonly T[] {',
      '  return canonSort(a.filter((x) => !b.some((y) => cmp(x, y) === 0)), cmp);',
      '}',
    ],
  },
  {
    name: 'setSubset',
    deps: [],
    lines: [
      'function setSubset<T>(a: readonly T[], b: readonly T[]): boolean {',
      '  return a.every((x) => b.some((y) => canonEq(x, y)));',
      '}',
    ],
  },
  {
    name: 'setStrictSubset',
    deps: ['setSubset'],
    lines: [
      'function setStrictSubset<T>(a: readonly T[], b: readonly T[]): boolean {',
      '  return a.length < b.length && setSubset(a, b);',
      '}',
    ],
  },
  {
    name: 'setSuperset',
    deps: ['setSubset'],
    lines: ['function setSuperset<T>(a: readonly T[], b: readonly T[]): boolean {', '  return setSubset(b, a);', '}'],
  },
  {
    name: 'setStrictSuperset',
    deps: ['setSuperset', 'setSubset'],
    lines: [
      'function setStrictSuperset<T>(a: readonly T[], b: readonly T[]): boolean {',
      '  return a.length > b.length && setSuperset(a, b);',
      '}',
    ],
  },
  {
    name: 'minVal',
    deps: [],
    lines: ['function minVal<T>(a: T, b: T, cmp: (x: T, y: T) => number): T { return cmp(a, b) <= 0 ? a : b; }'],
  },
  {
    name: 'maxVal',
    deps: [],
    lines: ['function maxVal<T>(a: T, b: T, cmp: (x: T, y: T) => number): T { return cmp(a, b) >= 0 ? a : b; }'],
  },
  {
    name: 'minOf',
    deps: [],
    lines: [
      'function minOf<T>(xs: readonly T[], def: () => T, cmp: (x: T, y: T) => number): T {',
      '  if (xs.length === 0) return def();',
      '  let best = xs[0]!;',
      '  for (let i = 1; i < xs.length; i++) if (cmp(xs[i]!, best) < 0) best = xs[i]!;',
      '  return best;',
      '}',
    ],
  },
  {
    name: 'maxOf',
    deps: [],
    lines: [
      'function maxOf<T>(xs: readonly T[], def: () => T, cmp: (x: T, y: T) => number): T {',
      '  if (xs.length === 0) return def();',
      '  let best = xs[0]!;',
      '  for (let i = 1; i < xs.length; i++) if (cmp(xs[i]!, best) > 0) best = xs[i]!;',
      '  return best;',
      '}',
    ],
  },
  {
    name: 'mapGet',
    deps: [],
    lines: [
      'function mapGet<K, V>(m: readonly (readonly [K, V])[], k: K): V | null {',
      '  const hit = m.find(([ek]) => canonEq(ek, k));',
      '  return hit !== undefined ? hit[1] : null;',
      '}',
    ],
  },
  {
    name: 'mapGetOpt',
    deps: [],
    lines: [
      'function mapGetOpt<K, V>(m: readonly (readonly [K, V])[], k: K): CanonOption<V> {',
      '  const hit = m.find(([ek]) => canonEq(ek, k));',
      '  return hit !== undefined ? canonSome(hit[1]) : canonNone();',
      '}',
    ],
  },
  {
    name: 'mapPut',
    deps: [],
    lines: [
      'function mapPut<K, V>(m: readonly (readonly [K, V])[], k: K, v: V, cmp: (a: K, b: K) => number): readonly (readonly [K, V])[] {',
      '  return canonSortEntries([...m, [k, v] as const], cmp);',
      '}',
    ],
  },
  {
    name: 'mapRemove',
    deps: [],
    lines: [
      'function mapRemove<K, V>(m: readonly (readonly [K, V])[], k: K): readonly (readonly [K, V])[] {',
      '  return m.filter(([ek]) => !canonEq(ek, k));',
      '}',
    ],
  },
  {
    name: 'divInt',
    deps: [],
    lines: [
      'function divInt(a: bigint, b: bigint): bigint {',
      "  if (b === 0n) throw new Error('Integer division by zero');",
      '  return a / b;',
      '}',
    ],
  },
  {
    name: 'modInt',
    deps: [],
    lines: [
      'function modInt(a: bigint, b: bigint): bigint {',
      "  if (b === 0n) throw new Error('Integer modulo by zero');",
      '  return a % b;',
      '}',
    ],
  },
  {
    name: '$canonPermutations',
    deps: [],
    lines: [
      'function $canonPermutations<T>(xs: readonly T[], seed = 42): T[][] {',
      '  if (xs.length <= 1) return [[...xs]];',
      '  const out: T[][] = [];',
      '  const pushUnique = (cand: T[]): void => {',
      '    if (out.length < 24 && !out.some((p) => canonEq(p, cand))) out.push(cand);',
      '  };',
      '  if (xs.length <= 4) {',
      '    pushUnique([...xs]);',
      '    pushUnique([...xs].reverse());',
      '    const used = new Array<boolean>(xs.length).fill(false);',
      '    const cur: T[] = [];',
      '    const gen = (): void => {',
      '      if (out.length >= 24) return;',
      '      if (cur.length === xs.length) { pushUnique([...cur]); return; }',
      '      for (let i = 0; i < xs.length; i++) {',
      '        if (used[i]) continue;',
      '        used[i] = true; cur.push(xs[i]!); gen(); cur.pop(); used[i] = false;',
      '      }',
      '    };',
      '    gen();',
      '    return out;',
      '  }',
      '  pushUnique([...xs]);',
      '  pushUnique([...xs].reverse());',
      '  for (let i = 0; i < xs.length - 1 && out.length < 24; i++) {',
      '    const sw = [...xs];',
      '    [sw[i], sw[i + 1]] = [sw[i + 1]!, sw[i]!];',
      '    pushUnique(sw);',
      '  }',
      '  let s = (seed >>> 0) || 1;',
      '  for (let attempt = 0; attempt < 64 && out.length < 24; attempt++) {',
      '    const sh = [...xs];',
      '    for (let i = sh.length - 1; i > 0; i--) {',
      '      s = (Math.imul(s, 1664525) + 1013904223) >>> 0;',
      '      const j = s % (i + 1);',
      '      [sh[i], sh[j]] = [sh[j]!, sh[i]!];',
      '    }',
      '    pushUnique(sh);',
      '  }',
      '  return out;',
      '}',
    ],
  },
  {
    name: 'canonClosure',
    deps: [],
    lines: [
      'function canonClosure<T>(roots: readonly T[], step: (x: T) => readonly T[], inclusive: boolean, cmp: (a: T, b: T) => number): readonly T[] {',
      '  const reached: T[] = [];',
      '  const frontier: T[] = [];',
      '  const expanded: T[] = [];',
      '  const has = (arr: readonly T[], v: T): boolean => arr.some((x) => canonEq(x, v));',
      '  for (const r of roots) {',
      '    if (!has(frontier, r)) { frontier.push(r); expanded.push(r); }',
      '    if (inclusive && !has(reached, r)) reached.push(r);',
      '  }',
      '  while (frontier.length > 0) {',
      '    const cur = frontier.shift()!;',
      '    for (const nxt of step(cur)) {',
      '      if (!has(reached, nxt)) reached.push(nxt);',
      '      if (!has(expanded, nxt)) { expanded.push(nxt); frontier.push(nxt); }',
      '    }',
      '  }',
      '  return canonSort(reached, cmp);',
      '}',
    ],
  },
  {
    name: 'canonTerminal',
    deps: [],
    lines: [
      'function canonTerminal<T>(start: T, step: (x: T) => T | null): T | null {',
      '  let cur = start;',
      '  const visited: T[] = [cur];',
      '  for (let steps = 0; ; steps++) {',
      '    const nxt = step(cur);',
      '    if (nxt === null) return cur;',
      '    if (steps >= 10000 || visited.some((v) => canonEq(v, nxt))) return null;',
      '    visited.push(nxt);',
      '    cur = nxt;',
      '  }',
      '}',
    ],
  },
  {
    name: 'canonTerminalOpt',
    deps: [],
    lines: [
      'function canonTerminalOpt<T>(start: T, step: (x: T) => CanonOption<T>): CanonOption<T> {',
      '  let cur = start;',
      '  const visited: T[] = [cur];',
      '  for (let steps = 0; ; steps++) {',
      '    const nxt = step(cur);',
      "    if (nxt.tag === 'none') return canonSome(cur);",
      '    if (steps >= 10000 || visited.some((v) => canonEq(v, nxt.value))) return canonNone();',
      '    visited.push(nxt.value);',
      '    cur = nxt.value;',
      '  }',
      '}',
    ],
  },
  TS_CHECK_STRING_FORMAT_HELPER,
  OPTIONAL_FILTER_HELPER,
];

/** Emits referenced set/map/arithmetic/v0.9 helpers and JSON serialization runtime helpers. */
export function emitPreambleHelpers(
  lines: string[],
  usedIdents?: ReadonlySet<string>,
  decimalRuntime: 'builtin' | 'metior' = 'builtin',
): void {
  const v09Blocks =
    decimalRuntime === 'metior'
      ? [...METIOR_DECIMAL_RUNTIME_BLOCKS, ...V09_INTERVAL_RUNTIME_BLOCKS, ...V09_LIST_RUNTIME_BLOCKS]
      : V09_ALL_RUNTIME_BLOCKS;
  const BYTES_DEPS: Readonly<Record<string, readonly string[]>> = {
    bytesKey: ['bytesToHex'],
    bytesFromHex: ['bytesHex', 'ok', 'err'],
    encodeBytesWire: ['bytesToHex'],
    decodeBytesWire: ['bytesHex'],
  };
  const bytesBlocks: readonly OptionalHelperSpec[] = buildBytesHelperBlocks().map(b => ({
    name: b.name,
    deps: BYTES_DEPS[b.name] ?? [],
    lines: [...b.lines, ''],
  }));
  const allHelpers: readonly OptionalHelperSpec[] = [...OPTIONAL_HELPERS, ...v09Blocks, ...bytesBlocks];
  let needed: Set<string> | undefined;
  if (usedIdents !== undefined) {
    needed = new Set(usedIdents);
    let changed = true;
    while (changed) {
      changed = false;
      for (const h of allHelpers) {
        if (!needed.has(h.name)) continue;
        for (const dep of h.deps) {
          if (!needed.has(dep)) {
            needed.add(dep);
            changed = true;
          }
        }
      }
    }
  }
  for (const h of allHelpers) {
    if (needed === undefined || needed.has(h.name)) {
      lines.push(...h.lines);
    }
  }
  lines.push('');
  lines.push('function toJsonSerializable(v: unknown): unknown {');
  lines.push("  if (typeof v === 'bigint') return { $int: v.toString(10) };");
  lines.push('  if (v instanceof Map) {');
  lines.push('    const obj: Record<string, unknown> = {};');
  lines.push('    const entries = [...v.entries()].sort((a, b) => canonCompare(a[0], b[0]));');
  lines.push('    for (const [k, val] of entries) obj[String(k)] = toJsonSerializable(val);');
  lines.push('    return obj;');
  lines.push('  }');
  lines.push('  if (Array.isArray(v)) return v.map(toJsonSerializable);');
  lines.push("  if (v !== null && typeof v === 'object') {");
  lines.push('    const out: Record<string, unknown> = {};');
  lines.push('    for (const [k, val] of Object.entries(v)) out[k] = toJsonSerializable(val);');
  lines.push('    return out;');
  lines.push('  }');
  lines.push('  return v;');
  lines.push('}');
  lines.push('');
  lines.push('export function serializeCanonJson(val: unknown): string {');
  lines.push('  return JSON.stringify(toJsonSerializable(val));');
  lines.push('}');
  lines.push('');
}
