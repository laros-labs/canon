import type { OrderedTypeEntry } from '../../../core/ir/name-tables.ts';
import { getOrLowerArea } from '../../../core/ir/lower.ts';
import type { IrArea, IrExpr, IrLaw, IrQuantItem, IrStepTarget } from '../../../core/ir/types.ts';
import { visitIrExpr } from '../../../core/ir/visit.ts';
import { flattenAndConjuncts } from '../../../core/law-coverage.ts';
import { irExprUsesExternalBindsFn } from '../../../core/runtime/examples.ts';
import { unwrapType, type SemType } from '../../../core/types.ts';
import {
  clonePyCtx, nextPyTmp, pyCallableKey, pyCompareFnExprForType, pyIdent, pyTypeKey, pyVar,
  type PyCompileContext, type PyLocalHandleInfo,
} from './context.ts';
import { compilePyExpr } from './expr.ts';
import { emitPyWorldSamplers, typeToPyDesc } from './laws-worlds.ts';

const pyTupleLit = (els: readonly string[]): string => (els.length === 0 ? '()' : els.length === 1 ? `(${els[0]!},)` : `(${els.join(', ')})`);
const unwrapTopImplies = (expr: IrExpr): { antecedent: IrExpr; consequent: IrExpr } | null => {
  let cur = expr;
  while (cur.kind === 'paren' || cur.kind === 'labeled') cur = cur.kind === 'paren' ? cur.inner : cur.expr;
  return cur.kind === 'binary' && cur.op === 'implies' ? { antecedent: cur.left, consequent: cur.right } : null;
};
const exprHasLabels = (expr: IrExpr): boolean => {
  let found = false;
  visitIrExpr(expr, (n) => { if (n.kind === 'labeled') { found = true; return false; } });
  return found;
};
const lawUsesExternalBinds = (law: IrLaw, irArea: IrArea, ctx: PyCompileContext): boolean =>
  (law.where !== undefined && irExprUsesExternalBindsFn(law.where, irArea, ctx.program)) ||
  irExprUsesExternalBindsFn(law.body, irArea, ctx.program) ||
  law.quantifiers.some((q) => q.kind === 'vars' && q.permExpr !== undefined && irExprUsesExternalBindsFn(q.permExpr, irArea, ctx.program));
const withVar = (ctx: PyCompileContext, name: string, vn: string, t: SemType): PyCompileContext => {
  const vars = new Map(ctx.vars), varTypes = new Map(ctx.varTypes);
  vars.set(name, vn); varTypes.set(name, t);
  return clonePyCtx(ctx, { vars, varTypes });
};

function emitDiagnoseFn(lines: string[], fnName: string, expr: IrExpr, ctx: PyCompileContext, pad: string): void {
  lines.push(`${pad}def ${fnName}() -> str | None:`);
  const emitNode = (e: IrExpr, c: PyCompileContext, p: string): void => {
    if (e.kind === 'paren') return emitNode(e.inner, c, p);
    if (e.kind === 'labeled') {
      lines.push(`${p}if not (${compilePyExpr(e.expr, c)}):`);
      if (exprHasLabels(e.expr)) {
        const sub = nextPyTmp(c, '_sub_lbl');
        lines.push(`${p}    def ${sub}() -> str | None:`); emitNode(e.expr, c, `${p}        `);
        lines.push(`${p}    return ${sub}() or ${JSON.stringify(e.label)}`);
      } else lines.push(`${p}    return ${JSON.stringify(e.label)}`);
      lines.push(`${p}return None`);
    } else if (e.kind === 'binary' && e.op === 'and') {
      lines.push(`${p}if not (${compilePyExpr(e.left, c)}):`); emitNode(e.left, c, `${p}    `);
      lines.push(`${p}if not (${compilePyExpr(e.right, c)}):`); emitNode(e.right, c, `${p}    `); lines.push(`${p}return None`);
    } else if (e.kind === 'binary' && e.op === 'implies') {
      lines.push(`${p}if ${compilePyExpr(e.left, c)}:`); emitNode(e.right, c, `${p}    `); lines.push(`${p}return None`);
    } else if (e.kind === 'binary' && e.op === 'or') {
      const s1 = nextPyTmp(c, '_or_l'), s2 = nextPyTmp(c, '_or_r');
      lines.push(`${p}if not (${compilePyExpr(e.left, c)}) and not (${compilePyExpr(e.right, c)}):`, `${p}    def ${s1}() -> str | None:`);
      emitNode(e.left, c, `${p}        `); lines.push(`${p}    def ${s2}() -> str | None:`);
      emitNode(e.right, c, `${p}        `); lines.push(`${p}    return ${s1}() or ${s2}()`, `${p}return None`);
    } else if (e.kind === 'quantified' && e.quantifier === 'all') {
      const iv = pyVar(e.item), sc = withVar(c, e.item, iv, e.itemType);
      lines.push(`${p}for ${iv} in canon_sort(${compilePyExpr(e.iter, c)}, ${pyCompareFnExprForType(e.itemType, c)}):`, `${p}    if not (${compilePyExpr(e.body, sc)}):`);
      emitNode(e.body, sc, `${p}        `); lines.push(`${p}return None`);
    } else if (e.kind === 'if') {
      lines.push(`${p}if ${compilePyExpr(e.cond, c)}:`); emitNode(e.thenExpr, c, `${p}    `);
      lines.push(`${p}else:`); emitNode(e.elseExpr, c, `${p}    `);
    } else if (e.kind === 'let') {
      const vn = pyVar(e.name); lines.push(`${p}${vn} = ${compilePyExpr(e.value, c)}`);
      emitNode(e.body, withVar(c, e.name, vn, e.declaredType ?? e.value.type), p);
    } else lines.push(`${p}return None`);
  };
  emitNode(expr, ctx, `${pad}    `);
}

