/**
 * Target-independent ExecutionPlan lowering for Canon 0.9 Semantic Consolidation (T1/T3).
 *
 * Collects declaration-order enum/lattice/subset descriptors across reachable areas,
 * evaluates every closed default expression once in Core, populates full usedOps,
 * and exposes `lowerAndValidateExecution` backed by `validatePlan`.
 */

import type { Span } from '../diagnostics.ts';
import type { AreaEnv, ProgramEnv } from '../env.ts';
import { evalIrExpr } from '../eval/ir-exec.ts';
import type { CanonValue } from '../eval/values.ts';
import { compareCodePoints } from '../tokens.ts';
import type { SemType } from '../types.ts';
import { getOrLowerArea, lowerProgram } from './lower.ts';
import { lowerExpr, type LowerContext } from './lower-expr.ts';
import { collectUsedOps, detectGhostLeak } from './plan-ops.ts';
import type {
  ClosedDefaultEntry,
  EnumOrderDescriptor,
  ExecutionPlan,
  PlanSourceRef,
  TargetCapabilitySet,
  ValidationPlanResult,
} from './plan-types.ts';
import { validatePlan } from './plan-validate.ts';
import { collectProgramGhostSymbols } from './strip-ghost-symbols.ts';
import { stripGhostIr } from './strip-ghost.ts';
import type { IrArea, IrExpr, IrProgram } from './types.ts';

function dualFnv1aHex(input: string): string {
  let h1 = 0x811c9dc5,
    h2 = 0x9e3779b1;
  for (let i = 0; i < input.length; i++) {
    const ch = input.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ ch ^ ((i & 0xff) + 0x55), 0x01000193) >>> 0;
  }
  return `v1:${h1.toString(16).padStart(8, '0')}${h2.toString(16).padStart(8, '0')}`;
}

function stableSerializeValue(val: CanonValue | undefined): unknown {
  if (val === undefined) return null;
  switch (val.kind) {
    case 'int':
      return { kind: 'int', value: val.value.toString() };
    case 'decimal':
      return { kind: 'decimal', mantissa: val.mantissa.toString(), scale: val.scale };
    case 'timestamp':
    case 'duration':
      return { kind: val.kind, ticks: val.ticks.toString() };
    case 'interval':
      return { kind: 'interval', start: stableSerializeValue(val.start), end: stableSerializeValue(val.end) };
    case 'option':
      return { kind: 'option', value: val.value === null ? null : stableSerializeValue(val.value) };
    case 'result':
      return { kind: 'result', ok: val.ok, value: stableSerializeValue(val.value) };
    case 'set':
    case 'list':
    case 'tuple':
      return { kind: val.kind, elements: val.elements.map(stableSerializeValue) };
    case 'map':
      return { kind: 'map', entries: val.entries.map(e => [stableSerializeValue(e.key), stableSerializeValue(e.value)]) };
    case 'record':
      return {
        kind: 'record',
        ...(val.typeName !== undefined ? { typeName: val.typeName } : {}),
        fields: val.fields.map(f => [f.name, stableSerializeValue(f.value)]),
      };
    case 'union':
      return {
        kind: 'union',
        typeName: val.typeName,
        variant: val.variant,
        ordinal: val.ordinal,
        args: val.args.map(stableSerializeValue),
      };
    default:
      return val;
  }
}

function buildOrdinals(members: readonly string[]): Readonly<Record<string, number>> {
  const ordinals: Record<string, number> = Object.create(null) as Record<string, number>;
  for (let i = 0; i < members.length; i++) ordinals[members[i]!] = i;
  return Object.freeze(ordinals);
}

function findDeclSpan(area: AreaEnv, program: ProgramEnv, targetArea: string, name: string, fallback: Span): Span {
  return (
    program.areas.get(targetArea)?.types.get(name)?.span ?? area.types.get(name)?.span ?? area.importedTypes.get(name)?.span ?? fallback
  );
}

