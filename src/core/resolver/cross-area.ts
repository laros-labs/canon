import type { Diagnostic } from '../diagnostics.ts';
import { addDiag, type AreaEnv, type CallableEntry, type ProgramEnv } from '../env.ts';
import { containsEntityType } from '../types.ts';
import { collectAreaCrossRefs } from './cross-refs.ts';

export function callableContainsEntityType(entry: CallableEntry): boolean {
  if (entry.kind === 'action') return true;
  if (containsEntityType(entry.returnType)) return true;
  return entry.params.some((p) => containsEntityType(p.type));
}

export function checkCrossAreaQualifiedTypeRefs(
  area: AreaEnv,
  program: ProgramEnv,
  diags: Diagnostic[],
): void {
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
          if (typeEntry !== undefined && containsEntityType(typeEntry.semType)) {
            refs.push({ area: tgt.segments[0]!, name: tgt.segments[1]!, span: tgt.span });
          }
          const callEntry = targetArea?.callables.get(symName);
          if (callEntry !== undefined && callableContainsEntityType(callEntry)) {
            addDiag(
              diags,
              'E220',
              area.file,
              tgt.span,
              `Cannot reference callable "${targetAreaName}::${symName}" across area boundaries because it involves stateful entities.`,
              { area: area.areaName },
            );
          }
        }
      }
    }
  }

  for (const r of refs) {
    if (r.area === undefined || r.area.name === area.areaName) continue;
    const targetArea = program.areas.get(r.area.name);
    const targetEntry = targetArea?.types.get(r.name.name);
    if (targetEntry !== undefined && containsEntityType(targetEntry.semType)) {
      addDiag(
        diags,
        'E220',
        area.file,
        r.span,
        `Cannot reference stateful entity type "${r.area.name}::${r.name.name}" across area boundaries.`,
        { area: area.areaName },
      );
    }
  }
}
