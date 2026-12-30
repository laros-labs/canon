/**
 * AST-span-based TypeScript -> pure ESM JavaScript + JSDoc lowerer.
 *
 * Produces strict `tsc --allowJs --checkJs --strict --noEmit`-clean JS modules
 * by replacing TS syntax nodes directly from the TypeScript AST without regex
 * post-patching. Strictly lives inside `src/targets/ts/`.
 */

import ts from 'typescript';
import {
  hasAnyFunctionTypeSyntax,
  lowerAccessorMember,
  lowerCallableBody,
  lowerClassDeclaration,
  lowerExportDeclaration,
  lowerFunctionDeclaration,
  lowerImportDeclaration,
  lowerMethodLikeMember,
  lowerVariableStatement,
  type LowerContext,
} from './js-jsdoc-stmts.ts';
import {
  buildBatchGenericTypeIndex,
  formatCallableTypeText,
  formatTypedefBlock,
  mapTsPathToJsPath,
  printTypeNodeForJsDoc,
  rewriteJsImportSpecifier,
  type JsPathMapping,
} from './js-jsdoc-types.ts';

const NON_NULL_HELPER_NAME = '__canonNonNull';
const NON_NULL_HELPER_SRC =
  '/** @template T @param {T} v @returns {NonNullable<T>} */\n' +
  `const ${NON_NULL_HELPER_NAME} = v => /** @type {NonNullable<T>} */ (v);`;

function unwrapInnerAs(expr: ts.Expression): { readonly expr: ts.Expression; readonly hadWideningCast: boolean } {
  let cur = expr;
  let hadWideningCast = false;
  while (ts.isAsExpression(cur) || ts.isTypeAssertionExpression(cur)) {
    if (cur.type.kind === ts.SyntaxKind.UnknownKeyword || cur.type.kind === ts.SyntaxKind.AnyKeyword) {
      hadWideningCast = true;
    }
    cur = cur.expression;
  }
  return { expr: cur, hadWideningCast };
}

function isSimpleNonNullEraseParent(parent: ts.Node | undefined, node: ts.NonNullExpression): boolean {
  if (parent === undefined) return false;
  if (
    ts.isBinaryExpression(parent) &&
    parent.left === node &&
    parent.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
    parent.operatorToken.kind <= ts.SyntaxKind.LastAssignment
  ) {
    return true;
  }
  return ts.isDeleteExpression(parent) || ts.isPrefixUnaryExpression(parent) || ts.isPostfixUnaryExpression(parent);
}

function typeReferencesAny(typeNode: ts.TypeNode, names: ReadonlySet<string>): boolean {
  if (names.size === 0) return false;
  let found = false;
  const visit = (n: ts.Node): void => {
    if (found) return;
    if (ts.isTypeReferenceNode(n) && ts.isIdentifier(n.typeName) && names.has(n.typeName.text)) {
      found = true;
      return;
    }
    ts.forEachChild(n, visit);
  };
  visit(typeNode);
  return found;
}

function isGenericContainerNew(expr: ts.NewExpression): boolean {
  if (!ts.isIdentifier(expr.expression)) return false;
  return (
    expr.expression.text === 'Map' ||
    expr.expression.text === 'Set' ||
    expr.expression.text === 'WeakMap' ||
    expr.expression.text === 'WeakSet' ||
    expr.expression.text === 'Array'
  );
}

