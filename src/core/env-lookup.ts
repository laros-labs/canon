import type { QualifiedName } from './ast.ts';
import type { DiagnosticCode } from './diagnostics.ts';
import {
  checkAreaImportAllowed,
  checkCrossPackageAreaRef,
  checkCrossPackageCallableRef,
  checkCrossPackageCtorRef,
  type AreaEnv,
  type CallableEntry,
  type ConstructorEntry,
  type ProgramEnv,
} from './env-state.ts';
import { ROUNDING_MODE_MEMBERS, ROUNDING_MODE_TYPE, type SemType } from './types.ts';

const BUILTIN_ROUNDING_CTORS: ReadonlyMap<string, ConstructorEntry> = new Map(
  ROUNDING_MODE_MEMBERS.map(m => [
    m,
    { kind: 'enum_member', area: '__builtin', enumName: 'RoundingMode', name: m, type: ROUNDING_MODE_TYPE },
  ]),
);

export function ctorType(c: ConstructorEntry): SemType {
  return c.kind === 'union_variant' ? c.unionType : c.type;
}

export function lookupCallable(
  area: AreaEnv,
  program: ProgramEnv,
  qname: QualifiedName,
): { entry?: CallableEntry; error?: string; code?: DiagnosticCode } {
  const segs = qname.segments;
  if (segs.length === 1) {
    const name = segs[0]!.name;
    const entry = area.callables.get(name) ?? area.importedCallables.get(name);
    return entry !== undefined ? { entry } : { error: `Unknown callable "${name}".` };
  }
  if (segs.length === 2) {
    const areaQualifier = segs[0]!.name;
    const name = segs[1]!.name;
    const targetArea = program.areas.get(areaQualifier);
    if (targetArea === undefined) {
      return { error: `Unknown area "${areaQualifier}".`, code: 'E201' };
    }
    const importErr = checkAreaImportAllowed(area, areaQualifier);
    if (importErr !== null) {
      return { error: importErr, code: 'E504' };
    }
    const areaErr = checkCrossPackageAreaRef(area, targetArea, false);
    if (areaErr !== null) {
      return { error: areaErr.message, code: areaErr.code };
    }
    const entry = targetArea.callables.get(name);
    if (entry === undefined) {
      return { error: `Unknown callable "${name}" in area "${areaQualifier}".`, code: 'E201' };
    }
    const depCallErr = checkCrossPackageCallableRef(area, targetArea, entry, `${areaQualifier}::${name}`);
    if (depCallErr !== null) {
      return { error: depCallErr.message, code: depCallErr.code };
    }
    return { entry };
  }
  return { error: `Invalid callable reference "${segs.map(s => s.name).join('::')}".` };
}