function collectEnumOrders(rootArea: AreaEnv, program: ProgramEnv): ReadonlyMap<string, EnumOrderDescriptor> {
  const descriptors = new Map<string, EnumOrderDescriptor>();
  const walkedTypes = new Set<string>();
  const visitedAreas = new Set<string>();
  const once = (key: string, fn: () => void): void => {
    if (walkedTypes.has(key)) return;
    walkedTypes.add(key);
    fn();
  };

  const registerType = (t: SemType, fallbackSpan: Span): void => {
    switch (t.kind) {
      case 'enum':
      case 'lattice': {
        const key = `${t.area}.${t.name}`;
        if (descriptors.has(key)) return;
        descriptors.set(key, {
          key,
          area: t.area,
          name: t.name,
          isSubset: false,
          members: Object.freeze([...t.members]),
          ordinals: buildOrdinals(t.members),
          source: { area: t.area, symbol: t.name, span: findDeclSpan(rootArea, program, t.area, t.name, fallbackSpan) },
        });
        return;
      }
      case 'subset': {
        const key = `${t.area}.${t.name}`;
        if (descriptors.has(key)) return;
        const parentKey = `${t.parentEnum.area}.${t.parentEnum.name}`;
        const parentType = program.areas.get(t.parentEnum.area)?.types.get(t.parentEnum.name)?.semType;
        if (parentType !== undefined) registerType(parentType, fallbackSpan);
        const parentOrdinals =
          descriptors.get(parentKey)?.ordinals ?? (t.parentMembers !== undefined ? buildOrdinals(t.parentMembers) : undefined);
        const ordinals: Record<string, number> = Object.create(null) as Record<string, number>;
        for (let i = 0; i < t.members.length; i++) {
          const member = t.members[i]!;
          ordinals[member] = parentOrdinals !== undefined && Object.hasOwn(parentOrdinals, member) ? parentOrdinals[member]! : i;
        }
        descriptors.set(key, {
          key,
          area: t.area,
          name: t.name,
          isSubset: true,
          parentKey,
          members: Object.freeze([...t.members]),
          ordinals: Object.freeze(ordinals),
          source: { area: t.area, symbol: t.name, span: findDeclSpan(rootArea, program, t.area, t.name, fallbackSpan) },
        });
        return;
      }
      case 'option':
      case 'set':
      case 'list':
      case 'interval':
        registerType(t.elem, fallbackSpan);
        return;
      case 'result':
        registerType(t.ok, fallbackSpan);
        registerType(t.err, fallbackSpan);
        return;
      case 'map':
        registerType(t.key, fallbackSpan);
        registerType(t.value, fallbackSpan);
        return;
      case 'tuple':
        for (const el of t.elems) registerType(el, fallbackSpan);
        return;
      case 'refined_alias':
        registerType(t.base, fallbackSpan);
        return;
      case 'record': {
        const walk = () => {
          for (const ft of t.fields.values()) registerType(ft, fallbackSpan);
        };
        if (t.name !== undefined) once(`rec:${t.area ?? ''}::${t.name}`, walk);
        else walk();
        return;
      }
      case 'union':
        once(`union:${t.area}::${t.name}`, () => {
          for (const args of t.variants.values()) for (const arg of args) registerType(arg, fallbackSpan);
          if (t.namedVariants !== undefined) {
            for (const fields of t.namedVariants.values()) for (const f of fields) registerType(f.type, fallbackSpan);
          }
        });
        return;
      case 'entity':
        once(`entity:${t.area}::${t.name}`, () => {
          for (const fi of t.fields.values()) registerType(fi.type, fallbackSpan);
        });
        return;
      case 'atom':
        once(`atom:${t.area}::${t.name}`, () => {
          for (const ft of t.fields.values()) registerType(ft, fallbackSpan);
        });
        return;
      default:
        return;
    }
  };

  const walkArea = (a: AreaEnv): void => {
    if (visitedAreas.has(a.areaName)) return;
    visitedAreas.add(a.areaName);
    for (const entry of a.types.values()) registerType(entry.semType, entry.span);
    for (const entry of a.importedTypes.values()) registerType(entry.semType, entry.span);
    for (const sf of a.stateFields.values()) registerType(sf.type, sf.span);
    for (const c of a.callables.values()) {
      for (const p of c.params) registerType(p.type, p.span);
      if ('returnType' in c) registerType(c.returnType, c.span);
      if ('errorType' in c) registerType(c.errorType, c.span);
    }
    for (const depName of [...a.readsAreas, ...a.transitiveReadsAreas, ...a.spec.uses.map(u => u.area.name)]) {
      const dep = program.areas.get(depName);
      if (dep !== undefined) walkArea(dep);
    }
  };

  walkArea(rootArea);
  return new Map([...descriptors.keys()].sort(compareCodePoints).map(k => [k, descriptors.get(k)!]));
}

function evalDefaultEntry(
  id: string,
  ownerKind: ClosedDefaultEntry['ownerKind'],
  ownerName: string,
  fieldName: string,
  expectedType: SemType,
  buildExpr: () => IrExpr,
  irArea: IrArea,
  area: AreaEnv,
  program: ProgramEnv,
  source: PlanSourceRef,
): ClosedDefaultEntry {
  try {
    const expr = buildExpr();
    const value = evalIrExpr(expr, new Map(), irArea, area, program, undefined, 0, undefined, expectedType);
    return { id, ownerKind, ownerName, fieldName, expectedType, status: 'ok', value, source };
  } catch (err) {
    return {
      id,
      ownerKind,
      ownerName,
      fieldName,
      expectedType,
      status: 'non_closed',
      error: err instanceof Error ? err.message : String(err),
      source,
    };
  }
}

