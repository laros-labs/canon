/**
 * Pillar 1 (`W534`): TypeScript hand-written policy shadow detector.
 *
 * Lifts pure TS functions, methods, and arrow bindings into Core `CodeExprAst`
 * and matches them against `buildSpecPolicyEgraphIndex` via `matchCodeFnAgainstSpecPolicies`.
 */

import { posix as pathPosix } from 'node:path';
import ts from 'typescript';
import type { CodeBinaryOp, CodeExprAst, CodeFnInput, CodeSwitchCase } from '../../core/code-hygiene/code-ast.ts';
import { buildSpecPolicyEgraphIndex, matchCodeFnAgainstSpecPolicies } from '../../core/code-hygiene/code-egraph.ts';
import { hasValidCanonAllowPragma } from '../../core/code-hygiene/code-pragmas.ts';
import { effectiveCodeHygieneMode, isCodeHygieneAllowlisted } from '../../core/config-hygiene.ts';
import { makeDiagnostic, makeSpan, type Diagnostic } from '../../core/diagnostics.ts';
import { attachCodeHygieneRatchetKey } from '../../core/hygiene-ratchet.ts';
import { matchesGlobPattern, toPosixPath } from '../../core/paths.ts';
import type { TargetAnalysisContext } from '../../core/target.ts';
import { isGeneratedHygieneExempt } from './hygiene-lock.ts';
import type { TsSourceCache } from './ts-source-cache.ts';

function resolveRelPosix(fromDir: string, rel: string): string {
  return toPosixPath(pathPosix.normalize(fromDir.length > 0 ? pathPosix.join(fromDir, rel) : rel));
}

function collectBoundTargetSet(ctx: TargetAnalysisContext): ReadonlySet<string> {
  const out = new Set<string>();
  const knownFiles = new Set(ctx.files.map(f => toPosixPath(f.path)));
  for (const area of ctx.program.areaOrder) {
    const normArea = toPosixPath(area.file);
    const areaDir = normArea.includes('/') ? normArea.slice(0, normArea.lastIndexOf('/')) : '';
    for (const clause of area.header.clauses) {
      if (clause.kind !== 'binds_fn') continue;
      const base = resolveRelPosix(areaDir, clause.endpoint.module.value);
      const expName = clause.endpoint.exportName.name;
      const cands = [
        base,
        base.replace(/\.[mc]?js$/, '.ts'),
        base.replace(/\.[mc]?js$/, '.tsx'),
        `${base}.ts`,
        `${base}.tsx`,
        `${base}.mts`,
        `${base}.cts`,
        `${base}/index.ts`,
      ];
      let matched = false;
      for (const c of cands) {
        if (knownFiles.has(c)) {
          out.add(`${c}::${expName}`);
          matched = true;
        }
      }
      if (!matched) out.add(`${base}::${expName}`);
    }
  }
  return out;
}

function collectDomainTypeNames(ctx: TargetAnalysisContext): ReadonlySet<string> {
  const names = new Set<string>();
  for (const area of ctx.program.areaOrder) {
    for (const td of area.types.values()) names.add(td.name);
  }
  return names;
}

function collectReferencedDomainTypes(node: ts.Node, domainTypes: ReadonlySet<string>): readonly string[] {
  const found = new Set<string>();
  const walk = (n: ts.Node): void => {
    if (ts.isTypeReferenceNode(n) && ts.isIdentifier(n.typeName) && domainTypes.has(n.typeName.text)) {
      found.add(n.typeName.text);
    }
    ts.forEachChild(n, walk);
  };
  walk(node);
  return [...found].sort();
}

function mapBinOp(kind: ts.SyntaxKind): CodeBinaryOp | null {
  switch (kind) {
    case ts.SyntaxKind.EqualsEqualsEqualsToken:
    case ts.SyntaxKind.EqualsEqualsToken:
      return '==';
    case ts.SyntaxKind.ExclamationEqualsEqualsToken:
    case ts.SyntaxKind.ExclamationEqualsToken:
      return '!=';
    case ts.SyntaxKind.LessThanToken:
      return '<';
    case ts.SyntaxKind.LessThanEqualsToken:
      return '<=';
    case ts.SyntaxKind.GreaterThanToken:
      return '>';
    case ts.SyntaxKind.GreaterThanEqualsToken:
      return '>=';
    case ts.SyntaxKind.AmpersandAmpersandToken:
      return 'and';
    case ts.SyntaxKind.BarBarToken:
      return 'or';
    case ts.SyntaxKind.PlusToken:
      return '+';
    case ts.SyntaxKind.MinusToken:
      return '-';
    case ts.SyntaxKind.AsteriskToken:
      return '*';
    default:
      return null;
  }
}

