/**
 * Core `IrExpr` -> Rust Edition 2024 expression emitter.
 */

import { callableKey, typeKey } from '../../../core/ir/name-tables.ts';
import type { IrExpr } from '../../../core/ir/types.ts';
import { unwrapType } from '../../../core/types.ts';
import { escapeRustIdent, rsLookupVariantName, rsPascalName, rsSnakeName, rsStrLit, useRuntime, type RsCompileContext } from './context.ts';
import { emitRustBuiltinCall } from './expr-builtins.ts';
import { emitRustCollectionExpr, emitRustExtendedBuiltin, emitRustFieldAccess } from './expr-collections.ts';
import {
  emitBorrowedArgForMode,
  emitEmptyMapExpr,
  emitOwnedRustExpr,
  emitRefRustExpr,
  emitRustMatchExpr,
  getBorrowedParamMode,
  isConcreteRsType,
  isSimpleReceiver,
  isUnconstrainedEmptyCollection,
  isUnconstrainedEmptyOption,
  isUnconstrainedMapEmpty,
  stripOuterParens,
  unwrapParensLabels,
  wrapReceiver,
} from './expr-ownership.ts';
import { emitRustV09Expr } from './expr-v09.ts';
import { anonRecordStructName } from './types-anon.ts';
import { rsType } from './types-state.ts';

function wrapBlockOperand(code: string): string {
  const s = stripOuterParens(code);
  return s.startsWith('match ') || s.startsWith('if ') || s.startsWith('{') ? `(${s})` : s;
}

