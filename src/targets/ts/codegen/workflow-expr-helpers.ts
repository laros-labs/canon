/**
 * Emitted TypeScript runtime helpers for workflow `Set` operations and exact
 * scaled-BigInt `Decimal` arithmetic/comparison (zero binary float conversion),
 * plus wire-codec resolvers shared by `workflow-expr.ts` and `workflow-rules.ts`.
 */

import { codecForType, resolveUnionTagMeta, type AppCodecMeta } from '../../../core/app-codec.ts';
import { resolveWireFieldName, resolveWireMemberName, type CodecOptions } from '../../../core/config-codec.ts';
import { unwrapType, type SemType } from '../../../core/types.ts';

export type WfOptionMode = 'null' | 'undefined' | 'omit' | 'nullish';

export interface WfCodecEnv {
  readonly areaMeta?: AppCodecMeta;
  readonly codec?: CodecOptions;
  readonly optionMode?: WfOptionMode;
  readonly resolveEnumMember?: (enumName: string, member: string) => string;
  readonly resolveFieldName?: (canonField: string, ownerType?: SemType) => string;
}

/** Resolves a Canon enum/subset/lattice member to its wire literal string (or int literal). */
export function resolveWfEnumLit(type: SemType, member: string, env: WfCodecEnv): string {
  const u = unwrapType(type);
  if (u.kind === 'enum' || u.kind === 'lattice' || u.kind === 'subset') {
    if (u.intValues !== undefined && u.intValues.has(member)) return String(u.intValues.get(member)!);
    if (env.areaMeta !== undefined) {
      return JSON.stringify(resolveWireMemberName(member, codecForType(u, env.areaMeta, env.codec)));
    }
    if (env.resolveEnumMember !== undefined) return JSON.stringify(env.resolveEnumMember(u.name, member));
    if (env.codec !== undefined) return JSON.stringify(resolveWireMemberName(member, env.codec));
  }
  return JSON.stringify(member);
}

/** Resolves a Canon enum/subset/lattice type to a wire-literal JS array expression. */
export function resolveWfEnumMemberArray(type: SemType, env: WfCodecEnv): string {
  const u = unwrapType(type);
  if (u.kind === 'enum' || u.kind === 'lattice' || u.kind === 'subset') {
    return `[${u.members.map(m => resolveWfEnumLit(u, m, env)).join(', ')}]`;
  }
  return '[]';
}

/** Resolves a Canon record/union/entity field name to its wire identifier. */
export function resolveWfFieldIdent(
  canonField: string,
  ownerType: SemType | undefined,
  env: WfCodecEnv,
  safeIdent: (s: string) => string,
): string {
  if (env.resolveFieldName !== undefined) return safeIdent(env.resolveFieldName(canonField, ownerType));
  if (env.areaMeta !== undefined && ownerType !== undefined) {
    return safeIdent(resolveWireFieldName(canonField, codecForType(ownerType, env.areaMeta, env.codec)));
  }
  if (env.codec !== undefined) return safeIdent(resolveWireFieldName(canonField, env.codec));
  return safeIdent(canonField);
}

/** Resolves a named union variant field honoring per-variant `field_map` and `field_case`. */
export function resolveWfVariantFieldIdent(
  variantName: string,
  canonField: string,
  unionType: SemType | undefined,
  env: WfCodecEnv,
  safeIdent: (s: string) => string,
): string {
  if (env.areaMeta !== undefined && unionType !== undefined) {
    const uCodec = codecForType(unionType, env.areaMeta, env.codec);
    const vMap = uCodec.variants?.[variantName]?.field_map;
    if (vMap !== undefined && Object.hasOwn(vMap, canonField)) return safeIdent(vMap[canonField]!);
    return safeIdent(resolveWireFieldName(canonField, uCodec));
  }
  const vMap = env.codec?.variants?.[variantName]?.field_map;
  if (vMap !== undefined && Object.hasOwn(vMap, canonField)) return safeIdent(vMap[canonField]!);
  return resolveWfFieldIdent(canonField, unionType, env, safeIdent);
}

