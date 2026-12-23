import { needsBoxedOption } from '../../../core/ir/canonical.ts';
import type { IrExpr } from '../../../core/ir/types.ts';
import { unwrapType } from '../../../core/types.ts';
import { compileCallIrExpr, compileCtorRef } from './calls.ts';
import { cloneCompileCtx, compareFnExprForType, hasIdentUsage, nextTmp, type CompileContext } from './context.ts';
import { compileBinaryIrExpr, PREC_LOWEST, PREC_OR, PREC_POSTFIX, PREC_TERNARY, PREC_UNARY, wrapPrec } from './expr-binary.ts';
import { compileBuiltinCall } from './expr-builtins.ts';
import { compileMatchStatements } from './expr-match.ts';
import { compileCombinatorExpr, compileDecimalLiteralExpr, isDecimalSemType } from './expr-v09.ts';
import { resolveTypeNameTS, sanitizeIdent, typeKey, vName } from './names.ts';
import { compileRuntimeRefinementCheck } from './refinements.ts';

/** Compiles a lowered `IrExpr` node into a TypeScript expression string. */
export function compileIrExpr(expr: IrExpr, ctx: CompileContext, parentPrec = PREC_LOWEST): string {
  switch (expr.kind) {
    case 'unit':
      return 'undefined';
    case 'bool':
      return expr.value ? 'true' : 'false';
    case 'int':
      return `${expr.value}n`;
    case 'decimal':
      return compileDecimalLiteralExpr(expr, ctx);
    case 'combinator':
      return compileCombinatorExpr(expr, ctx, compileIrExpr);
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
      return compileIrExpr(expr.inner, ctx, parentPrec);
    case 'labeled':
      return compileIrExpr(expr.expr, ctx, parentPrec);
    case 'field': {
      const isForeign = expr.targetArea !== undefined && expr.targetArea !== ctx.area.areaName;
      if (expr.targetKind === 'entity' && expr.targetName !== undefined) {
        const targetCode = compileIrExpr(expr.target, ctx, PREC_LOWEST);
        return isForeign
          ? `$readImportedEntityField(${ctx.ctxVar}, ${JSON.stringify(expr.targetArea)}, ${JSON.stringify(expr.targetName)}, ${targetCode}).${expr.field}`
          : `${ctx.readEntityFn ?? 'readEntityField'}(${ctx.ctxVar}, ${JSON.stringify(expr.targetName)}, ${targetCode}).${expr.field}`;
      }
      if (expr.targetKind === 'atom' && expr.targetName !== undefined) {
        const targetCode = compileIrExpr(expr.target, ctx, PREC_LOWEST);
        const prefix = isForeign ? `imported.${expr.targetArea}.` : '';
        return `(${ctx.ctxVar}.state.${prefix}atomFields.${expr.targetName}.get(${targetCode})!).${expr.field}`;
      }
      return `${compileIrExpr(expr.target, ctx, PREC_POSTFIX)}.${expr.field}`;
    }
    case 'record_lit': {
      const props = expr.fields.map(f => `${f.name}: ${compileIrExpr(f.value, ctx)}`);
      const lit = `{ ${props.join(', ')} }`;
      const ru = unwrapType(expr.type);
      if (ru.kind === 'record' && ru.where !== undefined && ru.name !== undefined) {
        const tsName = ctx.tsNameByKey.get(typeKey(ru.area ?? ctx.area.areaName, ru.name)) ?? sanitizeIdent(ru.name);
        return `((_rec: ${tsName}): ${tsName} => { checkRefinement(wf_${tsName}(_rec), ${JSON.stringify(`Record invariant failed for ${ru.name}`)}); return _rec; })(${lit})`;
      }
      return lit;
    }
    case 'record_update': {
      const baseCode = compileIrExpr(expr.target, ctx);
      const updates = expr.fields.map(f => `${f.name}: ${compileIrExpr(f.value, ctx)}`);
      const upd = `{ ...${baseCode}, ${updates.join(', ')} }`;
      const ru = unwrapType(expr.type);
      if (ru.kind === 'record' && ru.where !== undefined && ru.name !== undefined) {
        const tsName = ctx.tsNameByKey.get(typeKey(ru.area ?? ctx.area.areaName, ru.name)) ?? sanitizeIdent(ru.name);
        return `((_rec: ${tsName}): ${tsName} => { checkRefinement(wf_${tsName}(_rec), ${JSON.stringify(`Record invariant failed for ${ru.name}`)}); return _rec; })(${upd})`;
      }
      return upd;
    }
    case 'set_lit': {
      if (expr.elements.length === 0) {
        const elTs = expr.elemType.kind !== 'error' && expr.elemType.kind !== 'never' ? resolveTypeNameTS(expr.elemType, ctx) : 'never';
        return `([] as readonly (${elTs})[])`;
      }
      const els = expr.elements.map(e => compileIrExpr(e, ctx)).join(', ');
      return `canonSort([${els}], ${compareFnExprForType(expr.elemType, ctx)})`;
    }
    case 'list_lit': {
      if (expr.elements.length === 0) {
        const elTs = expr.elemType.kind !== 'error' && expr.elemType.kind !== 'never' ? resolveTypeNameTS(expr.elemType, ctx) : 'never';
        return `([] as readonly (${elTs})[])`;
      }
      return `[${expr.elements.map(e => compileIrExpr(e, ctx)).join(', ')}]`;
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
        const iterCode = compileIrExpr(c.iter, ctx, c.where !== undefined ? PREC_LOWEST : PREC_POSTFIX);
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
      const entries = expr.entries.map(e => `[${compileIrExpr(e.key, ctx)}, ${compileIrExpr(e.value, ctx)}] as const`).join(', ');
      return `canonSortEntries([${entries}], ${compareFnExprForType(expr.keyType, ctx)})`;
    }
    case 'tuple_proj':
      return `${compileIrExpr(expr.target, ctx, PREC_POSTFIX)}[${expr.index}]`;
    case 'tuple_lit':
      return `([${expr.elements.map(e => compileIrExpr(e, ctx, PREC_LOWEST)).join(', ')}] as const)`;
    case 'set_comp': {
      const itemVar = vName(expr.item);
      const subVars = new Map(ctx.vars);
      subVars.set(expr.item, itemVar);
      const subTypes = new Map(ctx.varTypes);
      subTypes.set(expr.item, expr.itemType);
      const subCtx = cloneCompileCtx(ctx, { vars: subVars, varTypes: subTypes });
      const iterCode = compileIrExpr(expr.iter, ctx, expr.where !== undefined ? PREC_LOWEST : PREC_POSTFIX);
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
      const iterCode = compileIrExpr(expr.iter, ctx, PREC_POSTFIX);
      const bodyCode = compileIrExpr(expr.body, subCtx);
      const itemTs = resolveTypeNameTS(expr.itemType, ctx);
      const lt = unwrapType(expr.type);
      if (lt.kind !== 'lattice') return bodyCode;
      const tsName = ctx.tsNameByKey.get(typeKey(lt.area, lt.name)) ?? sanitizeIdent(lt.name);
      const voidItem = hasIdentUsage(bodyCode, itemVar) ? '' : `void ${itemVar}; `;
      const step =
        lt.joinMatrix !== undefined
          ? `MEMBERS_${tsName}[LATTICE_JOIN_${tsName}[ORDINAL_${tsName}[_acc]]![ORDINAL_${tsName}[_v]]!]!`
          : `(ORDINAL_${tsName}[_acc] >= ORDINAL_${tsName}[_v] ? _acc : _v)`;
      return `((_xs: readonly (${itemTs})[]) => { let _acc: ${tsName} = BOTTOM_${tsName}; for (const ${itemVar} of _xs) { ${voidItem}const _v: ${tsName} = ${bodyCode}; _acc = ${step}; } return _acc; })(${iterCode})`;
    }
    case 'list_comp': {
      const itemVar = vName(expr.item);
      const subVars = new Map(ctx.vars);
      subVars.set(expr.item, itemVar);
      const subTypes = new Map(ctx.varTypes);
      subTypes.set(expr.item, expr.itemType);
      const subCtx = cloneCompileCtx(ctx, { vars: subVars, varTypes: subTypes });
      const iterCode = compileIrExpr(expr.iter, ctx, expr.where !== undefined ? PREC_LOWEST : PREC_POSTFIX);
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
      const iterCode = compileIrExpr(expr.iter, ctx, PREC_POSTFIX);
      const bodyCode = compileIrExpr(expr.body, subCtx);
      const fn = expr.quantifier === 'all' ? 'every' : 'some';
      return `${iterCode}.${fn}((${itemVar}) => ${bodyCode})`;
    }
    case 'unary': {
      if (expr.op === 'not') {
        return wrapPrec(`!${compileIrExpr(expr.operand, ctx, PREC_UNARY)}`, PREC_UNARY, parentPrec);
      }
      if (isDecimalSemType(expr.operand.type)) {
        return `negCanonDecimal(${compileIrExpr(expr.operand, ctx, PREC_LOWEST)})`;
      }
      return wrapPrec(`-${compileIrExpr(expr.operand, ctx, PREC_POSTFIX)}`, PREC_UNARY, parentPrec);
    }
    case 'binary':
      return compileBinaryIrExpr(expr, ctx, compileIrExpr, parentPrec);
    case 'if': {
      const c = compileIrExpr(expr.cond, ctx, PREC_OR);
      const t = compileIrExpr(expr.thenExpr, ctx, PREC_LOWEST);
      const e = compileIrExpr(expr.elseExpr, ctx, PREC_TERNARY);
      return wrapPrec(`${c} ? ${t} : ${e}`, PREC_TERNARY, parentPrec);
    }
    case 'let': {
      const valCode = compileIrExpr(expr.value, ctx, PREC_LOWEST);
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
      const bodyCode = compileIrExpr(expr.body, subCtx, PREC_LOWEST);
      const rfStmt = rf !== null ? ` ${rf}` : '';
      const typeAnn = rf !== null && expr.declaredType !== undefined ? `: ${resolveTypeNameTS(expr.declaredType, ctx)}` : '';
      const voidUnused = hasIdentUsage(`${rfStmt}\n${bodyCode}`, vn) ? '' : ` void ${vn};`;
      return `(() => { const ${vn}${typeAnn} = ${valCode};${rfStmt}${voidUnused} return ${bodyCode}; })()`;
    }
    case 'match': {
      const stmts = compileMatchStatements(
        expr,
        ctx,
        compileIrExpr,
        '',
        (rhs, armCtx) => `return ${compileIrExpr(rhs, armCtx, PREC_LOWEST)};`,
      );
      return `(() => { ${stmts.join(' ')} })()`;
    }
    case 'builtin':
      return compileBuiltinCall(expr.name, expr.args, expr.type, ctx, compileIrExpr, parentPrec);
    case 'call':
      return compileCallIrExpr(
        expr,
        ctx,
        compileIrExpr,
        (name, args, resT, c, p) => compileBuiltinCall(name, args, resT, c, compileIrExpr, p),
        parentPrec,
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
