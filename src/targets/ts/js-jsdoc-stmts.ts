/**
 * Statement- and member-level TypeScript -> ESM JavaScript + JSDoc lowerers
 * (split from `js-jsdoc-ast.ts` to stay well under the 600-line file cap).
 *
 * Strictly lives inside `src/targets/ts/`.
 */

import ts from 'typescript';
import {
  extractTypeParamSpecs,
  formatCallableTypeText,
  formatHeritageTypeRef,
  formatImportTypeBridge,
  formatJsDocTemplateLines,
  inferDefaultLiteralType,
  printTypeNodeForJsDoc,
  rewriteJsImportSpecifier,
  type BatchGenericTypeIndex,
  type JsPathMapping,
} from './js-jsdoc-types.ts';

export interface LowerContext {
  readonly sf: ts.SourceFile;
  readonly tsPath: string;
  readonly mapping: JsPathMapping;
  readonly batchIndex: BatchGenericTypeIndex;
  usesNonNullHelper: boolean;
  readonly arrowTypeParams: Set<string>;
}

export type LowerNodeFn = (node: ts.Node, ctx: LowerContext) => string;

export function getModifiersText(node: ts.Node, sf: ts.SourceFile, keepOnlyRuntime = true): string {
  if (!ts.canHaveModifiers(node)) return '';
  const mods = ts.getModifiers(node) ?? [];
  const kept: string[] = [];
  for (const m of mods) {
    if (keepOnlyRuntime) {
      if (
        m.kind === ts.SyntaxKind.PublicKeyword ||
        m.kind === ts.SyntaxKind.PrivateKeyword ||
        m.kind === ts.SyntaxKind.ProtectedKeyword ||
        m.kind === ts.SyntaxKind.ReadonlyKeyword ||
        m.kind === ts.SyntaxKind.OverrideKeyword ||
        m.kind === ts.SyntaxKind.AbstractKeyword ||
        m.kind === ts.SyntaxKind.DeclareKeyword
      ) {
        continue;
      }
    }
    kept.push(m.getText(sf));
  }
  return kept.length > 0 ? `${kept.join(' ')} ` : '';
}

export function hasDeclareModifier(node: ts.Node): boolean {
  if (!ts.canHaveModifiers(node)) return false;
  return (ts.getModifiers(node) ?? []).some(m => m.kind === ts.SyntaxKind.DeclareKeyword);
}

function extractRestElemType(typeNode: ts.TypeNode | undefined, ctx: LowerContext): string {
  if (typeNode === undefined) return 'any';
  if (ts.isArrayTypeNode(typeNode)) return printTypeNodeForJsDoc(typeNode.elementType, ctx.sf, ctx.tsPath, ctx.mapping);
  if (
    ts.isTypeOperatorNode(typeNode) &&
    typeNode.operator === ts.SyntaxKind.ReadonlyKeyword &&
    ts.isArrayTypeNode(typeNode.type)
  ) {
    return printTypeNodeForJsDoc(typeNode.type.elementType, ctx.sf, ctx.tsPath, ctx.mapping);
  }
  if (
    ts.isTypeReferenceNode(typeNode) &&
    ts.isIdentifier(typeNode.typeName) &&
    (typeNode.typeName.text === 'Array' || typeNode.typeName.text === 'ReadonlyArray') &&
    typeNode.typeArguments?.length === 1
  ) {
    return printTypeNodeForJsDoc(typeNode.typeArguments[0], ctx.sf, ctx.tsPath, ctx.mapping);
  }
  return printTypeNodeForJsDoc(typeNode, ctx.sf, ctx.tsPath, ctx.mapping);
}

