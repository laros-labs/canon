/**
 * AST symbol summarization, generated-contract resolution, and export-binding
 * evidence helpers for TypeScript Host Glue `E826` structural checks.
 */

import ts from 'typescript';
import { toPosixPath } from '../../core/paths.ts';
import {
  inferContractDeclaredArea,
  isGeneratedContractPath,
  type ContractResolutionEnv,
} from './glue-contracts.ts';

export { inferContractDeclaredArea, isGeneratedContractPath, type ContractResolutionEnv };

export interface ModuleSymbolSummary {
  readonly exportedCallableNames: Set<string>;
}

export interface ResolvedImportBinding {
  readonly localName: string;
  readonly importedName: string;
  readonly isNamespace: boolean;
  readonly isTypeOnly: boolean;
  readonly specifier: string;
  readonly resolvedPath: string | null;
  readonly isGeneratedContract: boolean;
  readonly declaredArea: string | null;
}

export interface ExportBindingUsage {
  readonly binding: ResolvedImportBinding;
  readonly symbolName: string;
  readonly usedInRuntime: boolean;
  readonly usedInType: boolean;
}

export interface FileGlueEvidence {
  readonly filePath: string;
  readonly bindings: readonly ResolvedImportBinding[];
  readonly exportedUsages: readonly ExportBindingUsage[];
  readonly anyTypeUsage: ReadonlySet<string>;
  readonly anyRuntimeUsage: ReadonlySet<string>;
}

interface LocalDeclUsage {
  readonly runtimeImports: Map<string, Set<string>>;
  readonly typeImports: Map<string, Set<string>>;
  readonly localRefs: Set<string>;
  readonly isSubstantive: boolean;
}

function isCallableDecl(expr: ts.Expression | undefined, typeNode: ts.TypeNode | undefined): boolean {
  if (expr !== undefined && (ts.isArrowFunction(expr) || ts.isFunctionExpression(expr))) return true;
  if (typeNode !== undefined && ts.isFunctionTypeNode(typeNode)) return true;
  return false;
}

function unwrapExpr(expr: ts.Expression): ts.Expression {
  let cur = expr;
  while (
    ts.isParenthesizedExpression(cur) ||
    ts.isAsExpression(cur) ||
    ts.isSatisfiesExpression(cur) ||
    ts.isTypeAssertionExpression(cur) ||
    ts.isNonNullExpression(cur)
  ) {
    cur = cur.expression;
  }
  return cur;
}

function isSubstantiveInitializer(expr: ts.Expression): boolean {
  const inner = unwrapExpr(expr);
  return !ts.isIdentifier(inner);
}

/** Extracts exported callable names (used for `externs` `binds fn` checks). */
export function summarizeGlueSourceFile(sf: ts.SourceFile): ModuleSymbolSummary {
  const exportedCallableNames = new Set<string>();
  const localCallableDecls = new Set<string>();
  const isNodeExported = (node: ts.Node): boolean => {
    const mods = ts.canHaveModifiers(node) ? ts.getModifiers(node) : undefined;
    return mods?.some(m => m.kind === ts.SyntaxKind.ExportKeyword) ?? false;
  };

  for (const stmt of sf.statements) {
    if (ts.isFunctionDeclaration(stmt)) {
      if (stmt.name !== undefined) localCallableDecls.add(stmt.name.text);
      if (isNodeExported(stmt)) exportedCallableNames.add(stmt.name?.text ?? 'default');
    } else if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        if (!ts.isIdentifier(decl.name)) continue;
        if (isCallableDecl(decl.initializer, decl.type)) localCallableDecls.add(decl.name.text);
        if (isNodeExported(stmt) && isCallableDecl(decl.initializer, decl.type)) {
          exportedCallableNames.add(decl.name.text);
        }
      }
    } else if (ts.isExportDeclaration(stmt) && !stmt.isTypeOnly && stmt.moduleSpecifier === undefined) {
      if (stmt.exportClause !== undefined && ts.isNamedExports(stmt.exportClause)) {
        for (const el of stmt.exportClause.elements) {
          if (el.isTypeOnly) continue;
          const origName = (el.propertyName ?? el.name).text;
          if (localCallableDecls.has(origName)) exportedCallableNames.add(el.name.text);
        }
      }
    } else if (ts.isExportAssignment(stmt) && isCallableDecl(stmt.expression, undefined)) {
      exportedCallableNames.add('default');
    }
  }
  return { exportedCallableNames };
}

