import type { CodecOptions } from './config-codec.ts';
import type { CheckOptions as BaseCheckOptions } from './env-state.ts';
export * from './env-state.ts';
export * from './env-resolve.ts';

export type CheckOptions = BaseCheckOptions & {
  readonly strictImportsOnly?: boolean;
  readonly skipStaticChecks?: boolean;
  readonly skipRuntimeChecks?: boolean;
  readonly onlyAreas?: ReadonlySet<string>;
  readonly collectTimings?: boolean;
  readonly manifestCodec?: CodecOptions;
  readonly targetId?: string;
};