export function formatParamsJsDocLines(
  params: ts.NodeArray<ts.ParameterDeclaration>,
  ctx: LowerContext,
  skipUntyped = false,
): readonly string[] {
  const lines: string[] = [];
  params.forEach((p, idx) => {
    const isThisParam = ts.isIdentifier(p.name) && p.name.text === 'this';
    const inferred = p.type === undefined ? inferDefaultLiteralType(p.initializer) : null;
    if (skipUntyped && p.type === undefined && inferred === null && !isThisParam) return;
    const pType = p.type !== undefined ? printTypeNodeForJsDoc(p.type, ctx.sf, ctx.tsPath, ctx.mapping) : (inferred ?? 'any');
    if (isThisParam) {
      lines.push(` * @this {${pType}}`);
      return;
    }
    const rawName = ts.isIdentifier(p.name) ? p.name.text : `param${idx}`;
    const isOpt = p.questionToken !== undefined || (p.initializer !== undefined && p.dotDotDotToken === undefined);
    if (p.dotDotDotToken !== undefined) {
      const elemType = extractRestElemType(p.type, ctx);
      lines.push(` * @param {...${elemType}} ${rawName}`);
    } else {
      lines.push(` * @param {${pType}} ${isOpt ? `[${rawName}]` : rawName}`);
    }
  });
  return lines;
}

export function formatFunctionLikeJsDoc(
  node: ts.FunctionDeclaration | ts.MethodDeclaration | ts.ConstructorDeclaration | ts.GetAccessorDeclaration | ts.SetAccessorDeclaration,
  ctx: LowerContext,
  skipUntypedParams = false,
): string | null {
  const lines: string[] = ['/**'];
  const tparams = ts.isConstructorDeclaration(node)
    ? []
    : extractTypeParamSpecs(node.typeParameters, ctx.sf, ctx.tsPath, ctx.mapping);
  lines.push(...formatJsDocTemplateLines(tparams));
  lines.push(...formatParamsJsDocLines(node.parameters, ctx, skipUntypedParams));
  if (!ts.isConstructorDeclaration(node) && !ts.isSetAccessorDeclaration(node) && node.type !== undefined) {
    lines.push(` * @returns {${printTypeNodeForJsDoc(node.type, ctx.sf, ctx.tsPath, ctx.mapping)}}`);
  }
  lines.push(' */');
  return lines.length > 2 ? lines.join('\n') : null;
}

export function lowerParamList(params: ts.NodeArray<ts.ParameterDeclaration>, ctx: LowerContext, lowerNode: LowerNodeFn): string {
  const parts: string[] = [];
  for (const p of params) {
    if (ts.isIdentifier(p.name) && p.name.text === 'this') continue;
    const dot = p.dotDotDotToken !== undefined ? '...' : '';
    const nameText = p.name.getText(ctx.sf);
    const initText = p.initializer !== undefined ? ` = ${lowerNode(p.initializer, ctx)}` : '';
    parts.push(`${dot}${nameText}${initText}`);
  }
  return `(${parts.join(', ')})`;
}

export function hasAnyFunctionTypeSyntax(node: ts.ArrowFunction | ts.FunctionExpression): boolean {
  if (node.typeParameters !== undefined && node.typeParameters.length > 0) return true;
  if (node.type !== undefined) return true;
  return node.parameters.some(p => p.type !== undefined || p.questionToken !== undefined);
}

export function lowerCallableBody(
  node: ts.ArrowFunction | ts.FunctionExpression,
  ctx: LowerContext,
  lowerNode: LowerNodeFn,
): string {
  const added: string[] = [];
  if (node.typeParameters !== undefined) {
    for (const tp of node.typeParameters) {
      if (!ctx.arrowTypeParams.has(tp.name.text)) {
        ctx.arrowTypeParams.add(tp.name.text);
        added.push(tp.name.text);
      }
    }
  }
  try {
    const asyncPrefix = (ts.getModifiers(node) ?? []).some(m => m.kind === ts.SyntaxKind.AsyncKeyword) ? 'async ' : '';
    const params = lowerParamList(node.parameters, ctx, lowerNode);
    const body = lowerNode(node.body, ctx);
    if (ts.isArrowFunction(node)) {
      return `${asyncPrefix}${params} => ${body}`;
    }
    const star = node.asteriskToken !== undefined ? '*' : '';
    const name = node.name !== undefined ? ` ${node.name.text}` : '';
    return `${asyncPrefix}function${star}${name}${params} ${body}`;
  } finally {
    for (const n of added) ctx.arrowTypeParams.delete(n);
  }
}

