/**
 * Compile-time `[pub] const` DAG acyclicity, purity, type, and refinement checker.
 *
 * Pure module (zero `node:` / `bun:` / `typescript` imports).
 */

import type { Expr } from '../ast.ts';
import { classifyConstDecl } from '../canon_core.rules.canon.ts';
import type { ConstDeclVerdict } from '../canon_core.types.canon.ts';
import type { Diagnostic } from '../diagnostics.ts';
import { addDiag, fileForSpan, type AreaEnv, type ConstInfo, type ProgramEnv } from '../env-state.ts';
import { indexOfCodePoints, sliceCodePoints } from '../eval/codepoint.ts';
import { bytesConcat, bytesSlice, bytesToHex, hexToBytes, isValidHexBytes } from '../expr/builtins-bytes.ts';
import { formatSemType, isSubtype, unwrapType, type SemType } from '../types.ts';

const ALLOWED_CONST_SCALAR_KINDS: ReadonlySet<SemType['kind']> = new Set([
  'error',
  'bool',
  'int',
  'string',
  'bytes',
  'decimal',
  'duration',
  'timestamp',
  'enum',
  'subset',
  'lattice',
  'refined',
]);

function isAllowedConstType(t: SemType): boolean {
  const u = unwrapType(t);
  if (ALLOWED_CONST_SCALAR_KINDS.has(u.kind)) return true;
  if (u.kind === 'list' || u.kind === 'set' || u.kind === 'option') return isAllowedConstType(u.elem);
  if (u.kind === 'tuple') return u.elems.every(isAllowedConstType);
  return false;
}

function collectConstRefs(expr: Expr, out: Set<string>): void {
  const rec = collectConstRefs;
  switch (expr.kind) {
    case 'ref':
      if (expr.name.segments.length === 1) out.add(expr.name.segments[0]!.name);
      else if (expr.name.segments.length === 2) out.add(`${expr.name.segments[0]!.name}::${expr.name.segments[1]!.name}`);
      return;
    case 'paren':
      rec(expr.inner, out);
      return;
    case 'unary':
      rec(expr.operand, out);
      return;
    case 'binary':
      rec(expr.left, out);
      rec(expr.right, out);
      return;
    case 'if':
      rec(expr.cond, out);
      rec(expr.thenExpr, out);
      rec(expr.elseExpr, out);
      return;
    case 'call':
      expr.args.forEach(a => rec(a, out));
      return;
    case 'list_lit':
    case 'set_lit':
    case 'tuple_lit':
      expr.elements.forEach(e => rec(e, out));
      return;
    default:
      return;
  }
}

type EvalOk = { readonly ok: true; readonly value: unknown };
type EvalErr = { readonly ok: false; readonly reason: string; readonly isRefinement?: boolean };
type EvalRes = EvalOk | EvalErr;