function liftExpr(node: ts.Expression, locals: ReadonlyMap<string, CodeExprAst>, depth: number): CodeExprAst | null {
  if (depth > 24) return null;
  let u: ts.Expression = node;
  while (ts.isParenthesizedExpression(u) || ts.isAsExpression(u) || ts.isNonNullExpression(u) || ts.isSatisfiesExpression(u)) {
    u = u.expression;
  }
  if (u.kind === ts.SyntaxKind.TrueKeyword) return { kind: 'bool', value: true };
  if (u.kind === ts.SyntaxKind.FalseKeyword) return { kind: 'bool', value: false };
  if (u.kind === ts.SyntaxKind.NullKeyword || (ts.isIdentifier(u) && u.text === 'undefined')) return { kind: 'null' };
  if (ts.isStringLiteral(u) || ts.isNoSubstitutionTemplateLiteral(u)) return { kind: 'str', value: u.text };
  if (ts.isNumericLiteral(u)) {
    if (!/^\d+$/.test(u.text)) return null;
    return { kind: 'int', value: BigInt(u.text) };
  }
  if (ts.isIdentifier(u)) return locals.get(u.text) ?? { kind: 'var', name: u.text };
  if (ts.isPropertyAccessExpression(u)) {
    const tgt = liftExpr(u.expression, locals, depth + 1);
    return tgt !== null ? { kind: 'field', target: tgt, name: u.name.text } : null;
  }
  if (ts.isElementAccessExpression(u)) {
    const tgt = liftExpr(u.expression, locals, depth + 1);
    const idx = liftExpr(u.argumentExpression, locals, depth + 1);
    return tgt !== null && idx !== null ? { kind: 'index', target: tgt, index: idx } : null;
  }
  if (ts.isPrefixUnaryExpression(u)) {
    const operand = liftExpr(u.operand, locals, depth + 1);
    if (operand === null) return null;
    if (u.operator === ts.SyntaxKind.ExclamationToken) return { kind: 'unary', op: 'not', operand };
    if (u.operator === ts.SyntaxKind.MinusToken) return { kind: 'unary', op: '-', operand };
    return null;
  }
  if (ts.isConditionalExpression(u)) {
    const cond = liftExpr(u.condition, locals, depth + 1);
    const thenExpr = liftExpr(u.whenTrue, locals, depth + 1);
    const elseExpr = liftExpr(u.whenFalse, locals, depth + 1);
    return cond && thenExpr && elseExpr ? { kind: 'if_expr', cond, thenExpr, elseExpr } : null;
  }
  if (ts.isBinaryExpression(u)) {
    const op = mapBinOp(u.operatorToken.kind);
    if (op === null) return null;
    // Detect .filter(p).length > 0 / === 0
    if (ts.isPropertyAccessExpression(u.left) && u.left.name.text === 'length' && ts.isCallExpression(u.left.expression)) {
      const flCall = u.left.expression;
      if (ts.isPropertyAccessExpression(flCall.expression) && flCall.expression.name.text === 'filter' && flCall.arguments.length === 1) {
        const q = liftQuantifier(flCall.expression.expression, flCall.arguments[0]!, 'any', locals, depth + 1);
        const rv = liftExpr(u.right, locals, depth + 1);
        if (q !== null && rv?.kind === 'int') {
          if ((op === '>' && rv.value === 0n) || (op === '>=' && rv.value === 1n) || (op === '!=' && rv.value === 0n)) return q;
          if (op === '==' && rv.value === 0n) return { kind: 'unary', op: 'not', operand: q };
        }
      }
    }
    const left = liftExpr(u.left, locals, depth + 1);
    const right = liftExpr(u.right, locals, depth + 1);
    if (left === null || right === null) return null;
    // Never treat string concatenation (`"str" + x`) as commutative numeric `+`.
    if (
      op === '+' &&
      (ts.isStringLiteral(u.left) ||
        ts.isNoSubstitutionTemplateLiteral(u.left) ||
        ts.isTemplateExpression(u.left) ||
        ts.isStringLiteral(u.right) ||
        ts.isNoSubstitutionTemplateLiteral(u.right) ||
        ts.isTemplateExpression(u.right) ||
        left.kind === 'str' ||
        right.kind === 'str')
    ) {
      return null;
    }
    return { kind: 'binary', op, left, right };
  }
  if (ts.isCallExpression(u)) {
    if (ts.isPropertyAccessExpression(u.expression) && u.arguments.length === 1) {
      const method = u.expression.name.text;
      const recv = u.expression.expression;
      const arg = u.arguments[0]!;
      if (method === 'includes' && ts.isArrayLiteralExpression(recv)) {
        const target = liftExpr(arg, locals, depth + 1);
        const items = recv.elements.map(el => liftExpr(el, locals, depth + 1));
        if (target && items.every((x): x is CodeExprAst => x !== null)) {
          return { kind: 'in_list', negated: false, target, items };
        }
      }
      if (method === 'has' && ts.isNewExpression(recv) && ts.isIdentifier(recv.expression) && recv.expression.text === 'Set') {
        const first = recv.arguments?.[0];
        if (first !== undefined && ts.isArrayLiteralExpression(first)) {
          const target = liftExpr(arg, locals, depth + 1);
          const items = first.elements.map(el => liftExpr(el, locals, depth + 1));
          if (target && items.every((x): x is CodeExprAst => x !== null)) {
            return { kind: 'in_list', negated: false, target, items };
          }
        }
      }
      if (method === 'some' || method === 'every') {
        return liftQuantifier(recv, arg, method === 'some' ? 'any' : 'all', locals, depth + 1);
      }
    }
    const args = u.arguments.map(a => liftExpr(a, locals, depth + 1));
    if (args.every((x): x is CodeExprAst => x !== null)) {
      const callee = ts.isIdentifier(u.expression)
        ? u.expression.text
        : ts.isPropertyAccessExpression(u.expression)
          ? u.expression.name.text
          : null;
      if (callee !== null) return { kind: 'call', name: callee, args };
    }
  }
  return null;
}