function lowerNode(node: ts.Node, ctx: LowerContext): string {
  if (ts.isSourceFile(node)) return lowerSourceFile(node, ctx);
  if (ts.isTypeAliasDeclaration(node) || ts.isInterfaceDeclaration(node)) {
    return formatTypedefBlock(node, ctx.sf, ctx.tsPath, ctx.mapping);
  }
  if (ts.isImportDeclaration(node)) return lowerImportDeclaration(node, ctx);
  if (ts.isExportDeclaration(node)) return lowerExportDeclaration(node, ctx);
  if (ts.isFunctionDeclaration(node)) return lowerFunctionDeclaration(node, ctx, lowerNode);
  if (ts.isMethodDeclaration(node)) return lowerMethodLikeMember(node, ctx, lowerNode);
  if (ts.isGetAccessorDeclaration(node) || ts.isSetAccessorDeclaration(node)) return lowerAccessorMember(node, ctx, lowerNode);
  if (ts.isClassDeclaration(node)) return lowerClassDeclaration(node, ctx, lowerNode);
  if (ts.isVariableStatement(node)) return lowerVariableStatement(node, ctx, lowerNode);
  if (ts.isAsExpression(node)) {
    const unwrapped = unwrapInnerAs(node.expression);
    const rawInner = lowerNode(unwrapped.expr, ctx);
    const inner = unwrapped.hadWideningCast ? `/** @type {unknown} */ (${rawInner})` : rawInner;
    if (ts.isTypeReferenceNode(node.type) && ts.isIdentifier(node.type.typeName) && node.type.typeName.text === 'const') {
      return `/** @type {const} */ (${rawInner})`;
    }
    if (typeReferencesAny(node.type, ctx.arrowTypeParams)) return `/** @type {any} */ (${rawInner})`;
    const tText = printTypeNodeForJsDoc(node.type, ctx.sf, ctx.tsPath, ctx.mapping);
    return `/** @type {${tText}} */ (${inner})`;
  }
  if (ts.isTypeAssertionExpression(node)) {
    const unwrapped = unwrapInnerAs(node.expression);
    const rawInner = lowerNode(unwrapped.expr, ctx);
    const inner = unwrapped.hadWideningCast ? `/** @type {unknown} */ (${rawInner})` : rawInner;
    const tText = printTypeNodeForJsDoc(node.type, ctx.sf, ctx.tsPath, ctx.mapping);
    return `/** @type {${tText}} */ (${inner})`;
  }
  if (ts.isSatisfiesExpression(node)) {
    const inner = lowerNode(node.expression, ctx);
    const tText = printTypeNodeForJsDoc(node.type, ctx.sf, ctx.tsPath, ctx.mapping);
    return `/** @satisfies {${tText}} */ (${inner})`;
  }
  if (ts.isNonNullExpression(node)) {
    const inner = lowerNode(node.expression, ctx);
    if (isSimpleNonNullEraseParent(node.parent, node)) return inner;
    ctx.usesNonNullHelper = true;
    return `${NON_NULL_HELPER_NAME}(${inner})`;
  }
  if ((ts.isArrowFunction(node) || ts.isFunctionExpression(node)) && hasAnyFunctionTypeSyntax(node)) {
    if (node.type === undefined && (node.typeParameters === undefined || node.typeParameters.length === 0)) {
      const loweredParams = node.parameters.map(p => {
        const rest = p.dotDotDotToken !== undefined ? '...' : '';
        const pName = lowerNode(p.name, ctx);
        const init = p.initializer !== undefined ? ` = ${lowerNode(p.initializer, ctx)}` : '';
        const pType = p.type !== undefined ? printTypeNodeForJsDoc(p.type, ctx.sf, ctx.tsPath, ctx.mapping) : undefined;
        const ann = pType !== undefined ? `/** @type {${pType}} */ ${pName}` : pName;
        return `${rest}${ann}${init}`;
      });
      const asyncKw = node.modifiers?.some(m => m.kind === ts.SyntaxKind.AsyncKeyword) ? 'async ' : '';
      const bodyText = lowerNode(node.body, ctx);
      if (ts.isArrowFunction(node)) {
        return `(${asyncKw}(${loweredParams.join(', ')}) => ${bodyText})`;
      }
      const fnName = node.name !== undefined ? ` ${node.name.text}` : '';
      return `(${asyncKw}function${fnName}(${loweredParams.join(', ')}) ${bodyText})`;
    }
    const typeText = formatCallableTypeText(node, ctx.sf, ctx.tsPath, ctx.mapping);
    return `/** @type {${typeText}} */ (${lowerCallableBody(node, ctx, lowerNode)})`;
  }
  if (ts.isNewExpression(node) && node.typeArguments !== undefined && node.typeArguments.length > 0) {
    const exprText = lowerNode(node.expression, ctx);
    const tArgs = node.typeArguments.map(a => printTypeNodeForJsDoc(a, ctx.sf, ctx.tsPath, ctx.mapping)).join(', ');
    if (
      ts.isIdentifier(node.expression) &&
      node.expression.text === 'Promise' &&
      node.typeArguments.length === 1 &&
      node.typeArguments[0]!.kind === ts.SyntaxKind.VoidKeyword &&
      node.arguments?.length === 1
    ) {
      const loweredExec = lowerNode(node.arguments[0]!, ctx);
      return `/** @type {Promise<void>} */ (new Promise((_res, _rej) => (/** @type {(resolve: () => void, reject: (reason?: any) => void) => void} */ (${loweredExec}))(() => _res(), _rej)))`;
    }
    const argsText = node.arguments !== undefined ? `(${node.arguments.map(a => lowerNode(a, ctx)).join(', ')})` : '()';
    if (isGenericContainerNew(node)) {
      const ctorName = node.expression.getText(ctx.sf);
      return `/** @type {${ctorName}<${tArgs}>} */ (new ${exprText}${argsText})`;
    }
    return `new ${exprText}${argsText}`;
  }
  if (ts.isCallExpression(node) && ts.isNonNullExpression(node.expression)) {
    const target = node.expression.expression;
    const argsList = node.arguments.map(a => lowerNode(a, ctx));
    ctx.usesNonNullHelper = true;
    if (ts.isPropertyAccessExpression(target)) {
      const obj = lowerNode(target.expression, ctx);
      const prop = target.name.text;
      const argStr = argsList.length > 0 ? ', ' + argsList.join(', ') : '';
      if (ts.isIdentifier(target.expression)) {
        return `${NON_NULL_HELPER_NAME}(${obj}.${prop}).call(${obj}${argStr})`;
      }
      return `((_canonObj) => ${NON_NULL_HELPER_NAME}(_canonObj.${prop}).call(_canonObj${argStr}))(${obj})`;
    }
    return `${NON_NULL_HELPER_NAME}(${lowerNode(target, ctx)})(${argsList.join(', ')})`;
  }
  if (ts.isCallExpression(node) && node.typeArguments !== undefined && node.typeArguments.length > 0) {
    const callee = lowerNode(node.expression, ctx);
    const qDot = node.questionDotToken !== undefined ? '?.' : '';
    const argsText = node.arguments.map(a => lowerNode(a, ctx)).join(', ');
    return `${callee}${qDot}(${argsText})`;
  }
  return lowerByChildSpans(node, ctx);
}

