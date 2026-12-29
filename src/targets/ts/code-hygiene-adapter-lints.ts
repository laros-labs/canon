/**
 * Thin TypeScript AST extractor for `W421` (constant adapter helper literal parameter,
 * including imported types/enums and cross-file helpers) and `W422` (bloated adapter
 * `actions` and raw `SpecAdapter` hooks: `step` per-`case`, `hydrate`, `init`, `query`, `project`).
 *
 * Delegates classification to pure Core `evaluateAdapterConstantParams` and
 * `evaluateAdapterActionComplexity` in `src/core/code-hygiene/adapter-lints.ts`.
 */

import ts from 'typescript';
import {
  runTargetAdapterLints,
  type AdapterActionHookMetrics,
  type AdapterHelperCallSite,
  type AdapterHelperParamDef,
  type AdapterHelperParamKind,
  type AdapterHelperSummary,
} from '../../core/index.ts';
import type { Diagnostic } from '../../core/diagnostics.ts';
import { toPosixPath } from '../../core/paths.ts';
import type { TargetAnalysisContext } from '../../core/target.ts';
import { isGeneratedHygieneExempt } from './hygiene-lock.ts';
import type { TsSourceCache } from './ts-source-cache.ts';

const ADAPTER_FILE_RE = /\.adapter\.(?:ts|tsx|mts|cts)$/;
const TS_FILE_RE = /\.(?:ts|tsx|mts|cts)$/;
const RAW_ADAPTER_META_KEYS = new Set(['name', 'init', 'hydrate', 'project', 'query', 'teardown']);
const RAW_ADAPTER_HOOK_KEYS = new Set(['init', 'hydrate', 'project', 'query']);

interface TypeLookupEnv {
  readonly localAliases: ReadonlyMap<string, ts.TypeNode>;
  readonly workspaceAliases: ReadonlyMap<string, ts.TypeNode>;
  readonly enumNames: ReadonlySet<string>;
}

function isLiteralUnionMember(node: ts.TypeNode): boolean {
  if (ts.isParenthesizedTypeNode(node)) return isLiteralUnionMember(node.type);
  if (ts.isLiteralTypeNode(node)) return true;
  return (
    node.kind === ts.SyntaxKind.UndefinedKeyword || node.kind === ts.SyntaxKind.NullKeyword || node.kind === ts.SyntaxKind.BooleanKeyword
  );
}

function classifyTrackedParamType(
  typeNode: ts.TypeNode | undefined,
  defaultInit: ts.Expression | undefined,
  env: TypeLookupEnv,
  seen = new Set<string>(),
): AdapterHelperParamKind | null {
  if (typeNode === undefined) {
    if (defaultInit !== undefined && (defaultInit.kind === ts.SyntaxKind.TrueKeyword || defaultInit.kind === ts.SyntaxKind.FalseKeyword)) {
      return 'boolean';
    }
    return null;
  }
  if (ts.isParenthesizedTypeNode(typeNode)) return classifyTrackedParamType(typeNode.type, undefined, env, seen);
  if (typeNode.kind === ts.SyntaxKind.BooleanKeyword) return 'boolean';
  if (ts.isUnionTypeNode(typeNode)) {
    const nonNullish = typeNode.types.filter(t => t.kind !== ts.SyntaxKind.UndefinedKeyword && t.kind !== ts.SyntaxKind.NullKeyword);
    if (nonNullish.length >= 2 && nonNullish.every(t => isLiteralUnionMember(t))) return 'union';
    if (nonNullish.length === 1 && nonNullish[0]!.kind === ts.SyntaxKind.BooleanKeyword) return 'boolean';
    return null;
  }
  if (ts.isTypeReferenceNode(typeNode) && ts.isIdentifier(typeNode.typeName)) {
    const name = typeNode.typeName.text;
    if (env.enumNames.has(name)) return 'union';
    if (seen.has(name)) return null;
    const aliased = env.localAliases.get(name) ?? env.workspaceAliases.get(name);
    if (aliased !== undefined) {
      seen.add(name);
      return classifyTrackedParamType(aliased, undefined, env, seen);
    }
  }
  return null;
}

