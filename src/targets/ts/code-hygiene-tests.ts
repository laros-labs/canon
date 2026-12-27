/**
 * Pillar 6 (`W537`): TypeScript test hygiene detector.
 *
 * Flags vacuous/trivial tests, tests mocking the SUT, constant recitations of
 * exhaustively bound Canon rules, and unrolled test clone groups (`>= 3`).
 */

import { posix as pathPosix } from 'node:path';
import ts from 'typescript';
import type { CodeTestBlock } from '../../core/code-hygiene/code-ast.ts';
import { analyzeCodeTestBlocks, isStrongRecitationLawBody } from '../../core/code-hygiene/code-twins-and-tests.ts';
import { effectiveCodeHygieneMode, isCodeHygieneAllowlisted } from '../../core/config-hygiene.ts';
import { makeDiagnostic, makeSpan, type Diagnostic } from '../../core/diagnostics.ts';
import { attachCodeHygieneRatchetKey } from '../../core/hygiene-ratchet.ts';
import { getOrLowerArea } from '../../core/ir/lower.ts';
import type { IrExpr } from '../../core/ir/types.ts';
import { matchesGlobPattern, toPosixPath } from '../../core/paths.ts';
import type { TargetAnalysisContext } from '../../core/target.ts';
import { isGeneratedHygieneExempt } from './hygiene-lock.ts';
import type { TsSourceCache } from './ts-source-cache.ts';

function resolveRelPosix(fromDir: string, rel: string): string {
  return toPosixPath(pathPosix.normalize(fromDir.length > 0 ? pathPosix.join(fromDir, rel) : rel));
}

const TRIVIAL_MATCHERS = new Set(['toBeDefined', 'toBeTruthy', 'toBeFalsy', 'notToThrow']);

function collectCalledNames(expr: IrExpr, areaName: string, out: Set<string>): void {
  switch (expr.kind) {
    case 'call':
      if (
        (expr.target.kind === 'binds_fn' || expr.target.kind === 'rule' || expr.target.kind === 'grid') &&
        expr.target.area === areaName
      ) {
        out.add(expr.target.name);
      }
      for (const a of expr.args) collectCalledNames(a, areaName, out);
      return;
    case 'builtin':
      for (const a of expr.args) collectCalledNames(a, areaName, out);
      return;
    case 'paren':
      collectCalledNames(expr.inner, areaName, out);
      return;
    case 'labeled':
      collectCalledNames(expr.expr, areaName, out);
      return;
    case 'unary':
      collectCalledNames(expr.operand, areaName, out);
      return;
    case 'binary':
      collectCalledNames(expr.left, areaName, out);
      collectCalledNames(expr.right, areaName, out);
      return;
    case 'if':
      collectCalledNames(expr.cond, areaName, out);
      collectCalledNames(expr.thenExpr, areaName, out);
      collectCalledNames(expr.elseExpr, areaName, out);
      return;
    case 'let':
      collectCalledNames(expr.value, areaName, out);
      collectCalledNames(expr.body, areaName, out);
      return;
    case 'match':
      collectCalledNames(expr.scrutinee, areaName, out);
      for (const arm of expr.arms) collectCalledNames(arm.expr, areaName, out);
      return;
    case 'quantified':
      collectCalledNames(expr.iter, areaName, out);
      collectCalledNames(expr.body, areaName, out);
      return;
    case 'list_lit':
    case 'set_lit':
    case 'tuple_lit':
      for (const el of expr.elements) collectCalledNames(el, areaName, out);
      return;
    case 'field':
    case 'tuple_proj':
      collectCalledNames(expr.target, areaName, out);
      return;
    case 'record_lit':
      for (const f of expr.fields) collectCalledNames(f.value, areaName, out);
      return;
    case 'record_update':
      collectCalledNames(expr.target, areaName, out);
      for (const f of expr.fields) collectCalledNames(f.value, areaName, out);
      return;
    default:
      return;
  }
}

