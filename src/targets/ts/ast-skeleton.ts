import ts from 'typescript';
import { buildTokenShingles, groupExactClones, isCloneEntryAllowed, multisetJaccard } from '../../core/clone-groups.ts';
import { compareCodePoints } from '../../core/tokens.ts';

export { multisetJaccard };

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

export interface ExactCloneGroup {
  readonly exactKey: string;
  readonly members: readonly FunctionSkeleton[];
}

export interface SimilaritySearchOptions {
  readonly minNodes?: number;
  readonly minSimilarity?: number;
  readonly minSizeRatio?: number;
  readonly allowlist?: ReadonlySet<string> | readonly string[];
}

const DEFAULT_MIN_NODES = 25;
const DEFAULT_MIN_SIMILARITY = 0.75;
const DEFAULT_MIN_SIZE_RATIO = 0.65;
export const SHINGLE_WIDTH = 4;

export function isNestedFunctionNode(node: ts.Node): boolean {
  return ts.isFunctionDeclaration(node) || ts.isArrowFunction(node) || ts.isFunctionExpression(node) || ts.isMethodDeclaration(node);
}

function unwrapParens(node: ts.Node): ts.Node {
  let cur = node;
  while (ts.isParenthesizedExpression(cur)) cur = cur.expression;
  return cur;
}

function isSimpleLiteral(node: ts.Node): string | null {
  const u = unwrapParens(node);
  if (ts.isStringLiteral(u) || ts.isNoSubstitutionTemplateLiteral(u)) return `STR:${JSON.stringify(u.text)}`;
  if (ts.isNumericLiteral(u)) return `NUM:${u.text}`;
  if (u.kind === ts.SyntaxKind.TrueKeyword) return 'BOOL:true';
  if (u.kind === ts.SyntaxKind.FalseKeyword) return 'BOOL:false';
  if (u.kind === ts.SyntaxKind.NullKeyword) return 'NULL';
  return null;
}

function isArrayOrSetIncludes(node: ts.Node): { readonly target: ts.Node; readonly items: readonly string[] } | null {
  const u = unwrapParens(node);
  if (!ts.isCallExpression(u) || u.arguments.length !== 1 || !ts.isPropertyAccessExpression(u.expression)) return null;
  const method = u.expression.name.text;
  const recv = unwrapParens(u.expression.expression);
  if (method === 'includes' && ts.isArrayLiteralExpression(recv)) {
    const items = recv.elements.map(isSimpleLiteral);
    if (items.length >= 1 && items.every((x): x is string => x !== null)) {
      return { target: u.arguments[0]!, items: [...items].sort() };
    }
  }
  if (method === 'has' && ts.isNewExpression(recv) && ts.isIdentifier(recv.expression) && recv.expression.text === 'Set') {
    const first = recv.arguments?.[0];
    if (first !== undefined && ts.isArrayLiteralExpression(first)) {
      const items = first.elements.map(isSimpleLiteral);
      if (items.length >= 1 && items.every((x): x is string => x !== null)) {
        return { target: u.arguments[0]!, items: [...items].sort() };
      }
    }
  }
  return null;
}

function collectFlatEqChain(
  node: ts.BinaryExpression,
  opKind: ts.SyntaxKind.BarBarToken | ts.SyntaxKind.AmpersandAmpersandToken,
  eqKind: ts.SyntaxKind.EqualsEqualsEqualsToken | ts.SyntaxKind.EqualsEqualsToken | ts.SyntaxKind.ExclamationEqualsEqualsToken | ts.SyntaxKind.ExclamationEqualsToken,
  sf: ts.SourceFile,
): { readonly target: ts.Node; readonly items: readonly string[]; readonly negated: boolean } | null {
  const parts: ts.Node[] = [];
  const collect = (n: ts.Node): void => {
    const u = unwrapParens(n);
    if (ts.isBinaryExpression(u) && u.operatorToken.kind === opKind) {
      collect(u.left);
      collect(u.right);
    } else {
      parts.push(u);
    }
  };
  collect(node);
  if (parts.length < 2) return null;
  let targetNode: ts.Node | undefined;
  let targetText = '';
  const items: string[] = [];
  for (const p of parts) {
    if (!ts.isBinaryExpression(p)) return null;
    const pk = p.operatorToken.kind;
    const okEq =
      eqKind === ts.SyntaxKind.EqualsEqualsEqualsToken
        ? pk === ts.SyntaxKind.EqualsEqualsEqualsToken || pk === ts.SyntaxKind.EqualsEqualsToken
        : pk === ts.SyntaxKind.ExclamationEqualsEqualsToken || pk === ts.SyntaxKind.ExclamationEqualsToken;
    if (!okEq) return null;
    const ll = isSimpleLiteral(p.left);
    const rl = isSimpleLiteral(p.right);
    let tgt: ts.Node;
    let lit: string;
    if (ll === null && rl !== null) {
      tgt = unwrapParens(p.left);
      lit = rl;
    } else if (rl === null && ll !== null) {
      tgt = unwrapParens(p.right);
      lit = ll;
    } else {
      return null;
    }
    const tTxt = tgt.getText(sf);
    if (targetNode === undefined) {
      targetNode = tgt;
      targetText = tTxt;
    } else if (tTxt !== targetText) {
      return null;
    }
    items.push(lit);
  }
  return targetNode !== undefined
    ? { target: targetNode, items: [...new Set(items)].sort(), negated: opKind === ts.SyntaxKind.AmpersandAmpersandToken }
    : null;
}

