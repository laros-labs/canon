/**
 * Pillar 2 (`W535`): TypeScript adapter honesty and boundary-cast bypass detector.
 *
 * Delegates classification to Core's `evaluateAdapterHonesty` (`classify_adapter_honesty`).
 */

import { posix as pathPosix } from 'node:path';
import ts from 'typescript';
import { areaObligationsForOrigin } from '../../core/canon_core.rules.canon.ts';
import { evaluateAdapterHonesty } from '../../core/code-hygiene/code-twins-and-tests.ts';
import { effectiveCodeHygieneMode, isCodeHygieneAllowlisted } from '../../core/config-hygiene.ts';
import { makeDiagnostic, makeSpan, type Diagnostic } from '../../core/diagnostics.ts';
import { collectBoundAdapterCandidatePaths } from '../../core/hygiene-canon.ts';
import { hasValidCanonAllowPragma } from '../../core/code-hygiene/code-pragmas.ts';
import { attachCodeHygieneRatchetKey } from '../../core/hygiene-ratchet.ts';
import { matchesGlobPattern, toPosixPath } from '../../core/paths.ts';
import type { TargetAnalysisContext } from '../../core/target.ts';
import { isGeneratedHygieneExempt } from './hygiene-lock.ts';
import { buildOwnedFolders, findOwningArea } from './import-boundaries.ts';
import type { TsSourceCache } from './ts-source-cache.ts';

const GENERATED_RULE_IMPORT_RE = /\.(?:rules|oracle)\.canon(?:\.[mc]?[jt]s)?$|\.canon(?:\.[mc]?[jt]s)?$/;
const ORACLE_SYMBOL_RE = /^(?:step.+Action|canRun.+Action|fn_.+)$/;
const ADAPTER_HOOK_NAMES = new Set(['init', 'hydrate', 'step', 'project', 'create', 'apply']);
const TS_BUILTIN_TYPES = new Set([
  'Record',
  'Partial',
  'Required',
  'Readonly',
  'Pick',
  'Omit',
  'Exclude',
  'Extract',
  'NonNullable',
  'Parameters',
  'ReturnType',
  'Map',
  'Set',
  'Array',
  'Promise',
  'Date',
  'RegExp',
  'Error',
  'Object',
  'Function',
]);

function unwrapExpr(expr: ts.Expression): ts.Expression {
  let u = expr;
  while (ts.isParenthesizedExpression(u)) u = u.expression;
  return u;
}

function collectDomainTypeNames(ctx: TargetAnalysisContext): ReadonlySet<string> {
  const names = new Set<string>();
  for (const area of ctx.program.areaOrder) {
    for (const td of area.types.values()) {
      if (!TS_BUILTIN_TYPES.has(td.name)) names.add(td.name);
    }
  }
  return names;
}

function typeNodeMentionsDomain(node: ts.TypeNode | undefined, domainTypes: ReadonlySet<string>): string | null {
  if (node === undefined) return null;
  let found: string | null = null;
  const walk = (n: ts.Node): void => {
    if (found !== null) return;
    if (ts.isTypeReferenceNode(n) && ts.isIdentifier(n.typeName) && domainTypes.has(n.typeName.text)) {
      found = n.typeName.text;
      return;
    }
    ts.forEachChild(n, walk);
  };
  walk(node);
  return found;
}

function isJsonParseCall(expr: ts.Expression): boolean {
  let u = unwrapExpr(expr);
  while (ts.isAsExpression(u) || ts.isTypeAssertionExpression(u)) u = unwrapExpr(u.expression);
  return (
    ts.isCallExpression(u) &&
    ts.isPropertyAccessExpression(u.expression) &&
    ts.isIdentifier(u.expression.expression) &&
    u.expression.expression.text === 'JSON' &&
    u.expression.name.text === 'parse'
  );
}

function hasSwallowedCatch(body: ts.Node): boolean {
  let found = false;
  const walk = (n: ts.Node): void => {
    if (found) return;
    if (ts.isCatchClause(n)) {
      const stmts = n.block.statements;
      if (stmts.length === 0) {
        found = true;
        return;
      }
      if (stmts.length === 1) {
        const s = stmts[0]!;
        if (ts.isEmptyStatement(s)) {
          found = true;
          return;
        }
        if (ts.isReturnStatement(s)) {
          const expr = s.expression !== undefined ? unwrapExpr(s.expression) : undefined;
          if (expr === undefined || expr.kind === ts.SyntaxKind.NullKeyword || (ts.isIdentifier(expr) && expr.text === 'undefined')) {
            found = true;
            return;
          }
        }
        if (ts.isExpressionStatement(s) && ts.isVoidExpression(s.expression)) {
          found = true;
          return;
        }
      }
    }
    ts.forEachChild(n, walk);
  };
  walk(body);
  return found;
}

