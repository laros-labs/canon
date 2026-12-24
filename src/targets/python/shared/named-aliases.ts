import type { AreaEnv, ProgramEnv } from '../../../core/env.ts';
import { pyTypeKey } from '../codegen/context.ts';

/** Maps record type keys to field names whose declared type is a named Python alias. */
export function collectNamedFieldAliasMap(
  area: AreaEnv,
  program: ProgramEnv,
  nameByKey: ReadonlyMap<string, string>,
): ReadonlyMap<string, ReadonlyMap<string, string>> {
  const out = new Map<string, Map<string, string>>();
  for (const a of [area, ...program.areaOrder]) {
    for (const d of a.spec.decls) {
      if (d.kind !== 'RecordDecl') continue;
      const rKey = pyTypeKey(a.areaName, d.name.name);
      const fm = new Map<string, string>();
      for (const f of d.fields) {
        if (f.type.kind === 'named' && !f.type.optional && f.type.typeArgs.length === 0) {
          const refArea = f.type.ref.area?.name ?? a.areaName;
          const refName = f.type.ref.name.name;
          const target = (program.areas.get(refArea) ?? a).types.get(refName);
          const pyAlias = nameByKey.get(pyTypeKey(refArea, refName));
          if (target?.isAlias && pyAlias !== undefined) fm.set(f.name.name, pyAlias);
        }
      }
      if (fm.size > 0) out.set(rKey, fm);
    }
  }
  return out;
}
