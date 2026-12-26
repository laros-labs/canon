import { toPosixPath } from '../../core/paths.ts';
import type { CodeSurfaceDelta, TargetCodeSurfaceContext } from '../../core/target.ts';
import { collectRustItemsRecursive, isGeneratedRustPath, isRustSourceFile } from './boundaries-helpers.ts';
import { parseRustFile } from './rs-ast/index.ts';

export interface RustSurfaceSymbols {
  readonly exports: Set<string>;
  readonly types: Set<string>;
  readonly tables: Set<string>;
}

export interface RustPublicDocEntry {
  readonly name: string;
  readonly kind: 'fn' | 'struct' | 'enum' | 'trait' | 'type' | 'const' | 'static';
  readonly line: number;
  readonly doc: string;
  readonly signature: string;
}

function extractSurface(content: string, filePath: string): RustSurfaceSymbols {
  const exports = new Set<string>();
  const types = new Set<string>();
  const tables = new Set<string>();
  const ast = parseRustFile(content, filePath);

  for (const { item, inCfgTest, modPrefix } of collectRustItemsRecursive(ast.items)) {
    if (inCfgTest || item.kind === 'use' || item.kind === 'impl' || item.kind === 'mod') continue;
    if (item.vis.kind !== 'pub') continue;
    const qname = modPrefix ? `${modPrefix}::${item.name}` : item.name;
    exports.add(qname);
    if (item.kind === 'struct' || item.kind === 'enum' || item.kind === 'trait' || item.kind === 'type') {
      types.add(qname);
    }
    if (item.kind === 'const' || item.kind === 'static') {
      if (item.typeText.includes('[') || item.typeText.includes('&[')) {
        tables.add(qname);
      }
    }
  }
  return { exports, types, tables };
}

/**
 * Extracts public Rust API items and attached `///` / `/**` doc comments (for `cmd-exports.ts`).
 */
export function extractRustPublicDocs(content: string, filePath = '<input>.rs'): RustPublicDocEntry[] {
  const ast = parseRustFile(content, filePath);
  const out: RustPublicDocEntry[] = [];
  for (const { item, inCfgTest } of collectRustItemsRecursive(ast.items)) {
    if (inCfgTest || item.kind === 'use' || item.kind === 'impl' || item.kind === 'mod') continue;
    if (item.vis.kind !== 'pub') continue;
    const doc = item.doc.map(d => d.text.trim()).filter(Boolean).join('\n');
    const signature =
      item.kind === 'fn'
        ? `pub fn ${item.name}(${item.params.map(p => (p.typeText ? `${p.pattern}: ${p.typeText}` : p.pattern)).join(', ')})${item.returnType ? ` -> ${item.returnType}` : ''}`
        : `pub ${item.kind} ${item.name}`;
    out.push({ name: item.name, kind: item.kind, line: item.span.line, doc, signature });
  }
  return out;
}

/**
 * Computes added public Rust exports, types, and lookup tables between base and head revisions.
 */
export function analyzeRustCodeSurface(ctx: TargetCodeSurfaceContext): CodeSurfaceDelta {
  const newExports: string[] = [];
  const newTypes: string[] = [];
  const newTables: string[] = [];
  const warnings: string[] = [];

  for (const changed of ctx.changedFiles) {
    const norm = toPosixPath(changed.path);
    if (!isRustSourceFile(norm) || isGeneratedRustPath(norm)) continue;
    const head = changed.headContent;
    if (head === undefined) continue;
    const headSurf = extractSurface(head, norm);
    const baseSurf = changed.baseContent ? extractSurface(changed.baseContent, norm) : { exports: new Set<string>(), types: new Set<string>(), tables: new Set<string>() };

    for (const exp of headSurf.exports) {
      if (!baseSurf.exports.has(exp)) newExports.push(`${norm}::${exp}`);
    }
    for (const ty of headSurf.types) {
      if (!baseSurf.types.has(ty)) newTypes.push(`${norm}::${ty}`);
    }
    for (const tbl of headSurf.tables) {
      if (!baseSurf.tables.has(tbl)) newTables.push(`${norm}::${tbl}`);
    }
  }

  return { newExports, newTypes, newTables, warnings };
}
