import { buildProgramExternDepPlan, externCallTargetExpr, externPassArgExpr } from '../../../core/glue/extern-deps.ts';
import { needsBoxedOption } from '../../../core/ir/canonical.ts';
import type { IrExpr } from '../../../core/ir/types.ts';
import { unwrapType, type SemType } from '../../../core/types.ts';
import {
  clonePyCtx,
  nextPyTmp,
  pyCallableKey,
  pyCompareFnExprForType,
  pyFieldForType,
  pyIdent,
  pyTypeKey,
  pyVar,
  type PyCompileContext,
} from './context.ts';
import { compilePyBuiltin } from './expr-builtins.ts';
import { compilePyCombinatorExpr, compilePyDecimalLit } from './expr-v09.ts';
import { compilePyPattern } from './patterns-rules.ts';
import { compilePyRefinementExpr } from './types-state.ts';

function pyTupleLit(elems: readonly string[]): string {
  if (elems.length === 0) return '()';
  if (elems.length === 1) return `(${elems[0]!},)`;
  return `(${elems.join(', ')})`;
}

function pyRaiseAbortExpr(msg: string): string {
  return `(_ for _ in ()).throw(SpecExecutionAbortError(${JSON.stringify(msg)}))`;
}

function subCtxWithItem(
  ctx: PyCompileContext,
  itemName: string,
  itemType: SemType,
): { readonly itemVar: string; readonly subCtx: PyCompileContext } {
  const itemVar = pyVar(itemName);
  const vars = new Map(ctx.vars);
  vars.set(itemName, itemVar);
  const varTypes = new Map(ctx.varTypes);
  varTypes.set(itemName, itemType);
  return { itemVar, subCtx: clonePyCtx(ctx, { vars, varTypes }) };
}

function compilePyCallExpr(expr: Extract<IrExpr, { kind: 'call' }>, ctx: PyCompileContext): string {
  const t = expr.target;
  switch (t.kind) {
    case 'binds_fn': {
      if (ctx.activeExternVar !== undefined) {
        const ownerArea = t.area ?? ctx.area.areaName;
        const target = externCallTargetExpr(ctx.activeExternVar, ownerArea, t.name, ctx.activeExternOwners ?? [ownerArea], 'python');
        const argCodes = expr.args.map(a => compilePyExpr(a, ctx));
        const rawCall = `${target}(${argCodes.join(', ')})`;
        const uRet = unwrapType(expr.type);
        if (uRet.kind === 'result') {
          return `(lambda _r: ok(_r["value"]) if _r.get("ok") is True else err(_r["error"]))(${rawCall})`;
        }
        if (uRet.kind === 'option') {
          return `(lambda _o: canon_none() if _o is None else canon_some(_o))(${rawCall})`;
        }
        return rawCall;
      }
      return `_call_binds_fn(${JSON.stringify(t.name)}, ${pyTupleLit(expr.args.map(a => compilePyExpr(a, ctx)))})`;
    }
    case 'rule':
    case 'grid':
    case 'query': {
      const calleeArea = t.area ?? ctx.area.areaName;
      const fnKey = pyCallableKey(calleeArea, t.name);
      const fnName = ctx.ruleFnByKey.get(fnKey) ?? `fn_${pyIdent(t.name)}`;
      const isReader = t.kind === 'query' ? true : (ctx.isReaderByKey.get(fnKey) ?? t.isStateReader);
      const argCodes = expr.args.map(a => compilePyExpr(a, ctx));
      const fullArgs = isReader ? [ctx.readerCallCtxExpr ?? ctx.ctxVar, ...argCodes] : [...argCodes];
      if (ctx.activeExternVar !== undefined) {
        const calleeOwners = buildProgramExternDepPlan(ctx.program).get(calleeArea)?.ownerAreasForDecl(t.name) ?? [];
        if (calleeOwners.length > 0) {
          fullArgs.push(externPassArgExpr(ctx.activeExternVar, ctx.activeExternOwners ?? [], calleeOwners, 'python'));
        }
      }
      if (t.kind === 'rule' && ctx.activeRecScc?.has(fnKey)) {
        fullArgs.push('_rem - 1');
      }
      return `${fnName}(${fullArgs.join(', ')})`;
    }
    case 'union_variant': {
      const argCodes = expr.args.map(a => compilePyExpr(a, ctx));
      return argCodes.length === 0
        ? `CanonVariant(kind=${JSON.stringify(t.name)})`
        : `CanonVariant(kind=${JSON.stringify(t.name)}, args=${pyTupleLit(argCodes)})`;
    }
    case 'builtin':
      return compilePyBuiltin(t.name, expr.args, expr.type, ctx, compilePyExpr, expr);
    case 'unresolved': {
      const sep = t.name.indexOf('::');
      const qualArea = sep >= 0 ? t.name.slice(0, sep) : undefined;
      const rawName = sep >= 0 ? t.name.slice(sep + 2) : t.name;
      const bareName = rawName.startsWith('project_') ? rawName.slice(8) : rawName;
      const ownerName =
        qualArea ??
        t.area ??
        (ctx.area.views?.has(bareName) ? ctx.area.areaName : ctx.area.importedTypes.get(bareName)?.area) ??
        ctx.area.areaName;
      const ownerArea = ctx.program.areas.get(ownerName) ?? ctx.area;
      const viewName = ownerArea.views?.has(rawName)
        ? rawName
        : rawName.startsWith('project_') && ownerArea.views?.has(bareName)
          ? bareName
          : undefined;
      if (viewName !== undefined) {
        const snake = viewName
          .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
          .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
          .replace(/[^A-Za-z0-9_]+/g, '_')
          .toLowerCase();
        return `project_${snake}(${expr.args.map(a => compilePyExpr(a, ctx)).join(', ')})`;
      }
      return pyRaiseAbortExpr(`Unresolved call ${t.name}`);
    }
  }
}

