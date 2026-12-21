import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import ts from 'typescript';
import { toPosixPath } from '../../core/paths.ts';

export interface ExportCatalogEntry {
  readonly file: string;
  readonly name: string;
  readonly signature: string;
  readonly doc: string;
}

const TS_EXTS = ['.ts', '.tsx', '.mts', '.cts'];
const JS_EXT_RE = /\.(?:[cm]?js)$/;
const squash = (text: string): string => text.replace(/\s+/g, ' ').trim();

function hasModifier(node: ts.Node, kind: ts.SyntaxKind): boolean {
  if (!ts.canHaveModifiers(node)) return false;
  return (ts.getModifiers(node) ?? []).some(m => m.kind === kind);
}

function resolveLocalModuleFile(fromFile: string, specifier: string): string | null {
  if (!specifier.startsWith('.')) return null;
  const base = resolve(dirname(fromFile), specifier);
  const candidates = [base];
  for (const ext of TS_EXTS) candidates.push(`${base}${ext}`);
  if (JS_EXT_RE.test(base)) {
    const stripped = base.replace(JS_EXT_RE, '');
    for (const ext of TS_EXTS) candidates.push(`${stripped}${ext}`);
  }
  for (const ext of TS_EXTS) candidates.push(join(base, `index${ext}`));
  for (const cand of candidates) {
    if (existsSync(cand)) {
      try {
        if (statSync(cand).isFile()) return cand;
      } catch {
        continue;
      }
    }
  }
  return null;
}

function docCommentOf(sf: ts.SourceFile, source: string, node: ts.Node): string {
  const ranges = ts.getLeadingCommentRanges(source, node.getFullStart());
  if (ranges === undefined || ranges.length === 0) return '';
  for (let i = ranges.length - 1; i >= 0; i--) {
    const r = ranges[i]!;
    if (r.kind !== ts.SyntaxKind.MultiLineCommentTrivia) continue;
    const raw = source.slice(r.pos, r.end);
    if (!raw.startsWith('/**')) continue;
    const between = source.slice(r.end, node.getStart(sf)).trim();
    if (between.length > 0) continue;
    return squash(
      raw
        .slice(3, -2)
        .replace(/^\s*\*\s?/gm, '')
        .trim(),
    );
  }
  return '';
}

function signatureOf(sf: ts.SourceFile, source: string, stmt: ts.Statement): { name: string; signature: string }[] {
  const slice = (start: number, end: number) => squash(source.slice(start, end));
  const start = stmt.getStart(sf);
  const isDefault = hasModifier(stmt, ts.SyntaxKind.DefaultKeyword);

  if (ts.isFunctionDeclaration(stmt)) {
    const name = stmt.name?.text ?? (isDefault ? 'default' : undefined);
    if (name === undefined) return [];
    const end = stmt.body !== undefined ? stmt.body.getStart(sf) : stmt.end;
    return [{ name, signature: slice(start, end).replace(/;$/, '').trim() }];
  }
  if (ts.isClassDeclaration(stmt)) {
    const name = stmt.name?.text ?? (isDefault ? 'default' : undefined);
    if (name === undefined) return [];
    const brace = source.indexOf('{', start);
    const end = brace >= 0 && brace < stmt.end ? brace : stmt.end;
    return [{ name, signature: slice(start, end).trim() }];
  }
  if (ts.isInterfaceDeclaration(stmt)) {
    const brace = source.indexOf('{', start);
    const end = brace >= 0 && brace < stmt.end ? brace : stmt.end;
    return [{ name: stmt.name.text, signature: slice(start, end).trim() }];
  }
  if (ts.isTypeAliasDeclaration(stmt)) {
    return [{ name: stmt.name.text, signature: slice(start, stmt.end).replace(/;$/, '').trim() }];
  }
  if (ts.isEnumDeclaration(stmt)) {
    const brace = source.indexOf('{', start);
    const end = brace >= 0 && brace < stmt.end ? brace : stmt.end;
    return [{ name: stmt.name.text, signature: slice(start, end).trim() }];
  }
  if (ts.isVariableStatement(stmt)) {
    const kw = (stmt.declarationList.flags & ts.NodeFlags.Const) !== 0 ? 'const' : 'let';
    const out: { name: string; signature: string }[] = [];
    for (const decl of stmt.declarationList.declarations) {
      if (!ts.isIdentifier(decl.name)) continue;
      const init = decl.initializer;
      let end = decl.end;
      if (init !== undefined) {
        if (ts.isArrowFunction(init)) end = init.body.getStart(sf);
        else if (ts.isFunctionExpression(init) && init.body !== undefined) end = init.body.getStart(sf);
        else end = init.getStart(sf);
      }
      out.push({ name: decl.name.text, signature: `export ${kw} ${slice(decl.getStart(sf), end).replace(/\s*=$/, '').trim()}` });
    }
    return out;
  }
  if (ts.isExportAssignment(stmt)) {
    const exprText = squash(stmt.expression.getText(sf));
    const sig = exprText.length > 80 ? `export default ${exprText.slice(0, 77)}...` : `export default ${exprText}`;
    return [{ name: 'default', signature: sig }];
  }
  return [];
}

