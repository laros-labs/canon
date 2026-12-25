import { enumerateFiniteValues } from '../../../core/eval/enumerate.ts';
import type { CanonValue } from '../../../core/eval/values.ts';
import { extractLinearIntBounds, hasRefinement, needsBoxedOption } from '../../../core/ir/canonical.ts';
import type { IrAction, IrCreateField, IrEffect, IrPreEffect, IrStateField } from '../../../core/ir/types.ts';
import { containsEntityType, unwrapType, type SemType } from '../../../core/types.ts';
import {
  clonePyCtx,
  nextPyTmp,
  pyCompareFnExprForType,
  pyFieldForType,
  pyIdent,
  pyTypeKey,
  pyVar,
  type PyCompileContext,
  type PyLocalHandleInfo,
} from './context.ts';
import { compilePyExpr } from './expr.ts';
import { compilePyRefinementExpr } from './types-state.ts';

const sanitizeActionFn = (name: string): string => `_run_${name.replace(/[^A-Za-z0-9_]/g, '_') || 'action'}`;
const pyTupleLit = (els: readonly string[]): string =>
  els.length === 0 ? '()' : els.length === 1 ? `(${els[0]!},)` : `(${els.join(', ')})`;
const withBinding = (ctx: PyCompileContext, name: string, vn: string, t: SemType): PyCompileContext => {
  const vars = new Map(ctx.vars),
    varTypes = new Map(ctx.varTypes);
  vars.set(name, vn);
  varTypes.set(name, t);
  return clonePyCtx(ctx, { vars, varTypes });
};
const pushRf = (lines: string[], pad: string, val: string, t: SemType, lbl: string, ctx: PyCompileContext): void => {
  const rf = compilePyRefinementExpr(val, t, lbl, ctx);
  if (rf !== null) lines.push(`${pad}${rf}`);
};

function canonValToPyLit(val: CanonValue, t: SemType, ctx: PyCompileContext): string | null {
  const u = unwrapType(t);
  if (val.kind === 'unit') return 'None';
  if (val.kind === 'bool') return val.value ? 'True' : 'False';
  if (val.kind === 'int' || val.kind === 'timestamp' || val.kind === 'duration') return String(val.kind === 'int' ? val.value : val.ticks);
  if (val.kind === 'string' || val.kind === 'enum' || val.kind === 'lattice')
    return JSON.stringify(val.kind === 'string' ? val.value : val.member);
  if (val.kind === 'option') {
    const et = u.kind === 'option' ? u.elem : ({ kind: 'error' } as const);
    if (val.value === null) return needsBoxedOption(et) ? 'CANON_NONE' : 'None';
    const inner = canonValToPyLit(val.value, et, ctx);
    return inner === null ? null : needsBoxedOption(et) ? `canon_some(${inner})` : inner;
  }
  if (val.kind === 'result') {
    const inner = canonValToPyLit(val.value, u.kind === 'result' ? (val.ok ? u.ok : u.err) : { kind: 'error' }, ctx);
    return inner === null ? null : val.ok ? `ok(${inner})` : `err(${inner})`;
  }
  if (val.kind === 'tuple') {
    const els = val.elements.map((el, i) =>
      canonValToPyLit(el, u.kind === 'tuple' ? (u.elems[i] ?? { kind: 'error' }) : { kind: 'error' }, ctx),
    );
    return els.some(x => x === null) ? null : pyTupleLit(els as string[]);
  }
  if (val.kind === 'record') {
    const pairs: (readonly [string, string])[] = [];
    for (const f of val.fields) {
      const v = canonValToPyLit(f.value, u.kind === 'record' ? (u.fields.get(f.name) ?? { kind: 'error' }) : { kind: 'error' }, ctx);
      if (v === null) return null;
      pairs.push([f.name, v]);
    }
    if (u.kind === 'record' && u.name !== undefined) {
      const pyName = ctx.pyNameByKey.get(pyTypeKey(u.area ?? ctx.area.areaName, u.name)) ?? pyIdent(u.name);
      return `${pyName}(${pairs.map(([k, v]) => `${pyFieldForType(k, u)}=${v}`).join(', ')})`;
    }
    return `canon_record_make({${pairs.map(([k, v]) => `${JSON.stringify(pyFieldForType(k, u))}: ${v}`).join(', ')}})`;
  }
  if (val.kind === 'union') {
    const argTs = u.kind === 'union' ? (u.variants.get(val.variant) ?? []) : [];
    const args = val.args.map((a, i) => canonValToPyLit(a, argTs[i] ?? { kind: 'error' }, ctx));
    if (args.some(x => x === null)) return null;
    return val.args.length === 0
      ? `CanonVariant(${JSON.stringify(val.variant)})`
      : `CanonVariant(${JSON.stringify(val.variant)}, ${pyTupleLit(args as string[])})`;
  }
  return null;
}

