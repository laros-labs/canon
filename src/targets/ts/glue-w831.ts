/**
 * AST identifier & import lookup helper for `W831` public `extern fn` consumer checks.
 * Skips comments, string literals, template text, and non-shorthand declaration names
 * so unrelated prose or strings never suppress `W831`.
 */

import ts from 'typescript';

/** Collects real referenced/imported/property-accessed identifier names from a TS/TSX source file. */
export function collectTsReferencedIdentifiers(filePath: string, content: string): ReadonlySet<string> {
  const kind = filePath.endsWith('.tsx') || filePath.endsWith('.jsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(filePath, content, ts.ScriptTarget.Latest, true, kind);
  const out = new Set<string>();

  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node)) {
      const cl = node.importClause;
      if (cl !== undefined) {
        if (cl.name !== undefined) out.add(cl.name.text);
        if (cl.namedBindings !== undefined && ts.isNamedImports(cl.namedBindings)) {
          for (const el of cl.namedBindings.elements) {
            out.add((el.propertyName ?? el.name).text);
            out.add(el.name.text);
          }
        }
      }
      return;
    }
    if (ts.isExportDeclaration(node) && node.exportClause !== undefined && ts.isNamedExports(node.exportClause)) {
      for (const el of node.exportClause.elements) {
        out.add((el.propertyName ?? el.name).text);
        out.add(el.name.text);
      }
      return;
    }
    if (ts.isIdentifier(node)) {
      const parent = node.parent;
      // Ignore pure declaration names (e.g. `const unrelated = ...` doesn't reference externs),
      // while KEEPING property accesses (`externs.computeRate`), calls (`computeRate()`),
      // type refs, and shorthand objects.
      const isPureDeclName =
        parent !== undefined &&
        ((ts.isVariableDeclaration(parent) && parent.name === node) ||
          (ts.isFunctionDeclaration(parent) && parent.name === node) ||
          (ts.isClassDeclaration(parent) && parent.name === node) ||
          (ts.isParameter(parent) && parent.name === node) ||
          (ts.isTypeAliasDeclaration(parent) && parent.name === node) ||
          (ts.isInterfaceDeclaration(parent) && parent.name === node) ||
          (ts.isPropertyAssignment(parent) && parent.name === node));
      if (!isPureDeclName) out.add(node.text);
      return;
    }
    ts.forEachChild(node, visit);
  };

  visit(sf);
  return out;
}

/** Strips line/block/# comments and quoted string literals for non-TS word-boundary fallback. */
export function stripCommentsAndStringsForW831(content: string): string {
  const out: string[] = [];
  let i = 0;
  while (i < content.length) {
    const ch = content[i]!;
    const next = content[i + 1];
    if (ch === '/' && next === '/') {
      while (i < content.length && content[i] !== '\n') i++;
      out.push(' ');
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < content.length && !(content[i] === '*' && content[i + 1] === '/')) i++;
      i += 2;
      out.push(' ');
      continue;
    }
    if (ch === '#') {
      while (i < content.length && content[i] !== '\n') i++;
      out.push(' ');
      continue;
    }
    const triple = content.slice(i, i + 3);
    if (triple === '"""' || triple === "'''") {
      i += 3;
      while (i < content.length && content.slice(i, i + 3) !== triple) {
        if (content[i] === '\\') i++;
        i++;
      }
      i += 3;
      out.push(' ');
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      const q = ch;
      i++;
      while (i < content.length && content[i] !== q) {
        if (content[i] === '\\') i++;
        i++;
      }
      i++;
      out.push(' ');
      continue;
    }
    out.push(ch);
    i++;
  }
  return out.join('');
}

/** Collects exact word-boundary identifiers from comment/string-stripped non-TS source text. */
export function collectFallbackIdentifiersForW831(content: string): ReadonlySet<string> {
  const stripped = stripCommentsAndStringsForW831(content);
  const out = new Set<string>();
  const re = /\b[A-Za-z_][A-Za-z0-9_]*\b/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(stripped)) !== null) out.add(m[0]);
  return out;
}