function evalConstExpr(
  expr: Expr,
  area: AreaEnv,
  program: ProgramEnv,
  resolveConst: (name: string) => EvalRes | undefined,
  resolveQualifiedConst?: (areaName: string, symName: string) => EvalRes | undefined,
): EvalRes {
  switch (expr.kind) {
    case 'paren':
      return evalConstExpr(expr.inner, area, program, resolveConst, resolveQualifiedConst);
    case 'bool':
      return { ok: true, value: expr.value };
    case 'int':
      return { ok: true, value: BigInt(expr.value) };
    case 'decimal':
      return { ok: true, value: { kind: 'decimal' as const, mantissa: BigInt(expr.unscaled), scale: expr.scale } };
    case 'string':
      return { ok: true, value: expr.value };
    case 'none':
      return { ok: true, value: null };
    case 'ref': {
      const segs = expr.name.segments;
      if (segs.length === 1) {
        const nm = segs[0]!.name;
        const fromConst = resolveConst(nm);
        if (fromConst !== undefined) return fromConst;
        const ctors = area.constructors.get(nm);
        if (ctors !== undefined && ctors.length === 1) {
          const c = ctors[0]!;
          if (c.kind === 'enum_member' || c.kind === 'lattice_rung') return { ok: true, value: c.name };
        }
        return { ok: false, reason: `Identifier "${nm}" is not a constant value.` };
      }
      const key = segs.map(s => s.name).join('::');
      const qc = area.qualifiedConstructors.get(key);
      if (qc !== undefined && (qc.kind === 'enum_member' || qc.kind === 'lattice_rung')) {
        return { ok: true, value: qc.name };
      }
      if (segs.length === 2) {
        const qRes = resolveQualifiedConst?.(segs[0]!.name, segs[1]!.name);
        if (qRes !== undefined) return qRes;
        return { ok: false, reason: `Qualified const "${key}" is not imported via "use" or is not a constant value.` };
      }
      return { ok: false, reason: `Qualified reference "${key}" is not a constant value.` };
    }
    case 'unary': {
      const op = evalConstExpr(expr.operand, area, program, resolveConst, resolveQualifiedConst);
      if (!op.ok) return op;
      if (expr.op === '-' && typeof op.value === 'bigint') return { ok: true, value: -op.value };
      if (
        expr.op === '-' &&
        typeof op.value === 'object' &&
        op.value !== null &&
        'kind' in op.value &&
        (op.value as { kind: string }).kind === 'decimal'
      ) {
        const d = op.value as { kind: 'decimal'; mantissa: bigint; scale: number };
        return { ok: true, value: { kind: 'decimal' as const, mantissa: -d.mantissa, scale: d.scale } };
      }
      if (expr.op === 'not' && typeof op.value === 'boolean') return { ok: true, value: !op.value };
      return { ok: false, reason: `Unsupported const unary operator "${expr.op}".` };
    }
    case 'binary': {
      const l = evalConstExpr(expr.left, area, program, resolveConst, resolveQualifiedConst);
      if (!l.ok) return l;
      const r = evalConstExpr(expr.right, area, program, resolveConst, resolveQualifiedConst);
      if (!r.ok) return r;
      if (typeof l.value === 'bigint' && typeof r.value === 'bigint') {
        switch (expr.op) {
          case '+': return { ok: true, value: l.value + r.value };
          case '-': return { ok: true, value: l.value - r.value };
          case '*': return { ok: true, value: l.value * r.value };
          case '==': return { ok: true, value: l.value === r.value };
          case '!=': return { ok: true, value: l.value !== r.value };
          case '<': return { ok: true, value: l.value < r.value };
          case '<=': return { ok: true, value: l.value <= r.value };
          case '>': return { ok: true, value: l.value > r.value };
          case '>=': return { ok: true, value: l.value >= r.value };
          default: break;
        }
      }
      if (typeof l.value === 'boolean' && typeof r.value === 'boolean') {
        if (expr.op === 'and') return { ok: true, value: l.value && r.value };
        if (expr.op === 'or') return { ok: true, value: l.value || r.value };
        if (expr.op === 'implies') return { ok: true, value: !l.value || r.value };
        if (expr.op === '==') return { ok: true, value: l.value === r.value };
        if (expr.op === '!=') return { ok: true, value: l.value !== r.value };
      }
      if (typeof l.value === 'string' && typeof r.value === 'string') {
        if (expr.op === '+') return { ok: true, value: l.value + r.value };
        if (expr.op === '==') return { ok: true, value: l.value === r.value };
        if (expr.op === '!=') return { ok: true, value: l.value !== r.value };
      }
      return { ok: false, reason: `Unsupported const binary expression "${expr.op}".` };
    }
    case 'if': {
      const c = evalConstExpr(expr.cond, area, program, resolveConst, resolveQualifiedConst);
      if (!c.ok) return c;
      if (typeof c.value !== 'boolean') return { ok: false, reason: 'Const if condition must evaluate to Bool.' };
      return evalConstExpr(c.value ? expr.thenExpr : expr.elseExpr, area, program, resolveConst, resolveQualifiedConst);
    }
    case 'list_lit':
    case 'tuple_lit': {
      const items: unknown[] = [];
      for (const el of expr.elements) {
        const res = evalConstExpr(el, area, program, resolveConst, resolveQualifiedConst);
        if (!res.ok) return res;
        items.push(res.value);
      }
      return { ok: true, value: items };
    }
    case 'set_lit': {
      const items = new Set<unknown>();
      for (const el of expr.elements) {
        const res = evalConstExpr(el, area, program, resolveConst, resolveQualifiedConst);
        if (!res.ok) return res;
        items.add(res.value);
      }
      return { ok: true, value: items };
    }
    case 'builtin':
    case 'call': {
      let fn: string;
      if (expr.kind === 'builtin') {
        fn = expr.name;
      } else {
        if (expr.callee.kind !== 'ref' || expr.callee.name.segments.length !== 1) {
          return { ok: false, reason: 'Only pure constant builtins are allowed in const initializers.' };
        }
        fn = expr.callee.name.segments[0]!.name;
      }
      const args: unknown[] = [];
      for (const a of expr.args) {
        const res = evalConstExpr(a, area, program, resolveConst, resolveQualifiedConst);
        if (!res.ok) return res;
        args.push(res.value);
      }
      switch (fn) {
        case 'bytes_empty':
          return args.length === 0 ? { ok: true, value: new Uint8Array(0) } : { ok: false, reason: 'bytes_empty takes 0 arguments.' };
        case 'bytes_hex':
          if (args.length !== 1 || typeof args[0] !== 'string') return { ok: false, reason: 'bytes_hex requires a const String.' };
          if (!isValidHexBytes(args[0])) return { ok: false, reason: `Invalid hex literal "${args[0]}".`, isRefinement: true };
          return { ok: true, value: hexToBytes(args[0]) };
        case 'bytes_to_hex':
          if (args.length !== 1 || !(args[0] instanceof Uint8Array)) return { ok: false, reason: 'bytes_to_hex requires Bytes.' };
          return { ok: true, value: bytesToHex(args[0]) };
        case 'byte_len':
          if (args.length !== 1 || !(args[0] instanceof Uint8Array)) return { ok: false, reason: 'byte_len requires Bytes.' };
          return { ok: true, value: BigInt(args[0].length) };
        case 'len':
          if (args.length !== 1) return { ok: false, reason: 'len takes 1 argument.' };
          if (args[0] instanceof Uint8Array) return { ok: true, value: BigInt(args[0].length) };
          if (typeof args[0] === 'string') return { ok: true, value: BigInt([...args[0]].length) };
          if (Array.isArray(args[0])) return { ok: true, value: BigInt(args[0].length) };
          return { ok: false, reason: 'len requires Bytes, String, or List.' };
        case 'bytes_concat':
          if (args.length !== 2 || !(args[0] instanceof Uint8Array) || !(args[1] instanceof Uint8Array)) {
            return { ok: false, reason: 'bytes_concat requires two Bytes arguments.' };
          }
          return { ok: true, value: bytesConcat(args[0], args[1]) };
        case 'bytes_slice':
          if (args.length !== 3 || !(args[0] instanceof Uint8Array) || typeof args[1] !== 'bigint' || typeof args[2] !== 'bigint') {
            return { ok: false, reason: 'bytes_slice requires (Bytes, Int, Int).' };
          }
          return { ok: true, value: bytesSlice(args[0], Number(args[1]), Number(args[2])) };
        case 'concat_str':
          if (args.every(a => typeof a === 'string')) return { ok: true, value: args.join('') };
          return { ok: false, reason: 'concat_str requires String arguments.' };
        case 'int_to_str':
          if (args.length === 1 && typeof args[0] === 'bigint') return { ok: true, value: args[0].toString() };
          return { ok: false, reason: 'int_to_str requires an Int argument.' };
        case 'slice_str':
          if (args.length === 3 && typeof args[0] === 'string' && typeof args[1] === 'bigint' && typeof args[2] === 'bigint') {
            return { ok: true, value: sliceCodePoints(args[0], args[1], args[2]) };
          }
          return { ok: false, reason: 'slice_str requires (String, Int, Int).' };
        case 'join_str':
          if (args.length === 2 && Array.isArray(args[0]) && args[0].every(x => typeof x === 'string') && typeof args[1] === 'string') {
            return { ok: true, value: args[0].join(args[1]) };
          }
          return { ok: false, reason: 'join_str requires (List<String>, String).' };
        case 'index_of_str':
          if (
            (args.length === 2 || (args.length === 3 && typeof args[2] === 'bigint')) &&
            typeof args[0] === 'string' &&
            typeof args[1] === 'string'
          ) {
            return { ok: true, value: indexOfCodePoints(args[0], args[1], args.length === 3 ? (args[2] as bigint) : 0n) };
          }
          return { ok: false, reason: 'index_of_str requires (String, String[, Int]).' };
        case 'some':
          return args.length === 1 ? { ok: true, value: args[0] } : { ok: false, reason: 'some takes 1 argument.' };
        case 'decimal_from_int':
          if (args.length === 2 && typeof args[0] === 'bigint' && typeof args[1] === 'bigint') {
            if (args[1] < 0n || args[1] > 38n) {
              return { ok: false, reason: `decimal_from_int scale (${args[1]}) must be between 0 and 38.`, isRefinement: true };
            }
            const s = Number(args[1]);
            const factor = 10n ** BigInt(s);
            return { ok: true, value: { kind: 'decimal' as const, mantissa: args[0] * factor, scale: s } };
          }
          return { ok: false, reason: 'decimal_from_int requires (Int, Int).' };
        case 'round_decimal':
          if (args.length >= 2 && typeof args[1] === 'bigint') {
            if (args[1] < 0n || args[1] > 38n) {
              return { ok: false, reason: `round_decimal scale (${args[1]}) must be between 0 and 38.`, isRefinement: true };
            }
            const d = args[0];
            if (typeof d === 'object' && d !== null && 'kind' in d && d.kind === 'decimal' && 'mantissa' in d && 'scale' in d) {
              const targetScale = Number(args[1]);
              const srcScale = Number(d.scale);
              const mant = d.mantissa as bigint;
              if (targetScale === srcScale) return { ok: true, value: { kind: 'decimal' as const, mantissa: mant, scale: targetScale } };
              if (targetScale > srcScale) {
                return { ok: true, value: { kind: 'decimal' as const, mantissa: mant * 10n ** BigInt(targetScale - srcScale), scale: targetScale } };
              }
              const div = 10n ** BigInt(srcScale - targetScale);
              return { ok: true, value: { kind: 'decimal' as const, mantissa: mant / div, scale: targetScale } };
            }
          }
          return { ok: false, reason: 'round_decimal requires (Decimal, Int, ...).' };
        case 'duration_of':
          if (args.length === 1 && typeof args[0] === 'bigint') return { ok: true, value: { kind: 'duration' as const, ticks: args[0] } };
          return { ok: false, reason: 'duration_of requires Int.' };
        case 'timestamp_of':
          if (args.length === 1 && typeof args[0] === 'bigint') return { ok: true, value: { kind: 'timestamp' as const, ticks: args[0] } };
          return { ok: false, reason: 'timestamp_of requires Int.' };
        case 'ticks_of':
          if (args.length === 1 && typeof args[0] === 'object' && args[0] !== null && 'ticks' in args[0]) {
            return { ok: true, value: (args[0] as { ticks: bigint }).ticks };
          }
          return { ok: false, reason: 'ticks_of requires Timestamp or Duration.' };
        default:
          return { ok: false, reason: `Call to "${fn}" is not permitted in a const initializer.` };
      }
    }
    case 'self':
      return resolveConst('__self__') ?? { ok: false, reason: 'Unexpected self outside refined_alias where predicate.' };
    default:
      return { ok: false, reason: `Expression kind "${expr.kind}" is not a constant initializer.` };
  }
}