function entityShapePy(t: SemType, visited = new Set<SemType>()): string | null {
  if (!containsEntityType(t) || visited.has(t)) return null;
  visited.add(t);
  if (t.kind === 'refined_alias') return entityShapePy(t.base, visited);
  if (t.kind === 'entity') return `('E', ${JSON.stringify(t.area)}, ${JSON.stringify(t.name)})`;
  if (t.kind === 'option') {
    const s = entityShapePy(t.elem, visited);
    return s === null ? null : `('O', ${s}, ${needsBoxedOption(t.elem) ? 'True' : 'False'})`;
  }
  if (t.kind === 'list' || t.kind === 'set') {
    const s = entityShapePy(t.elem, visited);
    return s === null ? null : `('S', ${s})`;
  }
  if (t.kind === 'result' || t.kind === 'map') {
    const a = entityShapePy(t.kind === 'result' ? t.ok : t.key, visited) ?? 'None';
    const b = entityShapePy(t.kind === 'result' ? t.err : t.value, visited) ?? 'None';
    return a === 'None' && b === 'None' ? null : `('${t.kind === 'result' ? 'R' : 'M'}', ${a}, ${b})`;
  }
  if (t.kind === 'record') {
    const fs = [...t.fields.entries()]
      .map(([fn, ft]) => [pyFieldForType(fn, t), entityShapePy(ft, visited)] as const)
      .filter((x): x is [string, string] => x[1] !== null);
    return fs.length === 0 ? null : `('F', ${pyTupleLit(fs.map(([fn, s]) => `(${JSON.stringify(fn)}, ${s})`))})`;
  }
  if (t.kind === 'tuple') {
    const es = t.elems.map((el, i) => [i, entityShapePy(el, visited)] as const).filter((x): x is [number, string] => x[1] !== null);
    return es.length === 0 ? null : `('T', ${pyTupleLit(es.map(([i, s]) => `(${i}, ${s})`))})`;
  }
  if (t.kind === 'union') {
    const vs = [...t.variants.entries()]
      .map(([vn, ats]) => {
        const es = ats.map((at, i) => [i, entityShapePy(at, visited)] as const).filter((x): x is [number, string] => x[1] !== null);
        return es.length === 0 ? null : `${JSON.stringify(vn)}: ${pyTupleLit(es.map(([i, s]) => `(${i}, ${s})`))}`;
      })
      .filter((x): x is string => x !== null);
    return vs.length === 0 ? null : `('U', {${vs.join(', ')}})`;
  }
  return null;
}

function compileChooseDomainPy(pe: Extract<IrPreEffect, { kind: 'choose' }>, stepCtx: PyCompileContext, baseCtx: PyCompileContext): string {
  if (pe.domain.kind === 'in') return compilePyExpr(pe.domain.iter, stepCtx);
  const t = pe.domain.domainType,
    u = unwrapType(t);
  const impPool = (area: string, kind: 'entities' | 'atoms', name: string): string => {
    if (area === baseCtx.area.areaName) return `${stepCtx.ctxVar}.state.${kind}[${JSON.stringify(name)}]`;
    const imp = `${stepCtx.ctxVar}.state.imported`;
    return `(${imp}[${JSON.stringify(area)}] if isinstance(${imp}, dict) else getattr(${imp}, ${JSON.stringify(area)})).${kind}[${JSON.stringify(name)}]`;
  };
  if (u.kind === 'entity') return `canon_sort(list(${impPool(u.area, 'entities', u.name)}.keys()), compare_handles)`;
  if (u.kind === 'atom') return impPool(u.area, 'atoms', u.name);
  if (u.kind === 'bool') return '(False, True)';
  if (u.kind === 'enum' || u.kind === 'lattice' || u.kind === 'subset') return pyTupleLit(u.members.map(m => JSON.stringify(m)));
  if (t.kind === 'refined' && t.base === 'int' && t.max - t.min <= 256) return `tuple(range(${t.min}, ${t.max + 1}))`;
  if (t.kind === 'refined_alias' && (u.kind === 'int' || u.kind === 'timestamp' || u.kind === 'duration')) {
    const { min, max } = extractLinearIntBounds(t.where, baseCtx.area, baseCtx.program);
    if (min <= max && max - min <= 256n) {
      const pyName = baseCtx.pyNameByKey.get(pyTypeKey(t.area, t.name)) ?? pyIdent(t.name);
      return `tuple(_x for _x in range(${min}, ${max + 1n}) if wf_${pyName}(_x))`;
    }
  }
  const finite = enumerateFiniteValues(t, baseCtx.area, baseCtx.program, { allowOpaqueLeaf: false, maxSize: 256 });
  if (finite !== null) {
    const lits = finite.map(v => canonValToPyLit(v, t, baseCtx));
    if (lits.every((x): x is string => x !== null)) return pyTupleLit(lits);
  }
  return '()';
}