function asFilterLengthCmp(node: ts.Node): { readonly arr: ts.Node; readonly pred: ts.Node; readonly negated: boolean } | null {
  const u = unwrapParens(node);
  if (!ts.isBinaryExpression(u)) return null;
  const check = (lhs: ts.Node, op: ts.SyntaxKind, rhs: ts.Node): { readonly arr: ts.Node; readonly pred: ts.Node; readonly negated: boolean } | null => {
    const lu = unwrapParens(lhs);
    const ru = unwrapParens(rhs);
    if (!ts.isPropertyAccessExpression(lu) || lu.name.text !== 'length' || !ts.isNumericLiteral(ru)) return null;
    const call = unwrapParens(lu.expression);
    if (!ts.isCallExpression(call) || call.arguments.length !== 1 || !ts.isPropertyAccessExpression(call.expression)) return null;
    if (call.expression.name.text !== 'filter') return null;
    const n = ru.text;
    const arr = call.expression.expression;
    const pred = call.arguments[0]!;
    if ((op === ts.SyntaxKind.GreaterThanToken && n === '0') || (op === ts.SyntaxKind.GreaterThanEqualsToken && n === '1') || ((op === ts.SyntaxKind.ExclamationEqualsEqualsToken || op === ts.SyntaxKind.ExclamationEqualsToken) && n === '0')) {
      return { arr, pred, negated: false };
    }
    if ((op === ts.SyntaxKind.EqualsEqualsEqualsToken || op === ts.SyntaxKind.EqualsEqualsToken) && n === '0') {
      return { arr, pred, negated: true };
    }
    return null;
  };
  return check(u.left, u.operatorToken.kind, u.right);
}

function extractSingleReturn(stmt: ts.Statement): ts.Expression | null {
  if (ts.isReturnStatement(stmt) && stmt.expression !== undefined) return stmt.expression;
  if (ts.isBlock(stmt) && stmt.statements.length === 1) return extractSingleReturn(stmt.statements[0]!);
  return null;
}

