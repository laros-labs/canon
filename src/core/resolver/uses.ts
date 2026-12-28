import type { Diagnostic } from '../diagnostics.ts';
import {
  addDiag,
  checkCrossPackageAreaRef,
  checkCrossPackageCallableRef,
  checkCrossPackageTypeRef,
  fileForSpan,
  isCrossPackageRef,
  type AreaEnv,
  type ProgramEnv,
} from '../env.ts';

export function resolveUses(area: AreaEnv, program: ProgramEnv, diags: Diagnostic[]): void {
  const seenPerFile = new Map<string, Set<string>>();
  const seenInArea = new Set<string>();
  for (const u of area.spec.uses) {
    const targetAreaName = u.area.name;
    const targetArea = program.areas.get(targetAreaName);
    if (targetArea === undefined) {
      addDiag(diags, 'E201', fileForSpan(area, u.area.span), u.area.span, `Unknown area "${targetAreaName}" in use declaration.`, {
        area: area.areaName,
      });
      continue;
    }
    const crossPkgAreaErr = checkCrossPackageAreaRef(area, targetArea, false);
    if (crossPkgAreaErr !== null) {
      addDiag(diags, crossPkgAreaErr.code, fileForSpan(area, u.area.span), u.area.span, crossPkgAreaErr.message, {
        area: area.areaName,
      });
      continue;
    }
    const crossPkg = isCrossPackageRef(area, targetArea);

    for (const sym of u.symbols) {
      const key = `${targetAreaName}::${sym.name}`;
      const useFile = fileForSpan(area, sym.span);
      let fileSeen = seenPerFile.get(useFile);
      if (fileSeen === undefined) {
        fileSeen = new Set<string>();
        seenPerFile.set(useFile, fileSeen);
      }
      if (fileSeen.has(key)) {
        addDiag(diags, 'E202', useFile, sym.span, `Duplicate import "${key}".`, { area: area.areaName });
        continue;
      }
      fileSeen.add(key);
      if (seenInArea.has(key)) {
        continue;
      }
      seenInArea.add(key);

      let resolvedAny = false;
      const typeEntry = targetArea.types.get(sym.name);
      if (typeEntry !== undefined) {
        resolvedAny = true;
        const depTypeErr = crossPkg ? checkCrossPackageTypeRef(area, targetArea, typeEntry, key) : null;
        if (depTypeErr !== null) {
          addDiag(diags, depTypeErr.code, useFile, sym.span, depTypeErr.message, { area: area.areaName });
        } else if (typeEntry.semType.kind === 'entity' && !area.readsAreas.has(targetAreaName)) {
          addDiag(
            diags,
            'E220',
            useFile,
            sym.span,
            `Cannot import stateful entity "${sym.name}" from area "${targetAreaName}" without "reads ${targetAreaName}".`,
            { area: area.areaName },
          );
        } else if (area.types.has(sym.name) || area.importedTypes.has(sym.name)) {
          addDiag(diags, 'E202', useFile, sym.span, `Imported type "${sym.name}" conflicts with an existing declaration in scope.`, {
            area: area.areaName,
          });
        } else {
          area.importedTypes.set(sym.name, typeEntry);
          area.importedTypeSpans.set(sym.name, sym.span);
          for (const [qKey, cEntry] of targetArea.qualifiedConstructors) {
            if (qKey.startsWith(`${sym.name}::`)) {
              area.importedQualifiedConstructors.set(qKey, cEntry);
              const list = area.importedConstructors.get(cEntry.name) ?? [];
              list.push(cEntry);
              area.importedConstructors.set(cEntry.name, list);
            }
          }
          if (typeEntry.decl.kind === 'EnumDecl') {
            const pKey = `${targetAreaName}::${sym.name}`;
            const partList = targetArea.partitionsByEnum.get(pKey);
            if (partList !== undefined) {
              area.partitionsByEnum.set(pKey, partList);
            }
            for (const sub of typeEntry.decl.subDecls) {
              if (sub.kind === 'subset') {
                const subEntry = targetArea.types.get(sub.name.name);
                if (subEntry !== undefined && !area.types.has(sub.name.name) && !area.importedTypes.has(sub.name.name)) {
                  area.importedTypes.set(sub.name.name, subEntry);
                  area.importedTypeSpans.set(sub.name.name, sym.span);
                }
              } else {
                for (const arm of sub.arms) {
                  const armEntry = targetArea.types.get(arm.name.name);
                  if (armEntry !== undefined && !area.types.has(arm.name.name) && !area.importedTypes.has(arm.name.name)) {
                    area.importedTypes.set(arm.name.name, armEntry);
                    area.importedTypeSpans.set(arm.name.name, sym.span);
                  }
                }
              }
            }
          }
        }
      }

      const callEntry = targetArea.callables.get(sym.name);
      if (callEntry !== undefined) {
        resolvedAny = true;
        const depCallErr = crossPkg ? checkCrossPackageCallableRef(area, targetArea, callEntry, key) : null;
        if (depCallErr !== null) {
          addDiag(diags, depCallErr.code, useFile, sym.span, depCallErr.message, { area: area.areaName });
        } else if (callEntry.kind === 'action' || callEntry.kind === 'effect') {
          addDiag(
            diags,
            'E220',
            useFile,
            sym.span,
            `Cannot import ${callEntry.kind} "${sym.name}" from area "${targetAreaName}"; actions and effects are never importable across areas.`,
            { area: area.areaName },
          );
        } else if ((callEntry.kind === 'check' || callEntry.kind === 'query') && !area.readsAreas.has(targetAreaName)) {
          addDiag(
            diags,
            'E220',
            useFile,
            sym.span,
            `Cannot import ${callEntry.kind} "${sym.name}" from area "${targetAreaName}" without "reads ${targetAreaName}".`,
            { area: area.areaName },
          );
        } else if (callEntry.kind === 'binds_fn' && callEntry.isExternFn !== true) {
          addDiag(
            diags,
            'E220',
            useFile,
            sym.span,
            `Cannot import external binding "${sym.name}" from area "${targetAreaName}"; cross-area calls must be pure rules/grids.`,
            { area: area.areaName },
          );
        } else if (area.callables.has(sym.name) || area.importedCallables.has(sym.name)) {
          addDiag(diags, 'E202', useFile, sym.span, `Imported callable "${sym.name}" conflicts with an existing declaration in scope.`, {
            area: area.areaName,
          });
        } else {
          area.importedCallables.set(sym.name, callEntry);
        }
      }

      if (targetArea.adapters.has(sym.name)) {
        resolvedAny = true;
        addDiag(
          diags,
          'E220',
          useFile,
          sym.span,
          `Cannot import adapter "${sym.name}" from area "${targetAreaName}"; use only imports types and pure rules/grids.`,
          { area: area.areaName },
        );
      }

      const importNamedEntry = <T extends { readonly isPub: boolean }>(
        label: string,
        entry: T | undefined,
        localMap: ReadonlyMap<string, T> | undefined,
        importedMap: Map<string, T> | undefined,
      ): void => {
        if (entry === undefined) return;
        resolvedAny = true;
        if (crossPkg && !entry.isPub) {
          addDiag(diags, 'E201', useFile, sym.span, `${label} "${sym.name}" in area "${targetAreaName}" is private.`, {
            area: area.areaName,
          });
        } else if (localMap?.has(sym.name) || importedMap?.has(sym.name)) {
          addDiag(
            diags,
            'E202',
            useFile,
            sym.span,
            `Imported ${label.toLowerCase()} "${sym.name}" conflicts with an existing declaration in scope.`,
            { area: area.areaName },
          );
        } else {
          importedMap?.set(sym.name, entry);
        }
      };

      importNamedEntry('Const', targetArea.consts?.get(sym.name), area.consts, area.importedConsts);
      importNamedEntry('Mixin', targetArea.mixins?.get(sym.name), area.mixins, area.importedMixins);

      if (!resolvedAny) {
        addDiag(diags, 'E201', useFile, sym.span, `Symbol "${sym.name}" does not exist in area "${targetAreaName}".`, {
          area: area.areaName,
        });
      }
    }
  }
}