function emitCreateAllocPy(
  lines: string[],
  pad: string,
  handleVar: string,
  entName: string,
  entPy: string,
  fields: readonly IrCreateField[],
  evalCtx: PyCompileContext,
  baseCtx: PyCompileContext,
  entType?: SemType,
): void {
  const fArgs = fields.map(fi => `${pyFieldForType(fi.name, entType)}=${compilePyExpr(fi.value, evalCtx)}`).join(', ');
  const idVar = nextPyTmp(baseCtx, '_nid'),
    rowVar = nextPyTmp(baseCtx, '_row');
  lines.push(
    `${pad}${idVar} = next_ids[${JSON.stringify(entName)}]; next_ids[${JSON.stringify(entName)}] = ${idVar} + 1`,
    `${pad}${handleVar} = f'${entName}#{${idVar}}'; ${rowVar} = ${entPy}_Fields(${fArgs})`,
  );
  for (const fi of fields)
    if (fi.needsRefinement)
      pushRf(lines, pad, `${rowVar}.${pyFieldForType(fi.name, entType)}`, fi.fieldType, `create ${entName}.${fi.name}`, baseCtx);
  lines.push(
    `${pad}tentative_creates.setdefault(${JSON.stringify(entName)}, {})[${handleVar}] = ${rowVar}`,
    `${pad}tentative_entities[${JSON.stringify(entName)}][${handleVar}] = ${rowVar}; created_queue.append(${handleVar})`,
  );
}