export function collectSkeletonTokens(body: ts.Node, sf?: ts.SourceFile): readonly string[] {
  const tokens: string[] = [];
  const visitExpr = (node: ts.Node, negated = false): void => {
    const u = unwrapParens(node);
    if (ts.isPrefixUnaryExpression(u) && u.operator === ts.SyntaxKind.ExclamationToken) {
      visitExpr(unwrapParens(u.operand), !negated);
      return;
    }
    if (ts.isBinaryExpression(u)) {
      const op = u.operatorToken.kind;
      // Redundant bool comparisons: x === true -> x, x === false -> !x
      if (op === ts.SyntaxKind.EqualsEqualsEqualsToken || op === ts.SyntaxKind.EqualsEqualsToken || op === ts.SyntaxKind.ExclamationEqualsEqualsToken || op === ts.SyntaxKind.ExclamationEqualsToken) {
        const isNeq = op === ts.SyntaxKind.ExclamationEqualsEqualsToken || op === ts.SyntaxKind.ExclamationEqualsToken;
        const ll = unwrapParens(u.left);
        const rl = unwrapParens(u.right);
        if (rl.kind === ts.SyntaxKind.TrueKeyword) { visitExpr(ll, isNeq ? !negated : negated); return; }
        if (ll.kind === ts.SyntaxKind.TrueKeyword) { visitExpr(rl, isNeq ? !negated : negated); return; }
        if (rl.kind === ts.SyntaxKind.FalseKeyword) { visitExpr(ll, isNeq ? negated : !negated); return; }
        if (ll.kind === ts.SyntaxKind.FalseKeyword) { visitExpr(rl, isNeq ? negated : !negated); return; }
      }
      // .filter(p).length > 0 === .some(p)
      const fl = asFilterLengthCmp(u);
      if (fl !== null) {
        const effNeg = negated ? !fl.negated : fl.negated;
        if (effNeg) tokens.push('NOT');
        tokens.push('SOME');
        visitExpr(fl.arr);
        visitExpr(fl.pred);
        return;
      }
      // x === 'a' || x === 'b' === ['a', 'b'].includes(x)
      if (sf !== undefined) {
        const chain =
          op === ts.SyntaxKind.BarBarToken
            ? collectFlatEqChain(u, op, ts.SyntaxKind.EqualsEqualsEqualsToken, sf)
            : op === ts.SyntaxKind.AmpersandAmpersandToken
              ? collectFlatEqChain(u, op, ts.SyntaxKind.ExclamationEqualsEqualsToken, sf)
              : null;
        if (chain !== null) {
          const effNeg = negated ? !chain.negated : chain.negated;
          if (effNeg) tokens.push('NOT');
          tokens.push('IN_LIST');
          visitExpr(chain.target);
          tokens.push('LIST', ...chain.items);
          return;
        }
      }
      if (op === ts.SyntaxKind.AmpersandAmpersandToken || op === ts.SyntaxKind.BarBarToken) {
        const flipped = negated ? (op === ts.SyntaxKind.AmpersandAmpersandToken ? 'OR' : 'AND') : (op === ts.SyntaxKind.AmpersandAmpersandToken ? 'AND' : 'OR');
        tokens.push(flipped);
        visitExpr(u.left, negated);
        visitExpr(u.right, negated);
        return;
      }
    }
    const inc = isArrayOrSetIncludes(u);
    if (inc !== null) {
      if (negated) tokens.push('NOT');
      tokens.push('IN_LIST');
      visitExpr(inc.target);
      tokens.push('LIST', ...inc.items);
      return;
    }
    if (ts.isCallExpression(u) && u.arguments.length === 1 && ts.isPropertyAccessExpression(u.expression) && u.expression.name.text === 'some') {
      if (negated) tokens.push('NOT');
      tokens.push('SOME');
      visitExpr(u.expression.expression);
      visitExpr(u.arguments[0]!);
      return;
    }
    if (negated) tokens.push('NOT');
    if (ts.isReturnStatement(u) && u.expression !== undefined && ts.isConditionalExpression(unwrapParens(u.expression))) {
      visitExpr(u.expression);
      return;
    }
    if (ts.isConditionalExpression(u)) {
      tokens.push('COND');
      visitExpr(u.condition);
      visitExpr(u.whenTrue);
      visitExpr(u.whenFalse);
      return;
    }
    if (ts.isBlock(u)) {
      const stmts = u.statements;
      for (let i = 0; i < stmts.length; i++) {
        const st = stmts[i]!;
        if (ts.isIfStatement(st) && (st.elseStatement !== undefined || stmts.length === 2)) {
          const tRet = extractSingleReturn(st.thenStatement);
          const eRet = st.elseStatement !== undefined ? extractSingleReturn(st.elseStatement) : i + 1 < stmts.length ? extractSingleReturn(stmts[i + 1]!) : null;
          if (tRet !== null && eRet !== null && (st.elseStatement !== undefined || i + 1 < stmts.length)) {
            const condU = unwrapParens(st.expression);
            const tLit = unwrapParens(tRet);
            if (
              ts.isPrefixUnaryExpression(condU) &&
              condU.operator === ts.SyntaxKind.ExclamationToken &&
              (tLit.kind === ts.SyntaxKind.FalseKeyword || tLit.kind === ts.SyntaxKind.TrueKeyword)
            ) {
              tokens.push('COND');
              visitExpr(condU.operand);
              visitExpr(eRet);
              visitExpr(tRet);
            } else {
              tokens.push('COND');
              visitExpr(st.expression);
              visitExpr(tRet);
              visitExpr(eRet);
            }
            if (st.elseStatement === undefined) i++;
            continue;
          }
        }
        visitExpr(st);
      }
      return;
    }
    tokens.push(ts.SyntaxKind[u.kind] ?? String(u.kind));
    ts.forEachChild(u, child => {
      if (ts.isTypeNode(child)) return;
      if (child !== body && isNestedFunctionNode(child)) {
        tokens.push('FN_CHILD');
        return;
      }
      visitExpr(child);
    });
  };
  visitExpr(body);
  return tokens;
}

