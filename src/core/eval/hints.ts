import { lookupType, resolveConstructor, type AreaEnv, type ProgramEnv } from '../env.ts';
import type { IrArea, IrExpr } from '../ir/types.ts';
import type { SemType } from '../types.ts';
import { EvalAbortError, type CanonValue, type StateReaderHooks } from './values.ts';

export type EvalIrExprFn = (
  expr: IrExpr,
  env: ReadonlyMap<string, CanonValue>,
  irArea: IrArea,
  area: AreaEnv,
  program: ProgramEnv,
  selfVal?: CanonValue,
  depth?: number,
  stateReader?: StateReaderHooks,
  expectedHint?: SemType,
) => CanonValue;

/** Derives a contextual `SemType` hint from an evaluated `CanonValue`, if structural. */
export function canonValueToSemTypeHint(v: CanonValue, area: AreaEnv, program: ProgramEnv): SemType | undefined {
  switch (v.kind) {
    case 'enum':
      return program.areas.get(v.area)?.types.get(v.name)?.semType ?? { kind: 'enum', area: v.area, name: v.name, members: [v.member] };
    case 'lattice':
      return program.areas.get(v.area)?.types.get(v.name)?.semType ?? { kind: 'lattice', area: v.area, name: v.name, members: [v.member] };
    case 'union':
      return lookupType(area, v.typeName)?.semType;
    case 'set':
      if (v.elements.length > 0) {
        const elem = canonValueToSemTypeHint(v.elements[0]!, area, program);
        if (elem !== undefined) return { kind: 'set', elem };
      }
      return undefined;
    case 'list':
      if (v.elements.length > 0) {
        const elem = canonValueToSemTypeHint(v.elements[0]!, area, program);
        if (elem !== undefined) return { kind: 'list', elem };
      }
      return undefined;
    case 'option':
      if (v.value !== null) {
        const elem = canonValueToSemTypeHint(v.value, area, program);
        if (elem !== undefined) return { kind: 'option', elem };
      }
      return undefined;
    case 'result': {
      const inner = canonValueToSemTypeHint(v.value, area, program);
      if (inner !== undefined) {
        return v.ok ? { kind: 'result', ok: inner, err: { kind: 'never' } } : { kind: 'result', ok: { kind: 'never' }, err: inner };
      }
      return undefined;
    }
    default:
      return undefined;
  }
}

/** Infers a full `SemType` for a `CanonValue` (used to populate `LowerContext` vars). */
export function canonValueToSemType(v: CanonValue, area: AreaEnv, program: ProgramEnv): SemType {
  const hint = canonValueToSemTypeHint(v, area, program);
  if (hint !== undefined) return hint;
  switch (v.kind) {
    case 'unit':
      return { kind: 'unit' };
    case 'bool':
      return { kind: 'bool' };
    case 'int':
      return { kind: 'int' };
    case 'string':
      return { kind: 'string' };
    case 'handle':
      return lookupType(area, v.entityKind)?.semType ?? { kind: 'error' };
    case 'record': {
      if (v.typeName !== undefined) {
        const entry = lookupType(area, v.typeName);
        if (entry !== undefined) return entry.semType;
      }
      const fields = new Map<string, SemType>();
      for (const f of v.fields) fields.set(f.name, canonValueToSemType(f.value, area, program));
      return { kind: 'record', area: area.areaName, fields };
    }
    case 'option':
      return { kind: 'option', elem: { kind: 'never' } };
    case 'result':
      return v.ok
        ? { kind: 'result', ok: canonValueToSemType(v.value, area, program), err: { kind: 'never' } }
        : { kind: 'result', ok: { kind: 'never' }, err: canonValueToSemType(v.value, area, program) };
    case 'set':
      return { kind: 'set', elem: { kind: 'never' } };
    case 'list':
      return { kind: 'list', elem: { kind: 'never' } };
    case 'map':
      return v.entries.length > 0
        ? {
            kind: 'map',
            key: canonValueToSemType(v.entries[0]!.key, area, program),
            value: canonValueToSemType(v.entries[0]!.value, area, program),
          }
        : { kind: 'map', key: { kind: 'never' }, value: { kind: 'never' } };
    default:
      return { kind: 'error' };
  }
}