function emitPreEffectsPy(
  lines: string[],
  act: IrAction,
  stepCtx: PyCompileContext,
  baseCtx: PyCompileContext,
  localEntities: readonly (PyLocalHandleInfo & { readonly sem: Extract<SemType, { kind: 'entity' }> })[],
): PyCompileContext {
  let c = stepCtx;
  for (const pe of act.preEffects) {
    if (pe.kind === 'let_expr') {
      const vn = pyVar(pe.name);
      lines.push(`    ${vn} = ${compilePyExpr(pe.value, c)}`);
      if (pe.needsRefinement && pe.declaredType !== undefined) pushRf(lines, '    ', vn, pe.declaredType, `let ${pe.name}`, baseCtx);
      c = withBinding(c, pe.name, vn, pe.type);
    } else if (pe.kind === 'refuse') {
      lines.push(
        `    if ${compilePyExpr(pe.condition, c)}:`,
        '        if dry_run: return (True, None)',
        `        _err_val = ${compilePyExpr(pe.errorExpr, c)}`,
      );
      if (pe.errorNeedsRefinement) pushRf(lines, '        ', '_err_val', act.errorType, `refusal of ${act.name}`, baseCtx);
      lines.push(
        `        return (True, StepResult(next_state=state, outcome=ActionOutcome(${JSON.stringify(act.name)}, err(_err_val)), created_queue=()))`,
      );
    } else if (pe.kind === 'choose') {
      const vn = pyVar(pe.name),
        rawDom = compileChooseDomainPy(pe, c, baseCtx),
        bVar = pyVar(pe.binderName);
      const candExpr =
        pe.where !== undefined
          ? `[${bVar} for ${bVar} in ${rawDom} if ${compilePyExpr(pe.where, withBinding(c, pe.binderName, bVar, pe.itemType))}]`
          : rawDom;
      const candsVar = nextPyTmp(baseCtx, '_cands');
      lines.push(
        `    ${candsVar} = canon_sort(${candExpr}, ${pyCompareFnExprForType(pe.itemType, baseCtx)})`,
        `    if len(${candsVar}) == 0: return (False, None)`,
        '    if witnesses is not None:',
        `        if ${JSON.stringify(pe.binderName)} in witnesses: _w = witnesses[${JSON.stringify(pe.binderName)}]`,
        `        elif ${JSON.stringify(pe.name)} in witnesses: _w = witnesses[${JSON.stringify(pe.name)}]`,
        `        else: raise SpecChooseWitnessError(${JSON.stringify(`Missing witness for "${pe.binderName}" in action "${act.name}"`)})`,
        `        _w_ok = False`,
        `        for _cand in ${candsVar}:`,
        `            if canon_eq(_cand, _w): ${vn} = _cand; _w_ok = True; break`,
        `        if not _w_ok: raise SpecChooseWitnessError(${JSON.stringify(`Invalid witness for "${pe.binderName}" in action "${act.name}"`)})`,
        `    else: ${vn} = ${candsVar}[0]`,
      );
      if (pe.needsRefinement && pe.declaredType !== undefined) pushRf(lines, '    ', vn, pe.declaredType, `choose ${pe.name}`, baseCtx);
      c = withBinding(c, pe.name, vn, pe.itemType);
    } else if (pe.kind === 'create') {
      const vn = pyVar(pe.name),
        ent = localEntities.find(e => e.name === pe.entityName),
        entPy = ent?.pyName ?? pyIdent(pe.entityName);
      if (pe.when !== undefined) {
        const boxed = needsBoxedOption(pe.entityType),
          hVar = nextPyTmp(baseCtx, '_ch');
        lines.push(`    ${vn}: Any = ${boxed ? 'CANON_NONE' : 'None'}`, `    if ${compilePyExpr(pe.when, c)}:`);
        emitCreateAllocPy(lines, '        ', hVar, pe.entityName, entPy, pe.fields, c, baseCtx, ent?.sem);
        lines.push(`        ${vn} = ${boxed ? `canon_some(${hVar})` : hVar}`);
      } else emitCreateAllocPy(lines, '    ', vn, pe.entityName, entPy, pe.fields, c, baseCtx, ent?.sem);
      c = withBinding(c, pe.name, vn, pe.type);
    } else if (pe.kind === 'create_each') {
      const vn = pyVar(pe.name),
        itemVn = pyVar(pe.item),
        bufVar = nextPyTmp(baseCtx, '_ce'),
        hVar = nextPyTmp(baseCtx, '_ch');
      const ent = localEntities.find(e => e.name === pe.entityName),
        entPy = ent?.pyName ?? pyIdent(pe.entityName);
      lines.push(`    ${bufVar}: list[Any] = []`, `    for ${itemVn} in ${compilePyExpr(pe.iter, c)}:`);
      emitCreateAllocPy(
        lines,
        '        ',
        hVar,
        pe.entityName,
        entPy,
        pe.fields,
        withBinding(c, pe.item, itemVn, pe.itemType),
        baseCtx,
        ent?.sem,
      );
      lines.push(
        pe.collectionKind === 'set' ? `        ${bufVar}.append((${itemVn}, ${hVar}))` : `        ${bufVar}.append(${hVar})`,
        pe.collectionKind === 'set'
          ? `    ${vn} = canon_sort_entries(${bufVar}, ${pyCompareFnExprForType(pe.itemType, baseCtx)})`
          : `    ${vn} = tuple(${bufVar})`,
      );
      c = withBinding(c, pe.name, vn, pe.type);
    }
  }
  return c;
}