function collectBoundExhaustiveFnNames(ctx: TargetAnalysisContext): ReadonlySet<string> {
  const boundByAreaCallable = new Map<string, string>();
  for (const area of ctx.program.areaOrder) {
    for (const clause of area.header.clauses) {
      if (clause.kind === 'binds_fn') {
        if (clause.forTarget !== undefined && clause.forTarget.name !== 'typescript' && clause.forTarget.name !== 'ts') continue;
        boundByAreaCallable.set(`${area.areaName}::${clause.name.name}`, clause.endpoint.exportName.name);
      }
    }
  }
  const exhaustive = new Set<string>();
  for (const area of ctx.program.areaOrder) {
    const irArea = getOrLowerArea(area, ctx.program);
    for (const law of irArea.laws) {
      if (law.mode !== 'pure' || law.where !== undefined) continue;
      if (!isStrongRecitationLawBody(law.body)) continue;
      const called = new Set<string>();
      collectCalledNames(law.body, area.areaName, called);
      for (const localName of called) {
        const expName = boundByAreaCallable.get(`${area.areaName}::${localName}`);
        if (expName !== undefined) exhaustive.add(expName);
      }
    }
  }
  return exhaustive;
}

function isSimpleLiteralArg(expr: ts.Expression): boolean {
  let u = expr;
  while (ts.isParenthesizedExpression(u) || ts.isAsExpression(u)) u = u.expression;
  if (
    ts.isStringLiteral(u) ||
    ts.isNoSubstitutionTemplateLiteral(u) ||
    ts.isNumericLiteral(u) ||
    u.kind === ts.SyntaxKind.TrueKeyword ||
    u.kind === ts.SyntaxKind.FalseKeyword ||
    u.kind === ts.SyntaxKind.NullKeyword
  ) {
    return true;
  }
  return ts.isPrefixUnaryExpression(u) && u.operator === ts.SyntaxKind.MinusToken && ts.isNumericLiteral(u.operand);
}

const EXPECT_CHAIN_MODS = new Set(['not', 'resolves', 'rejects', 'to', 'be', 'have', 'been']);

function parseExpectChain(call: ts.CallExpression): {
  readonly expectCall: ts.CallExpression;
  readonly matcher: string;
  readonly unwrapped: boolean;
} | null {
  if (!ts.isPropertyAccessExpression(call.expression)) return null;
  const matcher = call.expression.name.text;
  let cur: ts.Expression = call.expression.expression;
  let unwrapped = false;
  while (ts.isPropertyAccessExpression(cur)) {
    const prop = cur.name.text;
    if (!EXPECT_CHAIN_MODS.has(prop)) break;
    if (prop === 'not' || prop === 'resolves' || prop === 'rejects') unwrapped = true;
    cur = cur.expression;
  }
  if (!ts.isCallExpression(cur)) return null;
  const root = cur.expression;
  const isExpect =
    (ts.isIdentifier(root) && root.text === 'expect') ||
    (ts.isPropertyAccessExpression(root) &&
      ts.isIdentifier(root.expression) &&
      root.expression.text === 'expect' &&
      (root.name.text === 'soft' || root.name.text === 'poll'));
  return isExpect ? { expectCall: cur, matcher, unwrapped } : null;
}

function buildLiteralErasedSkeleton(body: ts.ConciseBody): { readonly key: string; readonly count: number } {
  const tokens: string[] = [];
  const walk = (n: ts.Node): void => {
    if (ts.isTypeNode(n)) return;
    if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) { tokens.push('STR'); return; }
    if (ts.isNumericLiteral(n)) { tokens.push('NUM'); return; }
    if (n.kind === ts.SyntaxKind.TrueKeyword || n.kind === ts.SyntaxKind.FalseKeyword) { tokens.push('BOOL'); return; }
    if (ts.isCallExpression(n)) {
      if (ts.isIdentifier(n.expression)) {
        tokens.push(`CALL:${n.expression.text}`);
        for (const a of n.arguments) walk(a);
        return;
      }
      if (ts.isPropertyAccessExpression(n.expression)) {
        tokens.push(`CALL:${n.expression.name.text}`);
        walk(n.expression.expression);
        for (const a of n.arguments) walk(a);
        return;
      }
    }
    if (ts.isIdentifier(n)) { tokens.push('ID'); return; }
    tokens.push(ts.SyntaxKind[n.kind] ?? String(n.kind));
    ts.forEachChild(n, walk);
  };
  walk(body);
  return { key: tokens.join(','), count: tokens.length };
}

