import { codecForType, codecForTypeEntry, wireEnumMembers, type AppCodecMeta } from '../../../core/app-codec.ts';
import {
  computeEnumCompanionNames,
  screamingSnake,
  type EnumCompanionEntryInput,
  type EnumCompanionNames,
} from './enum-companion-names.ts';
import type { OrderedTypeEntry } from '../../../core/ir/name-tables.ts';
import { unwrapType, type SemType } from '../../../core/types.ts';
import { tsAppLatticeOpStrategy } from '../canon_typescript.rules.canon.ts';
import { tsObjPropKey, tsTypePropKey } from './app-rewrite.ts';

export function resolveEnumWireMembers(
  td: Pick<OrderedTypeEntry, 'areaName' | 'origName' | 'semType'>,
  meta: AppCodecMeta,
): readonly string[] {
  const u = unwrapType(td.semType);
  if (u.kind !== 'enum' && u.kind !== 'lattice' && u.kind !== 'subset') return [];
  const opts = td.semType.kind === 'subset' ? codecForType(td.semType, meta) : codecForTypeEntry(td.areaName, td.origName, meta);
  return wireEnumMembers(u, opts);
}

/**
 * Computes public enum, subset, and lattice companion symbol names for `orderedTypes`
 * and returns the expanded reserved-name set together with the per-type companion map.
 */
export function withEnumCompanionReservations(
  baseReserved: ReadonlySet<string>,
  orderedTypes: readonly OrderedTypeEntry[],
): { readonly reserved: Set<string>; readonly companions: Map<string, EnumCompanionNames> } {
  const inputs: EnumCompanionEntryInput[] = orderedTypes.map(td => ({
    areaName: td.areaName,
    origName: td.origName,
    tsName: td.tsName,
    isAlias: td.isAlias === true,
    semType: td.semType,
  }));
  const res = computeEnumCompanionNames(inputs, baseReserved);
  return { reserved: res.taken, companions: res.namesByKey };
}

/** Emits public application-facing member tuples, ordinals, bounds, and lattice operations. */
export function emitEnumCompanionLines(
  td: OrderedTypeEntry,
  u: Extract<SemType, { kind: 'enum' | 'subset' | 'lattice' }>,
  wireMems: readonly string[],
  names: EnumCompanionNames,
  oName: string,
): string[] {
  const lines: string[] = [];
  const wName = td.tsName;
  if (u.intValues !== undefined) {
    const intMems = u.members.map(m => u.intValues!.get(m)!);
    const tupleLits = intMems.join(', ');
    if (u.kind !== 'subset') {
      const mapName = screamingSnake(wName);
      if (mapName !== wName && mapName !== names.members) {
        const entries = u.members.map(m => `${tsObjPropKey(m)}: ${u.intValues!.get(m)!}`).join(', ');
        lines.push(`export const ${mapName} = /* @__PURE__ */ Object.freeze({ ${entries} } as const);`);
      }
    }
    lines.push(`export const ${names.members}: readonly [${tupleLits}] = /* @__PURE__ */ Object.freeze([${tupleLits}] as const);`);
  } else {
    const tupleLits = wireMems.map(m => JSON.stringify(m)).join(', ');
    lines.push(`export const ${names.members}: readonly [${tupleLits}] = /* @__PURE__ */ Object.freeze([${tupleLits}] as const);`);
  }

  if (u.kind !== 'lattice') return lines;

  if (names.ordinal !== undefined) {
    const ordTypeFields = wireMems.map((m, i) => `readonly ${tsTypePropKey(m)}: ${i}`).join('; ');
    const ordValFields = wireMems.map((m, i) => `${tsObjPropKey(m)}: ${i}`).join(', ');
    lines.push(`export const ${names.ordinal}: { ${ordTypeFields} } = /* @__PURE__ */ Object.freeze({ ${ordValFields} });`);
  }

  const botIdx = u.bottomOrdinal ?? 0;
  const topIdx = u.topOrdinal ?? Math.max(0, wireMems.length - 1);
  if (names.bottom !== undefined && wireMems[botIdx] !== undefined) {
    lines.push(`export const ${names.bottom} = ${JSON.stringify(wireMems[botIdx]!)};`);
  }
  if (names.top !== undefined && wireMems[topIdx] !== undefined) {
    lines.push(`export const ${names.top} = ${JSON.stringify(wireMems[topIdx]!)};`);
  }

  if (names.ordinal === undefined) return lines;
  const isPartial = u.isPartial === true;

  if (names.join !== undefined) {
    const strat = tsAppLatticeOpStrategy(u.joinMatrix !== undefined, isPartial);
    if (strat === 'lattice_op_table') {
      lines.push(
        `export function ${names.join}(a: ${wName}, b: ${wName}): ${wName} { return ${names.members}[LATTICE_JOIN_${oName}[${names.ordinal}[a]]![${names.ordinal}[b]]!]!; }`,
      );
    } else if (strat === 'lattice_op_ordinal') {
      lines.push(
        `export function ${names.join}(a: ${wName}, b: ${wName}): ${wName} { return ${names.ordinal}[a] >= ${names.ordinal}[b] ? a : b; }`,
      );
    }
  }

  if (names.meet !== undefined) {
    const strat = tsAppLatticeOpStrategy(u.meetMatrix !== undefined, isPartial);
    if (strat === 'lattice_op_table') {
      lines.push(
        `export function ${names.meet}(a: ${wName}, b: ${wName}): ${wName} { return ${names.members}[LATTICE_MEET_${oName}[${names.ordinal}[a]]![${names.ordinal}[b]]!]!; }`,
      );
    } else if (strat === 'lattice_op_ordinal') {
      lines.push(
        `export function ${names.meet}(a: ${wName}, b: ${wName}): ${wName} { return ${names.ordinal}[a] <= ${names.ordinal}[b] ? a : b; }`,
      );
    }
  }

  if (names.leq !== undefined) {
    const strat = tsAppLatticeOpStrategy(u.leqMatrix !== undefined, isPartial);
    if (strat === 'lattice_op_table') {
      lines.push(
        `export function ${names.leq}(a: ${wName}, b: ${wName}): boolean { return LATTICE_LEQ_${oName}[${names.ordinal}[a]]![${names.ordinal}[b]]!; }`,
      );
    } else if (strat === 'lattice_op_ordinal') {
      lines.push(`export function ${names.leq}(a: ${wName}, b: ${wName}): boolean { return ${names.ordinal}[a] <= ${names.ordinal}[b]; }`);
    }
  }

  return lines;
}
