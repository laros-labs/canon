import { needsBoxedOption } from '../../../core/ir/canonical.ts';
import type { IrExpr } from '../../../core/ir/types.ts';
import { unwrapType } from '../../../core/types.ts';
import { compileCallIrExpr, compileCtorRef } from './calls.ts';
import { cloneCompileCtx, compareFnExprForType, hasIdentUsage, nextTmp, type CompileContext } from './context.ts';
import { compileBuiltinCall } from './expr-builtins.ts';
import { resolveTypeNameTS, sanitizeIdent, typeKey, vName } from './names.ts';
import { compilePatternCheck } from './patterns.ts';
import { compileRuntimeRefinementCheck } from './refinements.ts';

/** Compiles a lowered `IrExpr` node into a TypeScript expression string. */
export function compileIrExpr(expr: IrExpr, ctx: CompileContext): string {
  switch (expr.kind) {
    case 'unit':
      return 'undefined';
    case 'bool':
      return expr.value ? 'true' : 'false';
    case 'int':
      return `${expr.value}n`;
    case 'string':
      return JSON.stringify(expr.value);
    case 'none': {
      const u = unwrapType(expr.type);
      if (u.kind === 'option' && needsBoxedOption(u.elem)) {
        return `(canonNone() as ${resolveTypeNameTS(expr.type, ctx)})`;
      }
      return u.kind === 'option' ? `(null as ${resolveTypeNameTS(expr.type, ctx)})` : 'null';
    }
    case 'local':
      return ctx.vars.get(expr.name) ?? vName(expr.name);
    case 'self':
      return ctx.vars.get('self') ?? 'v_self';
    case 'state_field':
      return expr.area === ctx.area.areaName
        ? `${ctx.ctxVar}.state.state.${expr.field}`
        : `${ctx.ctxVar}.state.imported.${expr.area}.state.${expr.field}`;
    case 'unchanged_all': {
      const nextCtx = ctx.nextCtxVar ?? ctx.ctxVar;
      return `statesEqual(${ctx.ctxVar}.state, ${nextCtx}.state)`;
    }
    case 'paren':
      return `(${compileIrExpr(expr.inner, ctx)})`;
    case 'labeled':
      return compileIrExpr(expr.expr, ctx);
    case 'field': {
      const targetCode = compileIrExpr(expr.target, ctx);
      const isForeign = expr.targetArea !== undefined && expr.targetArea !== ctx.area.areaName;
      if (expr.targetKind === 'entity' && expr.targetName !== undefined) {
        return isForeign
          ? `$readImportedEntityField(${ctx.ctxVar}, ${JSON.stringify(expr.targetArea)}, ${JSON.stringify(expr.targetName)}, ${targetCode}).${expr.field}`
          : `${ctx.readEntityFn ?? 'readEntityField'}(${ctx.ctxVar}, ${JSON.stringify(expr.targetName)}, ${targetCode}).${expr.field}`;
      }
      if (expr.targetKind === 'atom' && expr.targetName !== undefined) {
        const prefix = isForeign ? `imported.${expr.targetArea}.` : '';
        return `(${ctx.ctxVar}.state.${prefix}atomFields.${expr.targetName}.get(${targetCode})!).${expr.field}`;
      }
      return `${targetCode}.${expr.field}`;
    }
    case 'record_lit': {
      const props = expr.fields.map((f) => `${f.name}: ${compileIrExpr(f.value, ctx)}`);
      return `{ ${props.join(', ')} }`;
    }
    case 'record_update': {
      const baseCode = compileIrExpr(expr.target, ctx);
      const updates = expr.fields.map((f) => `${f.name}: ${compileIrExpr(f.value, ctx)}`);
      return `{ ...${baseCode}, ${updates.join(', ')} }`;
    }
    case 'set_lit': {
      if (expr.elements.length === 0) {
        const elTs =
          expr.elemType.kind !== 'error' && expr.elemType.kind !== 'never'
            ? resolveTypeNameTS(expr.elemType, ctx)
            : 'never';
        return `([] as readonly (${elTs})[])`;
      }
      const els = expr.elements.map((e) => compileIrExpr(e, ctx)).join(', ');
      return `canonSort([${els}], ${compareFnExprForType(expr.elemType, ctx)})`;
    }
    case 'list_lit': {
      if (expr.elements.length === 0) {
        const elTs =
          expr.elemType.kind !== 'error' && expr.elemType.kind !== 'never'
            ? resolveTypeNameTS(expr.elemType, ctx)
            : 'never';
        return `([] as readonly (${elTs})[])`;
      }
      return `[${expr.elements.map((e) => compileIrExpr(e, ctx)).join(', ')}]`;
    }
    case 'map_of': {
      if (expr.comp !== undefined) {
        const c = expr.comp;
        const itemVar = vName(c.item);
        const subVars = new Map(ctx.vars);
        subVars.set(c.item, itemVar);
        const subTypes = new Map(ctx.varTypes);
        subTypes.set(c.item, c.itemType);
        const subCtx = cloneCompileCtx(ctx, { vars: subVars, varTypes: subTypes });
        const iterCode = compileIrExpr(c.iter, ctx);
        const kCode = compileIrExpr(c.key, subCtx);
        const vCode = compileIrExpr(c.value, subCtx);
        const pairTs = `readonly [${resolveTypeNameTS(expr.keyType, ctx)}, ${resolveTypeNameTS(expr.valType, ctx)}]`;
        const cmp = compareFnExprForType(expr.keyType, ctx);
        if (c.where !== undefined) {
          const wCode = compileIrExpr(c.where, subCtx);
          const voidItem = hasIdentUsage(`${wCode}\n${kCode}\n${vCode}`, itemVar) ? '' : `void ${itemVar}; `;
          return `canonSortEntries((() => { const _out: (${pairTs})[] = []; for (const ${itemVar} of ${iterCode}) { ${voidItem}if (${wCode}) { _out.push([${kCode}, ${vCode}] as const); } } return _out; })(), ${cmp})`;
        }
        const voidItem = hasIdentUsage(`${kCode}\n${vCode}`, itemVar) ? '' : `void ${itemVar}; `;
        return `canonSortEntries(${iterCode}.map((${itemVar}) => { ${voidItem}return [${kCode}, ${vCode}] as const; }), ${cmp})`;
      }
      if (expr.entries.length === 0) {
        return `([] as readonly (readonly [${resolveTypeNameTS(expr.keyType, ctx)}, ${resolveTypeNameTS(expr.valType, ctx)}])[])`;
      }
      const entries = expr.entries
        .map((e) => `[${compileIrExpr(e.key, ctx)}, ${compileIrExpr(e.value, ctx)}] as const`)
        .join(', ');
      return `canonSortEntries([${entries}], ${compareFnExprForType(expr.keyType, ctx)})`;
    }
    case 'tuple_proj':
      return `(${compileIrExpr(expr.target, ctx)})[${expr.index}]`;
    case 'tuple_lit':
      return `([${expr.elements.map((e) => compileIrExpr(e, ctx)).join(', ')}] as const)`;
    case 'set_comp': {
      const itemVar = vName(expr.item);
      const subVars = new Map(ctx.vars);
      subVars.set(expr.item, itemVar);
      const subTypes = new Map(ctx.varTypes);
      subTypes.set(expr.item, expr.itemType);
      const subCtx = cloneCompileCtx(ctx, { vars: subVars, varTypes: subTypes });
      const iterCode = compileIrExpr(expr.iter, ctx);
      const bodyCode = compileIrExpr(expr.expr, subCtx);
      const cmp = compareFnExprForType(expr.expr.type, ctx);
      const resT = resolveTypeNameTS(expr.expr.type, ctx);
      if (expr.where !== undefined) {
        const whereCode = compileIrExpr(expr.where, subCtx);
        return `canonSort((() => { const _out: (${resT})[] = []; for (const ${itemVar} of ${iterCode}) { if (${whereCode}) { _out.push(${bodyCode}); } } return _out; })(), ${cmp})`;
      }
      return `canonSort(${iterCode}.map((${itemVar}) => ${bodyCode}), ${cmp})`;
    }
    case 'closure': {
      const itemVar = vName(expr.item);
      const subVars = new Map(ctx.vars);
      subVars.set(expr.item, itemVar);
      const subTypes = new Map(ctx.varTypes);
      subTypes.set(expr.item, expr.itemType);
      const subCtx = cloneCompileCtx(ctx, { vars: subVars, varTypes: subTypes });
      const rootsRaw = compileIrExpr(expr.roots, ctx);
      const rootsCode = expr.rootsIsSet ? rootsRaw : `[${rootsRaw}]`;
      const stepRaw = compileIrExpr(expr.step, subCtx);
      const itemTs = resolveTypeNameTS(expr.itemType, ctx);
      let stepFn: string;
      if (expr.stepIsSet) {
        stepFn = `(${itemVar}: ${itemTs}) => ${stepRaw}`;
      } else {
        const stVar = nextTmp(ctx, '_st');
        const unwrap = needsBoxedOption(expr.itemType)
          ? `{ const ${stVar} = ${stepRaw}; return ${stVar}.tag === 'some' ? [${stVar}.value] : []; }`
          : `{ const ${stVar} = ${stepRaw}; return ${stVar} !== null ? [${stVar}] : []; }`;
        stepFn = `(${itemVar}: ${itemTs}) => ${unwrap}`;
      }
      const cmp = compareFnExprForType(expr.itemType, ctx);
      return `canonClosure(${rootsCode}, ${stepFn}, ${expr.inclusive}, ${cmp})`;
    }
    case 'terminal': {
      const itemVar = vName(expr.item);
      const subVars = new Map(ctx.vars);
      subVars.set(expr.item, itemVar);
      const subTypes = new Map(ctx.varTypes);
      subTypes.set(expr.item, expr.itemType);
      const subCtx = cloneCompileCtx(ctx, { vars: subVars, varTypes: subTypes });
      const startCode = compileIrExpr(expr.start, ctx);
      const stepCode = compileIrExpr(expr.step, subCtx);
      const itemTs = resolveTypeNameTS(expr.itemType, ctx);
      const voidItem = hasIdentUsage(stepCode, itemVar) ? '' : `void ${itemVar}; `;
      const fnName = needsBoxedOption(expr.itemType) ? 'canonTerminalOpt' : 'canonTerminal';
      return `${fnName}<${itemTs}>(${startCode}, (${itemVar}: ${itemTs}) => { ${voidItem}return ${stepCode}; })`;
    }
    case 'join_over': {
      const itemVar = vName(expr.item);
      const subVars = new Map(ctx.vars);
      subVars.set(expr.item, itemVar);
      const subTypes = new Map(ctx.varTypes);
      subTypes.set(expr.item, expr.itemType);
      const subCtx = cloneCompileCtx(ctx, { vars: subVars, varTypes: subTypes });
      const iterCode = compileIrExpr(expr.iter, ctx);
      const bodyCode = compileIrExpr(expr.body, subCtx);
      const itemTs = resolveTypeNameTS(expr.itemType, ctx);
      const lt = unwrapType(expr.type);
      if (lt.kind !== 'lattice') return bodyCode;
      const tsName = ctx.tsNameByKey.get(typeKey(lt.area, lt.name)) ?? sanitizeIdent(lt.name);
      const voidItem = hasIdentUsage(bodyCode, itemVar) ? '' : `void ${itemVar}; `;
      const step = lt.joinMatrix !== undefined
        ? `MEMBERS_${tsName}[LATTICE_JOIN_${tsName}[ORDINAL_${tsName}[_acc]]![ORDINAL_${tsName}[_v]]!]!`
        : `(ORDINAL_${tsName}[_acc] >= ORDINAL_${tsName}[_v] ? _acc : _v)`;
      return `(((_xs: readonly (${itemTs})[]) => { let _acc: ${tsName} = BOTTOM_${tsName}; for (const ${itemVar} of _xs) { ${voidItem}const _v: ${tsName} = ${bodyCode}; _acc = ${step}; } return _acc; })(${iterCode}))`;
    }
    case 'list_comp': {
      const itemVar = vName(expr.item);
      const subVars = new Map(ctx.vars);
      subVars.set(expr.item, itemVar);
      const subTypes = new Map(ctx.varTypes);
      subTypes.set(expr.item, expr.itemType);
      const subCtx = cloneCompileCtx(ctx, { vars: subVars, varTypes: subTypes });
      const iterCode = compileIrExpr(expr.iter, ctx);
      const bodyCode = compileIrExpr(expr.expr, subCtx);
      const resT = resolveTypeNameTS(expr.expr.type, ctx);
      if (expr.where !== undefined) {
        const whereCode = compileIrExpr(expr.where, subCtx);
        const voidItem = hasIdentUsage(`${whereCode}\n${bodyCode}`, itemVar) ? '' : `void ${itemVar}; `;
        return `(() => { const _out: (${resT})[] = []; for (const ${itemVar} of ${iterCode}) { ${voidItem}if (${whereCode}) { _out.push(${bodyCode}); } } return _out; })()`;
      }
      return `${iterCode}.map((${itemVar}) => ${bodyCode})`;
    }
    case 'quantified': {
      const itemVar = vName(expr.item);
      const subVars = new Map(ctx.vars);
      subVars.set(expr.item, itemVar);
      const subTypes = new Map(ctx.varTypes);
      subTypes.set(expr.item, expr.itemType);
      const subCtx = cloneCompileCtx(ctx, { vars: subVars, varTypes: subTypes });
      const iterCode = compileIrExpr(expr.iter, ctx);
      const bodyCode = compileIrExpr(expr.body, subCtx);
      const fn = expr.quantifier === 'all' ? 'every' : 'some';
      return `${iterCode}.${fn}((${itemVar}) => ${bodyCode})`;
    }
    case 'unary': {
      const inner = compileIrExpr(expr.operand, ctx);
      return expr.op === 'not' ? `(!(${inner}))` : `(-(${inner}))`;
    }
    case 'binary':
      return compileBinaryIrExpr(expr, ctx);
    case 'if': {
      const c = compileIrExpr(expr.cond, ctx);
      const t = compileIrExpr(expr.thenExpr, ctx);
      const e = compileIrExpr(expr.elseExpr, ctx);
      return `((${c}) ? (${t}) : (${e}))`;
    }
    case 'let': {
      const valCode = compileIrExpr(expr.value, ctx);
      const vn = vName(expr.name);
      const rf =
        expr.needsRefinement && expr.declaredType !== undefined
          ? compileRuntimeRefinementCheck(vn, expr.declaredType, `let ${expr.name}`, ctx)
          : null;
      const subVars = new Map(ctx.vars);
      subVars.set(expr.name, vn);
      const subTypes = new Map(ctx.varTypes);
      subTypes.set(expr.name, expr.declaredType ?? expr.value.type);
      const subCtx = cloneCompileCtx(ctx, { vars: subVars, varTypes: subTypes });
      const bodyCode = compileIrExpr(expr.body, subCtx);
      const rfStmt = rf !== null ? ` ${rf}` : '';
      const typeAnn = rf !== null && expr.declaredType !== undefined ? `: ${resolveTypeNameTS(expr.declaredType, ctx)}` : '';
      const voidUnused = hasIdentUsage(`${rfStmt}\n${bodyCode}`, vn) ? '' : ` void ${vn};`;
      return `(() => { const ${vn}${typeAnn} = ${valCode};${rfStmt}${voidUnused} return ${bodyCode}; })()`;
    }
    case 'match': {
      const scrVar = nextTmp(ctx, '_m');
      const scrCode = compileIrExpr(expr.scrutinee, ctx);
      const branches: string[] = [];
      for (const arm of expr.arms) {
        const matched = compilePatternCheck(arm.pattern, scrVar, ctx);
        const subVars = new Map(ctx.vars);
        const subTypes = new Map(ctx.varTypes);
        const pendingLets: { readonly vn: string; readonly expr: string }[] = [];
        for (const b of matched.bindings) {
          const vn = vName(b.name);
          subVars.set(b.name, vn);
          subTypes.set(b.name, b.type);
          pendingLets.push({ vn, expr: b.expr });
        }
        const subCtx = cloneCompileCtx(ctx, { vars: subVars, varTypes: subTypes });
        const rhsCode = compileIrExpr(arm.expr, subCtx);
        const lets = pendingLets
          .filter((l) => hasIdentUsage(rhsCode, l.vn))
          .map((l) => `const ${l.vn} = ${l.expr};`);
        branches.push(`if (${matched.cond}) { ${lets.join(' ')} return ${rhsCode}; }`);
      }
      branches.push(`throw new Error('Non-exhaustive match in oracle');`);
      const branchesCode = branches.join(' ');
      if (!hasIdentUsage(branchesCode, scrVar)) {
        return `(() => { void (${scrCode}); ${branchesCode} })()`;
      }
      return `((${scrVar}: ${resolveTypeNameTS(expr.scrutinee.type, ctx)}) => { ${branchesCode} })(${scrCode})`;
    }
    case 'builtin':
      return compileBuiltinCall(expr.name, expr.args, expr.type, ctx, compileIrExpr);
    case 'call':
      return compileCallIrExpr(expr, ctx, compileIrExpr, (name, args, resT, c) =>
        compileBuiltinCall(name, args, resT, c, compileIrExpr),
      );
    case 'ctor_ref':
      return compileCtorRef(expr);
    case 'type_ref':
      return vName(expr.name);
    case 'unresolved':
      return vName(expr.segments[expr.segments.length - 1] ?? '_');
    case 'hole':
      return `(() => { throw new Error('Unresolved question hole ?'); })()`;
  }
}

