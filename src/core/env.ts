import type { AreaOrigin } from './canon_core.types.canon.ts';
import type { CodecOptions } from './config-codec.ts';
import type { CheckOptions as BaseCheckOptions } from './env-state.ts';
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

export type CheckOptions = BaseCheckOptions & {
  readonly strictImportsOnly?: boolean;
  readonly skipStaticChecks?: boolean;
  readonly skipRuntimeChecks?: boolean;
  readonly onlyAreas?: ReadonlySet<string>;
  readonly collectTimings?: boolean;
  readonly manifestCodec?: CodecOptions;
  readonly targetId?: string;
  readonly originByFile?: ReadonlyMap<string, SpecOriginMeta>;
};
