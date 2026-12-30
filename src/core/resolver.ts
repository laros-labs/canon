import type { SpecFile } from './ast.ts';
import { canonicalTargetId, isKnownTargetAlias } from './target.ts';
import type { Diagnostic, Span } from './diagnostics.ts';
import {
  addDiag,
  checkCrossPackageAreaRef,
  checkCrossPackageTypeRef,
  fileForSpan,
  type AreaEnv,
  type CheckedFileInput,
  type CheckOptions,
  type ProgramEnv,
} from './env.ts';
import { partitionAndMergeAreaFiles } from './resolver/fragments.ts';
import { allEntitiesAllowedInArea, checkCrossAreaQualifiedTypeRefs, detectReadsCycles } from './resolver/cross-area.ts';
import { collectAreaCrossRefs } from './resolver/cross-refs.ts';
import { checkGenericExpandingCycles, checkRecTypes, resolveRecTypeMaxDepths } from './resolver/generics.ts';
import { checkAreaRulesAndPurity } from './resolver/purity.ts';
import { topoSortDag } from './resolver/topo.ts';
import { populateAreaSkeletons } from './resolver/skeletons.ts';
import { resolveAreaAliases, resolveAreaTypesAndSigs } from './resolver/types.ts';
import { resolveUses } from './resolver/uses.ts';
import { checkAtomEntities, checkDeclRationales, checkNonEntityCycles } from './resolver/validation.ts';
import { containsEntityType } from './types.ts';

export * from './env.ts';

export type ResolveResult = { readonly program: ProgramEnv; readonly diagnostics: readonly Diagnostic[] };

function normalizeFileInputs(files: readonly (SpecFile | CheckedFileInput)[]): readonly CheckedFileInput[] {
  return files.map(item => ('ast' in item ? item : { file: `${item.area.name.name}.canon`, ast: item }));
}

