import type { Diagnostic } from '../diagnostics.ts';
import {
  addDiag,
  checkCrossPackageAreaRef,
  checkCrossPackageCallableRef,
  checkCrossPackageTypeRef,
  fileForSpan,
  isCrossPackageRef,
  type AreaEnv,
  type CallableEntry,
  type ProgramEnv,
} from '../env.ts';
import { containsEntityType, someSemType, type SemType } from '../types.ts';
import { collectAreaCrossRefs } from './cross-refs.ts';
import { topoSortDag } from './topo.ts';

export function allEntitiesAllowedInArea(t: SemType, area: AreaEnv): boolean {
  return !someSemType(t, u => u.kind === 'entity' && u.area !== area.areaName && !area.transitiveReadsAreas.has(u.area), { unwrap: true });
}

export function callableContainsEntityType(entry: CallableEntry): boolean {
  if (entry.kind === 'action' || entry.kind === 'effect') return true;
  if ('returnType' in entry && containsEntityType(entry.returnType)) return true;
  if ('errorType' in entry && containsEntityType(entry.errorType)) return true;
  return entry.params.some(p => containsEntityType(p.type));
}

export function callableEntitiesAllowedInArea(entry: CallableEntry, area: AreaEnv): boolean {
  if (entry.kind === 'action' || entry.kind === 'effect' || entry.kind === 'binds_fn') return false;
  if ('returnType' in entry && !allEntitiesAllowedInArea(entry.returnType, area)) return false;
  if ('errorType' in entry && !allEntitiesAllowedInArea(entry.errorType, area)) return false;
  return entry.params.every(p => allEntitiesAllowedInArea(p.type, area));
}

export function detectReadsCycles(areas: Map<string, AreaEnv>, readsEdges: Map<string, Set<string>>, diags: Diagnostic[]): void {
  topoSortDag(
    areas.keys(),
    name => readsEdges.get(name) ?? [],
    (cycle, name) => {
      const area = areas.get(name)!;
      const readsClause = area.header.clauses.find(c => c.kind === 'reads');
      addDiag(
        diags,
        'E229',
        area.file,
        readsClause?.span ?? area.header.name.span,
        `Circular "reads" dependency detected: ${cycle.join(' -> ')}.`,
        { area: area.areaName },
      );
    },
  );
}

export function checkCrossAreaQualifiedTypeRefs(area: AreaEnv, program: ProgramEnv, diags: Diagnostic[]): void {
  const { refs, qualifiedNames, sweepTargets, sweepAxes } = collectAreaCrossRefs(area);
  for (const qn of qualifiedNames) {
    if (qn.segments.length >= 3) {
      refs.push({ area: qn.segments[0]!, name: qn.segments[1]!, span: qn.span });
    }
  }
  for (const ax of sweepAxes) {
    if (ax.segments.length >= 2) {
      refs.push({ area: ax.segments[0]!, name: ax.segments[1]!, span: ax.span });
    }
  }
  for (const tgt of sweepTargets) {
    if (tgt.segments.length >= 2) {
      const targetAreaName = tgt.segments[0]!.name;
      if (targetAreaName !== area.areaName) {
        const targetArea = program.areas.get(targetAreaName);
        if (tgt.segments.length === 2) {
          const symName = tgt.segments[1]!.name;
          const typeEntry = targetArea?.types.get(symName);
          if (typeEntry !== undefined) {
            if (targetArea !== undefined && isCrossPackageRef(area, targetArea)) {
              const depTypeErr = checkCrossPackageTypeRef(area, targetArea, typeEntry, `${targetAreaName}::${symName}`);
              if (depTypeErr !== null) {
                addDiag(diags, depTypeErr.code, fileForSpan(area, tgt.span), tgt.span, depTypeErr.message, { area: area.areaName });
              }
            } else if (!allEntitiesAllowedInArea(typeEntry.semType, area)) {
              refs.push({ area: tgt.segments[0]!, name: tgt.segments[1]!, span: tgt.span });
            }
          }
          const callEntry = targetArea?.callables.get(symName);
          if (callEntry !== undefined) {
            if (targetArea !== undefined && isCrossPackageRef(area, targetArea)) {
              const depCallErr = checkCrossPackageCallableRef(area, targetArea, callEntry, `${targetAreaName}::${symName}`);
              if (depCallErr !== null) {
                addDiag(diags, depCallErr.code, fileForSpan(area, tgt.span), tgt.span, depCallErr.message, { area: area.areaName });
              }
            } else if (callableContainsEntityType(callEntry)) {
              addDiag(
                diags,
                'E220',
                fileForSpan(area, tgt.span),
                tgt.span,
                `Cannot reference callable "${targetAreaName}::${symName}" across area boundaries because it involves stateful entities.`,
                { area: area.areaName },
              );
            }
          }
        }
      }
    }
  }

  for (const r of refs) {
    if (r.area === undefined || r.area.name === area.areaName) continue;
    const targetArea = program.areas.get(r.area.name);
    if (targetArea !== undefined && isCrossPackageRef(area, targetArea)) {
      const areaErr = checkCrossPackageAreaRef(area, targetArea, false);
      if (areaErr !== null) {
        addDiag(diags, areaErr.code, fileForSpan(area, r.span), r.span, areaErr.message, { area: area.areaName });
        continue;
      }
      const targetEntry = targetArea.types.get(r.name.name);
      if (targetEntry !== undefined) {
        const depTypeErr = checkCrossPackageTypeRef(area, targetArea, targetEntry, `${r.area.name}::${r.name.name}`);
        if (depTypeErr !== null) {
          addDiag(diags, depTypeErr.code, fileForSpan(area, r.span), r.span, depTypeErr.message, { area: area.areaName });
        }
      }
      continue;
    }
    const targetEntry = targetArea?.types.get(r.name.name);
    if (targetEntry !== undefined && containsEntityType(targetEntry.semType)) {
      if (!area.readsAreas.has(r.area.name) || !allEntitiesAllowedInArea(targetEntry.semType, area)) {
        addDiag(
          diags,
          'E220',
          fileForSpan(area, r.span),
          r.span,
          `Cannot reference stateful entity type "${r.area.name}::${r.name.name}" across area boundaries without "reads ${r.area.name}".`,
          { area: area.areaName },
        );
      }
    }
  }
}