function satisfiesConstTypeRefinement(
  val: unknown,
  t: SemType,
  area: AreaEnv,
  program: ProgramEnv,
  evalRef?: (info: ConstInfo, ownerArea: AreaEnv) => EvalRes,
): boolean {
  if (t.kind === 'refined_alias') {
    if (!satisfiesConstTypeRefinement(val, t.base, area, program, evalRef)) return false;
    const ownerArea = program.areas.get(t.area) ?? area;
    const pred = evalConstExpr(
      t.where,
      ownerArea,
      program,
      name => {
        if (name === '__self__') return { ok: true, value: val };
        const localC = ownerArea.consts?.get(name);
        if (localC !== undefined) {
          if (localC.resolvedValue !== undefined) return { ok: true, value: localC.resolvedValue };
          return evalRef?.(localC, ownerArea);
        }
        const impC = ownerArea.importedConsts?.get(name);
        if (impC !== undefined) {
          if (impC.resolvedValue !== undefined) return { ok: true, value: impC.resolvedValue };
          const impArea = program.areas.get(impC.area);
          return impArea !== undefined ? evalRef?.(impC, impArea) : undefined;
        }
        return undefined;
      },
      (depName, symName) => {
        if (depName === ownerArea.areaName) {
          const c = ownerArea.consts?.get(symName);
          if (c !== undefined) return c.resolvedValue !== undefined ? { ok: true, value: c.resolvedValue } : evalRef?.(c, ownerArea);
          return undefined;
        }
        const impC = ownerArea.importedConsts?.get(symName);
        if (impC !== undefined && impC.area === depName) {
          if (impC.resolvedValue !== undefined) return { ok: true, value: impC.resolvedValue };
          const depArea = program.areas.get(depName);
          return depArea !== undefined ? evalRef?.(impC, depArea) : undefined;
        }
        return undefined;
      },
    );
    return pred.ok && pred.value === true;
  }
  const u = unwrapType(t);
  if (u.kind === 'error') return true;
  if (u.kind === 'refined') {
    if (u.base === 'int' && typeof val === 'bigint') return val >= BigInt(u.min) && val <= BigInt(u.max);
    if (u.base === 'string' && typeof val === 'string') return val.length >= u.min && val.length <= u.max;
    return false;
  }
  if (u.kind === 'bytes') {
    if (!(val instanceof Uint8Array)) return false;
    return u.lenBounds === undefined || (val.length >= u.lenBounds.min && val.length <= u.lenBounds.max);
  }
  if (u.kind === 'list') {
    if (!Array.isArray(val)) return false;
    if (u.lenBounds !== undefined && (val.length < u.lenBounds.min || val.length > u.lenBounds.max)) return false;
    return val.every(el => satisfiesConstTypeRefinement(el, u.elem, area, program, evalRef));
  }
  if (u.kind === 'set') {
    if (!(val instanceof Set)) return false;
    for (const el of val) if (!satisfiesConstTypeRefinement(el, u.elem, area, program, evalRef)) return false;
    return true;
  }
  if (u.kind === 'option') {
    return val === null || satisfiesConstTypeRefinement(val, u.elem, area, program, evalRef);
  }
  if (u.kind === 'tuple') {
    return (
      Array.isArray(val) &&
      val.length === u.elems.length &&
      val.every((el, i) => satisfiesConstTypeRefinement(el, u.elems[i]!, area, program, evalRef))
    );
  }
  if (u.kind === 'int') return typeof val === 'bigint';
  if (u.kind === 'bool') return typeof val === 'boolean';
  if (u.kind === 'string') return typeof val === 'string';
  if (u.kind === 'decimal') {
    if (typeof val !== 'object' || val === null || !('kind' in val) || !('scale' in val)) return false;
    return val.kind === 'decimal' && typeof val.scale === 'number' && val.scale <= u.scale;
  }
  if (u.kind === 'duration') return typeof val === 'object' && val !== null && (val as { kind?: string }).kind === 'duration';
  if (u.kind === 'timestamp') return typeof val === 'object' && val !== null && (val as { kind?: string }).kind === 'timestamp';
  return true;
}