/** Resolves union tag property, wire tag value, and positional payload key matching `app-codec-decls.ts` in modular mode. */
export function resolveWfUnionShape(
  unionType: SemType,
  variantName: string,
  unionTagKey: 'tag' | 'kind' | undefined,
  env: WfCodecEnv,
  safeIdent: (s: string) => string,
): {
  readonly tagField: string;
  readonly tagProp: string;
  readonly wireTagLit: string;
  readonly contentKey: string;
  readonly isModular: boolean;
} {
  const u = unwrapType(unionType);
  const isModular = unionTagKey === 'kind';
  const hasNamed = u.kind === 'union' && u.namedVariants !== undefined && u.namedVariants.size > 0;
  if (isModular) {
    const uCodec = env.areaMeta !== undefined && u.kind === 'union' ? codecForType(u, env.areaMeta, env.codec) : (env.codec ?? {});
    const { tagField, wireTag } = resolveUnionTagMeta(variantName, hasNamed, uCodec);
    return {
      tagField,
      tagProp: safeIdent(tagField),
      wireTagLit: typeof wireTag === 'boolean' ? (wireTag ? 'true' : 'false') : JSON.stringify(wireTag),
      contentKey: safeIdent(uCodec.content_field ?? 'args'),
      isModular: true,
    };
  }
  const tagField = unionTagKey ?? 'tag';
  return {
    tagField,
    tagProp: safeIdent(tagField),
    wireTagLit: JSON.stringify(variantName),
    contentKey: 'args',
    isModular: false,
  };
}

/** Returns `'undefined'` for `undefined`/`omit` option modes and `'null'` otherwise. */
export function wfNoneLit(optionMode: WfOptionMode | undefined): string {
  return optionMode === 'undefined' || optionMode === 'omit' ? 'undefined' : 'null';
}

export function wfIsNoneCheck(target: string, optionMode: WfOptionMode | undefined): string {
  if (optionMode === 'undefined' || optionMode === 'omit') return `(${target} === undefined)`;
  if (optionMode === 'null') return `(${target} === null)`;
  return `(${target} === null || ${target} === undefined)`;
}

export function wfIsSomeCheck(target: string, optionMode: WfOptionMode | undefined): string {
  if (optionMode === 'undefined' || optionMode === 'omit') return `(${target} !== undefined)`;
  if (optionMode === 'null') return `(${target} !== null)`;
  return `(${target} !== null && ${target} !== undefined)`;
}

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
      'function _wfCmpStr(a: string, b: string): number {',
      '  let i = 0; let j = 0;',
      '  while (i < a.length && j < b.length) {',
      '    const ca = a.codePointAt(i)!; const cb = b.codePointAt(j)!;',
      '    if (ca !== cb) return ca < cb ? -1 : 1;',
      '    i += ca > 0xffff ? 2 : 1; j += cb > 0xffff ? 2 : 1;',
      '  }',
      '  return a.length - b.length;',
      '}',
      'function _wfCmp(a: unknown, b: unknown): number {',
      '  if (a === b) return 0;',
      '  if (typeof a === "bigint" && typeof b === "bigint") return a < b ? -1 : 1;',
      '  if (typeof a === "number" && typeof b === "number") return a < b ? -1 : 1;',
      '  if (typeof a === "string" && typeof b === "string") return _wfCmpStr(a, b);',
      '  if (typeof a === "boolean" && typeof b === "boolean") return a ? 1 : -1;',
      '  return _wfCmpStr(String(a), String(b));',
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
  if (used.has('_wfSliceStr')) {
    lines.push(
      'function _wfSliceStr(s: string, start: number | bigint, end: number | bigint): string {',
      '  const cps = Array.from(s);',
      '  const n = BigInt(cps.length);',
      '  const sb = typeof start === "bigint" ? start : BigInt(Math.trunc(start));',
      '  const eb = typeof end === "bigint" ? end : BigInt(Math.trunc(end));',
      '  const lo = sb < 0n ? 0n : sb > n ? n : sb;',
      '  const hi = eb < lo ? lo : eb > n ? n : eb;',
      '  return cps.slice(Number(lo), Number(hi)).join("");',
      '}',
    );
  }
  if (used.has('_wfIndexOfStr')) {
    lines.push(
      'function _wfIndexOfStr(s: string, sub: string, fromCp: number | bigint): number {',
      '  const cps = Array.from(s);',
      '  const n = BigInt(cps.length);',
      '  const fb = typeof fromCp === "bigint" ? fromCp : BigInt(Math.trunc(fromCp));',
      '  const start = fb < 0n ? 0n : fb;',
      '  if (start > n) return -1;',
      '  if (sub.length === 0) return Number(start);',
      '  const subCps = Array.from(sub);',
      '  const m = subCps.length;',
      '  const limit = cps.length - m;',
      '  for (let i = Number(start); i <= limit; i++) {',
      '    let ok = true;',
      '    for (let j = 0; j < m; j++) { if (cps[i + j] !== subCps[j]) { ok = false; break; } }',
      '    if (ok) return i;',
      '  }',
      '  return -1;',
      '}',
    );
  }
  return lines;
}

