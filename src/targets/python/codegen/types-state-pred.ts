import { getTransitiveDepsInOrder as coreGetTransitiveDepsInOrder, type AreaEnv } from '../../../core/env.ts';
import { extractLinearIntBounds, hasRefinement, needsBoxedOption } from '../../../core/ir/canonical.ts';
import { resolveStringSamplePool } from '../../../core/string-formats.ts';
import { unwrapType, type SemType } from '../../../core/types.ts';
import { nextPyTmp, pyFieldForType, pyIdent, pyTypeKey, type PyCompileContext } from './context.ts';

export function pyTuple(elems: readonly string[]): string {
  if (elems.length === 0) return '()';
  return elems.length === 1 ? `(${elems[0]!},)` : `(${elems.join(', ')})`;
}

export function cyclicPyTypeKey(t: SemType): string | null {
  if (t.kind === 'refined_alias') return `alias:${t.area}::${t.name}`;
  if (t.kind === 'record' && t.name !== undefined) return `rec:${t.area ?? ''}::${t.name}`;
  if (t.kind === 'union') return `union:${t.area}::${t.name}`;
  return null;
}

export function canReachPyType(start: SemType, target: SemType): boolean {
  const tk = cyclicPyTypeKey(target);
  const seen = new Set<SemType>();
  const stack: SemType[] = [];
  const pushChildren = (node: SemType): void => {
    switch (node.kind) {
      case 'refined_alias':
        stack.push(node.base);
        return;
      case 'option':
      case 'list':
      case 'set':
      case 'interval':
        stack.push(node.elem);
        return;
      case 'result':
        stack.push(node.ok, node.err);
        return;
      case 'tuple':
        for (const el of node.elems) stack.push(el);
        return;
      case 'map':
        stack.push(node.key, node.value);
        return;
      case 'record':
        for (const ft of node.fields.values()) stack.push(ft);
        if (node.restField !== undefined) stack.push(node.restField.keyType, node.restField.valueType);
        return;
      case 'union':
        for (const [vn, ats] of node.variants) {
          const nf = node.namedVariants?.get(vn);
          if (nf !== undefined) for (const f of nf) stack.push(f.type);
          else for (const a of ats) stack.push(a);
        }
        return;
    }
  };
  pushChildren(start);
  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (cur === target) return true;
    if (tk !== null && cyclicPyTypeKey(cur) === tk) return true;
    if (seen.has(cur)) continue;
    seen.add(cur);
    pushChildren(cur);
  }
  return false;
}

export function wrapPyCyclicFns(rootExpr: string, cycleDefs: ReadonlyMap<string, string>): string {
  if (cycleDefs.size === 0) return rootExpr;
  const entries = [...cycleDefs.entries()].map(([k, fn]) => `${JSON.stringify(k)}: ${fn}`).join(', ');
  return `(lambda _fns: (_fns.update({${entries}}), ${rootExpr})[1])({})`;
}

/** Memoizes recursive Python predicate/liveness checks over cyclic named types. */
export function compilePyCyclicRecursive(
  valExpr: string,
  t: SemType,
  ctx: PyCompileContext,
  cycleDefs: Map<string, string>,
  compilingKeys: Set<string>,
  argPrefix: string,
  skipCycleWrapper: boolean,
  compileInner: (argVar: string) => string | null,
): string | null | undefined {
  const cKey = !skipCycleWrapper ? cyclicPyTypeKey(t) : null;
  if (cKey === null || !canReachPyType(t, t)) return undefined;
  if (cycleDefs.has(cKey) || compilingKeys.has(cKey)) {
    return `_fns[${JSON.stringify(cKey)}](${valExpr})`;
  }
  compilingKeys.add(cKey);
  const argVar = nextPyTmp(ctx, argPrefix);
  const body = compileInner(argVar);
  compilingKeys.delete(cKey);
  if (body === null) return null;
  cycleDefs.set(cKey, `lambda ${argVar}: ${body}`);
  return `_fns[${JSON.stringify(cKey)}](${valExpr})`;
}