function canonicalLiteralArg(expr: ts.Expression, enumNames: ReadonlySet<string>): string | null {
  let cur = expr;
  while (ts.isParenthesizedExpression(cur) || ts.isAsExpression(cur)) cur = cur.expression;
  if (cur.kind === ts.SyntaxKind.TrueKeyword) return 'true';
  if (cur.kind === ts.SyntaxKind.FalseKeyword) return 'false';
  if (cur.kind === ts.SyntaxKind.NullKeyword) return 'null';
  if (ts.isIdentifier(cur) && cur.text === 'undefined') return 'undefined';
  if (ts.isStringLiteral(cur) || ts.isNoSubstitutionTemplateLiteral(cur)) return JSON.stringify(cur.text);
  if (ts.isNumericLiteral(cur)) return cur.text;
  if (ts.isPrefixUnaryExpression(cur) && cur.operator === ts.SyntaxKind.MinusToken && ts.isNumericLiteral(cur.operand)) {
    return `-${cur.operand.text}`;
  }
  if (ts.isPropertyAccessExpression(cur) && ts.isIdentifier(cur.expression) && enumNames.has(cur.expression.text)) {
    return `${cur.expression.text}.${cur.name.text}`;
  }
  return null;
}

function measureFunctionMetrics(body: ts.Node): { readonly cyclomaticComplexity: number; readonly branchDepth: number } {
  let complexity = 1;
  let maxDepth = 0;

  const visit = (node: ts.Node, depth: number, isElseIf: boolean): void => {
    if (node !== body && ts.isFunctionLike(node)) return;
    let nextDepth = depth;
    if (ts.isIfStatement(node)) {
      complexity += 1;
      nextDepth = isElseIf ? depth : depth + 1;
      if (nextDepth > maxDepth) maxDepth = nextDepth;
      visit(node.expression, nextDepth, false);
      visit(node.thenStatement, nextDepth, false);
      if (node.elseStatement !== undefined) visit(node.elseStatement, nextDepth, ts.isIfStatement(node.elseStatement));
      return;
    }
    if (ts.isConditionalExpression(node)) {
      complexity += 1;
      nextDepth = depth + 1;
      if (nextDepth > maxDepth) maxDepth = nextDepth;
    } else if (
      ts.isForStatement(node) ||
      ts.isForInStatement(node) ||
      ts.isForOfStatement(node) ||
      ts.isWhileStatement(node) ||
      ts.isDoStatement(node) ||
      ts.isCatchClause(node)
    ) {
      complexity += 1;
      nextDepth = depth + 1;
      if (nextDepth > maxDepth) maxDepth = nextDepth;
    } else if (ts.isSwitchStatement(node)) {
      nextDepth = depth + 1;
      if (nextDepth > maxDepth) maxDepth = nextDepth;
    } else if (ts.isCaseClause(node)) {
      complexity += 1;
    } else if (
      ts.isBinaryExpression(node) &&
      (node.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken ||
        node.operatorToken.kind === ts.SyntaxKind.BarBarToken ||
        node.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken)
    ) {
      complexity += 1;
    }
    ts.forEachChild(node, child => visit(child, nextDepth, false));
  };

  visit(body, 0, false);
  return { cyclomaticComplexity: complexity, branchDepth: maxDepth };
}

function lineColOf(sf: ts.SourceFile, node: ts.Node): { readonly line: number; readonly col: number } {
  const pos = ts.getLineAndCharacterOfPosition(sf, node.getStart(sf));
  return { line: pos.line + 1, col: pos.character };
}

function joinPosixRel(fromFile: string, spec: string): string {
  const baseParts = fromFile.split('/');
  baseParts.pop();
  for (const part of spec.split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') baseParts.pop();
    else baseParts.push(part);
  }
  return baseParts.join('/');
}

function resolveWorkspaceRelativeTsFile(fromNorm: string, spec: string, byNorm: ReadonlyMap<string, string>): string | null {
  if (!spec.startsWith('./') && !spec.startsWith('../')) return null;
  const raw = joinPosixRel(fromNorm, spec);
  const candidates = [raw];
  if (/\.(?:js|mjs|cjs)$/.test(raw)) {
    candidates.push(raw.replace(/\.js$/, '.ts'), raw.replace(/\.mjs$/, '.mts'), raw.replace(/\.cjs$/, '.cts'));
  } else if (!TS_FILE_RE.test(raw)) {
    candidates.push(`${raw}.ts`, `${raw}.tsx`, `${raw}.mts`, `${raw}.cts`, `${raw}/index.ts`);
  }
  for (const c of candidates) if (byNorm.has(c)) return c;
  return null;
}

function isExportedStmt(stmt: ts.Statement): boolean {
  const mods = ts.canHaveModifiers(stmt) ? ts.getModifiers(stmt) : undefined;
  return mods?.some(m => m.kind === ts.SyntaxKind.ExportKeyword) ?? false;
}

