/**
 * AST symbol summarization helpers for TypeScript Host Glue `E826` structural evidence.
 */

import ts from 'typescript';

export interface ModuleSymbolSummary {
  readonly valueImports: Set<string>;
  readonly typeImports: Set<string>;
  readonly runtimeRefs: Set<string>;
  readonly exportedSigTypeRefs: Set<string>;
  readonly exportedNames: Set<string>;
  readonly exportedCallableNames: Set<string>;
  readonly reexportedNames: Map<string, string>;
  readonly hasExportedFactoryOrImpl: boolean;
}

function isCallableDecl(expr: ts.Expression | undefined, typeNode: ts.TypeNode | undefined): boolean {
  if (expr !== undefined && (ts.isArrowFunction(expr) || ts.isFunctionExpression(expr))) return true;
  if (typeNode !== undefined && ts.isFunctionTypeNode(typeNode)) return true;
  return false;
}

/** Extracts imports, runtime value references, exported signature types, and callable exports. */
export function summarizeGlueSourceFile(sf: ts.SourceFile): ModuleSymbolSummary {
  const valueImports = new Set<string>();
  const typeImports = new Set<string>();
  const runtimeRefs = new Set<string>();
  const exportedSigTypeRefs = new Set<string>();
  const exportedNames = new Set<string>();
  const exportedCallableNames = new Set<string>();
  const reexportedNames = new Map<string, string>();
  const localCallableDecls = new Set<string>();
  let hasExportedFactoryOrImpl = false;

  const isNodeExported = (node: ts.Node): boolean => {
    const mods = ts.canHaveModifiers(node) ? ts.getModifiers(node) : undefined;
    return mods?.some(m => m.kind === ts.SyntaxKind.ExportKeyword) ?? false;
  };

  const collectTypeRefs = (node: ts.Node | undefined, out: Set<string>): void => {
    if (node === undefined) return;
    if (ts.isTypeReferenceNode(node)) {
      if (ts.isIdentifier(node.typeName)) out.add(node.typeName.text);
      else if (ts.isQualifiedName(node.typeName)) out.add(node.typeName.right.text);
    }
    ts.forEachChild(node, ch => collectTypeRefs(ch, out));
  };

  for (const stmt of sf.statements) {
    if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier)) {
      const cl = stmt.importClause;
      if (cl === undefined) continue;
      const clauseTypeOnly = cl.isTypeOnly;
      if (cl.name !== undefined) {
        (clauseTypeOnly ? typeImports : valueImports).add(cl.name.text);
      }
      if (cl.namedBindings !== undefined && ts.isNamedImports(cl.namedBindings)) {
        for (const el of cl.namedBindings.elements) {
          const origName = (el.propertyName ?? el.name).text;
          const localName = el.name.text;
          if (clauseTypeOnly || el.isTypeOnly) {
            typeImports.add(origName);
            typeImports.add(localName);
          } else {
            valueImports.add(origName);
            valueImports.add(localName);
          }
        }
      } else if (cl.namedBindings !== undefined && ts.isNamespaceImport(cl.namedBindings)) {
        (clauseTypeOnly ? typeImports : valueImports).add(cl.namedBindings.name.text);
      }
    } else if (ts.isExportDeclaration(stmt)) {
      if (stmt.isTypeOnly) continue;
      if (stmt.exportClause !== undefined && ts.isNamedExports(stmt.exportClause)) {
        for (const el of stmt.exportClause.elements) {
          if (el.isTypeOnly) continue;
          const origName = (el.propertyName ?? el.name).text;
          exportedNames.add(el.name.text);
          if (stmt.moduleSpecifier !== undefined) {
            reexportedNames.set(el.name.text, origName);
          } else if (localCallableDecls.has(origName)) {
            exportedCallableNames.add(el.name.text);
          }
          hasExportedFactoryOrImpl = true;
        }
      }
    } else if (ts.isFunctionDeclaration(stmt)) {
      if (stmt.name !== undefined) localCallableDecls.add(stmt.name.text);
      if (isNodeExported(stmt)) {
        const nm = stmt.name?.text ?? 'default';
        exportedNames.add(nm);
        exportedCallableNames.add(nm);
        hasExportedFactoryOrImpl = true;
        collectTypeRefs(stmt.type, exportedSigTypeRefs);
        for (const p of stmt.parameters) collectTypeRefs(p.type, exportedSigTypeRefs);
      }
    } else if (ts.isClassDeclaration(stmt) && isNodeExported(stmt)) {
      if (stmt.name !== undefined) exportedNames.add(stmt.name.text);
      hasExportedFactoryOrImpl = true;
      for (const hc of stmt.heritageClauses ?? []) collectTypeRefs(hc, exportedSigTypeRefs);
    } else if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        if (!ts.isIdentifier(decl.name)) continue;
        if (isCallableDecl(decl.initializer, decl.type)) localCallableDecls.add(decl.name.text);
        if (isNodeExported(stmt)) {
          exportedNames.add(decl.name.text);
          if (isCallableDecl(decl.initializer, decl.type)) exportedCallableNames.add(decl.name.text);
          hasExportedFactoryOrImpl = true;
          collectTypeRefs(decl.type, exportedSigTypeRefs);
        }
      }
    } else if (ts.isExportAssignment(stmt)) {
      exportedNames.add('default');
      if (isCallableDecl(stmt.expression, undefined)) exportedCallableNames.add('default');
      hasExportedFactoryOrImpl = true;
    }
  }

  const walkValue = (node: ts.Node): void => {
    if (
      ts.isImportDeclaration(node) ||
      ts.isExportDeclaration(node) ||
      ts.isTypeAliasDeclaration(node) ||
      ts.isInterfaceDeclaration(node) ||
      ts.isTypeReferenceNode(node) ||
      ts.isImportTypeNode(node)
    ) {
      return;
    }
    if (ts.isIdentifier(node)) {
      const parent = node.parent;
      const isDeclName =
        parent !== undefined &&
        (ts.isFunctionDeclaration(parent) ||
          ts.isClassDeclaration(parent) ||
          ts.isVariableDeclaration(parent) ||
          ts.isParameter(parent)) &&
        parent.name === node;
      if (!isDeclName) runtimeRefs.add(node.text);
    }
    ts.forEachChild(node, walkValue);
  };
  walkValue(sf);

  return {
    valueImports,
    typeImports,
    runtimeRefs,
    exportedSigTypeRefs,
    exportedNames,
    exportedCallableNames,
    reexportedNames,
    hasExportedFactoryOrImpl,
  };
}

