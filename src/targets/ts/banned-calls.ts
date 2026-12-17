import ts from 'typescript';
import type { Diagnostic } from '../../core/diagnostics.ts';
import { matchesOwnedPathPattern } from '../../core/paths.ts';
import type { TargetAnalysisContext } from '../../core/target.ts';
import { boundaryRuleApplies } from './canon_typescript.rules.canon.ts';
import {
  addDiagWithDedup,
  spanFromTsNode,
  unwrapTsExpr,
  type TsTargetWorkspace,
} from './ts-program.ts';

interface LexicalScope {
  readonly parent: LexicalScope | null;
  readonly isFunctionScope: boolean;
  readonly declared: Set<string>;
  readonly aliases: Map<string, string>;
  readonly namespaces: Set<string>;
}

const createScope = (parent: LexicalScope | null, isFunctionScope: boolean): LexicalScope => ({
  parent,
  isFunctionScope,
  declared: new Set(),
  aliases: new Map(),
  namespaces: new Set(),
});

function lookupScopeIdent(name: string, scope: LexicalScope): { found: boolean; alias?: string } {
  for (let cur: LexicalScope | null = scope; cur !== null; cur = cur.parent) {
    const alias = cur.aliases.get(name);
    if (alias !== undefined) return { found: true, alias };
    if (cur.declared.has(name)) return { found: true };
  }
  return { found: false };
}

function isNamespaceIdent(name: string, scope: LexicalScope): boolean {
  for (let cur: LexicalScope | null = scope; cur !== null; cur = cur.parent) {
    if (cur.namespaces.has(name)) return true;
    if (cur.aliases.has(name) || cur.declared.has(name)) return false;
  }
  return false;
}

function getStringLiteralText(node: ts.Node): string | null {
  return ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) ? node.text : null;
}

function resolveExpressionChain(expr: ts.Expression, scope: LexicalScope): string | null {
  const cur = unwrapTsExpr(expr);
  if (ts.isIdentifier(cur)) {
    const info = lookupScopeIdent(cur.text, scope);
    return info.found ? (info.alias ?? null) : cur.text;
  }
  if (ts.isPropertyAccessExpression(cur)) {
    const base = unwrapTsExpr(cur.expression);
    if (ts.isIdentifier(base) && isNamespaceIdent(base.text, scope)) return cur.name.text;
    const left = resolveExpressionChain(cur.expression, scope);
    return left !== null ? `${left}.${cur.name.text}` : null;
  }
  if (ts.isElementAccessExpression(cur)) {
    const prop = getStringLiteralText(unwrapTsExpr(cur.argumentExpression));
    if (prop === null) return null;
    const base = unwrapTsExpr(cur.expression);
    if (ts.isIdentifier(base) && isNamespaceIdent(base.text, scope)) return prop;
    const left = resolveExpressionChain(cur.expression, scope);
    return left !== null ? `${left}.${prop}` : null;
  }
  return null;
}

function matchBannedChain(chain: string, bannedSet: ReadonlySet<string>): string | null {
  for (const c of [chain, chain.replace(/^(new\s+)?(?:globalThis|window)\./, '$1')]) {
    if (bannedSet.has(c)) return c;
    const stripped = c.replace(/\.(?:bind|call|apply)$/, '');
    if (stripped !== c && bannedSet.has(stripped)) return stripped;
  }
  return null;
}

function getVarTargetScope(scope: LexicalScope, list: ts.VariableDeclarationList): LexicalScope {
  const blockFlags =
    ts.NodeFlags.Const | ts.NodeFlags.Let | ts.NodeFlags.Using | ts.NodeFlags.AwaitUsing;
  if ((list.flags & blockFlags) !== 0) return scope;
  let cur = scope;
  while (!cur.isFunctionScope && cur.parent !== null) cur = cur.parent;
  return cur;
}

function bindPattern(
  name: ts.BindingName,
  targetScope: LexicalScope,
  initChain: string | null,
  onBannedChain?: (chain: string, node: ts.Node) => void,
): void {
  if (ts.isIdentifier(name)) {
    targetScope.declared.add(name.text);
    if (initChain === '') {
      targetScope.namespaces.add(name.text);
      targetScope.aliases.delete(name.text);
    } else {
      targetScope.namespaces.delete(name.text);
      if (initChain !== null) targetScope.aliases.set(name.text, initChain);
      else targetScope.aliases.delete(name.text);
    }
    return;
  }
  if (ts.isObjectBindingPattern(name)) {
    for (const elem of name.elements) {
      if (!ts.isBindingElement(elem)) continue;
      let propChain: string | null = null;
      if (initChain !== null && !elem.dotDotDotToken) {
        const propName =
          elem.propertyName === undefined
            ? (ts.isIdentifier(elem.name) ? elem.name.text : null)
            : ts.isIdentifier(elem.propertyName)
              ? elem.propertyName.text
              : ts.isComputedPropertyName(elem.propertyName)
                ? getStringLiteralText(unwrapTsExpr(elem.propertyName.expression))
                : getStringLiteralText(elem.propertyName);
        if (propName !== null) {
          propChain = initChain === '' ? propName : `${initChain}.${propName}`;
          onBannedChain?.(propChain, elem);
        }
      }
      bindPattern(elem.name, targetScope, propChain, onBannedChain);
    }
    return;
  }
  if (ts.isArrayBindingPattern(name)) {
    for (const elem of name.elements) {
      if (ts.isBindingElement(elem)) bindPattern(elem.name, targetScope, null, onBannedChain);
    }
  }
}

