import type { SpecFile } from './ast.ts';
import type { Diagnostic, Span } from './diagnostics.ts';
import {
  addDiag,
  type AreaEnv,
  type CheckedFileInput,
  type CheckOptions,
  type ProgramEnv,
} from './env.ts';
import {
  allEntitiesAllowedInArea,
  checkCrossAreaQualifiedTypeRefs,
  detectReadsCycles,
} from './resolver/cross-area.ts';
import { collectAreaCrossRefs } from './resolver/cross-refs.ts';
import { checkGenericExpandingCycles, checkRecTypes } from './resolver/generics.ts';
import { checkAreaRulesAndPurity } from './resolver/purity.ts';
import { populateAreaSkeletons } from './resolver/skeletons.ts';
import { resolveAreaAliases, resolveAreaTypesAndSigs } from './resolver/types.ts';
import { resolveUses } from './resolver/uses.ts';
import {
  checkAtomEntities,
  checkDeclRationales,
  checkNonEntityCycles,
} from './resolver/validation.ts';
import { containsEntityType } from './types.ts';

export * from './env.ts';

export type ResolveResult = {
  readonly program: ProgramEnv;
  readonly diagnostics: readonly Diagnostic[];
};

function normalizeFileInputs(
  files: readonly (SpecFile | CheckedFileInput)[],
): readonly CheckedFileInput[] {
  return files.map((item) =>
    'ast' in item
      ? item
      : { file: `${item.area.name.name}.canon`, ast: item },
  );
}

export function resolveProgram(
  files: readonly (SpecFile | CheckedFileInput)[],
  options?: CheckOptions,
): ResolveResult {
  const inputs = normalizeFileInputs(files);
  const strictImportsOnly = options?.strictImportsOnly === true;
  const diags: Diagnostic[] = [];
  const areas = new Map<string, AreaEnv>();

  // Step 1: Create AreaEnvs & check duplicate area names
  for (const { file, ast: spec } of inputs) {
    const areaName = spec.area.name.name;
    if (areas.has(areaName)) {
      addDiag(
        diags,
        'E202',
        file,
        spec.area.name.span,
        `Duplicate area declaration "${areaName}".`,
        { area: areaName },
      );
      continue;
    }

    let importsOnly: Set<string> | null = null;
    const readsAreas = new Set<string>();
    const ownsEnums = new Set<string>();
    const bindsSchemaTargets = new Set<string>();
    const adapters = new Map<string, Span>();
    for (const c of spec.area.clauses) {
      if (c.kind === 'imports_only') {
        if (importsOnly === null) importsOnly = new Set<string>();
        for (const a of c.areas) {
          if (a.name === areaName) {
            addDiag(
              diags,
              'E504',
              file,
              a.span,
              `Area "${areaName}" cannot list itself in "imports only".`,
              { area: areaName },
            );
          } else if (importsOnly.has(a.name)) {
            addDiag(
              diags,
              'E202',
              file,
              a.span,
              `Duplicate area "${a.name}" in "imports only".`,
              { area: areaName },
            );
          } else {
            importsOnly.add(a.name);
          }
        }
      } else if (c.kind === 'reads') {
        for (const a of c.areas) {
          if (a.name === areaName) {
            addDiag(diags, 'E229', file, a.span, `Area "${areaName}" cannot declare "reads" on itself.`, { area: areaName });
          } else if (readsAreas.has(a.name)) {
            addDiag(diags, 'E202', file, a.span, `Duplicate area "${a.name}" in "reads".`, { area: areaName });
          } else {
            readsAreas.add(a.name);
          }
        }
      } else if (c.kind === 'owns_enum') {
        for (const e of c.enums) ownsEnums.add(e.name);
      } else if (c.kind === 'binds_schema') {
        if (c.target.area === undefined) {
          bindsSchemaTargets.add(c.target.name.name);
        }
      } else if (c.kind === 'binds_adapter') {
        if (adapters.has(c.name.name)) {
          addDiag(
            diags,
            'E202',
            file,
            c.name.span,
            `Duplicate adapter binding "${c.name.name}".`,
            { area: areaName },
          );
        } else {
          adapters.set(c.name.name, c.name.span);
        }
      }
    }

    areas.set(areaName, {
      file,
      spec,
      areaName,
      header: spec.area,
      types: new Map(),
      callables: new Map(),
      constructors: new Map(),
      qualifiedConstructors: new Map(),
      partitionsByEnum: new Map(),
      stateFields: new Map(),
      adapters,
      bindsSchemaTargets,
      importsOnly,
      readsAreas,
      transitiveReadsAreas: new Set(),
      ownsEnums,
      importedTypes: new Map(),
      importedTypeSpans: new Map(),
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
        if (area.importsOnly !== null && !area.importsOnly.has(a.name)) {
          addDiag(diags, 'E504', area.file, a.span, `Area "${area.areaName}" cannot read "${a.name}" (not listed in "imports only").`, { area: area.areaName });
        }
        rDeps.add(a.name);
        deps.add(a.name);
      }
    }
    readsEdges.set(area.areaName, rDeps);
    for (const u of area.spec.uses) {
      const target = u.area.name;
      if (target === area.areaName) {
        addDiag(
          diags,
          'E504',
          area.file,
          u.span,
          `Area "${area.areaName}" cannot import from itself.`,
          { area: area.areaName },
        );
        continue;
      }
      if (area.importsOnly !== null && !area.importsOnly.has(target)) {
        addDiag(
          diags,
          'E504',
          area.file,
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
              addDiag(
                diags,
                'E201',
                area.file,
                a.span,
                `Unknown area "${a.name}" in "imports only" clause.`,
                { area: area.areaName },
              );
            }
          }
        }
      }
      for (const dep of area.importsOnly) {
        if (dep !== area.areaName && areas.has(dep)) {
          deps.add(dep);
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
      if (containsEntityType(typeEntry.semType) && !allEntitiesAllowedInArea(typeEntry.semType, area)) {
        const span = area.importedTypeSpans.get(symName) ?? typeEntry.span;
        addDiag(
          diags,
          'E220',
          area.file,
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

function topoSortAreas(
  areas: Map<string, AreaEnv>,
  edges: Map<string, Set<string>>,
  diags: Diagnostic[],
): AreaEnv[] {
  const state = new Map<string, 0 | 1 | 2>();
  const order: AreaEnv[] = [];
  const reportedCycle = new Set<string>();

  const dfs = (name: string, stack: string[]) => {
    const st = state.get(name) ?? 0;
    if (st === 2) return;
    if (st === 1) {
      if (!reportedCycle.has(name)) {
        reportedCycle.add(name);
        const area = areas.get(name)!;
        const idx = stack.indexOf(name);
        const cycle = [...stack.slice(idx), name].join(' -> ');
        addDiag(
          diags,
          'E504',
          area.file,
          area.header.name.span,
          `Circular area import dependency detected: ${cycle}.`,
          { area: area.areaName },
        );
      }
      return;
    }
    state.set(name, 1);
    stack.push(name);
    for (const dep of edges.get(name) ?? []) {
      dfs(dep, stack);
    }
    stack.pop();
    state.set(name, 2);
    const a = areas.get(name);
    if (a !== undefined) order.push(a);
  };

  for (const name of areas.keys()) {
    dfs(name, []);
  }
  return order;
}
