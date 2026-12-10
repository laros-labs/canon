import type ts from 'typescript';
import { getTypeScript } from './ts-lazy.ts';

export { getTypeScript } from './ts-lazy.ts';

/**
 * Parses a TypeScript/JavaScript source file via the configured AST backend.
 * Isolates pure-AST passes from direct top-level `typescript` imports so non-TS commands
 * and future TypeScript 7 (`typescript/ast` + `typescript/sync`) adapters swap cleanly here.
 */
export function parseTsSourceFile(filePath: string, content: string): ts.SourceFile {
  const tsMod = getTypeScript();
  const isTsx = /\.(tsx|jsx)$/i.test(filePath);
  const scriptKind = isTsx ? tsMod.ScriptKind.TSX : tsMod.ScriptKind.TS;
  return tsMod.createSourceFile(filePath, content, tsMod.ScriptTarget.Latest, true, scriptKind);
}

/**
 * Verifies the loaded TypeScript compiler exposes `createSourceFile`.
 * Throws an actionable error if a TypeScript 7.0 root-only stub is loaded without a compiler backend.
 */
export function assertTsAstBackendAvailable(): void {
  const tsMod = getTypeScript() as unknown as { createSourceFile?: unknown; version?: string };
  if (typeof tsMod?.createSourceFile !== 'function') {
    const ver = tsMod?.version ?? 'unknown';
    throw new Error(
      `Loaded TypeScript (${ver}) lacks the in-process compiler API (ts.createSourceFile); @laros/canon requires TypeScript 5.x for static TS AST analysis.`,
    );
  }
}
