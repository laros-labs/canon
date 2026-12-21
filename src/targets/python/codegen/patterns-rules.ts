import { enumerateFiniteValues } from '../../../core/eval/enumerate.ts';
import type { CanonValue } from '../../../core/eval/values.ts';
import type { ParamInfo } from '../../../core/env.ts';
import { extractLinearIntBounds, needsBoxedOption } from '../../../core/ir/canonical.ts';
import type { IrOutcome, IrPat, IrPreEffect, IrQuery, IrRule } from '../../../core/ir/types.ts';
import { containsEntityType, unwrapType, type SemType } from '../../../core/types.ts';
import {
  clonePyCtx,
  nextPyTmp,
  pyCallableKey,
  pyCompareFnExprForType,
  pyFieldForType,
  pyIdent,
  pyTypeKey,
  pyVar,
  resolveTypeNamePy,
  type PyCompileContext,
} from './context.ts';
import { compilePyExpr } from './expr.ts';
import { compilePyRefinementExpr } from './types-state.ts';

export interface PyCompiledPattern {
  readonly cond: string;
  readonly bindings: ReadonlyMap<string, { readonly expr: string; readonly type: SemType }>;
}

type BindingMap = Map<string, { readonly expr: string; readonly type: SemType }>;

function mergePatItems(items: readonly { readonly pat: IrPat; readonly expr: string }[], ctx: PyCompileContext): PyCompiledPattern {
  const conds: string[] = [];
  const bindings: BindingMap = new Map();
  for (const item of items) {
    const sub = compilePyPattern(item.pat, item.expr, ctx);
    if (sub.cond !== 'True') conds.push(sub.cond);
    for (const [k, v] of sub.bindings) bindings.set(k, v);
  }
  return { cond: conds.length === 0 ? 'True' : `(${conds.join(' and ')})`, bindings };
}

