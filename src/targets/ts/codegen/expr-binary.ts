import { needsBoxedOption } from '../../../core/ir/canonical.ts';
import type { IrExpr } from '../../../core/ir/types.ts';
import { unwrapType, type SemType } from '../../../core/types.ts';
import { tsAppEqualityStrategy } from '../canon_typescript.rules.canon.ts';
import { compareFnExprForType, type CompileContext } from './context.ts';
import { sanitizeIdent, typeKey } from './names.ts';

export const PREC_LOWEST = 0;
export const PREC_TERNARY = 2;
export const PREC_NULLISH = 3;
export const PREC_OR = 4;
export const PREC_AND = 5;
export const PREC_EQ = 6;
export const PREC_REL = 7;
export const PREC_ADD = 8;
export const PREC_MUL = 9;
export const PREC_UNARY = 10;
export const PREC_POSTFIX = 11;
export const PREC_ATOM = 12;

export type CompileExprFn = (expr: IrExpr, ctx: CompileContext, parentPrec?: number) => string;

export function wrapPrec(code: string, myPrec: number, parentPrec: number): string {
  return myPrec < parentPrec ? `(${code})` : code;
}

function classifyEqOperand(t: SemType): { readonly primitive: boolean; readonly boxedOption: boolean } {
  if (t.kind === 'refined_alias') return classifyEqOperand(t.base);
  const u = unwrapType(t);
  switch (u.kind) {
    case 'bool':
    case 'string':
    case 'int':
    case 'duration':
    case 'timestamp':
    case 'refined':
    case 'enum':
    case 'lattice':
    case 'subset':
    case 'atom':
    case 'entity':
    case 'opaque':
    case 'never':
      return { primitive: true, boxedOption: false };
    case 'option': {
      if (needsBoxedOption(u.elem)) return { primitive: false, boxedOption: true };
      return classifyEqOperand(u.elem);
    }
    default:
      return { primitive: false, boxedOption: false };
  }
}

function broadStrictEqType(t: SemType): string | null {
  const u = unwrapType(t);
  switch (u.kind) {
    case 'bool':
      return 'boolean';
    case 'int':
    case 'duration':
    case 'timestamp':
      return 'bigint';
    case 'refined':
      return u.base === 'int' ? 'bigint' : 'string';
    case 'string':
    case 'enum':
    case 'lattice':
    case 'subset':
    case 'atom':
    case 'entity':
    case 'opaque':
      return 'string';
    case 'option': {
      if (needsBoxedOption(u.elem)) return null;
      const inner = broadStrictEqType(u.elem);
      return inner !== null ? `${inner} | null` : null;
    }
    default:
      return null;
  }
}