export function extractNamedFunctionTarget(
  node: ts.Node,
  sf: ts.SourceFile,
): { readonly name: string; readonly paramCount: number; readonly body: ts.ConciseBody } | null {
  if ((ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node)) && node.body !== undefined && node.name !== undefined) {
    return { name: node.name.getText(sf), paramCount: node.parameters.length, body: node.body };
  }
  if (
    ts.isVariableDeclaration(node) &&
    ts.isIdentifier(node.name) &&
    node.initializer !== undefined &&
    (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer))
  ) {
    return { name: node.name.text, paramCount: node.initializer.parameters.length, body: node.initializer.body };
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
  preParsedSf?: ts.SourceFile,
): readonly FunctionSkeleton[] {
  const sf = preParsedSf ?? ts.createSourceFile(filePath, content, ts.ScriptTarget.Latest, true);
  const skeletons: FunctionSkeleton[] = [];

  const walk = (node: ts.Node): void => {
    const target = extractNamedFunctionTarget(node, sf);
    if (target !== null) {
      const tokens = collectSkeletonTokens(target.body, sf);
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
          shingles: buildTokenShingles(tokens, SHINGLE_WIDTH),
        });
      }
    }
    ts.forEachChild(node, walk);
  };

  walk(sf);
  return skeletons;
}

function toAllowSet(allowlist?: ReadonlySet<string> | readonly string[]): ReadonlySet<string> | undefined {
  if (allowlist === undefined) return undefined;
  return allowlist instanceof Set ? allowlist : new Set(allowlist);
}

/** Returns `true` when `(a, b)` matches any entry in `allowlist` (`"fnA|fnB"`, `"fileA::fnA|fileB::fnB"`, or single symbol). */
export function isClonePairAllowed(
  a: Pick<FunctionSkeleton, 'file' | 'name'>,
  b: Pick<FunctionSkeleton, 'file' | 'name'>,
  allowlist?: ReadonlySet<string> | readonly string[],
): boolean {
  return isCloneEntryAllowed(a, b, toAllowSet(allowlist));
}

function sameOrOverlapping(a: FunctionSkeleton, b: FunctionSkeleton): boolean {
  return a.file === b.file && !(a.endLine < b.line || b.endLine < a.line);
}

function sortSimilarPairs(pairs: SimilarFunctionPair[]): SimilarFunctionPair[] {
  return pairs.sort(
    (x, y) =>
      y.similarity - x.similarity ||
      y.a.nodeCount + y.b.nodeCount - (x.a.nodeCount + x.b.nodeCount) ||
      compareCodePoints(x.a.file, y.a.file) ||
      x.a.line - y.a.line,
  );
}

/**
 * Groups exact identifier-erased AST clones (`exactKey` buckets) in linear time,
 * filtering overlapping/allowlisted members per anchor so large clone families produce one group.
 */
export function findExactCloneGroups(
  skeletons: readonly FunctionSkeleton[],
  options: SimilaritySearchOptions = {},
): readonly ExactCloneGroup[] {
  return groupExactClones(skeletons, options.minNodes ?? DEFAULT_MIN_NODES, toAllowSet(options.allowlist));
}

/**
 * Finds disjoint function pairs whose identifier-erased AST skeletons meet the
 * configured size-ratio and similarity thresholds (linear anchor pairs per exact-clone bucket,
 * and size-bounded search for near-clones).
 */