export function resolveProgram(files: readonly (SpecFile | CheckedFileInput)[], options?: CheckOptions): ResolveResult {
  const inputs = normalizeFileInputs(files);
  const strictImportsOnly = options?.strictImportsOnly === true;
  const diags: Diagnostic[] = [];
  const areas = new Map<string, AreaEnv>();

  // Step 1: Partition primary/fragment files, merge area specs, and create AreaEnvs
  for (const merged of partitionAndMergeAreaFiles(inputs, diags, options?.originByFile)) {
    const { areaName, originMeta, primary, fragments, files, fileSet, mergedSpec: spec } = merged;
    const file = primary.file;

    let importsOnly: Set<string> | null = null;
    const readsAreas = new Set<string>();
    const ownsEnums = new Set<string>();
    const bindsSchemaTargets = new Set<string>();
    const adapters = new Map<string, Span>();
    const adapterTargetKeys = new Set<string>();
    for (const c of spec.area.clauses) {
      if (
        (c.kind === 'binds_fn' || c.kind === 'binds_schema' || c.kind === 'binds_adapter') &&
        c.forTarget !== undefined &&
        !isKnownTargetAlias(c.forTarget.name)
      ) {
        addDiag(
          diags,
          'E508',
          file,
          c.forTarget.span,
          `Unknown target "${c.forTarget.name}" in "for ${c.forTarget.name}" binding clause (expected ts/typescript, js/javascript/jsdoc, py/python, or rs/rust).`,
          { area: areaName },
        );
      }
      const collectUniqueAreas = (
        items: readonly { readonly name: string; readonly span: Parameters<typeof addDiag>[3] }[],
        target: Set<string>,
        selfCode: 'E504' | 'E229',
        selfMsg: string,
        label: string,
      ): void => {
        for (const a of items) {
          if (a.name === areaName) {
            addDiag(diags, selfCode, file, a.span, selfMsg, { area: areaName });
          } else if (target.has(a.name)) {
            addDiag(diags, 'E202', file, a.span, `Duplicate area "${a.name}" in "${label}".`, { area: areaName });
          } else {
            target.add(a.name);
          }
        }
      };
      if (c.kind === 'imports_only') {
        if (importsOnly === null) importsOnly = new Set<string>();
        collectUniqueAreas(c.areas, importsOnly, 'E504', `Area "${areaName}" cannot list itself in "imports only".`, 'imports only');
      } else if (c.kind === 'reads') {
        collectUniqueAreas(c.areas, readsAreas, 'E229', `Area "${areaName}" cannot declare "reads" on itself.`, 'reads');
      } else if (c.kind === 'owns_enum') {
        for (const e of c.enums) ownsEnums.add(e.name);
      } else if (c.kind === 'binds_schema') {
        if (c.target.area === undefined) {
          bindsSchemaTargets.add(c.target.name.name);
        }
      } else if (c.kind === 'binds_adapter') {
        const tKey = c.forTarget !== undefined ? canonicalTargetId(c.forTarget.name) : '*';
        const seenKey = `${c.name.name}::${tKey}`;
        const untargetedKey = `${c.name.name}::*`;
        if (adapterTargetKeys.has(seenKey) || adapterTargetKeys.has(untargetedKey) || (tKey === '*' && adapters.has(c.name.name))) {
          addDiag(diags, 'E202', file, c.name.span, `Duplicate adapter binding "${c.name.name}".`, { area: areaName });
        } else {
          adapterTargetKeys.add(seenKey);
          if (!adapters.has(c.name.name)) adapters.set(c.name.name, c.name.span);
        }
      }
    }

    areas.set(areaName, {
      file,
      files,
      fileSet,
      fragments,
      spec,
      areaName,
      origin: originMeta.origin,
      ...(originMeta.depKey !== undefined ? { depKey: originMeta.depKey } : {}),
      ...(originMeta.canonicalPackageId !== undefined ? { canonicalPackageId: originMeta.canonicalPackageId } : {}),
      ...(originMeta.depManifestCodec !== undefined ? { depManifestCodec: originMeta.depManifestCodec } : {}),
      header: spec.area,
      types: new Map(),
      callables: new Map(),
      constructors: new Map(),
      qualifiedConstructors: new Map(),
      partitionsByEnum: new Map(),
      stateFields: new Map(),
      consts: new Map(),
      constInts: new Map(),
      mixins: new Map(),
      views: new Map(),
      workflows: new Map(),
      workflowSigs: new Map(),
      adapters,
      bindsSchemaTargets,
      importsOnly,
      readsAreas,
      transitiveReadsAreas: new Set(),
      ownsEnums,
      importedTypes: new Map(),
      importedTypeSpans: new Map(),
      importedConsts: new Map(),
      importedMixins: new Map(),
      importedCallables: new Map(),
      importedConstructors: new Map(),
      importedQualifiedConstructors: new Map(),
    });
  }

  // Step 2: Check area dependency graph & cycles (`E504`, `E229`)
  const areaEdges = new Map<string, Set<string>>();
  const readsEdges = new Map<string, Set<string>>();
  for (const area of areas.values()) {
    const deps = new Set<string>();
    const rDeps = new Set<string>();
    for (const c of area.header.clauses) {
      if (c.kind !== 'reads') continue;
      for (const a of c.areas) {
        if (a.name === area.areaName) continue;
        if (!areas.has(a.name)) {
          addDiag(diags, 'E201', area.file, a.span, `Unknown area "${a.name}" in "reads" clause.`, { area: area.areaName });
          continue;
        }
        const readsAreaEnv = areas.get(a.name)!;
        const depReadsErr = checkCrossPackageAreaRef(area, readsAreaEnv, true);
        if (depReadsErr !== null) {
          addDiag(diags, depReadsErr.code, area.file, a.span, depReadsErr.message, { area: area.areaName });
          continue;
        }
        if (area.importsOnly !== null && !area.importsOnly.has(a.name)) {
          addDiag(diags, 'E504', area.file, a.span, `Area "${area.areaName}" cannot read "${a.name}" (not listed in "imports only").`, {
            area: area.areaName,
          });
        }
        rDeps.add(a.name);
        deps.add(a.name);
      }
    }
    readsEdges.set(area.areaName, rDeps);
    for (const u of area.spec.uses) {
      const target = u.area.name;
      if (target === area.areaName) {
        addDiag(diags, 'E504', fileForSpan(area, u.span), u.span, `Area "${area.areaName}" cannot import from itself.`, {
          area: area.areaName,
        });
        continue;
      }
      if (area.importsOnly !== null && !area.importsOnly.has(target)) {
        addDiag(
          diags,
          'E504',
          fileForSpan(area, u.area.span),
          u.area.span,
          `Area "${area.areaName}" cannot import from "${target}" (not listed in "imports only").`,
          { area: area.areaName },
        );
      }
      if (areas.has(target)) {
        deps.add(target);
      }
    }
    if (area.importsOnly !== null) {
      if (strictImportsOnly) {
        const seenImports = new Set<string>();
        for (const c of area.header.clauses) {
          if (c.kind !== 'imports_only') continue;
          for (const a of c.areas) {
            if (a.name === area.areaName || seenImports.has(a.name)) continue;
            seenImports.add(a.name);
            if (!areas.has(a.name)) {
              addDiag(diags, 'E201', area.file, a.span, `Unknown area "${a.name}" in "imports only" clause.`, { area: area.areaName });
            }
          }
        }
      }
      for (const dep of area.importsOnly) {
        if (dep !== area.areaName && areas.has(dep)) {
          deps.add(dep);
        }
      }
      const checkedImpOnly = new Set<string>();
      for (const c of area.header.clauses) {
        if (c.kind !== 'imports_only') continue;
        for (const a of c.areas) {
          if (a.name === area.areaName || checkedImpOnly.has(a.name)) continue;
          checkedImpOnly.add(a.name);
          const targetAreaEnv = areas.get(a.name);
          if (targetAreaEnv === undefined) continue;
          const depImpErr = checkCrossPackageAreaRef(area, targetAreaEnv, false);
          if (depImpErr !== null) {
            addDiag(diags, depImpErr.code, fileForSpan(area, a.span), a.span, depImpErr.message, { area: area.areaName });
          }
        }
      }
    }
    const crossRefs = collectAreaCrossRefs(area);
    for (const r of crossRefs.refs) {
      if (r.area !== undefined && r.area.name !== area.areaName && areas.has(r.area.name)) {
        deps.add(r.area.name);
      }
    }
    for (const qn of crossRefs.qualifiedNames) {
      if (qn.segments.length >= 2) {
        const target = qn.segments[0]!.name;
        if (target !== area.areaName && areas.has(target)) {
          deps.add(target);
        }
      }
    }
    areaEdges.set(area.areaName, deps);
  }

  detectReadsCycles(areas, readsEdges, diags);
  const areaOrder = topoSortAreas(areas, areaEdges, diags);
  for (const area of areaOrder) {
    for (const depName of area.readsAreas) {
      const dep = areas.get(depName);
      if (dep === undefined) continue;
      area.transitiveReadsAreas.add(depName);
      for (const tr of dep.transitiveReadsAreas) area.transitiveReadsAreas.add(tr);
    }
  }
  const program: ProgramEnv = { areas, areaOrder };

  // Step 3: Populate skeleton declarations
  for (const area of areaOrder) {
    populateAreaSkeletons(area, diags);
  }

  // Step 4: Resolve `use` declarations across areas
  for (const area of areaOrder) {
    resolveUses(area, program, diags);
  }

  // Step 4b: Resolve `rec ... depth CONST` bounds in place before type/generic resolution copies `semType`
  for (const area of areaOrder) {
    resolveRecTypeMaxDepths(area, program);
  }

  // Step 5: Resolve type aliases across all areas first, then field types, callable signatures,
  // state fields, binds schema, owns enum (mutating skeletons in place for forward/cross-area refs).
  for (const area of areaOrder) {
    resolveAreaAliases(area, program, diags);
  }
  for (const area of areaOrder) {
    resolveAreaTypesAndSigs(area, program, diags);
  }

  // Step 5b: Reject imported types & cross-area qualified TypeRefs that reference entity types outside `reads` closure (`E220`)
  for (const area of areaOrder) {
    for (const [symName, typeEntry] of area.importedTypes) {
      const targetArea = program.areas.get(typeEntry.area);
      if (targetArea !== undefined) {
        const depTypeErr = checkCrossPackageTypeRef(area, targetArea, typeEntry, symName);
        if (depTypeErr !== null) {
          const span = area.importedTypeSpans.get(symName) ?? typeEntry.span;
          addDiag(diags, depTypeErr.code, fileForSpan(area, span), span, depTypeErr.message, { area: area.areaName });
          continue;
        }
      }
      if (containsEntityType(typeEntry.semType) && !allEntitiesAllowedInArea(typeEntry.semType, area)) {
        const span = area.importedTypeSpans.get(symName) ?? typeEntry.span;
        addDiag(
          diags,
          'E220',
          fileForSpan(area, span),
          span,
          `Cannot import type "${symName}" from area "${typeEntry.area}" because it references a stateful entity outside "reads".`,
          { area: area.areaName },
        );
      }
    }
    checkCrossAreaQualifiedTypeRefs(area, program, diags);
  }

  // Step 6: Validate non-entity type cycles (E209), generic expanding cycles / rec bounds (E227), atom->entity (E223), rationale policy (E217)
  for (const area of areaOrder) {
    checkNonEntityCycles(area, program, diags);
    checkGenericExpandingCycles(area, program, diags);
    checkRecTypes(area, diags);
    checkAtomEntities(area, diags);
    checkDeclRationales(area, diags);
  }

  // Step 7: Rule/grid DAG (E210), bottom-up Pure/StateReader classification, grid purity (E212),
  // binds fn purity (E507), and cross-area stateful import (E220).
  for (const area of areaOrder) {
    checkAreaRulesAndPurity(area, program, diags);
  }

  return { program, diagnostics: diags };
}

function topoSortAreas(areas: Map<string, AreaEnv>, edges: Map<string, Set<string>>, diags: Diagnostic[]): AreaEnv[] {
  const names = topoSortDag(
    areas.keys(),
    name => edges.get(name) ?? [],
    (cycle, name) => {
      const area = areas.get(name)!;
      addDiag(diags, 'E504', area.file, area.header.name.span, `Circular area import dependency detected: ${cycle.join(' -> ')}.`, {
        area: area.areaName,
      });
    },
  );
  return names.map(name => areas.get(name)!).filter(a => a !== undefined);
}