const FINITE_QUANT_KINDS = new Set<string>(['entity', 'atom', 'enum', 'subset', 'lattice', 'bool']);

interface PyQuantOpts {
  readonly law: IrLaw; readonly indent: string; readonly baseCtx: PyCompileContext;
  readonly prevCtxVar: string; readonly nextCtxVar: string;
  readonly stepMode: 'action' | 'query' | 'any_sample'; readonly isStep?: boolean; readonly statesVar?: string;
}

function emitLawBodyCheck(
  lines: string[], pad: string, opts: PyQuantOpts, prevCtxVar: string, nextCtxVar: string,
  vars: Map<string, string>, varTypes: Map<string, SemType>, witnessEntries: readonly string[],
): void {
  const { law, baseCtx } = opts, lCtx = clonePyCtx(baseCtx, { ctxVar: prevCtxVar, nextCtxVar, memVar: 'mem', vars, varTypes });
  const whereCond = law.where !== undefined ? compilePyExpr(law.where, lCtx) : null, topImp = unwrapTopImplies(law.body);
  const wEntries = [...new Set(witnessEntries)];
  if (opts.isStep === true && !wEntries.some((w) => w.startsWith("'call'") || w.startsWith("'target'"))) wEntries.push("'call': call", "'outcome': outcome");
  let labelExpr = 'None';
  if (exprHasLabels(law.body)) { const diagFn = nextPyTmp(baseCtx, '_diag'); emitDiagnoseFn(lines, diagFn, law.body, lCtx, pad); labelExpr = `${diagFn}()`; }
  const failStmt = `return LawFailure(law=${JSON.stringify(law.name)}, label=${labelExpr}, witness={${wEntries.join(', ')}})`;
  const inner: string[] = [];
  if (law.mode !== 'reachable') inner.push(`${pad}    if _stats is not None: _stats['runs'] = _stats.get('runs', 0) + 1`);
  if (whereCond === null && topImp === null) inner.push(`${pad}    if not (${compilePyExpr(law.body, lCtx)}): ${failStmt}`);
  else {
    const conjuncts: readonly IrExpr[] = [
      ...(law.where !== undefined ? flattenAndConjuncts(law.where) : []),
      ...(topImp !== null ? flattenAndConjuncts(topImp.antecedent) : []),
    ];
    const conds = conjuncts.map((c) => compilePyExpr(c, lCtx));
    const check = topImp !== null ? compilePyExpr(topImp.consequent, lCtx) : compilePyExpr(law.body, lCtx);
    const lawJson = JSON.stringify(law.name);
    const lc = nextPyTmp(baseCtx, '_lc');
    const zeros = `[${Array.from({ length: conds.length }, () => '0').join(', ')}]`;
    inner.push(`${pad}    ${lc} = _cov.setdefault(${lawJson}, {'attempts': 0, 'fullHits': 0, 'evals': ${zeros}, 'hits': ${zeros}}) if _cov is not None else None`);
    inner.push(`${pad}    if ${lc} is not None: ${lc}['attempts'] += 1`);
    let curPad = `${pad}    `;
    for (let ci = 0; ci < conds.length; ci++) {
      inner.push(`${curPad}if ${lc} is not None: ${lc}['evals'][${ci}] += 1`);
      inner.push(`${curPad}if ${conds[ci]}:`);
      curPad += '    ';
      inner.push(`${curPad}if ${lc} is not None: ${lc}['hits'][${ci}] += 1`);
    }
    inner.push(`${curPad}if ${lc} is not None: ${lc}['fullHits'] += 1`);
    inner.push(`${curPad}if _hits is not None: _hits[${lawJson}] = _hits.get(${lawJson}, 0) + 1`);
    inner.push(`${curPad}if not (${check}): ${failStmt}`);
  }
  lines.push(`${pad}try:`, ...inner, `${pad}except SpecExecutionAbortError as _e:`, `${pad}    if not str(_e).startswith('Unresolved question hole ?'): raise`);
}

