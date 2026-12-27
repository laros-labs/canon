import type { AreaEnv, ProgramEnv } from '../../../core/env.ts';
import { pyTypeKey } from '../codegen/context.ts';

function visitRecordFieldAliases(
  area: AreaEnv,
  program: ProgramEnv,
  onRecord: (recordKey: string, fieldName: string, aliasKey: string) => void,
): void {
  for (const a of [area, ...program.areaOrder]) {
    for (const d of a.spec.decls) {
      if (d.kind !== 'RecordDecl') continue;
      const rKey = pyTypeKey(a.areaName, d.name.name);
      for (const f of d.fields) {
        if (f.type.kind === 'named' && !f.type.optional && f.type.typeArgs.length === 0) {
          const refArea = f.type.ref.area?.name ?? a.areaName;
          const refName = f.type.ref.name.name;
          const target = (program.areas.get(refArea) ?? a).types.get(refName);
          if (target?.isAlias) onRecord(rKey, f.name.name, pyTypeKey(refArea, refName));
        }
      }
    }
  }
}

/** Maps record type keys to referenced alias type keys. */
export function collectRecordFieldAliasKeys(area: AreaEnv, program: ProgramEnv): ReadonlyMap<string, ReadonlySet<string>> {
  const out = new Map<string, Set<string>>();
  visitRecordFieldAliases(area, program, (rKey, _fn, aliasKey) => {
    let keys = out.get(rKey);
    if (keys === undefined) {
      keys = new Set<string>();
      out.set(rKey, keys);
    }
    keys.add(aliasKey);
  });
  return out;
}

/** Maps record type keys to field names whose declared type is a named Python alias. */
export function collectNamedFieldAliasMap(
  area: AreaEnv,
  program: ProgramEnv,
  nameByKey: ReadonlyMap<string, string>,
): ReadonlyMap<string, ReadonlyMap<string, string>> {
  const out = new Map<string, Map<string, string>>();
  visitRecordFieldAliases(area, program, (rKey, fn, aliasKey) => {
    const pyAlias = nameByKey.get(aliasKey);
    if (pyAlias === undefined) return;
    let fm = out.get(rKey);
    if (fm === undefined) {
      fm = new Map<string, string>();
      out.set(rKey, fm);
    }
    fm.set(fn, pyAlias);
  });
  return out;
}
