export interface TargetCompileResult {
  readonly ok: boolean;
  readonly detail: string;
}

export interface TargetPairResult extends TargetCompileResult {
  readonly backend: string;
  readonly client: string;
}

export interface TargetDriver {
  readonly id: string;
  generate(outDir: string, configPath?: string): void;
  compile(outDir: string): TargetCompileResult;
  evalPureVectors(outDir: string): Record<string, unknown>;
  projectViews(outDir: string): Record<string, any>;
  executeBackendTrace(outDir: string): Record<string, unknown>;
  decodeAndVerifyClientView(outDir: string, wireViews: Record<string, unknown>): TargetCompileResult;
}

export interface PolyglotMatrixResult {
  readonly compiles: Record<string, TargetCompileResult>;
  readonly pureVectors: Record<string, Record<string, unknown>>;
  readonly views: Record<string, Record<string, any>>;
  readonly traces: Record<string, Record<string, unknown>>;
  readonly schemaChecks: Record<string, string[]>;
  readonly schemaRejects: Record<string, boolean>;
  readonly fullWire?: { readonly draft202012: number; readonly serde: number };
  readonly pairs: TargetPairResult[];
}

export { matrixFailures } from './conformance.mjs';
export const DRIVERS: readonly TargetDriver[];
export function canonicalizeJson(v: unknown): unknown;
export function runPolyglotMatrix(drivers?: readonly TargetDriver[], configPath?: string, options?: { full?: boolean }): PolyglotMatrixResult;
