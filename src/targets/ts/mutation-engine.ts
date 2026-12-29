/**
 * TypeScript AST mutation site extractor for Canon mutation testing.
 *
 * Extracts syntactically valid, single-site replacements across the six
 * `MutationOperatorKind` operators while skipping type positions, imports,
 * exports, enum/interface declarations, pure barrels, and `canon-allow` pragmas.
 */

import ts from 'typescript';
import { hasAnyCanonAllowPragmaAtLine } from '../../core/code-hygiene/code-pragmas.ts';
import { extractExecutableLineNumbers } from '../../core/coverage-format.ts';
import type { MutationOperatorKind, MutationSite } from '../../core/mutation-plan.ts';

const COMPARISON_MUTATIONS: Readonly<Partial<Record<ts.SyntaxKind, string>>> = {
  [ts.SyntaxKind.EqualsEqualsEqualsToken]: '!==',
  [ts.SyntaxKind.ExclamationEqualsEqualsToken]: '===',
  [ts.SyntaxKind.EqualsEqualsToken]: '!=',
  [ts.SyntaxKind.ExclamationEqualsToken]: '==',
  [ts.SyntaxKind.LessThanToken]: '<=',
  [ts.SyntaxKind.LessThanEqualsToken]: '<',
  [ts.SyntaxKind.GreaterThanToken]: '>=',
  [ts.SyntaxKind.GreaterThanEqualsToken]: '>',
};

const BOOLEAN_BINARY_MUTATIONS: Readonly<Partial<Record<ts.SyntaxKind, string>>> = {
  [ts.SyntaxKind.AmpersandAmpersandToken]: '||',
  [ts.SyntaxKind.BarBarToken]: '&&',
};

// Space-padded so `a+-1`, `a-+1`, and `a-++b` never paste tokens into `--`, `++`, or `+++`.
const ARITHMETIC_MUTATIONS: Readonly<Partial<Record<ts.SyntaxKind, string>>> = {
  [ts.SyntaxKind.PlusToken]: ' - ',
  [ts.SyntaxKind.MinusToken]: ' + ',
  [ts.SyntaxKind.AsteriskToken]: ' / ',
  [ts.SyntaxKind.SlashToken]: ' * ',
};

const REDUNDANT_NEGATION_BIN_OPS = new Set<ts.SyntaxKind>([
  ts.SyntaxKind.EqualsEqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsEqualsToken,
  ts.SyntaxKind.EqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsToken,
]);

function isStringLikeExpr(node: ts.Expression): boolean {
  const inner = ts.isParenthesizedExpression(node) ? node.expression : node;
  if (ts.isStringLiteral(inner) || ts.isNoSubstitutionTemplateLiteral(inner) || ts.isTemplateExpression(inner)) {
    return true;
  }
  if (ts.isBinaryExpression(inner) && inner.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    return isStringLikeExpr(inner.left) || isStringLikeExpr(inner.right);
  }
  return false;
}

function shouldSkipNegateCondition(cond: ts.Expression): boolean {
  const inner = ts.isParenthesizedExpression(cond) ? cond.expression : cond;
  if (inner.kind === ts.SyntaxKind.TrueKeyword || inner.kind === ts.SyntaxKind.FalseKeyword) return true;
  if (ts.isPrefixUnaryExpression(inner) && inner.operator === ts.SyntaxKind.ExclamationToken) return true;
  if (ts.isBinaryExpression(inner) && REDUNDANT_NEGATION_BIN_OPS.has(inner.operatorToken.kind)) return true;
  return false;
}

function isAsConstParent(node: ts.Node): boolean {
  const parent = node.parent;
  if (parent === undefined || !ts.isAsExpression(parent)) return false;
  return ts.isTypeReferenceNode(parent.type) && ts.isIdentifier(parent.type.typeName) && parent.type.typeName.text === 'const';
}

function isSkippedDeclarationOrTypeNode(node: ts.Node): boolean {
  if (ts.isTypeNode(node)) return true;
  return (
    ts.isImportDeclaration(node) ||
    ts.isExportDeclaration(node) ||
    ts.isInterfaceDeclaration(node) ||
    ts.isTypeAliasDeclaration(node) ||
    ts.isEnumDeclaration(node) ||
    ts.isDecorator(node) ||
    ts.isTypeParameterDeclaration(node) ||
    ts.isLiteralTypeNode(node)
  );
}

function isNonValueNumericParent(node: ts.NumericLiteral, rawText: string): boolean {
  if (rawText.endsWith('.')) return true; // Avoid `1..toString()` -> `0.toString()` SyntaxError.
  if (isAsConstParent(node)) return true;
  const parent = node.parent;
  if (parent === undefined) return false;
  if (ts.isCaseClause(parent) && parent.expression === node) return true;
  if (
    ts.isPrefixUnaryExpression(parent) &&
    parent.operator === ts.SyntaxKind.MinusToken &&
    parent.parent !== undefined &&
    ts.isCaseClause(parent.parent) &&
    parent.parent.expression === parent
  ) {
    return true;
  }
  if (ts.isEnumMember(parent)) return true;
  if (ts.isPropertyAssignment(parent) && parent.name === node) return true;
  if (ts.isMethodDeclaration(parent) && parent.name === node) return true;
  if (ts.isPropertyDeclaration(parent) && parent.name === node) return true;
  if (ts.isGetAccessorDeclaration(parent) && parent.name === node) return true;
  if (ts.isSetAccessorDeclaration(parent) && parent.name === node) return true;
  if (ts.isComputedPropertyName(parent)) return true;
  return false;
}

function parseNumericValue(text: string): number {
  const cleaned = text.replace(/_/g, '');
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : Number.NaN;
}