function liftQuantifier(
  listNode: ts.Expression,
  cbNode: ts.Expression,
  op: 'any' | 'all',
  locals: ReadonlyMap<string, CodeExprAst>,
  depth: number,
): CodeExprAst | null {
  if (!ts.isArrowFunction(cbNode) && !ts.isFunctionExpression(cbNode)) return null;
  if (cbNode.parameters.length !== 1 || !ts.isIdentifier(cbNode.parameters[0]!.name)) return null;
  const list = liftExpr(listNode, locals, depth + 1);
  if (list === null) return null;
  const item = cbNode.parameters[0]!.name.text;
  const innerLocals = new Map(locals);
  innerLocals.delete(item);
  const predicate = ts.isBlock(cbNode.body)
    ? liftStmts(cbNode.body.statements, innerLocals, depth + 1)
    : liftExpr(cbNode.body, innerLocals, depth + 1);
  return predicate !== null ? { kind: 'list_quant', op, list, item, predicate } : null;
}

function liftStmts(stmts: readonly ts.Statement[], locals: ReadonlyMap<string, CodeExprAst>, depth: number): CodeExprAst | null {
  if (depth > 24 || stmts.length === 0) return null;
  const curLocals = new Map(locals);
  for (let i = 0; i < stmts.length; i++) {
    const st = stmts[i]!;
    if (ts.isVariableStatement(st) && (st.declarationList.flags & ts.NodeFlags.Const) !== 0) {
      for (const decl of st.declarationList.declarations) {
        if (!ts.isIdentifier(decl.name) || decl.initializer === undefined) return null;
        const val = liftExpr(decl.initializer, curLocals, depth + 1);
        if (val === null) return null;
        curLocals.set(decl.name.text, val);
      }
      continue;
    }
    if (ts.isReturnStatement(st) && st.expression !== undefined) {
      return liftExpr(st.expression, curLocals, depth + 1);
    }
    if (ts.isIfStatement(st)) {
      const cond = liftExpr(st.expression, curLocals, depth + 1);
      const thenBody = ts.isBlock(st.thenStatement)
        ? liftStmts(st.thenStatement.statements, curLocals, depth + 1)
        : liftStmts([st.thenStatement], curLocals, depth + 1);
      const elseBody =
        st.elseStatement !== undefined
          ? ts.isBlock(st.elseStatement)
            ? liftStmts(st.elseStatement.statements, curLocals, depth + 1)
            : liftStmts([st.elseStatement], curLocals, depth + 1)
          : liftStmts(stmts.slice(i + 1), curLocals, depth + 1);
      return cond && thenBody && elseBody ? { kind: 'if_expr', cond, thenExpr: thenBody, elseExpr: elseBody } : null;
    }
    if (ts.isSwitchStatement(st)) {
      const scrutinee = liftExpr(st.expression, curLocals, depth + 1);
      if (scrutinee === null) return null;
      const cases: CodeSwitchCase[] = [];
      let defaultExpr: CodeExprAst | undefined;
      let pendingVals: CodeExprAst[] = [];
      for (const cl of st.caseBlock.clauses) {
        if (ts.isCaseClause(cl)) {
          const v = liftExpr(cl.expression, curLocals, depth + 1);
          if (v === null) return null;
          pendingVals.push(v);
          if (cl.statements.length > 0) {
            const body = liftStmts(cl.statements, curLocals, depth + 1);
            if (body === null) return null;
            cases.push({ values: pendingVals, body });
            pendingVals = [];
          }
        } else {
          const body = liftStmts(cl.statements, curLocals, depth + 1);
          if (body === null) return null;
          defaultExpr = body;
        }
      }
      if (cases.length === 0) return defaultExpr ?? null;
      if (defaultExpr === undefined && i + 1 < stmts.length) {
        defaultExpr = liftStmts(stmts.slice(i + 1), curLocals, depth + 1) ?? undefined;
      }
      return { kind: 'switch_expr', scrutinee, cases, ...(defaultExpr !== undefined ? { defaultExpr } : {}) };
    }
    return null;
  }
  return null;
}