function isIdentifierReferencedIn(ident: string, body: ts.Node): boolean {
  let used = false;
  const walk = (n: ts.Node): void => {
    if (used) return;
    if (ts.isIdentifier(n) && n.text === ident) {
      used = true;
      return;
    }
    ts.forEachChild(n, walk);
  };
  walk(body);
  return used;
}

function collectBindsFnExportsByFile(ctx: TargetAnalysisContext): Map<string, Set<string>> {
  const byFile = new Map<string, Set<string>>();
  const knownFiles = new Set(ctx.files.map(f => toPosixPath(f.path)));
  const add = (path: string, expName: string): void => {
    let set = byFile.get(path);
    if (set === undefined) {
      set = new Set();
      byFile.set(path, set);
    }
    set.add(expName);
  };
  for (const area of ctx.program.areaOrder) {
    if (!areaObligationsForOrigin(area.origin).check_binds) continue;
    const normArea = toPosixPath(area.file);
    const areaDir = normArea.includes('/') ? normArea.slice(0, normArea.lastIndexOf('/')) : '';
    for (const clause of area.header.clauses) {
      if (clause.kind !== 'binds_fn') continue;
      if (clause.forTarget !== undefined && clause.forTarget.name !== 'typescript' && clause.forTarget.name !== 'ts') continue;
      const spec = clause.endpoint.module.value;
      const base = toPosixPath(pathPosix.normalize(areaDir.length > 0 ? pathPosix.join(areaDir, spec) : spec));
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
          add(c, clause.endpoint.exportName.name);
          matched = true;
          break;
        }
      }
      if (!matched) add(base, clause.endpoint.exportName.name);
    }
  }
  return byFile;
}

function isTrivialPassthroughArg(arg: ts.Expression, paramNames: ReadonlySet<string>): boolean {
  const u = unwrapExpr(arg);
  if (ts.isIdentifier(u)) return paramNames.has(u.text) || u.text === 'undefined';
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
  if (ts.isBinaryExpression(u) && u.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken) {
    const left = unwrapExpr(u.left);
    const right = unwrapExpr(u.right);
    return (
      ts.isIdentifier(left) &&
      paramNames.has(left.text) &&
      (right.kind === ts.SyntaxKind.NullKeyword || (ts.isIdentifier(right) && right.text === 'undefined'))
    );
  }
  return false;
}

function matchDirectRulePassthrough(
  params: ts.NodeArray<ts.ParameterDeclaration>,
  body: ts.ConciseBody,
  ruleImports: ReadonlySet<string>,
  ruleNsImports: ReadonlySet<string>,
): string | null {
  if (ruleImports.size === 0 && ruleNsImports.size === 0) return null;
  let retExpr: ts.Expression | null = null;
  if (ts.isBlock(body)) {
    if (body.statements.length !== 1) return null;
    const only = body.statements[0]!;
    if (!ts.isReturnStatement(only) || only.expression === undefined) return null;
    retExpr = unwrapExpr(only.expression);
  } else {
    retExpr = unwrapExpr(body);
  }
  if (!ts.isCallExpression(retExpr)) return null;
  let callee: string | null = null;
  if (ts.isIdentifier(retExpr.expression) && ruleImports.has(retExpr.expression.text)) {
    callee = retExpr.expression.text;
  } else if (
    ts.isPropertyAccessExpression(retExpr.expression) &&
    ts.isIdentifier(retExpr.expression.expression) &&
    ruleNsImports.has(retExpr.expression.expression.text)
  ) {
    callee = `${retExpr.expression.expression.text}.${retExpr.expression.name.text}`;
  }
  if (callee === null) return null;
  const paramNames = new Set(params.filter(p => ts.isIdentifier(p.name)).map(p => (p.name as ts.Identifier).text));
  if (!retExpr.arguments.every(a => isTrivialPassthroughArg(a, paramNames))) return null;
  return callee;
}