/** Compiles a lowered `IrPat` into a Python guard expression and variable extraction map. */
export function compilePyPattern(pat: IrPat, targetExpr: string, ctx: PyCompileContext): PyCompiledPattern {
  const u = unwrapType(pat.type);
  switch (pat.kind) {
    case 'wildcard':
      return { cond: 'True', bindings: new Map() };
    case 'bool':
      return { cond: `(isinstance(${targetExpr}, bool) and ${targetExpr} is ${pat.value ? 'True' : 'False'})`, bindings: new Map() };
    case 'none':
      return {
        cond: u.kind === 'option' && needsBoxedOption(u.elem) ? `isinstance(${targetExpr}, CanonNone)` : `(${targetExpr} is None)`,
        bindings: new Map(),
      };
    case 'paren':
      return compilePyPattern(pat.inner, targetExpr, ctx);
    case 'in_subset': {
      const s = unwrapType(pat.subset);
      return s.kind === 'subset' || s.kind === 'enum'
        ? { cond: `is_${ctx.pyNameByKey.get(pyTypeKey(s.area, s.name)) ?? pyIdent(s.name)}(${targetExpr})`, bindings: new Map() }
        : { cond: 'False', bindings: new Map() };
    }
    case 'binder': {
      const s = pat.subset !== undefined ? unwrapType(pat.subset) : undefined;
      if (s !== undefined && (s.kind === 'subset' || s.kind === 'enum')) {
        return {
          cond: `is_${ctx.pyNameByKey.get(pyTypeKey(s.area, s.name)) ?? pyIdent(s.name)}(${targetExpr})`,
          bindings: new Map([[pat.name, { expr: targetExpr, type: pat.subset! }]]),
        };
      }
      return { cond: 'True', bindings: new Map([[pat.name, { expr: targetExpr, type: pat.type }]]) };
    }
    case 'some': {
      const boxed = u.kind === 'option' && needsBoxedOption(u.elem);
      const inner = compilePyPattern(pat.inner, boxed ? `${targetExpr}.value` : targetExpr, ctx);
      const head = boxed ? `isinstance(${targetExpr}, CanonSome)` : `(${targetExpr} is not None)`;
      return { cond: inner.cond === 'True' ? head : `(${head} and ${inner.cond})`, bindings: inner.bindings };
    }
    case 'ok':
    case 'err': {
      const inner = compilePyPattern(pat.inner, `${targetExpr}.value`, ctx);
      const head = `(isinstance(${targetExpr}, CanonResult) and ${pat.kind === 'err' ? 'not ' : ''}${targetExpr}.ok)`;
      return { cond: inner.cond === 'True' ? head : `(${head} and ${inner.cond})`, bindings: inner.bindings };
    }
    case 'tuple':
      return mergePatItems(
        pat.elements.map((p, i) => ({ pat: p, expr: `${targetExpr}[${i}]` })),
        ctx,
      );
    case 'record':
      return mergePatItems(
        pat.fieldPats.map(fp => ({ pat: fp.pattern, expr: `${targetExpr}.${pyFieldForType(fp.name, pat.type)}` })),
        ctx,
      );
    case 'set': {
      if (pat.items.length === 0) return { cond: `(len(${targetExpr}) == 0)`, bindings: new Map() };
      const items = pat.items.map(i => JSON.stringify(i));
      const tup = items.length === 1 ? `(${items[0]!},)` : `(${items.join(', ')})`;
      return { cond: `canon_eq(${targetExpr}, canon_sort(${tup}, ${pyCompareFnExprForType(pat.elemType, ctx)}))`, bindings: new Map() };
    }
    case 'variant': {
      if (pat.targetKind === 'enum') return { cond: `(${targetExpr} == ${JSON.stringify(pat.variantName)})`, bindings: new Map() };
      if (pat.targetKind === 'union') {
        const sub = mergePatItems(
          pat.args.map((a, i) => ({ pat: a, expr: `${targetExpr}.args[${i}]` })),
          ctx,
        );
        const head = `isinstance(${targetExpr}, CanonVariant) and ${targetExpr}.kind == ${JSON.stringify(pat.variantName)}`;
        return { cond: sub.cond === 'True' ? `(${head})` : `(${head} and ${sub.cond})`, bindings: sub.bindings };
      }
      if (pat.args.length === 0) {
        const vLit = JSON.stringify(pat.variantName);
        return {
          cond: `((isinstance(${targetExpr}, str) and ${targetExpr} == ${vLit}) or (isinstance(${targetExpr}, CanonVariant) and ${targetExpr}.kind == ${vLit}))`,
          bindings: new Map(),
        };
      }
      return { cond: 'False', bindings: new Map() };
    }
    case 'any_of': {
      const subs = pat.items.map(item => compilePyPattern(item, targetExpr, ctx));
      const bindings: BindingMap = new Map();
      for (const [bn, bInfo] of subs[0]?.bindings ?? []) {
        let exprCode = subs[subs.length - 1]!.bindings.get(bn)!.expr;
        for (let i = subs.length - 2; i >= 0; i--) exprCode = `(${subs[i]!.bindings.get(bn)!.expr} if (${subs[i]!.cond}) else ${exprCode})`;
        bindings.set(bn, { expr: exprCode, type: bInfo.type });
      }
      return { cond: `(${subs.map(r => r.cond).join(' or ')})`, bindings };
    }
  }
}

function initParamScope(
  params: readonly ParamInfo[],
  baseCtx: PyCompileContext,
): { readonly vars: Map<string, string>; readonly types: Map<string, SemType>; readonly decls: string[] } {
  const vars = new Map<string, string>();
  const types = new Map<string, SemType>();
  const decls = params.map(p => {
    const pn = pyVar(p.name);
    vars.set(p.name, pn);
    types.set(p.name, p.type);
    return `${pn}: ${resolveTypeNamePy(p.type, baseCtx)}`;
  });
  return { vars, types, decls };
}

function pushExportedWrapper(
  lines: string[],
  exportedName: string | null,
  fnName: string,
  params: readonly ParamInfo[],
  retPy: string,
  isReader: boolean,
  baseCtx: PyCompileContext,
): void {
  if (exportedName === null) return;
  const pDecls = params.map(p => `${pyVar(p.name)}: ${resolveTypeNamePy(p.type, baseCtx)}`);
  const pArgs = params.map(p => pyVar(p.name));
  lines.push(
    '',
    `def ${exportedName}(${(isReader ? ['state: AreaOracleState', ...pDecls] : pDecls).join(', ')}) -> ${retPy}:`,
    `    return ${fnName}(${(isReader ? ['EvalCtx(state=state)', ...pArgs] : pArgs).join(', ')})`,
  );
}