function predeclareHoistedBindings(statements: readonly ts.Statement[], scope: LexicalScope): void {
  for (const stmt of statements) {
    if (
      (ts.isFunctionDeclaration(stmt) || ts.isClassDeclaration(stmt) || ts.isEnumDeclaration(stmt)) &&
      stmt.name !== undefined
    ) {
      scope.declared.add(stmt.name.text);
      scope.aliases.delete(stmt.name.text);
      scope.namespaces.delete(stmt.name.text);
    } else if (ts.isImportDeclaration(stmt) && stmt.importClause !== undefined && !stmt.importClause.isTypeOnly) {
      if (stmt.importClause.name !== undefined) {
        const defName = stmt.importClause.name.text;
        scope.declared.add(defName);
        scope.aliases.set(defName, defName);
        scope.namespaces.delete(defName);
      }
      const nb = stmt.importClause.namedBindings;
      if (nb !== undefined && ts.isNamespaceImport(nb)) {
        scope.declared.add(nb.name.text);
        scope.aliases.delete(nb.name.text);
        scope.namespaces.add(nb.name.text);
      } else if (nb !== undefined && ts.isNamedImports(nb)) {
        for (const spec of nb.elements) {
          if (!spec.isTypeOnly) {
            const origName = (spec.propertyName ?? spec.name).text;
            scope.declared.add(spec.name.text);
            scope.aliases.set(spec.name.text, origName);
            scope.namespaces.delete(spec.name.text);
          }
        }
      }
    } else if (ts.isImportEqualsDeclaration(stmt) && !stmt.isTypeOnly) {
      scope.declared.add(stmt.name.text);
      scope.aliases.delete(stmt.name.text);
      scope.namespaces.delete(stmt.name.text);
    }
  }
}

function isDirectCalleeNode(node: ts.Node): boolean {
  let cur: ts.Node = node;
  while (cur.parent !== undefined && ts.isParenthesizedExpression(cur.parent)) cur = cur.parent;
  const p = cur.parent;
  if (p === undefined) return false;
  if ((ts.isCallExpression(p) || ts.isNewExpression(p)) && p.expression === cur) return true;
  let methodName: string | null = null;
  if (ts.isPropertyAccessExpression(p) && p.expression === cur) {
    methodName = p.name.text;
  } else if (ts.isElementAccessExpression(p) && p.expression === cur) {
    methodName = getStringLiteralText(unwrapTsExpr(p.argumentExpression));
  }
  return (methodName === 'bind' || methodName === 'call' || methodName === 'apply') && isDirectCalleeNode(p);
}

function isFunctionLikeNode(node: ts.Node): node is ts.FunctionLikeDeclaration {
  return (
    ts.isFunctionDeclaration(node) ||
    ts.isFunctionExpression(node) ||
    ts.isArrowFunction(node) ||
    ts.isMethodDeclaration(node) ||
    ts.isGetAccessorDeclaration(node) ||
    ts.isSetAccessorDeclaration(node) ||
    ts.isConstructorDeclaration(node)
  );
}

