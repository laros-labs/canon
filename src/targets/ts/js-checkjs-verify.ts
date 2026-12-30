/**
 * Strict `tsc --allowJs --checkJs --strict --noEmit` verifier for emitted
 * JavaScript (ESM + JSDoc) files.
 *
 * Strictly lives inside `src/targets/ts/` because `canon.toml` restricts
 * `typescript` imports to `src/targets/ts/`.
 */

import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import ts from 'typescript';
import type { EmittedFile } from '../../core/emitter.ts';

const DEFAULT_NODE_MODULES_BASE = resolve(import.meta.dirname, '..', '..', '..');

/** Typechecks emitted `.js`/`.mjs`/`.cjs` files under strict `allowJs + checkJs`. */
export function typecheckEmittedJsFiles(
  files: readonly EmittedFile[],
  extraNodeModulesBase: string = DEFAULT_NODE_MODULES_BASE,
): readonly string[] {
  const dir = mkdtempSync(join(tmpdir(), 'canon-checkjs-'));
  try {
    const rootNames: string[] = [];
    for (const f of files) {
      const abs = join(dir, f.path);
      mkdirSync(dirname(abs), { recursive: true });
      writeFileSync(abs, f.content, 'utf8');
      if (/\.(?:js|mjs|cjs)$/.test(f.path)) rootNames.push(abs);
    }
    const nm = join(extraNodeModulesBase, 'node_modules');
    const opts: ts.CompilerOptions = {
      allowJs: true,
      checkJs: true,
      strict: true,
      noImplicitAny: true,
      strictNullChecks: true,
      noEmit: true,
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ESNext,
      moduleResolution: ts.ModuleResolutionKind.Bundler,
      skipLibCheck: true,
      typeRoots: existsSync(join(nm, '@types')) ? [join(nm, '@types')] : [],
      paths: {
        zod: [join(nm, 'zod')],
        'fast-check': [join(nm, 'fast-check')],
      },
      baseUrl: dir,
    };
    const program = ts.createProgram(rootNames, opts);
    const diags = ts.getPreEmitDiagnostics(program);
    return diags.map(d => {
      const msg = ts.flattenDiagnosticMessageText(d.messageText, '\n');
      if (d.file !== undefined && d.start !== undefined) {
        const lc = ts.getLineAndCharacterOfPosition(d.file, d.start);
        const rel = d.file.fileName.startsWith(dir) ? d.file.fileName.slice(dir.length + 1) : d.file.fileName;
        return `${rel}:${lc.line + 1}:${lc.character + 1}: TS${d.code}: ${msg}`;
      }
      return `TS${d.code}: ${msg}`;
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
