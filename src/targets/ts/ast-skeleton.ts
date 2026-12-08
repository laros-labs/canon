import ts from 'typescript';
import { compareCodePoints } from '../../core/tokens.ts';

export interface FunctionSkeleton {
  readonly file: string;
  readonly name: string;
  readonly line: number;
  readonly endLine: number;
  readonly lines: number;
  readonly paramCount: number;
  readonly nodeCount: number;
  readonly exactKey: string;
  readonly shingles: ReadonlyMap<string, number>;
}

export interface SimilarFunctionPair {
  readonly similarity: number;
  readonly a: FunctionSkeleton;
  readonly b: FunctionSkeleton;
}

export interface SimilaritySearchOptions {
  readonly minNodes?: number;
  readonly minSimilarity?: number;
  readonly minSizeRatio?: number;
}

const DEFAULT_MIN_NODES = 25;
const DEFAULT_MIN_SIMILARITY = 0.75;
const DEFAULT_MIN_SIZE_RATIO = 0.65;
const SHINGLE_WIDTH = 4;

function isNestedFunctionNode(node: ts.Node): boolean {
  return (
    ts.isFunctionDeclaration(node) ||
    ts.isArrowFunction(node) ||
    ts.isFunctionExpression(node) ||
    ts.isMethodDeclaration(node)
  );
}

function collectSkeletonTokens(body: ts.ConciseBody): readonly string[] {
  const tokens: string[] = [];
  const visit = (node: ts.Node): void => {
    tokens.push(ts.SyntaxKind[node.kind] ?? String(node.kind));
    ts.forEachChild(node, (child) => {
      if (ts.isTypeNode(child)) return;
      if (child !== body && isNestedFunctionNode(child)) {
        tokens.push('FN_CHILD');
        return;
      }
      visit(child);
    });
  };
  visit(body);
  return tokens;
}

function buildShingles(tokens: readonly string[], width = SHINGLE_WIDTH): ReadonlyMap<string, number> {
  const counts = new Map<string, number>();
  for (let i = 0; i <= tokens.length - width; i++) {
    const gram = tokens.slice(i, i + width).join('>');
    counts.set(gram, (counts.get(gram) ?? 0) + 1);
  }
  return counts;
}

export function multisetJaccard(a: ReadonlyMap<string, number>, b: ReadonlyMap<string, number>): number {
  let intersection = 0;
  let union = 0;
  for (const [gram, countA] of a) {
    const countB = b.get(gram) ?? 0;
    intersection += Math.min(countA, countB);
    union += Math.max(countA, countB);
  }
  for (const [gram, countB] of b) {
    if (!a.has(gram)) union += countB;
  }
  return union === 0 ? 0 : intersection / union;
}

function extractNamedFunctionTarget(
  node: ts.Node,
  sf: ts.SourceFile,
): { readonly name: string; readonly paramCount: number; readonly body: ts.ConciseBody } | null {
  if ((ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node)) && node.body !== undefined && node.name !== undefined) {
    return {
      name: node.name.getText(sf),
      paramCount: node.parameters.length,
      body: node.body,
    };
  }
  if (
    ts.isVariableDeclaration(node) &&
    ts.isIdentifier(node.name) &&
    node.initializer !== undefined &&
    (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer))
  ) {
    return {
      name: node.name.text,
      paramCount: node.initializer.parameters.length,
      body: node.initializer.body,
    };
  }
  return null;
}

/**
 * Extracts identifier-erased AST syntax-kind skeletons for all named functions,
 * methods, and arrow/function bindings in a TypeScript source file.
 */
export function extractFunctionSkeletons(
  filePath: string,
  content: string,
  minNodes = DEFAULT_MIN_NODES,
): readonly FunctionSkeleton[] {
  const sf = ts.createSourceFile(filePath, content, ts.ScriptTarget.Latest, true);
  const skeletons: FunctionSkeleton[] = [];

  const walk = (node: ts.Node): void => {
    const target = extractNamedFunctionTarget(node, sf);
    if (target !== null) {
      const tokens = collectSkeletonTokens(target.body);
      if (tokens.length >= minNodes) {
        const line = ts.getLineAndCharacterOfPosition(sf, node.getStart(sf, false)).line + 1;
        const endLine = ts.getLineAndCharacterOfPosition(sf, node.getEnd()).line + 1;
        skeletons.push({
          file: filePath,
          name: target.name,
          line,
          endLine,
          lines: endLine - line + 1,
          paramCount: target.paramCount,
          nodeCount: tokens.length,
          exactKey: tokens.join(','),
          shingles: buildShingles(tokens),
        });
      }
    }
    ts.forEachChild(node, walk);
  };

  walk(sf);
  return skeletons;
}

/**
 * Finds disjoint function pairs whose identifier-erased AST skeletons meet the
 * configured size-ratio and similarity thresholds.
 */
export function findSimilarFunctionPairs(
  skeletons: readonly FunctionSkeleton[],
  options: SimilaritySearchOptions = {},
): readonly SimilarFunctionPair[] {
  const minNodes = options.minNodes ?? DEFAULT_MIN_NODES;
  const minSimilarity = options.minSimilarity ?? DEFAULT_MIN_SIMILARITY;
  const minSizeRatio = options.minSizeRatio ?? DEFAULT_MIN_SIZE_RATIO;
  const filtered = skeletons.filter((s) => s.nodeCount >= minNodes);
  const pairs: SimilarFunctionPair[] = [];

  for (let i = 0; i < filtered.length; i++) {
    const a = filtered[i]!;
    for (let j = i + 1; j < filtered.length; j++) {
      const b = filtered[j]!;
      if (a.file === b.file && !(a.endLine < b.line || b.endLine < a.line)) continue;
      const ratio = Math.min(a.nodeCount, b.nodeCount) / Math.max(a.nodeCount, b.nodeCount);
      if (ratio < minSizeRatio) continue;
      const similarity = a.exactKey === b.exactKey ? 1 : multisetJaccard(a.shingles, b.shingles);
      if (similarity >= minSimilarity) {
        pairs.push({ similarity, a, b });
      }
    }
  }

  return pairs.sort(
    (x, y) =>
      y.similarity - x.similarity ||
      y.a.nodeCount + y.b.nodeCount - (x.a.nodeCount + x.b.nodeCount) ||
      compareCodePoints(x.a.file, y.a.file) ||
      x.a.line - y.a.line,
  );
}
