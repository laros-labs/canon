import { cmpDecimal, type CanonDecimal } from '../../core/eval/decimal.ts';
import { compareCodePoints } from '../../core/tokens.ts';
import { unwrapType, type SemType } from '../../core/types.ts';

function parseHandleSeq(v: unknown): number | null {
  if (typeof v !== 'string') return null;
  const hash = v.lastIndexOf('#');
  const num = hash >= 0 ? Number(v.slice(hash + 1)) : Number.NaN;
  return Number.isSafeInteger(num) ? num : null;
}

/** Compares two internal TypeScript oracle values canonically according to `t` (`Set` / `Map` ordering). */
export function compareOracleByType(
  a: unknown,
  b: unknown,
  t: SemType,
  enumMembersOf: (u: Extract<SemType, { kind: 'enum' | 'lattice' | 'subset' }>) => readonly string[],
): number {
  if (a === b) return 0;
  const u = unwrapType(t);
  if (u.kind === 'enum' || u.kind === 'lattice' || u.kind === 'subset') {
    if (u.intValues !== undefined) {
      return (u.intValues.get(String(a)) ?? 0) - (u.intValues.get(String(b)) ?? 0);
    }
    const mems = enumMembersOf(u);
    return mems.indexOf(String(a)) - mems.indexOf(String(b));
  }
  if (u.kind === 'atom' || u.kind === 'entity') {
    const na = parseHandleSeq(a);
    const nb = parseHandleSeq(b);
    if (na !== null && nb !== null && na !== nb) return na - nb;
    return compareCodePoints(String(a), String(b));
  }
  if (u.kind === 'option') {
    const isNone = (v: unknown) =>
      v === null || (typeof v === 'object' && v !== null && 'tag' in v && (v as { tag?: unknown }).tag === 'none');
    const aNone = isNone(a),
      bNone = isNone(b);
    if (aNone !== bNone) return aNone ? -1 : 1;
    if (aNone) return 0;
    const unwrapOpt = (v: unknown) =>
      typeof v === 'object' && v !== null && 'tag' in v && (v as { tag?: unknown; value?: unknown }).tag === 'some'
        ? (v as { value?: unknown }).value
        : v;
    return compareOracleByType(unwrapOpt(a), unwrapOpt(b), u.elem, enumMembersOf);
  }
  if (u.kind === 'result' && typeof a === 'object' && a !== null && typeof b === 'object' && b !== null) {
    const ra = a as { ok: boolean; value: unknown },
      rb = b as { ok: boolean; value: unknown };
    if (ra.ok !== rb.ok) return (ra.ok ? 1 : 0) - (rb.ok ? 1 : 0);
    return compareOracleByType(ra.value, rb.value, ra.ok ? u.ok : u.err, enumMembersOf);
  }
  if (u.kind === 'record' && typeof a === 'object' && a !== null && typeof b === 'object' && b !== null) {
    const ra = a as Record<string, unknown>,
      rb = b as Record<string, unknown>;
    for (const [fn, ft] of u.fields) {
      const c = compareOracleByType(ra[fn], rb[fn], ft, enumMembersOf);
      if (c !== 0) return c;
    }
    return 0;
  }
  if (u.kind === 'decimal' && typeof a === 'object' && a !== null && typeof b === 'object' && b !== null) {
    return cmpDecimal(a as CanonDecimal, b as CanonDecimal);
  }
  if (u.kind === 'interval' && typeof a === 'object' && a !== null && typeof b === 'object' && b !== null) {
    const ia = a as { readonly start: unknown; readonly end: unknown };
    const ib = b as { readonly start: unknown; readonly end: unknown };
    const sc = compareOracleByType(ia.start, ib.start, u.elem, enumMembersOf);
    return sc !== 0 ? sc : compareOracleByType(ia.end, ib.end, u.elem, enumMembersOf);
  }
  if (u.kind === 'union' && typeof a === 'object' && a !== null && typeof b === 'object' && b !== null) {
    const ua = a as Record<string, unknown>,
      ub = b as Record<string, unknown>;
    const variants = [...u.variants.keys()];
    const ka = String(ua.kind);
    const kb = String(ub.kind);
    const ko = variants.indexOf(ka) - variants.indexOf(kb);
    if (ko !== 0) return ko;
    const nf = u.namedVariants?.get(ka);
    if (nf !== undefined && !Array.isArray(ua.args) && !Array.isArray(ub.args)) {
      for (const f of nf) {
        const c = compareOracleByType(ua[f.name], ub[f.name], f.type, enumMembersOf);
        if (c !== 0) return c;
      }
      return 0;
    }
    const ats = u.variants.get(ka) ?? [];
    const aArgs = ua.args as readonly unknown[] | undefined;
    const bArgs = ub.args as readonly unknown[] | undefined;
    for (let i = 0; i < ats.length; i++) {
      const c = compareOracleByType(aArgs?.[i], bArgs?.[i], ats[i]!, enumMembersOf);
      if (c !== 0) return c;
    }
    return 0;
  }
  if ((typeof a === 'bigint' || typeof a === 'number') && (typeof b === 'bigint' || typeof b === 'number')) {
    return a < b ? -1 : a > b ? 1 : 0;
  }
  if (typeof a === 'boolean' && typeof b === 'boolean') return (a ? 1 : 0) - (b ? 1 : 0);
  if (typeof a === 'string' && typeof b === 'string') return compareCodePoints(a, b);
  if (Array.isArray(a) && Array.isArray(b)) {
    const len = Math.min(a.length, b.length);
    for (let i = 0; i < len; i++) {
      if (u.kind === 'map') {
        const pa = a[i] as readonly unknown[],
          pb = b[i] as readonly unknown[];
        const kc = compareOracleByType(pa?.[0], pb?.[0], u.key, enumMembersOf);
        if (kc !== 0) return kc;
        const vc = compareOracleByType(pa?.[1], pb?.[1], u.value, enumMembersOf);
        if (vc !== 0) return vc;
        continue;
      }
      const elemT =
        u.kind === 'tuple'
          ? (u.elems[i] ?? { kind: 'error' as const })
          : u.kind === 'list' || u.kind === 'set'
            ? u.elem
            : { kind: 'error' as const };
      const c = compareOracleByType(a[i], b[i], elemT, enumMembersOf);
      if (c !== 0) return c;
    }
    return a.length - b.length;
  }
  const s = (x: unknown) => JSON.stringify(x, (_k, v) => (typeof v === 'bigint' ? v.toString() : v)) ?? '';
  return compareCodePoints(s(a), s(b));
}