function addMember(map: Map<string, Set<string>>, localName: string, memberName: string): void {
  let set = map.get(localName);
  if (set === undefined) {
    set = new Set();
    map.set(localName, set);
  }
  set.add(memberName);
}

/** Collects resolved import bindings and traces which bindings are actually used by exported implementations. */
export function analyzeFileGlueEvidence(filePath: string, sf: ts.SourceFile, env: ContractResolutionEnv): FileGlueEvidence {
  const bindings: ResolvedImportBinding[] = [];
  const bindingByLocal = new Map<string, ResolvedImportBinding>();

  for (const stmt of sf.statements) {
    if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier) || stmt.importClause === undefined) continue;
    const spec = stmt.moduleSpecifier.text;
    const resolvedRaw = env.resolveModule(filePath, spec);
    const resolvedPath = resolvedRaw !== null ? toPosixPath(resolvedRaw).replace(/^(?:\.\/)+/, '') : null;
    const isGeneratedContract = resolvedPath !== null && isGeneratedContractPath(resolvedPath, env);
    const declaredArea = isGeneratedContract && resolvedPath !== null ? inferContractDeclaredArea(resolvedPath, env) : null;
    const cl = stmt.importClause;
    const clauseTypeOnly = cl.isTypeOnly;

    const register = (localName: string, importedName: string, isNamespace: boolean, isTypeOnly: boolean): void => {
      const b: ResolvedImportBinding = {
        localName,
        importedName,
        isNamespace,
        isTypeOnly,
        specifier: spec,
        resolvedPath,
        isGeneratedContract,
        declaredArea,
      };
      bindings.push(b);
      bindingByLocal.set(localName, b);
    };

    if (cl.name !== undefined) {
      register(cl.name.text, 'default', false, clauseTypeOnly);
    }
    if (cl.namedBindings !== undefined && ts.isNamedImports(cl.namedBindings)) {
      for (const el of cl.namedBindings.elements) {
        register(el.name.text, (el.propertyName ?? el.name).text, false, clauseTypeOnly || el.isTypeOnly);
      }
    } else if (cl.namedBindings !== undefined && ts.isNamespaceImport(cl.namedBindings)) {
      register(cl.namedBindings.name.text, '*', true, clauseTypeOnly);
    }
  }

  const collectTypeRefs = (node: ts.Node | undefined, out: Map<string, Set<string>>, shadowed: ReadonlySet<string>): void => {
    if (node === undefined) return;
    if (ts.isTypeReferenceNode(node)) {
      if (ts.isIdentifier(node.typeName)) {
        const b = bindingByLocal.get(node.typeName.text);
        if (b !== undefined && !shadowed.has(node.typeName.text)) addMember(out, b.localName, b.importedName);
      } else if (ts.isQualifiedName(node.typeName) && ts.isIdentifier(node.typeName.left)) {
        const b = bindingByLocal.get(node.typeName.left.text);
        if (b !== undefined && !shadowed.has(node.typeName.left.text)) {
          addMember(out, b.localName, b.isNamespace ? node.typeName.right.text : b.importedName);
        }
      }
    }
    ts.forEachChild(node, ch => collectTypeRefs(ch, out, shadowed));
  };

  const localDecls = new Map<string, LocalDeclUsage>();
  const exportedDeclNames: string[] = [];
  const anonExports: LocalDeclUsage[] = [];

  const isNodeExported = (node: ts.Node): boolean => {
    const mods = ts.canHaveModifiers(node) ? ts.getModifiers(node) : undefined;
    return mods?.some(m => m.kind === ts.SyntaxKind.ExportKeyword) ?? false;
  };

  const collectBodyRefs = (node: ts.Node | undefined, usage: LocalDeclUsage, shadowed: ReadonlySet<string>): void => {
    if (node === undefined) return;
    if (ts.isTypeAliasDeclaration(node) || ts.isInterfaceDeclaration(node) || ts.isImportTypeNode(node)) return;

    if (ts.isArrowFunction(node) || ts.isFunctionExpression(node) || ts.isMethodDeclaration(node) || ts.isConstructorDeclaration(node)) {
      const nextShadowed = new Set(shadowed);
      for (const p of node.parameters) {
        collectTypeRefs(p.type, usage.typeImports, shadowed);
        if (ts.isIdentifier(p.name)) nextShadowed.add(p.name.text);
        if (p.initializer !== undefined) collectBodyRefs(p.initializer, usage, shadowed);
      }
      collectTypeRefs(node.type, usage.typeImports, shadowed);
      if (node.body !== undefined) collectBodyRefs(node.body, usage, nextShadowed);
      return;
    }

    if (ts.isAsExpression(node) || ts.isSatisfiesExpression(node) || ts.isTypeAssertionExpression(node)) {
      collectTypeRefs(node.type, usage.typeImports, shadowed);
      collectBodyRefs(node.expression, usage, shadowed);
      return;
    }

    if (ts.isTypeReferenceNode(node)) {
      collectTypeRefs(node, usage.typeImports, shadowed);
      return;
    }

    if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression)) {
      const name = node.expression.text;
      if (!shadowed.has(name)) {
        const b = bindingByLocal.get(name);
        if (b !== undefined && !b.isTypeOnly) {
          addMember(usage.runtimeImports, b.localName, b.isNamespace ? node.name.text : b.importedName);
          return;
        }
        usage.localRefs.add(name);
      }
      return;
    }

    if (ts.isIdentifier(node)) {
      const parent = node.parent;
      const isDeclName =
        parent !== undefined &&
        ((ts.isVariableDeclaration(parent) && parent.name === node) ||
          (ts.isFunctionDeclaration(parent) && parent.name === node) ||
          (ts.isClassDeclaration(parent) && parent.name === node) ||
          (ts.isParameter(parent) && parent.name === node) ||
          (ts.isPropertyAssignment(parent) && parent.name === node) ||
          (ts.isPropertyAccessExpression(parent) && parent.name === node) ||
          (ts.isMethodDeclaration(parent) && parent.name === node) ||
          (ts.isPropertyDeclaration(parent) && parent.name === node));
      if (!isDeclName && !shadowed.has(node.text)) {
        const b = bindingByLocal.get(node.text);
        if (b !== undefined && !b.isTypeOnly) {
          addMember(usage.runtimeImports, b.localName, b.importedName);
        } else if (node.text !== '') {
          usage.localRefs.add(node.text);
        }
      }
      return;
    }

    ts.forEachChild(node, ch => collectBodyRefs(ch, usage, shadowed));
  };

  const makeEmptyUsage = (isSubstantive: boolean): LocalDeclUsage => ({
    runtimeImports: new Map(),
    typeImports: new Map(),
    localRefs: new Set(),
    isSubstantive,
  });

  const anyTypeUsage = new Set<string>();
  const anyRuntimeUsage = new Set<string>();
  const recordAllRefs = (u: LocalDeclUsage): void => {
    for (const set of u.typeImports.values()) for (const sym of set) anyTypeUsage.add(sym);
    for (const set of u.runtimeImports.values()) for (const sym of set) anyRuntimeUsage.add(sym);
  };

  for (const stmt of sf.statements) {
    if (ts.isFunctionDeclaration(stmt)) {
      const usage = makeEmptyUsage(true);
      const shadowed = new Set<string>();
      for (const p of stmt.parameters) {
        collectTypeRefs(p.type, usage.typeImports, shadowed);
        if (ts.isIdentifier(p.name)) shadowed.add(p.name.text);
        if (p.initializer !== undefined) collectBodyRefs(p.initializer, usage, shadowed);
      }
      collectTypeRefs(stmt.type, usage.typeImports, shadowed);
      if (stmt.body !== undefined) collectBodyRefs(stmt.body, usage, shadowed);
      recordAllRefs(usage);
      if (stmt.name !== undefined) {
        localDecls.set(stmt.name.text, usage);
        if (isNodeExported(stmt)) exportedDeclNames.push(stmt.name.text);
      } else if (isNodeExported(stmt)) {
        anonExports.push(usage);
      }
    } else if (ts.isClassDeclaration(stmt)) {
      const usage = makeEmptyUsage(true);
      const emptyShadow = new Set<string>();
      for (const hc of stmt.heritageClauses ?? []) {
        for (const t of hc.types) {
          if (ts.isIdentifier(t.expression)) {
            const b = bindingByLocal.get(t.expression.text);
            if (b !== undefined) addMember(usage.typeImports, b.localName, b.importedName);
            else usage.localRefs.add(t.expression.text);
          } else if (ts.isPropertyAccessExpression(t.expression) && ts.isIdentifier(t.expression.expression)) {
            const b = bindingByLocal.get(t.expression.expression.text);
            if (b !== undefined) {
              addMember(usage.typeImports, b.localName, b.isNamespace ? t.expression.name.text : b.importedName);
            } else {
              usage.localRefs.add(t.expression.expression.text);
            }
          }
          collectTypeRefs(t.typeArguments !== undefined ? t : undefined, usage.typeImports, emptyShadow);
        }
      }
      for (const m of stmt.members) collectBodyRefs(m, usage, emptyShadow);
      recordAllRefs(usage);
      if (stmt.name !== undefined) {
        localDecls.set(stmt.name.text, usage);
        if (isNodeExported(stmt)) exportedDeclNames.push(stmt.name.text);
      } else if (isNodeExported(stmt)) {
        anonExports.push(usage);
      }
    } else if (ts.isVariableStatement(stmt)) {
      const exported = isNodeExported(stmt);
      for (const decl of stmt.declarationList.declarations) {
        if (!ts.isIdentifier(decl.name)) continue;
        const hasType = decl.type !== undefined;
        const isSub = hasType || (decl.initializer !== undefined && isSubstantiveInitializer(decl.initializer));
        const usage = makeEmptyUsage(isSub);
        const emptyShadow = new Set<string>();
        collectTypeRefs(decl.type, usage.typeImports, emptyShadow);
        if (decl.initializer !== undefined) collectBodyRefs(decl.initializer, usage, emptyShadow);
        recordAllRefs(usage);
        localDecls.set(decl.name.text, usage);
        if (exported) exportedDeclNames.push(decl.name.text);
      }
    } else if (ts.isExportDeclaration(stmt) && !stmt.isTypeOnly && stmt.moduleSpecifier === undefined) {
      if (stmt.exportClause !== undefined && ts.isNamedExports(stmt.exportClause)) {
        for (const el of stmt.exportClause.elements) {
          if (el.isTypeOnly) continue;
          const origName = (el.propertyName ?? el.name).text;
          exportedDeclNames.push(origName);
        }
      }
    } else if (ts.isExportAssignment(stmt)) {
      const usage = makeEmptyUsage(isSubstantiveInitializer(stmt.expression));
      collectBodyRefs(stmt.expression, usage, new Set());
      recordAllRefs(usage);
      anonExports.push(usage);
    } else if (ts.isTypeAliasDeclaration(stmt)) {
      const tmp = makeEmptyUsage(false);
      collectTypeRefs(stmt.type, tmp.typeImports, new Set());
      recordAllRefs(tmp);
    } else if (ts.isInterfaceDeclaration(stmt)) {
      const tmp = makeEmptyUsage(false);
      for (const hc of stmt.heritageClauses ?? []) collectTypeRefs(hc, tmp.typeImports, new Set());
      for (const m of stmt.members) collectTypeRefs(m, tmp.typeImports, new Set());
      recordAllRefs(tmp);
    }
  }

  const usageMap = new Map<string, { binding: ResolvedImportBinding; symbolName: string; usedInRuntime: boolean; usedInType: boolean }>();
  const recordExportUsage = (localName: string, symbolName: string, isRuntime: boolean): void => {
    const binding = bindingByLocal.get(localName);
    if (binding === undefined) return;
    const key = `${localName}::${symbolName}`;
    let entry = usageMap.get(key);
    if (entry === undefined) {
      entry = { binding, symbolName, usedInRuntime: false, usedInType: false };
      usageMap.set(key, entry);
    }
    if (isRuntime) entry.usedInRuntime = true;
    else entry.usedInType = true;
  };

  const traceExportRoot = (root: LocalDeclUsage): void => {
    if (!root.isSubstantive) {
      // Allow `const build = makeFn; export { build };` only if the referenced local decl itself is substantive.
      let reachesSubstantive = false;
      for (const ref of root.localRefs) {
        if (localDecls.get(ref)?.isSubstantive) {
          reachesSubstantive = true;
          break;
        }
      }
      if (!reachesSubstantive) return;
    }
    const visited = new Set<string>();
    const queue: LocalDeclUsage[] = [root];
    while (queue.length > 0) {
      const cur = queue.shift()!;
      for (const [ln, syms] of cur.runtimeImports) {
        for (const sym of syms) recordExportUsage(ln, sym, true);
      }
      for (const [ln, syms] of cur.typeImports) {
        for (const sym of syms) recordExportUsage(ln, sym, false);
      }
      for (const ref of cur.localRefs) {
        if (visited.has(ref)) continue;
        visited.add(ref);
        const target = localDecls.get(ref);
        if (target !== undefined) queue.push(target);
      }
    }
  };

  for (const name of exportedDeclNames) {
    const decl = localDecls.get(name);
    if (decl !== undefined) traceExportRoot(decl);
  }
  for (const anon of anonExports) {
    traceExportRoot(anon);
  }

  return {
    filePath,
    bindings,
    exportedUsages: [...usageMap.values()],
    anyTypeUsage,
    anyRuntimeUsage,
  };
}

