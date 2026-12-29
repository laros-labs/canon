import { bytesConcat, bytesSlice, bytesToHex, hexToBytes, isValidHexBytes } from '../expr/builtins-bytes.ts';
import { resolveNamedTypeRef, type AreaEnv, type ProgramEnv } from '../env.ts';
import type { IrArea, IrExpr } from '../ir/types.ts';
import { unwrapType, type SemType } from '../types.ts';
import { evalV06Builtin } from './builtins-v06.ts';
import { evalV09Builtin } from './eval-v09.ts';
import { evalIrBalancedPair, type EvalIrExprFn } from './hints.ts';
import {
  canonValueEquals,
  compareCanonValues,
  EvalAbortError,
  makeCanonMap,
  makeCanonSet,
  type CanonValue,
  type StateReaderHooks,
} from './values.ts';

/** Evaluates a Canon built-in function call on Core IR argument expressions. */
export function evalIrBuiltin(
  name: string,
  args: readonly IrExpr[],
  env: ReadonlyMap<string, CanonValue>,
  irArea: IrArea,
  area: AreaEnv,
  program: ProgramEnv,
  selfVal: CanonValue | undefined,
  depth: number,
  expectedHint: SemType | undefined,
  stateReader: StateReaderHooks | undefined,
  evalExpr?: EvalIrExprFn,
): CanonValue {
  if (evalExpr === undefined) {
    throw new EvalAbortError(`Builtin "${name}" requires an expression evaluator.`);
  }
  const ev = (e: IrExpr, hint?: SemType): CanonValue => evalExpr(e, env, irArea, area, program, selfVal, depth, stateReader, hint);
  const hintU = expectedHint !== undefined ? unwrapType(expectedHint) : undefined;

  switch (name) {
    case 'live': {
      if (stateReader === undefined) throw new EvalAbortError('live() requires state reader hooks.');
      const h = ev(args[0]!);
      if (h.kind !== 'handle') throw new EvalAbortError(`live() expects entity handle, got ${h.kind}.`);
      const argT = unwrapType(args[0]!.type);
      const targetArea = argT.kind === 'entity' || argT.kind === 'atom' ? argT.area : undefined;
      return { kind: 'bool', value: stateReader.isLive(h, targetArea) };
    }
    case 'instances':
    case 'scan_all': {
      if (stateReader === undefined) throw new EvalAbortError(`${name}() requires state reader hooks.`);
      const arg = args[0]!;
      const nameSeg = arg.kind === 'type_ref' ? arg.name : arg.kind === 'unresolved' ? arg.segments[arg.segments.length - 1]! : undefined;
      if (nameSeg === undefined) throw new EvalAbortError(`${name}() expects an entity or atom name.`);
      const targetArea = arg.kind === 'type_ref' ? arg.area : undefined;
      return makeCanonSet(stateReader.instancesOf(nameSeg, targetArea));
    }
    case 'next_seq': {
      if (stateReader?.nextSeq === undefined) throw new EvalAbortError('next_seq() requires an action/effect sequence allocator.');
      const arg = args[0];
      if (arg === undefined || arg.kind !== 'state_field') throw new EvalAbortError('next_seq() expects state.<field>.');
      return stateReader.nextSeq(arg.field);
    }
    case 'some':
      return { kind: 'option', value: ev(args[0]!, hintU?.kind === 'option' ? hintU.elem : undefined) };
    case 'ok':
      return { kind: 'result', ok: true, value: ev(args[0]!, hintU?.kind === 'result' ? hintU.ok : undefined) };
    case 'err':
      return { kind: 'result', ok: false, value: ev(args[0]!, hintU?.kind === 'result' ? hintU.err : undefined) };
    case 'is_ok': {
      const r = ev(args[0]!);
      return { kind: 'bool', value: r.kind === 'result' ? r.ok : true };
    }
    case 'is_err': {
      const r = ev(args[0]!);
      return { kind: 'bool', value: r.kind === 'result' ? !r.ok : false };
    }
    case 'is_some': {
      const o = ev(args[0]!);
      return { kind: 'bool', value: o.kind === 'option' && o.value !== null };
    }
    case 'is_none': {
      const o = ev(args[0]!);
      return { kind: 'bool', value: o.kind === 'option' && o.value === null };
    }
    case 'bottom':
    case 'top': {
      const arg = args[0]!;
      let lt: SemType | undefined;
      if (arg.kind === 'type_ref') {
        lt = unwrapType(arg.type);
      } else if (arg.kind === 'unresolved') {
        const ref =
          arg.segments.length === 2
            ? {
                area: { kind: 'ident' as const, name: arg.segments[0]!, span: arg.span },
                name: { kind: 'ident' as const, name: arg.segments[1]!, span: arg.span },
                span: arg.span,
              }
            : { name: { kind: 'ident' as const, name: arg.segments[0]!, span: arg.span }, span: arg.span };
        lt = unwrapType(resolveNamedTypeRef(area, program, ref, []));
      } else {
        throw new EvalAbortError(`${name} expects a lattice name.`);
      }
      if (lt.kind !== 'lattice' || lt.members.length === 0) {
        throw new EvalAbortError(`${name} requires a non-empty lattice.`);
      }
      const idx = name === 'bottom' ? (lt.bottomOrdinal ?? 0) : (lt.topOrdinal ?? lt.members.length - 1);
      return { kind: 'lattice', area: lt.area, name: lt.name, member: lt.members[idx]!, ordinal: idx };
    }
    case 'min':
    case 'max': {
      const [a, b] = evalIrBalancedPair(args[0]!, args[1]!, env, irArea, area, program, selfVal, depth, stateReader, evalExpr);
      const cmp = compareCanonValues(a, b);
      return name === 'min' ? (cmp <= 0 ? a : b) : cmp >= 0 ? a : b;
    }
    case 'min_of':
    case 'max_of': {
      const col = ev(args[0]!);
      if (col.kind !== 'set' && col.kind !== 'list') throw new EvalAbortError(`${name} expects Set or List.`);
      const items = col.elements;
      if (items.length === 0) return ev(args[1]!, expectedHint);
      let best = items[0]!;
      for (let i = 1; i < items.length; i++) {
        const cmp = compareCanonValues(items[i]!, best);
        if (name === 'min_of' ? cmp < 0 : cmp > 0) best = items[i]!;
      }
      return best;
    }
    case 'size':
    case 'is_empty': {
      const col = ev(args[0]!);
      if (col.kind !== 'set' && col.kind !== 'map') throw new EvalAbortError(`${name} expects Set or Map.`);
      const count = col.kind === 'set' ? col.elements.length : col.entries.length;
      return name === 'size' ? { kind: 'int', value: BigInt(count) } : { kind: 'bool', value: count === 0 };
    }
    case 'len': {
      const val = ev(args[0]!);
      if (val.kind === 'string') return { kind: 'int', value: BigInt([...val.value].length) };
      if (val.kind === 'bytes') return { kind: 'int', value: BigInt(val.value.length) };
      if (val.kind === 'list') return { kind: 'int', value: BigInt(val.elements.length) };
      throw new EvalAbortError(`len expects String, Bytes, or List, got ${val.kind}.`);
    }
    case 'declassify':
      return ev(args[0]!);
    case 'bytes_empty':
      return { kind: 'bytes', value: new Uint8Array(0) };
    case 'bytes_hex': {
      const s = ev(args[0]!);
      if (s.kind !== 'string' || !isValidHexBytes(s.value)) {
        throw new EvalAbortError('bytes_hex expects an even-length hex String.');
      }
      return { kind: 'bytes', value: hexToBytes(s.value) };
    }
    case 'bytes_from_hex': {
      const s = ev(args[0]!);
      if (s.kind !== 'string') throw new EvalAbortError('bytes_from_hex expects String.');
      if (!isValidHexBytes(s.value)) {
        return { kind: 'result', ok: false, value: { kind: 'string', value: `Invalid hex string "${s.value}".` } };
      }
      return { kind: 'result', ok: true, value: { kind: 'bytes', value: hexToBytes(s.value) } };
    }
    case 'bytes_to_hex': {
      const b = ev(args[0]!);
      if (b.kind !== 'bytes') throw new EvalAbortError('bytes_to_hex expects Bytes.');
      return { kind: 'string', value: bytesToHex(b.value) };
    }
    case 'byte_len': {
      const b = ev(args[0]!);
      if (b.kind !== 'bytes') throw new EvalAbortError('byte_len expects Bytes.');
      return { kind: 'int', value: BigInt(b.value.length) };
    }
    case 'bytes_concat': {
      const a = ev(args[0]!),
        b = ev(args[1]!);
      if (a.kind !== 'bytes' || b.kind !== 'bytes') throw new EvalAbortError('bytes_concat expects two Bytes values.');
      return { kind: 'bytes', value: bytesConcat(a.value, b.value) };
    }
    case 'bytes_slice': {
      const b = ev(args[0]!),
        s = ev(args[1]!),
        e = ev(args[2]!);
      if (b.kind !== 'bytes' || s.kind !== 'int' || e.kind !== 'int') {
        throw new EvalAbortError('bytes_slice expects (Bytes, Int, Int).');
      }
      return { kind: 'bytes', value: bytesSlice(b.value, Number(s.value), Number(e.value)) };
    }
    case 'contains': {
      const hay = ev(args[0]!),
        needle = ev(args[1]!);
      if (hay.kind !== 'string' || needle.kind !== 'string') throw new EvalAbortError('contains expects two Strings.');
      return { kind: 'bool', value: hay.value.includes(needle.value) };
    }
    case 'concat': {
      const a = ev(args[0]!),
        b = ev(args[1]!);
      if (a.kind !== 'list' || b.kind !== 'list') throw new EvalAbortError('concat expects two Lists.');
      return { kind: 'list', elements: [...a.elements, ...b.elements] };
    }
    case 'get': {
      const m = ev(args[0]!),
        k = ev(args[1]!);
      if (m.kind !== 'map') throw new EvalAbortError('get expects Map.');
      const hit = m.entries.find(e => canonValueEquals(e.key, k));
      return { kind: 'option', value: hit !== undefined ? hit.value : null };
    }
    case 'put': {
      const m = ev(args[0]!),
        k = ev(args[1]!),
        v = ev(args[2]!);
      if (m.kind !== 'map') throw new EvalAbortError('put expects Map.');
      return makeCanonMap([...m.entries, { key: k, value: v }]);
    }
    case 'remove': {
      const m = ev(args[0]!),
        k = ev(args[1]!);
      if (m.kind !== 'map') throw new EvalAbortError('remove expects Map.');
      return makeCanonMap(m.entries.filter(e => !canonValueEquals(e.key, k)));
    }
    case 'keys': {
      const m = ev(args[0]!);
      if (m.kind !== 'map') throw new EvalAbortError('keys expects Map.');
      return makeCanonSet(m.entries.map(e => e.key));
    }
    case 'unwrap_or': {
      const opt = ev(args[0]!);
      if (opt.kind !== 'option') throw new EvalAbortError('unwrap_or expects Option.');
      return opt.value !== null ? opt.value : ev(args[1]!);
    }
    case '__unwrap_some': {
      const opt = ev(args[0]!);
      if (opt.kind !== 'option' || opt.value === null) throw new EvalAbortError('__unwrap_some expects non-none Option.');
      return opt.value;
    }
    case 'map_empty':
      return makeCanonMap([]);
    default: {
      const v09 = evalV09Builtin(name, args, ev, expectedHint);
      if (v09 !== undefined) return v09;
      const v06 = evalV06Builtin(name, args, env, irArea, area, program, selfVal, depth, expectedHint, stateReader, evalExpr);
      if (v06 !== undefined) return v06;
      throw new EvalAbortError(`Unsupported built-in "${name}" in pure evaluator.`);
    }
  }
}