function needsUnaryParens(code: string): boolean {
  const s = stripOuterParens(code);
  if (isSimpleReceiver(s)) return false;
  if (/^[A-Za-z_][A-Za-z0-9_:]*\([^)]*\)$/.test(s)) return false;
  if (/^!/.test(s) && !needsUnaryParens(s.slice(1))) return false;
  if (s.startsWith('(') && s.endsWith(')') && !s.includes(' ')) return false;
  // Also allow simple method calls like `s.is_empty()`, `m.contains_key(&k)`
  if (/^(?:r#)?[A-Za-z_][A-Za-z0-9_]*(?:\.(?:[A-Za-z_][A-Za-z0-9_]*(?:\([^()]*\))?|[0-9]+))+$/.test(s)) return false;
  return true;
}

function formatIntLit(value: bigint | number, intType: 'i64' | 'i128'): string {
  const s = value.toString();
  if (intType === 'i128') return `${s}i128`;
  const bi = BigInt(value);
  if (bi < -2147483648n || bi > 2147483647n) return `${s}i64`;
  return s;
}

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
      return formatIntLit(expr.value, ctx.intType);
    case 'string':
      return `${rsStrLit(expr.value)}.to_string()`;
    case 'none': {
      const u = unwrapType(expr.type);
      if (u.kind === 'option' && isConcreteRsType(u.elem)) {
        return `Option::<${rsType(u.elem, ctx)}>::None`;
      }
      return 'None';
    }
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
    case 'paren': {
      const inner = emitRustExpr(expr.inner, ctx);
      const unwrapped = unwrapParensLabels(expr.inner);
      if (
        unwrapped.kind === 'bool' ||
        unwrapped.kind === 'int' ||
        unwrapped.kind === 'string' ||
        unwrapped.kind === 'local' ||
        unwrapped.kind === 'self' ||
        unwrapped.kind === 'state_field' ||
        unwrapped.kind === 'ctor_ref' ||
        unwrapped.kind === 'call' ||
        unwrapped.kind === 'builtin' ||
        unwrapped.kind === 'field' ||
        unwrapped.kind === 'tuple_proj' ||
        unwrapped.kind === 'list_lit' ||
        unwrapped.kind === 'set_lit' ||
        unwrapped.kind === 'map_of' ||
        unwrapped.kind === 'record_lit' ||
        unwrapped.kind === 'combinator' ||
        unwrapped.kind === 'decimal' ||
        unwrapped.kind === 'none' ||
        isSimpleReceiver(inner)
      ) {
        return inner;
      }
      return `(${stripOuterParens(inner)})`;
    }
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
      const els = expr.elements.map(e => stripOuterParens(emitOwnedRustExpr(e, emitRustExpr, ctx)));
      return expr.elements.length === 1 ? `(${els[0]},)` : `(${els.join(', ')})`;
    }
    case 'list_lit': {
      if (expr.elements.length === 0) {
        const u = unwrapType(expr.type);
        if (u.kind === 'list' && isConcreteRsType(u.elem)) {
          return `Vec::<${rsType(u.elem, ctx)}>::new()`;
        }
        return 'Vec::new()';
      }
      return `vec![${expr.elements.map(e => stripOuterParens(emitOwnedRustExpr(e, emitRustExpr, ctx))).join(', ')}]`;
    }
    case 'set_lit': {
      if (expr.elements.length === 0) {
        const u = unwrapType(expr.type);
        if (u.kind === 'set' && isConcreteRsType(u.elem)) {
          return `BTreeSet::<${rsType(u.elem, ctx)}>::new()`;
        }
        return 'BTreeSet::new()';
      }
      return `BTreeSet::from([${expr.elements.map(e => stripOuterParens(emitOwnedRustExpr(e, emitRustExpr, ctx))).join(', ')}])`;
    }
    case 'map_of': {
      if (expr.entries.length === 0) return emitEmptyMapExpr(expr.type, rsType, ctx);
      const pairs = expr.entries.map(en => {
        const k = stripOuterParens(emitOwnedRustExpr(en.key, emitRustExpr, ctx));
        const v = stripOuterParens(emitOwnedRustExpr(en.value, emitRustExpr, ctx));
        return `(${k}, ${v})`;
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
      const fields = expr.fields.map(f => `${rsSnakeName(f.name)}: ${stripOuterParens(emitOwnedRustExpr(f.value, emitRustExpr, ctx))}`);
      return `${rsRec} { ${fields.join(', ')} }`;
    }
    case 'record_update': {
      const base = emitOwnedRustExpr(expr.target, emitRustExpr, ctx);
      const fields = expr.fields.map(f => `${rsSnakeName(f.name)}: ${stripOuterParens(emitOwnedRustExpr(f.value, emitRustExpr, ctx))}`);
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
      const stripped = stripOuterParens(val);
      const wrap = needsUnaryParens(stripped) ? `(${stripped})` : stripped;
      return expr.op === 'not' ? `!${wrap}` : `-${wrap}`;
    }
    case 'binary': {
      const l = emitRustExpr(expr.left, ctx);
      const r = emitRustExpr(expr.right, ctx);
      const resU = unwrapType(expr.type);
      const lU = unwrapType(expr.left.type);
      const rU = unwrapType(expr.right.type);
      if (resU.kind === 'decimal') {
        if (expr.op === '+') {
          useRuntime(ctx, 'CanonDecimal');
          return `${wrapReceiver(l)}.add_dec(${stripOuterParens(r)}, ${resU.precision}u8, ${resU.scale}u8).unwrap()`;
        }
        if (expr.op === '-') {
          useRuntime(ctx, 'CanonDecimal');
          return `${wrapReceiver(l)}.sub_dec(${stripOuterParens(r)}, ${resU.precision}u8, ${resU.scale}u8).unwrap()`;
        }
        if (expr.op === '*') {
          useRuntime(ctx, 'CanonDecimal', 'CanonRoundingMode');
          return `${wrapReceiver(l)}.mul_dec(${stripOuterParens(r)}, ${resU.precision}u8, ${resU.scale}u8, CanonRoundingMode::HalfEven).unwrap()`;
        }
      }
      switch (expr.op) {
        case '+':
        case '-':
        case '*':
          return `(${wrapBlockOperand(l)} ${expr.op} ${wrapBlockOperand(r)})`;
        case '<':
        case '<=':
        case '>':
        case '>=': {
          if (lU.kind === 'set' || rU.kind === 'set') {
            const lr = wrapReceiver(l);
            const rr = wrapReceiver(r);
            const rRef = emitRefRustExpr(expr.right, emitRustExpr, ctx);
            if (expr.op === '<=') return `${lr}.is_subset(${rRef})`;
            if (expr.op === '>=') return `${lr}.is_superset(${rRef})`;
            if (expr.op === '<') return `(${lr}.len() < ${rr}.len() && ${lr}.is_subset(${rRef}))`;
            return `(${lr}.len() > ${rr}.len() && ${lr}.is_superset(${rRef}))`;
          }
          if (lU.kind === 'bytes' || rU.kind === 'bytes') {
            const asBytesSlice = (e: IrExpr, rendered: string): string =>
              getBorrowedParamMode(e, ctx) === 'bytes_slice'
                ? stripOuterParens(rendered)
                : `${wrapReceiver(rendered)}.as_slice()`;
            return `(${asBytesSlice(expr.left, l)} ${expr.op} ${asBytesSlice(expr.right, r)})`;
          }
          return `(${wrapBlockOperand(l)} ${expr.op} ${wrapBlockOperand(r)})`;
        }
        case '==':
        case '!=': {
          if (
            (isUnconstrainedEmptyCollection(expr.left) !== undefined && isUnconstrainedEmptyCollection(expr.right) !== undefined) ||
            (isUnconstrainedEmptyOption(expr.left) && isUnconstrainedEmptyOption(expr.right))
          ) {
            return expr.op === '==' ? 'true' : 'false';
          }
          const lBM = getBorrowedParamMode(expr.left, ctx);
          const rBM = getBorrowedParamMode(expr.right, ctx);
          let lhs = stripOuterParens(l);
          let rhs = stripOuterParens(r);
          const lRaw = unwrapParensLabels(expr.left);
          const rRaw = unwrapParensLabels(expr.right);
          if (lBM === 'str' && rRaw.kind === 'string') {
            rhs = rhs.replace(/\.to_string\(\)$/, '');
          } else if (rBM === 'str' && lRaw.kind === 'string') {
            lhs = lhs.replace(/\.to_string\(\)$/, '');
          } else if (lBM === 'ref' && rBM === undefined) {
            lhs = `*${lhs}`;
          } else if (rBM === 'ref' && lBM === undefined) {
            rhs = `*${rhs}`;
          }
          return `${wrapBlockOperand(lhs)} ${expr.op} ${wrapBlockOperand(rhs)}`;
        }
        case 'and':
          return `(${l} && ${r})`;
        case 'or':
          return `(${l} || ${r})`;
        case 'implies': {
          const lS = stripOuterParens(l);
          const lWrap = needsUnaryParens(lS) ? `(${lS})` : lS;
          const rS = stripOuterParens(r);
          const rWrap = needsUnaryParens(rS) ? `(${rS})` : rS;
          return `(!${lWrap} || ${rWrap})`;
        }
        case 'div':
          return `(${wrapBlockOperand(l)} / ${wrapBlockOperand(r)})`;
        case 'mod':
          return `(${wrapBlockOperand(l)} % ${wrapBlockOperand(r)})`;
        case 'in':
        case 'not in': {
          const rt = rU;
          if (expr.right.kind === 'type_ref' && rt.kind === 'subset') {
            const pEnum = ctx.rsNameByKey.get(typeKey(rt.parentEnum.area, rt.parentEnum.name)) ?? rsPascalName(rt.parentEnum.name);
            const alts = rt.members.map(m => `${pEnum}::${rsLookupVariantName(ctx, rt.parentEnum.area, rt.parentEnum.name, m)}`).join(' | ');
            const pred = alts.length > 0 ? `matches!(${stripOuterParens(l)}, ${alts})` : 'false';
            return expr.op === 'in' ? pred : `!${pred}`;
          }
          if (isUnconstrainedMapEmpty(expr.right) || isUnconstrainedEmptyCollection(expr.right) !== undefined) {
            return expr.op === 'in' ? 'false' : 'true';
          }
          if (rt.kind === 'list') {
            const lRaw = unwrapParensLabels(expr.left);
            const lBM = getBorrowedParamMode(expr.left, ctx);
            if (lRaw.kind === 'string') {
              const lit = stripOuterParens(l).replace(/\.to_string\(\)$/, '');
              const pred = `${wrapReceiver(r)}.iter().any(|_el| _el.as_str() == ${lit})`;
              return expr.op === 'in' ? pred : `!${pred}`;
            }
            if (lBM === 'str') {
              const pred = `${wrapReceiver(r)}.iter().any(|_el| _el.as_str() == ${stripOuterParens(l)})`;
              return expr.op === 'in' ? pred : `!${pred}`;
            }
            if (lBM === 'bytes_slice' || lBM === 'slice') {
              const pred = `${wrapReceiver(r)}.iter().any(|_el| _el.as_slice() == ${stripOuterParens(l)})`;
              return expr.op === 'in' ? pred : `!${pred}`;
            }
          }
          const lRef = emitRefRustExpr(expr.left, emitRustExpr, ctx);
          if (rt.kind === 'map') {
            return expr.op === 'in' ? `${wrapReceiver(r)}.contains_key(${lRef})` : `!${wrapReceiver(r)}.contains_key(${lRef})`;
          }
          return expr.op === 'in' ? `${wrapReceiver(r)}.contains(${lRef})` : `!${wrapReceiver(r)}.contains(${lRef})`;
        }
        case 'union':
          return `${wrapReceiver(l)}.union(${emitRefRustExpr(expr.right, emitRustExpr, ctx)}).cloned().collect::<BTreeSet<_>>()`;
        case 'inter':
          return `${wrapReceiver(l)}.intersection(${emitRefRustExpr(expr.right, emitRustExpr, ctx)}).cloned().collect::<BTreeSet<_>>()`;
        case 'diff':
          return `${wrapReceiver(l)}.difference(${emitRefRustExpr(expr.right, emitRustExpr, ctx)}).cloned().collect::<BTreeSet<_>>()`;
        default:
          return `${stripOuterParens(l)} == ${stripOuterParens(r)}`;
      }
    }
    case 'if':
      return `if ${stripOuterParens(emitRustExpr(expr.cond, ctx))} { ${emitOwnedRustExpr(expr.thenExpr, emitRustExpr, ctx)} } else { ${emitOwnedRustExpr(expr.elseExpr, emitRustExpr, ctx)} }`;
    case 'let': {
      const name = escapeRustIdent(expr.name);
      const val = stripOuterParens(emitOwnedRustExpr(expr.value, emitRustExpr, ctx));
      const prev = ctx.vars.get(expr.name);
      const prevB = ctx.borrowedParams?.get(name);
      ctx.vars.set(expr.name, name);
      if (prevB !== undefined && ctx.borrowedParams) {
        (ctx.borrowedParams as Map<string, 'str' | 'slice' | 'bytes_slice' | 'ref'>).delete(name);
      }
      const body = stripOuterParens(emitRustExpr(expr.body, ctx));
      if (prev === undefined) ctx.vars.delete(expr.name);
      else ctx.vars.set(expr.name, prev);
      if (prevB !== undefined && ctx.borrowedParams) {
        (ctx.borrowedParams as Map<string, 'str' | 'slice' | 'bytes_slice' | 'ref'>).set(name, prevB);
      }
      return `{ let ${name} = ${val}; ${body} }`;
    }
    case 'match':
      return emitRustMatchExpr(expr, emitRustExpr, (body, c) => emitOwnedRustExpr(body, emitRustExpr, c), ctx);
    case 'builtin': {
      const b = emitRustBuiltinCall(expr.name, expr.args, emitRustExpr, ctx, expr.type) ?? emitRustExtendedBuiltin(expr.name, expr.args, emitRustExpr, ctx, expr.type);
      if (b !== undefined) return b;
      useRuntime(ctx, 'WireValue');
      return 'WireValue::Null';
    }
    case 'call': {
      const target = expr.target;
      if (target.kind === 'builtin') {
        const b = emitRustBuiltinCall(target.name, expr.args, emitRustExpr, ctx, expr.type) ?? emitRustExtendedBuiltin(target.name, expr.args, emitRustExpr, ctx, expr.type);
        if (b !== undefined) return b;
      }
      if (target.kind === 'union_variant') {
        const uArea = target.area ?? ctx.areaName;
        const uName = target.typeName ?? '';
        const rsUnion = ctx.rsNameByKey.get(typeKey(uArea, uName)) ?? rsPascalName(uName);
        const rv = rsLookupVariantName(ctx, uArea, uName, target.name);
        if (expr.args.length === 0) return `${rsUnion}::${rv}`;
        const args = expr.args.map(a => emitOwnedRustExpr(a, emitRustExpr, ctx));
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
          if (idx === 0) {
            const val = emitRustExpr(a, ctx);
            const au = unwrapType(a.type);
            if (au.kind === 'entity') {
              const rowMapParam = ctx.viewEntityRowTables?.get(typeKey(au.area, au.name));
              if (rowMapParam !== undefined) {
                return `${rowMapParam}.get(&(${val})).expect(${rsStrLit(`live entity ${au.name}`)})`;
              }
            }
            return `&(${val})`;
          }
          return emitOwnedRustExpr(a, emitRustExpr, ctx);
        });
        return `project_${rsSnakeName(viewName)}(${vArgs.join(', ')})`;
      }
      const key = callableKey(tArea, target.name);
      const fnName = ctx.ruleFnByKey.get(key) ?? rsSnakeName(target.name);
      const paramModes = ctx.ruleBorrowedParams?.get(key);
      const args = expr.args.map((a, idx) => {
        const mode = paramModes?.[idx];
        return stripOuterParens(mode ? emitBorrowedArgForMode(a, mode, emitRustExpr, ctx) : emitOwnedRustExpr(a, emitRustExpr, ctx));
      });
      if (target.isStateReader) {
        const sv = ctx.stateVar ?? '_state';
        args.unshift(ctx.stateIsRef === false ? `&${sv}` : sv);
      }
      if (target.kind === 'rule' && ctx.activeRecScc?.has(key)) {
        const bareFn = fnName.startsWith('r#') ? fnName.slice(2) : fnName;
        args.push('__canon_rec_rem - 1');
        return `_rec_${bareFn}(${args.join(', ')})`;
      }
      return `${fnName}(${args.join(', ')})`;
    }
    default: {
      useRuntime(ctx, 'WireValue');
      return 'WireValue::Null';
    }
  }
}
