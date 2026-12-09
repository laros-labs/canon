import type { Expr } from '../../../core/ast.ts';
import { visitExpr } from '../../../core/ast-visit.ts';
import type { OrderedTypeEntry } from '../../../core/ir/name-tables.ts';
import { extractConstInt } from '../../../core/env.ts';
import { extractLinearIntBounds, needsBoxedOption } from '../../../core/ir/canonical.ts';
import { getOrLowerArea } from '../../../core/ir/lower.ts';
import type { IrArea, IrExpr, IrLaw, IrQuantItem, IrStepTarget } from '../../../core/ir/types.ts';
import { visitIrExpr } from '../../../core/ir/visit.ts';
import { getAreaAssumes } from '../../../core/runtime/assumes.ts';
import { irExprUsesExternalBindsFn } from '../../../core/runtime/examples.ts';
import { unwrapType, type SemType } from '../../../core/types.ts';
import {
  clonePyCtx, nextPyTmp, pyCallableKey, pyCompareFnExprForType, pyIdent, pyTypeKey, pyVar,
  type PyCompileContext, type PyLocalHandleInfo,
} from './context.ts';
import { compilePyExpr } from './expr.ts';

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

function collectStrHints(where: Expr | undefined): { min: number; max: number; seeds: string[] } {
  let min = 0, max = 64;
  const seeds = new Set<string>(['', 'a', '0', 'ab']);
  if (where !== undefined) {
    visitExpr(where, (n) => {
      if (n.kind === 'string') { seeds.add(n.value); seeds.add(`${n.value}a`); seeds.add(`a${n.value}`); }
      if (n.kind === 'binary' && n.left.kind === 'builtin' && n.left.name === 'len' && n.left.args[0]?.kind === 'self') {
        const k = extractConstInt(n.right);
        if (k !== null) {
          if (n.op === '>=') min = Math.max(min, k); else if (n.op === '>') min = Math.max(min, k + 1);
          else if (n.op === '<=') max = Math.min(max, k); else if (n.op === '<') max = Math.min(max, k - 1);
          else if (n.op === '==') { min = Math.max(min, k); max = Math.min(max, k); }
        }
      }
    });
    seeds.add('a'.repeat(Math.max(0, min)));
  }
  return { min: Math.max(0, min), max: Math.max(-1, max), seeds: [...seeds].slice(0, 24) };
}

