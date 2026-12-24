import type { AreaEnv } from '../../../core/env.ts';
import { extractLinearIntBounds, hasRefinement, needsBoxedOption } from '../../../core/ir/canonical.ts';
import { resolveStringSamplePool } from '../../../core/string-formats.ts';
import { compareCodePoints } from '../../../core/tokens.ts';
import { unwrapType, type SemType } from '../../../core/types.ts';
import { nextPyTmp, pyFieldForType, pyIdent, pyTypeKey, type PyCompileContext } from './context.ts';

export function pyTuple(elems: readonly string[]): string {
  if (elems.length === 0) return '()';
  return elems.length === 1 ? `(${elems[0]!},)` : `(${elems.join(', ')})`;
}

function compilePyRefinementPred(vExpr: string, t: SemType, ctx: PyCompileContext): string | null {
  if (!hasRefinement(t)) return null;
  if (t.kind === 'refined') {
    if (t.base === 'int') return `(${t.min} <= ${vExpr} <= ${t.max})`;
    const checks: string[] = [];
    if (t.min > 0 && t.max < Number.MAX_SAFE_INTEGER) checks.push(`(${t.min} <= len(${vExpr}) <= ${t.max})`);
    else if (t.min > 0) checks.push(`(len(${vExpr}) >= ${t.min})`);
    else if (t.max < Number.MAX_SAFE_INTEGER) checks.push(`(len(${vExpr}) <= ${t.max})`);
    if (t.alphabet === 'digits') checks.push(`re.fullmatch(r'[0-9]*', ${vExpr}) is not None`);
    if (t.alphabet === 'hex') checks.push(`re.fullmatch(r'[0-9a-fA-F]*', ${vExpr}) is not None`);
    if (t.alphabet === 'ascii_printable') checks.push(`re.fullmatch(r'[\\x20-\\x7e]*', ${vExpr}) is not None`);
    if (t.format !== undefined) checks.push(`_check_string_format(${vExpr}, ${JSON.stringify(t.format)})`);
    if (t.pattern !== undefined) checks.push(`re.search(${JSON.stringify(t.pattern)}, ${vExpr}) is not None`);
    return checks.length > 0 ? `(${checks.join(' and ')})` : null;
  }
  if (t.kind === 'refined_alias') {
    const sub = compilePyRefinementPred(vExpr, t.base, ctx);
    const own = `wf_${ctx.pyNameByKey.get(pyTypeKey(t.area, t.name)) ?? pyIdent(t.name)}(${vExpr})`;
    return sub !== null ? `(${sub} and ${own})` : own;
  }
  if (t.kind === 'option') {
    const boxed = needsBoxedOption(t.elem);
    const inner = compilePyRefinementPred(boxed ? `${vExpr}.value` : vExpr, t.elem, ctx);
    if (inner === null) return null;
    return boxed ? `(isinstance(${vExpr}, CanonNone) or ${inner})` : `(${vExpr} is None or ${inner})`;
  }
  if (t.kind === 'result') {
    const okP = compilePyRefinementPred(`${vExpr}.value`, t.ok, ctx);
    const errP = compilePyRefinementPred(`${vExpr}.value`, t.err, ctx);
    return okP === null && errP === null ? null : `(${okP ?? 'True'} if ${vExpr}.ok else ${errP ?? 'True'})`;
  }
  if (t.kind === 'list' || t.kind === 'set') {
    const parts: string[] = [];
    if (t.kind === 'list' && t.lenBounds !== undefined) parts.push(`(${t.lenBounds.min} <= len(${vExpr}) <= ${t.lenBounds.max})`);
    const elVar = nextPyTmp(ctx, '_rv');
    const elPred = compilePyRefinementPred(elVar, t.elem, ctx);
    if (elPred !== null) parts.push(`all(${elPred} for ${elVar} in ${vExpr})`);
    return parts.length > 0 ? `(${parts.join(' and ')})` : null;
  }
  if (t.kind === 'map') {
    const kVar = nextPyTmp(ctx, '_rk'),
      vVar = nextPyTmp(ctx, '_rv');
    const kP = compilePyRefinementPred(kVar, t.key, ctx),
      vP = compilePyRefinementPred(vVar, t.value, ctx);
    if (kP === null && vP === null) return null;
    return `all(${kP !== null && vP !== null ? `(${kP} and ${vP})` : (kP ?? vP!)} for ${kVar}, ${vVar} in ${vExpr})`;
  }
  if (t.kind === 'record') {
    const checks = [...t.fields.entries()]
      .map(([fn, ft]) => compilePyRefinementPred(`${vExpr}.${pyFieldForType(fn, t)}`, ft, ctx))
      .filter((c): c is string => c !== null);
    return checks.length > 0 ? `(${checks.join(' and ')})` : null;
  }
  if (t.kind === 'tuple') {
    const checks = t.elems.map((el, i) => compilePyRefinementPred(`${vExpr}[${i}]`, el, ctx)).filter((c): c is string => c !== null);
    return checks.length > 0 ? `(${checks.join(' and ')})` : null;
  }
  if (t.kind === 'union') {
    const cases: string[] = [],
      refinedKinds: string[] = [];
    for (const [vn, argTs] of t.variants) {
      const argChecks = argTs
        .map((at, i) => compilePyRefinementPred(`${vExpr}.args[${i}]`, at, ctx))
        .filter((c): c is string => c !== null);
      if (argChecks.length > 0) {
        refinedKinds.push(JSON.stringify(vn));
        cases.push(`(${vExpr}.kind == ${JSON.stringify(vn)} and ${argChecks.join(' and ')})`);
      }
    }
    if (cases.length === 0) return null;
    return refinedKinds.length === t.variants.size
      ? `(${cases.join(' or ')})`
      : `((${cases.join(' or ')}) if ${vExpr}.kind in ${pyTuple(refinedKinds)} else True)`;
  }
  return null;
}

