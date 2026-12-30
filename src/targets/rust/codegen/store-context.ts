/**
 * Self-contained Rust Edition 2024 naming, escaping, type-mapping, and StorePort
 * area-planning helpers used by `store-emitter.ts` and `adapter-emitter.ts`.
 *
 * Kept intentionally independent of `codegen/context.ts` to avoid parallel Wave 1 merge conflicts.
 */

import { checkAcyclicMaxHops, MAX_ACYCLIC_HOPS, preferStoreIndexCandidate, rankStoreIndexKind } from '../../../core/checker/store-plan.ts';
import type { IndexKind as canon_core__IndexKind } from '../../../core/canon_core.types.canon.ts';
import type { AreaEnv, ProgramEnv } from '../../../core/env.ts';
import { buildNameTables } from '../../../core/ir/name-tables.ts';
import { planTransaction } from '../../../core/ir/plan-transaction.ts';
import type { IrAction, IrArea, IrQuery, IrRule } from '../../../core/ir/types.ts';
import { unwrapType, type SemType } from '../../../core/types.ts';
import { rsStoreIndexDispatch, rsStoreTraitAccessMode } from '../canon_rust.rules.canon.ts';
import type { RsIndexDispatchPlan, RsStoreTraitMode } from '../canon_rust.types.canon.ts';
import {
  escapeRustIdent,
  rsModuleName,
  rsPascalName,
  rsSnakeName,
} from './context.ts';

type TransactionPlan = ReturnType<typeof planTransaction>;

export const DEFAULT_RS_STORE_FILE_SUFFIX = '.store.canon.rs';
export const DEFAULT_RS_ADAPTER_FILE_SUFFIX = '.adapter.canon.rs';

/** Delegates to single-source-of-truth naming helpers in `./context.ts`. */
export function toSnake(name: string): string {
  return rsSnakeName(name);
}

export function toPascal(name: string): string {
  return rsPascalName(name);
}

export function rsIdent(name: string): string {
  return escapeRustIdent(rsSnakeName(name));
}

export function rsTypeIdent(name: string): string {
  return rsPascalName(name);
}

export function rsModName(areaName: string): string {
  return rsModuleName(areaName);
}

export function rsAreaFilePath(dir: string, areaName: string, suffix: string): string {
  const cleanDir = dir.replace(/\\/g, '/').replace(/\/+$/g, '');
  const fileName = `${rsModName(areaName)}${suffix}`;
  return cleanDir.length > 0 ? `${cleanDir}/${fileName}` : fileName;
}

export interface RsStoreCodegenOptions {
  readonly out_dir?: string;
  readonly exports?: 'auto' | 'pub_only';
  readonly file_suffix?: string;
  readonly areas?: Readonly<Record<string, string>>;
  readonly int?: 'bigint' | 'number';
  readonly bigint_types?: readonly string[];
  readonly bigint_areas?: readonly string[];
  readonly acyclic_max_hops?: number;
  readonly runtime_mod_path?: string;
}

export function readRsCodegenOpts<T extends object>(options?: Readonly<Record<string, unknown>>): T {
  const nested = options?.codegen;
  if (nested !== undefined && typeof nested === 'object' && nested !== null) {
    return nested as T;
  }
  return (options ?? {}) as T;
}

export function rsIntUsesI128(areaName: string, typeName: string | undefined, cfg?: RsStoreCodegenOptions): boolean {
  if (typeName !== undefined && cfg?.bigint_types?.includes(typeName)) return true;
  if (cfg?.bigint_areas?.includes(areaName)) return true;
  return cfg?.int === 'bigint';
}

/**
 * Maps a Canon `SemType` to a standalone 100% `std`-only Rust Edition 2024 type expression
 * suitable for `<area>.store.canon.rs` (referencing `super::_runtime::*` primitives).
 */