function emitEffectsPy(lines: string[], effects: readonly IrEffect[], eCtx: PyCompileContext, pad: string): void {
  if (effects.length === 0) {
    lines.push(`${pad}pass`);
    return;
  }
  for (const eff of effects) {
    if (eff.kind === 'assign_state') {
      const fk = JSON.stringify(eff.field);
      lines.push(
        `${pad}_sv = ${compilePyExpr(eff.value, eCtx)}`,
        `${pad}if ${fk} in _written_state: raise SpecDuplicateWriteError(${JSON.stringify(`Duplicate write to state.${eff.field}`)})`,
        `${pad}_written_state.add(${fk}); next_state_dict[${fk}] = _sv`,
      );
    } else if (eff.kind === 'assign_entity') {
      const hExpr = eCtx.vars.get(eff.targetVar) ?? pyVar(eff.targetVar),
        ek = JSON.stringify(eff.entityName),
        fk = JSON.stringify(eff.field);
      const entSem = eCtx.area.types.get(eff.entityName)?.semType;
      lines.push(
        `${pad}_eh = ${hExpr}; _ev = ${compilePyExpr(eff.value, eCtx)}`,
        `${pad}if _eh not in tentative_entities[${ek}]: raise SpecDanglingReferenceError(f'Dangling entity reference {_eh}')`,
        `${pad}_wk = (${ek}, _eh, ${fk})`,
        `${pad}if _wk in _written_fields: raise SpecDuplicateWriteError(f'Duplicate write to {_eh}.${eff.field}')`,
        `${pad}_written_fields.add(_wk); _entity_updates.append((${ek}, _eh, ${JSON.stringify(pyFieldForType(eff.field, entSem))}, _ev))`,
      );
    } else if (eff.kind === 'destroy') {
      const ek = JSON.stringify(eff.entityName);
      lines.push(
        `${pad}_dh = ${eCtx.vars.get(eff.targetVar) ?? pyVar(eff.targetVar)}`,
        `${pad}if _dh not in tentative_entities[${ek}]: raise SpecDanglingReferenceError(f'Dangling entity reference {_dh}')`,
        `${pad}destroyed_handles.setdefault(${ek}, set()).add(_dh)`,
      );
    } else if (eff.kind === 'block') {
      let bc = eCtx;
      for (const b of eff.bindings) {
        const bn = nextPyTmp(eCtx, `_${pyIdent(b.name)}`);
        lines.push(`${pad}${bn} = ${compilePyExpr(b.value, bc)}`);
        if (b.needsRefinement) pushRf(lines, pad, bn, b.type, `effect binding ${b.name}`, eCtx);
        bc = withBinding(bc, b.name, bn, b.type);
      }
      emitEffectsPy(lines, eff.effects, bc, pad);
    } else if (eff.kind === 'if') {
      lines.push(`${pad}if ${compilePyExpr(eff.condition, eCtx)}:`);
      emitEffectsPy(lines, eff.thenEffects, eCtx, `${pad}    `);
      if (eff.elseEffects !== undefined && eff.elseEffects.length > 0) {
        lines.push(`${pad}else:`);
        emitEffectsPy(lines, eff.elseEffects, eCtx, `${pad}    `);
      }
    } else if (eff.kind === 'for_each') {
      const iv = nextPyTmp(eCtx, `_${pyIdent(eff.item)}`),
        loopCtx = withBinding(eCtx, eff.item, iv, eff.entityType);
      lines.push(`${pad}for ${iv} in canon_sort(list(state.entities[${JSON.stringify(eff.entityName)}].keys()), compare_handles):`);
      if (eff.where !== undefined) lines.push(`${pad}    if not (${compilePyExpr(eff.where, loopCtx)}): continue`);
      emitEffectsPy(lines, eff.effects, loopCtx, `${pad}    `);
    } else if (eff.kind === 'for_each_in') {
      const iv = nextPyTmp(eCtx, `_${pyIdent(eff.item)}`);
      const loopCtx = withBinding(eCtx, eff.item, iv, eff.itemType);
      const iterCode = compilePyExpr(eff.iter, eCtx);
      const iterU = unwrapType(eff.iter.type);
      const iterExpr = iterU.kind === 'set' ? `canon_sort(list(${iterCode}), ${pyCompareFnExprForType(eff.itemType, eCtx)})` : iterCode;
      lines.push(`${pad}for ${iv} in ${iterExpr}:`);
      emitEffectsPy(lines, eff.effects, loopCtx, `${pad}    `);
    } else if (eff.kind === 'ghost_block') {
      emitEffectsPy(lines, eff.effects, eCtx, pad);
    } else if (eff.kind === 'hole') {
      lines.push(
        `${pad}raise SpecExecutionAbortError(${JSON.stringify(eff.question !== undefined ? `Unresolved question hole ? (${eff.question})` : 'Unresolved question hole ?')})`,
      );
    }
  }
}

function collectEffectSummary(effects: readonly IrEffect[]): { hasStateAssign: boolean; updated: boolean; destroyed: readonly string[] } {
  let hasStateAssign = false,
    updated = false;
  const destroyed = new Set<string>();
  const walk = (effs: readonly IrEffect[]): void => {
    for (const eff of effs) {
      if (eff.kind === 'assign_state') hasStateAssign = true;
      else if (eff.kind === 'assign_entity') updated = true;
      else if (eff.kind === 'destroy') destroyed.add(eff.entityName);
      else if (eff.kind === 'block' || eff.kind === 'for_each' || eff.kind === 'for_each_in' || eff.kind === 'ghost_block')
        walk(eff.effects);
      else if (eff.kind === 'if') {
        walk(eff.thenEffects);
        if (eff.elseEffects !== undefined) walk(eff.elseEffects);
      }
    }
  };
  walk(effects);
  return { hasStateAssign, updated, destroyed: [...destroyed] };
}

