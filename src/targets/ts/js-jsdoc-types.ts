/**
 * TypeScript AST -> JSDoc type printer, generic-type index, import/export
 * type-bridge builder, and `@typedef` emitter for `--target js` (`javascript`).
 *
 * Strictly lives inside `src/targets/ts/` (only folder allowed to import `typescript`).
 */

import { posix as pathPosix } from 'node:path';
import ts from 'typescript';
import { resolveJsdocTypedefForm } from '../canon_targets.rules.canon.ts';

export interface TypeParamSpec {
  readonly name: string;
  readonly constraint?: string;
  readonly defaultType?: string;
}

export interface JsPathMapping {
  readonly tsToJs: ReadonlyMap<string, string>;
  readonly suffixPairs: readonly (readonly [string, string])[];
  readonly defaultJsExt: '.js' | '.mjs' | '.cjs';
  readonly typeNamespaces?: ReadonlyMap<string, string>;
}

export type BatchGenericTypeIndex = ReadonlyMap<string, ReadonlyMap<string, readonly TypeParamSpec[]>>;

export function escapeJsDocComment(text: string): string {
  return text.replace(/\*\//g, '*\\/');
}

export function collapseTypeText(text: string): string {
  return escapeJsDocComment(text.replace(/\s+/g, ' ').trim());
}

/** Rewrites a relative `.ts`/`.mts`/`.cts`/`.tsx` import specifier to its mapped JS path. */
export function rewriteJsImportSpecifier(spec: string, fromTsPath: string, mapping: JsPathMapping): string {
  if (!spec.startsWith('./') && !spec.startsWith('../')) return spec;
  const fromDir = pathPosix.dirname(fromTsPath);
  const resolvedTs = pathPosix.normalize(pathPosix.join(fromDir, spec));
  const mappedJs = mapping.tsToJs.get(resolvedTs);
  if (mappedJs !== undefined) {
    let rel = pathPosix.relative(fromDir, mappedJs);
    if (!rel.startsWith('.')) rel = `./${rel}`;
    return rel;
  }
  for (const [tsSfx, jsSfx] of mapping.suffixPairs) {
    if (spec.endsWith(tsSfx)) {
      return spec.slice(0, -tsSfx.length) + jsSfx;
    }
  }
  if (/\.(?:ts|mts|cts|tsx)$/i.test(spec)) {
    return spec.replace(/\.(?:ts|mts|cts|tsx)$/i, mapping.defaultJsExt);
  }
  return spec;
}

/** Maps an emitted TypeScript path to its JavaScript output path using `mapping`. */
export function mapTsPathToJsPath(tsPath: string, mapping: JsPathMapping): string {
  const hit = mapping.tsToJs.get(tsPath);
  if (hit !== undefined) return hit;
  for (const [tsSfx, jsSfx] of mapping.suffixPairs) {
    if (tsPath.endsWith(tsSfx)) return tsPath.slice(0, -tsSfx.length) + jsSfx;
  }
  return tsPath.replace(/\.(?:ts|mts|cts|tsx)$/i, mapping.defaultJsExt);
}

/**
 * Prints any `ts.TypeNode` as a valid TypeScript-JSDoc type string, rewriting
 * `readonly T[]` -> `ReadonlyArray<T>`, `readonly [...]` -> `Readonly<[...]>`,
 * and relative `import('./x.ts')` specifiers to their JS paths.
 */
export function printTypeNodeForJsDoc(
  node: ts.TypeNode | undefined,
  sf: ts.SourceFile,
  fromTsPath: string,
  mapping: JsPathMapping,
): string {
  if (node === undefined) return 'unknown';
  const raw = printNodeInner(node, sf, fromTsPath, mapping);
  const collapsed = collapseTypeText(raw);
  return collapsed.length > 0 ? collapsed : 'unknown';
}

function resolveTypeNamespaceImport(
  node: ts.TypeReferenceNode,
  mapping: JsPathMapping,
): { readonly jsSpec: string; readonly parts: readonly string[] } | undefined {
  if (mapping.typeNamespaces === undefined || mapping.typeNamespaces.size === 0) return undefined;
  if (!ts.isQualifiedName(node.typeName)) return undefined;
  const parts: string[] = [];
  let cur: ts.EntityName = node.typeName;
  while (ts.isQualifiedName(cur)) {
    parts.push(cur.right.text);
    cur = cur.left;
  }
  const jsSpec = mapping.typeNamespaces.get(cur.text);
  if (jsSpec === undefined) return undefined;
  parts.reverse();
  return { jsSpec, parts };
}

function printNodeInner(node: ts.Node, sf: ts.SourceFile, fromTsPath: string, mapping: JsPathMapping): string {
  if (ts.isTypeReferenceNode(node)) {
    const ns = resolveTypeNamespaceImport(node, mapping);
    if (ns !== undefined) {
      const args =
        node.typeArguments !== undefined && node.typeArguments.length > 0
          ? `<${node.typeArguments.map(a => printNodeInner(a, sf, fromTsPath, mapping)).join(', ')}>`
          : '';
      return `import(${JSON.stringify(ns.jsSpec)}).${ns.parts.join('.')}${args}`;
    }
  }
  if (ts.isTypeOperatorNode(node) && node.operator === ts.SyntaxKind.ReadonlyKeyword) {
    if (ts.isArrayTypeNode(node.type)) {
      return `ReadonlyArray<${printNodeInner(node.type.elementType, sf, fromTsPath, mapping)}>`;
    }
    if (ts.isTupleTypeNode(node.type)) {
      return `Readonly<${printNodeInner(node.type, sf, fromTsPath, mapping)}>`;
    }
  }
  if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument) && ts.isStringLiteral(node.argument.literal)) {
    const jsSpec = rewriteJsImportSpecifier(node.argument.literal.text, fromTsPath, mapping);
    const qual = node.qualifier !== undefined ? `.${node.qualifier.getText(sf)}` : '';
    const args =
      node.typeArguments !== undefined && node.typeArguments.length > 0
        ? `<${node.typeArguments.map(a => printNodeInner(a, sf, fromTsPath, mapping)).join(', ')}>`
        : '';
    return `import(${JSON.stringify(jsSpec)})${qual}${args}`;
  }
  if (ts.isParenthesizedTypeNode(node)) {
    return `(${printNodeInner(node.type, sf, fromTsPath, mapping)})`;
  }
  // Span-slice replacement handles 100% of TS type grammar (unions, mapped, conditional, template literals, etc.)
  const start = node.getStart(sf, false);
  const end = node.getEnd();
  const edits: { s: number; e: number; text: string }[] = [];
  const collect = (child: ts.Node): void => {
    if (
      (ts.isTypeReferenceNode(child) && resolveTypeNamespaceImport(child, mapping) !== undefined) ||
      (ts.isTypeOperatorNode(child) &&
        child.operator === ts.SyntaxKind.ReadonlyKeyword &&
        (ts.isArrayTypeNode(child.type) || ts.isTupleTypeNode(child.type))) ||
      (ts.isImportTypeNode(child) && ts.isLiteralTypeNode(child.argument) && ts.isStringLiteral(child.argument.literal))
    ) {
      edits.push({
        s: child.getStart(sf, false),
        e: child.getEnd(),
        text: printNodeInner(child, sf, fromTsPath, mapping),
      });
      return;
    }
    ts.forEachChild(child, collect);
  };
  ts.forEachChild(node, collect);
  if (edits.length === 0) return sf.text.slice(start, end);
  edits.sort((a, b) => a.s - b.s);
  let out = '';
  let cursor = start;
  for (const ed of edits) {
    if (ed.s < cursor) continue;
    out += sf.text.slice(cursor, ed.s) + ed.text;
    cursor = ed.e;
  }
  out += sf.text.slice(cursor, end);
  return out;
}