/** Emits a Python rule/grid function and optional public wrapper for `ruleToEmit`. */
export function emitPyRuleFunction(
  ruleToEmit: { readonly irRule: IrRule; readonly fnName: string; readonly exportedName: string | null },
  baseCtx: PyCompileContext,
): string[] {
  const lines: string[] = [];
  const ir = ruleToEmit.irRule;
  const isReader = baseCtx.isReaderByKey.get(pyCallableKey(ir.area, ir.name)) ?? ir.purity === 'state_reader';
  const { vars: rVars, types: rTypes, decls } = initParamScope(ir.params, baseCtx);
  const pDecls = isReader ? ['ctx: EvalCtx', ...decls] : decls;
  const rCtx = clonePyCtx(baseCtx, { ctxVar: 'ctx', vars: rVars, varTypes: rTypes });
  const retPy = resolveTypeNamePy(ir.returnType, baseCtx);
  lines.push(`def ${ruleToEmit.fnName}(${pDecls.join(', ')}) -> ${retPy}:`);
  const retRf = compilePyRefinementExpr('_ret', ir.returnType, `return of ${ir.name}`, baseCtx);
  const pushRet = (exprCode: string, pad: string): void => {
    lines.push(...(retRf === null ? [`${pad}return ${exprCode}`] : [`${pad}_ret = ${exprCode}`, `${pad}return ${retRf}`]));
  };
  const pushOut = (o: IrOutcome, evalCtx: PyCompileContext, pad: string): void => {
    if (o.kind === 'hole')
      lines.push(`${pad}raise SpecExecutionAbortError(${JSON.stringify(`Unresolved question hole ? in ${ir.sourceKind} "${ir.name}"`)})`);
    else pushRet(compilePyExpr(o.expr, evalCtx), pad);
  };
  if (ir.body.kind === 'expr') {
    pushRet(compilePyExpr(ir.body.expr, rCtx), '    ');
  } else {
    const kindLabel = ir.sourceKind === 'grid' ? 'Grid' : 'Rule';
    for (const sk of ir.body.skips)
      lines.push(
        `    if ${compilePyExpr(sk.condition, rCtx)}:`,
        `        raise SpecExecutionAbortError(${JSON.stringify(`${kindLabel} "${ir.name}" hit skipped condition`)})`,
      );
    for (const br of ir.body.branches) {
      const condParts: string[] = [];
      const pendingLets: { readonly bn: string; readonly expr: string }[] = [];
      let branchCtx = rCtx;
      if (br.patterns !== undefined) {
        const subVars = new Map(rVars);
        const subTypes = new Map(rTypes);
        for (let i = 0; i < br.patterns.length; i++) {
          const m = compilePyPattern(br.patterns[i]!, pyVar(ir.params[i]!.name), rCtx);
          if (m.cond !== 'True') condParts.push(m.cond);
          for (const [bName, bInfo] of m.bindings) {
            const bn = pyVar(bName);
            subVars.set(bName, bn);
            subTypes.set(bName, bInfo.type);
            pendingLets.push({ bn, expr: bInfo.expr });
          }
        }
        branchCtx = clonePyCtx(rCtx, { vars: subVars, varTypes: subTypes });
      } else if (br.condition !== undefined) condParts.push(compilePyExpr(br.condition, rCtx));
      lines.push(`    if ${condParts.length === 0 ? 'True' : condParts.join(' and ')}:`);
      for (const l of pendingLets) lines.push(`        ${l.bn} = ${l.expr}`);
      pushOut(br.outcome, branchCtx, '        ');
    }
    if (ir.body.otherwise !== undefined) pushOut(ir.body.otherwise, rCtx, '    ');
    else
      lines.push(
        `    raise SpecExecutionAbortError(${JSON.stringify(`${kindLabel} "${ir.name}" ${ir.sourceKind === 'grid' ? 'had no matching row' : 'had no matching clause'}`)})`,
      );
  }
  pushExportedWrapper(lines, ruleToEmit.exportedName, ruleToEmit.fnName, ir.params, retPy, isReader, baseCtx);
  lines.push('');
  return lines;
}