function findEnclosingReturnType(node: ts.Node): ts.TypeNode | undefined {
  let cur: ts.Node | undefined = node.parent;
  while (cur !== undefined && !ts.isFunctionLike(cur)) cur = cur.parent;
  return cur !== undefined && ts.isFunctionLike(cur) ? cur.type : undefined;
}

/** Pillar 2 (`W535`): flags adapter oracle echoing, hollow hooks, and boundary cast bypasses. */
export function analyzeTsAdapterHonesty(
  ctx: TargetAnalysisContext,
  codegenDirs: readonly string[],
  lockMap: ReadonlyMap<string, string> | null,
  sourceCache: TsSourceCache,
  diags: Diagnostic[],
): void {
  const mode = effectiveCodeHygieneMode(ctx.config.hygiene, 'chk_adapter_honesty', 'W535');
  if (mode === 'hygiene_off') return;
  const severity = mode === 'hygiene_error' ? 'error' : 'warning';
  const adapterCandidates = collectBoundAdapterCandidatePaths(ctx.program, false);
  const bindsFnExportsByFile = collectBindsFnExportsByFile(ctx);
  const owned = buildOwnedFolders(ctx);
  const domainTypes = collectDomainTypeNames(ctx);
  const testPatterns = ctx.config.hygiene.test_patterns;

  const emit = (file: string, normPath: string, line: number, symbol: string, verdict: string, msg: string, hint: string): void => {
    if (isCodeHygieneAllowlisted(ctx.config.hygiene.code_hygiene_allowlist, normPath, symbol, 'W535')) return;
    const content = ctx.files.find(f => toPosixPath(f.path) === normPath)?.content;
    if (content !== undefined && hasValidCanonAllowPragma(content, line, 'W535')) return;
    diags.push(
      attachCodeHygieneRatchetKey(
        makeDiagnostic('W535', file, makeSpan({ line, col: 1, offset: 0 }, { line, col: 1, offset: 0 }), msg, { severity, hint }),
        `W535|${normPath}|${symbol}|${verdict}`,
      ),
    );
  };

  for (const file of ctx.files) {
    if (!/\.(ts|tsx|mts|cts)$/.test(file.path)) continue;
    const normPath = toPosixPath(file.path);
    if (isGeneratedHygieneExempt(normPath, file.content, ctx.config, codegenDirs, lockMap)) continue;
    const isAdapterFile = adapterCandidates.has(normPath);
    const bindsFnExports = bindsFnExportsByFile.get(normPath);
    const isBindsFnFile = bindsFnExports !== undefined;
    const inAdapterOrBindsFile = isAdapterFile || isBindsFnFile;
    const isTest = testPatterns.some(pat => matchesGlobPattern(normPath, pat));
    const inOwnedProdFile = !isTest && findOwningArea(normPath, owned.entries) !== undefined;
    if (!inAdapterOrBindsFile && !inOwnedProdFile) continue;

    const sf = sourceCache.get(normPath, file.content);

    if (inAdapterOrBindsFile) {
      const ruleImports = new Set<string>();
      const ruleNsImports = new Set<string>();
      const forbidRulesImport = isAdapterFile || (isBindsFnFile && !inOwnedProdFile);
      for (const stmt of sf.statements) {
        let spec: string | null = null;
        let isExportReexp = false;
        const importedNames: string[] = [];
        const exportedAliases: string[] = [];
        if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier)) {
          if (stmt.importClause?.isTypeOnly) continue;
          spec = stmt.moduleSpecifier.text;
          const isRulesSpec = /\.rules\.canon(?:\.[mc]?[jt]s)?$/.test(spec);
          const nb = stmt.importClause?.namedBindings;
          if (nb && ts.isNamedImports(nb)) {
            for (const el of nb.elements) {
              if (!el.isTypeOnly) {
                importedNames.push((el.propertyName ?? el.name).text);
                if (isRulesSpec) ruleImports.add(el.name.text);
              }
            }
          } else if (nb && ts.isNamespaceImport(nb) && isRulesSpec) {
            ruleNsImports.add(nb.name.text);
          }
        } else if (ts.isExportDeclaration(stmt) && stmt.moduleSpecifier !== undefined && ts.isStringLiteral(stmt.moduleSpecifier)) {
          if (stmt.isTypeOnly) continue;
          isExportReexp = true;
          spec = stmt.moduleSpecifier.text;
          if (stmt.exportClause && ts.isNamedExports(stmt.exportClause)) {
            for (const el of stmt.exportClause.elements) {
              if (!el.isTypeOnly) {
                importedNames.push((el.propertyName ?? el.name).text);
                exportedAliases.push(el.name.text);
              }
            }
          }
        }
        if (spec === null) continue;
        const isRuleOrOracleFile = GENERATED_RULE_IMPORT_RE.test(spec);
        const isTypesOnlyFile = /\.types\.canon(?:\.[mc]?[jt]s)?$/.test(spec);
        if (!isRuleOrOracleFile || isTypesOnlyFile) continue;
        const line = ts.getLineAndCharacterOfPosition(sf, stmt.getStart(sf, false)).line + 1;
        const reexportsBoundRule =
          isExportReexp &&
          isBindsFnFile &&
          /\.rules\.canon/.test(spec) &&
          exportedAliases.some(alias => bindsFnExports?.has(alias) ?? false);
        const echoesOracle =
          forbidRulesImport || reexportsBoundRule
            ? /\.(?:rules|oracle)\.canon/.test(spec) || importedNames.some(n => ORACLE_SYMBOL_RE.test(n))
            : /\.oracle\.canon/.test(spec) || importedNames.some(n => ORACLE_SYMBOL_RE.test(n));
        if (echoesOracle) {
          const v = evaluateAdapterHonesty({
            inAdapterOrBindsFile: true,
            importsGeneratedOracleOrRules: true,
            hasHollowHookOrSwallowedErr: false,
            inOwnedProdFile,
            hasDomainCastOrUncheckedParse: false,
          });
          if (v === 'adapter_oracle_echo_w535') {
            emit(
              file.path,
              normPath,
              line,
              exportedAliases.find(a => bindsFnExports?.has(a)) ?? importedNames[0] ?? spec,
              v,
              reexportsBoundRule
                ? `Bound file directly re-exports generated Canon rule from "${spec}".`
                : `Adapter/binds file imports generated Canon oracle/rules from "${spec}".`,
              'Bind live production logic instead of echoing generated Canon rules or oracles.',
            );
          }
        }
      }

      // In `owns code` `binds_fn` files, forbid direct 1-call passthroughs to generated rules.
      if (isBindsFnFile && inOwnedProdFile && (ruleImports.size > 0 || ruleNsImports.size > 0) && bindsFnExports !== undefined) {
        for (const stmt of sf.statements) {
          const checkExport = (name: string, params: ts.NodeArray<ts.ParameterDeclaration>, body: ts.ConciseBody, node: ts.Node): void => {
            if (!bindsFnExports.has(name)) return;
            const target = matchDirectRulePassthrough(params, body, ruleImports, ruleNsImports);
            if (target === null) return;
            const line = ts.getLineAndCharacterOfPosition(sf, node.getStart(sf, false)).line + 1;
            emit(
              file.path,
              normPath,
              line,
              name,
              'adapter_oracle_echo_w535',
              `Bound export "${name}" is a direct 1-call passthrough to generated Canon rule "${target}".`,
              'Bind real production logic instead of wrapping a generated Canon rule as a circular binds_fn target.',
            );
          };
          if (ts.isFunctionDeclaration(stmt) && stmt.name !== undefined && stmt.body !== undefined) {
            checkExport(stmt.name.text, stmt.parameters, stmt.body, stmt);
          } else if (ts.isVariableStatement(stmt)) {
            for (const d of stmt.declarationList.declarations) {
              if (
                ts.isIdentifier(d.name) &&
                d.initializer !== undefined &&
                (ts.isArrowFunction(d.initializer) || ts.isFunctionExpression(d.initializer))
              ) {
                checkExport(d.name.text, d.initializer.parameters, d.initializer.body, d);
              }
            }
          }
        }
      }

      if (isAdapterFile) {
        const checkHook = (name: string, params: ts.NodeArray<ts.ParameterDeclaration>, body: ts.Node, node: ts.Node): void => {
          if (!ADAPTER_HOOK_NAMES.has(name)) return;
          const swallowed = hasSwallowedCatch(body);
          const driverParam = params.find(p => ts.isIdentifier(p.name) && p.name.text === 'driver');
          const ignoresDriver =
            driverParam !== undefined &&
            ts.isIdentifier(driverParam.name) &&
            (name === 'init' || name === 'hydrate' || name === 'step') &&
            !isIdentifierReferencedIn(driverParam.name.text, body);
          if (!swallowed && !ignoresDriver) return;
          const v = evaluateAdapterHonesty({
            inAdapterOrBindsFile: true,
            importsGeneratedOracleOrRules: false,
            hasHollowHookOrSwallowedErr: true,
            inOwnedProdFile,
            hasDomainCastOrUncheckedParse: false,
          });
          if (v === 'adapter_hollow_hook_w535') {
            const line = ts.getLineAndCharacterOfPosition(sf, node.getStart(sf, false)).line + 1;
            const detail = swallowed ? 'swallows errors in catch block' : 'ignores its "driver" parameter';
            emit(
              file.path,
              normPath,
              line,
              name,
              v,
              `Adapter hook "${name}" ${detail}.`,
              'Propagate errors cleanly and execute real driver operations inside adapter hooks.',
            );
          }
        };
        const walkAdapter = (n: ts.Node): void => {
          if (ts.isMethodDeclaration(n) && n.body !== undefined && ts.isIdentifier(n.name)) {
            checkHook(n.name.text, n.parameters, n.body, n);
          } else if (
            ts.isPropertyAssignment(n) &&
            ts.isIdentifier(n.name) &&
            (ts.isArrowFunction(n.initializer) || ts.isFunctionExpression(n.initializer))
          ) {
            checkHook(n.name.text, n.initializer.parameters, n.initializer.body, n);
          } else if (ts.isFunctionDeclaration(n) && n.body !== undefined && n.name !== undefined) {
            checkHook(n.name.text, n.parameters, n.body, n);
          }
          ts.forEachChild(n, walkAdapter);
        };
        walkAdapter(sf);
      }
    }

    if (inOwnedProdFile) {
      const checkBypass = (node: ts.Node, symbol: string, reason: string): void => {
        const v = evaluateAdapterHonesty({
          inAdapterOrBindsFile,
          importsGeneratedOracleOrRules: false,
          hasHollowHookOrSwallowedErr: false,
          inOwnedProdFile: true,
          hasDomainCastOrUncheckedParse: true,
        });
        if (v === 'boundary_cast_bypass_w535') {
          const line = ts.getLineAndCharacterOfPosition(sf, node.getStart(sf, false)).line + 1;
          emit(
            file.path,
            normPath,
            line,
            symbol,
            v,
            reason,
            `Validate via the generated decode${symbol}/assert${symbol} helper instead of casting.`,
          );
        }
      };

      const walkProd = (n: ts.Node, scopeTypes: Map<string, string>): void => {
        let nextScope = scopeTypes;
        if (ts.isFunctionLike(n)) {
          nextScope = new Map(scopeTypes);
          for (const p of n.parameters) {
            const pDom = typeNodeMentionsDomain(p.type, domainTypes);
            if (pDom !== null && ts.isIdentifier(p.name)) nextScope.set(p.name.text, pDom);
          }
        }
        if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name)) {
          const varDom = typeNodeMentionsDomain(n.type, domainTypes);
          if (varDom !== null) {
            nextScope.set(n.name.text, varDom);
            const init = n.initializer !== undefined ? unwrapExpr(n.initializer) : undefined;
            const isAlreadyCastToDomain =
              init !== undefined &&
              (ts.isAsExpression(init) || ts.isTypeAssertionExpression(init)) &&
              (typeNodeMentionsDomain(init.type, domainTypes) !== null || init.type.kind === ts.SyntaxKind.AnyKeyword);
            if (init !== undefined && !isAlreadyCastToDomain && isJsonParseCall(init)) {
              checkBypass(n, varDom, `Unchecked JSON.parse(...) assigned directly to domain type "${varDom}".`);
            }
          }
        }
        if (ts.isReturnStatement(n) && n.expression !== undefined) {
          const retExpr = unwrapExpr(n.expression);
          const isAlreadyCastToDomain =
            (ts.isAsExpression(retExpr) || ts.isTypeAssertionExpression(retExpr)) &&
            (typeNodeMentionsDomain(retExpr.type, domainTypes) !== null || retExpr.type.kind === ts.SyntaxKind.AnyKeyword);
          if (!isAlreadyCastToDomain && isJsonParseCall(retExpr)) {
            const retDom = typeNodeMentionsDomain(findEnclosingReturnType(n), domainTypes);
            if (retDom !== null) {
              checkBypass(n, retDom, `Unchecked JSON.parse(...) returned directly as domain type "${retDom}".`);
            }
          }
        }
        if (ts.isAsExpression(n) || ts.isTypeAssertionExpression(n)) {
          const dom = typeNodeMentionsDomain(n.type, domainTypes);
          const inner = unwrapExpr(n.expression);
          if (dom !== null) {
            if (isJsonParseCall(inner)) {
              checkBypass(n, dom, `Unchecked JSON.parse(...) cast directly to domain type "${dom}".`);
              return;
            }
            if (
              (ts.isAsExpression(inner) || ts.isTypeAssertionExpression(inner)) &&
              (inner.type.kind === ts.SyntaxKind.UnknownKeyword || inner.type.kind === ts.SyntaxKind.AnyKeyword)
            ) {
              const innerSrc = unwrapExpr(inner.expression);
              const srcDom = ts.isIdentifier(innerSrc) ? nextScope.get(innerSrc.text) : undefined;
              checkBypass(
                n,
                dom,
                `Unsafe double cast ("as unknown/any as ${dom}") bypasses Canon boundary validation${srcDom ? ` from "${srcDom}"` : ''}.`,
              );
              return;
            }
          } else if (
            (ts.isAsExpression(inner) || ts.isTypeAssertionExpression(inner)) &&
            (inner.type.kind === ts.SyntaxKind.UnknownKeyword || inner.type.kind === ts.SyntaxKind.AnyKeyword)
          ) {
            const innerSrc = unwrapExpr(inner.expression);
            const srcDom = ts.isIdentifier(innerSrc) ? nextScope.get(innerSrc.text) : undefined;
            if (srcDom !== undefined) {
              checkBypass(n, srcDom, `Unsafe double cast erases Canon domain type "${srcDom}" via "as unknown/any as ...".`);
              return;
            }
          }
          if (dom === null && n.type.kind === ts.SyntaxKind.AnyKeyword) {
            const srcDom = ts.isIdentifier(inner) ? nextScope.get(inner.text) : undefined;
            if (srcDom !== undefined) {
              checkBypass(n, srcDom, `Unsafe "as any" erases Canon domain type "${srcDom}".`);
              return;
            }
            let parent: ts.Node = n.parent;
            while (ts.isParenthesizedExpression(parent)) parent = parent.parent;
            const parentDom = ts.isVariableDeclaration(parent)
              ? typeNodeMentionsDomain(parent.type, domainTypes)
              : ts.isReturnStatement(parent)
                ? typeNodeMentionsDomain(findEnclosingReturnType(parent), domainTypes)
                : null;
            if (parentDom !== null) {
              checkBypass(n, parentDom, `Unsafe "as any" bypasses domain type "${parentDom}".`);
              return;
            }
          }
        }
        ts.forEachChild(n, child => walkProd(child, nextScope));
      };
      walkProd(sf, new Map());

      // Check @ts-ignore / @ts-expect-error via TS comment trivia (never string literals).
      const lines = file.content.split(/\r?\n/);
      const scanner = ts.createScanner(ts.ScriptTarget.Latest, false, ts.LanguageVariant.Standard, file.content);
      const checkedLines = new Set<number>();
      let tok = scanner.scan();
      while (tok !== ts.SyntaxKind.EndOfFileToken) {
        if (tok === ts.SyntaxKind.SingleLineCommentTrivia || tok === ts.SyntaxKind.MultiLineCommentTrivia) {
          const commentText = scanner.getTokenText();
          if (/@ts-(?:ignore|expect-error)/.test(commentText)) {
            const lineNum = ts.getLineAndCharacterOfPosition(sf, scanner.getTokenPos()).line + 1;
            if (!checkedLines.has(lineNum)) {
              checkedLines.add(lineNum);
              const nextLine = lines[lineNum] ?? '';
              const matched = [...domainTypes].find(dt => new RegExp(`\\b(?:${dt}|decode${dt}|assert${dt})\\b`).test(nextLine));
              if (matched !== undefined) {
                emit(
                  file.path,
                  normPath,
                  lineNum,
                  matched,
                  'boundary_cast_bypass_w535',
                  `TypeScript suppression comment hides a boundary check error on domain symbol "${matched}".`,
                  `Fix the type mismatch or validate via decode${matched}/assert${matched} instead of suppressing.`,
                );
              }
            }
          }
        }
        tok = scanner.scan();
      }
    }
  }
}
