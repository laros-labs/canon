import type { CheckOptions as BaseCheckOptions } from './env-state.ts';
export * from './env-state.ts';
export * from './env-resolve.ts';

export type CheckOptions = BaseCheckOptions & {
  readonly strictImportsOnly?: boolean;
};