function pushEntry(seenEntries: Set<string>, out: ExportCatalogEntry[], entry: ExportCatalogEntry): void {
  const key = `${entry.file}\0${entry.name}`;
  if (seenEntries.has(key)) return;
  seenEntries.add(key);
  out.push(entry);
}

function walkExports(
  absFile: string,
  baseRoot: string,
  aliasMap: ReadonlyMap<string, string> | undefined,
  visiting: Set<string>,
  seenEntries: Set<string>,
  out: ExportCatalogEntry[],
): void {
  const key = `${absFile}\0${
    aliasMap
      ? [...aliasMap.entries()]
          .sort()
          .map(e => `${e[0]}=${e[1]}`)
          .join(',')
      : '*'
  }`;
  if (visiting.has(key)) return;
  visiting.add(key);

  const source = readFileSync(absFile, 'utf8');
  const sf = ts.createSourceFile(absFile, source, ts.ScriptTarget.Latest, true);
  const relPath = toPosixPath(relative(baseRoot, absFile));
  const localExportAliases = new Map<string, string>();
  const localDecls: { name: string; signature: string; doc: string }[] = [];

  for (const stmt of sf.statements) {
    if (ts.isExportDeclaration(stmt)) {
      if (stmt.moduleSpecifier === undefined) {
        if (stmt.exportClause !== undefined && ts.isNamedExports(stmt.exportClause)) {
          for (const el of stmt.exportClause.elements) {
            const exportedAs = el.name.text;
            const localName = (el.propertyName ?? el.name).text;
            if (aliasMap !== undefined && !aliasMap.has(exportedAs)) continue;
            localExportAliases.set(localName, aliasMap?.get(exportedAs) ?? exportedAs);
          }
        }
        continue;
      }
      if (!ts.isStringLiteral(stmt.moduleSpecifier)) continue;
      const spec = stmt.moduleSpecifier.text;
      if (stmt.exportClause !== undefined && ts.isNamespaceExport(stmt.exportClause)) {
        const nsName = stmt.exportClause.name.text;
        if (aliasMap === undefined || aliasMap.has(nsName)) {
          const outName = aliasMap?.get(nsName) ?? nsName;
          const doc = docCommentOf(sf, source, stmt);
          pushEntry(seenEntries, out, { file: relPath, name: outName, signature: `export * as ${outName} from "${spec}"`, doc });
        }
        continue;
      }
      const target = resolveLocalModuleFile(absFile, spec);
      if (target === null) continue;
      if (stmt.exportClause === undefined) {
        walkExports(target, baseRoot, aliasMap, visiting, seenEntries, out);
      } else if (ts.isNamedExports(stmt.exportClause)) {
        const wanted = new Map<string, string>();
        for (const el of stmt.exportClause.elements) {
          const exportedAs = el.name.text;
          if (aliasMap !== undefined && !aliasMap.has(exportedAs)) continue;
          wanted.set((el.propertyName ?? el.name).text, aliasMap?.get(exportedAs) ?? exportedAs);
        }
        if (wanted.size > 0) walkExports(target, baseRoot, wanted, visiting, seenEntries, out);
      }
      continue;
    }

    const isDirectExport = hasModifier(stmt, ts.SyntaxKind.ExportKeyword) || ts.isExportAssignment(stmt);
    const decls = signatureOf(sf, source, stmt);
    if (decls.length === 0) continue;
    const doc = docCommentOf(sf, source, stmt);
    if (!isDirectExport) {
      for (const d of decls) localDecls.push({ ...d, doc });
      continue;
    }
    for (const d of decls) {
      if (aliasMap !== undefined && !aliasMap.has(d.name)) continue;
      const outName = aliasMap?.get(d.name) ?? d.name;
      const sig = outName !== d.name ? `${d.signature} (as ${outName})` : d.signature;
      pushEntry(seenEntries, out, { file: relPath, name: outName, signature: sig, doc });
    }
  }

  for (const d of localDecls) {
    const outName = localExportAliases.get(d.name);
    if (outName === undefined) continue;
    const sig = outName !== d.name ? `${d.signature} (as ${outName})` : d.signature;
    pushEntry(seenEntries, out, { file: relPath, name: outName, signature: sig, doc: d.doc });
  }
}

/** Collects exported declarations (following barrel re-exports) across the given TypeScript entry files. */
export function collectExportCatalog(entryFiles: readonly string[], baseRoot: string): readonly ExportCatalogEntry[] {
  const entries: ExportCatalogEntry[] = [];
  const visiting = new Set<string>();
  const seenEntries = new Set<string>();
  for (const f of [...new Set(entryFiles)]) {
    walkExports(f, baseRoot, undefined, visiting, seenEntries, entries);
  }
  return entries;
}