function joinAnd(xs: readonly (string | null)[]): string | null {
  const f = xs.filter((x): x is string => x !== null);
  return f.length > 0 ? `(${f.join(' and ')})` : null;
}

function compilePyLivenessExpr(valExpr: string, t: SemType, stateExpr: string, ctx: PyCompileContext): string | null {
  if (!containsEntityType(t)) return null;
  if (t.kind === 'refined_alias') return compilePyLivenessExpr(valExpr, t.base, stateExpr, ctx);
  if (t.kind === 'entity') {
    const pool =
      t.area !== ctx.area.areaName
        ? `getattr(${stateExpr}.imported, ${JSON.stringify(t.area)}).entities[${JSON.stringify(t.name)}]`
        : `${stateExpr}.entities[${JSON.stringify(t.name)}]`;
    return `((${valExpr}) in ${pool})`;
  }
  if (t.kind === 'option') {
    const boxed = needsBoxedOption(t.elem);
    const sub = compilePyLivenessExpr(boxed ? `${valExpr}.value` : valExpr, t.elem, stateExpr, ctx);
    return sub === null ? null : boxed ? `(isinstance(${valExpr}, CanonNone) or ${sub})` : `(${valExpr} is None or ${sub})`;
  }
  if (t.kind === 'result') {
    const [okS, errS] = [
      compilePyLivenessExpr(`${valExpr}.value`, t.ok, stateExpr, ctx),
      compilePyLivenessExpr(`${valExpr}.value`, t.err, stateExpr, ctx),
    ];
    return okS === null && errS === null ? null : `(${okS ?? 'True'} if ${valExpr}.ok else ${errS ?? 'True'})`;
  }
  if (t.kind === 'list' || t.kind === 'set') {
    const ev = nextPyTmp(ctx, '_lv');
    const sub = compilePyLivenessExpr(ev, t.elem, stateExpr, ctx);
    return sub !== null ? `all(${sub} for ${ev} in ${valExpr})` : null;
  }
  if (t.kind === 'map') {
    const [kv, vv] = [nextPyTmp(ctx, '_lk'), nextPyTmp(ctx, '_lv')];
    const cond = joinAnd([compilePyLivenessExpr(kv, t.key, stateExpr, ctx), compilePyLivenessExpr(vv, t.value, stateExpr, ctx)]);
    return cond !== null ? `all(${cond} for ${kv}, ${vv} in ${valExpr})` : null;
  }
  if (t.kind === 'record')
    return joinAnd(
      [...t.fields.entries()].map(([fn, ft]) => compilePyLivenessExpr(`${valExpr}.${pyFieldForType(fn, t)}`, ft, stateExpr, ctx)),
    );
  if (t.kind === 'tuple') return joinAnd(t.elems.map((et, i) => compilePyLivenessExpr(`${valExpr}[${i}]`, et, stateExpr, ctx)));
  if (t.kind === 'union')
    return joinAnd(
      [...t.variants.entries()].map(([vn, ats]) => {
        const ac = joinAnd(ats.map((at, i) => compilePyLivenessExpr(`${valExpr}.args[${i}]`, at, stateExpr, ctx)));
        return ac !== null ? `(${ac} if ${valExpr}.kind == ${JSON.stringify(vn)} else True)` : null;
      }),
    );
  return null;
}