/** Validates and folds all `const` declarations in `area` using `classifyConstDecl`. */
export function checkAreaConsts(area: AreaEnv, program: ProgramEnv, diags: Diagnostic[]): void {
  const consts = area.consts;
  if (consts === undefined || consts.size === 0) return;

  const visiting = new Set<string>();
  const done = new Set<string>();
  const emitVerdict = (info: ConstInfo, verdict: ConstDeclVerdict, msg: string): void => {
    if (verdict === 'const_reject_e231') addDiag(diags, 'E231', fileForSpan(area, info.decl.span), info.decl.span, msg, { area: area.areaName });
    else if (verdict === 'const_reject_e205') addDiag(diags, 'E205', fileForSpan(area, info.decl.span), info.decl.span, msg, { area: area.areaName });
  };

  const evaluate = (info: ConstInfo, ownerArea: AreaEnv): EvalRes => {
    const key = `${info.area}::${info.name}`;
    if (done.has(key)) {
      return info.resolvedValue !== undefined ? { ok: true, value: info.resolvedValue } : { ok: false, reason: `Const "${info.name}" failed evaluation.` };
    }
    if (visiting.has(key)) {
      return { ok: false, reason: `Cycle detected involving const "${info.name}".` };
    }
    visiting.add(key);
    if (!isAllowedConstType(info.type)) {
      addDiag(diags, 'E231', fileForSpan(ownerArea, info.decl.type.span), info.decl.type.span, `Type "${formatSemType(info.type)}" is not permitted for const "${info.name}".`, { area: ownerArea.areaName });
      visiting.delete(key);
      done.add(key);
      return { ok: false, reason: 'disallowed type' };
    }
    const refs = new Set<string>();
    collectConstRefs(info.decl.value, refs);
    let hasCycle = false;
    for (const r of refs) {
      if (r.includes('::')) {
        if (visiting.has(r)) hasCycle = true;
      } else {
        const localT = ownerArea.consts?.get(r);
        const impT = ownerArea.importedConsts?.get(r);
        const resolvedT = localT ?? impT;
        if (resolvedT !== undefined && visiting.has(`${resolvedT.area}::${resolvedT.name}`)) hasCycle = true;
      }
    }
    if (hasCycle) {
      emitVerdict(info, classifyConstDecl(true, true, true), `Cyclic const dependency in "${info.name}".`);
      visiting.delete(key);
      done.add(key);
      return { ok: false, reason: 'cycle' };
    }
    const res = evalConstExpr(
      info.decl.value,
      ownerArea,
      program,
      name => {
        const localTarget = ownerArea.consts?.get(name);
        if (localTarget !== undefined) return evaluate(localTarget, ownerArea);
        const impTarget = ownerArea.importedConsts?.get(name);
        if (impTarget !== undefined) {
          const impArea = program.areas.get(impTarget.area);
          if (impArea !== undefined) return evaluate(impTarget, impArea);
        }
        return undefined;
      },
      (depName, symName) => {
        if (depName === ownerArea.areaName) {
          const localConst = ownerArea.consts?.get(symName);
          return localConst !== undefined ? evaluate(localConst, ownerArea) : undefined;
        }
        const impConst = ownerArea.importedConsts?.get(symName);
        if (impConst !== undefined && impConst.area === depName) {
          const depArea = program.areas.get(depName);
          return depArea !== undefined ? evaluate(impConst, depArea) : undefined;
        }
        return undefined;
      },
    );
    visiting.delete(key);
    done.add(key);
    if (!res.ok) {
      if (res.isRefinement) {
        emitVerdict(info, classifyConstDecl(true, false, false), `Const "${info.name}" refinement check failed: ${res.reason}`);
      } else {
        emitVerdict(info, classifyConstDecl(false, false, true), `Const "${info.name}" initializer is not constant: ${res.reason}`);
      }
      return res;
    }
    const refinedOk = satisfiesConstTypeRefinement(res.value, info.type, ownerArea, program, evaluate);
    const verdict = classifyConstDecl(true, false, refinedOk);
    if (verdict !== 'const_ok') {
      emitVerdict(info, verdict, `Const "${info.name}" value violates declared type/refinement ${formatSemType(info.type)}.`);
      return { ok: false, reason: 'refinement failed', isRefinement: true };
    }
    info.resolvedValue = res.value;
    if (typeof res.value === 'bigint' && isSubtype(info.type, { kind: 'int' })) {
      const n = Number(res.value);
      if (Number.isSafeInteger(n)) {
        info.intValue = n;
        ownerArea.constInts?.set(info.name, n);
      }
    }
    return res;
  };

  for (const info of consts.values()) {
    evaluate(info, area);
  }
}