export function emitTsWfSleepHelpers(intMode: 'bigint' | 'number', needsDurToMs: boolean): string[] {
  const msTy = intMode === 'bigint' ? 'bigint' : 'number';
  const lines: string[] = [];
  if (needsDurToMs) {
    const convNum = intMode === 'bigint' ? 'BigInt(Math.trunc(n))' : 'n';
    const convBig = intMode === 'bigint' ? 'b' : 'Number(b)';
    lines.push(
      `function _wfDurToMs(raw: unknown): ${msTy} {`,
      `  if (typeof raw === 'number') { const n = raw; return ${convNum}; }`,
      `  if (typeof raw === 'bigint') { const b = raw; return ${convBig}; }`,
      `  if (raw !== null && typeof raw === 'object' && 'ticks' in raw) return _wfDurToMs((raw as { readonly ticks: unknown }).ticks);`,
      `  if (typeof raw === 'string') {`,
      `    const m = /^(-)?P(?:(\\d+)D)?(?:T(?:(\\d+)H)?(?:(\\d+)M)?(?:(\\d+(?:\\.\\d+)?)S)?)?$/i.exec(raw.trim());`,
      `    if (m) {`,
      `      const sign = m[1] ? -1 : 1;`,
      `      const ms = sign * (((Number(m[2] ?? 0) * 86400) + (Number(m[3] ?? 0) * 3600) + (Number(m[4] ?? 0) * 60) + Number(m[5] ?? 0)) * 1000);`,
      `      const n = ms; return ${convNum};`,
      `    }`,
      `    const n = Number(raw); return Number.isFinite(n) ? ${convNum} : ${intMode === 'bigint' ? '0n' : '0'};`,
      `  }`,
      `  return ${intMode === 'bigint' ? '0n' : '0'};`,
      `}`,
      '',
    );
  }
  lines.push(
    `async function _wfSleep(fn: ((ms: ${msTy}) => Promise<void> | void) | undefined, ms: ${msTy}): Promise<void> {`,
    `  if (fn !== undefined) { await fn(ms); return; }`,
    `  await new Promise<void>(resolve => setTimeout(resolve, Number(ms)));`,
    `}`,
    '',
  );
  return lines;
}

export function emitTsWfStringBuiltin(
  name: string,
  a: readonly string[],
  intMode: 'bigint' | 'number',
  optionMode: 'null' | 'undefined' | 'omit' | 'nullish' | undefined,
  markHelper: (h: string) => string,
): string | undefined {
  switch (name) {
    case 'starts_with': return `(${a[0]}).startsWith(${a[1]})`;
    case 'ends_with': return `(${a[0]}).endsWith(${a[1]})`;
    case 'lower_ascii': return `(${a[0]}).replace(/[A-Z]/g, _c => _c.toLowerCase())`;
    case 'upper_ascii': return `(${a[0]}).replace(/[a-z]/g, _c => _c.toUpperCase())`;
    case 'trim': return `(${a[0]}).trim()`;
    case 'concat_str': return `(${a.map(x => `String(${x})`).join(' + ')})`;
    case 'int_to_str': return `String(${a[0]})`;
    case 'join_str': return `(${a[0]}).join(${a[1]})`;
    case 'slice_str': return `${markHelper('_wfSliceStr')}(${a[0]}, ${a[1]}, ${a[2]})`;
    case 'index_of_str': {
      const fromArg = a[2] ?? (intMode === 'bigint' ? '0n' : '0');
      const found = intMode === 'bigint' ? 'BigInt(_i)' : '_i';
      return `((_i) => _i < 0 ? ${wfNoneLit(optionMode)} : ${found})(${markHelper('_wfIndexOfStr')}(${a[0]}, ${a[1]}, ${fromArg}))`;
    }
    default: return undefined;
  }
}