function emitSinglePyAction(
  lines: string[],
  act: IrAction,
  localEntities: readonly (PyLocalHandleInfo & { readonly sem: Extract<SemType, { kind: 'entity' }> })[],
  stateFields: readonly IrStateField[],
  baseCtx: PyCompileContext,
): void {
  lines.push(
    `def ${sanitizeActionFn(act.name)}(state: AreaOracleState, args: dict[str, Any], dry_run: bool, witnesses: dict[str, Any] | None = None) -> tuple[bool, StepResult | None]:`,
  );
  const aVars = new Map<string, string>(),
    aTypes = new Map<string, SemType>();
  for (const p of act.params) {
    const pn = pyVar(p.name);
    aVars.set(p.name, pn);
    aTypes.set(p.name, p.type);
    lines.push(`    ${pn} = args[${JSON.stringify(p.name)}]`);
    const shape = entityShapePy(p.type);
    if (shape !== null) lines.push(`    if not _check_entities_live(${pn}, ${shape}, state): return (False, None)`);
    const rf = compilePyRefinementExpr(pn, p.type, `param ${p.name}`, baseCtx);
    if (rf !== null) lines.push(`    try:\n        ${rf}\n    except SpecRefinementError:\n        return (False, None)`);
  }
  if (act.requires.length > 0) {
    const preCtx = clonePyCtx(baseCtx, { ctxVar: '_pre_ctx', vars: aVars, varTypes: aTypes });
    lines.push(
      '    _pre_ctx = EvalCtx(state=state)',
      ...act.requires.map(req => `    if not (${compilePyExpr(req, preCtx)}): return (False, None)`),
    );
  }
  const hasCreates = act.createdEntities.length > 0,
    effInfo = collectEffectSummary(act.effects);
  const hasEntityMut = hasCreates || effInfo.updated || effInfo.destroyed.length > 0;
  if (hasEntityMut)
    lines.push('    tentative_entities: dict[str, dict[EntityHandle, Any]] = {k: dict(v) for k, v in state.entities.items()}');
  if (hasCreates)
    lines.push(
      '    tentative_creates: dict[str, dict[EntityHandle, Any]] = {}; next_ids = dict(state.next_id); created_queue: list[EntityHandle] = []',
    );
  lines.push(`    _step_ctx = EvalCtx(state=state${hasCreates ? ', tentative=tentative_creates' : ''})`);
  const finalCtx = emitPreEffectsPy(
    lines,
    act,
    clonePyCtx(baseCtx, { ctxVar: '_step_ctx', vars: new Map(aVars), varTypes: new Map(aTypes) }),
    baseCtx,
    localEntities,
  );
  for (const entName of act.createdEntities)
    lines.push(
      `    if len(tentative_entities[${JSON.stringify(entName)}]) > state.bounds[${JSON.stringify(entName)}]: return (False, None)`,
    );
  lines.push(
    '    if dry_run: return (True, None)',
    effInfo.hasStateAssign
      ? '    next_state_dict = dict(state.state); _written_state: set[str] = set()'
      : '    next_state_dict = state.state',
  );
  if (effInfo.updated)
    lines.push('    _written_fields: set[tuple[str, str, str]] = set(); _entity_updates: list[tuple[str, str, str, Any]] = []');
  if (effInfo.destroyed.length > 0) lines.push('    destroyed_handles: dict[str, set[str]] = {}');
  if (act.effects.length > 0) emitEffectsPy(lines, act.effects, finalCtx, '    ');
  if (effInfo.updated)
    lines.push(
      '    for _ent, _h, _fn, _val in _entity_updates: tentative_entities[_ent][_h] = canon_record_update(tentative_entities[_ent][_h], {_fn: _val})',
    );
  if (effInfo.destroyed.length > 0)
    lines.push('    for _ent, _hs in destroyed_handles.items():', '        for _h in _hs: tentative_entities[_ent].pop(_h, None)');
  lines.push(
    `    next_state = AreaOracleState(atoms=state.atoms, atom_fields=state.atom_fields, entities=${hasEntityMut ? 'tentative_entities' : 'state.entities'}, next_id=${hasCreates ? 'next_ids' : 'state.next_id'}, state=next_state_dict, imported=state.imported, bounds=state.bounds)`,
  );
  if (effInfo.destroyed.length > 0) {
    const scanLines: string[] = [];
    for (const sf of stateFields) {
      const sh = entityShapePy(sf.type);
      if (sh !== null)
        scanLines.push(
          `        _assert_no_dangling(next_state_dict[${JSON.stringify(sf.name)}], ${sh}, next_state, ${JSON.stringify(`state.${sf.name}`)})`,
        );
    }
    for (const e of localEntities) {
      const fShapes = [...e.sem.fields.entries()]
        .map(([fn, fi]) => [fn, entityShapePy(fi.type)] as const)
        .filter((x): x is [string, string] => x[1] !== null);
      if (fShapes.length > 0)
        scanLines.push(
          `        for _row in tentative_entities[${JSON.stringify(e.name)}].values():`,
          ...fShapes.map(
            ([fn, sh]) =>
              `            _assert_no_dangling(_row.${pyFieldForType(fn, e.sem)}, ${sh}, next_state, ${JSON.stringify(`${e.name}.${fn}`)})`,
          ),
        );
    }
    if (scanLines.length > 0) lines.push('    if any(destroyed_handles.values()):', ...scanLines);
  }
  for (const sf of stateFields)
    if (sf.needsRefinement) pushRf(lines, '    ', `next_state_dict[${JSON.stringify(sf.name)}]`, sf.type, `state.${sf.name}`, baseCtx);
  for (const e of localEntities) {
    const rfChecks = [...e.sem.fields.entries()]
      .filter(([, fi]) => hasRefinement(fi.type))
      .map(([fn, fi]) => compilePyRefinementExpr(`_row.${pyFieldForType(fn, e.sem)}`, fi.type, `${e.name}.${fn}`, baseCtx))
      .filter((x): x is string => x !== null);
    if (rfChecks.length > 0)
      lines.push(`    for _row in next_state.entities[${JSON.stringify(e.name)}].values():`, ...rfChecks.map(rc => `        ${rc}`));
    if (hasEntityMut) {
      for (const ac of e.sem.acyclics ?? []) {
        lines.push(
          `    _assert_acyclic(next_state.entities[${JSON.stringify(e.name)}], ${JSON.stringify(e.name)}, ${JSON.stringify(ac.field)}, ${JSON.stringify(pyFieldForType(ac.field, e.sem))}, ${ac.maxHops})`,
        );
      }
    }
  }
  lines.push(
    '    _next_ctx = EvalCtx(state=next_state)',
    `    _ret_val = ${act.returnExpr !== undefined ? compilePyExpr(act.returnExpr, clonePyCtx(finalCtx, { nextCtxVar: '_next_ctx' })) : 'None'}`,
  );
  pushRf(lines, '    ', '_ret_val', act.returnType, `return of ${act.name}`, baseCtx);
  const retShape = entityShapePy(act.returnType);
  if (retShape !== null)
    lines.push(`    _assert_no_dangling(_ret_val, ${retShape}, next_state, ${JSON.stringify(`return of ${act.name}`)})`);
  const outVal = act.errorType.kind !== 'never' ? 'ok(_ret_val)' : '_ret_val';
  lines.push(
    `    return (True, StepResult(next_state=next_state, outcome=ActionOutcome(${JSON.stringify(act.name)}, ${outVal}), created_queue=${hasCreates ? 'tuple(created_queue)' : '()'}))\n`,
  );
}