/**
 * Diagnostic-free evaluation of a local or `use`-imported `Int` const for resolver-time bounds
 * such as `rec type ... depth MAX_DEPTH`. Cycle-safe; invalid/non-Int/unresolved refs return `undefined`
 * so `checkRecTypes` emits `E227` while `checkAreaConsts` remains the single emitter for const diagnostics.
 */
export function resolveConstIntValue(area: AreaEnv, program: ProgramEnv, name: string): number | undefined {
  const visiting = new Set<string>();
  const evalInfo = (info: ConstInfo, ownerArea: AreaEnv): EvalRes => {
    if (info.intValue !== undefined) return { ok: true, value: BigInt(info.intValue) };
    if (typeof info.resolvedValue === 'bigint') return { ok: true, value: info.resolvedValue };
    const key = `${info.area}::${info.name}`;
    if (visiting.has(key)) return { ok: false, reason: 'cycle' };
    visiting.add(key);
    const res = evalConstExpr(
      info.decl.value,
      ownerArea,
      program,
      refName => {
        const local = ownerArea.consts?.get(refName);
        if (local !== undefined) return evalInfo(local, ownerArea);
        const imp = ownerArea.importedConsts?.get(refName);
        if (imp !== undefined) {
          const impArea = program.areas.get(imp.area);
          if (impArea !== undefined) return evalInfo(imp, impArea);
        }
        return undefined;
      },
      (depName, symName) => {
        if (depName === ownerArea.areaName) {
          const local = ownerArea.consts?.get(symName);
          return local !== undefined ? evalInfo(local, ownerArea) : undefined;
        }
        const imp = ownerArea.importedConsts?.get(symName);
        if (imp !== undefined && imp.area === depName) {
          const depArea = program.areas.get(depName);
          return depArea !== undefined ? evalInfo(imp, depArea) : undefined;
        }
        return undefined;
      },
    );
    visiting.delete(key);
    return res;
  };

  const target = area.consts?.get(name) ?? area.importedConsts?.get(name);
  if (target === undefined) return undefined;
  const ownerArea = program.areas.get(target.area);
  if (ownerArea === undefined) return undefined;
  const res = evalInfo(target, ownerArea);
  if (!res.ok || typeof res.value !== 'bigint') return undefined;
  const n = Number(res.value);
  return Number.isSafeInteger(n) ? n : undefined;
}