function typeToPyDesc(t: SemType, ctx: PyCompileContext, recKeys = new Set<string>()): string {
  switch (t.kind) {
    case 'unit': return "('unit',)";
    case 'bool': return "('bool',)";
    case 'int': case 'duration': return "('int', -1000000, 1000000)";
    case 'timestamp': return "('int', 0, 1000000)";
    case 'string': return "('str', 0, 64, 'utf8', ())";
    case 'opaque': return `('opaque', ${JSON.stringify(t.name)})`;
    case 'enum': case 'lattice': case 'subset': return `('enum', ${pyTupleLit(t.members.map((m) => JSON.stringify(m)))})`;
    case 'atom': case 'entity': return `(${JSON.stringify(t.kind)}, ${JSON.stringify(t.area)}, ${JSON.stringify(t.name)})`;
    case 'refined':
      return t.base === 'int' ? `('int', ${t.min}, ${t.max})` : `('str', ${Math.max(0, t.min)}, ${Math.max(0, t.min, t.max)}, ${JSON.stringify(t.alphabet ?? 'utf8')}, ())`;
    case 'refined_alias': {
      const pyName = ctx.pyNameByKey.get(pyTypeKey(t.area, t.name)) ?? pyIdent(t.name), bu = unwrapType(t.base);
      if (bu.kind === 'int' || bu.kind === 'timestamp' || bu.kind === 'duration') {
        const { min, max } = extractLinearIntBounds(t.where, ctx.area, ctx.program);
        return min > max ? "('unsat', 'Int refinement domain')" : `('refined_alias', ('int', ${min}, ${max}), wf_${pyName}, ())`;
      }
      if (bu.kind === 'string' || (bu.kind === 'refined' && bu.base === 'string')) {
        const bMin = bu.kind === 'refined' ? Math.max(0, bu.min) : 0, bMax = bu.kind === 'refined' ? Math.max(bMin, bu.max) : 64;
        const alpha = bu.kind === 'refined' ? (bu.alphabet ?? 'utf8') : 'utf8', h = collectStrHints(t.where);
        const lo = Math.max(bMin, h.min), hi = Math.min(bMax, h.max), seedsPy = pyTupleLit(h.seeds.map((s) => JSON.stringify(s)));
        return lo > hi ? "('unsat', 'String refinement domain')" : `('refined_alias', ('str', ${lo}, ${hi}, ${JSON.stringify(alpha)}, ${seedsPy}), wf_${pyName}, ${seedsPy})`;
      }
      return `('refined_alias', ${typeToPyDesc(t.base, ctx, recKeys)}, wf_${pyName}, ())`;
    }
    case 'option': return `('option', ${typeToPyDesc(t.elem, ctx, recKeys)}, ${needsBoxedOption(t.elem) ? 'True' : 'False'})`;
    case 'result': return `('result', ${typeToPyDesc(t.ok, ctx, recKeys)}, ${typeToPyDesc(t.err, ctx, recKeys)})`;
    case 'list': return `('list', ${typeToPyDesc(t.elem, ctx, recKeys)}, ${t.lenBounds?.min ?? 0}, ${t.lenBounds?.max ?? Math.max(12, t.lenBounds?.min ?? 0)})`;
    case 'set': return `('set', ${typeToPyDesc(t.elem, ctx, recKeys)}, ${pyCompareFnExprForType(t.elem, ctx)})`;
    case 'map': return `('map', ${typeToPyDesc(t.key, ctx, recKeys)}, ${typeToPyDesc(t.value, ctx, recKeys)}, ${pyCompareFnExprForType(t.key, ctx)})`;
    case 'tuple': return `('tuple', ${pyTupleLit(t.elems.map((e) => typeToPyDesc(e, ctx, recKeys)))})`;
    case 'record': {
      const key = t.name !== undefined ? pyTypeKey(t.area ?? ctx.area.areaName, t.name) : undefined;
      if (key !== undefined && t.isRec && recKeys.has(key)) return `('rec', ${JSON.stringify(key)})`;
      const nr = key !== undefined && t.isRec ? new Set([...recKeys, key]) : recKeys;
      const ctor = t.name !== undefined ? (ctx.pyNameByKey.get(key!) ?? pyIdent(t.name)) : 'None';
      const d = `('record', ${ctor}, ${pyTupleLit([...t.fields.entries()].map(([fn, ft]) => `(${JSON.stringify(fn)}, ${typeToPyDesc(ft, ctx, nr)})`))})`;
      return key !== undefined && t.isRec ? `('rec_def', ${JSON.stringify(key)}, ${t.maxDepth ?? 4}, ${d})` : d;
    }
    case 'union': {
      const key = pyTypeKey(t.area, t.name);
      if (t.isRec && recKeys.has(key)) return `('rec', ${JSON.stringify(key)})`;
      const nr = t.isRec ? new Set([...recKeys, key]) : recKeys;
      const d = `('union', ${pyTupleLit([...t.variants.entries()].map(([vn, ats]) => `(${JSON.stringify(vn)}, ${pyTupleLit(ats.map((a) => typeToPyDesc(a, ctx, nr)))})`))})`;
      return t.isRec ? `('rec_def', ${JSON.stringify(key)}, ${t.maxDepth ?? 4}, ${d})` : d;
    }
    default: return "('unit',)";
  }
}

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
    const guard = topImp !== null ? (whereCond !== null ? `(${whereCond}) and (${compilePyExpr(topImp.antecedent, lCtx)})` : compilePyExpr(topImp.antecedent, lCtx)) : whereCond!;
    const check = topImp !== null ? compilePyExpr(topImp.consequent, lCtx) : compilePyExpr(law.body, lCtx);
    inner.push(`${pad}    if ${guard}:`, `${pad}        if _hits is not None: _hits[${JSON.stringify(law.name)}] = _hits.get(${JSON.stringify(law.name)}, 0) + 1`, `${pad}        if not (${check}): ${failStmt}`);
  }
  lines.push(`${pad}try:`, ...inner, `${pad}except SpecExecutionAbortError as _e:`, `${pad}    if not str(_e).startswith('Unresolved question hole ?'): raise`);
}