interface NonFinitePlanVar {
  readonly qIdx: number;
  readonly name: string;
  readonly varType: SemType;
  readonly vn: string;
}

function buildPySegmentPlans(quantifiers: readonly IrQuantItem[]): Map<number, readonly NonFinitePlanVar[]> {
  const plans = new Map<number, readonly NonFinitePlanVar[]>();
  let curVars: NonFinitePlanVar[] = [];
  const flush = (): void => {
    if (curVars.length > 0) plans.set(curVars[0]!.qIdx, curVars);
    curVars = [];
  };
  for (let i = 0; i < quantifiers.length; i++) {
    const q = quantifiers[i]!;
    if (q.kind === 'step' || q.domainKind === 'state') { flush(); continue; }
    if (q.domainKind === 'type' && !FINITE_QUANT_KINDS.has(unwrapType(q.varType).kind)) {
      for (const name of q.names) curVars.push({ qIdx: i, name, varType: q.varType, vn: pyVar(name) });
    }
  }
  flush();
  return plans;
}

function emitPyQuantLoop(lines: string[], opts: PyQuantOpts): void {
  const { law, indent, baseCtx, prevCtxVar, nextCtxVar, stepMode } = opts;
  const segPlans = buildPySegmentPlans(law.quantifiers);
  const segCount = segPlans.size;
  const resolveParams = (tgt: IrStepTarget) => {
    const ownerArea = baseCtx.program.areas.get(tgt.area) ?? baseCtx.area, ownerIr = getOrLowerArea(ownerArea, baseCtx.program);
    const cal = tgt.kind === 'query' ? ownerIr.queriesByName.get(tgt.name) : ownerIr.actions.find((a) => a.name === tgt.name);
    if (cal === undefined) return tgt.params.map((p) => ({ paramName: p.paramName, bindName: p.name as string | undefined, type: p.type }));
    const bm = new Map(tgt.params.map((p) => [p.paramName, p.name] as const));
    return cal.params.map((p) => ({ paramName: p.name, bindName: bm.get(p.name), type: p.type }));
  };
  const recurse = (idx: number, pad: string, curPrev: string, curNext: string, vars: Map<string, string>, varTypes: Map<string, SemType>, witnesses: string[], curStateName?: string): void => {
    if (idx >= law.quantifiers.length) { emitLawBodyCheck(lines, pad, opts, curPrev, curNext, vars, varTypes, witnesses); return; }
    const segPlan = segPlans.get(idx);
    if (segPlan !== undefined) {
      const tupleV = nextPyTmp(baseCtx, '_jtup'), segRuns = segCount <= 1 ? '_num_runs' : `max(4, int((_num_runs ** (1.0 / ${segCount})) + 0.999999))`;
      const nv = new Map(vars), nt = new Map(varTypes), nw = [...witnesses], descsPy: string[] = [], lhsPy: string[] = [];
      for (const pv of segPlan) {
        nv.set(pv.name, pv.vn); nt.set(pv.name, pv.varType); nw.push(`${JSON.stringify(pv.name)}: ${pv.vn}`);
        descsPy.push(typeToPyDesc(pv.varType, baseCtx)); lhsPy.push(pv.vn);
      }
      lines.push(`${pad}for ${tupleV} in sample_joint_tuples(${pyTupleLit(descsPy)}, ${segRuns}, _seed + ${idx} * 97, ${curPrev}.state):`,
        `${pad}    ${lhsPy.join(', ')}, = ${tupleV}`);
      recurse(idx + 1, `${pad}    `, curPrev, curNext, nv, nt, nw, curStateName);
      return;
    }
    const q: IrQuantItem = law.quantifiers[idx]!;
    if (q.kind === 'step') {
      if (stepMode === 'action') {
        const emitAct = (params: readonly { name: string; paramName: string; type: SemType }[], resType: SemType, ip: string) => {
          const nv = new Map(vars), nt = new Map(varTypes), nw = [...witnesses];
          for (const p of params) { const vn = pyVar(p.name); nv.set(p.name, vn); nt.set(p.name, p.type); nw.push(`${JSON.stringify(p.name)}: ${vn}`); lines.push(`${ip}${vn} = call.args[${JSON.stringify(p.paramName)}]`); }
          if (q.resultVar !== undefined) { const rn = pyVar(q.resultVar); nv.set(q.resultVar, rn); nt.set(q.resultVar, q.resultType ?? resType); nw.push(`${JSON.stringify(q.resultVar)}: ${rn}`); lines.push(`${ip}${rn} = outcome.result`); }
          if (curStateName !== undefined) nv.set(`__next_${curStateName}`, curNext);
          recurse(idx + 1, ip, curPrev, curNext, nv, nt, nw, curStateName);
        };
        if (q.targets !== undefined) { for (const tgt of q.targets) if (tgt.kind === 'action') { lines.push(`${pad}if call.action == ${JSON.stringify(tgt.name)}:`); emitAct(tgt.params, tgt.resultType, `${pad}    `); } }
        else if (q.actionName !== undefined) { lines.push(`${pad}if call.action == ${JSON.stringify(q.actionName)}:`); emitAct(q.args ?? [], q.resultType ?? { kind: 'any_result' }, `${pad}    `); }
        else emitAct([], { kind: 'any_result' }, pad);
        return;
      }
      const areaActs = getOrLowerArea(baseCtx.area, baseCtx.program).actions;
      const rawTargets: readonly IrStepTarget[] = stepMode === 'query' ? (q.targets ?? []).filter((t) => t.kind === 'query')
        : (q.targets ?? (q.actionName !== undefined ? areaActs.filter((a) => a.name === q.actionName) : areaActs).map((a): IrStepTarget => ({
            kind: 'action', area: a.area, name: a.name, params: a.params.map((p) => ({ name: p.name, paramName: p.name, type: p.type })),
            resultType: a.errorType.kind !== 'never' ? { kind: 'result', ok: a.returnType, err: a.errorType } : a.returnType,
          })));
      for (const tgt of rawTargets) {
        const fps = resolveParams(tgt), rngV = nextPyTmp(baseCtx, '_qrng'), loopV = nextPyTmp(baseCtx, '_qi'), argsV = nextPyTmp(baseCtx, '_qa'), ip = `${pad}        `;
        lines.push(`${pad}${rngV} = _LcgRng(_seed + ${idx})`, `${pad}for ${loopV} in range(4):`, `${pad}    try:`,
          `${ip}${argsV} = {${fps.map((p) => `${JSON.stringify(p.paramName)}: sample_value(${typeToPyDesc(p.type, baseCtx)}, ${rngV}, ${curPrev}.state)`).join(', ')}}`);
        const nv = new Map(vars), nt = new Map(varTypes), nw = [...witnesses];
        for (const p of fps) if (p.bindName !== undefined) { const vn = pyVar(p.bindName); nv.set(p.bindName, vn); nt.set(p.bindName, p.type); nw.push(`${JSON.stringify(p.bindName)}: ${vn}`); lines.push(`${ip}${vn} = ${argsV}[${JSON.stringify(p.paramName)}]`); }
        if (tgt.kind === 'query') {
          const fnName = baseCtx.ruleFnByKey.get(pyCallableKey(tgt.area, tgt.name)) ?? `fn_query_${pyIdent(tgt.name)}`, resV = nextPyTmp(baseCtx, '_qres');
          const dfltQ = `${fnName}(${[curPrev, ...fps.map((p) => `${argsV}[${JSON.stringify(p.paramName)}]`)].join(', ')})`;
          lines.push(`${ip}${resV} = _query_exec(${curPrev}.state, ${JSON.stringify(tgt.name)}, ${argsV}, ${JSON.stringify(law.name)}) if _query_exec is not None else ${dfltQ}`);
          nw.push(`'target': ${JSON.stringify(tgt.name)}`);
          if (q.resultVar !== undefined) { const rn = pyVar(q.resultVar); nv.set(q.resultVar, rn); nt.set(q.resultVar, q.resultType ?? tgt.resultType); nw.push(`${JSON.stringify(q.resultVar)}: ${rn}`); lines.push(`${ip}${rn} = ${resV}`); }
          recurse(idx + 1, ip, curPrev, curPrev, nv, nt, nw, curStateName);
        } else {
          const callV = nextPyTmp(baseCtx, '_qcall'), srV = nextPyTmp(baseCtx, '_qsr'), nxtC = nextPyTmp(baseCtx, '_qnxt');
          lines.push(`${ip}${callV} = ActionCall(${JSON.stringify(tgt.name)}, ${argsV})`, `${ip}if not can_run_action(${curPrev}.state, ${callV}): continue`,
            `${ip}${srV} = _step_exec(${curPrev}.state, ${callV}, ${JSON.stringify(law.name)}) if _step_exec is not None else step_action(${curPrev}.state, ${callV})`,
            `${ip}if ${srV} is None: continue`, `${ip}${nxtC} = EvalCtx(state=${srV}.next_state)`);
          nw.push(`'call': ${callV}`, `'outcome': ${srV}.outcome`);
          if (q.resultVar !== undefined) { const rn = pyVar(q.resultVar); nv.set(q.resultVar, rn); nt.set(q.resultVar, q.resultType ?? tgt.resultType); nw.push(`${JSON.stringify(q.resultVar)}: ${rn}`); lines.push(`${ip}${rn} = ${srV}.outcome.result`); }
          if (curStateName !== undefined) nv.set(`__next_${curStateName}`, nxtC);
          recurse(idx + 1, ip, curPrev, nxtC, nv, nt, nw, curStateName);
        }
        lines.push(`${pad}    except (SpecExecutionAbortError, ValueError, ZeroDivisionError): continue`);
      }
      return;
    }
    const loopMany = (names: readonly string[], ni: number, p: string, cp: string, cn: string, stNm: string | undefined, setup: (name: string, vn: string, padCur: string) => readonly [string, string] | void, nxtType: () => SemType): void => {
      if (ni >= names.length) { recurse(idx + 1, p, cp, cn, vars, varTypes, witnesses, stNm); return; }
      const name = names[ni]!, vn = pyVar(name); vars.set(name, vn); varTypes.set(name, nxtType());
      const nextCtxPair = setup(name, vn, p);
      const [ncp, ncn] = nextCtxPair ?? [cp, cn];
      const nextStNm = nextCtxPair !== undefined ? name : stNm;
      loopMany(names, ni + 1, `${p}    `, ncp, ncn, nextStNm, setup, nxtType);
    };
    if (q.domainKind === 'state') {
      return loopMany(q.names, 0, pad, curPrev, curNext, curStateName, (name, vn, p) => {
        const stV = nextPyTmp(baseCtx, '_st');
        witnesses.push(`${JSON.stringify(name)}: ${stV}`);
        lines.push(`${p}for ${stV} in ${opts.statesVar ?? '_any_states'}:`, `${p}    ${vn} = EvalCtx(state=${stV})`);
        if (name === q.names[0]) return [vn, vn];
      }, () => ({ kind: 'state' }));
    }
    if (q.domainKind === 'permutation' && q.permExpr !== undefined) {
      const pVar = nextPyTmp(baseCtx, '_perms');
      lines.push(`${pad}${pVar} = _canon_permutations(${compilePyExpr(q.permExpr, clonePyCtx(baseCtx, { ctxVar: curPrev, vars, varTypes, memVar: 'mem' }))}, _seed)`);
      return loopMany(q.names, 0, pad, curPrev, curNext, curStateName, (name, vn, p) => { witnesses.push(`${JSON.stringify(name)}: ${vn}`); lines.push(`${p}for ${vn} in ${pVar}:`); }, () => q.varType);
    }
    if (q.domainKind === 'type') {
      const vType = q.varType, u = unwrapType(vType);
      if (FINITE_QUANT_KINDS.has(u.kind)) {
        const wfs: string[] = [];
        for (let t = vType; t.kind === 'refined_alias'; t = t.base) wfs.unshift(`wf_${baseCtx.pyNameByKey.get(pyTypeKey(t.area, t.name)) ?? pyIdent(t.name)}`);
        return loopMany(q.names, 0, pad, curPrev, curNext, curStateName, (name, vn, p) => {
          witnesses.push(`${JSON.stringify(name)}: ${vn}`);
          let dom = '(False, True)';
          if (u.kind === 'entity' || u.kind === 'atom') {
            const st = u.area === baseCtx.area.areaName ? `${curPrev}.state` : `(${curPrev}.state.imported[${JSON.stringify(u.area)}] if isinstance(${curPrev}.state.imported, dict) else getattr(${curPrev}.state.imported, ${JSON.stringify(u.area)}))`;
            dom = u.kind === 'entity' ? `canon_sort(list(${st}.entities[${JSON.stringify(u.name)}].keys()), compare_handles)` : `${st}.atoms[${JSON.stringify(u.name)}]`;
          } else if (u.kind === 'enum' || u.kind === 'subset' || u.kind === 'lattice') dom = pyTupleLit(u.members.map((m) => JSON.stringify(m)));
          lines.push(`${p}for ${vn} in ${dom}:`);
          if (wfs.length > 0) lines.push(`${p}    if not (${wfs.map((w) => `${w}(${vn})`).join(' and ')}): continue`);
        }, () => vType);
      }
      // Subsequent non-finite quantifier already sampled jointly at segment start
      recurse(idx + 1, pad, curPrev, curNext, vars, varTypes, witnesses);
    }
  };
  recurse(0, indent, prevCtxVar, nextCtxVar, new Map(), new Map(), []);
}