export function extractTypeParamSpecs(
  typeParameters: ts.NodeArray<ts.TypeParameterDeclaration> | undefined,
  sf: ts.SourceFile,
  fromTsPath: string,
  mapping: JsPathMapping,
): readonly TypeParamSpec[] {
  if (typeParameters === undefined || typeParameters.length === 0) return [];
  return typeParameters.map(tp => ({
    name: tp.name.text,
    ...(tp.constraint !== undefined ? { constraint: printTypeNodeForJsDoc(tp.constraint, sf, fromTsPath, mapping) } : {}),
    ...(tp.default !== undefined ? { defaultType: printTypeNodeForJsDoc(tp.default, sf, fromTsPath, mapping) } : {}),
  }));
}

export function formatTypeParamList(specs: readonly TypeParamSpec[]): string {
  if (specs.length === 0) return '';
  return `<${specs
    .map(sp => {
      let s = sp.name;
      if (sp.constraint !== undefined) s += ` extends ${sp.constraint}`;
      if (sp.defaultType !== undefined) s += ` = ${sp.defaultType}`;
      return s;
    })
    .join(', ')}>`;
}

export function formatJsDocTemplateLines(specs: readonly TypeParamSpec[]): readonly string[] {
  return specs.map(sp => {
    const constraint = sp.constraint !== undefined ? `{${sp.constraint}} ` : '';
    const target = sp.defaultType !== undefined ? `[${sp.name}=${sp.defaultType}]` : sp.name;
    return ` * @template ${constraint}${target}`;
  });
}