export function glueTargetTailName(target: string | null): string {
  if (target === null) return '';
  const byColon = target.split('::');
  const lastColon = byColon[byColon.length - 1] ?? target;
  const byDot = lastColon.split('.');
  return byDot[byDot.length - 1] ?? lastColon;
}

/** Exact identifier/contract symbol matcher (rejects substring hits and bare-tail hits on qualified targets). */
export function exactGlueTargetSymbolMatches(symbolName: string, target: string | null, roleKind: 'port' | 'component'): boolean {
  if (target === null) return false;
  const parts = target.split(/::|\./).filter(p => p.length > 0);
  if (parts.length === 0) return false;
  if (parts.length > 1) {
    const qualJoined = parts.join('_');
    const camel = parts.map(p => p[0]!.toUpperCase() + p.slice(1)).join('');
    const allowed =
      roleKind === 'port'
        ? new Set([qualJoined, camel, `${camel}Port`, `${camel}Contract`, `${camel}Provider`, `create${camel}`, `create${camel}Provider`])
        : new Set([
            qualJoined,
            camel,
            `${camel}Machine`,
            `${camel}Driver`,
            `${camel}Controller`,
            `create${camel}`,
            `create${camel}Driver`,
            `create${camel}Machine`,
            `create${camel}Controller`,
          ]);
    return allowed.has(symbolName);
  }
  const tail = parts[0]!;
  const allowed =
    roleKind === 'port'
      ? new Set([tail, `${tail}Port`, `${tail}Contract`, `${tail}Provider`, `create${tail}`, `create${tail}Provider`])
      : new Set([
          tail,
          `${tail}Machine`,
          `${tail}Driver`,
          `${tail}Controller`,
          `create${tail}`,
          `create${tail}Driver`,
          `create${tail}Machine`,
          `create${tail}Controller`,
        ]);
  return allowed.has(symbolName);
}