export function rsStoreType(t: SemType, areaName: string, cfg?: RsStoreCodegenOptions, depth = 0): string {
  if (depth > 24) return 'WireValue';
  const u = unwrapType(t);
  const intTy = rsIntUsesI128(areaName, undefined, cfg) ? 'i128' : 'i64';
  switch (u.kind) {
    case 'unit':
      return '()';
    case 'bool':
      return 'bool';
    case 'int':
      return intTy;
    case 'decimal':
      return 'CanonDecimal';
    case 'timestamp':
      return 'CanonTimestamp';
    case 'duration':
      return 'CanonDuration';
    case 'string':
    case 'opaque':
      return 'String';
    case 'never':
      return 'String';
    case 'error':
    case 'type_param':
    case 'any_result':
    case 'state':
      return 'WireValue';
    case 'interval':
      return `CanonInterval<${rsStoreType(u.elem, areaName, cfg, depth + 1)}>`;
    case 'enum':
    case 'subset':
    case 'lattice':
      return 'String';
    case 'refined':
      return u.base === 'int' ? intTy : 'String';
    case 'refined_alias': {
      const aliasInt = rsIntUsesI128(u.area, u.name, cfg);
      if (aliasInt && unwrapType(u.base).kind === 'int') return 'i128';
      return rsStoreType(u.base, u.area, cfg, depth + 1);
    }
    case 'tuple':
      return `(${u.elems.map(el => rsStoreType(el, areaName, cfg, depth + 1)).join(', ')})`;
    case 'list':
      return `Vec<${rsStoreType(u.elem, areaName, cfg, depth + 1)}>`;
    case 'set':
      return `BTreeSet<${rsStoreType(u.elem, areaName, cfg, depth + 1)}>`;
    case 'map':
      return `BTreeMap<${rsStoreType(u.key, areaName, cfg, depth + 1)}, ${rsStoreType(u.value, areaName, cfg, depth + 1)}>`;
    case 'option':
      return `Option<${rsStoreType(u.elem, areaName, cfg, depth + 1)}>`;
    case 'result':
      return `Result<${rsStoreType(u.ok, areaName, cfg, depth + 1)}, ${rsStoreType(u.err, areaName, cfg, depth + 1)}>`;
    case 'entity':
      return 'String';
    case 'record':
    case 'union':
      return 'WireValue';
    default:
      return 'WireValue';
  }
}

export interface StoreFieldPlan {
  readonly name: string;
  readonly rsName: string;
  readonly rsType: string;
  readonly type: SemType;
  readonly isVar: boolean;
  readonly isKey: boolean;
}

export interface StoreIndexPlan {
  readonly name: string;
  readonly kind: 'key' | 'unique' | 'index';
  readonly fields: readonly string[];
}

export interface StoreEntityPlan {
  readonly name: string;
  readonly pascal: string;
  readonly snake: string;
  readonly keyField?: string;
  readonly keyRsType: string;
  readonly fields: readonly StoreFieldPlan[];
  readonly indexes: readonly StoreIndexPlan[];
}

export interface StoreEnumPlan {
  readonly name: string;
  readonly members: readonly string[];
  readonly isSubset: boolean;
  readonly parentMembers?: readonly string[];
}

export interface StoreUnionPlan {
  readonly name: string;
  readonly variants: readonly {
    readonly name: string;
    readonly isNamed: boolean;
    readonly fields: readonly string[];
  }[];
}

export interface StoreCanRulePlan {
  readonly name: string;
  readonly rsName: string;
  readonly params: readonly { readonly name: string; readonly rsName: string; readonly type: SemType }[];
}