function lowerByChildSpans(node: ts.Node, ctx: LowerContext): string {
  const start = node.getStart(ctx.sf, false);
  const end = node.getEnd();
  const edits: { s: number; e: number; text: string }[] = [];
  const visit = (child: ts.Node): void => {
    if (
      ts.isTypeAliasDeclaration(child) ||
      ts.isInterfaceDeclaration(child) ||
      ts.isFunctionDeclaration(child) ||
      ts.isMethodDeclaration(child) ||
      ts.isGetAccessorDeclaration(child) ||
      ts.isSetAccessorDeclaration(child) ||
      ts.isClassDeclaration(child) ||
      ts.isVariableStatement(child) ||
      ts.isAsExpression(child) ||
      ts.isTypeAssertionExpression(child) ||
      ts.isSatisfiesExpression(child) ||
      ts.isNonNullExpression(child) ||
      ((ts.isArrowFunction(child) || ts.isFunctionExpression(child)) && hasAnyFunctionTypeSyntax(child)) ||
      (ts.isNewExpression(child) && child.typeArguments !== undefined && child.typeArguments.length > 0) ||
      (ts.isCallExpression(child) && child.typeArguments !== undefined && child.typeArguments.length > 0) ||
      (ts.isCallExpression(child) && ts.isNonNullExpression(child.expression))
    ) {
      edits.push({ s: child.getStart(ctx.sf, false), e: child.getEnd(), text: lowerNode(child, ctx) });
      return;
    }
    ts.forEachChild(child, visit);
  };
  ts.forEachChild(node, visit);
  if (edits.length === 0) return ctx.sf.text.slice(start, end);
  edits.sort((a, b) => a.s - b.s);
  let out = '';
  let cursor = start;
  for (const ed of edits) {
    if (ed.s < cursor) continue;
    out += ctx.sf.text.slice(cursor, ed.s) + ed.text;
    cursor = ed.e;
  }
  out += ctx.sf.text.slice(cursor, end);
  return out;
}

