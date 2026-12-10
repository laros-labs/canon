import { createRequire } from 'node:module';
import type ts from 'typescript';

let cachedTs: typeof ts | null = null;

/** Lazily loads the `typescript` compiler API on demand so Bun workers start with zero `typescript` dependency. */
export function getTypeScript(): typeof ts {
  if (cachedTs === null) {
    const req = createRequire(import.meta.url);
    const pkg = 'typescript';
    cachedTs = req(pkg) as typeof ts;
  }
  return cachedTs;
}