export function lowerImportDeclaration(stmt: ts.ImportDeclaration, ctx: LowerContext): string {
  if (!ts.isStringLiteral(stmt.moduleSpecifier)) return stmt.getText(ctx.sf);
  const rawSpec = stmt.moduleSpecifier.text;
  const jsSpec = rewriteJsImportSpecifier(rawSpec, ctx.tsPath, ctx.mapping);
  const clause = stmt.importClause;
  if (clause === undefined) return `import ${JSON.stringify(jsSpec)};`;

  const bridges: string[] = [];
  if (clause.isTypeOnly) {
    if (clause.name !== undefined) {
      bridges.push(formatImportTypeBridge(ctx.tsPath, rawSpec, 'default', clause.name.text, ctx.mapping, ctx.batchIndex));
    }
    if (clause.namedBindings !== undefined && ts.isNamedImports(clause.namedBindings)) {
      for (const el of clause.namedBindings.elements) {
        bridges.push(
          formatImportTypeBridge(ctx.tsPath, rawSpec, (el.propertyName ?? el.name).text, el.name.text, ctx.mapping, ctx.batchIndex),
        );
      }
    } else if (clause.namedBindings !== undefined && ts.isNamespaceImport(clause.namedBindings)) {
      bridges.push(`/** @typedef {typeof import(${JSON.stringify(jsSpec)})} ${clause.namedBindings.name.text} */`);
    }
    return bridges.join('\n');
  }

  const runtimeNamed: string[] = [];
  let runtimeNs: string | undefined;
  if (clause.namedBindings !== undefined) {
    if (ts.isNamespaceImport(clause.namedBindings)) {
      runtimeNs = clause.namedBindings.name.text;
    } else {
      for (const el of clause.namedBindings.elements) {
        if (el.isTypeOnly) {
          bridges.push(
            formatImportTypeBridge(ctx.tsPath, rawSpec, (el.propertyName ?? el.name).text, el.name.text, ctx.mapping, ctx.batchIndex),
          );
        } else {
          runtimeNamed.push(el.propertyName !== undefined ? `${el.propertyName.text} as ${el.name.text}` : el.name.text);
        }
      }
    }
  }
  const importParts: string[] = [];
  if (clause.name !== undefined) importParts.push(clause.name.text);
  if (runtimeNs !== undefined) importParts.push(`* as ${runtimeNs}`);
  else if (runtimeNamed.length > 0) importParts.push(`{ ${runtimeNamed.join(', ')} }`);

  const lines: string[] = [];
  if (importParts.length > 0) lines.push(`import ${importParts.join(', ')} from ${JSON.stringify(jsSpec)};`);
  lines.push(...bridges);
  return lines.join('\n');
}

export function lowerExportDeclaration(stmt: ts.ExportDeclaration, ctx: LowerContext): string {
  const rawSpec = stmt.moduleSpecifier !== undefined && ts.isStringLiteral(stmt.moduleSpecifier) ? stmt.moduleSpecifier.text : undefined;
  const jsSpec = rawSpec !== undefined ? rewriteJsImportSpecifier(rawSpec, ctx.tsPath, ctx.mapping) : undefined;
  const bridges: string[] = [];
  const runtimeNamed: string[] = [];

  if (stmt.exportClause === undefined) {
    if (stmt.isTypeOnly || jsSpec === undefined) return '';
    return stmt.getText(ctx.sf).replace(rawSpec!, jsSpec);
  }
  if (ts.isNamespaceExport(stmt.exportClause)) {
    if (jsSpec === undefined) return '';
    if (stmt.isTypeOnly) {
      return `/** @typedef {typeof import(${JSON.stringify(jsSpec)})} ${stmt.exportClause.name.text} */`;
    }
    return `export * as ${stmt.exportClause.name.text} from ${JSON.stringify(jsSpec)};`;
  }
  for (const el of stmt.exportClause.elements) {
    const orig = (el.propertyName ?? el.name).text;
    const exported = el.name.text;
    if (stmt.isTypeOnly || el.isTypeOnly) {
      if (rawSpec !== undefined) {
        bridges.push(formatImportTypeBridge(ctx.tsPath, rawSpec, orig, exported, ctx.mapping, ctx.batchIndex));
      } else if (orig !== exported) {
        bridges.push(`/** @typedef {${orig}} ${exported} */`);
      }
    } else {
      runtimeNamed.push(el.propertyName !== undefined ? `${orig} as ${exported}` : exported);
    }
  }
  const lines: string[] = [];
  if (runtimeNamed.length > 0) {
    lines.push(
      jsSpec !== undefined
        ? `export { ${runtimeNamed.join(', ')} } from ${JSON.stringify(jsSpec)};`
        : `export { ${runtimeNamed.join(', ')} };`,
    );
  }
  lines.push(...bridges);
  return lines.join('\n');
}