/** Emits `LawFailure`, `CONDITIONAL_LAWS`, temporal memory, law evaluators, LCG sampler, and Hypothesis strategies. */
export function emitPyLawsAndStrategies(
  lines: string[], irArea: IrArea, orderedTypes: readonly OrderedTypeEntry[],
  localAtoms: readonly (PyLocalHandleInfo & { readonly sem: Extract<SemType, { kind: 'atom' }> })[],
  localEntities: readonly (PyLocalHandleInfo & { readonly sem: Extract<SemType, { kind: 'entity' }> })[],
  temporalEntries: readonly { readonly slot: number; readonly op: 'once' | 'historically'; readonly arg: IrExpr }[],
  hasAssumes: boolean, baseCtx: PyCompileContext,
): void {
  const condLaws = irArea.laws.filter((l) => l.where !== undefined || unwrapTopImplies(l.body) !== null)
    .map((l) => `{'name': ${JSON.stringify(l.name)}, 'mode': ${JSON.stringify(l.mode)}, 'adapters': [${l.adapters.map((a) => JSON.stringify(a)).join(', ')}]}`);
  lines.push(`_LOCAL_AREA = ${JSON.stringify(baseCtx.area.areaName)}\n_EXTERNAL_BINDS_FNS: dict[str, Callable[..., Any]] = {}\ndef set_external_binds_fns(fns: dict[str, Callable[..., Any]] | None) -> None:\n    _EXTERNAL_BINDS_FNS.clear()\n    if fns is not None: _EXTERNAL_BINDS_FNS.update(fns)\ndef _call_binds_fn(name: str, args: tuple[Any, ...]) -> Any:\n    fn = _EXTERNAL_BINDS_FNS.get(name)\n    if fn is None: raise SpecExecutionAbortError(f'External binds fn "{name}" is not bound')\n    return fn(*args)\n@dataclass(frozen=True)\nclass LawFailure: law: str; label: str | None; witness: dict[str, Any]\nCONDITIONAL_LAWS: list[dict[str, Any]] = [${condLaws.join(', ')}]`);

  const initMemLines = temporalEntries.length === 0 ? ['    return ()']
    : ['    _mem: list[bool] = []; _ctx = EvalCtx(state=s0)', ...temporalEntries.map((te) => `    _mem.append(bool(${compilePyExpr(te.arg, clonePyCtx(baseCtx, { ctxVar: '_ctx', memVar: '_mem' }))}))`), '    return tuple(_mem)'];
  const advMemLines = temporalEntries.length === 0 ? ['    return prev_mem']
    : ['    _mem: list[bool] = []; _ctx = EvalCtx(state=next_state)', ...temporalEntries.map((te) => `    _mem.append((prev_mem[${te.slot}] if ${te.slot} < len(prev_mem) else False) ${te.op === 'once' ? 'or' : 'and'} bool(${compilePyExpr(te.arg, clonePyCtx(baseCtx, { ctxVar: '_ctx', memVar: '_mem' }))}))`), '    return tuple(_mem)'];
  lines.push('def init_law_memory(s0: AreaOracleState) -> tuple[bool, ...]:', ...initMemLines,
    'def advance_law_memory(prev_state: AreaOracleState, prev_mem: tuple[bool, ...], call: ActionCall, next_state: AreaOracleState, outcome: ActionOutcome) -> tuple[bool, ...]:', ...advMemLines);

  const optsHeader = (d: number) => [
    `    _opts = options or {}; _seed = int(_opts.get("seed", 42)); _num_runs = int(_opts.get("num_runs", _opts.get("numRuns", ${d})))`,
    '    _hits = _opts.get("hits"); _cov = _opts.get("cov"); _adapter = _opts.get("adapter"); _stats = _opts.get("stats"); _include_ext = bool(_opts.get("include_external", False))',
    '    _step_exec = _opts.get("step_executor"); _query_exec = _opts.get("query_executor"); _only_laws = _opts.get("only_laws")',
  ];
  const withAdapter = (adapters: readonly string[], pad: string, fn: (p: string) => void) => {
    if (adapters.length === 0) return fn(pad);
    lines.push(`${pad}if _adapter is None or _adapter in [${adapters.map((a) => JSON.stringify(a)).join(', ')}]:`); fn(`${pad}    `);
  };
  const reach = irArea.laws.filter((l) => l.mode === 'reachable'), stepLaws = reach.filter((l) => l.hasStepQuantifier);
  lines.push('def check_initial_laws(s0: AreaOracleState, mem0: tuple[bool, ...], options: dict[str, Any] | None = None) -> LawFailure | None:', ...optsHeader(32), '    prev_ctx = EvalCtx(state=s0, mem=mem0); mem = mem0');
  for (const inv of irArea.invariants) {
    const ic = clonePyCtx(baseCtx, { ctxVar: 'prev_ctx', memVar: 'mem' });
    if (exprHasLabels(inv.expr)) emitDiagnoseFn(lines, `_diag_inv_${pyIdent(inv.name)}`, inv.expr, ic, '    ');
    lines.push(`    if not (${compilePyExpr(inv.expr, ic)}): return LawFailure(law=${JSON.stringify(inv.name)}, label=${exprHasLabels(inv.expr) ? `_diag_inv_${pyIdent(inv.name)}()` : 'None'}, witness={})`);
  }
  for (const l of reach.filter((x) => !x.hasStepQuantifier)) withAdapter(l.adapters, '    ', (p) => emitPyQuantLoop(lines, { law: l, indent: p, baseCtx, prevCtxVar: 'prev_ctx', nextCtxVar: 'prev_ctx', stepMode: 'action' }));
  for (const l of reach.filter((x) => x.quantifiers.some((q) => q.kind === 'step' && q.targets?.some((t) => t.kind === 'query') === true))) withAdapter(l.adapters, '    ', (p) => emitPyQuantLoop(lines, { law: l, indent: p, baseCtx, prevCtxVar: 'prev_ctx', nextCtxVar: 'prev_ctx', stepMode: 'query' }));
  lines.push('    return None', 'def check_step_laws(prev_state: AreaOracleState, call: ActionCall, next_state: AreaOracleState, outcome: ActionOutcome, next_mem: tuple[bool, ...], options: dict[str, Any] | None = None) -> LawFailure | None:', '    _sf = check_initial_laws(next_state, next_mem, options)', '    if _sf is not None: return _sf');
  if (stepLaws.length > 0) {
    lines.push(...optsHeader(32), '    prev_ctx = EvalCtx(state=prev_state, mem=next_mem); next_ctx = EvalCtx(state=next_state, mem=next_mem); mem = next_mem');
    for (const l of stepLaws) withAdapter(l.adapters, '    ', (p) => emitPyQuantLoop(lines, { law: l, indent: p, baseCtx, prevCtxVar: 'prev_ctx', nextCtxVar: 'next_ctx', stepMode: 'action', isStep: true }));
  }
  lines.push('    return None');

  const pureLaws = irArea.laws.filter((l) => l.mode === 'pure'), anyLaws = irArea.laws.filter((l) => l.mode === 'any');
  lines.push('def check_pure_laws(options: dict[str, Any] | None = None) -> LawFailure | None:');
  if (pureLaws.length === 0) lines.push('    return None');
  else {
    lines.push(...optsHeader(64), '    pure_ctx = EvalCtx(state=create_initial_state()); mem: tuple[bool, ...] = ()');
    for (const l of pureLaws) {
      const ext = lawUsesExternalBinds(l, irArea, baseCtx);
      withAdapter(l.adapters, '    ', (p) => { if (ext) lines.push(`${p}if _include_ext or bool(_EXTERNAL_BINDS_FNS):`); emitPyQuantLoop(lines, { law: l, indent: ext ? `${p}    ` : p, baseCtx, prevCtxVar: 'pure_ctx', nextCtxVar: 'pure_ctx', stepMode: 'action' }); });
    }
    lines.push('    return None');
  }
  lines.push('def check_any_laws(states: list[AreaOracleState] | tuple[AreaOracleState, ...], options: dict[str, Any] | None = None) -> LawFailure | None:');
  if (anyLaws.length === 0) lines.push('    return None');
  else {
    lines.push('    if not states: return None', ...optsHeader(64), '    mem: tuple[bool, ...] = ()', '    prev_ctx = EvalCtx(state=states[0])');
    for (const l of anyLaws) {
      const ext = lawUsesExternalBinds(l, irArea, baseCtx), stCount = l.quantifiers.reduce((a, q) => a + (q.kind === 'vars' && q.domainKind === 'state' ? q.names.length : 0), 0);
      lines.push(`    if _only_laws is None or ${JSON.stringify(l.name)} in _only_laws:`);
      withAdapter(l.adapters, '        ', (p) => {
        const ip = ext ? `${p}    ` : p;
        if (ext) lines.push(`${p}if _include_ext or bool(_EXTERNAL_BINDS_FNS):`);
        if (l.hasStateQuantifier) {
          lines.push(stCount > 1 ? `${ip}_any_states = list(states)[:max(4, int(max(16, _num_runs * 4) ** (1.0 / ${stCount})) + 1)]` : `${ip}_any_states = list(states)`);
          emitPyQuantLoop(lines, { law: l, indent: ip, baseCtx, prevCtxVar: 'prev_ctx', nextCtxVar: 'prev_ctx', stepMode: 'any_sample', statesVar: '_any_states' });
        } else { lines.push(`${ip}for _st in states:`, `${ip}    prev_ctx = EvalCtx(state=_st)`); emitPyQuantLoop(lines, { law: l, indent: `${ip}    `, baseCtx, prevCtxVar: 'prev_ctx', nextCtxVar: 'prev_ctx', stepMode: 'any_sample' }); }
      });
    }
    lines.push('    return None');
  }

  const orderedForDescs = [
    ...orderedTypes.filter((td) => td.areaName !== baseCtx.area.areaName),
    ...orderedTypes.filter((td) => td.areaName === baseCtx.area.areaName),
  ];
  const typeDescs = orderedForDescs.map((td) => `${JSON.stringify(td.origName)}: ${typeToPyDesc(td.semType, baseCtx)}`);
  emitPyWorldSamplers(lines, irArea, typeDescs, localAtoms, localEntities, hasAssumes, baseCtx);
}
