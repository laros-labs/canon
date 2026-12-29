/**
 * Zero-dependency in-memory registry for transpiled TypeScript source maps collected
 * during V8 coverage runs. Kept separate from `ts-node-loader.ts` so CLI commands
 * that do not run TypeScript tests never statically pull in `fast-check` or `typescript`.
 */

export interface StagedSourceMapEntry {
  readonly origUrl: string;
  readonly generatedCode: string;
  readonly sourceMap: string;
}

const STAGED_SOURCE_MAPS = new Map<string, StagedSourceMapEntry>();

/** Registers a transpiled `.ts` source map under one or more lookup keys (URLs or paths). */
export function registerStagedSourceMap(entry: StagedSourceMapEntry, keys: readonly string[]): void {
  for (const key of keys) {
    STAGED_SOURCE_MAPS.set(key, entry);
  }
}

/** Returns captured `{ origUrl, generatedCode, sourceMap }` for a transpiled `.ts` URL or staged `.mjs` URL. */
export function getStagedSourceMap(fileUrlOrPath: string): StagedSourceMapEntry | undefined {
  const clean = fileUrlOrPath.split('?')[0]!;
  return STAGED_SOURCE_MAPS.get(clean);
}

/** Clears captured transpiled source maps from the current run. */
export function clearStagedSourceMaps(): void {
  STAGED_SOURCE_MAPS.clear();
}