export function lowerMethodLikeMember(m: ts.MethodDeclaration, ctx: LowerContext, lowerNode: LowerNodeFn): string {
  if (m.body === undefined) return '';
  const hasExplicitSig =
    (m.typeParameters !== undefined && m.typeParameters.length > 0) ||
    m.type !== undefined ||
    m.parameters.some(p => p.type !== undefined);
  const doc = hasExplicitSig ? formatFunctionLikeJsDoc(m, ctx, true) : null;
  const mMods = getModifiersText(m, ctx.sf);
  const star = m.asteriskToken !== undefined ? '*' : '';
  const decl = `${mMods}${star}${m.name.getText(ctx.sf)}${lowerParamList(m.parameters, ctx, lowerNode)} ${lowerNode(m.body, ctx)}`;
  return doc !== null ? `${doc}\n${decl}` : decl;
}

export function lowerAccessorMember(
  m: ts.GetAccessorDeclaration | ts.SetAccessorDeclaration,
  ctx: LowerContext,
  lowerNode: LowerNodeFn,
): string {
  if (m.body === undefined) return '';
  const doc = formatFunctionLikeJsDoc(m, ctx);
  const kw = ts.isGetAccessorDeclaration(m) ? 'get' : 'set';
  const params = ts.isGetAccessorDeclaration(m) ? '()' : lowerParamList(m.parameters, ctx, lowerNode);
  const decl = `${getModifiersText(m, ctx.sf)}${kw} ${m.name.getText(ctx.sf)}${params} ${lowerNode(m.body, ctx)}`;
  return doc !== null ? `${doc}\n${decl}` : decl;
}

export function lowerFunctionDeclaration(stmt: ts.FunctionDeclaration, ctx: LowerContext, lowerNode: LowerNodeFn): string {
  if (stmt.body === undefined || hasDeclareModifier(stmt)) return '';
  const doc = formatFunctionLikeJsDoc(stmt, ctx);
  const mods = getModifiersText(stmt, ctx.sf);
  const star = stmt.asteriskToken !== undefined ? '*' : '';
  const name = stmt.name !== undefined ? ` ${stmt.name.text}` : '';
  const params = lowerParamList(stmt.parameters, ctx, lowerNode);
  const body = lowerNode(stmt.body, ctx);
  const decl = `${mods}function${star}${name}${params} ${body}`;
  return doc !== null ? `${doc}\n${decl}` : decl;
}

function indentLines(text: string, indent: string): string {
  return text.split('\n').map(l => `${indent}${l}`).join('\n');
}