export interface StoreAreaPlan {
  readonly area: AreaEnv;
  readonly areaName: string;
  readonly modName: string;
  readonly pascal: string;
  readonly runtimeModPath: string;
  readonly entities: readonly StoreEntityPlan[];
  readonly stateFields: readonly { readonly name: string; readonly rsName: string; readonly rsType: string; readonly type: SemType }[];
  readonly enums: readonly StoreEnumPlan[];
  readonly unions: readonly StoreUnionPlan[];
  readonly readsDeps: readonly string[];
  readonly canRules: readonly StoreCanRulePlan[];
  readonly queries: readonly IrQuery[];
  readonly actions: readonly IrAction[];
  readonly acyclicMaxHops: number;
  readonly txPlan: TransactionPlan;
  readonly typeNameCount: number;
}

function collectEntityIndexes(ent: Extract<SemType, { kind: 'entity' }>): readonly StoreIndexPlan[] {
  const out: StoreIndexPlan[] = [];
  if (ent.keyField !== undefined) {
    out.push({ name: 'by_key', kind: 'key', fields: [ent.keyField] });
  }
  const seen = new Set<string>(out.map(i => `${i.kind}:${i.fields.join(',')}`));
  const anyEnt = ent as unknown as {
    indexes?: readonly { name?: string; kind?: string; fields?: readonly string[]; unique?: boolean }[];
  };
  if (Array.isArray(anyEnt.indexes)) {
    for (const idx of anyEnt.indexes) {
      if (!idx.fields || idx.fields.length === 0) continue;
      const kind: 'key' | 'unique' | 'index' =
        idx.kind === 'key' ? 'key' : idx.kind === 'unique' || idx.unique === true ? 'unique' : 'index';
      const sig = `${kind}:${idx.fields.join(',')}`;
      if (seen.has(sig)) continue;
      seen.add(sig);
      out.push({
        name: idx.name ? toSnake(idx.name) : `${kind}_${idx.fields.map(toSnake).join('_')}`,
        kind,
        fields: [...idx.fields],
      });
    }
  }
  const toCoreIndexKind = (k: 'key' | 'unique' | 'index'): canon_core__IndexKind =>
    k === 'key' ? 'idx_key' : k === 'unique' ? 'idx_unique' : 'idx_secondary';
  out.sort((a, b) => {
    const rankA = rankStoreIndexKind(toCoreIndexKind(a.kind));
    const rankB = rankStoreIndexKind(toCoreIndexKind(b.kind));
    if (rankA === rankB) return a.fields.length - b.fields.length || a.name.localeCompare(b.name);
    return preferStoreIndexCandidate(rankA, a.fields.length, 0, rankB, b.fields.length, 0) ? -1 : 1;
  });
  return out;
}

function collectCanRules(irArea: IrArea): readonly StoreCanRulePlan[] {
  const out: StoreCanRulePlan[] = [];
  const rules: readonly IrRule[] = irArea.rules;
  for (const r of rules) {
    if (!r.name.startsWith('can_')) continue;
    out.push({
      name: r.name,
      rsName: rsIdent(r.name),
      params: r.params.map(p => ({ name: p.name, rsName: rsIdent(p.name), type: p.type })),
    });
  }
  return out;
}

/**
 * Builds the ghost-erased StorePort plan for a single area (F01: ghost entities,
 * ghost entity fields, and ghost state fields are excluded from all emitted store code).
 */