function extractExportedParams(sf: ts.SourceFile, env: TypeLookupEnv): Map<string, readonly AdapterHelperParamDef[]> {
  const out = new Map<string, readonly AdapterHelperParamDef[]>();
  const record = (name: string, params: ts.NodeArray<ts.ParameterDeclaration>): void => {
    const tracked: AdapterHelperParamDef[] = [];
    for (let i = 0; i < params.length; i++) {
      const p = params[i]!;
      if (!ts.isIdentifier(p.name)) continue;
      const kind = classifyTrackedParamType(p.type, p.initializer, env);
      if (kind !== null) tracked.push({ index: i, name: p.name.text, kind });
    }
    if (tracked.length > 0) out.set(name, tracked);
  };
  for (const stmt of sf.statements) {
    if (!isExportedStmt(stmt)) continue;
    if (ts.isFunctionDeclaration(stmt) && stmt.name !== undefined && stmt.body !== undefined) {
      record(stmt.name.text, stmt.parameters);
    } else if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        if (!ts.isIdentifier(decl.name) || decl.initializer === undefined) continue;
        if (ts.isArrowFunction(decl.initializer) || ts.isFunctionExpression(decl.initializer)) {
          record(decl.name.text, decl.initializer.parameters);
        }
      }
    }
  }
  return out;
}

function buildWorkspaceTypeEnv(
  ctx: TargetAnalysisContext,
  sourceCache: TsSourceCache,
  specEnumNames: ReadonlySet<string>,
): { readonly workspaceAliases: Map<string, ts.TypeNode>; readonly enumNames: Set<string> } {
  const workspaceAliases = new Map<string, ts.TypeNode>();
  const enumNames = new Set<string>(specEnumNames);
  for (const f of ctx.files) {
    if (!TS_FILE_RE.test(f.path)) continue;
    const sf = sourceCache.get(toPosixPath(f.path), f.content);
    for (const stmt of sf.statements) {
      if (ts.isEnumDeclaration(stmt)) enumNames.add(stmt.name.text);
      else if (ts.isTypeAliasDeclaration(stmt) && (isExportedStmt(stmt) || !workspaceAliases.has(stmt.name.text))) {
        workspaceAliases.set(stmt.name.text, stmt.type);
      }
    }
  }
  return { workspaceAliases, enumNames };
}

