/**
 * Wire-level plan derived from `ExecutionPlan` closed defaults and codec edges.
 */

import type { AreaEnv, ProgramEnv } from '../env.ts';
import { compareCodePoints } from '../tokens.ts';
import { lowerExecution } from './plan-execution.ts';
import type { PlanSourceRef, WirePlan } from './plan-types.ts';

function isCodecTypeKind(kind: string): boolean {
  return kind === 'record' || kind === 'union' || kind === 'enum' || kind === 'subset' || kind === 'lattice';
}

/** Derives the area's `WirePlan` by reusing `ExecutionPlan` default evaluation. */
export function resolveWirePlan(area: AreaEnv, program: ProgramEnv): WirePlan {
  const execution = lowerExecution(area, program);
  const resolvedDefaults = execution.closedDefaults.filter(
    d => d.ownerKind === 'record' || d.ownerKind === 'union_variant',
  );
  const edgeMap = new Map<string, { readonly symbol: string; readonly source: PlanSourceRef }>();

  for (const entry of area.types.values()) {
    if (entry.codecOpts !== undefined || isCodecTypeKind(entry.semType.kind)) {
      edgeMap.set(entry.name, {
        symbol: entry.name,
        source: { area: area.areaName, symbol: entry.name, span: entry.span },
      });
    }
  }

  for (const clause of area.spec.area.clauses) {
    if (clause.kind === 'binds_schema') {
      const symbol =
        clause.target.area !== undefined
          ? `${clause.target.area.name}.${clause.target.name.name}`
          : clause.target.name.name;
      if (!edgeMap.has(symbol)) {
        edgeMap.set(symbol, {
          symbol,
          source: { area: area.areaName, symbol, span: clause.span },
        });
      }
    }
  }

  const codecEdges = [...edgeMap.keys()]
    .sort(compareCodePoints)
    .map(key => edgeMap.get(key)!);

  return {
    schemaVersion: 1,
    areaName: area.areaName,
    resolvedDefaults,
    codecEdges,
  };
}
