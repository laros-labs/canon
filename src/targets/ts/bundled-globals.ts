import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import * as bundledFastCheck from 'fast-check';
import ts from 'typescript';

/** Global registry key for the bundled `fast-check` module inside compiled binaries. */
export const BUNDLED_FC_SYMBOL = Symbol.for('canon.bundled.fastCheck');
/** Global registry key for the bundled `typescript` module inside compiled binaries. */
export const BUNDLED_TS_SYMBOL = Symbol.for('canon.bundled.typescript');

const globalRegistry = globalThis as Record<symbol, unknown>;
globalRegistry[BUNDLED_FC_SYMBOL] = bundledFastCheck;
globalRegistry[BUNDLED_TS_SYMBOL] = ts;

const SKIP_SHIM_KEYS = new Set(['default', '__esModule', '__proto__']);
const IDENTIFIER_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

/** Returns `true` when executing inside a `bun build --compile` virtual filesystem (`/$bunfs/`). */
export function isCompiledBunExecutable(): boolean {
  return (
    import.meta.url.startsWith('file:///$bunfs/') ||
    import.meta.url.includes('/$bunfs/') ||
    (typeof process !== 'undefined' &&
      Array.isArray(process.argv) &&
      typeof process.argv[1] === 'string' &&
      process.argv[1].startsWith('/$bunfs/'))
  );
}

/** Rewrites generated oracle `fast-check` imports to read the global bundled instance. */
export function patchGeneratedOracleFastCheckImport(code: string): string {
  return code.replace(
    "import * as fc from 'fast-check';",
    "const fc = (globalThis as Record<symbol, unknown>)[Symbol.for('canon.bundled.fastCheck')] as typeof import('fast-check');",
  );
}

function collectExportableKeys(modValue: unknown): string[] {
  const keys = new Set<string>();
  const addFrom = (obj: unknown): void => {
    if (obj === null || (typeof obj !== 'object' && typeof obj !== 'function')) return;
    for (const key of Object.keys(obj)) {
      if (!SKIP_SHIM_KEYS.has(key) && IDENTIFIER_RE.test(key)) {
        keys.add(key);
      }
    }
  };
  addFrom(modValue);
  if (modValue !== null && typeof modValue === 'object' && 'default' in modValue) {
    addFrom((modValue as { readonly default: unknown }).default);
  }
  return [...keys];
}

/**
 * Writes an ESM re-export shim inside `stageDir` backed by `globalThis` so disk-staged
 * TypeScript modules can import bundled `'fast-check'` or `'typescript'` inside AOT binaries.
 */
export function ensureBundledPackageShimMjs(
  stageDir: string,
  pkgName: 'fast-check' | 'typescript',
): string {
  const fileName = pkgName === 'fast-check' ? '__canon_bundled_fc.mjs' : '__canon_bundled_ts.mjs';
  const shimPath = join(stageDir, fileName);
  if (existsSync(shimPath)) return shimPath;

  const symbolName = pkgName === 'fast-check' ? 'canon.bundled.fastCheck' : 'canon.bundled.typescript';
  const modValue = pkgName === 'fast-check' ? bundledFastCheck : ts;
  const exportKeys = collectExportableKeys(modValue);

  const lines: string[] = [
    `const __m = globalThis[Symbol.for(${JSON.stringify(symbolName)})];`,
    "const __d = __m && typeof __m === 'object' && 'default' in __m && __m.default !== undefined ? __m.default : __m;",
    'export default __d;',
  ];
  const exportSpecs: string[] = [];
  for (let i = 0; i < exportKeys.length; i++) {
    const key = exportKeys[i]!;
    const localName = `__v${i}`;
    const lit = JSON.stringify(key);
    lines.push(`const ${localName} = __m[${lit}] !== undefined ? __m[${lit}] : __d[${lit}];`);
    exportSpecs.push(`${localName} as ${key}`);
  }
  if (exportSpecs.length > 0) {
    lines.push(`export { ${exportSpecs.join(', ')} };`);
  }

  writeFileSync(shimPath, `${lines.join('\n')}\n`, 'utf8');
  return shimPath;
}
