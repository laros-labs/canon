import ts from 'typescript';
import { pascalAreaName } from '../../core/app-codec.ts';
import { getDeclName } from '../../core/ast.ts';
import {
  DEFAULT_TS_APP_FILE_SUFFIX,
  toCamelFunctionName,
  type TsAppUnusedPubMode,
} from '../../core/config-codegen.ts';
import { makeDiagnostic, type Diagnostic } from '../../core/diagnostics.ts';
import type { AreaEnv } from '../../core/env.ts';
import { getOrLowerArea } from '../../core/ir/lower.ts';
import { callableKey } from '../../core/ir/name-tables.ts';
import { matchesFolderPrefix, matchesGlobPattern, toPosixPath } from '../../core/paths.ts';
import { getSpanFile } from '../../core/span-files.ts';
import type { TargetAnalysisContext } from '../../core/target.ts';
import { tsAppUnusedPubPolicy, tsAppUnusedPubSubject } from './canon_typescript.rules.canon.ts';
import type { PubSurfaceKind } from './canon_typescript.types.canon.ts';
import { buildReservedPublicNames } from './codegen/app-modular-catalog.ts';
import { collectAreaPubSurface, resolveTsAppExportFilter } from './codegen/app-modular-pub.ts';
import { analyzeRowLevelAction } from './codegen/app-row-analysis.ts';
import { buildNameTables, sanitizeIdent } from './codegen/names.ts';
import { isGeneratedHygieneExempt } from './hygiene-lock.ts';
import type { TsSourceCache } from './ts-source-cache.ts';

function escapeRegex(raw: string): string {
  return raw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function buildGeneratedModuleRegex(fileSuffix: string): RegExp {
  const extMatch = /\.(ts|mts|cts|tsx)$/.exec(fileSuffix);
  if (extMatch === null) {
    return new RegExp(`(?:^|/)([A-Za-z0-9_]+)\\.(rules|transitions|contract|machine|types)${escapeRegex(fileSuffix)}$`);
  }
  const stem = fileSuffix.slice(0, extMatch.index);
  const jsExt = extMatch[1] === 'mts' ? '.mjs' : extMatch[1] === 'cts' ? '.cjs' : extMatch[1] === 'tsx' ? '.jsx' : '.js';
  const suffixAlt = `(?:${escapeRegex(fileSuffix)}|${escapeRegex(stem + jsExt)}|${escapeRegex(stem)})`;
  return new RegExp(`(?:^|/)([A-Za-z0-9_]+)\\.(rules|transitions|contract|machine|types)${suffixAlt}$`);
}

function resolveUnusedPubVerdict(
  mode: TsAppUnusedPubMode,
  areaIgnored: boolean,
  hasCaller: boolean,
): 'unused_pub_ok' | 'unused_pub_w518' | 'unused_pub_e518' {
  const mapped = mode === 'off' ? 'unused_pub_off' : mode === 'warn' ? 'unused_pub_warn' : 'unused_pub_error';
  return tsAppUnusedPubPolicy(mapped, areaIgnored, hasCaller);
}

function recordSpecImports(
  filePath: string,
  content: string,
  modRx: RegExp,
  areas: ReadonlyMap<string, AreaEnv>,
  importedByArea: Map<string, Set<string>>,
  wildcardKeys: Set<string>,
  sourceCache?: TsSourceCache,
): void {
  const sf =
    sourceCache !== undefined
      ? sourceCache.get(filePath, content)
      : ts.createSourceFile(filePath, content, ts.ScriptTarget.Latest, false);
  const getSet = (areaName: string): Set<string> => {
    let s = importedByArea.get(areaName);
    if (s === undefined) {
      s = new Set<string>();
      importedByArea.set(areaName, s);
    }
    return s;
  };
  for (const stmt of sf.statements) {
    if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier)) {
      if (stmt.importClause?.isTypeOnly === true) continue;
      const m = modRx.exec(stmt.moduleSpecifier.text);
      if (m === null || !areas.has(m[1]!)) continue;
      const areaName = m[1]!;
      const kind = m[2]!;
      const bindings = stmt.importClause?.namedBindings;
      if (bindings === undefined) continue;
      if (ts.isNamespaceImport(bindings)) {
        wildcardKeys.add(`${areaName}:${kind}`);
      } else if (ts.isNamedImports(bindings)) {
        const set = getSet(areaName);
        for (const el of bindings.elements) {
          if (!el.isTypeOnly) set.add((el.propertyName ?? el.name).text);
        }
      }
    } else if (
      ts.isExportDeclaration(stmt) &&
      stmt.moduleSpecifier !== undefined &&
      ts.isStringLiteral(stmt.moduleSpecifier)
    ) {
      if (stmt.isTypeOnly === true) continue;
      const m = modRx.exec(stmt.moduleSpecifier.text);
      if (m === null || !areas.has(m[1]!)) continue;
      const areaName = m[1]!;
      const kind = m[2]!;
      if (stmt.exportClause === undefined) {
        wildcardKeys.add(`${areaName}:${kind}`);
      } else if (ts.isNamedExports(stmt.exportClause)) {
        const set = getSet(areaName);
        for (const el of stmt.exportClause.elements) {
          if (!el.isTypeOnly) set.add((el.propertyName ?? el.name).text);
        }
      }
    }
  }
  const visitDynamic = (node: ts.Node): void => {
    if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments.length >= 1 &&
      ts.isStringLiteralLike(node.arguments[0]!)
    ) {
      const m = modRx.exec(node.arguments[0].text);
      if (m !== null && areas.has(m[1]!)) wildcardKeys.add(`${m[1]}:${m[2]}`);
    }
    ts.forEachChild(node, visitDynamic);
  };
  visitDynamic(sf);
}

