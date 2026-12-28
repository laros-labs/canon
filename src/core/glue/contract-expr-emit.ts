/**
 * Pure contract predicate emitter shared across TS, Python, and Rust `extern fn` / `port` `op`
 * runtime guards (`E506`): Decimal/Set ops, `self` predicates, recursive refinements, helpers.
 * Pure module: zero `node:*`, `bun:*`, or `typescript` imports.
 */

import type { Expr, RuleDecl } from '../ast.ts';
import type { AreaEnv, ProgramEnv } from '../env.ts';
import type { SemType } from '../types.ts';
import { emitContractMatchExpr } from './contract-match-emit.ts';
import { inferSimpleExprType, isDecimalSemType, resolveContractCtorLiteral, tsEqShapeLiteral, unwrapRefinedAlias } from './extern-types.ts';
export { buildExternParamGuardSteps, emitRefinementGuardChecks, type ExternParamGuardStep } from './contract-guard-plan.ts';

export type ContractTargetDialect = 'ts' | 'python' | 'rust';

export interface PureHelperDef {
  readonly fnName: string;
  readonly params: readonly { readonly name: string; readonly type: SemType }[];
  readonly returnType: SemType;
  readonly bodyExpr: string;
}

export interface ContractModeOptions {
  readonly resultErrKey?: 'value' | 'error';
  readonly intMode?: 'bigint' | 'number';
  readonly optionMode?: 'null' | 'undefined' | 'omit' | 'nullish';
  readonly resolveEnumMember?: (enumName: string, member: string) => string;
  readonly resolveFieldName?: (name: string, ownerType?: SemType) => string;
  readonly bytesEncoding?: 'raw' | 'hex' | 'base64' | 'base64url';
  readonly unionTagKey?: 'kind' | 'tag';
}

export interface ContractPredicateOptions extends ContractModeOptions {
  readonly typeEnv?: ReadonlyMap<string, SemType>;
  readonly area?: AreaEnv;
  readonly program?: ProgramEnv;
  readonly selfExpr?: string;
  readonly selfType?: SemType;
  readonly usedHelpers?: Map<string, PureHelperDef>;
  readonly visitingHelpers?: ReadonlySet<string>;
  readonly flags?: { usesDecimal: boolean; usesTypedEq: boolean };
  readonly boundExprs?: ReadonlyMap<string, string>;
}

function decArgRust(expr: string): string {
  return `(${expr}).as_str()`;
}

function emitDecimalBinary(
  op: string,
  l: string,
  r: string,
  dialect: ContractTargetDialect,
  flags?: { usesDecimal: boolean; usesTypedEq: boolean },
): string | null {
  if (flags !== undefined) flags.usesDecimal = true;
  if (dialect === 'python') {
    if (op === '+' || op === '-' || op === '*' || op === 'div') {
      const fn = op === '+' ? '_canon_dec_add' : op === '-' ? '_canon_dec_sub' : op === '*' ? '_canon_dec_mul' : '_canon_dec_div';
      return `${fn}(${l}, ${r})`;
    }
    return `(${l} ${op} ${r})`;
  }
  if (dialect === 'ts') {
    if (op === '==') return `(_decCmp(${l}, ${r}) === 0)`;
    if (op === '!=') return `(_decCmp(${l}, ${r}) !== 0)`;
    if (op === '<') return `(_decCmp(${l}, ${r}) < 0)`;
    if (op === '<=') return `(_decCmp(${l}, ${r}) <= 0)`;
    if (op === '>') return `(_decCmp(${l}, ${r}) > 0)`;
    if (op === '>=') return `(_decCmp(${l}, ${r}) >= 0)`;
    if (op === '+') return `_decAdd(${l}, ${r})`;
    if (op === '-') return `_decSub(${l}, ${r})`;
    if (op === '*') return `_decMul(${l}, ${r})`;
    if (op === 'div') return `_decDiv(${l}, ${r})`;
    return null;
  }
  // Rust (exact i128 scaled decimal helpers)
  const la = decArgRust(l);
  const ra = decArgRust(r);
  if (op === '==') return `(_canon_dec_cmp(${la}, ${ra}) == std::cmp::Ordering::Equal)`;
  if (op === '!=') return `(_canon_dec_cmp(${la}, ${ra}) != std::cmp::Ordering::Equal)`;
  if (op === '<') return `(_canon_dec_cmp(${la}, ${ra}) == std::cmp::Ordering::Less)`;
  if (op === '<=') return `(_canon_dec_cmp(${la}, ${ra}) != std::cmp::Ordering::Greater)`;
  if (op === '>') return `(_canon_dec_cmp(${la}, ${ra}) == std::cmp::Ordering::Greater)`;
  if (op === '>=') return `(_canon_dec_cmp(${la}, ${ra}) != std::cmp::Ordering::Less)`;
  if (op === '+') return `_canon_dec_add(${la}, ${ra})`;
  if (op === '-') return `_canon_dec_sub(${la}, ${ra})`;
  if (op === '*') return `_canon_dec_mul(${la}, ${ra})`;
  if (op === 'div') return `_canon_dec_div(${la}, ${ra})`;
  return null;
}

