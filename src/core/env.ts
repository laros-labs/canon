import type { AreaOrigin } from './canon_core.types.canon.ts';
import type { CodecOptions } from './config-codec.ts';
import type { AreaEnv, CheckOptions as BaseCheckOptions, ProgramEnv } from './env-state.ts';
import { compareCodePoints } from './tokens.ts';
import type { VerificationBackendRegistry } from './verification/registry.ts';
import type { VerificationBudget } from './verification/types.ts';
export * from './env-state.ts';
export * from './env-resolve.ts';

export interface SpecOriginMeta {
  readonly origin: AreaOrigin;
  readonly depKey?: string;
  readonly canonicalPackageId?: string;
  readonly depManifestCodec?: CodecOptions;
}

export function isExternalArea(area: { readonly origin?: AreaOrigin }): boolean {
  return (area.origin ?? 'area_local') !== 'area_local';
}

/** Returns transitive `reads` dependency areas of `area` in topological order (roots before dependents). */
export function getTransitiveDepsInOrder(area: AreaEnv, program: ProgramEnv): readonly AreaEnv[] {
  if (area.transitiveReadsAreas.size === 0) return [];
  const deps = program.areaOrder
    .filter(a => area.transitiveReadsAreas.has(a.areaName))
    .sort((a, b) => compareCodePoints(a.areaName, b.areaName));
  const visited = new Set<string>();
  const ordered: AreaEnv[] = [];
  const visit = (a: AreaEnv): void => {
    if (visited.has(a.areaName)) return;
    visited.add(a.areaName);
    for (const sub of deps) {
      if (a.transitiveReadsAreas.has(sub.areaName)) visit(sub);
    }
    ordered.push(a);
  };
  for (const d of deps) visit(d);
  return ordered;
}

export type CheckOptions = BaseCheckOptions & {
  readonly strictImportsOnly?: boolean;
  readonly skipStaticChecks?: boolean;
  readonly skipRuntimeChecks?: boolean;
  readonly onlyAreas?: ReadonlySet<string>;
  readonly collectTimings?: boolean;
  readonly manifestCodec?: CodecOptions;
  readonly targetId?: string;
  readonly originByFile?: ReadonlyMap<string, SpecOriginMeta>;
  readonly verificationBackends?: VerificationBackendRegistry;
  readonly solverBackendId?: string;
  readonly verificationBudget?: VerificationBudget;
};