/** Compiles a Python expression validating `valExpr` against `t`, or `null` if `t` has no refinements. */
export function compilePyRefinementExpr(valExpr: string, t: SemType, label: string, ctx: PyCompileContext): string | null {
  if (!hasRefinement(t)) return null;
  const rv = nextPyTmp(ctx, '_rv');
  const pred = compilePyRefinementPred(rv, t, ctx);
  return pred === null ? null : `check_refinement(${valExpr}, lambda ${rv}: ${pred}, ${JSON.stringify(`Refinement failed on ${label}`)})`;
}

export function getTransitiveDepsInOrder(baseCtx: PyCompileContext): readonly AreaEnv[] {
  if (baseCtx.area.transitiveReadsAreas.size === 0) return [];
  const deps = baseCtx.program.areaOrder
    .filter(a => baseCtx.area.transitiveReadsAreas.has(a.areaName))
    .sort((a, b) => compareCodePoints(a.areaName, b.areaName));
  const visited = new Set<string>(),
    ordered: AreaEnv[] = [];
  const visit = (a: AreaEnv): void => {
    if (visited.has(a.areaName)) return;
    visited.add(a.areaName);
    for (const sub of deps) if (a.transitiveReadsAreas.has(sub.areaName)) visit(sub);
    ordered.push(a);
  };
  for (const d of deps) visit(d);
  return ordered;
}

export function compilePyAtomDefaultField(t: SemType, ctx: PyCompileContext, idxExpr: string, atomsDict: string): string {
  if (t.kind === 'refined') {
    if (t.base === 'int') return `(${t.min} + (${idxExpr}) % ${Math.min(16, Math.max(1, t.max - t.min + 1))})`;
    const pool = resolveStringSamplePool(t);
    if (pool !== undefined && pool.length > 0) return JSON.stringify(pool[0]!);
    return JSON.stringify((t.alphabet === 'digits' || t.alphabet === 'hex' ? '0' : 'a').repeat(Math.max(0, t.min)));
  }
  if (t.kind === 'refined_alias') {
    const bk = unwrapType(t.base).kind;
    if (bk === 'int' || bk === 'timestamp' || bk === 'duration') {
      const { min, max } = extractLinearIntBounds(t.where, ctx.area, ctx.program);
      if (min <= max) return `(${min} + (${idxExpr}) % ${Number(max - min + 1n > 16n ? 16n : max - min + 1n)})`;
    }
    return compilePyAtomDefaultField(t.base, ctx, idxExpr, atomsDict);
  }
  const u = unwrapType(t);
  switch (u.kind) {
    case 'unit':
      return 'None';
    case 'bool':
      return `(((${idxExpr}) % 2) == 1)`;
    case 'int':
    case 'timestamp':
    case 'duration':
      return '0';
    case 'decimal':
      return `_canon_decimal_from_int(0, ${u.scale})`;
    case 'interval': {
      const ev = compilePyAtomDefaultField(u.elem, ctx, idxExpr, atomsDict);
      return `interval_of(${ev}, ${ev})`;
    }
    case 'string':
      return '""';
    case 'opaque':
      return JSON.stringify(`${u.name}#0`);
    case 'tuple':
      return pyTuple(u.elems.map(e => compilePyAtomDefaultField(e, ctx, idxExpr, atomsDict)));
    case 'enum':
    case 'lattice':
    case 'subset': {
      const pyName = ctx.pyNameByKey.get(pyTypeKey(u.area, u.name)) ?? pyIdent(u.name);
      return `MEMBERS_${pyName}[(${idxExpr}) % len(MEMBERS_${pyName})]`;
    }
    case 'atom':
      return `${atomsDict}[${JSON.stringify(u.name)}][(${idxExpr}) % len(${atomsDict}[${JSON.stringify(u.name)}])]`;
    case 'option':
      return needsBoxedOption(u.elem) ? 'CANON_NONE' : 'None';
    case 'list':
    case 'set':
    case 'map':
      return '()';
    case 'record': {
      const entries = [...u.fields.entries()];
      if (u.name !== undefined) {
        const pyName = ctx.pyNameByKey.get(pyTypeKey(u.area ?? ctx.area.areaName, u.name)) ?? pyIdent(u.name);
        return `${pyName}(${entries.map(([k, ft]) => `${pyFieldForType(k, u)}=${compilePyAtomDefaultField(ft, ctx, idxExpr, atomsDict)}`).join(', ')})`;
      }
      return `canon_record_make({${entries.map(([k, ft]) => `${JSON.stringify(pyFieldForType(k, u))}: ${compilePyAtomDefaultField(ft, ctx, idxExpr, atomsDict)}`).join(', ')}})`;
    }
    case 'union': {
      const entries = [...u.variants.entries()];
      const leaf = entries.find(([, ats]) => ats.length === 0) ?? entries[0]!;
      return leaf[1].length === 0
        ? `CanonVariant(${JSON.stringify(leaf[0])})`
        : `CanonVariant(${JSON.stringify(leaf[0])}, ${pyTuple(leaf[1].map(at => compilePyAtomDefaultField(at, ctx, idxExpr, atomsDict)))})`;
    }
    default:
      return 'None';
  }
}
