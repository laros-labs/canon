import type { Diagnostic } from '../diagnostics.ts';
import { addDiag, type AreaEnv, type CallableEntry, type ProgramEnv } from '../env.ts';
import { containsEntityType, unwrapType, type SemType } from '../types.ts';
import { collectAreaCrossRefs } from './cross-refs.ts';

export function allEntitiesAllowedInArea(
  t: SemType,
  area: AreaEnv,
  visited: Set<string> = new Set(),
): boolean {
  const u = unwrapType(t);
  switch (u.kind) {
    case 'entity':
      return u.area === area.areaName || area.transitiveReadsAreas.has(u.area);
    case 'error': case 'never': case 'unit': case 'bool': case 'int':
    case 'timestamp': case 'duration': case 'string': case 'refined': case 'refined_alias':
    case 'enum': case 'subset': case 'lattice': case 'opaque': case 'type_param':
    case 'state': case 'any_result': case 'atom':
      return true;
    case 'tuple':
      return u.elems.every((el) => allEntitiesAllowedInArea(el, area, visited));
    case 'record': {
      const key = u.name !== undefined ? `rec:${u.area ?? ''}::${u.name}` : undefined;
      if (key !== undefined) {
        if (visited.has(key)) return true;
        visited.add(key);
      }
      for (const ft of u.fields.values()) {
        if (!allEntitiesAllowedInArea(ft, area, visited)) {
          if (key !== undefined) visited.delete(key);
          return false;
        }
      }
      if (key !== undefined) visited.delete(key);
      return true;
    }
    case 'union': {
      const key = `union:${u.area}::${u.name}`;
      if (visited.has(key)) return true;
      visited.add(key);
      for (const args of u.variants.values()) {
        for (const arg of args) {
          if (!allEntitiesAllowedInArea(arg, area, visited)) {
            visited.delete(key);
            return false;
          }
        }
      }
      visited.delete(key);
      return true;
    }
    case 'option':
    case 'set':
    case 'list':
      return allEntitiesAllowedInArea(u.elem, area, visited);
    case 'result':
      return allEntitiesAllowedInArea(u.ok, area, visited) && allEntitiesAllowedInArea(u.err, area, visited);
    case 'map':
      return allEntitiesAllowedInArea(u.key, area, visited) && allEntitiesAllowedInArea(u.value, area, visited);
  }
}

export function callableContainsEntityType(entry: CallableEntry): boolean {
  if (entry.kind === 'action' || entry.kind === 'effect') return true;
  if ('returnType' in entry && containsEntityType(entry.returnType)) return true;
  if ('errorType' in entry && containsEntityType(entry.errorType)) return true;
  return entry.params.some((p) => containsEntityType(p.type));
}

export function callableEntitiesAllowedInArea(entry: CallableEntry, area: AreaEnv): boolean {
  if (entry.kind === 'action' || entry.kind === 'effect' || entry.kind === 'binds_fn') return false;
  if ('returnType' in entry && !allEntitiesAllowedInArea(entry.returnType, area)) return false;
  if ('errorType' in entry && !allEntitiesAllowedInArea(entry.errorType, area)) return false;
  return entry.params.every((p) => allEntitiesAllowedInArea(p.type, area));
}

export function detectReadsCycles(
  areas: Map<string, AreaEnv>,
  readsEdges: Map<string, Set<string>>,
  diags: Diagnostic[],
): void {
  const state = new Map<string, 0 | 1 | 2>();
  const reported = new Set<string>();
  const dfs = (name: string, stack: string[]) => {
    const st = state.get(name) ?? 0;
    if (st === 2) return;
    if (st === 1) {
      if (!reported.has(name)) {
        reported.add(name);
        const area = areas.get(name)!;
        const idx = stack.indexOf(name);
        const cycle = [...stack.slice(idx), name].join(' -> ');
        const readsClause = area.header.clauses.find((c) => c.kind === 'reads');
        addDiag(
          diags,
          'E229',
          area.file,
          readsClause?.span ?? area.header.name.span,
          `Circular "reads" dependency detected: ${cycle}.`,
          { area: area.areaName },
        );
      }
      return;
    }
    state.set(name, 1);
    stack.push(name);
    for (const dep of readsEdges.get(name) ?? []) {
      dfs(dep, stack);
    }
    stack.pop();
    state.set(name, 2);
  };
  for (const name of areas.keys()) dfs(name, []);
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
          if (typeEntry !== undefined && !allEntitiesAllowedInArea(typeEntry.semType, area)) {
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
      if (!area.readsAreas.has(r.area.name) || !allEntitiesAllowedInArea(targetEntry.semType, area)) {
        addDiag(
          diags,
          'E220',
          area.file,
          r.span,
          `Cannot reference stateful entity type "${r.area.name}::${r.name.name}" across area boundaries without "reads ${r.area.name}".`,
          { area: area.areaName },
        );
      }
    }
  }
}