function canonValToPyLit(val: CanonValue, t: SemType): string | null {
  if (val.kind === 'unit') return 'None';
  if (val.kind === 'bool') return val.value ? 'True' : 'False';
  if (val.kind === 'int' || val.kind === 'timestamp' || val.kind === 'duration') return `${val.kind === 'int' ? val.value : val.ticks}`;
  if (val.kind === 'string') return JSON.stringify(val.value);
  if (val.kind === 'enum' || val.kind === 'lattice') return JSON.stringify(val.member);
  if (val.kind === 'option') {
    const elemT: SemType =
      unwrapType(t).kind === 'option' ? (unwrapType(t) as Extract<SemType, { kind: 'option' }>).elem : { kind: 'error' };
    const inner = val.value === null ? null : canonValToPyLit(val.value, elemT);
    return needsBoxedOption(elemT)
      ? val.value === null
        ? 'CANON_NONE'
        : inner !== null
          ? `canon_some(${inner})`
          : null
      : val.value === null
        ? 'None'
        : inner;
  }
  if (val.kind === 'tuple') {
    const u = unwrapType(t);
    const els = val.elements.map((el, i) => canonValToPyLit(el, u.kind === 'tuple' ? u.elems[i]! : { kind: 'error' }));
    return els.some(x => x === null) ? null : els.length === 0 ? '()' : els.length === 1 ? `(${els[0]!},)` : `(${els.join(', ')})`;
  }
  return null;
}

function compileChooseDomainPy(pe: Extract<IrPreEffect, { kind: 'choose' }>, stepCtx: PyCompileContext, baseCtx: PyCompileContext): string {
  if (pe.domain.kind === 'in') return compilePyExpr(pe.domain.iter, stepCtx);
  const t = pe.domain.domainType;
  const u = unwrapType(t);
  const rootFor = (area: string) =>
    area !== baseCtx.area.areaName ? `getattr(${stepCtx.ctxVar}.state.imported, ${JSON.stringify(area)})` : `${stepCtx.ctxVar}.state`;
  if (u.kind === 'entity') return `canon_sort(tuple(${rootFor(u.area)}.entities[${JSON.stringify(u.name)}].keys()), compare_handles)`;
  if (u.kind === 'atom') return `${rootFor(u.area)}.atoms[${JSON.stringify(u.name)}]`;
  if (u.kind === 'bool') return '(False, True)';
  if (u.kind === 'enum' || u.kind === 'lattice' || u.kind === 'subset')
    return `MEMBERS_${baseCtx.pyNameByKey.get(pyTypeKey(u.area, u.name)) ?? pyIdent(u.name)}`;
  if (t.kind === 'refined' && t.base === 'int' && t.max - t.min <= 256) return `tuple(range(${t.min}, ${t.max + 1}))`;
  if (t.kind === 'refined_alias' && (u.kind === 'int' || u.kind === 'timestamp' || u.kind === 'duration')) {
    const { min, max } = extractLinearIntBounds(t.where, baseCtx.area, baseCtx.program);
    if (min <= max && max - min <= 256n)
      return `tuple(_x for _x in range(${min}, ${max + 1n}) if wf_${baseCtx.pyNameByKey.get(pyTypeKey(t.area, t.name)) ?? pyIdent(t.name)}(_x))`;
  }
  const items = enumerateFiniteValues(t, baseCtx.area, baseCtx.program, { allowOpaqueLeaf: false, maxSize: 256 })?.map(v =>
    canonValToPyLit(v, t),
  );
  return items !== undefined && items.every((x): x is string => x !== null)
    ? items.length === 0
      ? '()'
      : items.length === 1
        ? `(${items[0]!},)`
        : `(${items.join(', ')})`
    : '()';
}

function pyFieldOrKey(obj: string, key: string): string {
  const k = JSON.stringify(key);
  return `(${obj}[${k}] if isinstance(${obj}, dict) else getattr(${obj}, ${k}))`;
}