function hasReadonlyModifier(member: ts.TypeElement): boolean {
  if (!ts.canHaveModifiers(member)) return false;
  return (ts.getModifiers(member) ?? []).some(m => m.kind === ts.SyntaxKind.ReadonlyKeyword);
}

/** Formats an `ExpressionWithTypeArguments` heritage reference (`Base<A, B>`). */
export function formatHeritageTypeRef(
  ht: ts.ExpressionWithTypeArguments,
  sf: ts.SourceFile,
  fromTsPath: string,
  mapping: JsPathMapping,
): string {
  const baseText = collapseTypeText(ht.expression.getText(sf));
  const argsText =
    ht.typeArguments !== undefined && ht.typeArguments.length > 0
      ? `<${ht.typeArguments.map(a => printTypeNodeForJsDoc(a, sf, fromTsPath, mapping)).join(', ')}>`
      : '';
  return `${baseText}${argsText}`;
}

/** Formats a `ts.InterfaceDeclaration` or `ts.TypeAliasDeclaration` as a JSDoc `@typedef`. */
export function formatTypedefBlock(
  node: ts.TypeAliasDeclaration | ts.InterfaceDeclaration,
  sf: ts.SourceFile,
  fromTsPath: string,
  mapping: JsPathMapping,
): string {
  const name = node.name.text;
  const tparams = extractTypeParamSpecs(node.typeParameters, sf, fromTsPath, mapping);
  const templateLines = formatJsDocTemplateLines(tparams);
  const isObjShape = ts.isInterfaceDeclaration(node) || ts.isTypeLiteralNode(node.type);
  const members = ts.isInterfaceDeclaration(node)
    ? node.members
    : ts.isTypeLiteralNode(node.type)
      ? node.type.members
      : undefined;
  const hasHeritage = ts.isInterfaceDeclaration(node) && (node.heritageClauses?.length ?? 0) > 0;
  const hasComplexMember =
    members !== undefined &&
    members.some(m => !ts.isPropertySignature(m) || !ts.isIdentifier(m.name) || hasReadonlyModifier(m));

  const form = resolveJsdocTypedefForm(isObjShape, hasHeritage, hasComplexMember);

  if (form === 'jsdoc_object_props' && members !== undefined) {
    const lines = ['/**', ...templateLines, ` * @typedef {object} ${name}`];
    for (const member of members) {
      if (ts.isPropertySignature(member) && ts.isIdentifier(member.name)) {
        const propName = member.name.text;
        const opt = member.questionToken !== undefined;
        const propType = printTypeNodeForJsDoc(member.type, sf, fromTsPath, mapping);
        lines.push(` * @property {${propType}} ${opt ? `[${propName}]` : propName}`);
      }
    }
    lines.push(' */');
    return lines.join('\n');
  }

  if (form === 'jsdoc_inline_type' && members !== undefined) {
    const parts: string[] = [];
    if (ts.isInterfaceDeclaration(node) && node.heritageClauses !== undefined) {
      for (const hc of node.heritageClauses) {
        if (hc.token === ts.SyntaxKind.ExtendsKeyword) {
          for (const ht of hc.types) {
            parts.push(formatHeritageTypeRef(ht, sf, fromTsPath, mapping));
          }
        }
      }
    }
    const memberTexts: string[] = [];
    for (const member of members) {
      const mStart = member.getStart(sf, false);
      const mEnd = member.getEnd();
      const rawMember = sf.text.slice(mStart, mEnd).replace(/;\s*$/, '').replace(/,\s*$/, '');
      const rewritten = ts.isPropertySignature(member)
        ? `${hasReadonlyModifier(member) ? 'readonly ' : ''}${member.name.getText(sf)}${member.questionToken ? '?' : ''}: ${printTypeNodeForJsDoc(member.type, sf, fromTsPath, mapping)}`
        : collapseTypeText(rewriteInlineTypeSpecifiers(rawMember, fromTsPath, mapping));
      memberTexts.push(rewritten);
    }
    parts.push(`{ ${memberTexts.join('; ')} }`);
    const typeText = parts.join(' & ');
    if (templateLines.length === 0) return `/** @typedef {${typeText}} ${name} */`;
    return ['/**', ...templateLines, ` * @typedef {${typeText}} ${name}`, ' */'].join('\n');
  }

  const aliasType = ts.isTypeAliasDeclaration(node)
    ? printTypeNodeForJsDoc(node.type, sf, fromTsPath, mapping)
    : 'unknown';
  if (templateLines.length === 0) return `/** @typedef {${aliasType}} ${name} */`;
  return ['/**', ...templateLines, ` * @typedef {${aliasType}} ${name}`, ' */'].join('\n');
}