function compileBinaryIrExpr(
  expr: Extract<IrExpr, { kind: 'binary' }>,
  ctx: CompileContext,
): string {
  switch (expr.op) {
    case 'and':
      return `((${compileIrExpr(expr.left, ctx)}) && (${compileIrExpr(expr.right, ctx)}))`;
    case 'or':
      return `((${compileIrExpr(expr.left, ctx)}) || (${compileIrExpr(expr.right, ctx)}))`;
    case 'implies':
      return `(!(${compileIrExpr(expr.left, ctx)}) || (${compileIrExpr(expr.right, ctx)}))`;
    case '==':
    case '!=': {
      const l = compileIrExpr(expr.left, ctx);
      const r = compileIrExpr(expr.right, ctx);
      return expr.op === '==' ? `canonEq(${l}, ${r})` : `(!canonEq(${l}, ${r}))`;
    }
    case '<':
    case '<=':
    case '>':
    case '>=': {
      const lt = unwrapType(expr.leftType);
      const rt = unwrapType(expr.rightType);
      const t = lt.kind !== 'error' && lt.kind !== 'never' ? lt : rt;
      const l = compileIrExpr(expr.left, ctx);
      const r = compileIrExpr(expr.right, ctx);
      if (t.kind === 'set') {
        const helper =
          expr.op === '<=' ? 'setSubset' : expr.op === '<' ? 'setStrictSubset' : expr.op === '>=' ? 'setSuperset' : 'setStrictSuperset';
        return `${helper}(${l}, ${r})`;
      }
      if (t.kind === 'lattice') {
        const tsName = ctx.tsNameByKey.get(typeKey(t.area, t.name)) ?? sanitizeIdent(t.name);
        if (t.leqMatrix !== undefined) {
          if (expr.op === '<=') return `LATTICE_LEQ_${tsName}[ORDINAL_${tsName}[${l}]]![ORDINAL_${tsName}[${r}]]!`;
          if (expr.op === '>=') return `LATTICE_LEQ_${tsName}[ORDINAL_${tsName}[${r}]]![ORDINAL_${tsName}[${l}]]!`;
          const pair = expr.op === '<' ? `[${l}, ${r}]` : `[${r}, ${l}]`;
          return `(((_p: readonly [${tsName}, ${tsName}]) => _p[0] !== _p[1] && LATTICE_LEQ_${tsName}[ORDINAL_${tsName}[_p[0]]]![ORDINAL_${tsName}[_p[1]]]!)(${pair}))`;
        }
        return `(ORDINAL_${tsName}[${l}] ${expr.op} ORDINAL_${tsName}[${r}])`;
      }
      return `((${l}) ${expr.op} (${r}))`;
    }
    case '+':
    case '-':
    case '*':
      return `((${compileIrExpr(expr.left, ctx)}) ${expr.op} (${compileIrExpr(expr.right, ctx)}))`;
    case 'div':
      return `divInt(${compileIrExpr(expr.left, ctx)}, ${compileIrExpr(expr.right, ctx)})`;
    case 'mod':
      return `modInt(${compileIrExpr(expr.left, ctx)}, ${compileIrExpr(expr.right, ctx)})`;
    case 'in':
    case 'not in': {
      const rt = unwrapType(expr.rightType);
      if (expr.right.kind === 'type_ref' && (rt.kind === 'subset' || rt.kind === 'enum')) {
        const tsName = ctx.tsNameByKey.get(typeKey(rt.area, rt.name)) ?? sanitizeIdent(rt.name);
        const l = compileIrExpr(expr.left, ctx);
        return expr.op === 'in' ? `is_${tsName}(${l})` : `!is_${tsName}(${l})`;
      }
      const l = compileIrExpr(expr.left, ctx);
      const r = compileIrExpr(expr.right, ctx);
      const check =
        rt.kind === 'map'
          ? `${r}.some(([ek]) => canonEq(ek, ${l}))`
          : `${r}.some((el) => canonEq(el, ${l}))`;
      return expr.op === 'in' ? check : `(!(${check}))`;
    }
    case 'union':
    case 'inter':
    case 'diff': {
      const setT = unwrapType(expr.type);
      const elemT = setT.kind === 'set' ? setT.elem : ({ kind: 'never' } as const);
      const l = compileIrExpr(expr.left, ctx);
      const r = compileIrExpr(expr.right, ctx);
      const cmp = compareFnExprForType(elemT, ctx);
      const helper = expr.op === 'union' ? 'setUnion' : expr.op === 'inter' ? 'setInter' : 'setDiff';
      return `${helper}(${l}, ${r}, ${cmp})`;
    }
    case '..':
      return `([] as readonly bigint[])`;
  }
}