function collectClosedDefaults(area: AreaEnv, irArea: IrArea, program: ProgramEnv): readonly ClosedDefaultEntry[] {
  const entries: ClosedDefaultEntry[] = [];
  const baseCtx: LowerContext = { area, program, vars: new Map(), pureCache: new WeakMap() };
  const add = (
    ownerKind: ClosedDefaultEntry['ownerKind'],
    ownerName: string,
    fieldName: string,
    expectedType: SemType,
    buildExpr: () => IrExpr,
    symbol: string,
    span: Span,
  ): void => {
    entries.push(
      evalDefaultEntry(
        `${area.areaName}:${ownerKind}:${ownerName}.${fieldName}`,
        ownerKind,
        ownerName,
        fieldName,
        expectedType,
        buildExpr,
        irArea,
        area,
        program,
        { area: area.areaName, symbol, span },
      ),
    );
  };

  for (const sf of irArea.stateFields) {
    if (!sf.isGhost) add('state', area.areaName, sf.name, sf.type, () => sf.init, `state.${sf.name}`, sf.span);
  }
  for (const entry of area.types.values()) {
    if (entry.semType.kind === 'entity') {
      for (const [fieldName, fi] of entry.semType.fields) {
        if (fi.isGhost || fi.defaultValue === undefined) continue;
        const dv = fi.defaultValue;
        add('entity', entry.name, fieldName, fi.type, () => lowerExpr(dv, baseCtx, fi.type), `${entry.name}.${fieldName}`, dv.span);
      }
    } else if (entry.semType.kind === 'union' && entry.semType.namedVariants !== undefined) {
      for (const [variantName, nvFields] of entry.semType.namedVariants) {
        const ownerName = `${entry.name}::${variantName}`;
        for (const fi of nvFields) {
          if (fi.defaultValue === undefined) continue;
          const dv = fi.defaultValue;
          add('union_variant', ownerName, fi.name, fi.type, () => lowerExpr(dv, baseCtx, fi.type), `${ownerName}.${fi.name}`, dv.span);
        }
      }
    }
  }
  return entries.sort((a, b) => compareCodePoints(a.id, b.id));
}

/** Lowers `area` into a target-independent, deterministically hashed `ExecutionPlan`. */
export function lowerExecution(area: AreaEnv, program: ProgramEnv): ExecutionPlan {
  const loweredProgram = lowerProgram(program);
  const irArea = loweredProgram.areas.get(area.areaName) ?? getOrLowerArea(area, program);
  const programToStrip: IrProgram = loweredProgram.areas.has(area.areaName)
    ? loweredProgram
    : { areas: new Map([...loweredProgram.areas, [area.areaName, irArea]]), areaOrder: [...loweredProgram.areaOrder, irArea] };
  const ghostSymbols = collectProgramGhostSymbols(programToStrip);
  let strippedProgram: IrProgram | undefined;
  let strippedArea: IrArea | undefined;
  let hasGhostLeak: boolean;
  try {
    strippedProgram = stripGhostIr(programToStrip);
    strippedArea = strippedProgram.areas.get(area.areaName);
    hasGhostLeak = strippedArea !== undefined ? detectGhostLeak(strippedArea, ghostSymbols, irArea) : detectGhostLeak(irArea);
  } catch {
    hasGhostLeak = true;
  }
  const enumOrders = collectEnumOrders(area, program);
  const closedDefaults = collectClosedDefaults(area, irArea, program);
  const usedOps = collectUsedOps(irArea, enumOrders, closedDefaults);

  const missingBindings: readonly PlanSourceRef[] = [];
  const hashPayload = {
    schemaVersion: 1,
    areaName: area.areaName,
    enumOrders: [...enumOrders.values()].map(d => [d.key, d.isSubset, d.parentKey ?? null, d.members, d.ordinals]),
    closedDefaults: closedDefaults.map(d => [
      d.id,
      d.ownerKind,
      d.ownerName,
      d.fieldName,
      d.status,
      stableSerializeValue(d.value),
      d.error ?? null,
    ]),
    usedOps: [...new Set(usedOps.map(u => u.op))].sort(compareCodePoints),
    hasGhostLeak,
    missingBindings: missingBindings.length,
  };

  return {
    schemaVersion: 1,
    areaName: area.areaName,
    semanticHash: dualFnv1aHex(JSON.stringify(hashPayload)),
    enumOrders,
    closedDefaults,
    usedOps,
    hasGhostLeak,
    missingBindings,
    ...(strippedArea !== undefined ? { strippedArea } : {}),
    ...(strippedProgram !== undefined ? { strippedProgram } : {}),
  };
}

/** Lowers and validates an area's `ExecutionPlan` against target capabilities. */
export function lowerAndValidateExecution(
  area: AreaEnv,
  program: ProgramEnv,
  capabilities: TargetCapabilitySet,
  opts?: { readonly requireClosedStateDefaults?: boolean },
): { readonly plan: ExecutionPlan; readonly validation: ValidationPlanResult } {
  const plan = lowerExecution(area, program);
  return { plan, validation: validatePlan(plan, capabilities, opts) };
}

/** Looks up an `EnumOrderDescriptor` by exact `${area}.${name}` key. */
export function getEnumOrder(
  enumOrders: ReadonlyMap<string, EnumOrderDescriptor>,
  area: string,
  name: string,
): EnumOrderDescriptor | undefined {
  return enumOrders.get(`${area}.${name}`);
}