function collectSutTargets(sf: ts.SourceFile, normPath: string, testPatterns: readonly string[]): {
  readonly sutModules: ReadonlySet<string>;
  readonly sutIdentifiers: ReadonlySet<string>;
} {
  const sutModules = new Set<string>();
  const sutIdentifiers = new Set<string>();
  const dir = normPath.includes('/') ? normPath.slice(0, normPath.lastIndexOf('/')) : '';
  for (const stmt of sf.statements) {
    if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier)) continue;
    const spec = stmt.moduleSpecifier.text;
    if (!spec.startsWith('./') && !spec.startsWith('../')) continue;
    const resolved = resolveRelPosix(dir, spec);
    if (testPatterns.some(pat => matchesGlobPattern(resolved, pat))) continue;
    sutModules.add(spec);
    sutModules.add(resolved);
    const clause = stmt.importClause;
    if (clause?.namedBindings && ts.isNamedImports(clause.namedBindings)) {
      for (const el of clause.namedBindings.elements) sutIdentifiers.add(el.name.text);
    } else if (clause?.name !== undefined) {
      sutIdentifiers.add(clause.name.text);
    }
  }
  return { sutModules, sutIdentifiers };
}

const MAX_RECITATION_STATEMENTS = 15;
const NON_PURE_TEST_CALL_RE = /(?:^|\.)(?:readFile|writeFile|mkdtemp|rmSync|mkdirSync|existsSync|readdir|spawn|exec|fetch|random|runCanon|runCli)/;

function collectLocalFnHelpers(sf: ts.SourceFile): Map<string, ts.ConciseBody> {
  const map = new Map<string, ts.ConciseBody>();
  const walk = (n: ts.Node): void => {
    if (ts.isFunctionDeclaration(n) && n.name !== undefined && n.body !== undefined) {
      map.set(n.name.text, n.body);
    } else if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer !== undefined) {
      if (ts.isArrowFunction(n.initializer) || ts.isFunctionExpression(n.initializer)) {
        map.set(n.name.text, n.initializer.body);
      }
    }
    ts.forEachChild(n, walk);
  };
  walk(sf);
  return map;
}

function resolveTestHelperImport(fromFile: string, spec: string, filesByPath: ReadonlyMap<string, string>): string | null {
  if (!spec.startsWith('./') && !spec.startsWith('../')) return null;
  const dir = fromFile.includes('/') ? fromFile.slice(0, fromFile.lastIndexOf('/')) : '';
  const base = resolveRelPosix(dir, spec);
  const cands = [
    base,
    base.replace(/\.[mc]?js$/, '.ts'),
    base.replace(/\.[mc]?js$/, '.tsx'),
    `${base}.ts`,
    `${base}.tsx`,
    `${base}/index.ts`,
  ];
  for (const c of cands) {
    if (filesByPath.has(c)) return c;
  }
  return null;
}

function isSmallLoopFreePureTest(fnArg: ts.ArrowFunction | ts.FunctionExpression, sf: ts.SourceFile): boolean {
  if (ts.canHaveModifiers(fnArg) && ts.getModifiers(fnArg)?.some(m => m.kind === ts.SyntaxKind.AsyncKeyword)) {
    return false;
  }
  if (ts.isBlock(fnArg.body) && fnArg.body.statements.length > MAX_RECITATION_STATEMENTS) {
    return false;
  }
  let pure = true;
  const walk = (n: ts.Node): void => {
    if (!pure) return;
    if (
      ts.isForStatement(n) ||
      ts.isForInStatement(n) ||
      ts.isForOfStatement(n) ||
      ts.isWhileStatement(n) ||
      ts.isDoStatement(n) ||
      ts.isAwaitExpression(n)
    ) {
      pure = false;
      return;
    }
    if (ts.isCallExpression(n)) {
      const text = n.expression.getText(sf);
      if (text.startsWith('fs.') || NON_PURE_TEST_CALL_RE.test(text)) {
        pure = false;
        return;
      }
    }
    ts.forEachChild(n, walk);
  };
  walk(fnArg.body);
  return pure;
}