function findPureRuleDecl(
  area: AreaEnv,
  program: ProgramEnv | undefined,
  segs: readonly string[],
): { readonly ownerArea: AreaEnv; readonly decl: RuleDecl; readonly qualName: string } | null {
  let ownerArea: AreaEnv | undefined = area;
  let symName: string;
  if (segs.length > 1) {
    ownerArea = program?.areas.get(segs[0]!);
    symName = segs[segs.length - 1]!;
  } else {
    symName = segs[0]!;
    const imp = area.importedCallables.get(symName);
    if (imp !== undefined && program !== undefined) {
      ownerArea = program.areas.get(imp.area);
      symName = imp.name;
    }
  }
  if (ownerArea === undefined) return null;
  const entry = ownerArea.callables.get(symName);
  if (entry === undefined || entry.kind !== 'rule') return null;
  if ('purity' in entry && entry.purity !== 'pure') return null;
  const decl = ownerArea.spec.decls.find(d => d.kind === 'RuleDecl' && d.name.name === symName);
  if (decl === undefined || decl.kind !== 'RuleDecl' || decl.body.kind !== 'expr') return null;
  return { ownerArea, decl, qualName: `${ownerArea.areaName}::${symName}` };
}

function helperFnId(qualName: string): string {
  return `_canon_h_${qualName.replace(/[^a-zA-Z0-9]+/g, '_').replace(/^_+|_+$/g, '')}`;
}