function collectAdapterHelpers(
  sf: ts.SourceFile,
  filePath: string,
  normPath: string,
  wsEnv: { readonly workspaceAliases: ReadonlyMap<string, ts.TypeNode>; readonly enumNames: ReadonlySet<string> },
  fileContentByNorm: ReadonlyMap<string, string>,
  sourceCache: TsSourceCache,
): readonly AdapterHelperSummary[] {
  const localAliases = new Map<string, ts.TypeNode>();
  for (const stmt of sf.statements) {
    if (ts.isTypeAliasDeclaration(stmt)) localAliases.set(stmt.name.text, stmt.type);
  }
  const env: TypeLookupEnv = { localAliases, ...wsEnv };

  type HelperRec = {
    readonly key: string;
    readonly name: string;
    readonly line: number;
    readonly col: number;
    readonly isImported: boolean;
    readonly params: readonly AdapterHelperParamDef[];
    calls: AdapterHelperCallSite[];
    callCols?: number[];
  };
  const recs: HelperRec[] = [];
  const byBareName = new Map<string, HelperRec>();
  const byNsMember = new Map<string, HelperRec>();

  const registerLocal = (name: string, declNode: ts.Node, fnParams: ts.NodeArray<ts.ParameterDeclaration>): void => {
    const tracked: AdapterHelperParamDef[] = [];
    for (let i = 0; i < fnParams.length; i++) {
      const p = fnParams[i]!;
      if (!ts.isIdentifier(p.name)) continue;
      const kind = classifyTrackedParamType(p.type, p.initializer, env);
      if (kind !== null) tracked.push({ index: i, name: p.name.text, kind });
    }
    if (tracked.length === 0) return;
    const { line, col } = lineColOf(sf, declNode);
    const rec: HelperRec = { key: name, name, line, col, isImported: false, params: tracked, calls: [] };
    recs.push(rec);
    byBareName.set(name, rec);
  };

  for (const stmt of sf.statements) {
    if (ts.isFunctionDeclaration(stmt) && stmt.name !== undefined && stmt.body !== undefined) {
      registerLocal(stmt.name.text, stmt, stmt.parameters);
    } else if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        if (!ts.isIdentifier(decl.name) || decl.initializer === undefined) continue;
        if (ts.isArrowFunction(decl.initializer) || ts.isFunctionExpression(decl.initializer)) {
          registerLocal(decl.name.text, stmt, decl.initializer.parameters);
        }
      }
    } else if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier) && !stmt.importClause?.isTypeOnly) {
      const targetNorm = resolveWorkspaceRelativeTsFile(normPath, stmt.moduleSpecifier.text, fileContentByNorm);
      if (targetNorm === null) continue;
      const targetSf = sourceCache.get(targetNorm, fileContentByNorm.get(targetNorm)!);
      const targetLocalAliases = new Map<string, ts.TypeNode>();
      for (const tsStmt of targetSf.statements) {
        if (ts.isTypeAliasDeclaration(tsStmt)) targetLocalAliases.set(tsStmt.name.text, tsStmt.type);
      }
      const targetExports = extractExportedParams(targetSf, { localAliases: targetLocalAliases, ...wsEnv });
      const { line, col } = lineColOf(sf, stmt);
      const nb = stmt.importClause?.namedBindings;
      if (nb && ts.isNamedImports(nb)) {
        for (const el of nb.elements) {
          if (el.isTypeOnly) continue;
          const origName = (el.propertyName ?? el.name).text;
          const params = targetExports.get(origName);
          if (params === undefined) continue;
          const rec: HelperRec = { key: el.name.text, name: origName, line, col, isImported: true, params, calls: [] };
          recs.push(rec);
          byBareName.set(el.name.text, rec);
        }
      } else if (nb && ts.isNamespaceImport(nb)) {
        const nsName = nb.name.text;
        for (const [expName, params] of targetExports.entries()) {
          const full = `${nsName}.${expName}`;
          const rec: HelperRec = { key: full, name: full, line, col, isImported: true, params, calls: [] };
          recs.push(rec);
          byNsMember.set(full, rec);
        }
      }
    }
  }

  if (recs.length === 0) return [];

  const walkCalls = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      let target: HelperRec | undefined;
      if (ts.isIdentifier(node.expression)) target = byBareName.get(node.expression.text);
      else if (ts.isPropertyAccessExpression(node.expression) && ts.isIdentifier(node.expression.expression)) {
        target = byNsMember.get(`${node.expression.expression.text}.${node.expression.name.text}`);
      }
      if (target !== undefined) {
        const argLiterals: Record<number, string | null> = {};
        for (const p of target.params) {
          const arg = node.arguments[p.index];
          argLiterals[p.index] = arg !== undefined ? canonicalLiteralArg(arg, env.enumNames) : null;
        }
        const lc = lineColOf(sf, node);
        target.calls.push({ helperName: target.name, line: lc.line, argLiterals });
        (target.callCols ??= []).push(lc.col);
      }
    }
    ts.forEachChild(node, walkCalls);
  };
  walkCalls(sf);

  return recs.map(h => ({
    name: h.name,
    file: filePath,
    line: h.isImported && h.calls.length > 0 ? h.calls[0]!.line : h.line,
    col: h.isImported && h.callCols !== undefined && h.callCols.length > 0 ? h.callCols[0]! : h.col,
    params: h.params,
    calls: h.calls,
  }));
}

function getMemberBody(prop: ts.ObjectLiteralElementLike): { readonly name: string; readonly body: ts.Node } | null {
  if (ts.isMethodDeclaration(prop) && (ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name)) && prop.body !== undefined) {
    return { name: prop.name.text, body: prop.body };
  }
  if (
    ts.isPropertyAssignment(prop) &&
    (ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name)) &&
    (ts.isArrowFunction(prop.initializer) || ts.isFunctionExpression(prop.initializer))
  ) {
    return { name: prop.name.text, body: prop.initializer.body };
  }
  return null;
}