function compilePyMembershipExpr(expr: Extract<IrExpr, { kind: 'binary' }>, ctx: PyCompileContext): string {
  const rt = unwrapType(expr.rightType);
  if (expr.right.kind === 'type_ref' && (rt.kind === 'subset' || rt.kind === 'enum')) {
    const pyName = ctx.pyNameByKey.get(pyTypeKey(rt.area, rt.name)) ?? pyIdent(rt.name);
    const l = compilePyExpr(expr.left, ctx);
    return expr.op === 'in' ? `is_${pyName}(${l})` : `(not is_${pyName}(${l}))`;
  }
  const l = compilePyExpr(expr.left, ctx);
  const r = compilePyExpr(expr.right, ctx);
  const check =
    rt.kind === 'string'
      ? `((${l}) in (${r}))`
      : rt.kind === 'map'
        ? (kv => `any(canon_eq((${l}), ${kv}) for ${kv}, _ in (${r}))`)(nextPyTmp(ctx, '_in_k'))
        : (ev => `any(canon_eq((${l}), ${ev}) for ${ev} in (${r}))`)(nextPyTmp(ctx, '_in_e'));
  return expr.op === 'in' ? check : `(not (${check}))`;
}

function compilePyBinaryExpr(expr: Extract<IrExpr, { kind: 'binary' }>, ctx: PyCompileContext): string {
  switch (expr.op) {
    case 'and':
      return `((${compilePyExpr(expr.left, ctx)}) and (${compilePyExpr(expr.right, ctx)}))`;
    case 'or':
      return `((${compilePyExpr(expr.left, ctx)}) or (${compilePyExpr(expr.right, ctx)}))`;
    case 'implies':
      return `((not (${compilePyExpr(expr.left, ctx)})) or (${compilePyExpr(expr.right, ctx)}))`;
    case '==':
    case '!=': {
      const l = compilePyExpr(expr.left, ctx);
      const r = compilePyExpr(expr.right, ctx);
      return expr.op === '==' ? `canon_eq(${l}, ${r})` : `(not canon_eq(${l}, ${r}))`;
    }
    case '<':
    case '<=':
    case '>':
    case '>=': {
      const lt = unwrapType(expr.leftType);
      const rt = unwrapType(expr.rightType);
      const t = lt.kind !== 'error' && lt.kind !== 'never' ? lt : rt;
      const l = compilePyExpr(expr.left, ctx);
      const r = compilePyExpr(expr.right, ctx);
      if (t.kind === 'set') {
        const helper =
          expr.op === '<='
            ? 'set_subset'
            : expr.op === '<'
              ? 'set_strict_subset'
              : expr.op === '>='
                ? 'set_superset'
                : 'set_strict_superset';
        return `${helper}(${l}, ${r})`;
      }
      if (t.kind === 'lattice') {
        const pyName = ctx.pyNameByKey.get(pyTypeKey(t.area, t.name)) ?? pyIdent(t.name);
        if (t.leqMatrix !== undefined) {
          if (expr.op === '<=') return `LATTICE_LEQ_${pyName}[ORDINAL_${pyName}[${l}]][ORDINAL_${pyName}[${r}]]`;
          if (expr.op === '>=') return `LATTICE_LEQ_${pyName}[ORDINAL_${pyName}[${r}]][ORDINAL_${pyName}[${l}]]`;
          const a = nextPyTmp(ctx, '_la');
          const b = nextPyTmp(ctx, '_lb');
          const pair = expr.op === '<' ? `${l}, ${r}` : `${r}, ${l}`;
          return `(lambda ${a}, ${b}: (not canon_eq(${a}, ${b})) and LATTICE_LEQ_${pyName}[ORDINAL_${pyName}[${a}]][ORDINAL_${pyName}[${b}]])(${pair})`;
        }
        return `(ORDINAL_${pyName}[${l}] ${expr.op} ORDINAL_${pyName}[${r}])`;
      }
      return `(canon_compare(${l}, ${r}) ${expr.op} 0)`;
    }
    case '+':
    case '-':
    case '*': {
      const lu = unwrapType(expr.leftType);
      const ru = unwrapType(expr.rightType);
      const l = compilePyExpr(expr.left, ctx);
      const r = compilePyExpr(expr.right, ctx);
      if (lu.kind === 'decimal' || ru.kind === 'decimal') {
        const fn = expr.op === '+' ? '_canon_add_decimal' : expr.op === '-' ? '_canon_sub_decimal' : '_canon_mul_decimal';
        return `${fn}(${l}, ${r})`;
      }
      return `((${l}) ${expr.op} (${r}))`;
    }
    case 'div':
      return `div_int(${compilePyExpr(expr.left, ctx)}, ${compilePyExpr(expr.right, ctx)})`;
    case 'mod':
      return `mod_int(${compilePyExpr(expr.left, ctx)}, ${compilePyExpr(expr.right, ctx)})`;
    case 'in':
    case 'not in':
      return compilePyMembershipExpr(expr, ctx);
    case 'union':
    case 'inter':
    case 'diff': {
      const setT = unwrapType(expr.type);
      const elemT: SemType = setT.kind === 'set' ? setT.elem : { kind: 'never' };
      const cmp = pyCompareFnExprForType(elemT, ctx);
      const helper = expr.op === 'union' ? 'set_union' : expr.op === 'inter' ? 'set_inter' : 'set_diff';
      return `${helper}(${compilePyExpr(expr.left, ctx)}, ${compilePyExpr(expr.right, ctx)}, ${cmp})`;
    }
    case '..':
      return '()';
  }
}

