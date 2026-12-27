/**
 * Core `IrExpr` -> Rust Edition 2024 expression emitter.
 */

import { callableKey, typeKey } from '../../../core/ir/name-tables.ts';
import type { IrExpr } from '../../../core/ir/types.ts';
import { unwrapType } from '../../../core/types.ts';
import { escapeRustIdent, nextTmp, rsLookupVariantName, rsPascalName, rsSnakeName, rsStrLit, useRuntime, type RsCompileContext } from './context.ts';
import { emitRustBuiltinCall } from './expr-builtins.ts';
import { emitRustCollectionExpr, emitRustExtendedBuiltin, emitRustFieldAccess } from './expr-collections.ts';
import { emitRustV09Expr } from './expr-v09.ts';
import { compileRustPat } from './patterns.ts';
import { anonRecordStructName } from './types-anon.ts';

/** Emits a Rust expression for a Core `IrExpr`. */
export function emitRustExpr(expr: IrExpr, ctx: RsCompileContext): string {
  const v09 = emitRustV09Expr(expr, emitRustExpr, ctx);
  if (v09 !== undefined) return v09;
  const coll = emitRustCollectionExpr(expr, emitRustExpr, ctx);
  if (coll !== undefined) return coll;

  switch (expr.kind) {
    case 'bool':
      return expr.value ? 'true' : 'false';
    case 'int':
      return `${expr.value.toString()}${ctx.intType}`;
    case 'string':
      return `${rsStrLit(expr.value)}.to_string()`;
    case 'none':
      return 'None';
    case 'unit':
      return '()';
    case 'local': {
      const bound = ctx.vars.get(expr.name);
      return bound ? bound : escapeRustIdent(expr.name);
    }
    case 'self':
      return 'self_';
    case 'state_field':
      return `${ctx.stateVar ?? '_state'}.${rsSnakeName(expr.field)}`;
    case 'paren':
      return `(${emitRustExpr(expr.inner, ctx)})`;
    case 'labeled':
      return emitRustExpr(expr.expr, ctx);
    case 'ctor_ref': {
      const ty = unwrapType(expr.type);
      const area = ty.kind === 'subset' ? ty.parentEnum.area : ty.kind === 'enum' || ty.kind === 'lattice' || ty.kind === 'union' ? ty.area : ctx.areaName;
      const tName =
        ty.kind === 'subset'
          ? ty.parentEnum.name
          : expr.typeName || (ty.kind === 'enum' || ty.kind === 'lattice' || ty.kind === 'union' ? ty.name : '');
      const rsEnum = ctx.rsNameByKey.get(typeKey(area, tName)) ?? rsPascalName(tName);
      return `${rsEnum}::${rsLookupVariantName(ctx, area, tName, expr.memberOrVariant)}`;
    }
    case 'tuple_lit': {
      if (expr.elements.length === 0) return '()';
      const els = expr.elements.map(e => {
        const val = emitRustExpr(e, ctx);
        return e.kind === 'local' ? `${val}.clone()` : val;
      });
      return expr.elements.length === 1 ? `(${els[0]},)` : `(${els.join(', ')})`;
    }
    case 'list_lit':
      return `vec![${expr.elements.map(e => { const val = emitRustExpr(e, ctx); return e.kind === 'local' ? `${val}.clone()` : val; }).join(', ')}]`;
    case 'set_lit': {
      if (expr.elements.length === 0) return 'BTreeSet::new()';
      const tmp = nextTmp(ctx, '_set');
      const ins = expr.elements.map(e => { const val = emitRustExpr(e, ctx); return `${tmp}.insert(${e.kind === 'local' ? `${val}.clone()` : val});`; }).join(' ');
      return `{ let mut ${tmp} = BTreeSet::new(); ${ins} ${tmp} }`;
    }
    case 'map_of': {
      if (expr.entries.length === 0) return 'BTreeMap::new()';
      const pairs = expr.entries.map(en => {
        const k = emitRustExpr(en.key, ctx);
        const v = emitRustExpr(en.value, ctx);
        return `(${en.key.kind === 'local' ? `${k}.clone()` : k}, ${en.value.kind === 'local' ? `${v}.clone()` : v})`;
      });
      return `BTreeMap::from([${pairs.join(', ')}])`;
    }
    case 'field':
      return emitRustFieldAccess(expr.target, expr.field, emitRustExpr, ctx);
    case 'tuple_proj':
      return `${emitRustExpr(expr.target, ctx)}.${expr.index}`;
    case 'record_lit': {
      const ty = unwrapType(expr.type);
      const area = ty.kind === 'record' ? ty.area ?? ctx.areaName : ctx.areaName;
      const tName = expr.typeName ?? (ty.kind === 'record' ? ty.name ?? '' : '');
      const rsRec =
        ty.kind === 'record' && (!ty.name || !ty.area)
          ? anonRecordStructName(ty, ctx)
          : (ctx.rsNameByKey.get(typeKey(area, tName)) ?? rsPascalName(tName));
      const fields = expr.fields.map(f => {
        const val = emitRustExpr(f.value, ctx);
        return `${rsSnakeName(f.name)}: ${f.value.kind === 'local' ? `${val}.clone()` : val}`;
      });
      return `${rsRec} { ${fields.join(', ')} }`;
    }
    case 'record_update': {
      const rawBase = emitRustExpr(expr.target, ctx);
      const base = expr.target.kind === 'local' ? `${rawBase}.clone()` : rawBase;
      const fields = expr.fields.map(f => {
        const val = emitRustExpr(f.value, ctx);
        return `${rsSnakeName(f.name)}: ${f.value.kind === 'local' ? `${val}.clone()` : val}`;
      });
      const ty = unwrapType(expr.type);
      const area = ty.kind === 'record' ? ty.area ?? ctx.areaName : ctx.areaName;
      const tName = ty.kind === 'record' ? ty.name ?? '' : '';
      const rsRec =
        ty.kind === 'record' && (!ty.name || !ty.area)
          ? anonRecordStructName(ty, ctx)
          : (ctx.rsNameByKey.get(typeKey(area, tName)) ?? rsPascalName(tName));
      return `${rsRec} { ${fields.join(', ')}, ..${base} }`;
    }
    case 'unary': {
      const val = emitRustExpr(expr.operand, ctx);
      if (expr.op === '-' && unwrapType(expr.type).kind === 'decimal') {
        useRuntime(ctx, 'CanonDecimal');
        return `{ let _d = ${val}; CanonDecimal::new(-_d.mantissa, _d.scale).unwrap() }`;
      }
      return expr.op === 'not' ? `(!(${val}))` : `(-(${val}))`;
    }
    case 'binary': {
      const l = emitRustExpr(expr.left, ctx);
      const r = emitRustExpr(expr.right, ctx);
      const resU = unwrapType(expr.type);
      if (resU.kind === 'decimal') {
        if (expr.op === '+') {
          useRuntime(ctx, 'CanonDecimal');
          return `(${l}).add_dec(${r}, ${resU.precision}u8, ${resU.scale}u8).unwrap()`;
        }
        if (expr.op === '-') {
          useRuntime(ctx, 'CanonDecimal');
          return `(${l}).sub_dec(${r}, ${resU.precision}u8, ${resU.scale}u8).unwrap()`;
        }
        if (expr.op === '*') {
          useRuntime(ctx, 'CanonDecimal', 'CanonRoundingMode');
          return `(${l}).mul_dec(${r}, ${resU.precision}u8, ${resU.scale}u8, CanonRoundingMode::HalfEven).unwrap()`;
        }
      }
      switch (expr.op) {
        case '+':
        case '-':
        case '*':
        case '==':
        case '!=':
        case '<':
        case '<=':
        case '>':
        case '>=':
          return `(${l} ${expr.op} ${r})`;
        case 'and':
          return `(${l} && ${r})`;
        case 'or':
          return `(${l} || ${r})`;
        case 'implies':
          return `(!(${l}) || (${r}))`;
        case 'div':
          return `(${l} / ${r})`;
        case 'mod':
          return `(${l} % ${r})`;
        case 'in':
        case 'not in': {
          const rt = unwrapType(expr.right.type);
          if (expr.right.kind === 'type_ref' && rt.kind === 'subset') {
            const pEnum = ctx.rsNameByKey.get(typeKey(rt.parentEnum.area, rt.parentEnum.name)) ?? rsPascalName(rt.parentEnum.name);
            const alts = rt.members.map(m => `${pEnum}::${rsLookupVariantName(ctx, rt.parentEnum.area, rt.parentEnum.name, m)}`).join(' | ');
            const pred = alts.length > 0 ? `matches!(${l}, ${alts})` : 'false';
            return expr.op === 'in' ? pred : `(!${pred})`;
          }
          if (rt.kind === 'map') {
            return expr.op === 'in' ? `${r}.contains_key(&${l})` : `(!${r}.contains_key(&${l}))`;
          }
          return expr.op === 'in' ? `${r}.contains(&${l})` : `(!${r}.contains(&${l}))`;
        }
        case 'union':
          return `${l}.union(&${r}).cloned().collect::<BTreeSet<_>>()`;
        case 'inter':
          return `${l}.intersection(&${r}).cloned().collect::<BTreeSet<_>>()`;
        case 'diff':
          return `${l}.difference(&${r}).cloned().collect::<BTreeSet<_>>()`;
        default:
          return `(${l} == ${r})`;
      }
    }
    case 'if':
      return `if ${emitRustExpr(expr.cond, ctx)} { ${emitRustExpr(expr.thenExpr, ctx)} } else { ${emitRustExpr(expr.elseExpr, ctx)} }`;
    case 'let': {
      const name = escapeRustIdent(expr.name);
      const rawVal = emitRustExpr(expr.value, ctx);
      const val = expr.value.kind === 'local' ? `${rawVal}.clone()` : rawVal;
      const prev = ctx.vars.get(expr.name);
      ctx.vars.set(expr.name, name);
      const body = emitRustExpr(expr.body, ctx);
      if (prev === undefined) ctx.vars.delete(expr.name);
      else ctx.vars.set(expr.name, prev);
      return `{ let ${name} = ${val}; ${body} }`;
    }
    case 'match': {
      const scrut = emitRustExpr(expr.scrutinee, ctx);
      const arms = expr.arms.map(arm => {
        const compiled = compileRustPat(arm.pattern, ctx);
        const saved = new Map<string, string | undefined>();
        for (const b of compiled.bindings) {
          saved.set(b, ctx.vars.get(b));
          ctx.vars.set(b, b);
        }
        const body = emitRustExpr(arm.expr, ctx);
        for (const [b, prev] of saved) {
          if (prev === undefined) ctx.vars.delete(b);
          else ctx.vars.set(b, prev);
        }
        const unboxStmts = (compiled.unboxBindings ?? []).map(u => `let ${u.name} = (*${u.tmp}).clone();`).join(' ');
        const guard = compiled.guard ? ` if ${compiled.guard}` : '';
        return `${compiled.pattern}${guard} => { ${unboxStmts} ${body} },`;
      });
      return `match ${scrut} { ${arms.join(' ')} }`;
    }
    case 'builtin': {
      const b = emitRustBuiltinCall(expr.name, expr.args, emitRustExpr, ctx, expr.type) ?? emitRustExtendedBuiltin(expr.name, expr.args, emitRustExpr, ctx);
      if (b !== undefined) return b;
      useRuntime(ctx, 'WireValue');
      return 'WireValue::Null';
    }
    case 'call': {
      const target = expr.target;
      if (target.kind === 'builtin') {
        const b = emitRustBuiltinCall(target.name, expr.args, emitRustExpr, ctx, expr.type) ?? emitRustExtendedBuiltin(target.name, expr.args, emitRustExpr, ctx);
        if (b !== undefined) return b;
      }
      if (target.kind === 'union_variant') {
        const uArea = target.area ?? ctx.areaName;
        const uName = target.typeName ?? '';
        const rsUnion = ctx.rsNameByKey.get(typeKey(uArea, uName)) ?? rsPascalName(uName);
        const rv = rsLookupVariantName(ctx, uArea, uName, target.name);
        if (expr.args.length === 0) return `${rsUnion}::${rv}`;
        const args = expr.args.map(a => emitRustExpr(a, ctx));
        const resTy = unwrapType(expr.type);
        if (resTy.kind === 'union') {
          const named = resTy.namedVariants?.get(target.name);
          if (named !== undefined && named.length > 0) {
            return `${rsUnion}::${rv} { ${named.map((f, i) => `${rsSnakeName(f.name)}: ${args[i]!}`).join(', ')} }`;
          }
        }
        return `${rsUnion}::${rv}(${args.join(', ')})`;
      }
      const tArea = target.area ?? ctx.areaName;
      const rawTName = target.name.startsWith('project_') ? target.name.slice('project_'.length) : target.name;
      const tAreaEnv = ctx.program.areas.get(tArea);
      const isViewCall =
        tAreaEnv?.views?.has(rawTName) === true ||
        tAreaEnv?.types.get(rawTName)?.decl.kind === 'ViewDecl' ||
        tAreaEnv?.views?.has(target.name) === true ||
        tAreaEnv?.types.get(target.name)?.decl.kind === 'ViewDecl';
      if (isViewCall) {
        const viewName =
          tAreaEnv?.views?.has(target.name) === true || tAreaEnv?.types.get(target.name)?.decl.kind === 'ViewDecl'
            ? target.name
            : rawTName;
        const vArgs = expr.args.map((a, idx) => {
          const val = emitRustExpr(a, ctx);
          if (idx === 0) {
            const au = unwrapType(a.type);
            if (au.kind === 'entity') {
              const rowMapParam = ctx.viewEntityRowTables?.get(typeKey(au.area, au.name));
              if (rowMapParam !== undefined) {
                return `${rowMapParam}.get(&(${val})).expect(${rsStrLit(`live entity ${au.name}`)})`;
              }
            }
            return `&(${val})`;
          }
          return a.kind === 'local' ? `${val}.clone()` : val;
        });
        return `project_${rsSnakeName(viewName)}(${vArgs.join(', ')})`;
      }
      const key = callableKey(tArea, target.name);
      const fnName = ctx.ruleFnByKey.get(key) ?? rsSnakeName(target.name);
      const args = expr.args.map(a => {
        const val = emitRustExpr(a, ctx);
        return a.kind === 'local' ? `${val}.clone()` : val;
      });
      if (target.isStateReader) {
        const sv = ctx.stateVar ?? '_state';
        args.unshift(ctx.stateIsRef === false ? `&${sv}` : sv);
      }
      return `${fnName}(${args.join(', ')})`;
    }
    default: {
      useRuntime(ctx, 'WireValue');
      return 'WireValue::Null';
    }
  }
}