function checkBannedCallsInFile(
  normPath: string,
  sf: ts.SourceFile,
  bannedSet: ReadonlySet<string>,
  seen: Set<string>,
  diags: Diagnostic[],
): void {
  const rootScope = createScope(null, true);
  predeclareHoistedBindings(sf.statements, rootScope);

  const emitBanned = (kind: string, chain: string, node: ts.Node): void => {
    const matched = matchBannedChain(chain, bannedSet);
    if (matched !== null) {
      addDiagWithDedup(
        seen,
        diags,
        'E513',
        normPath,
        spanFromTsNode(sf, node),
        `Banned ${kind} "${matched}" in "${normPath}" violates [boundaries].banned_calls.`,
      );
    }
  };

  const visit = (node: ts.Node, scope: LexicalScope): void => {
    if (ts.isNewExpression(node)) {
      const chain = resolveExpressionChain(node.expression, scope);
      if (chain !== null) {
        emitBanned('call', chain, node.expression);
        emitBanned('constructor call', `new ${chain}`, node);
        if ((node.arguments?.length ?? 0) === 0) {
          emitBanned('constructor call', `new ${chain}()`, node);
        }
      }
    } else if (ts.isCallExpression(node)) {
      const chain = resolveExpressionChain(node.expression, scope);
      if (chain !== null) emitBanned('call', chain, node.expression);
    } else if (
      (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) &&
      !isDirectCalleeNode(node)
    ) {
      const chain = resolveExpressionChain(node, scope);
      if (chain !== null) emitBanned('call reference', chain, node);
    }

    if (isFunctionLikeNode(node)) {
      const fnScope = createScope(scope, true);
      if ((ts.isFunctionExpression(node) || ts.isFunctionDeclaration(node)) && node.name !== undefined) {
        fnScope.declared.add(node.name.text);
      }
      for (const param of node.parameters) bindPattern(param.name, fnScope, null);
      for (const param of node.parameters) {
        if (param.initializer !== undefined) visit(param.initializer, fnScope);
      }
      if (node.body !== undefined) {
        if (ts.isBlock(node.body)) {
          predeclareHoistedBindings(node.body.statements, fnScope);
          for (const stmt of node.body.statements) visit(stmt, fnScope);
        } else {
          visit(node.body, fnScope);
        }
      }
      return;
    }

    if (ts.isClassExpression(node) && node.name !== undefined) {
      const clsScope = createScope(scope, false);
      clsScope.declared.add(node.name.text);
      ts.forEachChild(node, (child) => visit(child, clsScope));
      return;
    }
    if (ts.isBlock(node)) {
      const blockScope = createScope(scope, false);
      predeclareHoistedBindings(node.statements, blockScope);
      for (const stmt of node.statements) visit(stmt, blockScope);
      return;
    }
    if (ts.isCatchClause(node)) {
      const catchScope = createScope(scope, false);
      if (node.variableDeclaration !== undefined) bindPattern(node.variableDeclaration.name, catchScope, null);
      predeclareHoistedBindings(node.block.statements, catchScope);
      for (const stmt of node.block.statements) visit(stmt, catchScope);
      return;
    }
    if (ts.isForStatement(node) || ts.isForInStatement(node) || ts.isForOfStatement(node)) {
      const forScope = createScope(scope, false);
      ts.forEachChild(node, (child) => visit(child, forScope));
      return;
    }
    if (ts.isCaseBlock(node)) {
      const switchScope = createScope(scope, false);
      for (const clause of node.clauses) predeclareHoistedBindings(clause.statements, switchScope);
      ts.forEachChild(node, (child) => visit(child, switchScope));
      return;
    }
    if (ts.isVariableDeclarationList(node)) {
      const targetScope = getVarTargetScope(scope, node);
      for (const decl of node.declarations) {
        const unwrapInit = decl.initializer !== undefined ? unwrapTsExpr(decl.initializer) : undefined;
        const initChain =
          unwrapInit !== undefined && ts.isIdentifier(unwrapInit) && isNamespaceIdent(unwrapInit.text, scope)
            ? ''
            : decl.initializer !== undefined
              ? resolveExpressionChain(decl.initializer, scope)
              : null;
        if (decl.initializer !== undefined) visit(decl.initializer, scope);
        bindPattern(decl.name, targetScope, initChain, (c, n) => emitBanned('reference', c, n));
      }
      return;
    }

    ts.forEachChild(node, (child) => visit(child, scope));
  };

  for (const stmt of sf.statements) visit(stmt, rootScope);
}

/** Checks `[boundaries].banned_calls` (`E513`) with lexical scope and destructuring tracking. */
export function checkBannedCalls(
  ctx: TargetAnalysisContext,
  ws: TsTargetWorkspace,
  seen: Set<string>,
  diags: Diagnostic[],
): void {
  if (ctx.config.boundaries.banned_calls.length === 0) return;

  for (const [normPath, sf] of ws.sourceFiles.entries()) {
    const activeCallRules = ctx.config.boundaries.banned_calls.filter((r) => {
      const inFolders = r.folders.some((folder) => matchesOwnedPathPattern(normPath, folder));
      const inExcept = (r.except ?? []).some((pat) => matchesOwnedPathPattern(normPath, pat));
      return boundaryRuleApplies(inFolders, inExcept);
    });
    if (activeCallRules.length === 0) continue;

    const bannedSet = new Set<string>();
    for (const r of activeCallRules) {
      for (const p of r.patterns) bannedSet.add(p);
    }
    checkBannedCallsInFile(normPath, sf, bannedSet, seen, diags);
  }
}
