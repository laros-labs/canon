/**
 * Planning and literal-formatting helpers for Python 3.12+ general adapter factory codegen.
 */

import type { AreaEnv, ProgramEnv } from '../../../core/env.ts';
import { getOrLowerArea } from '../../../core/ir/lower.ts';
import type { IrAction, IrQuery } from '../../../core/ir/types.ts';
import { pySafeStem, toPascal } from './store-types.ts';

export const DEFAULT_PY_ADAPTER_FILE_SUFFIX = '_adapter_canon.py';

export interface PyAdapterCodegenOptions {
  readonly out_dir?: string;
  readonly pub_only?: boolean;
  readonly file_suffix?: string;
  readonly areas?: Readonly<Record<string, string>>;
  readonly int?: 'bigint' | 'number';
}

export interface PyAdapterEntityPlan {
  readonly name: string;
  readonly keyField?: string;
  readonly ghostFields: readonly string[];
  readonly physicalFields: readonly string[];
}

export interface PyAdapterAreaPlan {
  readonly area: AreaEnv;
  readonly stem: string;
  readonly pascalArea: string;
  readonly entities: readonly PyAdapterEntityPlan[];
  readonly ghostStateFields: readonly string[];
  readonly physicalStateFields: readonly string[];
  readonly hasAnyGhost: boolean;
  readonly actions: readonly IrAction[];
  readonly queries: readonly IrQuery[];
  readonly fallibleActions: readonly string[];
  readonly fallibleQueries: readonly string[];
  readonly fileName: string;
}

function collectPubNames(area: AreaEnv): ReadonlySet<string> {
  const pub = new Set<string>();
  for (const entry of area.callables.values()) {
    if ((entry.kind === 'action' || entry.kind === 'query') && entry.decl.isPub === true) {
      pub.add(entry.name);
    }
  }
  return pub;
}

function collectEntityPlans(area: AreaEnv): readonly PyAdapterEntityPlan[] {
  const out: PyAdapterEntityPlan[] = [];
  for (const entry of area.types.values()) {
    if (entry.semType.kind !== 'entity') continue;
    const ent = entry.semType;
    const ghostFields: string[] = [];
    const physicalFields: string[] = [];
    for (const [fname, f] of ent.fields) {
      if (f.isGhost === true) ghostFields.push(fname);
      else physicalFields.push(fname);
    }
    out.push({
      name: ent.name,
      ...(ent.keyField !== undefined ? { keyField: ent.keyField } : {}),
      ghostFields,
      physicalFields,
    });
  }
  return out;
}

export function buildAreaPlan(
  area: AreaEnv,
  program: ProgramEnv,
  pubOnly: boolean,
  fileSuffix: string,
): PyAdapterAreaPlan {
  const irArea = getOrLowerArea(area, program);
  const pubNames = pubOnly ? collectPubNames(area) : null;
  const actions = irArea.actions.filter(a => pubNames === null || pubNames.has(a.name));
  const queries = irArea.queries.filter(q => pubNames === null || pubNames.has(q.name));
  const fallibleActions = actions.filter(a => a.errorType.kind !== 'never').map(a => a.name);
  const fallibleQueries = queries.filter(q => q.errorType.kind !== 'never').map(q => q.name);
  const entities = collectEntityPlans(area);
  const ghostStateFields: string[] = [];
  const physicalStateFields: string[] = [];
  for (const sf of irArea.stateFields) {
    if (sf.isGhost === true) ghostStateFields.push(sf.name);
    else physicalStateFields.push(sf.name);
  }
  const hasAnyGhost = ghostStateFields.length > 0 || entities.some(e => e.ghostFields.length > 0);
  const stem = pySafeStem(area.areaName);
  const pascalArea = toPascal(area.areaName);
  const fileName = `${stem}${fileSuffix}`;
  return {
    area,
    stem,
    pascalArea,
    entities,
    ghostStateFields,
    physicalStateFields,
    hasAnyGhost,
    actions,
    queries,
    fallibleActions,
    fallibleQueries,
    fileName,
  };
}

export function emitPyDictLiteral(entries: readonly (readonly [string, string])[]): string {
  if (entries.length === 0) return '{}';
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}: ${v}`).join(', ')}}`;
}

export function emitPyListLiteral(items: readonly string[]): string {
  return `[${items.map(s => JSON.stringify(s)).join(', ')}]`;
}

export function emitPyFrozenSetLiteral(items: readonly string[]): string {
  if (items.length === 0) return 'frozenset()';
  const body = emitPyListLiteral(items);
  return `frozenset({${body.slice(1, -1)}})`;
}