function rewriteInlineTypeSpecifiers(raw: string, fromTsPath: string, mapping: JsPathMapping): string {
  return raw.replace(
    /import\(\s*(['"])([^'"]+)\1\s*\)/g,
    (_m, _q: string, spec: string) => `import(${JSON.stringify(rewriteJsImportSpecifier(spec, fromTsPath, mapping))})`,
  );
}

/** Builds the batch index of exported type/interface generic parameters across all TS files. */
export function buildBatchGenericTypeIndex(
  parsedFiles: readonly { readonly path: string; readonly sf: ts.SourceFile }[],
  mapping: JsPathMapping,
): BatchGenericTypeIndex {
  const index = new Map<string, Map<string, readonly TypeParamSpec[]>>();
  for (const { path, sf } of parsedFiles) {
    const typeMap = new Map<string, readonly TypeParamSpec[]>();
    for (const stmt of sf.statements) {
      if ((ts.isTypeAliasDeclaration(stmt) || ts.isInterfaceDeclaration(stmt)) && stmt.typeParameters !== undefined && stmt.typeParameters.length > 0) {
        typeMap.set(stmt.name.text, extractTypeParamSpecs(stmt.typeParameters, sf, path, mapping));
      }
    }
    index.set(path, typeMap);
  }
  // Propagate generic parameter lists across `export type { A as B } from './other.ts'` re-exports (single pass fixpoint).
  let changed = true;
  let guard = 0;
  while (changed && guard++ < 8) {
    changed = false;
    for (const { path, sf } of parsedFiles) {
      const fromDir = pathPosix.dirname(path);
      const localMap = index.get(path)!;
      for (const stmt of sf.statements) {
        if (
          ts.isExportDeclaration(stmt) &&
          stmt.moduleSpecifier !== undefined &&
          ts.isStringLiteral(stmt.moduleSpecifier) &&
          stmt.exportClause !== undefined &&
          ts.isNamedExports(stmt.exportClause)
        ) {
          const targetTs = pathPosix.normalize(pathPosix.join(fromDir, stmt.moduleSpecifier.text));
          const targetMap = index.get(targetTs);
          if (targetMap === undefined) continue;
          for (const el of stmt.exportClause.elements) {
            const orig = (el.propertyName ?? el.name).text;
            const exported = el.name.text;
            const tp = targetMap.get(orig);
            if (tp !== undefined && !localMap.has(exported)) {
              localMap.set(exported, tp);
              changed = true;
            }
          }
        }
      }
    }
  }
  return index;
}

/** Emits a `@typedef {import(...).Imported<...>} Local` bridge preserving generic parameters. */
export function formatImportTypeBridge(
  fromTsPath: string,
  rawSpec: string,
  importedName: string,
  localName: string,
  mapping: JsPathMapping,
  batchIndex: BatchGenericTypeIndex,
): string {
  const jsSpec = rewriteJsImportSpecifier(rawSpec, fromTsPath, mapping);
  const resolvedTarget =
    rawSpec.startsWith('./') || rawSpec.startsWith('../')
      ? pathPosix.normalize(pathPosix.join(pathPosix.dirname(fromTsPath), rawSpec))
      : undefined;
  const specs = resolvedTarget !== undefined ? batchIndex.get(resolvedTarget)?.get(importedName) : undefined;
  if (specs === undefined || specs.length === 0) {
    return `/** @typedef {import(${JSON.stringify(jsSpec)}).${importedName}} ${localName} */`;
  }
  const tArgs = `<${specs.map(s => s.name).join(', ')}>`;
  const builtinNames = new Set([
    'string', 'number', 'boolean', 'bigint', 'symbol', 'unknown', 'any', 'object', 'null', 'undefined', 'never', 'void',
    'Record', 'Array', 'ReadonlyArray', 'Readonly', 'Map', 'Set', 'ReadonlyMap', 'ReadonlySet', 'Promise',
    'Partial', 'Required', 'Pick', 'Omit', ...specs.map(s => s.name),
  ]);
  const isPortableTypeExpr = (expr: string | undefined): boolean => {
    if (expr === undefined || expr.length === 0) return false;
    const stripped = expr.replace(/'[^']*'|"[^"]*"/g, '');
    const idents = stripped.match(/[A-Za-z_$][A-Za-z0-9_$]*/g) ?? [];
    return idents.every(id => builtinNames.has(id));
  };
  const safeSpecs = specs.map(s => ({
    name: s.name,
    ...(isPortableTypeExpr(s.constraint) ? { constraint: s.constraint! } : {}),
    ...(isPortableTypeExpr(s.defaultType) ? { defaultType: s.defaultType! } : {}),
  }));
  const templateLines = formatJsDocTemplateLines(safeSpecs);
  return ['/**', ...templateLines, ` * @typedef {import(${JSON.stringify(jsSpec)}).${importedName}${tArgs}} ${localName}`, ' */'].join('\n');
}

/** Formats a JSDoc function signature type expression (`<T>(a: A) => R`) for arrow/function expressions. */
export function formatCallableTypeText(
  node: ts.ArrowFunction | ts.FunctionExpression,
  sf: ts.SourceFile,
  fromTsPath: string,
  mapping: JsPathMapping,
): string {
  const tparams = extractTypeParamSpecs(node.typeParameters, sf, fromTsPath, mapping);
  const tpText = formatTypeParamList(tparams);
  const params = node.parameters.map((p, idx) => {
    const rest = p.dotDotDotToken !== undefined ? '...' : '';
    const rawName = ts.isIdentifier(p.name) ? p.name.text : `arg${idx}`;
    const opt = p.questionToken !== undefined || (p.initializer !== undefined && p.dotDotDotToken === undefined) ? '?' : '';
    const pType = p.type !== undefined ? printTypeNodeForJsDoc(p.type, sf, fromTsPath, mapping) : inferDefaultLiteralType(p.initializer) ?? 'any';
    return `${rest}${rawName}${opt}: ${pType}`;
  });
  const ret = node.type !== undefined ? printTypeNodeForJsDoc(node.type, sf, fromTsPath, mapping) : 'any';
  return `${tpText}(${params.join(', ')}) => ${ret}`;
}

/** Infers a primitive JSDoc type from a default parameter initializer when unannotated. */
export function inferDefaultLiteralType(init: ts.Expression | undefined): string | null {
  if (init === undefined) return null;
  if (ts.isNumericLiteral(init)) return 'number';
  if (ts.isBigIntLiteral(init)) return 'bigint';
  if (ts.isStringLiteral(init) || ts.isNoSubstitutionTemplateLiteral(init)) return 'string';
  if (init.kind === ts.SyntaxKind.TrueKeyword || init.kind === ts.SyntaxKind.FalseKeyword) return 'boolean';
  if (
    ts.isPrefixUnaryExpression(init) &&
    (init.operator === ts.SyntaxKind.MinusToken || init.operator === ts.SyntaxKind.PlusToken)
  ) {
    if (ts.isNumericLiteral(init.operand)) return 'number';
    if (ts.isBigIntLiteral(init.operand)) return 'bigint';
  }
  return null;
}