export function findSimilarFunctionPairs(
  skeletons: readonly FunctionSkeleton[],
  options: SimilaritySearchOptions = {},
): readonly SimilarFunctionPair[] {
  const minNodes = options.minNodes ?? DEFAULT_MIN_NODES;
  const minSimilarity = options.minSimilarity ?? DEFAULT_MIN_SIMILARITY;
  const minSizeRatio = options.minSizeRatio ?? DEFAULT_MIN_SIZE_RATIO;
  const allowSet = toAllowSet(options.allowlist);
  const filtered = skeletons.filter(s => s.nodeCount >= minNodes);
  const pairs: SimilarFunctionPair[] = [];

  if (minSimilarity >= 1.0) {
    for (const group of findExactCloneGroups(skeletons, options)) {
      const anchor = group.members[0]!;
      for (let i = 1; i < group.members.length; i++) {
        pairs.push({ similarity: 1, a: anchor, b: group.members[i]! });
      }
    }
    return sortSimilarPairs(pairs);
  }

  const sorted = [...filtered].sort((x, y) => x.nodeCount - y.nodeCount);
  const effRatio = Math.max(minSizeRatio, minSimilarity);
  for (let i = 0; i < sorted.length; i++) {
    const a = sorted[i]!;
    for (let j = i + 1; j < sorted.length; j++) {
      const b = sorted[j]!;
      const ratio = a.nodeCount / b.nodeCount;
      if (ratio < effRatio) break;
      if (sameOrOverlapping(a, b) || isClonePairAllowed(a, b, allowSet)) continue;
      const similarity = a.exactKey === b.exactKey ? 1 : multisetJaccard(a.shingles, b.shingles);
      if (similarity >= minSimilarity) {
        pairs.push({ similarity, a, b });
      }
    }
  }

  return sortSimilarPairs(pairs);
}

/**
 * Matches changed-function `queries` against a full workspace `corpus` using `exactKey`
 * buckets or `nodeCount`-sorted binary-search bounds (avoiding full `O(N^2)` corpus scans).
 */
export function findSimilarFunctionsAgainstCorpus(
  queries: readonly FunctionSkeleton[],
  corpus: readonly FunctionSkeleton[],
  options: SimilaritySearchOptions = {},
): readonly SimilarFunctionPair[] {
  const minNodes = options.minNodes ?? DEFAULT_MIN_NODES;
  const minSimilarity = options.minSimilarity ?? DEFAULT_MIN_SIMILARITY;
  const minSizeRatio = options.minSizeRatio ?? DEFAULT_MIN_SIZE_RATIO;
  const allowSet = toAllowSet(options.allowlist);
  const filteredQueries = queries.filter(s => s.nodeCount >= minNodes);
  const filteredCorpus = corpus.filter(s => s.nodeCount >= minNodes);
  if (filteredQueries.length === 0 || filteredCorpus.length === 0) return [];

  const pairs: SimilarFunctionPair[] = [];
  const seen = new Set<string>();
  const recordIfUnique = (a: FunctionSkeleton, b: FunctionSkeleton, similarity: number): void => {
    const idA = `${a.file}:${a.line}:${a.name}`;
    const idB = `${b.file}:${b.line}:${b.name}`;
    const pairKey = compareCodePoints(idA, idB) <= 0 ? `${idA}|${idB}` : `${idB}|${idA}`;
    if (seen.has(pairKey)) return;
    seen.add(pairKey);
    pairs.push({ similarity, a, b });
  };

  if (minSimilarity >= 1.0) {
    const buckets = new Map<string, FunctionSkeleton[]>();
    for (const c of filteredCorpus) {
      let arr = buckets.get(c.exactKey);
      if (arr === undefined) {
        arr = [];
        buckets.set(c.exactKey, arr);
      }
      arr.push(c);
    }
    for (const q of filteredQueries) {
      for (const c of buckets.get(q.exactKey) ?? []) {
        if (sameOrOverlapping(q, c) || isClonePairAllowed(q, c, allowSet)) continue;
        recordIfUnique(q, c, 1);
      }
    }
    return sortSimilarPairs(pairs);
  }

  const sortedCorpus = [...filteredCorpus].sort((x, y) => x.nodeCount - y.nodeCount);
  const effRatio = Math.max(minSizeRatio, minSimilarity);
  for (const q of filteredQueries) {
    const minC = Math.floor(q.nodeCount * effRatio);
    let lo = 0;
    let hi = sortedCorpus.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (sortedCorpus[mid]!.nodeCount < minC) lo = mid + 1;
      else hi = mid;
    }
    for (let j = lo; j < sortedCorpus.length; j++) {
      const c = sortedCorpus[j]!;
      const ratio = Math.min(q.nodeCount, c.nodeCount) / Math.max(q.nodeCount, c.nodeCount);
      if (c.nodeCount > q.nodeCount && ratio < effRatio) break;
      if (ratio < minSizeRatio) continue;
      if (sameOrOverlapping(q, c) || isClonePairAllowed(q, c, allowSet)) continue;
      const similarity = q.exactKey === c.exactKey ? 1 : multisetJaccard(q.shingles, c.shingles);
      if (similarity >= minSimilarity) {
        recordIfUnique(q, c, similarity);
      }
    }
  }

  return sortSimilarPairs(pairs);
}