function compilePyRefinementPred(
  vExpr: string,
  t: SemType,
  ctx: PyCompileContext,
  cycleDefs: Map<string, string>,
  compilingKeys: Set<string>,
  skipCycleWrapper = false,
): string | null {
  if (!hasRefinement(t)) return null;
  const cyclic = compilePyCyclicRecursive(vExpr, t, ctx, cycleDefs, compilingKeys, '_cv', skipCycleWrapper, argVar =>
    compilePyRefinementPred(argVar, t, ctx, cycleDefs, compilingKeys, true),
  );
  if (cyclic !== undefined) return cyclic;
  const recur = (expr: string, sub: SemType) => compilePyRefinementPred(expr, sub, ctx, cycleDefs, compilingKeys);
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
    const sub = recur(vExpr, t.base);
    const own = `wf_${ctx.pyNameByKey.get(pyTypeKey(t.area, t.name)) ?? pyIdent(t.name)}(${vExpr})`;
    return sub !== null ? `(${sub} and ${own})` : own;
  }
  if (t.kind === 'option') {
    const boxed = needsBoxedOption(t.elem);
    const inner = recur(boxed ? `${vExpr}.value` : vExpr, t.elem);
    if (inner === null) return null;
    return boxed ? `(isinstance(${vExpr}, CanonNone) or ${inner})` : `(${vExpr} is None or ${inner})`;
  }
  if (t.kind === 'result') {
    const okP = recur(`${vExpr}.value`, t.ok);
    const errP = recur(`${vExpr}.value`, t.err);
    return okP === null && errP === null ? null : `(${okP ?? 'True'} if ${vExpr}.ok else ${errP ?? 'True'})`;
  }
  if (t.kind === 'list' || t.kind === 'set') {
    const parts: string[] = [];
    if (t.kind === 'list' && t.lenBounds !== undefined) parts.push(`(${t.lenBounds.min} <= len(${vExpr}) <= ${t.lenBounds.max})`);
    const elVar = nextPyTmp(ctx, '_rv');
    const elPred = recur(elVar, t.elem);
    if (elPred !== null) parts.push(`all(${elPred} for ${elVar} in ${vExpr})`);
    return parts.length > 0 ? `(${parts.join(' and ')})` : null;
  }
  if (t.kind === 'map') {
    const kVar = nextPyTmp(ctx, '_rk'),
      vVar = nextPyTmp(ctx, '_rv');
    const kP = recur(kVar, t.key),
      vP = recur(vVar, t.value);
    if (kP === null && vP === null) return null;
    return `all(${kP !== null && vP !== null ? `(${kP} and ${vP})` : (kP ?? vP!)} for ${kVar}, ${vVar} in ${vExpr})`;
  }
  if (t.kind === 'record') {
    const checks = [...t.fields.entries()]
      .map(([fn, ft]) => recur(`${vExpr}.${pyFieldForType(fn, t)}`, ft))
      .filter((c): c is string => c !== null);
    return checks.length > 0 ? `(${checks.join(' and ')})` : null;
  }
  if (t.kind === 'tuple') {
    const checks = t.elems.map((el, i) => recur(`${vExpr}[${i}]`, el)).filter((c): c is string => c !== null);
    return checks.length > 0 ? `(${checks.join(' and ')})` : null;
  }
  if (t.kind === 'union') {
    const cases: string[] = [],
      refinedKinds: string[] = [];
    for (const [vn, argTs] of t.variants) {
      const argChecks = argTs
        .map((at, i) => recur(`${vExpr}.args[${i}]`, at))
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
  const cycleDefs = new Map<string, string>();
  const compilingKeys = new Set<string>();
  const pred = compilePyRefinementPred(rv, t, ctx, cycleDefs, compilingKeys);
  if (pred === null) return null;
  return `check_refinement(${valExpr}, lambda ${rv}: ${wrapPyCyclicFns(pred, cycleDefs)}, ${JSON.stringify(`Refinement failed on ${label}`)})`;
}

export function getTransitiveDepsInOrder(baseCtx: PyCompileContext): readonly AreaEnv[] {
  return coreGetTransitiveDepsInOrder(baseCtx.area, baseCtx.program);
}

export function compilePyAtomDefaultField(
  t: SemType,
  ctx: PyCompileContext,
  idxExpr: string,
  atomsDict: string,
  visited: Set<SemType> = new Set(),
): string {
  if (visited.has(t)) return 'None';
  const nextVisited = new Set(visited);
  nextVisited.add(t);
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
    return compilePyAtomDefaultField(t.base, ctx, idxExpr, atomsDict, nextVisited);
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
      const ev = compilePyAtomDefaultField(u.elem, ctx, idxExpr, atomsDict, nextVisited);
      return `interval_of(${ev}, ${ev})`;
    }
    case 'string':
      return '""';
    case 'opaque':
      return JSON.stringify(`${u.name}#0`);
    case 'tuple':
      return pyTuple(u.elems.map(e => compilePyAtomDefaultField(e, ctx, idxExpr, atomsDict, nextVisited)));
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
        return `${pyName}(${entries.map(([k, ft]) => `${pyFieldForType(k, u)}=${compilePyAtomDefaultField(ft, ctx, idxExpr, atomsDict, nextVisited)}`).join(', ')})`;
      }
      return `canon_record_make({${entries.map(([k, ft]) => `${JSON.stringify(pyFieldForType(k, u))}: ${compilePyAtomDefaultField(ft, ctx, idxExpr, atomsDict, nextVisited)}`).join(', ')}})`;
    }
    case 'union': {
      const entries = [...u.variants.entries()];
      const leaf = entries.find(([, ats]) => ats.length === 0) ?? entries[0]!;
      return leaf[1].length === 0
        ? `CanonVariant(${JSON.stringify(leaf[0])})`
        : `CanonVariant(${JSON.stringify(leaf[0])}, ${pyTuple(leaf[1].map(at => compilePyAtomDefaultField(at, ctx, idxExpr, atomsDict, nextVisited)))})`;
    }
    default:
      return 'None';
  }
}
