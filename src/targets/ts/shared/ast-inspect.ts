/**
 * Shared TypeScript AST symbol inspection helper (Node/TS host layer).
 */

import { readFileSync } from 'node:fs';
import ts from 'typescript';

export interface TsModuleSymbolSummary {
  readonly importedNames: ReadonlySet<string>;
  readonly importedSpecifiers: readonly string[];
  readonly calledIdentifiers: ReadonlySet<string>;
}

/** Parses a TypeScript module and summarizes imported names, specifiers, and called identifiers. */
export function inspectTsModuleSymbols(filePath: string): TsModuleSymbolSummary {
  const sourceText = readFileSync(filePath, 'utf8');
  const sf = ts.createSourceFile(filePath, sourceText, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const importedNames = new Set<string>();
  const importedSpecifiers: string[] = [];
  const calledIdentifiers = new Set<string>();

  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      importedSpecifiers.push(node.moduleSpecifier.text);
    } else if (ts.isImportSpecifier(node)) {
      importedNames.add(node.name.text);
      if (node.propertyName !== undefined) importedNames.add(node.propertyName.text);
    } else if (ts.isCallExpression(node)) {
      const expr = node.expression;
      if (ts.isIdentifier(expr)) {
        calledIdentifiers.add(expr.text);
      } else if (ts.isPropertyAccessExpression(expr)) {
        calledIdentifiers.add(expr.name.text);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);

  return { importedNames, importedSpecifiers, calledIdentifiers };
}