/** Compiles a binary `IrExpr` node with precedence-aware parentheses and spec-driven strict equality. */
export function compileBinaryIrExpr(
  expr: Extract<IrExpr, { kind: 'binary' }>,
  ctx: CompileContext,
  compileExpr: CompileExprFn,
  parentPrec = PREC_LOWEST,
): string {
  switch (expr.op) {
    case 'and': {
      const code = `${compileExpr(expr.left, ctx, PREC_AND)} && ${compileExpr(expr.right, ctx, PREC_AND)}`;
      return wrapPrec(code, PREC_AND, parentPrec);
    }
    case 'or': {
      const code = `${compileExpr(expr.left, ctx, PREC_OR)} || ${compileExpr(expr.right, ctx, PREC_OR)}`;
      return wrapPrec(code, PREC_OR, parentPrec);
    }
    case 'implies': {
      const l = compileExpr(expr.left, ctx, PREC_UNARY);
      const r = compileExpr(expr.right, ctx, PREC_OR);
      return wrapPrec(`!${l} || ${r}`, PREC_OR, parentPrec);
    }
    case '==':
    case '!=': {
      const lu = unwrapType(expr.leftType);
      const ru = unwrapType(expr.rightType);
      if (lu.kind === 'decimal' || ru.kind === 'decimal') {
        const l = compileExpr(expr.left, ctx, PREC_LOWEST);
        const r = compileExpr(expr.right, ctx, PREC_LOWEST);
        const eq = `cmpCanonDecimal(${l}, ${r}) === 0`;
        return expr.op === '==' ? wrapPrec(eq, PREC_EQ, parentPrec) : wrapPrec(`!(${eq})`, PREC_UNARY, parentPrec);
      }
      if (lu.kind === 'bool' && ru.kind === 'bool') {
        const litSide = expr.left.kind === 'bool' ? expr.left : expr.right.kind === 'bool' ? expr.right : undefined;
        if (litSide !== undefined) {
          const other = litSide === expr.left ? expr.right : expr.left;
          const expectTrue = (expr.op === '==') === litSide.value;
          return expectTrue
            ? compileExpr(other, ctx, parentPrec)
            : wrapPrec(`!${compileExpr(other, ctx, PREC_UNARY)}`, PREC_UNARY, parentPrec);
        }
      }
      const lc = classifyEqOperand(expr.leftType);
      const rc = classifyEqOperand(expr.rightType);
      const eqStrategy = tsAppEqualityStrategy(lc.primitive, rc.primitive, lc.boxedOption || rc.boxedOption);
      if (eqStrategy === 'eq_strict') {
        const l = compileExpr(expr.left, ctx, PREC_EQ + 1);
        const r = compileExpr(expr.right, ctx, PREC_EQ + 1);
        const op = expr.op === '==' ? '===' : '!==';
        let broad = broadStrictEqType(expr.leftType) ?? broadStrictEqType(expr.rightType);
        if (broad !== null && (lu.kind === 'option' || ru.kind === 'option') && !broad.endsWith('| null')) {
          broad = `${broad} | null`;
        }
        const lhs = broad !== null ? `(${l} as ${broad})` : l;
        return wrapPrec(`${lhs} ${op} ${r}`, PREC_EQ, parentPrec);
      }
      const l = compileExpr(expr.left, ctx, PREC_LOWEST);
      const r = compileExpr(expr.right, ctx, PREC_LOWEST);
      return expr.op === '==' ? `canonEq(${l}, ${r})` : wrapPrec(`!canonEq(${l}, ${r})`, PREC_UNARY, parentPrec);
    }
    case '<':
    case '<=':
    case '>':
    case '>=': {
      const lt = unwrapType(expr.leftType);
      const rt = unwrapType(expr.rightType);
      const t = lt.kind !== 'error' && lt.kind !== 'never' ? lt : rt;
      if (t.kind === 'set') {
        const l = compileExpr(expr.left, ctx, PREC_LOWEST);
        const r = compileExpr(expr.right, ctx, PREC_LOWEST);
        const helper =
          expr.op === '<=' ? 'setSubset' : expr.op === '<' ? 'setStrictSubset' : expr.op === '>=' ? 'setSuperset' : 'setStrictSuperset';
        return `${helper}(${l}, ${r})`;
      }
      if ((t.kind === 'enum' || t.kind === 'subset' || t.kind === 'lattice') && t.intValues !== undefined) {
        const l = compileExpr(expr.left, ctx, PREC_LOWEST);
        const r = compileExpr(expr.right, ctx, PREC_LOWEST);
        const tbl = `({ ${t.members.map(m => `${JSON.stringify(m)}: ${t.intValues!.get(m)!}n`).join(', ')} } as Readonly<Record<string, bigint>>)`;
        return wrapPrec(`${tbl}[${l}]! ${expr.op} ${tbl}[${r}]!`, PREC_REL, parentPrec);
      }
      if (t.kind === 'lattice') {
        const l = compileExpr(expr.left, ctx, PREC_LOWEST);
        const r = compileExpr(expr.right, ctx, PREC_LOWEST);
        const tsName = ctx.tsNameByKey.get(typeKey(t.area, t.name)) ?? sanitizeIdent(t.name);
        if (t.leqMatrix !== undefined) {
          if (expr.op === '<=') return `LATTICE_LEQ_${tsName}[ORDINAL_${tsName}[${l}]]![ORDINAL_${tsName}[${r}]]!`;
          if (expr.op === '>=') return `LATTICE_LEQ_${tsName}[ORDINAL_${tsName}[${r}]]![ORDINAL_${tsName}[${l}]]!`;
          const pair = expr.op === '<' ? `[${l}, ${r}]` : `[${r}, ${l}]`;
          return `((_p: readonly [${tsName}, ${tsName}]) => _p[0] !== _p[1] && LATTICE_LEQ_${tsName}[ORDINAL_${tsName}[_p[0]]]![ORDINAL_${tsName}[_p[1]]]!)(${pair})`;
        }
        return wrapPrec(`ORDINAL_${tsName}[${l}] ${expr.op} ORDINAL_${tsName}[${r}]`, PREC_REL, parentPrec);
      }
      if (t.kind === 'decimal') {
        const l = compileExpr(expr.left, ctx, PREC_LOWEST);
        const r = compileExpr(expr.right, ctx, PREC_LOWEST);
        return wrapPrec(`cmpCanonDecimal(${l}, ${r}) ${expr.op} 0`, PREC_REL, parentPrec);
      }
      if (t.kind === 'string') {
        const l = compileExpr(expr.left, ctx, PREC_LOWEST);
        const r = compileExpr(expr.right, ctx, PREC_LOWEST);
        return wrapPrec(`compareCodePoints(${l}, ${r}) ${expr.op} 0`, PREC_REL, parentPrec);
      }
      if (t.kind === 'bytes') {
        const l = compileExpr(expr.left, ctx, PREC_LOWEST);
        const r = compileExpr(expr.right, ctx, PREC_LOWEST);
        return wrapPrec(`cmpBytes(${l}, ${r}) ${expr.op} 0`, PREC_REL, parentPrec);
      }
      const l = compileExpr(expr.left, ctx, PREC_REL + 1);
      const r = compileExpr(expr.right, ctx, PREC_REL + 1);
      return wrapPrec(`${l} ${expr.op} ${r}`, PREC_REL, parentPrec);
    }
    case '+':
    case '-':
    case '*': {
      const lu = unwrapType(expr.leftType);
      const ru = unwrapType(expr.rightType);
      const resU = unwrapType(expr.type);
      if (resU.kind === 'decimal' || lu.kind === 'decimal' || ru.kind === 'decimal') {
        const l = compileExpr(expr.left, ctx, PREC_LOWEST);
        const r = compileExpr(expr.right, ctx, PREC_LOWEST);
        const fn = expr.op === '+' ? 'addCanonDecimal' : expr.op === '-' ? 'subCanonDecimal' : 'mulCanonDecimal';
        return `${fn}(${l}, ${r})`;
      }
      const myPrec = expr.op === '*' ? PREC_MUL : PREC_ADD;
      const rightPrec = expr.op === '-' ? myPrec + 1 : myPrec;
      const l = compileExpr(expr.left, ctx, myPrec);
      const r = compileExpr(expr.right, ctx, rightPrec);
      return wrapPrec(`${l} ${expr.op} ${r}`, myPrec, parentPrec);
    }
    case 'div':
      return `divInt(${compileExpr(expr.left, ctx, PREC_LOWEST)}, ${compileExpr(expr.right, ctx, PREC_LOWEST)})`;
    case 'mod':
      return `modInt(${compileExpr(expr.left, ctx, PREC_LOWEST)}, ${compileExpr(expr.right, ctx, PREC_LOWEST)})`;
    case 'in':
    case 'not in': {
      const rt = unwrapType(expr.rightType);
      if (expr.right.kind === 'type_ref' && (rt.kind === 'subset' || rt.kind === 'enum')) {
        const tsName = ctx.tsNameByKey.get(typeKey(rt.area, rt.name)) ?? sanitizeIdent(rt.name);
        const l = compileExpr(expr.left, ctx, PREC_LOWEST);
        return expr.op === 'in' ? `is_${tsName}(${l})` : wrapPrec(`!is_${tsName}(${l})`, PREC_UNARY, parentPrec);
      }
      const elemType = rt.kind === 'map' ? rt.key : rt.kind === 'set' || rt.kind === 'list' ? rt.elem : expr.leftType;
      const lc = classifyEqOperand(expr.leftType);
      const rc = classifyEqOperand(elemType);
      const useStrictEq = tsAppEqualityStrategy(lc.primitive, rc.primitive, lc.boxedOption || rc.boxedOption) === 'eq_strict';
      const l = compileExpr(expr.left, ctx, useStrictEq ? PREC_EQ + 1 : PREC_LOWEST);
      const r = compileExpr(expr.right, ctx, PREC_POSTFIX);
      const leftU = unwrapType(expr.leftType);
      const elemU = unwrapType(elemType);
      const widenItem = leftU.kind === 'subset' || elemU.kind === 'subset';
      const eqExpr = (item: string): string =>
        useStrictEq ? `${widenItem ? `(${item} as string)` : item} === ${l}` : `canonEq(${item}, ${l})`;
      const check = rt.kind === 'map' ? `${r}.some(([ek]) => ${eqExpr('ek')})` : `${r}.some((el) => ${eqExpr('el')})`;
      return expr.op === 'in' ? check : wrapPrec(`!${check}`, PREC_UNARY, parentPrec);
    }
    case 'union':
    case 'inter':
    case 'diff': {
      const setT = unwrapType(expr.type);
      const elemT = setT.kind === 'set' ? setT.elem : ({ kind: 'never' } as const);
      const l = compileExpr(expr.left, ctx, PREC_LOWEST);
      const r = compileExpr(expr.right, ctx, PREC_LOWEST);
      const cmp = compareFnExprForType(elemT, ctx);
      const helper = expr.op === 'union' ? 'setUnion' : expr.op === 'inter' ? 'setInter' : 'setDiff';
      return `${helper}(${l}, ${r}, ${cmp})`;
    }
    case '..':
      return `([] as readonly bigint[])`;
  }
}