/** Returns `true` if `expr` is an unresolved constructor or collection of unresolved items. */
export function isIrPotentiallyAmbiguous(expr: IrExpr): boolean {
  if (expr.kind === 'paren' || expr.kind === 'labeled') {
    return isIrPotentiallyAmbiguous(expr.kind === 'paren' ? expr.inner : expr.expr);
  }
  if (expr.kind === 'unresolved') return true;
  if (expr.kind === 'set_lit' || expr.kind === 'list_lit') {
    return expr.elements.every(isIrPotentiallyAmbiguous);
  }
  return false;
}

/** Evaluates two expressions, propagating a runtime type hint when one side is ambiguous. */
export function evalIrBalancedPair(
  leftExpr: IrExpr,
  rightExpr: IrExpr,
  env: ReadonlyMap<string, CanonValue>,
  irArea: IrArea,
  area: AreaEnv,
  program: ProgramEnv,
  selfVal: CanonValue | undefined,
  depth: number,
  stateReader: StateReaderHooks | undefined,
  evalExpr: EvalIrExprFn,
): readonly [CanonValue, CanonValue] {
  const leftAmb = isIrPotentiallyAmbiguous(leftExpr);
  const rightAmb = isIrPotentiallyAmbiguous(rightExpr);
  if (leftAmb && !rightAmb) {
    const r = evalExpr(rightExpr, env, irArea, area, program, selfVal, depth, stateReader);
    const hint = canonValueToSemTypeHint(r, area, program);
    return [evalExpr(leftExpr, env, irArea, area, program, selfVal, depth, stateReader, hint), r];
  }
  const l = evalExpr(leftExpr, env, irArea, area, program, selfVal, depth, stateReader);
  const hint = canonValueToSemTypeHint(l, area, program);
  return [l, evalExpr(rightExpr, env, irArea, area, program, selfVal, depth, stateReader, hint)];
}

/** Resolves an ambiguous constructor `segments` using runtime `expectedHint`. */
export function resolveUnresolvedConstructor(
  segments: readonly string[],
  span: IrExpr['span'],
  area: AreaEnv,
  program: ProgramEnv,
  expectedHint?: SemType,
): CanonValue {
  const qname = { kind: 'qname' as const, segments: segments.map(name => ({ kind: 'ident' as const, name, span })), span };
  const ctor = resolveConstructor(area, program, qname, expectedHint);
  if (ctor.entry === undefined) {
    throw new EvalAbortError(ctor.error ?? `Cannot resolve constructor "${segments.join('::')}".`);
  }
  const c = ctor.entry;
  if (c.kind === 'enum_member') {
    const members = c.type.kind === 'enum' ? c.type.members : [];
    const ordinal = members.indexOf(c.name);
    const intValue = c.type.kind === 'enum' ? c.type.intValues?.get(c.name) : undefined;
    return {
      kind: 'enum',
      area: c.area,
      name: c.enumName,
      member: c.name,
      ordinal: ordinal >= 0 ? ordinal : 0,
      ...(intValue !== undefined ? { intValue } : {}),
    };
  }
  if (c.kind === 'lattice_rung') {
    const members = c.type.kind === 'lattice' ? c.type.members : [];
    const ordinal = members.indexOf(c.name);
    return { kind: 'lattice', area: c.area, name: c.latticeName, member: c.name, ordinal: ordinal >= 0 ? ordinal : 0 };
  }
  const variants = c.unionType.kind === 'union' ? [...c.unionType.variants.keys()] : [];
  const ordinal = variants.indexOf(c.name);
  return { kind: 'union', typeName: c.unionName, variant: c.name, ordinal: ordinal >= 0 ? ordinal : 0, args: [] };
}