function compileSingleQueryLines(
  q: { readonly irQuery: IrQuery; readonly fnName: string; readonly exportedName: string | null },
  baseCtx: PyCompileContext,
): string[] {
  const lines: string[] = [];
  const ir = q.irQuery;
  const { vars: qVars, types: qTypes, decls } = initParamScope(ir.params, baseCtx);
  const fullRet =
    ir.errorType.kind !== 'never'
      ? `CanonResult[${resolveTypeNamePy(ir.returnType, baseCtx)}, ${resolveTypeNamePy(ir.errorType, baseCtx)}]`
      : resolveTypeNamePy(ir.returnType, baseCtx);
  lines.push(`def ${q.fnName}(${['ctx: EvalCtx', ...decls].join(', ')}) -> ${fullRet}:`);
  const qCtx = clonePyCtx(baseCtx, { ctxVar: 'ctx', vars: qVars, varTypes: qTypes });
  for (const p of ir.params) {
    const live = compilePyLivenessExpr(pyVar(p.name), p.type, 'ctx.state', baseCtx);
    if (live !== null)
      lines.push(
        `    if not ${live}:`,
        `        raise SpecExecutionAbortError(${JSON.stringify(`Query parameter "${p.name}" is not live`)})`,
      );
  }
  for (const req of ir.requires)
    lines.push(
      `    if not (${compilePyExpr(req, qCtx)}):`,
      `        raise SpecExecutionAbortError(${JSON.stringify(`Precondition failed in query "${ir.name}"`)})`,
    );
  const stepVars = new Map(qVars);
  const stepTypes = new Map(qTypes);
  const curCtx = () => clonePyCtx(qCtx, { vars: stepVars, varTypes: stepTypes });
  for (const pe of ir.preEffects) {
    const c = curCtx();
    if (pe.kind === 'let_expr') {
      const vn = pyVar(pe.name);
      lines.push(`    ${vn} = ${compilePyExpr(pe.value, c)}`);
      const rf =
        pe.needsRefinement && pe.declaredType !== undefined
          ? compilePyRefinementExpr(vn, pe.declaredType, `let ${pe.name}`, baseCtx)
          : null;
      if (rf !== null) lines.push(`    ${vn} = ${rf}`);
      stepVars.set(pe.name, vn);
      stepTypes.set(pe.name, pe.type);
    } else if (pe.kind === 'refuse') {
      lines.push(`    if ${compilePyExpr(pe.condition, c)}:`);
      const errCode = compilePyExpr(pe.errorExpr, c);
      const errRf = pe.errorNeedsRefinement ? compilePyRefinementExpr('_err_val', ir.errorType, `refusal of ${ir.name}`, baseCtx) : null;
      lines.push(
        ...(errRf !== null
          ? [`        _err_val = ${errCode}`, `        _err_val = ${errRf}`, '        return err(_err_val)']
          : [`        return err(${errCode})`]),
      );
    } else if (pe.kind === 'choose') {
      const vn = pyVar(pe.name);
      const rawDom = compileChooseDomainPy(pe, c, baseCtx);
      const filtered =
        pe.where === undefined
          ? rawDom
          : `(${pyVar(pe.binderName)} for ${pyVar(pe.binderName)} in (${rawDom}) if ${compilePyExpr(pe.where, clonePyCtx(c, { vars: new Map(stepVars).set(pe.binderName, pyVar(pe.binderName)), varTypes: new Map(stepTypes).set(pe.binderName, pe.itemType) }))})`;
      lines.push(
        `    _cands_${vn} = canon_sort(${filtered}, ${pyCompareFnExprForType(pe.itemType, baseCtx)})`,
        `    if len(_cands_${vn}) == 0:`,
        `        raise SpecExecutionAbortError(${JSON.stringify(`Empty choose domain for "${pe.binderName}" in query "${ir.name}"`)})`,
        `    ${vn} = _cands_${vn}[0]`,
      );
      const rf =
        pe.needsRefinement && pe.declaredType !== undefined
          ? compilePyRefinementExpr(vn, pe.declaredType, `choose ${pe.name}`, baseCtx)
          : null;
      if (rf !== null) lines.push(`    ${vn} = ${rf}`);
      stepVars.set(pe.name, vn);
      stepTypes.set(pe.name, pe.itemType);
    }
  }
  const rawRet = ir.returnExpr !== undefined ? compilePyExpr(ir.returnExpr, curCtx()) : 'None';
  const retRf = compilePyRefinementExpr('_ret_val', ir.returnType, `return of ${ir.name}`, baseCtx);
  lines.push(
    ...(retRf !== null
      ? [`    _ret_val = ${rawRet}`, `    _ret_val = ${retRf}`, `    return ${ir.errorType.kind !== 'never' ? 'ok(_ret_val)' : '_ret_val'}`]
      : [`    return ${ir.errorType.kind !== 'never' ? `ok(${rawRet})` : rawRet}`]),
  );
  pushExportedWrapper(lines, q.exportedName, q.fnName, ir.params, fullRet, true, baseCtx);
  lines.push('');
  return lines;
}