export function resolveConstructor(
  area: AreaEnv,
  program: ProgramEnv,
  qname: QualifiedName,
  expectedType?: SemType,
): { entry?: ConstructorEntry; ambiguous?: boolean; error?: string; code?: DiagnosticCode } {
  const segs = qname.segments;
  if (segs.length === 1) {
    const name = segs[0]!.name;
    const all = [...(area.constructors.get(name) ?? []), ...(area.importedConstructors.get(name) ?? [])];
    if (all.length === 0) {
      const builtinCtor = BUILTIN_ROUNDING_CTORS.get(name);
      if (builtinCtor !== undefined) return { entry: builtinCtor };
      return { error: `Unknown identifier or constructor "${name}".` };
    }
    if (all.length === 1) {
      return { entry: all[0]! };
    }
    if (expectedType !== undefined && expectedType.kind !== 'error' && expectedType.kind !== 'never') {
      const narrowed = all.filter(c => matchesExpectedConstructor(c, expectedType));
      if (narrowed.length === 1) return { entry: narrowed[0]! };
    }
    return { ambiguous: true, code: 'E204', error: `Ambiguous variant/constructor "${name}"; qualify it as TypeName::${name}.` };
  }

  if (segs.length === 2) {
    const left = segs[0]!.name;
    const right = segs[1]!.name;
    const key = `${left}::${right}`;
    const qEntry = area.qualifiedConstructors.get(key) ?? area.importedQualifiedConstructors.get(key);
    if (qEntry !== undefined) return { entry: qEntry };
    if (left === 'RoundingMode') {
      const builtinCtor = BUILTIN_ROUNDING_CTORS.get(right);
      if (builtinCtor !== undefined) return { entry: builtinCtor };
    }
    const targetArea = program.areas.get(left);
    if (targetArea !== undefined) {
      const importErr = checkAreaImportAllowed(area, left);
      if (importErr !== null) return { code: 'E504', error: importErr };
      const areaErr = checkCrossPackageAreaRef(area, targetArea, false);
      if (areaErr !== null) return { code: areaErr.code, error: areaErr.message };
      const list = targetArea.constructors.get(right) ?? [];
      if (list.length === 1) {
        const depErr = checkCrossPackageCtorRef(area, targetArea, list[0]!, `${left}::${right}`);
        if (depErr !== null) return { code: depErr.code, error: depErr.message };
        return { entry: list[0]! };
      }
      if (list.length > 1) {
        if (expectedType !== undefined) {
          const narrowed = list.filter(c => matchesExpectedConstructor(c, expectedType));
          if (narrowed.length === 1) {
            const depErr = checkCrossPackageCtorRef(area, targetArea, narrowed[0]!, `${left}::${right}`);
            if (depErr !== null) return { code: depErr.code, error: depErr.message };
            return { entry: narrowed[0]! };
          }
        }
        return {
          ambiguous: true,
          code: 'E204',
          error: `Ambiguous constructor "${left}::${right}"; qualify it as ${left}::TypeName::${right}.`,
        };
      }
      return { code: 'E201', error: `Unknown constructor "${right}" in area "${left}".` };
    }
    return { code: 'E201', error: `Unknown qualified constructor "${left}::${right}".` };
  }

  if (segs.length === 3) {
    const [areaName, typeName, member] = [segs[0]!.name, segs[1]!.name, segs[2]!.name];
    const targetArea = program.areas.get(areaName);
    if (targetArea === undefined) {
      return { code: 'E201', error: `Unknown area "${areaName}".` };
    }
    const importErr = checkAreaImportAllowed(area, areaName);
    if (importErr !== null) return { code: 'E504', error: importErr };
    const areaErr = checkCrossPackageAreaRef(area, targetArea, false);
    if (areaErr !== null) return { code: areaErr.code, error: areaErr.message };
    const qEntry = targetArea.qualifiedConstructors.get(`${typeName}::${member}`);
    if (qEntry === undefined) {
      return { code: 'E201', error: `Unknown constructor "${areaName}::${typeName}::${member}".` };
    }
    const depErr = checkCrossPackageCtorRef(area, targetArea, qEntry, `${areaName}::${typeName}::${member}`);
    if (depErr !== null) return { code: depErr.code, error: depErr.message };
    return { entry: qEntry };
  }

  return { code: 'E201', error: `Invalid qualified name "${segs.map(s => s.name).join('::')}".` };
}

function matchesExpectedConstructor(c: ConstructorEntry, expected: SemType): boolean {
  if (expected.kind === 'refined_alias') {
    return matchesExpectedConstructor(c, expected.base);
  }
  if (expected.kind === 'option' || expected.kind === 'set' || expected.kind === 'list') {
    return matchesExpectedConstructor(c, expected.elem);
  }
  switch (c.kind) {
    case 'enum_member':
      if (expected.kind === 'enum') {
        return expected.area === c.area && expected.name === c.enumName;
      }
      if (expected.kind === 'subset') {
        return expected.parentEnum.area === c.area && expected.parentEnum.name === c.enumName && expected.members.includes(c.name);
      }
      return false;
    case 'lattice_rung':
      return expected.kind === 'lattice' && expected.area === c.area && expected.name === c.latticeName;
    case 'union_variant':
      return expected.kind === 'union' && expected.area === c.area && (expected.genericBaseName ?? expected.name) === c.unionName;
  }
}