export function collectStoreAreaPlan(
  area: AreaEnv,
  strippedIrArea: IrArea,
  program: ProgramEnv,
  cfg?: RsStoreCodegenOptions,
): StoreAreaPlan {
  const entities: StoreEntityPlan[] = [];
  const enums: StoreEnumPlan[] = [];
  const unions: StoreUnionPlan[] = [];
  const enumMembersByName = new Map<string, readonly string[]>();

  for (const entry of area.types.values()) {
    const t = entry.semType;
    if (t.kind === 'enum') {
      const mems = [...t.members];
      enumMembersByName.set(t.name, mems);
      enums.push({ name: t.name, members: mems, isSubset: false });
    } else if (t.kind === 'subset') {
      const parent = enumMembersByName.get(t.parentEnum.name);
      enums.push({
        name: t.name,
        members: [...t.members],
        isSubset: true,
        ...(parent !== undefined ? { parentMembers: parent } : {}),
      });
    } else if (t.kind === 'union') {
      const variants = [...t.variants.keys()].map(vname => {
        const nf = t.namedVariants?.get(vname);
        const fields = nf ? nf.map(f => f.name) : [];
        return { name: vname, isNamed: fields.length > 0, fields };
      });
      unions.push({ name: t.name, variants });
    } else if (t.kind === 'entity') {
      if ((t as unknown as { isGhost?: boolean }).isGhost === true) continue;
      const fields: StoreFieldPlan[] = [];
      for (const [fname, f] of t.fields) {
        if (f.isGhost === true) continue;
        fields.push({
          name: fname,
          rsName: rsIdent(fname),
          rsType: rsStoreType(f.type, area.areaName, cfg),
          type: f.type,
          isVar: f.mutability === 'var',
          isKey: t.keyField === fname,
        });
      }
      const keyFieldObj = t.keyField !== undefined ? t.fields.get(t.keyField) : undefined;
      entities.push({
        name: t.name,
        pascal: toPascal(t.name),
        snake: toSnake(t.name),
        ...(t.keyField !== undefined ? { keyField: t.keyField } : {}),
        keyRsType: keyFieldObj ? rsStoreType(keyFieldObj.type, area.areaName, cfg) : 'String',
        fields,
        indexes: collectEntityIndexes(t),
      });
    }
  }

  const stateFields = strippedIrArea.stateFields
    .filter(sf => sf.isGhost !== true)
    .map(sf => ({
      name: sf.name,
      rsName: rsIdent(sf.name),
      rsType: rsStoreType(sf.type, area.areaName, cfg),
      type: sf.type,
    }));

  const readsDeps: string[] = [];
  for (const dep of area.readsAreas) {
    if (dep !== area.areaName && program.areas.has(dep) && !readsDeps.includes(dep)) {
      if (rsStoreTraitAccessMode(false, true) === 'rs_trait_read_only_ref') {
        readsDeps.push(dep);
      }
    }
  }
  readsDeps.sort();

  const rawMaxHops = cfg?.acyclic_max_hops ?? MAX_ACYCLIC_HOPS;
  const acyclicMaxHops = checkAcyclicMaxHops(rawMaxHops) === 'acyclic_ok' ? rawMaxHops : MAX_ACYCLIC_HOPS;
  const txPlan = planTransaction(area, program, strippedIrArea);
  const nameTables = buildNameTables(area, program, strippedIrArea);
  return {
    area,
    areaName: area.areaName,
    modName: rsModName(area.areaName),
    pascal: toPascal(area.areaName),
    runtimeModPath: cfg?.runtime_mod_path ?? 'super::_runtime',
    entities,
    stateFields,
    enums,
    unions,
    readsDeps,
    canRules: collectCanRules(strippedIrArea),
    queries: strippedIrArea.queries,
    actions: strippedIrArea.actions,
    acyclicMaxHops,
    txPlan,
    typeNameCount: nameTables.tsNameByKey.size,
  };
}

/** Resolves Rust StorePort trait access mode using the generated `canon_rust` spec rule. */
export function resolveRsStoreAccessMode(isOwningArea: boolean, isReadsDep: boolean): RsStoreTraitMode {
  return rsStoreTraitAccessMode(isOwningArea, isReadsDep);
}

/** Resolves Rust StorePort index dispatch plan using the generated `canon_rust` spec rule. */
export function resolveRsIndexDispatch(
  hasCoveringIndex: boolean,
  kind: canon_core__IndexKind,
  hasEqPrefix: boolean,
  hasInOnly: boolean,
  scanAllOptIn: boolean,
): RsIndexDispatchPlan {
  return rsStoreIndexDispatch(hasCoveringIndex, kind, hasEqPrefix, hasInOnly, scanAllOptIn);
}
