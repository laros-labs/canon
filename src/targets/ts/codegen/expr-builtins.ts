import { needsBoxedOption } from '../../../core/ir/canonical.ts';
import type { IrExpr } from '../../../core/ir/types.ts';
import { optionDepth } from '../../../core/ir/unify.ts';
import { unwrapType, type SemType } from '../../../core/types.ts';
import { cloneCompileCtx, compareFnExprForType, type CompileContext } from './context.ts';
import { PREC_AND, PREC_EQ, PREC_LOWEST, PREC_NULLISH, PREC_POSTFIX, wrapPrec, type CompileExprFn } from './expr-binary.ts';
import { compileV06BuiltinCall } from './expr-builtins-v06.ts';
import { compileV09BuiltinCall } from './expr-v09.ts';
import { resolveTypeNameTS } from './names.ts';

/** Compiles a Canon builtin function call using lowered `IrExpr` argument types. */
export function compileBuiltinCall(
  name: string,
  args: readonly IrExpr[],
  resultType: SemType,
  ctx: CompileContext,
  compileExpr: CompileExprFn,
  parentPrec = PREC_LOWEST,
): string {
  const resU = unwrapType(resultType);
  switch (name) {
    case 'some': {
      const a0 = args[0]!;
      const elemCode = compileExpr(a0, ctx, parentPrec);
      const boxed = (resU.kind === 'option' && needsBoxedOption(resU.elem)) || needsBoxedOption(a0.type);
      return boxed ? `canonSome(${compileExpr(a0, ctx, PREC_LOWEST)})` : elemCode;
    }
    case 'ok':
      return `ok(${compileExpr(args[0]!, ctx)})`;
    case 'err':
      return `err(${compileExpr(args[0]!, ctx)})`;
    case 'is_ok':
      return `$isOk(${compileExpr(args[0]!, ctx)})`;
    case 'is_err':
      return `$isErr(${compileExpr(args[0]!, ctx)})`;
    case 'is_some': {
      const a0 = args[0]!;
      const at = unwrapType(a0.type);
      const boxed = at.kind === 'option' && needsBoxedOption(at.elem);
      return boxed ? `(${compileExpr(a0, ctx, PREC_POSTFIX)}.tag === "some")` : `((${compileExpr(a0, ctx, PREC_LOWEST)}) !== null)`;
    }
    case 'is_none': {
      const a0 = args[0]!;
      const at = unwrapType(a0.type);
      const boxed = at.kind === 'option' && needsBoxedOption(at.elem);
      return boxed ? `(${compileExpr(a0, ctx, PREC_POSTFIX)}.tag === "none")` : `((${compileExpr(a0, ctx, PREC_LOWEST)}) === null)`;
    }
    case 'bottom':
    case 'top': {
      const lt = args[0] !== undefined ? unwrapType(args[0].type) : undefined;
      if (lt?.kind === 'lattice' && lt.members.length > 0) {
        const idx = name === 'bottom' ? (lt.bottomOrdinal ?? 0) : (lt.topOrdinal ?? lt.members.length - 1);
        return `${JSON.stringify(lt.members[idx]!)} as const`;
      }
      return 'undefined';
    }
    case 'min':
    case 'max': {
      const lt = args[0]!.type.kind !== 'error' && args[0]!.type.kind !== 'never' ? args[0]!.type : resultType;
      const cmp = compareFnExprForType(lt, ctx);
      const a = compileExpr(args[0]!, ctx);
      const b = compileExpr(args[1]!, ctx);
      return name === 'min' ? `minVal(${a}, ${b}, ${cmp})` : `maxVal(${a}, ${b}, ${cmp})`;
    }
    case 'min_of':
    case 'max_of': {
      const colT = unwrapType(args[0]!.type);
      const elemT = colT.kind === 'set' || colT.kind === 'list' ? colT.elem : resultType;
      const cmp = compareFnExprForType(elemT, ctx);
      const col = compileExpr(args[0]!, ctx);
      const def = compileExpr(args[1]!, ctx);
      return name === 'min_of' ? `minOf(${col}, () => (${def}), ${cmp})` : `maxOf(${col}, () => (${def}), ${cmp})`;
    }
    case 'size':
      return `BigInt(${compileExpr(args[0]!, ctx, PREC_POSTFIX)}.length)`;
    case 'is_empty':
      return wrapPrec(`${compileExpr(args[0]!, ctx, PREC_POSTFIX)}.length === 0`, PREC_EQ, parentPrec);
    case 'len': {
      const at = unwrapType(args[0]!.type);
      if (at.kind === 'bytes') return `BigInt(${compileExpr(args[0]!, ctx, PREC_POSTFIX)}.byteLength)`;
      return at.kind === 'string'
        ? `BigInt([...${compileExpr(args[0]!, ctx, PREC_LOWEST)}].length)`
        : `BigInt(${compileExpr(args[0]!, ctx, PREC_POSTFIX)}.length)`;
    }
    case 'bytes_empty':
      return 'bytesEmpty()';
    case 'bytes_hex':
      return `bytesHex(${compileExpr(args[0]!, ctx, PREC_LOWEST)})`;
    case 'bytes_from_hex':
      return `bytesFromHex(${compileExpr(args[0]!, ctx, PREC_LOWEST)})`;
    case 'bytes_to_hex':
      return `bytesToHex(${compileExpr(args[0]!, ctx, PREC_LOWEST)})`;
    case 'byte_len':
      return `BigInt(${compileExpr(args[0]!, ctx, PREC_POSTFIX)}.byteLength)`;
    case 'bytes_concat':
      return `bytesConcat(${compileExpr(args[0]!, ctx, PREC_LOWEST)}, ${compileExpr(args[1]!, ctx, PREC_LOWEST)})`;
    case 'bytes_slice':
      return `bytesSlice(${compileExpr(args[0]!, ctx, PREC_LOWEST)}, ${compileExpr(args[1]!, ctx, PREC_LOWEST)}, ${compileExpr(args[2]!, ctx, PREC_LOWEST)})`;
    case 'declassify':
      return compileExpr(args[0]!, ctx, parentPrec);
    case 'contains':
      return `${compileExpr(args[0]!, ctx, PREC_POSTFIX)}.includes(${compileExpr(args[1]!, ctx, PREC_LOWEST)})`;
    case 'concat':
      return `[...${compileExpr(args[0]!, ctx, PREC_LOWEST)}, ...${compileExpr(args[1]!, ctx, PREC_LOWEST)}]`;
    case 'get': {
      const mt = unwrapType(args[0]!.type);
      const valT = mt.kind === 'map' ? mt.value : undefined;
      const helper = valT !== undefined && needsBoxedOption(valT) ? 'mapGetOpt' : 'mapGet';
      return `${helper}(${compileExpr(args[0]!, ctx, PREC_LOWEST)}, ${compileExpr(args[1]!, ctx, PREC_LOWEST)})`;
    }
    case 'put': {
      const mt = unwrapType(args[0]!.type);
      const keyT = mt.kind === 'map' ? mt.key : { kind: 'error' as const };
      return `mapPut(${compileExpr(args[0]!, ctx, PREC_LOWEST)}, ${compileExpr(args[1]!, ctx, PREC_LOWEST)}, ${compileExpr(args[2]!, ctx, PREC_LOWEST)}, ${compareFnExprForType(keyT, ctx)})`;
    }
    case 'remove':
      return `mapRemove(${compileExpr(args[0]!, ctx, PREC_LOWEST)}, ${compileExpr(args[1]!, ctx, PREC_LOWEST)})`;
    case 'keys': {
      const mt = unwrapType(args[0]!.type);
      const keyT = mt.kind === 'map' ? mt.key : { kind: 'error' as const };
      return `canonSort(${compileExpr(args[0]!, ctx, PREC_POSTFIX)}.map(([k]) => k), ${compareFnExprForType(keyT, ctx)})`;
    }
    case 'unwrap_or': {
      const ot = unwrapType(args[0]!.type);
      const elemT =
        ot.kind === 'option' && ot.elem.kind !== 'never' && ot.elem.kind !== 'error' && optionDepth(ot.elem) >= optionDepth(resultType)
          ? ot.elem
          : resultType;
      const boxed = elemT.kind !== 'error' && elemT.kind !== 'never' && needsBoxedOption(elemT);
      if (boxed) {
        const optCode = compileExpr(args[0]!, ctx, PREC_LOWEST);
        const fbCode = compileExpr(args[1]!, ctx, PREC_LOWEST);
        return `((_o) => _o.tag === 'some' ? _o.value : ${fbCode})(${optCode})`;
      }
      const optCode = compileExpr(args[0]!, ctx, PREC_EQ);
      const fbIsUnwrap = args[1]!.kind === 'builtin' && args[1]!.name === 'unwrap_or';
      const fbCode = compileExpr(args[1]!, ctx, fbIsUnwrap ? PREC_NULLISH : PREC_EQ);
      return wrapPrec(`${optCode} ?? ${fbCode}`, PREC_NULLISH, parentPrec);
    }
    case '__unwrap_some': {
      const ot = unwrapType(args[0]!.type);
      const elemT = ot.kind === 'option' && ot.elem.kind !== 'never' && ot.elem.kind !== 'error' ? ot.elem : resultType;
      const boxed = elemT.kind !== 'error' && elemT.kind !== 'never' && needsBoxedOption(elemT);
      const optTs = resolveTypeNameTS(args[0]!.type, ctx);
      const optCode = compileExpr(args[0]!, ctx, PREC_LOWEST);
      return boxed
        ? `((_o: ${optTs}) => { if (_o.tag !== 'some') throw new Error('Expected some option'); return _o.value; })(${optCode})`
        : `((_o: ${optTs}) => { if (_o === null) throw new Error('Expected non-null option'); return _o; })(${optCode})`;
    }
    case 'map_empty':
      return `([] as ${resolveTypeNameTS(resultType, ctx)})`;
    case 'live': {
      const argT = unwrapType(args[0]!.type);
      const arg = compileExpr(args[0]!, ctx, PREC_LOWEST);
      if (argT.kind === 'entity') {
        const prefix = argT.area !== ctx.area.areaName ? `imported.${argT.area}.` : '';
        return `${ctx.ctxVar}.state.${prefix}entities.${argT.name}.has(${arg})`;
      }
      return 'false';
    }
    case 'instances': {
      const u = args[0] !== undefined ? unwrapType(args[0].type) : undefined;
      if (u?.kind === 'entity') {
        const prefix = u.area !== ctx.area.areaName ? `imported.${u.area}.` : '';
        return `canonSort([...${ctx.ctxVar}.state.${prefix}entities.${u.name}.keys()], compareHandles)`;
      }
      if (u?.kind === 'atom') {
        const prefix = u.area !== ctx.area.areaName ? `imported.${u.area}.` : '';
        return `${ctx.ctxVar}.state.${prefix}atoms.${u.name}`;
      }
      return '([] as readonly never[])';
    }
    case 'next': {
      const nextVar = ctx.nextCtxVar ?? ctx.ctxVar;
      return compileExpr(args[0]!, cloneCompileCtx(ctx, { ctxVar: nextVar }), parentPrec);
    }
    case 'at': {
      const stateExpr = args[0];
      if (stateExpr !== undefined && stateExpr.kind === 'local') {
        const sVar = ctx.vars.get(stateExpr.name) ?? ctx.ctxVar;
        return compileExpr(args[1]!, cloneCompileCtx(ctx, { ctxVar: sVar }), parentPrec);
      }
      return compileExpr(args[1]!, ctx, parentPrec);
    }
    case 'once':
    case 'historically': {
      const slot = ctx.temporalSlots.get(args[0]!);
      if (slot !== undefined) {
        const memVar = ctx.memVar ?? '_mem';
        return wrapPrec(`${memVar}[${slot}] ?? false`, PREC_NULLISH, parentPrec);
      }
      return compileExpr(args[0]!, ctx, parentPrec);
    }
    case 'unchanged': {
      const nextVar = ctx.nextCtxVar ?? ctx.ctxVar;
      const checks: string[] = [];
      for (const a of args) {
        if (a.kind === 'state_field') {
          checks.push(`canonEq(${ctx.ctxVar}.state.state.${a.field}, ${nextVar}.state.state.${a.field})`);
        } else if (a.kind === 'type_ref') {
          const u = unwrapType(a.type);
          if (u.kind === 'entity') {
            checks.push(`entityPoolEqual(${ctx.ctxVar}.state.entities.${u.name}, ${nextVar}.state.entities.${u.name})`);
          }
        } else {
          const at = unwrapType(a.type);
          if (at.kind === 'entity') {
            const code = compileExpr(a, ctx, PREC_LOWEST);
            checks.push(
              `canonEq(${ctx.ctxVar}.state.entities.${at.name}.get(${code}) ?? null, ${nextVar}.state.entities.${at.name}.get(${code}) ?? null)`,
            );
          }
        }
      }
      if (checks.length === 0) return 'true';
      if (checks.length === 1) return checks[0]!;
      return wrapPrec(checks.join(' && '), PREC_AND, parentPrec);
    }
    default:
      return (
        compileV09BuiltinCall(name, args, resultType, ctx, compileExpr) ??
        compileV06BuiltinCall(name, args, resultType, ctx, compileExpr, parentPrec) ??
        'undefined'
      );
  }
}