export function lowerClassDeclaration(stmt: ts.ClassDeclaration, ctx: LowerContext, lowerNode: LowerNodeFn): string {
  if (hasDeclareModifier(stmt)) return '';
  const docLines = ['/**'];
  docLines.push(...formatJsDocTemplateLines(extractTypeParamSpecs(stmt.typeParameters, ctx.sf, ctx.tsPath, ctx.mapping)));
  let extendsText = '';
  if (stmt.heritageClauses !== undefined) {
    for (const hc of stmt.heritageClauses) {
      if (hc.token === ts.SyntaxKind.ExtendsKeyword && hc.types[0] !== undefined) {
        extendsText = ` extends ${lowerNode(hc.types[0].expression, ctx)}`;
      } else if (hc.token === ts.SyntaxKind.ImplementsKeyword) {
        for (const ht of hc.types) {
          docLines.push(` * @implements {${formatHeritageTypeRef(ht, ctx.sf, ctx.tsPath, ctx.mapping)}}`);
        }
      }
    }
  }
  docLines.push(' */');
  const mods = getModifiersText(stmt, ctx.sf);
  const name = stmt.name !== undefined ? ` ${stmt.name.text}` : '';
  const members: string[] = [];
  for (const m of stmt.members) {
    if (ts.isPropertyDeclaration(m)) {
      if (hasDeclareModifier(m)) continue;
      const mMods = getModifiersText(m, ctx.sf);
      const propName = m.name.getText(ctx.sf);
      const init = m.initializer !== undefined ? ` = ${lowerNode(m.initializer, ctx)}` : '';
      const doc = m.type !== undefined ? `  /** @type {${printTypeNodeForJsDoc(m.type, ctx.sf, ctx.tsPath, ctx.mapping)}} */\n` : '';
      members.push(`${doc}  ${mMods}${propName}${init};`);
    } else if (ts.isConstructorDeclaration(m) && m.body !== undefined) {
      const doc = formatFunctionLikeJsDoc(m, ctx);
      const prefix = doc !== null ? `${indentLines(doc, '  ')}\n` : '';
      members.push(`${prefix}  constructor${lowerParamList(m.parameters, ctx, lowerNode)} ${lowerNode(m.body, ctx)}`);
    } else if (ts.isMethodDeclaration(m) && m.body !== undefined) {
      const doc = formatFunctionLikeJsDoc(m, ctx);
      const prefix = doc !== null ? `${indentLines(doc, '  ')}\n` : '';
      const mMods = getModifiersText(m, ctx.sf);
      const star = m.asteriskToken !== undefined ? '*' : '';
      members.push(`${prefix}  ${mMods}${star}${m.name.getText(ctx.sf)}${lowerParamList(m.parameters, ctx, lowerNode)} ${lowerNode(m.body, ctx)}`);
    } else if (ts.isGetAccessorDeclaration(m) && m.body !== undefined) {
      const doc = formatFunctionLikeJsDoc(m, ctx);
      const prefix = doc !== null ? `${indentLines(doc, '  ')}\n` : '';
      members.push(`${prefix}  ${getModifiersText(m, ctx.sf)}get ${m.name.getText(ctx.sf)}() ${lowerNode(m.body, ctx)}`);
    } else if (ts.isSetAccessorDeclaration(m) && m.body !== undefined) {
      const doc = formatFunctionLikeJsDoc(m, ctx);
      const prefix = doc !== null ? `${indentLines(doc, '  ')}\n` : '';
      members.push(`${prefix}  ${getModifiersText(m, ctx.sf)}set ${m.name.getText(ctx.sf)}${lowerParamList(m.parameters, ctx, lowerNode)} ${lowerNode(m.body, ctx)}`);
    } else if (ts.isClassStaticBlockDeclaration(m)) {
      members.push(`  static ${lowerNode(m.body, ctx)}`);
    }
  }
  const body = members.length > 0 ? `{\n${members.join('\n')}\n}` : '{}';
  const header = docLines.length > 2 ? `${docLines.join('\n')}\n` : '';
  return `${header}${mods}class${name}${extendsText} ${body}`;
}