function lowerSourceFile(sf: ts.SourceFile, ctx: LowerContext): string {
  const headerMatch = /^(?:\s*\/\/[^\n]*\n)+/.exec(sf.text);
  const headerLines = headerMatch !== null ? headerMatch[0].replace(/^\/\/ Generated by Canon —/m, '// Generated by Canon (ESM + JSDoc) —').trimEnd() : '';
  const bodyChunks: string[] = [];
  let hasRuntimeExport = false;

  for (const stmt of sf.statements) {
    if (ts.isEmptyStatement(stmt)) continue;
    const lowered = lowerNode(stmt, ctx).trim();
    if (lowered.length === 0) continue;
    if (/^export\s+(?:default|function|async\s+function|const|let|var|class|\{|\*)/m.test(lowered)) {
      hasRuntimeExport = true;
    }
    bodyChunks.push(lowered);
  }

  const parts: string[] = [];
  if (headerLines.length > 0) parts.push(headerLines);

  if (ctx.usesNonNullHelper) {
    let insertIdx = 0;
    while (insertIdx < bodyChunks.length && /^import\s/.test(bodyChunks[insertIdx]!)) insertIdx++;
    bodyChunks.splice(insertIdx, 0, NON_NULL_HELPER_SRC);
  }

  parts.push(bodyChunks.join('\n\n'));
  if (!hasRuntimeExport) parts.push('export {};');
  return parts.filter(p => p.length > 0).join('\n\n').replace(/\n{3,}/g, '\n\n').trimEnd() + '\n';
}

/** Transpiles a batch of generated TS files into strict-`checkJs` ESM + JSDoc modules. */
export function transpileTsBatchToJsWithJsDoc(
  tsFiles: readonly { readonly path: string; readonly content: string }[],
  mapping: JsPathMapping,
): readonly { readonly path: string; readonly content: string }[] {
  const parsed = tsFiles.map(f => ({
    path: f.path,
    sf: ts.createSourceFile(f.path, f.content, ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS),
  }));
  const batchIndex = buildBatchGenericTypeIndex(parsed, mapping);
  return parsed.map(({ path, sf }) => {
    const typeNamespaces = new Map<string, string>();
    for (const stmt of sf.statements) {
      if (
        ts.isImportDeclaration(stmt) &&
        stmt.importClause?.isTypeOnly === true &&
        stmt.importClause.namedBindings !== undefined &&
        ts.isNamespaceImport(stmt.importClause.namedBindings) &&
        ts.isStringLiteral(stmt.moduleSpecifier)
      ) {
        typeNamespaces.set(
          stmt.importClause.namedBindings.name.text,
          rewriteJsImportSpecifier(stmt.moduleSpecifier.text, path, mapping),
        );
      }
    }
    const fileMapping: JsPathMapping = typeNamespaces.size > 0 ? { ...mapping, typeNamespaces } : mapping;
    const ctx: LowerContext = { sf, tsPath: path, mapping: fileMapping, batchIndex, usesNonNullHelper: false, arrowTypeParams: new Set() };
    return { path: mapTsPathToJsPath(path, mapping), content: lowerSourceFile(sf, ctx) };
  });
}