function emitPyQuantLoop(lines: string[], opts: PyQuantOpts): void {
  const { law, indent, baseCtx, prevCtxVar, nextCtxVar, stepMode } = opts;
  const resolveParams = (tgt: IrStepTarget) => {
    const ownerArea = baseCtx.program.areas.get(tgt.area) ?? baseCtx.area, ownerIr = getOrLowerArea(ownerArea, baseCtx.program);
    const cal = tgt.kind === 'query' ? ownerIr.queriesByName.get(tgt.name) : ownerIr.actions.find((a) => a.name === tgt.name);
    if (cal === undefined) return tgt.params.map((p) => ({ paramName: p.paramName, bindName: p.name as string | undefined, type: p.type }));
    const bm = new Map(tgt.params.map((p) => [p.paramName, p.name] as const));
    return cal.params.map((p) => ({ paramName: p.name, bindName: bm.get(p.name), type: p.type }));
  };
  const recurse = (idx: number, pad: string, curPrev: string, curNext: string, vars: Map<string, string>, varTypes: Map<string, SemType>, witnesses: string[]): void => {
    if (idx >= law.quantifiers.length) { emitLawBodyCheck(lines, pad, opts, curPrev, curNext, vars, varTypes, witnesses); return; }
    const q: IrQuantItem = law.quantifiers[idx]!;
    if (q.kind === 'step') {
      if (stepMode === 'action') {
        const emitAct = (params: readonly { name: string; paramName: string; type: SemType }[], resType: SemType, ip: string) => {
          const nv = new Map(vars), nt = new Map(varTypes), nw = [...witnesses];
          for (const p of params) { const vn = pyVar(p.name); nv.set(p.name, vn); nt.set(p.name, p.type); nw.push(`${JSON.stringify(p.name)}: ${vn}`); lines.push(`${ip}${vn} = call.args[${JSON.stringify(p.paramName)}]`); }
          if (q.resultVar !== undefined) { const rn = pyVar(q.resultVar); nv.set(q.resultVar, rn); nt.set(q.resultVar, q.resultType ?? resType); nw.push(`${JSON.stringify(q.resultVar)}: ${rn}`); lines.push(`${ip}${rn} = outcome.result`); }
          recurse(idx + 1, ip, curPrev, curNext, nv, nt, nw);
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
          lines.push(`${ip}${resV} = ${fnName}(${[curPrev, ...fps.map((p) => `${argsV}[${JSON.stringify(p.paramName)}]`)].join(', ')})`);
          nw.push(`'target': ${JSON.stringify(tgt.name)}`);
          if (q.resultVar !== undefined) { const rn = pyVar(q.resultVar); nv.set(q.resultVar, rn); nt.set(q.resultVar, q.resultType ?? tgt.resultType); nw.push(`${JSON.stringify(q.resultVar)}: ${rn}`); lines.push(`${ip}${rn} = ${resV}`); }
          recurse(idx + 1, ip, curPrev, curPrev, nv, nt, nw);
        } else {
          const callV = nextPyTmp(baseCtx, '_qcall'), srV = nextPyTmp(baseCtx, '_qsr'), nxtC = nextPyTmp(baseCtx, '_qnxt');
          lines.push(`${ip}${callV} = ActionCall(${JSON.stringify(tgt.name)}, ${argsV})`, `${ip}if not can_run_action(${curPrev}.state, ${callV}): continue`,
            `${ip}${srV} = step_action(${curPrev}.state, ${callV})`, `${ip}${nxtC} = EvalCtx(state=${srV}.next_state)`);
          nw.push(`'call': ${callV}`, `'outcome': ${srV}.outcome`);
          if (q.resultVar !== undefined) { const rn = pyVar(q.resultVar); nv.set(q.resultVar, rn); nt.set(q.resultVar, q.resultType ?? tgt.resultType); nw.push(`${JSON.stringify(q.resultVar)}: ${rn}`); lines.push(`${ip}${rn} = ${srV}.outcome.result`); }
          recurse(idx + 1, ip, curPrev, nxtC, nv, nt, nw);
        }
        lines.push(`${pad}    except (SpecExecutionAbortError, ValueError, ZeroDivisionError): continue`);
      }
      return;
    }
    const loopMany = (names: readonly string[], ni: number, p: string, setup: (name: string, vn: string, cp: string) => void, nxtType: () => SemType): void => {
      if (ni >= names.length) { recurse(idx + 1, p, curPrev, curNext, vars, varTypes, witnesses); return; }
      const name = names[ni]!, vn = pyVar(name); vars.set(name, vn); varTypes.set(name, nxtType()); setup(name, vn, p);
      loopMany(names, ni + 1, `${p}    `, setup, nxtType);
    };
    if (q.domainKind === 'state') {
      return loopMany(q.names, 0, pad, (name, vn, p) => { const stV = nextPyTmp(baseCtx, '_st'); witnesses.push(`${JSON.stringify(name)}: ${stV}`); lines.push(`${p}for ${stV} in ${opts.statesVar ?? '_any_states'}:`, `${p}    ${vn} = EvalCtx(state=${stV})`); }, () => ({ kind: 'state' }));
    }
    if (q.domainKind === 'permutation' && q.permExpr !== undefined) {
      const pVar = nextPyTmp(baseCtx, '_perms');
      lines.push(`${pad}${pVar} = _canon_permutations(${compilePyExpr(q.permExpr, clonePyCtx(baseCtx, { ctxVar: curPrev, vars, varTypes, memVar: 'mem' }))}, _seed)`);
      return loopMany(q.names, 0, pad, (name, vn, p) => { witnesses.push(`${JSON.stringify(name)}: ${vn}`); lines.push(`${p}for ${vn} in ${pVar}:`); }, () => q.varType);
    }
    if (q.domainKind === 'type') {
      const vType = q.varType, u = unwrapType(vType);
      if (['entity', 'atom', 'enum', 'subset', 'lattice', 'bool'].includes(u.kind)) {
        const wfs: string[] = [];
        for (let t = vType; t.kind === 'refined_alias'; t = t.base) wfs.unshift(`wf_${baseCtx.pyNameByKey.get(pyTypeKey(t.area, t.name)) ?? pyIdent(t.name)}`);
        return loopMany(q.names, 0, pad, (name, vn, p) => {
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
      const rngV = nextPyTmp(baseCtx, '_srng'), riV = nextPyTmp(baseCtx, '_si'), desc = typeToPyDesc(vType, baseCtx);
      lines.push(`${pad}${rngV} = _LcgRng(_seed + ${idx})`, `${pad}for ${riV} in range(_num_runs):`, `${pad}    try:`);
      for (const name of q.names) { const vn = pyVar(name); vars.set(name, vn); varTypes.set(name, vType); witnesses.push(`${JSON.stringify(name)}: ${vn}`); lines.push(`${pad}        ${vn} = sample_value(${desc}, ${rngV}, ${curPrev}.state)`); }
      recurse(idx + 1, `${pad}        `, curPrev, curNext, vars, varTypes, witnesses);
      lines.push(`${pad}    except (ValueError, SpecRefinementError): continue`);
    }
  };
  recurse(0, indent, prevCtxVar, nextCtxVar, new Map(), new Map(), []);
}

const PY_SAMPLER_AND_STRAT_BODY = [
  'class _LcgRng:\n    def __init__(self, seed: int = 42) -> None: self._s = (int(seed) & 0xFFFFFFFF) or 1\n    def next_u32(self) -> int: self._s = (self._s * 1664525 + 1013904223) & 0xFFFFFFFF; return self._s\n    def int_range(self, lo: int, hi: int) -> int: return lo if lo >= hi else lo + (self.next_u32() % (hi - lo + 1))\n    def bool(self) -> bool: return (self.next_u32() & 1) == 1\n    def choice(self, seq: Any) -> Any: return seq[self.next_u32() % len(seq)]',
  'def _canon_permutations(xs: Any, seed: int = 42) -> list[tuple[Any, ...]]:\n    arr = list(xs)\n    if len(arr) <= 1: return [tuple(arr)]\n    out: list[tuple[Any, ...]] = []; rng = _LcgRng(seed)\n    push = lambda c: out.append(c) if len(out) < 24 and not any(canon_eq(p, c) for p in out) else None\n    push(tuple(arr)); push(tuple(reversed(arr)))\n    for _ in range(48):\n        if len(out) >= 24: break\n        cp = list(arr)\n        for i in range(len(cp) - 1, 0, -1): j = rng.int_range(0, i); cp[i], cp[j] = cp[j], cp[i]\n        push(tuple(cp))\n    return out',
  "def _sample_str(lo: int, hi: int, alpha: str, seeds: tuple[str, ...], rng: _LcgRng) -> str:\n    if seeds and rng.int_range(0, 3) == 0: return rng.choice(seeds)\n    ch = '0123456789' if alpha == 'digits' else ('0123456789abcdef' if alpha == 'hex' else 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_- ')\n    return ''.join(rng.choice(ch) for _ in range(rng.int_range(max(0, lo), max(0, lo, min(hi, 32)))))",
  "def sample_value(desc_or_name: Any, rng: _LcgRng, state: AreaOracleState | None = None, _rec_env: dict[str, Any] | None = None, _depth: int = 4) -> Any:\n    d = _NAMED_TYPE_DESCS[desc_or_name] if isinstance(desc_or_name, str) else desc_or_name; k = d[0]\n    if k == 'unit': return None\n    if k == 'bool': return rng.bool()\n    if k == 'int': return rng.int_range(d[1], d[2])\n    if k == 'str': return _sample_str(d[1], d[2], d[3], d[4], rng)\n    if k == 'opaque': return f'{d[1]}#{rng.int_range(1, 32)}'\n    if k == 'enum': return rng.choice(d[1])\n    if k in ('atom', 'entity'):\n        if state is None: raise ValueError(f'State required to sample {d[2]}')\n        src = state if d[1] == _LOCAL_AREA else (state.imported[d[1]] if isinstance(state.imported, dict) else getattr(state.imported, d[1]))\n        pool = src.atoms[d[2]] if k == 'atom' else list(src.entities[d[2]].keys())\n        if not pool: raise ValueError(f'Empty {k} pool {d[2]}')\n        return rng.choice(pool)\n    if k == 'unsat': raise SpecRefinementError(d[1])",
  "    if k == 'refined_alias':\n        for _ in range(128):\n            v = sample_value(d[1], rng, state, _rec_env, _depth)\n            if d[2](v): return v\n        for sv in d[3]:\n            if d[2](sv): return sv\n        raise SpecRefinementError('Refinement filter exhausted')\n    if k == 'option':\n        if rng.int_range(0, 3) == 0: return CANON_NONE if d[2] else None\n        try: v = sample_value(d[1], rng, state, _rec_env, _depth); return canon_some(v) if d[2] else v\n        except ValueError: return CANON_NONE if d[2] else None\n    if k == 'result': return ok(sample_value(d[1], rng, state, _rec_env, _depth)) if rng.bool() else err(sample_value(d[2], rng, state, _rec_env, _depth))\n    if k == 'list': return () if (_depth <= 0 and d[2] == 0) else tuple(sample_value(d[1], rng, state, _rec_env, _depth) for _ in range(rng.int_range(d[2], min(d[3], max(d[2], 6)))))\n    if k == 'set': return () if _depth <= 0 else canon_sort([sample_value(d[1], rng, state, _rec_env, _depth) for _ in range(rng.int_range(0, 4))], d[2])\n    if k == 'map': return () if _depth <= 0 else canon_sort_entries([(sample_value(d[1], rng, state, _rec_env, _depth), sample_value(d[2], rng, state, _rec_env, _depth)) for _ in range(rng.int_range(0, 4))], d[3])\n    if k == 'tuple': return tuple(sample_value(e, rng, state, _rec_env, _depth) for e in d[1])\n    if k == 'record': kw = {fn: sample_value(fd, rng, state, _rec_env, _depth) for fn, fd in d[2]}; return canon_record_make(kw) if d[1] is None else d[1](**kw)\n    if k == 'rec_def': env = dict(_rec_env) if _rec_env else {}; env[d[1]] = d[3]; return sample_value(d[3], rng, state, env, d[2])\n    if k == 'rec': raise ValueError('Recursion depth exhausted') if _depth <= 0 else None; return sample_value(_rec_env[d[1]], rng, state, _rec_env, _depth - 1)\n    if k == 'union':\n        cands = ([v for v in d[1] if not any(isinstance(a, tuple) and a[0] == 'rec' for a in v[1])] or d[1]) if _depth <= 0 else d[1]\n        vn, ats = rng.choice(cands); return CanonVariant(vn, tuple(sample_value(a, rng, state, _rec_env, _depth) for a in ats))\n    return None",
  "def _desc_to_strategy(desc: Any, state: AreaOracleState | None = None, rec_env: dict[str, Any] | None = None, depth: int = 4) -> Any:\n    if st is None: return None\n    d = _NAMED_TYPE_DESCS[desc] if isinstance(desc, str) else desc; k = d[0]\n    if k == 'unit': return st.none()\n    if k == 'bool': return st.booleans()\n    if k == 'int': return st.integers(min_value=d[1], max_value=d[2])\n    if k == 'str': return st.text(alphabet=('0123456789' if d[3] == 'digits' else ('0123456789abcdef' if d[3] == 'hex' else (st.characters(min_codepoint=32, max_codepoint=126) if d[3] == 'ascii_printable' else st.characters()))), min_size=d[1], max_size=d[2])\n    if k == 'opaque': return st.integers(min_value=1, max_value=32).map(lambda n, t=d[1]: f'{t}#{n}')\n    if k == 'enum': return st.sampled_from(d[1])\n    if k == 'atom': pool = () if state is None else (state if d[1] == _LOCAL_AREA else getattr(state.imported, d[1])).atoms[d[2]]; return st.sampled_from(pool) if pool else st.nothing()\n    if k == 'entity': pool = () if state is None else tuple(canon_sort(list((state if d[1] == _LOCAL_AREA else getattr(state.imported, d[1])).entities[d[2]].keys()), compare_handles)); return st.sampled_from(pool) if pool else st.nothing()\n    if k == 'unsat': return st.nothing()",
  "    if k == 'refined_alias': bs = _desc_to_strategy(d[1], state, rec_env, depth).filter(d[2]); sds = tuple(sv for sv in d[3] if d[2](sv)); return st.one_of(st.sampled_from(sds), bs) if sds else bs\n    if k == 'option': sub = _desc_to_strategy(d[1], state, rec_env, depth); return st.one_of(st.just(CANON_NONE), sub.map(canon_some)) if d[2] else st.one_of(st.none(), sub)\n    if k == 'result': return st.one_of(_desc_to_strategy(d[1], state, rec_env, depth).map(ok), _desc_to_strategy(d[2], state, rec_env, depth).map(err))\n    if k == 'list': return st.lists(_desc_to_strategy(d[1], state, rec_env, depth), min_size=d[2], max_size=d[3]).map(tuple)\n    if k == 'set': return st.lists(_desc_to_strategy(d[1], state, rec_env, depth), max_size=8).map(lambda xs, c=d[2]: canon_sort(xs, c))\n    if k == 'map': return st.lists(st.tuples(_desc_to_strategy(d[1], state, rec_env, depth), _desc_to_strategy(d[2], state, rec_env, depth)), max_size=8).map(lambda xs, c=d[3]: canon_sort_entries(xs, c))\n    if k == 'tuple': return st.tuples(*(_desc_to_strategy(e, state, rec_env, depth) for e in d[1]))\n    if k == 'record': fs = {fn: _desc_to_strategy(fd, state, rec_env, depth) for fn, fd in d[2]}; return st.fixed_dictionaries(fs).map(canon_record_make if d[1] is None else (lambda kw, cls=d[1]: cls(**kw)))\n    if k == 'rec_def': env = dict(rec_env) if rec_env else {}; env[d[1]] = d[3]; return st.deferred(lambda: _desc_to_strategy(d[3], state, env, d[2]))\n    if k == 'rec': return st.nothing() if depth <= 0 else st.deferred(lambda: _desc_to_strategy(rec_env[d[1]], state, rec_env, depth - 1))\n    if k == 'union':\n        cands = ([v for v in d[1] if not any(isinstance(a, tuple) and a[0] == 'rec' for a in v[1])] or d[1]) if depth <= 0 else d[1]\n        bs = [st.just(CanonVariant(vn)) if not ats else st.tuples(*(_desc_to_strategy(a, state, rec_env, depth) for a in ats)).map(lambda xs, t=vn: CanonVariant(t, xs)) for vn, ats in cands]\n        return st.one_of(*bs) if bs else st.nothing()\n    return st.nothing()",
  "def build_strategies(state: AreaOracleState | None = None) -> dict[str, Any]:\n    if st is None: return {}\n    s = state if state is not None else create_initial_state()\n    out: dict[str, Any] = {k: _desc_to_strategy(d, s) for k, d in _NAMED_TYPE_DESCS.items()}\n    _calls = lambda specs, cls: (lambda bs: st.one_of(*bs) if bs else st.nothing())([st.fixed_dictionaries({pn: _desc_to_strategy(pd, s) for pn, pd in ps}).map(lambda kw, n=nm, c=cls: c(n, kw)) for nm, ps in specs])\n    if _ACTION_SPECS: out['ActionCall'] = _calls(_ACTION_SPECS, ActionCall)\n    if _QUERY_SPECS: out['QueryCall'] = _calls(_QUERY_SPECS, QueryCall)\n    return out",
].join('\n');

/** Emits `LawFailure`, `CONDITIONAL_LAWS`, temporal memory, law evaluators, LCG sampler, and Hypothesis strategies. */
export function emitPyLawsAndStrategies(
  lines: string[], irArea: IrArea, orderedTypes: readonly OrderedTypeEntry[],
  localAtoms: readonly (PyLocalHandleInfo & { readonly sem: Extract<SemType, { kind: 'atom' }> })[],
  _localEntities: readonly (PyLocalHandleInfo & { readonly sem: Extract<SemType, { kind: 'entity' }> })[],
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
    '    _hits = _opts.get("hits"); _adapter = _opts.get("adapter"); _stats = _opts.get("stats"); _include_ext = bool(_opts.get("include_external", False))',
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
    lines.push('    if not states: return None', ...optsHeader(64), '    mem: tuple[bool, ...] = ()');
    for (const l of anyLaws) {
      const ext = lawUsesExternalBinds(l, irArea, baseCtx), stCount = l.quantifiers.reduce((a, q) => a + (q.kind === 'vars' && q.domainKind === 'state' ? q.names.length : 0), 0);
      withAdapter(l.adapters, '    ', (p) => {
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

  const typeDescs = orderedTypes.filter((td) => td.exported).map((td) => `${JSON.stringify(td.origName)}: ${typeToPyDesc(td.semType, baseCtx)}`);
  lines.push(`_NAMED_TYPE_DESCS: dict[str, Any] = {'Unit': ('unit',), 'Bool': ('bool',), 'Int': ('int', -1000000, 1000000), 'Timestamp': ('int', 0, 1000000), 'Duration': ('int', -1000000, 1000000), 'String': ('str', 0, 64, 'utf8', ()), ${typeDescs.join(', ')}}`,
    PY_SAMPLER_AND_STRAT_BODY,
    `_ACTION_SPECS = ${pyTupleLit(irArea.actions.map((a) => `(${JSON.stringify(a.name)}, ${pyTupleLit(a.params.map((p) => `(${JSON.stringify(p.name)}, ${typeToPyDesc(p.type, baseCtx)})`))})`))}`,
    `_QUERY_SPECS = ${pyTupleLit(irArea.queries.map((q) => `(${JSON.stringify(q.name)}, ${pyTupleLit(q.params.map((p) => `(${JSON.stringify(p.name)}, ${typeToPyDesc(p.type, baseCtx)})`))})`))}`);
  if (hasAssumes) {
    const ac = clonePyCtx(baseCtx, { ctxVar: '_ac' });
    lines.push('def _check_assumes(state: AreaOracleState) -> bool:', '    _ac = EvalCtx(state=state)', ...getAreaAssumes(irArea, baseCtx.area, baseCtx.program).map((a) => `    if not (${compilePyExpr(a.expr, ac)}): return False`), '    return True');
  }
  const atomSpecs = localAtoms.filter((a) => a.sem.fields.size > 0).map((a) => `(${JSON.stringify(a.name)}, ${a.pyName}_Fields, ${pyTupleLit([...a.sem.fields.entries()].map(([fn, ft]) => `(${JSON.stringify(fn)}, ${typeToPyDesc(ft, baseCtx)})`))})`);
  lines.push(`_ATOM_FIELD_SPECS = ${pyTupleLit(atomSpecs)}\ndef sample_initial_state(rng: _LcgRng | None = None) -> AreaOracleState:\n    r = rng if rng is not None else _LcgRng(42)\n    try: base = create_initial_state()\n    except SpecRefinementError: base = None\n    if base is not None and not _ATOM_FIELD_SPECS: return base\n    if base is not None:\n        for _ in range(64):\n            af = dict(base.atom_fields)\n            for aname, cls, fspecs in _ATOM_FIELD_SPECS: af[aname] = {h: cls(**{fn: sample_value(fd, r, base) for fn, fd in fspecs}) for h in base.atoms[aname]}\n            cand = AreaOracleState(atoms=base.atoms, atom_fields=af, entities=base.entities, next_id=base.next_id, state=base.state, imported=base.imported, bounds=base.bounds)\n            if ${hasAssumes ? '_check_assumes(cand)' : 'True'}: return cand\n        return base\n    return create_initial_state()\ndef sample_action_call(state: AreaOracleState, rng: _LcgRng | None = None) -> ActionCall | None:\n    r = rng if rng is not None else _LcgRng(42); cands: list[ActionCall] = []\n    for aname, pspecs in _ACTION_SPECS:\n        try: cands.append(ActionCall(aname, {pn: sample_value(pd, r, state) for pn, pd in pspecs}))\n        except (ValueError, SpecRefinementError): pass\n    return r.choice(cands) if cands else None`);
}