/** Compiles a contract predicate AST expression to target guard syntax, or `null` if unsupported. */
export function emitContractPredicateExpr(
  expr: Expr,
  dialect: ContractTargetDialect,
  resultVar?: string,
  binderName?: string,
  options?: ContractPredicateOptions,
): string | null {
  const typeEnv = options?.typeEnv;
  const area = options?.area;
  const program = options?.program;
  const selfExpr = options?.selfExpr;
  const selfType = options?.selfType;
  const usedHelpers = options?.usedHelpers;
  const visitingHelpers = options?.visitingHelpers ?? new Set<string>();
  const flags = options?.flags;

  const rec = (e: Expr, overrideOpts?: Partial<ContractPredicateOptions>): string | null =>
    emitContractPredicateExpr(e, dialect, resultVar, binderName, { ...options, ...overrideOpts });
  const inferType = (e: Expr): SemType | undefined => inferSimpleExprType(e, typeEnv, area, program, selfType);

  switch (expr.kind) {
    case 'bool':
      return dialect === 'python' ? (expr.value ? 'True' : 'False') : String(expr.value);
    case 'none':
      return dialect === 'ts' ? (options?.optionMode === 'undefined' || options?.optionMode === 'omit' ? 'undefined' : 'null') : 'None';
    case 'int':
      return dialect === 'ts' && options?.intMode !== 'number' ? `${expr.value}n` : expr.value;
    case 'string':
      return JSON.stringify(expr.value);
    case 'decimal':
      if (flags !== undefined) flags.usesDecimal = true;
      return dialect === 'python'
        ? `Decimal(${JSON.stringify(expr.raw)})`
        : dialect === 'rust'
          ? `${JSON.stringify(expr.raw)}.to_string()`
          : JSON.stringify(expr.raw);
    case 'self':
      return selfExpr ?? null;
    case 'paren': {
      const inner = rec(expr.inner);
      return inner !== null ? `(${inner})` : null;
    }
    case 'ref': {
      const nm = expr.name.segments[expr.name.segments.length - 1]?.name ?? '';
      const boundExpr = options?.boundExprs?.get(nm);
      if (boundExpr !== undefined) return boundExpr;
      if (resultVar !== undefined && (nm === binderName || nm === 'result')) return resultVar;
      const ctorLit = resolveContractCtorLiteral(nm, dialect, area, typeEnv, options?.resolveEnumMember, options?.unionTagKey);
      return ctorLit ?? nm;
    }
    case 'match':
      return emitContractMatchExpr({
        scrutinee: expr.scrutinee,
        arms: expr.arms,
        dialect,
        scrutType: inferType(expr.scrutinee),
        ...(options?.resultErrKey !== undefined ? { resultErrKey: options.resultErrKey } : {}),
        ...(area !== undefined ? { area } : {}),
        ...(options?.resolveEnumMember !== undefined ? { resolveEnumMember: options.resolveEnumMember } : {}),
        emitExpr: (e, extraBindings, extraTypes) => {
          const nextBindings =
            extraBindings !== undefined ? new Map([...(options?.boundExprs ?? []), ...extraBindings]) : options?.boundExprs;
          const nextEnv = extraTypes !== undefined ? new Map([...(options?.typeEnv ?? []), ...extraTypes]) : options?.typeEnv;
          return rec(e, {
            ...(nextBindings !== undefined ? { boundExprs: nextBindings } : {}),
            ...(nextEnv !== undefined ? { typeEnv: nextEnv } : {}),
          });
        },
      });
    case 'field': {
      const tgt = rec(expr.target);
      if (tgt === null) return null;
      if (dialect === 'python') return `${tgt}[${JSON.stringify(expr.field.name)}]`;
      const ownerType = inferType(expr.target);
      return `${tgt}.${dialect === 'ts' && options?.resolveFieldName ? options.resolveFieldName(expr.field.name, ownerType) : expr.field.name}`;
    }
    case 'unary': {
      const op = rec(expr.operand);
      if (op === null) return null;
      if (expr.op === 'not') return dialect === 'python' ? `(not (${op}))` : `(!(${op}))`;
      if (isDecimalSemType(inferType(expr.operand))) {
        const zero = dialect === 'python' ? 'Decimal("0")' : dialect === 'rust' ? '"0".to_string()' : '"0"';
        return emitDecimalBinary('-', zero, op, dialect, flags);
      }
      return `(-(${op}))`;
    }
    case 'binary': {
      const l = rec(expr.left);
      const r = rec(expr.right);
      if (l === null || r === null) return null;
      if (expr.op === 'and') return `(${l} ${dialect === 'python' ? 'and' : '&&'} ${r})`;
      if (expr.op === 'or') return `(${l} ${dialect === 'python' ? 'or' : '||'} ${r})`;
      if (expr.op === 'implies') return `((${dialect === 'python' ? 'not ' : '!'}(${l})) ${dialect === 'python' ? 'or' : '||'} (${r}))`;
      const lt = inferType(expr.left);
      const rt = inferType(expr.right);
      const isDec = isDecimalSemType(lt) || isDecimalSemType(rt);
      if (
        isDec &&
        (expr.op === '==' ||
          expr.op === '!=' ||
          expr.op === '<' ||
          expr.op === '<=' ||
          expr.op === '>' ||
          expr.op === '>=' ||
          expr.op === '+' ||
          expr.op === '-' ||
          expr.op === '*' ||
          expr.op === 'div')
      ) {
        return emitDecimalBinary(expr.op, l, r, dialect, flags);
      }
      if (expr.op === '==' || expr.op === '!=') {
        if (dialect === 'ts') {
          const shape = tsEqShapeLiteral(lt ?? rt, undefined, options?.resolveFieldName);
          if (shape !== null) {
            if (flags !== undefined) flags.usesTypedEq = true;
            const eq = `_canonEqTyped(${l}, ${r}, ${shape})`;
            return expr.op === '==' ? eq : `(!${eq})`;
          }
          return expr.op === '==' ? `_canonEq(${l}, ${r})` : `(!_canonEq(${l}, ${r}))`;
        }
        return `(${l} ${expr.op} ${r})`;
      }
      if (expr.op === '<' || expr.op === '<=' || expr.op === '>' || expr.op === '>=') {
        return `(${l} ${expr.op} ${r})`;
      }
      if (expr.op === '+' || expr.op === '-' || expr.op === '*') {
        return `(${l} ${expr.op} ${r})`;
      }
      if (expr.op === 'div') {
        return dialect === 'python' ? `(${l} // ${r})` : `(${l} / ${r})`;
      }
      if (expr.op === 'mod') {
        return `(${l} % ${r})`;
      }
      return null;
    }
    case 'if': {
      const c = rec(expr.cond);
      const t = rec(expr.thenExpr);
      const el = rec(expr.elseExpr);
      if (c === null || t === null || el === null) return null;
      if (dialect === 'ts') return `((${c}) ? (${t}) : (${el}))`;
      if (dialect === 'python') return `((${t}) if (${c}) else (${el}))`;
      return `(if ${c} { ${t} } else { ${el} })`;
    }
    case 'tuple_proj': {
      const tgt = rec(expr.target);
      if (tgt === null) return null;
      return dialect === 'rust' ? `${tgt}.${expr.index}` : `${tgt}[${expr.index}]`;
    }
    case 'set_lit': {
      const elems = expr.elements.map(el => rec(el));
      if (elems.some(x => x === null)) return null;
      if (dialect === 'ts') return `[${elems.join(', ')}]`;
      if (dialect === 'python') return `frozenset([${elems.join(', ')}])`;
      return `vec![${elems.join(', ')}]`;
    }
    case 'list_lit': {
      const elems = expr.elements.map(el => rec(el));
      if (elems.some(x => x === null)) return null;
      if (dialect === 'rust') return `vec![${elems.join(', ')}]`;
      return `[${elems.join(', ')}]`;
    }
    case 'builtin':
    case 'call': {
      const fnName =
        expr.kind === 'builtin'
          ? expr.name
          : expr.callee.kind === 'ref' && expr.callee.name.segments.length === 1
            ? expr.callee.name.segments[0]!.name
            : null;
      const isBuiltinName =
        fnName !== null &&
        (fnName === 'len' ||
          fnName === 'byte_len' ||
          fnName === 'is_empty' ||
          fnName === 'trim' ||
          fnName === 'lower' ||
          fnName === 'upper' ||
          fnName === 'abs' ||
          fnName === 'min' ||
          fnName === 'max' ||
          fnName === 'is_ok' ||
          fnName === 'is_err');
      if (expr.kind === 'call' && !isBuiltinName) {
        if (expr.callee.kind !== 'ref' || area === undefined) return null;
        const segs = expr.callee.name.segments.map(s => s.name);
        const found = findPureRuleDecl(area, program, segs);
        if (found === null) return null;
        if (visitingHelpers.has(found.qualName)) return null;
        const args = expr.args.map(a => rec(a));
        if (args.some(a => a === null)) return null;
        const entry = found.ownerArea.callables.get(found.decl.name.name);
        if (entry === undefined || entry.kind !== 'rule') return null;
        const helperId = helperFnId(found.qualName);
        if (usedHelpers === undefined || !usedHelpers.has(helperId)) {
          const helperEnv = new Map<string, SemType>();
          for (const p of entry.params) helperEnv.set(p.name, p.type);
          const nextVisit = new Set(visitingHelpers);
          nextVisit.add(found.qualName);
          if (found.decl.body.kind !== 'expr') return null;
          const bodyExpr = emitContractPredicateExpr(found.decl.body.expr, dialect, undefined, undefined, {
            ...options,
            typeEnv: helperEnv,
            area: found.ownerArea,
            selfExpr: undefined,
            selfType: undefined,
            visitingHelpers: nextVisit,
          });
          if (bodyExpr === null) return null;
          if (usedHelpers !== undefined) {
            usedHelpers.set(helperId, {
              fnName: helperId,
              params: entry.params.map(p => ({ name: p.name, type: p.type })),
              returnType: entry.returnType,
              bodyExpr,
            });
          }
        }
        if (dialect === 'rust') {
          const rsArgs = args.map((a, i) => {
            const pt = entry.params[i]?.type;
            const u = pt !== undefined ? unwrapRefinedAlias(pt) : undefined;
            if (
              u !== undefined &&
              (u.kind === 'string' ||
                u.kind === 'decimal' ||
                u.kind === 'list' ||
                u.kind === 'set' ||
                u.kind === 'record' ||
                u.kind === 'bytes')
            ) {
              return `(${a}).clone()`;
            }
            return a!;
          });
          return `${helperId}(${rsArgs.join(', ')})`;
        }
        return `${helperId}(${args.join(', ')})`;
      }
      if (fnName === null) return null;
      const args = expr.args.map(a => rec(a));
      if (args.some(a => a === null)) return null;
      const a0 = args[0]!;
      const a1 = args[1];
      const t0 = expr.args[0] !== undefined ? inferType(expr.args[0]) : undefined;
      if (fnName === 'len' || fnName === 'byte_len') {
        if (fnName === 'byte_len' && options?.bytesEncoding !== undefined && options.bytesEncoding !== 'raw') {
          const enc = options.bytesEncoding;
          const exprLen =
            enc === 'hex'
              ? dialect === 'ts'
                ? `Math.floor(${a0}.length / 2)`
                : dialect === 'python'
                  ? `(${a0} // 2)`
                  : `(${a0}.len() / 2)`
              : dialect === 'ts'
                ? `Math.floor((${a0}.replace(/=+$/, "").length * 3) / 4)`
                : dialect === 'python'
                  ? `((len(${a0}.rstrip("=")) * 3) // 4)`
                  : `((${a0}.trim_end_matches('=').len() * 3) / 4)`;
          if (dialect === 'ts') return options?.intMode === 'number' ? exprLen : `BigInt(${exprLen})`;
          if (dialect === 'python') return enc === 'hex' ? `(len(${a0}) // 2)` : exprLen;
          return `(${exprLen} as i64)`;
        }
        if (dialect === 'ts') return options?.intMode === 'number' ? `${a0}.length` : `BigInt(${a0}.length)`;
        if (dialect === 'python') return `len(${a0})`;
        return `(${a0}.len() as i64)`;
      }
      if (fnName === 'is_empty') {
        return dialect === 'ts' ? `(${a0}.length === 0)` : dialect === 'python' ? `(len(${a0}) == 0)` : `${a0}.is_empty()`;
      }
      if (fnName === 'trim') {
        return dialect === 'ts' ? `${a0}.trim()` : dialect === 'python' ? `${a0}.strip()` : `${a0}.trim()`;
      }
      if (fnName === 'lower') {
        return dialect === 'ts' ? `${a0}.toLowerCase()` : dialect === 'python' ? `${a0}.lower()` : `${a0}.to_lowercase()`;
      }
      if (fnName === 'upper') {
        return dialect === 'ts' ? `${a0}.toUpperCase()` : dialect === 'python' ? `${a0}.upper()` : `${a0}.to_uppercase()`;
      }
      if (fnName === 'abs') {
        if (isDecimalSemType(t0) && dialect !== 'python') {
          const cmp = emitDecimalBinary('<', a0, dialect === 'rust' ? '"0".to_string()' : '"0"', dialect, flags);
          const neg = emitDecimalBinary('-', dialect === 'rust' ? '"0".to_string()' : '"0"', a0, dialect, flags);
          if (cmp !== null && neg !== null) {
            return dialect === 'ts' ? `(${cmp} ? ${neg} : ${a0})` : `(if ${cmp} { ${neg} } else { (${a0}).clone() })`;
          }
        }
        const zeroInt = options?.intMode === 'number' ? '0' : '0n';
        return dialect === 'ts' ? `(${a0} < ${zeroInt} ? -${a0} : ${a0})` : dialect === 'python' ? `abs(${a0})` : `(${a0}).abs()`;
      }
      if ((fnName === 'min' || fnName === 'max') && a1 !== undefined && a1 !== null) {
        const cmpOp = fnName === 'min' ? '<=' : '>=';
        if (isDecimalSemType(t0) && dialect !== 'python') {
          const cmp = emitDecimalBinary(cmpOp, a0, a1, dialect, flags);
          if (cmp !== null)
            return dialect === 'ts' ? `(${cmp} ? ${a0} : ${a1})` : `(if ${cmp} { (${a0}).clone() } else { (${a1}).clone() })`;
        }
        return dialect === 'ts'
          ? `(${a0} ${cmpOp} ${a1} ? ${a0} : ${a1})`
          : dialect === 'python'
            ? `${fnName}(${a0}, ${a1})`
            : `(${a0}).${fnName}(${a1})`;
      }
      if (fnName === 'is_ok') {
        return dialect === 'ts' ? `(${a0}.ok === true)` : dialect === 'python' ? `(${a0}.get("ok") is True)` : `${a0}.is_ok()`;
      }
      if (fnName === 'is_err') {
        return dialect === 'ts' ? `(${a0}.ok === false)` : dialect === 'python' ? `(${a0}.get("ok") is False)` : `${a0}.is_err()`;
      }
      return null;
    }
    default:
      return null;
  }
}
