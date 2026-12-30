/**
 * Pure, target-agnostic non-starving query coverage tracker and scheduler.
 *
 * Ensures large query sets (e.g. 35+ queries) have every runnable uncovered
 * query probed round-robin at least once before falling back to pure random draws.
 *
 * Zero Node/Bun/TypeScript imports.
 */

import { compareCodePoints } from './tokens.ts';

export interface QueryCoverageTracker {
  readonly allQueries: readonly string[];
  readonly coveredCount: number;
  readonly uncoveredCount: number;
  markProbed(queryName: string): void;
  isProbed(queryName: string): boolean;
  /** Returns uncovered query names in deterministic code-point order. */
  pendingQueries(): readonly string[];
  /** Returns the next uncovered query name starting at `cursor % pending.length`, or `undefined` once all are covered. */
  nextUncovered(cursor: number): string | undefined;
}

/** Creates a deterministic coverage-first tracker over `queryNames`. */
export function createQueryCoverageTracker(queryNames: readonly string[]): QueryCoverageTracker {
  const unique = [...new Set(queryNames)].sort(compareCodePoints);
  const known = new Set(unique);
  const probed = new Set<string>();

  return {
    allQueries: unique,
    get coveredCount() {
      return probed.size;
    },
    get uncoveredCount() {
      return unique.length - probed.size;
    },
    markProbed(queryName: string): void {
      if (known.has(queryName)) probed.add(queryName);
    },
    isProbed(queryName: string): boolean {
      return probed.has(queryName);
    },
    pendingQueries(): readonly string[] {
      return unique.filter(q => !probed.has(q));
    },
    nextUncovered(cursor: number): string | undefined {
      const pending = unique.filter(q => !probed.has(q));
      if (pending.length === 0) return undefined;
      const idx = ((cursor % pending.length) + pending.length) % pending.length;
      return pending[idx];
    },
  };
}