export function glueTargetTailName(target: string | null): string {
  if (target === null) return '';
  const byColon = target.split('::');
  const lastColon = byColon[byColon.length - 1] ?? target;
  const byDot = lastColon.split('.');
  return byDot[byDot.length - 1] ?? lastColon;
}

export function glueTargetQualifierArea(target: string | null): string | null {
  if (target === null) return null;
  const parts = target.split(/::|\./).filter(p => p.length > 0);
  if (parts.length <= 1) return null;
  return parts.slice(0, -1).join('_').toLowerCase();
}

function areaMatchesQualifier(declaredArea: string | null, qualifierArea: string): boolean {
  if (declaredArea === null) return false;
  const normDecl = declaredArea.toLowerCase().replace(/::|\./g, '_');
  return normDecl === qualifierArea;
}

/** Exact identifier/contract symbol matcher (rejects substring hits and verifies area qualifier on qualified targets). */
export function exactGlueTargetSymbolMatches(
  symbolName: string,
  target: string | null,
  roleKind: 'port' | 'component',
  declaredArea?: string | null,
): boolean {
  if (target === null) return false;
  const parts = target.split(/::|\./).filter(p => p.length > 0);
  if (parts.length === 0) return false;
  if (parts.length > 1) {
    const qualifierArea = parts.slice(0, -1).join('_').toLowerCase();
    if (!areaMatchesQualifier(declaredArea ?? null, qualifierArea)) return false;
    const qualJoined = parts.join('_');
    const camel = parts.map(p => p[0]!.toUpperCase() + p.slice(1)).join('');
    const tail = parts[parts.length - 1]!;
    const allowed =
      roleKind === 'port'
        ? new Set([
            qualJoined,
            camel,
            `${camel}Port`,
            `${camel}Contract`,
            `${camel}Provider`,
            `create${camel}`,
            `create${camel}Provider`,
            tail,
            `${tail}Port`,
            `${tail}Contract`,
            `${tail}Provider`,
            `create${tail}`,
            `create${tail}Provider`,
          ])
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