function scriptKindForFile(file: string): ts.ScriptKind {
  const lower = file.toLowerCase();
  if (lower.endsWith('.tsx')) return ts.ScriptKind.TSX;
  if (lower.endsWith('.jsx')) return ts.ScriptKind.JSX;
  if (lower.endsWith('.js') || lower.endsWith('.mjs') || lower.endsWith('.cjs')) return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}

/** Extracts syntactically valid single-site mutation candidates from a TypeScript/JavaScript source file. */
export function extractTsMutationSites(params: {
  readonly file: string;
  readonly area: string;
  readonly source: string;
}): readonly MutationSite[] {
  const { file, area, source } = params;
  if (extractExecutableLineNumbers(source).length === 0) return [];

  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, scriptKindForFile(file));
  const lines = source.split(/\r?\n/);
  const sites: MutationSite[] = [];
  const seenKeys = new Set<string>();

  const pushSite = (startOffset: number, endOffset: number, operator: MutationOperatorKind, mutatedText: string): void => {
    if (startOffset < 0 || endOffset <= startOffset || endOffset > source.length) return;
    const originalText = source.slice(startOffset, endOffset);
    if (originalText === mutatedText) return;
    const key = `${startOffset}:${endOffset}:${mutatedText}`;
    if (seenKeys.has(key)) return;
    const pos = sf.getLineAndCharacterOfPosition(startOffset);
    const line = pos.line + 1;
    const col = pos.character + 1;
    if (hasAnyCanonAllowPragmaAtLine(source, line)) return;
    seenKeys.add(key);
    const lineSnippet = (lines[pos.line] ?? '').trim().slice(0, 120);
    sites.push({
      id: `${area}:${file}:${line}:${col}:${operator}`,
      area,
      file,
      line,
      col,
      startOffset,
      endOffset,
      operator,
      originalText,
      mutatedText,
      lineSnippet,
    });
  };

  const visit = (node: ts.Node): void => {
    if (isSkippedDeclarationOrTypeNode(node)) return;

    if (ts.isIfStatement(node)) {
      const cond = node.expression;
      if (!shouldSkipNegateCondition(cond)) {
        const s = cond.getStart(sf);
        const e = cond.getEnd();
        pushSite(s, e, 'mut_negate_condition', `!(${source.slice(s, e)})`);
      }
    } else if (ts.isConditionalExpression(node)) {
      const cond = node.condition;
      if (!shouldSkipNegateCondition(cond)) {
        const s = cond.getStart(sf);
        const e = cond.getEnd();
        pushSite(s, e, 'mut_negate_condition', `!(${source.slice(s, e)})`);
      }
    } else if (ts.isBinaryExpression(node)) {
      const op = node.operatorToken;
      const opKind = op.kind;
      const opStart = op.getStart(sf);
      const opEnd = op.getEnd();
      const cmpRepl = COMPARISON_MUTATIONS[opKind];
      if (cmpRepl !== undefined) {
        pushSite(opStart, opEnd, 'mut_flip_comparison', cmpRepl);
      }
      const boolRepl = BOOLEAN_BINARY_MUTATIONS[opKind];
      if (boolRepl !== undefined) {
        pushSite(opStart, opEnd, 'mut_swap_boolean', boolRepl);
      }
      const arithRepl = ARITHMETIC_MUTATIONS[opKind];
      if (arithRepl !== undefined) {
        const skipConcat = opKind === ts.SyntaxKind.PlusToken && (isStringLikeExpr(node.left) || isStringLikeExpr(node.right));
        if (!skipConcat) {
          pushSite(opStart, opEnd, 'mut_swap_arithmetic', arithRepl);
        }
      }
    } else if (node.kind === ts.SyntaxKind.TrueKeyword || node.kind === ts.SyntaxKind.FalseKeyword) {
      if (!isAsConstParent(node)) {
        pushSite(node.getStart(sf), node.getEnd(), 'mut_swap_boolean', node.kind === ts.SyntaxKind.TrueKeyword ? 'false' : 'true');
      }
    } else if (ts.isPrefixUnaryExpression(node) && node.operator === ts.SyntaxKind.ExclamationToken) {
      const s = node.getStart(sf);
      const e = node.getEnd();
      const operand = node.operand;
      const inner = source.slice(operand.getStart(sf), operand.getEnd());
      pushSite(s, e, 'mut_swap_boolean', `(${inner})`);
    } else if (ts.isReturnStatement(node) && node.expression === undefined) {
      pushSite(node.getStart(sf), node.getEnd(), 'mut_drop_early_return', 'void 0;');
    } else if (ts.isThrowStatement(node)) {
      pushSite(node.getStart(sf), node.getEnd(), 'mut_drop_early_return', 'void 0;');
    } else if (ts.isNumericLiteral(node)) {
      const s = node.getStart(sf);
      const e = node.getEnd();
      const rawText = source.slice(s, e);
      if (!isNonValueNumericParent(node, rawText)) {
        const val = parseNumericValue(node.text);
        if (!Number.isNaN(val) && val !== 0) {
          pushSite(s, e, 'mut_zero_numeric', '0');
        }
      }
    }

    ts.forEachChild(node, visit);
  };

  visit(sf);
  return sites;
}

/** Returns the count of TypeScript syntax/parse diagnostics for `source` (used by mutation safety checks). */
export function countTsSyntaxDiagnostics(source: string, file = 'check.ts'): number {
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, scriptKindForFile(file));
  const diags = (sf as unknown as { parseDiagnostics?: readonly ts.Diagnostic[] }).parseDiagnostics ?? [];
  return diags.length;
}