function liftFnBody(body: ts.ConciseBody): CodeExprAst | null {
  return ts.isBlock(body) ? liftStmts(body.statements, new Map(), 0) : liftExpr(body, new Map(), 0);
}

/** Pillar 1 (`W534`): flags hand-written pure TS functions shadowing `.canon` policies. */
export function analyzeTsPolicyShadows(
  ctx: TargetAnalysisContext,
  codegenDirs: readonly string[],
  lockMap: ReadonlyMap<string, string> | null,
  sourceCache: TsSourceCache,
  diags: Diagnostic[],
): void {
  const mode = effectiveCodeHygieneMode(ctx.config.hygiene, 'chk_policy_shadow', 'W534');
  if (mode === 'hygiene_off') return;
  const severity = mode === 'hygiene_error' ? 'error' : 'warning';
  const index = buildSpecPolicyEgraphIndex(ctx.program, ctx.config);
  const boundTargets = collectBoundTargetSet(ctx);
  const domainTypes = collectDomainTypeNames(ctx);
  const testPatterns = ctx.config.hygiene.test_patterns;

  for (const file of ctx.files) {
    if (!/\.(ts|tsx|mts|cts)$/.test(file.path)) continue;
    const normPath = toPosixPath(file.path);
    if (isGeneratedHygieneExempt(normPath, file.content, ctx.config, codegenDirs, lockMap)) continue;
    if (testPatterns.some(pat => matchesGlobPattern(normPath, pat))) continue;

    const sf = sourceCache.get(normPath, file.content);
    const checkFn = (name: string, params: ts.NodeArray<ts.ParameterDeclaration>, body: ts.ConciseBody, node: ts.Node): void => {
      if (isCodeHygieneAllowlisted(ctx.config.hygiene.code_hygiene_allowlist, normPath, name, 'W534')) return;
      const fnLine = ts.getLineAndCharacterOfPosition(sf, node.getStart(sf, false)).line + 1;
      if (hasValidCanonAllowPragma(file.content, fnLine, 'W534')) return;
      const lifted = liftFnBody(body);
      if (lifted === null) return;
      const paramNames = params.map(p => (ts.isIdentifier(p.name) ? p.name.text : '_'));
      const fnInput: CodeFnInput = {
        file: normPath,
        name,
        line: ts.getLineAndCharacterOfPosition(sf, node.getStart(sf, false)).line + 1,
        endLine: ts.getLineAndCharacterOfPosition(sf, node.getEnd()).line + 1,
        paramNames,
        body: lifted,
        referencedDomainTypes: collectReferencedDomainTypes(node, domainTypes),
        isBoundTarget: boundTargets.has(`${normPath}::${name}`),
        isGenerated: false,
      };
      const match = matchCodeFnAgainstSpecPolicies(fnInput, index);
      if (match.verdict === 'policy_shadow_ok') return;
      const kindDesc =
        match.verdict === 'policy_exact_egraph_shadow_w534'
          ? 'semantically duplicates'
          : `drifted shadow (${Math.round(match.similarity * 100)}% shingle overlap) of`;
      const diag = attachCodeHygieneRatchetKey(
        makeDiagnostic(
          'W534',
          file.path,
          makeSpan({ line: fnInput.line, col: 1, offset: 0 }, { line: fnInput.endLine, col: 1, offset: 0 }),
          `Hand-written function "${name}" ${kindDesc} Canon rule "${match.matchedRule ?? 'unknown'}".`,
          {
            severity,
            hint: `Call the generated Canon rule "${match.matchedRule ?? 'unknown'}" instead of re-implementing it in TypeScript.`,
          },
        ),
        `W534|${normPath}|${name}|${match.matchedRule ?? ''}`,
      );
      diags.push(diag);
    };

    const walk = (node: ts.Node): void => {
      if ((ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node)) && node.body !== undefined && node.name !== undefined) {
        checkFn(node.name.getText(sf), node.parameters, node.body, node);
        return;
      }
      if (
        (ts.isVariableDeclaration(node) || ts.isPropertyDeclaration(node) || ts.isPropertyAssignment(node)) &&
        node.initializer !== undefined &&
        (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer))
      ) {
        const name = ts.isIdentifier(node.name) ? node.name.text : node.name.getText(sf);
        checkFn(name, node.initializer.parameters, node.initializer.body, node);
        return;
      }
      ts.forEachChild(node, walk);
    };
    walk(sf);
  }
}
