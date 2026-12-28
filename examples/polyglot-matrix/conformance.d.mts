import type { PolyglotMatrixResult } from './run-matrix.mjs';

export function matrixFailures(result: PolyglotMatrixResult, targets?: readonly string[]): string[];
export function authorizationMatches(input: {
  viewer: string;
  required: string;
  event: { kind: 'ping' } | { kind: 'charged'; amount: string };
}, observed: boolean): boolean;
export function rollbackPreserved(before: string, after: string): boolean;