function collectActionHookMetrics(sf: ts.SourceFile, filePath: string): readonly AdapterActionHookMetrics[] {
  const hooks: AdapterActionHookMetrics[] = [];
  const walk = (node: ts.Node): void => {
    if (
      ts.isPropertyAssignment(node) &&
      ts.isIdentifier(node.name) &&
      node.name.text === 'actions' &&
      ts.isObjectLiteralExpression(node.initializer)
    ) {
      for (const prop of node.initializer.properties) {
        const member = getMemberBody(prop);
        if (member === null) continue;
        const { line, col } = lineColOf(sf, prop);
        const { cyclomaticComplexity, branchDepth } = measureFunctionMetrics(member.body);
        hooks.push({ actionName: member.name, file: filePath, line, col, cyclomaticComplexity, branchDepth });
      }
    }
    if (ts.isObjectLiteralExpression(node)) {
      const members = new Map<string, { readonly prop: ts.ObjectLiteralElementLike; readonly body: ts.Node }>();
      for (const prop of node.properties) {
        const m = getMemberBody(prop);
        if (m !== null) members.set(m.name, { prop, body: m.body });
        else if (ts.isPropertyAssignment(prop) && ts.isIdentifier(prop.name) && prop.name.text === 'name') {
          members.set('name', { prop, body: prop.initializer });
        }
      }
      const stepMember = members.get('step');
      const hasAdapterMeta = [...RAW_ADAPTER_META_KEYS].some(k => members.has(k));
      if (stepMember !== undefined && hasAdapterMeta) {
        let splitSwitch = false;
        if (ts.isBlock(stepMember.body)) {
          for (const stmt of stepMember.body.statements) {
            if (ts.isSwitchStatement(stmt) && ts.isPropertyAccessExpression(stmt.expression) && stmt.expression.name.text === 'action') {
              splitSwitch = true;
              for (const clause of stmt.caseBlock.clauses) {
                if (!ts.isCaseClause(clause)) continue;
                const caseLabel = ts.isStringLiteral(clause.expression) ? clause.expression.text : clause.expression.getText(sf);
                const { line, col } = lineColOf(sf, clause);
                const { cyclomaticComplexity, branchDepth } = measureFunctionMetrics(clause);
                hooks.push({ actionName: `step:${caseLabel}`, file: filePath, line, col, cyclomaticComplexity, branchDepth });
              }
            }
          }
        }
        if (!splitSwitch) {
          const { line, col } = lineColOf(sf, stepMember.prop);
          const { cyclomaticComplexity, branchDepth } = measureFunctionMetrics(stepMember.body);
          hooks.push({ actionName: 'step', file: filePath, line, col, cyclomaticComplexity, branchDepth });
        }
        for (const hookName of RAW_ADAPTER_HOOK_KEYS) {
          const hm = members.get(hookName);
          if (hm === undefined) continue;
          const { line, col } = lineColOf(sf, hm.prop);
          const { cyclomaticComplexity, branchDepth } = measureFunctionMetrics(hm.body);
          hooks.push({ actionName: hookName, file: filePath, line, col, cyclomaticComplexity, branchDepth });
        }
      }
    }
    ts.forEachChild(node, walk);
  };
  walk(sf);
  return hooks;
}

/** Runs thin-adapter honesty lints `W421` and `W422` gated under `[hygiene].adapter_honesty`. */
export function analyzeTsAdapterLints(
  ctx: TargetAnalysisContext,
  codegenDirs: readonly string[],
  lockMap: ReadonlyMap<string, string> | null,
  sourceCache: TsSourceCache,
  diags: Diagnostic[],
): void {
  runTargetAdapterLints({
    ctx,
    targetOrIsPython: false,
    targetLabel: 'TypeScript',
    pragmaCommentPrefix: '//',
    diags,
    extract: ({ run421, run422, adapterPaths, specEnumNames }) => {
      const wsEnv = run421
        ? buildWorkspaceTypeEnv(ctx, sourceCache, specEnumNames)
        : { workspaceAliases: new Map(), enumNames: new Set<string>() };
      const fileContentByNorm = new Map<string, string>();
      for (const f of ctx.files) fileContentByNorm.set(toPosixPath(f.path), f.content);
      const helpers: AdapterHelperSummary[] = [];
      const hooks: AdapterActionHookMetrics[] = [];
      for (const file of ctx.files) {
        if (!TS_FILE_RE.test(file.path)) continue;
        const normPath = toPosixPath(file.path);
        if (isGeneratedHygieneExempt(normPath, file.content, ctx.config, codegenDirs, lockMap)) continue;
        if (!adapterPaths.has(normPath) && !ADAPTER_FILE_RE.test(normPath)) continue;
        const sf = sourceCache.get(normPath, file.content);
        if (run421) helpers.push(...collectAdapterHelpers(sf, file.path, normPath, wsEnv, fileContentByNorm, sourceCache));
        if (run422) hooks.push(...collectActionHookMetrics(sf, file.path));
      }
      return { helpers, hooks, fileContentsByNorm: fileContentByNorm };
    },
  });
}