export function lowerVariableStatement(stmt: ts.VariableStatement, ctx: LowerContext, lowerNode: LowerNodeFn): string {
  if (hasDeclareModifier(stmt)) return '';
  const mods = getModifiersText(stmt, ctx.sf);
  const declList = stmt.declarationList;
  const kw = (declList.flags & ts.NodeFlags.Const) !== 0 ? 'const' : (declList.flags & ts.NodeFlags.Let) !== 0 ? 'let' : 'var';
  const decls = declList.declarations;

  if (decls.length === 1) {
    const d = decls[0]!;
    const nameText = d.name.getText(ctx.sf);
    if (d.type !== undefined) {
      const rawType = printTypeNodeForJsDoc(d.type, ctx.sf, ctx.tsPath, ctx.mapping);
      const isDefiniteUninit = d.initializer === undefined && kw === 'let' && d.exclamationToken !== undefined;
      if (d.initializer !== undefined && ts.isArrayLiteralExpression(d.initializer) && d.initializer.elements.length === 0) {
        return `${mods}${kw} ${nameText} = /** @type {${rawType}} */ ([]);`;
      }
      const init =
        d.initializer !== undefined
          ? ` = ${lowerNode(d.initializer, ctx)}`
          : isDefiniteUninit
            ? ' = /** @type {any} */ (undefined)'
            : '';
      return `/** @type {${rawType}} */\n${mods}${kw} ${nameText}${init};`;
    }
    if (
      d.initializer !== undefined &&
      (ts.isArrowFunction(d.initializer) || ts.isFunctionExpression(d.initializer)) &&
      hasAnyFunctionTypeSyntax(d.initializer)
    ) {
      const fnNode = d.initializer;
      const isSelfRecursive = ts.isIdentifier(d.name) && (() => {
        let selfRef = false;
        const scan = (n: ts.Node): void => {
          if (selfRef) return;
          if (ts.isIdentifier(n) && n.text === d.name.getText(ctx.sf)) { selfRef = true; return; }
          ts.forEachChild(n, scan);
        };
        scan(fnNode.body);
        return selfRef;
      })();
      if (isSelfRecursive && kw === 'const' && ts.isBlock(fnNode.body)) {
        const retType = fnNode.type !== undefined ? printTypeNodeForJsDoc(fnNode.type, ctx.sf, ctx.tsPath, ctx.mapping) : undefined;
        const paramDocs = fnNode.parameters.map((p, idx) => {
          const pName = ts.isIdentifier(p.name) ? p.name.text : `arg${idx}`;
          const pType = p.type !== undefined ? printTypeNodeForJsDoc(p.type, ctx.sf, ctx.tsPath, ctx.mapping) : 'any';
          return ` * @param {${pType}} ${pName}`;
        });
        const paramNames = fnNode.parameters.map((p, idx) => {
          const pName = ts.isIdentifier(p.name) ? p.name.text : `arg${idx}`;
          return p.initializer !== undefined ? `${pName} = ${lowerNode(p.initializer, ctx)}` : pName;
        });
        const asyncKw = fnNode.modifiers?.some(m => m.kind === ts.SyntaxKind.AsyncKeyword) ? 'async ' : '';
        const bodyText = lowerNode(fnNode.body, ctx);
        const docLines = ['/**', ...paramDocs, ...(retType !== undefined ? [` * @returns {${retType}}`] : []), ' */'];
        return `${docLines.join('\n')}\n${mods}${asyncKw}function ${nameText}(${paramNames.join(', ')}) ${bodyText}`;
      }
      const typeText = formatCallableTypeText(fnNode, ctx.sf, ctx.tsPath, ctx.mapping);
      const loweredFn = lowerCallableBody(fnNode, ctx, lowerNode);
      return `/** @type {${typeText}} */\n${mods}${kw} ${nameText} = ${loweredFn};`;
    }
    const init = d.initializer !== undefined ? ` = ${lowerNode(d.initializer, ctx)}` : '';
    return `${mods}${kw} ${nameText}${init};`;
  }

  const parts: string[] = [];
  for (const d of decls) {
    const nameText = d.name.getText(ctx.sf);
    if (d.initializer !== undefined) {
      const loweredInit = lowerNode(d.initializer, ctx);
      const init = d.type !== undefined ? `/** @type {${printTypeNodeForJsDoc(d.type, ctx.sf, ctx.tsPath, ctx.mapping)}} */ (${loweredInit})` : loweredInit;
      parts.push(`${nameText} = ${init}`);
    } else {
      parts.push(nameText);
    }
  }
  return `${mods}${kw} ${parts.join(', ')};`;
}