/** Checks that `pub` pure rules, grids, and actions have at least one caller under configured `caller_roots`. */
export function analyzeUnusedPubCallers(
  ctx: TargetAnalysisContext,
  codegenDirs: readonly string[],
  lockMap: ReadonlyMap<string, string> | null,
  diags: Diagnostic[],
  sourceCache?: TsSourceCache,
): void {
  const tsAppCfg = ctx.config.codegen.ts_app;
  const mode = tsAppCfg?.unused_pub ?? 'off';
  if (mode === 'off') return;

  const callerRoots =
    tsAppCfg?.caller_roots !== undefined && tsAppCfg.caller_roots.length > 0 ? tsAppCfg.caller_roots : ['src'];
  const ignoredAreas = new Set(tsAppCfg?.unused_pub_ignore_areas ?? []);
  const fileSuffix = tsAppCfg?.file_suffix ?? DEFAULT_TS_APP_FILE_SUFFIX;
  const fnCase = tsAppCfg?.function_case ?? 'snake';
  const modRx = buildGeneratedModuleRegex(fileSuffix);

  const importedByArea = new Map<string, Set<string>>();
  const wildcardKeys = new Set<string>();
  for (const file of ctx.files) {
    const normPath = toPosixPath(file.path);
    if (isGeneratedHygieneExempt(normPath, file.content, ctx.config, codegenDirs, lockMap)) continue;
    if (ctx.config.hygiene.test_patterns.some((pat) => matchesGlobPattern(normPath, pat))) continue;
    if (!callerRoots.some((root) => matchesFolderPrefix(normPath, root))) continue;
    recordSpecImports(file.path, file.content, modRx, ctx.program.areas, importedByArea, wildcardKeys, sourceCache);
  }

  const rootList = callerRoots.join(', ');
  for (const area of ctx.program.areaOrder) {
    const areaIgnored = ignoredAreas.has(area.areaName);
    const irArea = getOrLowerArea(area, ctx.program);
    const pubSurface = collectAreaPubSurface(area);
    const filtered = resolveTsAppExportFilter(tsAppCfg?.exports, pubSurface.areaHasPub);
    const tables = buildNameTables(area, ctx.program, irArea);
    const usedRuleNames = buildReservedPublicNames(area.areaName, tables);
    const exportedRuleNames = new Map<string, string>();
    for (const r of tables.rulesToEmit) {
      const isReader = tables.isReaderByKey.get(callableKey(r.irRule.area, r.irRule.name)) ?? (r.irRule.purity === 'state_reader');
      if (isReader || r.irRule.area !== area.areaName || r.exportedName === null) continue;
      if (filtered && !pubSurface.pubRules.has(r.irRule.name)) continue;
      let pubName = fnCase === 'camel' ? toCamelFunctionName(r.exportedName) : r.exportedName;
      if (usedRuleNames.has(pubName)) {
        pubName = `${pubName}_rule`;
        while (usedRuleNames.has(pubName)) pubName += '_';
      }
      usedRuleNames.add(pubName);
      exportedRuleNames.set(r.irRule.name, pubName);
    }

    const imported = importedByArea.get(area.areaName);
    const hasRuleWildcard = wildcardKeys.has(`${area.areaName}:rules`) || wildcardKeys.has(`${area.areaName}:contract`);
    const hasActionWildcard =
      wildcardKeys.has(`${area.areaName}:transitions`) ||
      wildcardKeys.has(`${area.areaName}:machine`) ||
      wildcardKeys.has(`${area.areaName}:contract`);
    const areaPascal = pascalAreaName(area.areaName);
    const hasMachineCaller =
      hasActionWildcard ||
      (imported !== undefined &&
        (imported.has(`step${areaPascal}Action`) ||
          imported.has(`dispatch${areaPascal}Action`) ||
          imported.has(`${areaPascal}Handlers`)));

    for (const decl of area.spec.decls) {
      if (!('isPub' in decl) || decl.isPub !== true) continue;
      const declName = getDeclName(decl);
      if (declName === undefined) continue;

      const subjectKind: PubSurfaceKind =
        decl.kind === 'GridDecl'
          ? 'pub_grid_kind'
          : decl.kind === 'RuleDecl'
            ? 'pub_rule_kind'
            : decl.kind === 'ActionDecl'
              ? 'pub_action_kind'
              : 'pub_type_kind';
      if (!tsAppUnusedPubSubject(subjectKind)) continue;

      let hasCaller = true;
      let label = declName;
      if (decl.kind === 'RuleDecl' || decl.kind === 'GridDecl') {
        const irRule = irArea.rulesByName.get(declName);
        if (irRule?.purity === 'state_reader') continue;
        const expName =
          exportedRuleNames.get(declName) ??
          (fnCase === 'camel' ? toCamelFunctionName(sanitizeIdent(declName)) : sanitizeIdent(declName));
        hasCaller = hasRuleWildcard || (imported?.has(expName) ?? false);
        label = `${decl.kind === 'GridDecl' ? 'grid' : 'rule'} "${declName}" (exported as "${expName}")`;
      } else if (decl.kind === 'ActionDecl') {
        const irAct = irArea.actions.find((a) => a.name === declName);
        const isRow = irAct !== undefined && analyzeRowLevelAction(irAct, area, ctx.program).eligible;
        const trName =
          fnCase === 'camel' ? toCamelFunctionName(`transition_${declName}`) : `transition_${sanitizeIdent(declName)}`;
        hasCaller = hasMachineCaller || (isRow && (imported?.has(trName) ?? false));
        label = `action "${declName}"`;
      } else {
        continue;
      }

      const verdict = resolveUnusedPubVerdict(mode, areaIgnored, hasCaller);
      if (verdict === 'unused_pub_ok') continue;
      const diagFile = getSpanFile(decl.span) ?? area.file;
      diags.push(
        makeDiagnostic(
          verdict === 'unused_pub_e518' ? 'E518' : 'W518',
          diagFile,
          decl.span,
          `Public ${label} in area "${area.areaName}" has no callers under [${rootList}].`,
          { severity: verdict === 'unused_pub_e518' ? 'error' : 'warning' },
        ),
      );
    }
  }
}
