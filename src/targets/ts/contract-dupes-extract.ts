import ts from 'typescript';

export interface ExtractedLiteralType {
  readonly kind: 'alias' | 'enum';
  readonly name: string;
  readonly scopePrefix: string;
  readonly nameNode: ts.Node;
  readonly isExported: boolean;
  readonly members: readonly string[];
}

export interface ExtractedMemberArray {
  readonly name: string;
  readonly scopePrefix: string;
  readonly nameNode: ts.Node;
  readonly elements: readonly string[];
  readonly typedByContract: boolean;
}

export interface ExtractedFileCandidates {
  readonly types: readonly ExtractedLiteralType[];
  readonly arrays: readonly ExtractedMemberArray[];
}

function hasExportModifier(node: ts.Node): boolean {
  return (
    ts.canHaveModifiers(node) &&
    (ts.getModifiers(node)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) ?? false)
  );
}

function unwrapParenType(node: ts.TypeNode): ts.TypeNode {
  let cur = node;
  while (ts.isParenthesizedTypeNode(cur)) cur = cur.type;
  return cur;
}

function extractStringUnionMembers(typeNode: ts.TypeNode): readonly string[] | null {
  const cur = unwrapParenType(typeNode);
  if (!ts.isUnionTypeNode(cur)) return null;
  const members: string[] = [];
  for (const branch of cur.types) {
    const inner = unwrapParenType(branch);
    if (!ts.isLiteralTypeNode(inner)) return null;
    if (!ts.isStringLiteral(inner.literal) && !ts.isNoSubstitutionTemplateLiteral(inner.literal)) {
      return null;
    }
    members.push(inner.literal.text);
  }
  const distinct = Array.from(new Set(members));
  return distinct.length >= 2 ? distinct : null;
}

function extractStringEnumMembers(decl: ts.EnumDeclaration): readonly string[] | null {
  if (decl.members.length < 2) return null;
  const members: string[] = [];
  for (const m of decl.members) {
    if (m.initializer === undefined) return null;
    if (!ts.isStringLiteral(m.initializer) && !ts.isNoSubstitutionTemplateLiteral(m.initializer)) {
      return null;
    }
    members.push(m.initializer.text);
  }
  const distinct = Array.from(new Set(members));
  return distinct.length >= 2 ? distinct : null;
}

function typeNodeMentionsContract(
  nodes: readonly ts.TypeNode[],
  contractTypeNames: ReadonlySet<string>,
): boolean {
  let found = false;
  const visit = (n: ts.Node): void => {
    if (found) return;
    if (ts.isIdentifier(n) && n.text !== 'const' && contractTypeNames.has(n.text)) {
      found = true;
      return;
    }
    ts.forEachChild(n, visit);
  };
  for (const tn of nodes) {
    if (found) break;
    visit(tn);
  }
  return found;
}

function unwrapArrayInitializer(
  init: ts.Expression,
  collectedTypes: ts.TypeNode[],
): ts.ArrayLiteralExpression | null {
  let cur: ts.Expression = init;
  const unwrapStep = (): void => {
    while (
      ts.isParenthesizedExpression(cur) ||
      ts.isAsExpression(cur) ||
      ts.isSatisfiesExpression(cur) ||
      ts.isTypeAssertionExpression(cur) ||
      ts.isNonNullExpression(cur)
    ) {
      if (
        ts.isAsExpression(cur) ||
        ts.isSatisfiesExpression(cur) ||
        ts.isTypeAssertionExpression(cur)
      ) {
        collectedTypes.push(cur.type);
      }
      cur = cur.expression;
    }
  };
  unwrapStep();
  if (
    ts.isCallExpression(cur) &&
    ts.isPropertyAccessExpression(cur.expression) &&
    ts.isIdentifier(cur.expression.expression) &&
    cur.expression.expression.text === 'Object' &&
    cur.expression.name.text === 'freeze' &&
    cur.arguments.length === 1
  ) {
    if (cur.typeArguments !== undefined) collectedTypes.push(...cur.typeArguments);
    cur = cur.arguments[0]!;
    unwrapStep();
  }
  return ts.isArrayLiteralExpression(cur) ? cur : null;
}

function extractStringArrayElements(arr: ts.ArrayLiteralExpression): readonly string[] | null {
  if (arr.elements.length < 2) return null;
  const elements: string[] = [];
  for (const el of arr.elements) {
    if (!ts.isStringLiteral(el) && !ts.isNoSubstitutionTemplateLiteral(el)) {
      return null;
    }
    elements.push(el.text);
  }
  return elements;
}

function visitStatements(
  stmts: ts.NodeArray<ts.Statement>,
  contractTypeNames: ReadonlySet<string>,
  scopePrefix: string,
  types: ExtractedLiteralType[],
  arrays: ExtractedMemberArray[],
): void {
  for (const stmt of stmts) {
    if (ts.isTypeAliasDeclaration(stmt)) {
      if (stmt.typeParameters !== undefined && stmt.typeParameters.length > 0) continue;
      const members = extractStringUnionMembers(stmt.type);
      if (members === null) continue;
      types.push({
        kind: 'alias',
        name: stmt.name.text,
        scopePrefix,
        nameNode: stmt.name,
        isExported: hasExportModifier(stmt),
        members,
      });
    } else if (ts.isEnumDeclaration(stmt)) {
      const members = extractStringEnumMembers(stmt);
      if (members === null) continue;
      types.push({
        kind: 'enum',
        name: stmt.name.text,
        scopePrefix,
        nameNode: stmt.name,
        isExported: hasExportModifier(stmt),
        members,
      });
    } else if (ts.isVariableStatement(stmt)) {
      if ((stmt.declarationList.flags & ts.NodeFlags.Const) === 0) continue;
      for (const decl of stmt.declarationList.declarations) {
        if (!ts.isIdentifier(decl.name) || decl.initializer === undefined) continue;
        const typeNodes: ts.TypeNode[] = [];
        if (decl.type !== undefined) typeNodes.push(decl.type);
        const arr = unwrapArrayInitializer(decl.initializer, typeNodes);
        if (arr === null) continue;
        const elements = extractStringArrayElements(arr);
        if (elements === null) continue;
        arrays.push({
          name: decl.name.text,
          scopePrefix,
          nameNode: decl.name,
          elements,
          typedByContract: typeNodeMentionsContract(typeNodes, contractTypeNames),
        });
      }
    } else if (ts.isModuleDeclaration(stmt) && stmt.body !== undefined && ts.isModuleBlock(stmt.body)) {
      visitStatements(stmt.body.statements, contractTypeNames, `${scopePrefix}${stmt.name.text}.`, types, arrays);
    }
  }
}

/** Extracts top-level and module-level literal union types, string enums, and string member arrays. */
export function extractFileContractCandidates(
  sf: ts.SourceFile,
  contractTypeNames: ReadonlySet<string>,
): ExtractedFileCandidates {
  const types: ExtractedLiteralType[] = [];
  const arrays: ExtractedMemberArray[] = [];
  visitStatements(sf.statements, contractTypeNames, '', types, arrays);
  return { types, arrays };
}