/** Emits Python query functions, `QueryCall`, `QueryOutcome`, `can_run_query`, and `run_query`. */
export function emitPyQueries(
  lines: string[],
  queriesToEmit: readonly { readonly irQuery: IrQuery; readonly fnName: string; readonly exportedName: string | null }[],
  allQueries: readonly IrQuery[],
  baseCtx: PyCompileContext,
): void {
  for (const q of queriesToEmit) lines.push(...compileSingleQueryLines(q, baseCtx));
  if (allQueries.length === 0) {
    lines.push(
      'QueryCall: TypeAlias = Any',
      'QueryOutcome: TypeAlias = Any',
      '',
      'def can_run_query(state: AreaOracleState, call: Any) -> bool:',
      '    return False',
      '',
      'def run_query(state: AreaOracleState, call: Any) -> Any:',
      "    raise SpecExecutionAbortError('Area declares no queries')",
      '',
    );
    return;
  }
  lines.push(
    '@dataclass(frozen=True)',
    'class QueryCall:',
    '    query: str',
    '    args: dict[str, Any] = field(default_factory=dict)',
    '',
    '@dataclass(frozen=True)',
    'class QueryOutcome:',
    '    query: str',
    '    result: Any',
    '',
  );
  for (const q of allQueries) {
    lines.push(`def _can_run_query_${pyIdent(q.name)}(state: AreaOracleState, args: Any) -> bool:`);
    const { vars: qVars, types: qTypes } = initParamScope(q.params, baseCtx);
    for (const p of q.params) {
      const pn = pyVar(p.name);
      lines.push(`    ${pn} = ${pyFieldOrKey('args', p.name)}`);
      const rf = compilePyRefinementExpr(pn, p.type, `param ${p.name}`, baseCtx);
      if (rf !== null) lines.push('    try:', `        ${rf}`, '    except SpecRefinementError:', '        return False');
      const live = compilePyLivenessExpr(pn, p.type, 'state', baseCtx);
      if (live !== null) lines.push(`    if not ${live}:`, '        return False');
    }
    if (q.requires.length > 0) lines.push('    _q_ctx = EvalCtx(state=state)');
    const qCtx = clonePyCtx(baseCtx, { ctxVar: '_q_ctx', vars: qVars, varTypes: qTypes });
    for (const req of q.requires) lines.push(`    if not (${compilePyExpr(req, qCtx)}):`, '        return False');
    lines.push('    return True', '');
  }
  const unpack = [`    _q = ${pyFieldOrKey('call', 'query')}`, `    _args = ${pyFieldOrKey('call', 'args')}`];
  lines.push('def can_run_query(state: AreaOracleState, call: Any) -> bool:', ...unpack);
  for (const q of allQueries)
    lines.push(`    if _q == ${JSON.stringify(q.name)}:`, `        return _can_run_query_${pyIdent(q.name)}(state, _args)`);
  lines.push(
    '    return False',
    '',
    'def run_query(state: AreaOracleState, call: Any) -> QueryOutcome:',
    ...unpack,
    '    if not can_run_query(state, call):',
    `        raise SpecExecutionAbortError(f'Query "{_q}" preconditions failed')`,
  );
  for (const q of allQueries) {
    const fnName = baseCtx.ruleFnByKey.get(pyCallableKey(q.area, q.name)) ?? `fn_query_${pyIdent(q.name)}`;
    const argsList = ['EvalCtx(state=state)', ...q.params.map(p => pyFieldOrKey('_args', p.name))].join(', ');
    lines.push(
      `    if _q == ${JSON.stringify(q.name)}:`,
      `        return QueryOutcome(query=${JSON.stringify(q.name)}, result=${fnName}(${argsList}))`,
    );
  }
  lines.push(`    raise SpecExecutionAbortError(f'Unknown query "{_q}"')`, '');
}