/** Compiles a lowered `IrExpr` node into a single valid Python 3.12+ expression string. */
export function compilePyExpr(expr: IrExpr, ctx: PyCompileContext): string {
  switch (expr.kind) {
    case 'unit':
      return 'None';
    case 'bool':
      return expr.value ? 'True' : 'False';
    case 'int':
      return `${expr.value}`;
    case 'decimal':
      return compilePyDecimalLit(expr);
    case 'combinator':
      return compilePyCombinatorExpr(expr, ctx, compilePyExpr);
    case 'string':
      return JSON.stringify(expr.value);
    case 'none': {
      const u = unwrapType(expr.type);
      return u.kind === 'option' && needsBoxedOption(u.elem) ? 'CANON_NONE' : 'None';
    }
    case 'local':
      return ctx.vars.get(expr.name) ?? pyVar(expr.name);
    case 'self':
      return ctx.vars.get('self') ?? 'v_self';
    case 'state_field': {
      const key = JSON.stringify(expr.field);
      return expr.area === ctx.area.areaName
        ? `${ctx.ctxVar}.state.state[${key}]`
        : `getattr(${ctx.ctxVar}.state.imported, ${JSON.stringify(expr.area)}).state[${key}]`;
    }
    case 'unchanged_all':
      return `states_equal(${ctx.ctxVar}.state, ${ctx.nextCtxVar ?? ctx.ctxVar}.state)`;
    case 'paren':
      return `(${compilePyExpr(expr.inner, ctx)})`;
    case 'labeled':
      return compilePyExpr(expr.expr, ctx);
    case 'field': {
      const targetCode = compilePyExpr(expr.target, ctx);
      const isForeign = expr.targetArea !== undefined && expr.targetArea !== ctx.area.areaName;
      const targetContainer =
        (expr.targetKind === 'entity' || expr.targetKind === 'atom') && expr.targetName !== undefined
          ? (ctx.program.areas.get(expr.targetArea ?? ctx.area.areaName) ?? ctx.area).types.get(expr.targetName)?.semType
          : expr.target.type;
      const pyField = pyFieldForType(expr.field, targetContainer);
      if (expr.targetKind === 'entity' && expr.targetName !== undefined) {
        if (ctx.readEntityFn === '__direct__') return `(${targetCode}).${pyField}`;
        return isForeign
          ? `read_imported_entity_field(${ctx.ctxVar}, ${JSON.stringify(expr.targetArea)}, ${JSON.stringify(expr.targetName)}, ${targetCode}).${pyField}`
          : `${ctx.readEntityFn ?? 'read_entity_field'}(${ctx.ctxVar}, ${JSON.stringify(expr.targetName)}, ${targetCode}).${pyField}`;
      }
      if (expr.targetKind === 'atom' && expr.targetName !== undefined) {
        const root = isForeign ? `getattr(${ctx.ctxVar}.state.imported, ${JSON.stringify(expr.targetArea!)})` : `${ctx.ctxVar}.state`;
        return `${root}.atom_fields[${JSON.stringify(expr.targetName)}][${targetCode}].${pyField}`;
      }
      return `(${targetCode}).${pyField}`;
    }
    case 'tuple_proj':
      return `(${compilePyExpr(expr.target, ctx)})[${expr.index}]`;
    case 'record_lit': {
      const recU = unwrapType(expr.type);
      const namedArea = recU.kind === 'record' ? (recU.area ?? ctx.area.areaName) : ctx.area.areaName;
      const pyRecName =
        expr.typeName !== undefined
          ? (ctx.pyNameByKey.get(pyTypeKey(namedArea, expr.typeName)) ?? ctx.pyNameByKey.get(pyTypeKey(ctx.area.areaName, expr.typeName)))
          : undefined;
      if (pyRecName !== undefined && recU.kind === 'record') {
        const kwargs = expr.fields.map(f => `${pyFieldForType(f.name, recU)}=${compilePyExpr(f.value, ctx)}`).join(', ');
        return `${pyRecName}(${kwargs})`;
      }
      const entries = expr.fields.map(f => `${JSON.stringify(pyFieldForType(f.name, recU))}: ${compilePyExpr(f.value, ctx)}`).join(', ');
      return `canon_record_make({${entries}})`;
    }
    case 'record_update': {
      const recType = expr.target.type;
      const updates = expr.fields.map(f => `${JSON.stringify(pyFieldForType(f.name, recType))}: ${compilePyExpr(f.value, ctx)}`).join(', ');
      return `canon_record_update(${compilePyExpr(expr.target, ctx)}, {${updates}})`;
    }
    case 'set_lit':
      return expr.elements.length === 0
        ? '()'
        : `canon_sort(${pyTupleLit(expr.elements.map(e => compilePyExpr(e, ctx)))}, ${pyCompareFnExprForType(expr.elemType, ctx)})`;
    case 'list_lit':
    case 'tuple_lit':
      return pyTupleLit(expr.elements.map(e => compilePyExpr(e, ctx)));
    case 'map_of': {
      const cmp = pyCompareFnExprForType(expr.keyType, ctx);
      if (expr.comp !== undefined) {
        const c = expr.comp;
        const { itemVar, subCtx } = subCtxWithItem(ctx, c.item, c.itemType);
        const wherePart = c.where !== undefined ? ` if ${compilePyExpr(c.where, subCtx)}` : '';
        return `canon_sort_entries(((${compilePyExpr(c.key, subCtx)}, ${compilePyExpr(c.value, subCtx)}) for ${itemVar} in (${compilePyExpr(c.iter, ctx)})${wherePart}), ${cmp})`;
      }
      if (expr.entries.length === 0) return '()';
      return `canon_sort_entries(${pyTupleLit(expr.entries.map(e => `(${compilePyExpr(e.key, ctx)}, ${compilePyExpr(e.value, ctx)})`))}, ${cmp})`;
    }
    case 'set_comp':
    case 'list_comp': {
      const { itemVar, subCtx } = subCtxWithItem(ctx, expr.item, expr.itemType);
      const gen = `${compilePyExpr(expr.expr, subCtx)} for ${itemVar} in (${compilePyExpr(expr.iter, ctx)})${expr.where !== undefined ? ` if ${compilePyExpr(expr.where, subCtx)}` : ''}`;
      return expr.kind === 'list_comp' ? `tuple(${gen})` : `canon_sort((${gen}), ${pyCompareFnExprForType(expr.expr.type, ctx)})`;
    }
    case 'closure': {
      const { itemVar, subCtx } = subCtxWithItem(ctx, expr.item, expr.itemType);
      const rootsRaw = compilePyExpr(expr.roots, ctx);
      const rootsCode = expr.rootsIsSet ? rootsRaw : `(${rootsRaw},)`;
      const stepRaw = compilePyExpr(expr.step, subCtx);
      let stepFn: string;
      if (expr.stepIsSet) {
        stepFn = `(lambda ${itemVar}: ${stepRaw})`;
      } else if (unwrapType(expr.step.type).kind === 'option') {
        const stVar = nextPyTmp(ctx, '_st');
        const unwrap = needsBoxedOption(expr.itemType)
          ? `(lambda ${stVar}: (${stVar}.value,) if isinstance(${stVar}, CanonSome) else ())(${stepRaw})`
          : `(lambda ${stVar}: (${stVar},) if ${stVar} is not None else ())(${stepRaw})`;
        stepFn = `(lambda ${itemVar}: ${unwrap})`;
      } else {
        stepFn = `(lambda ${itemVar}: (${stepRaw},))`;
      }
      return `canon_closure(${rootsCode}, ${stepFn}, ${expr.inclusive ? 'True' : 'False'}, ${pyCompareFnExprForType(expr.itemType, ctx)})`;
    }
    case 'terminal': {
      const { itemVar, subCtx } = subCtxWithItem(ctx, expr.item, expr.itemType);
      const startCode = compilePyExpr(expr.start, ctx);
      const stepCode = compilePyExpr(expr.step, subCtx);
      const boxed = needsBoxedOption(expr.itemType) ? 'True' : 'False';
      return `canon_terminal(${startCode}, (lambda ${itemVar}: ${stepCode}), ${boxed})`;
    }
    case 'join_over': {
      const { itemVar, subCtx } = subCtxWithItem(ctx, expr.item, expr.itemType);
      const iterCode = compilePyExpr(expr.iter, ctx);
      const bodyCode = compilePyExpr(expr.body, subCtx);
      const lt = unwrapType(expr.type);
      if (lt.kind !== 'lattice') return bodyCode;
      const pyName = ctx.pyNameByKey.get(pyTypeKey(lt.area, lt.name)) ?? pyIdent(lt.name);
      const combine =
        lt.joinMatrix !== undefined
          ? `(lambda _a, _b: MEMBERS_${pyName}[LATTICE_JOIN_${pyName}[ORDINAL_${pyName}[_a]][ORDINAL_${pyName}[_b]]])`
          : `(lambda _a, _b: _a if ORDINAL_${pyName}[_a] >= ORDINAL_${pyName}[_b] else _b)`;
      return `canon_join_over(${iterCode}, (lambda ${itemVar}: ${bodyCode}), BOTTOM_${pyName}, ${combine})`;
    }
    case 'quantified': {
      const { itemVar, subCtx } = subCtxWithItem(ctx, expr.item, expr.itemType);
      const fn = expr.quantifier === 'all' ? 'all' : 'any';
      return `${fn}(${compilePyExpr(expr.body, subCtx)} for ${itemVar} in (${compilePyExpr(expr.iter, ctx)}))`;
    }
    case 'unary': {
      const inner = compilePyExpr(expr.operand, ctx);
      if (expr.op === 'not') return `(not (${inner}))`;
      return unwrapType(expr.operand.type).kind === 'decimal' ? `_canon_neg_decimal(${inner})` : `(-(${inner}))`;
    }
    case 'binary':
      return compilePyBinaryExpr(expr, ctx);
    case 'if':
      return `((${compilePyExpr(expr.thenExpr, ctx)}) if (${compilePyExpr(expr.cond, ctx)}) else (${compilePyExpr(expr.elseExpr, ctx)}))`;
    case 'let': {
      const valCode = compilePyExpr(expr.value, ctx);
      const checkedVal =
        expr.needsRefinement && expr.declaredType !== undefined
          ? (compilePyRefinementExpr(valCode, expr.declaredType, `let ${expr.name}`, ctx) ?? valCode)
          : valCode;
      const { itemVar: vn, subCtx } = subCtxWithItem(ctx, expr.name, expr.declaredType ?? expr.value.type);
      return `(lambda ${vn}: ${compilePyExpr(expr.body, subCtx)})(${checkedVal})`;
    }
    case 'match': {
      const scrVar = nextPyTmp(ctx, '_m');
      let chain = pyRaiseAbortExpr('Non-exhaustive match in oracle');
      for (let i = expr.arms.length - 1; i >= 0; i--) {
        const arm = expr.arms[i]!;
        const matched = compilePyPattern(arm.pattern, scrVar, ctx);
        const subVars = new Map(ctx.vars);
        const subTypes = new Map(ctx.varTypes);
        const bindParams: string[] = [];
        const bindArgs: string[] = [];
        for (const [name, b] of matched.bindings) {
          const vn = pyVar(name);
          subVars.set(name, vn);
          subTypes.set(name, b.type);
          bindParams.push(vn);
          bindArgs.push(b.expr);
        }
        const rhsCode = compilePyExpr(arm.expr, clonePyCtx(ctx, { vars: subVars, varTypes: subTypes }));
        const armBody = bindParams.length > 0 ? `(lambda ${bindParams.join(', ')}: ${rhsCode})(${bindArgs.join(', ')})` : rhsCode;
        chain = matched.cond === 'True' ? armBody : `((${armBody}) if (${matched.cond}) else (${chain}))`;
      }
      return `(lambda ${scrVar}: ${chain})(${compilePyExpr(expr.scrutinee, ctx)})`;
    }
    case 'builtin':
      return compilePyBuiltin(expr.name, expr.args, expr.type, ctx, compilePyExpr, expr);
    case 'call':
      return compilePyCallExpr(expr, ctx);
    case 'ctor_ref': {
      if (expr.ctorKind === 'enum' || expr.ctorKind === 'lattice') {
        const cu = unwrapType(expr.type);
        if ((cu.kind === 'enum' || cu.kind === 'subset' || cu.kind === 'lattice') && cu.intValues !== undefined) {
          const iv = cu.intValues.get(expr.memberOrVariant);
          if (iv !== undefined) return String(iv);
        }
        return JSON.stringify(expr.memberOrVariant);
      }
      return `CanonVariant(kind=${JSON.stringify(expr.memberOrVariant)})`;
    }
    case 'type_ref':
      return pyVar(expr.name);
    case 'unresolved':
      return pyVar(expr.segments[expr.segments.length - 1] ?? '_');
    case 'hole':
      return pyRaiseAbortExpr(expr.question !== undefined ? `Unresolved question hole ?: ${expr.question}` : 'Unresolved question hole ?');
  }
}