/** Emits `ActionCall`, `ActionOutcome`, `StepResult`, `ACTION_META`, `can_run_action`, `step_action`, and per-action runners. */
export function emitPyActions(
  lines: string[],
  actions: readonly IrAction[],
  localEntities: readonly (PyLocalHandleInfo & { readonly sem: Extract<SemType, { kind: 'entity' }> })[],
  stateFields: readonly IrStateField[],
  baseCtx: PyCompileContext,
): void {
  const localArea = JSON.stringify(baseCtx.area.areaName);
  lines.push(`def _walk_entity_handles(val: Any, shape: Any, fn: Callable[[str, str, str], bool]) -> bool:
    k = shape[0]
    if k == 'E': return fn(shape[1], shape[2], val)
    if k == 'O': return _walk_entity_handles(val.value if shape[2] else val, shape[1], fn) if (isinstance(val, CanonSome) if shape[2] else val is not None) else True
    if k == 'R': return _walk_entity_handles(val.value, shape[1], fn) if val.ok and shape[1] is not None else (_walk_entity_handles(val.value, shape[2], fn) if (not val.ok) and shape[2] is not None else True)
    if k == 'S': return all(_walk_entity_handles(x, shape[1], fn) for x in val)
    if k == 'M': return all((shape[1] is None or _walk_entity_handles(ek, shape[1], fn)) and (shape[2] is None or _walk_entity_handles(ev, shape[2], fn)) for ek, ev in val)
    if k == 'F': return all(_walk_entity_handles(getattr(val, fnm), sh, fn) for fnm, sh in shape[1])
    if k == 'T': return all(_walk_entity_handles(val[idx], sh, fn) for idx, sh in shape[1])
    if k == 'U':
        parts = shape[1].get(val.kind)
        return True if parts is None else all(_walk_entity_handles(val.args[idx], sh, fn) for idx, sh in parts)
    return True
def _check_entities_live(val: Any, shape: Any, state: AreaOracleState) -> bool:
    return _walk_entity_handles(val, shape, lambda a, e, h: h in (state.entities[e] if a == ${localArea} else (state.imported[a] if isinstance(state.imported, dict) else getattr(state.imported, a)).entities[e]))
def _assert_no_dangling(val: Any, shape: Any, state: AreaOracleState, path: str) -> None:
    def _ok(a: str, e: str, h: str) -> bool:
        if a == ${localArea} and h not in state.entities[e]: raise SpecDanglingReferenceError(f'Dangling entity reference {h} at {path}')
        return True
    _walk_entity_handles(val, shape, _ok)
def _assert_acyclic(pool: dict[Any, Any], ent_name: str, field_name: str, py_field: str, max_hops: int) -> None:
    for _start, _row in pool.items():
        _visited = {_start}
        _cur = getattr(_row, py_field, None)
        _hops = 0
        while _cur is not None and _cur is not CANON_NONE:
            _nxt = _cur.value if isinstance(_cur, CanonSome) else _cur
            _hops += 1
            if _nxt in _visited: raise SpecExecutionAbortError(f'Cycle detected on acyclic field "{ent_name}.{field_name}" starting at {_start}.')
            if _hops > max_hops: raise SpecExecutionAbortError(f'Acyclic chain on "{ent_name}.{field_name}" starting at {_start} exceeds max_hops ({max_hops}).')
            _visited.add(_nxt)
            _nrow = pool.get(_nxt)
            _cur = getattr(_nrow, py_field, None) if _nrow is not None else None
@dataclass(frozen=True)
class ActionCall: action: str; args: dict[str, Any]
@dataclass(frozen=True)
class ActionOutcome: action: str; result: Any
@dataclass(frozen=True)
class StepResult:
    next_state: AreaOracleState; outcome: ActionOutcome; created_queue: tuple[EntityHandle, ...]
    @property
    def nextState(self) -> AreaOracleState: return self.next_state
    @property
    def createdQueue(self) -> tuple[EntityHandle, ...]: return self.created_queue
ACTION_META: dict[str, dict[str, bool]] = {${actions.map(a => `${JSON.stringify(a.name)}: {'is_env': ${a.isEnv ? 'True' : 'False'}}`).join(', ')}}\n`);
  for (const act of actions) emitSinglePyAction(lines, act, localEntities, stateFields, baseCtx);
  const runners = actions.map(a => `${JSON.stringify(a.name)}: ${sanitizeActionFn(a.name)}`).join(', ');
  lines.push(`_ACTION_RUNNERS: dict[str, Callable[..., Any]] = {${runners}}
def can_run_action(state: AreaOracleState, call: ActionCall) -> bool:
    fn = _ACTION_RUNNERS.get(call.action)
    return False if fn is None else fn(state, call.args, True)[0]
def step_action(state: AreaOracleState, call: ActionCall, witnesses: dict[str, Any] | None = None) -> StepResult:
    fn = _ACTION_RUNNERS.get(call.action)
    if fn is None: raise SpecExecutionAbortError(${actions.length === 0 ? "'Area declares no actions'" : "f'Unknown action: {call.action}'"})
    _ok, _res = fn(state, call.args, False, witnesses)
    if not _ok or _res is None: raise SpecExecutionAbortError(f'Action {call.action} is disabled in current state')
    return _res
canRunAction = can_run_action; stepAction = step_action; createInitialState = create_initial_state\n`);
}