/** Pillar 6 (`W537`): flags vacuous tests, SUT mocking, bound-rule recitations, and unrolled test clones. */
export function analyzeTsTestHygiene(
  ctx: TargetAnalysisContext,
  codegenDirs: readonly string[],
  lockMap: ReadonlyMap<string, string> | null,
  sourceCache: TsSourceCache,
  diags: Diagnostic[],
): void {
  const mode = effectiveCodeHygieneMode(ctx.config.hygiene, 'chk_test_hygiene', 'W537');
  if (mode === 'hygiene_off') return;
  const severity = mode === 'hygiene_error' ? 'error' : 'warning';
  const testPatterns = ctx.config.hygiene.test_patterns;
  const boundExhaustiveFns = collectBoundExhaustiveFnNames(ctx);
  const filesByPath = new Map(ctx.files.map(f => [toPosixPath(f.path), f.content]));
  const helpersCache = new Map<string, { readonly sf: ts.SourceFile; readonly helpers: Map<string, ts.ConciseBody> }>();
  const getFileHelpers = (normPath: string): { readonly sf: ts.SourceFile; readonly helpers: Map<string, ts.ConciseBody> } | null => {
    const cached = helpersCache.get(normPath);
    if (cached !== undefined) return cached;
    const content = filesByPath.get(normPath);
    if (content === undefined) return null;
    const sf = sourceCache.get(normPath, content);
    const entry = { sf, helpers: collectLocalFnHelpers(sf) };
    helpersCache.set(normPath, entry);
    return entry;
  };

  const collectImportedHelpersFor = (fromPath: string, fromSf: ts.SourceFile): Map<string, { readonly normPath: string; readonly exportName: string }> => {
    const map = new Map<string, { readonly normPath: string; readonly exportName: string }>();
    const dir = fromPath.includes('/') ? fromPath.slice(0, fromPath.lastIndexOf('/')) : '';
    for (const stmt of fromSf.statements) {
      if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier)) continue;
      const target = resolveTestHelperImport(fromPath, stmt.moduleSpecifier.text, filesByPath);
      if (target === null) continue;
      const targetDir = target.includes('/') ? target.slice(0, target.lastIndexOf('/')) : '';
      const isHelper =
        targetDir === dir ||
        testPatterns.some(pat => matchesGlobPattern(target, pat)) ||
        /(?:helper|helpers|assert|assertions|util|utils)\.[mc]?[jt]s$/i.test(target);
      const nb = stmt.importClause?.namedBindings;
      if (isHelper && nb && ts.isNamedImports(nb)) {
        for (const el of nb.elements) map.set(el.name.text, { normPath: target, exportName: (el.propertyName ?? el.name).text });
      }
    }
    return map;
  };
  const importedHelpersCache = new Map<string, Map<string, { readonly normPath: string; readonly exportName: string }>>();
  const getImportedHelpers = (p: string, s: ts.SourceFile) => {
    let m = importedHelpersCache.get(p);
    if (m === undefined) {
      m = collectImportedHelpersFor(p, s);
      importedHelpersCache.set(p, m);
    }
    return m;
  };
  const normModKey = (spec: string): string => spec.replace(/\.[mc]?[jt]s$/, '');
  const TEST_CALL_RE = /^(?:test|it)(?:\.(?:only|skip|concurrent))?$|^Deno\.test$/;

  for (const file of ctx.files) {
    if (!/\.(ts|tsx|mts|cts)$/.test(file.path)) continue;
    const normPath = toPosixPath(file.path);
    if (isGeneratedHygieneExempt(normPath, file.content, ctx.config, codegenDirs, lockMap)) continue;
    if (!testPatterns.some(pat => matchesGlobPattern(normPath, pat))) continue;

    const { sf, helpers: localHelpers } = getFileHelpers(normPath)!;
    const importAliasToOrig = new Map<string, string>();
    for (const stmt of sf.statements) {
      if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier)) continue;
      const nb = stmt.importClause?.namedBindings;
      if (nb && ts.isNamedImports(nb)) {
        for (const el of nb.elements) importAliasToOrig.set(el.name.text, (el.propertyName ?? el.name).text);
      }
    }
    const { sutModules, sutIdentifiers } = collectSutTargets(sf, normPath, testPatterns);
    const sutModuleKeys = new Set([...sutModules].map(normModKey));
    const fileHasSutMock = (() => {
      let mocked = false;
      const walkMock = (n: ts.Node): void => {
        if (mocked) return;
        if (ts.isCallExpression(n) && n.arguments.length >= 1) {
          const calleeText = n.expression.getText(sf);
          if (calleeText === 'mock.module' || calleeText === 'jest.mock' || calleeText === 'vi.mock') {
            const first = n.arguments[0]!;
            if (ts.isStringLiteral(first) && (sutModules.has(first.text) || sutModuleKeys.has(normModKey(first.text)))) {
              mocked = true;
              return;
            }
          }
        }
        ts.forEachChild(n, walkMock);
      };
      walkMock(sf);
      return mocked;
    })();

    const blocks: CodeTestBlock[] = [];
    const walkTests = (n: ts.Node): void => {
      if (ts.isCallExpression(n) && n.arguments.length >= 2) {
        const callee = n.expression.getText(sf);
        if (TEST_CALL_RE.test(callee)) {
          const nameArg = n.arguments[0]!;
          const fnArg = n.arguments[1]!;
          if ((ts.isStringLiteral(nameArg) || ts.isNoSubstitutionTemplateLiteral(nameArg)) && (ts.isArrowFunction(fnArg) || ts.isFunctionExpression(fnArg))) {
            let assertionCount = 0;
            let nonTrivialCount = 0;
            let testMocksSut = fileHasSutMock;
            const calledBoundFns = new Set<string>();
            let allBoundCallsConst = true;
            let hasAssertionConstRecitation = false;

            const visitedHelpers = new Set<string>();
            const inspect = (
              cur: ts.Node,
              curSf: ts.SourceFile,
              curPath: string,
              curHelpers: Map<string, ts.ConciseBody>,
              depth: number,
              isTopTestBody: boolean,
            ): void => {
              if (ts.isCallExpression(cur)) {
                const exprText = cur.expression.getText(curSf);
                if (isTopTestBody) {
                  if ((exprText === 'spyOn' || exprText === 'jest.spyOn' || exprText === 'vi.spyOn') && cur.arguments.length >= 1) {
                    if (ts.isIdentifier(cur.arguments[0]!) && sutIdentifiers.has(cur.arguments[0]!.text)) testMocksSut = true;
                  }
                  if (ts.isIdentifier(cur.expression)) {
                    const orig = importAliasToOrig.get(cur.expression.text) ?? cur.expression.text;
                    if (boundExhaustiveFns.has(orig)) {
                      calledBoundFns.add(orig);
                      if (!cur.arguments.every(isSimpleLiteralArg)) allBoundCallsConst = false;
                    }
                  }
                }
                const expChain = parseExpectChain(cur);
                if (expChain !== null) {
                  assertionCount++;
                  const arg0 = expChain.expectCall.arguments[0];
                  const rhs0 = cur.arguments[0];
                  const isEqMatcher = expChain.matcher === 'toBe' || expChain.matcher === 'toEqual' || expChain.matcher === 'toStrictEqual';
                  const isBoolLitNode = (nd: ts.Expression | undefined) =>
                    nd !== undefined && (nd.kind === ts.SyntaxKind.TrueKeyword || nd.kind === ts.SyntaxKind.FalseKeyword);
                  const isExpectBoolLit = isEqMatcher && isBoolLitNode(arg0) && (rhs0 === undefined || isBoolLitNode(rhs0));
                  if ((!expChain.unwrapped && TRIVIAL_MATCHERS.has(expChain.matcher)) || isExpectBoolLit) {
                    // Trivial assertion only (including expect(true).not.toBe(false))
                  } else {
                    nonTrivialCount++;
                  }
                  // Flag assertion-level constant recitations even inside larger E2E tests.
                  if (
                    isTopTestBody &&
                    !expChain.unwrapped &&
                    (expChain.matcher === 'toBe' || expChain.matcher === 'toEqual' || expChain.matcher === 'toStrictEqual') &&
                    arg0 !== undefined &&
                    ts.isCallExpression(arg0) &&
                    ts.isIdentifier(arg0.expression) &&
                    cur.arguments.length === 1 &&
                    isSimpleLiteralArg(cur.arguments[0]!)
                  ) {
                    const orig = importAliasToOrig.get(arg0.expression.text) ?? arg0.expression.text;
                    if (boundExhaustiveFns.has(orig) && arg0.arguments.every(isSimpleLiteralArg)) {
                      hasAssertionConstRecitation = true;
                    }
                  }
                } else if (exprText.startsWith('assert.') || exprText === 'assertEquals' || exprText === 'assertStrictEquals' || exprText === 'assert') {
                  assertionCount++;
                  nonTrivialCount++;
                } else if (depth < 2 && ts.isIdentifier(cur.expression)) {
                  const calleeName = cur.expression.text;
                  const localBody = curHelpers.get(calleeName);
                  if (localBody !== undefined) {
                    const key = `${curPath}::${calleeName}`;
                    if (!visitedHelpers.has(key)) {
                      visitedHelpers.add(key);
                      inspect(localBody, curSf, curPath, curHelpers, depth + 1, false);
                    }
                  } else {
                    const imp = getImportedHelpers(curPath, curSf).get(calleeName);
                    if (imp !== undefined) {
                      const key = `${imp.normPath}::${imp.exportName}`;
                      if (!visitedHelpers.has(key)) {
                        const targetEntry = getFileHelpers(imp.normPath);
                        const body = targetEntry?.helpers.get(imp.exportName);
                        if (targetEntry !== null && body !== undefined) {
                          visitedHelpers.add(key);
                          inspect(body, targetEntry.sf, imp.normPath, targetEntry.helpers, depth + 1, false);
                        }
                      }
                    }
                  }
                }
              }
              ts.forEachChild(cur, child => inspect(child, curSf, curPath, curHelpers, depth, isTopTestBody));
            };
            inspect(fnArg.body, sf, normPath, localHelpers, 0, true);
            const eligibleRecitation = isSmallLoopFreePureTest(fnArg, sf);
            const skel = buildLiteralErasedSkeleton(fnArg.body);
            const line = ts.getLineAndCharacterOfPosition(sf, n.getStart(sf, false)).line + 1;
            const endLine = ts.getLineAndCharacterOfPosition(sf, n.getEnd()).line + 1;
            blocks.push({
              file: normPath,
              name: nameArg.text,
              line,
              endLine,
              assertionCount,
              onlyTrivialAssertions: assertionCount > 0 && nonTrivialCount === 0,
              mocksSubjectUnderTest: testMocksSut,
              recitesExhaustiveBoundFn: hasAssertionConstRecitation || (eligibleRecitation && calledBoundFns.size > 0 && allBoundCallsConst),
              calledBoundFns: [...calledBoundFns],
              normalizedSkeletonKey: skel.key,
              nodeCount: skel.count,
            });
            return;
          }
        }
      }
      ts.forEachChild(n, walkTests);
    };
    walkTests(sf);

    const results = analyzeCodeTestBlocks(blocks, boundExhaustiveFns);
    const seenUnrolled = new Set<string>();
    for (const r of results) {
      if (r.verdict === 'test_hygiene_ok') continue;
      if (isCodeHygieneAllowlisted(ctx.config.hygiene.code_hygiene_allowlist, normPath, r.test.name, 'W537')) continue;
      if (r.verdict === 'test_unrolled_clone_group_w537' && r.unrolledGroupMembers !== undefined) {
        const csv = r.unrolledGroupMembers.join(',');
        if (seenUnrolled.has(csv)) continue;
        seenUnrolled.add(csv);
        diags.push(
          attachCodeHygieneRatchetKey(
            makeDiagnostic(
              'W537',
              file.path,
              makeSpan({ line: r.test.line, col: 1, offset: 0 }, { line: r.test.endLine, col: 1, offset: 0 }),
              `Unrolled test clone group (${r.unrolledGroupMembers.length} tests): ${r.unrolledGroupMembers.map(m => `"${m}"`).join(', ')}.`,
              { severity, hint: 'Collapse identical sibling tests into a single parameterized table or property-based test.' },
            ),
            `W537|${normPath}|unrolled|${csv}`,
          ),
        );
      } else {
        const reason =
          r.verdict === 'test_vacuous_or_self_mock_w537'
            ? r.test.mocksSubjectUnderTest
              ? 'mocks its own subject under test'
              : r.test.assertionCount === 0
                ? 'contains zero assertions'
                : 'contains only trivial assertions'
            : 'recites constant cases of an exhaustively bound Canon rule';
        diags.push(
          attachCodeHygieneRatchetKey(
            makeDiagnostic(
              'W537',
              file.path,
              makeSpan({ line: r.test.line, col: 1, offset: 0 }, { line: r.test.endLine, col: 1, offset: 0 }),
              `Test "${r.test.name}" ${reason}.`,
              { severity, hint: 'Assert real behavioral postconditions against live unmocked code or rely on canon test for exhaustive bound rules.' },
            ),
            `W537|${normPath}|${r.test.name}|${r.verdict}`,
          ),
        );
      }
    }
  }
}
