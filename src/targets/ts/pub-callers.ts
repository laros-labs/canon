import ts from 'typescript';
import { disambiguateAppContractTypeNames, pascalAreaName } from '../../core/app-codec.ts';
import { getDeclName } from '../../core/ast.ts';
import { DEFAULT_TS_APP_FILE_SUFFIX, toCamelFunctionName, type TsAppUnusedPubMode } from '../../core/config-codegen.ts';
import { makeDiagnostic, type Diagnostic } from '../../core/diagnostics.ts';
import type { AreaEnv } from '../../core/env.ts';
import { getOrLowerArea } from '../../core/ir/lower.ts';
import { callableKey, type OrderedTypeEntry } from '../../core/ir/name-tables.ts';
import { matchesFolderPrefix, matchesGlobPattern, toPosixPath } from '../../core/paths.ts';
import { getSpanFile } from '../../core/span-files.ts';
import type { TargetAnalysisContext } from '../../core/target.ts';
import { tsAppUnusedPubPolicy, tsAppUnusedPubSubject } from './canon_typescript.rules.canon.ts';
import type { PubSurfaceKind } from './canon_typescript.types.canon.ts';
import { buildReservedPublicNamesWithCompanions } from './codegen/app-modular-catalog.ts';
import { isLocallyEmittedModularType } from './codegen/app-modular-imports.ts';
import { collectAreaPubSurface, resolveTsAppExportFilter } from './codegen/app-modular-pub.ts';
import { APP_CONTRACT_RESERVED_NAMES } from './codegen/app-rewrite.ts';
import { analyzeRowLevelAction } from './codegen/app-row-analysis.ts';
import { SHARED_RUNTIME_TYPES, SHARED_RUNTIME_VALUES } from './codegen/app-shared-runtime.ts';
import type { EnumCompanionNames } from './codegen/enum-companion-names.ts';
import { buildNameTables, sanitizeIdent, typeKey } from './codegen/names.ts';
import { isGeneratedHygieneExempt } from './hygiene-lock.ts';
import { computeReachableUsedTypes, type UsedPubSeed } from './pub-caller-reach.ts';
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

function addToAreaSet(map: Map<string, Set<string>>, areaName: string, symbolName: string): void {
  let set = map.get(areaName);
  if (set === undefined) {
    set = new Set<string>();
    map.set(areaName, set);
  }
  set.add(symbolName);
}

function recordSpecImports(
  filePath: string,
  content: string,
  modRx: RegExp,
  areas: ReadonlyMap<string, AreaEnv>,
  importedByArea: Map<string, Set<string>>,
  wildcardKeys: Set<string>,
  typeImportedByArea: Map<string, Set<string>>,
  typeWildcardKeys: Set<string>,
  sourceCache?: TsSourceCache,
): void {
  const sf =
    sourceCache !== undefined ? sourceCache.get(filePath, content) : ts.createSourceFile(filePath, content, ts.ScriptTarget.Latest, false);
  for (const stmt of sf.statements) {
    if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier)) {
      const m = modRx.exec(stmt.moduleSpecifier.text);
      if (m === null || !areas.has(m[1]!)) continue;
      const areaName = m[1]!;
      const kind = m[2]!;
      const stmtTypeOnly = stmt.importClause?.isTypeOnly === true;
      const bindings = stmt.importClause?.namedBindings;
      if (bindings === undefined) continue;
      if (ts.isNamespaceImport(bindings)) {
        typeWildcardKeys.add(`${areaName}:${kind}`);
        if (!stmtTypeOnly) wildcardKeys.add(`${areaName}:${kind}`);
      } else if (ts.isNamedImports(bindings)) {
        for (const el of bindings.elements) {
          const sym = (el.propertyName ?? el.name).text;
          addToAreaSet(typeImportedByArea, areaName, sym);
          if (!stmtTypeOnly && !el.isTypeOnly) addToAreaSet(importedByArea, areaName, sym);
        }
      }
    } else if (ts.isExportDeclaration(stmt) && stmt.moduleSpecifier !== undefined && ts.isStringLiteral(stmt.moduleSpecifier)) {
      const m = modRx.exec(stmt.moduleSpecifier.text);
      if (m === null || !areas.has(m[1]!)) continue;
      const areaName = m[1]!;
      const kind = m[2]!;
      const stmtTypeOnly = stmt.isTypeOnly === true;
      if (stmt.exportClause === undefined) {
        typeWildcardKeys.add(`${areaName}:${kind}`);
        if (!stmtTypeOnly) wildcardKeys.add(`${areaName}:${kind}`);
      } else if (ts.isNamedExports(stmt.exportClause)) {
        for (const el of stmt.exportClause.elements) {
          const sym = (el.propertyName ?? el.name).text;
          addToAreaSet(typeImportedByArea, areaName, sym);
          if (!stmtTypeOnly && !el.isTypeOnly) addToAreaSet(importedByArea, areaName, sym);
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
      if (m !== null && areas.has(m[1]!)) {
        wildcardKeys.add(`${m[1]}:${m[2]}`);
        typeWildcardKeys.add(`${m[1]}:${m[2]}`);
      }
    }
    ts.forEachChild(node, visitDynamic);
  };
  visitDynamic(sf);
}

function isTypeDirectlyImported(
  td: OrderedTypeEntry,
  areaName: string,
  typeImported: ReadonlySet<string> | undefined,
  companions: ReadonlyMap<string, EnumCompanionNames>,
): boolean {
  if (typeImported === undefined) return false;
  if (typeImported.has(td.tsName)) return true;
  if (td.areaName === areaName && (typeImported.has(`decode${td.tsName}`) || typeImported.has(`assert${td.tsName}`))) {
    return true;
  }
  const comp = companions.get(typeKey(td.areaName, td.origName));
  if (comp === undefined) return false;
  return (
    typeImported.has(comp.members) ||
    (comp.ordinal !== undefined && typeImported.has(comp.ordinal)) ||
    (comp.bottom !== undefined && typeImported.has(comp.bottom)) ||
    (comp.top !== undefined && typeImported.has(comp.top)) ||
    (comp.join !== undefined && typeImported.has(comp.join)) ||
    (comp.meet !== undefined && typeImported.has(comp.meet)) ||
    (comp.leq !== undefined && typeImported.has(comp.leq))
  );
}

interface AreaCallerState extends UsedPubSeed {
  readonly areaIgnored: boolean;
  readonly exportedRuleNames: ReadonlyMap<string, string>;
  readonly imported: ReadonlySet<string> | undefined;
  readonly hasRuleWildcard: boolean;
  readonly hasTypeWildcard: boolean;
  readonly hasQueryCaller: boolean;
  readonly localTypeTsNames: ReadonlyMap<string, string>;
}

/** Checks that `pub` rules, grids, actions, and types have at least one caller under configured `caller_roots`. */
export function analyzeUnusedPubCallers(
  ctx: TargetAnalysisContext,
  codegenDirs: readonly string[],
  lockMap: ReadonlyMap<string, string> | null,
  diags: Diagnostic[],
  sourceCache?: TsSourceCache,
): void {
  const tsAppCfg = ctx.config.codegen.ts?.features?.includes('app') ? ctx.config.codegen.ts : undefined;
  const mode = tsAppCfg?.unused_pub ?? 'off';
  if (mode === 'off') return;

  const callerRoots = tsAppCfg?.caller_roots !== undefined && tsAppCfg.caller_roots.length > 0 ? tsAppCfg.caller_roots : ['src'];
  const ignoredAreas = new Set(tsAppCfg?.unused_pub_ignore_areas ?? []);
  const fileSuffix = tsAppCfg?.file_suffix ?? DEFAULT_TS_APP_FILE_SUFFIX;
  const fnCase = tsAppCfg?.function_case ?? 'snake';
  const modRx = buildGeneratedModuleRegex(fileSuffix);

  const importedByArea = new Map<string, Set<string>>();
  const wildcardKeys = new Set<string>();
  const typeImportedByArea = new Map<string, Set<string>>();
  const typeWildcardKeys = new Set<string>();
  for (const file of ctx.files) {
    const normPath = toPosixPath(file.path);
    if (isGeneratedHygieneExempt(normPath, file.content, ctx.config, codegenDirs, lockMap)) continue;
    if (ctx.config.hygiene.test_patterns.some(pat => matchesGlobPattern(normPath, pat))) continue;
    if (!callerRoots.some(root => matchesFolderPrefix(normPath, root))) continue;
    recordSpecImports(
      file.path,
      file.content,
      modRx,
      ctx.program.areas,
      importedByArea,
      wildcardKeys,
      typeImportedByArea,
      typeWildcardKeys,
      sourceCache,
    );
  }

  const areaStates: AreaCallerState[] = [];
  for (const area of ctx.program.areaOrder) {
    const areaIgnored = ignoredAreas.has(area.areaName);
    const irArea = getOrLowerArea(area, ctx.program);
    const pubSurface = collectAreaPubSurface(area);
    const filtered = resolveTsAppExportFilter(tsAppCfg?.exports, pubSurface.areaHasPub);
    const tables = buildNameTables(area, ctx.program, irArea);
    const areaPascal = pascalAreaName(area.areaName);
    const baseReserved = new Set<string>([
      ...APP_CONTRACT_RESERVED_NAMES,
      ...SHARED_RUNTIME_TYPES,
      ...SHARED_RUNTIME_VALUES,
      `${areaPascal}State`,
      `${areaPascal}Handlers`,
      `${areaPascal}StepOutcome`,
    ]);
    const wireRes = disambiguateAppContractTypeNames(tables.orderedTypes, baseReserved);
    const disambigTables = { ...tables, orderedTypes: wireRes.orderedTypes };
    const { reserved: usedRuleNames, companions } = buildReservedPublicNamesWithCompanions(area.areaName, disambigTables);
    const exportedRuleNames = new Map<string, string>();
    for (const r of tables.rulesToEmit) {
      const isReader = tables.isReaderByKey.get(callableKey(r.irRule.area, r.irRule.name)) ?? r.irRule.purity === 'state_reader';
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
    const typeImported = typeImportedByArea.get(area.areaName);
    const hasRuleWildcard = wildcardKeys.has(`${area.areaName}:rules`) || wildcardKeys.has(`${area.areaName}:contract`);
    const hasActionWildcard =
      wildcardKeys.has(`${area.areaName}:transitions`) ||
      wildcardKeys.has(`${area.areaName}:machine`) ||
      wildcardKeys.has(`${area.areaName}:contract`);
    const hasTypesWildcard = typeWildcardKeys.has(`${area.areaName}:types`);
    const hasContractWildcard = typeWildcardKeys.has(`${area.areaName}:contract`);
    const hasTypeWildcard = hasTypesWildcard || hasContractWildcard;
    const hasMachineCaller =
      hasActionWildcard ||
      typeImported?.has(`${areaPascal}Handlers`) === true ||
      (imported !== undefined &&
        (imported.has(`step${areaPascal}Action`) ||
          imported.has(`dispatch${areaPascal}Action`) ||
          imported.has(`canRun${areaPascal}Action`) ||
          imported.has(`check${areaPascal}Invariants`) ||
          imported.has(`createInitial${areaPascal}State`) ||
          imported.has(`${areaPascal}Handlers`)));
    const hasQueryCaller =
      hasActionWildcard || (imported !== undefined && (imported.has(`run${areaPascal}Query`) || imported.has('decodeQueryInput')));

    const usedRules = new Set<string>();
    const usedActions = new Set<string>();
    const usedQueries = new Set<string>();
    for (const decl of area.spec.decls) {
      if (!('isPub' in decl) || decl.isPub !== true) continue;
      const declName = getDeclName(decl);
      if (declName === undefined) continue;
      if (decl.kind === 'RuleDecl' || decl.kind === 'GridDecl') {
        const expName =
          exportedRuleNames.get(declName) ?? (fnCase === 'camel' ? toCamelFunctionName(sanitizeIdent(declName)) : sanitizeIdent(declName));
        if (hasRuleWildcard || (imported?.has(expName) ?? false)) usedRules.add(declName);
      } else if (decl.kind === 'ActionDecl') {
        const irAct = irArea.actions.find(a => a.name === declName);
        const isRow = irAct !== undefined && analyzeRowLevelAction(irAct, area, ctx.program).eligible;
        const trName = fnCase === 'camel' ? toCamelFunctionName(`transition_${declName}`) : `transition_${sanitizeIdent(declName)}`;
        if (hasMachineCaller || (isRow && (imported?.has(trName) ?? false))) usedActions.add(declName);
      } else if (decl.kind === 'QueryDecl' && hasQueryCaller) {
        usedQueries.add(declName);
      }
    }

    const directTypeKeys = new Set<string>();
    const localTypeTsNames = new Map<string, string>();
    for (const td of disambigTables.orderedTypes) {
      const k = typeKey(td.areaName, td.origName);
      if (td.areaName === area.areaName) localTypeTsNames.set(td.origName, td.tsName);
      const wildcardCovers =
        hasContractWildcard ||
        (hasTypesWildcard && (tsAppCfg?.runtime === 'inline' || isLocallyEmittedModularType(td, area.areaName, ctx.program)));
      if (wildcardCovers || isTypeDirectlyImported(td, area.areaName, typeImported, companions)) directTypeKeys.add(k);
    }
    if (hasTypeWildcard) {
      for (const pubTypeName of pubSurface.pubTypes) directTypeKeys.add(typeKey(area.areaName, pubTypeName));
    }

    areaStates.push({
      area,
      irArea,
      areaIgnored,
      exportedRuleNames,
      imported,
      hasRuleWildcard,
      hasTypeWildcard,
      hasMachineCaller,
      hasQueryCaller,
      directTypeKeys,
      usedRules,
      usedActions,
      usedQueries,
      localTypeTsNames,
    });
  }

  const reachableUsedTypes = computeReachableUsedTypes(ctx.program, areaStates);
  const rootList = callerRoots.join(', ');
  for (const state of areaStates) {
    const {
      area,
      irArea,
      areaIgnored,
      exportedRuleNames,
      imported,
      hasRuleWildcard,
      hasTypeWildcard,
      hasMachineCaller,
      hasQueryCaller,
      localTypeTsNames,
    } = state;
    const areaPascal = pascalAreaName(area.areaName);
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
              : decl.kind === 'QueryDecl'
                ? 'pub_query_kind'
                : 'pub_type_kind';
      if (!tsAppUnusedPubSubject(subjectKind)) continue;

      let hasCaller = true;
      let msg = '';
      if (decl.kind === 'RuleDecl' || decl.kind === 'GridDecl') {
        const irRule = irArea.rulesByName.get(declName);
        if (irRule?.purity === 'state_reader') continue;
        const expName =
          exportedRuleNames.get(declName) ?? (fnCase === 'camel' ? toCamelFunctionName(sanitizeIdent(declName)) : sanitizeIdent(declName));
        hasCaller = hasRuleWildcard || (imported?.has(expName) ?? false);
        const label = `${decl.kind === 'GridDecl' ? 'grid' : 'rule'} "${declName}" (exported as "${expName}")`;
        msg = `Public ${label} in area "${area.areaName}" has no callers under [${rootList}].`;
      } else if (decl.kind === 'ActionDecl') {
        const irAct = irArea.actions.find(a => a.name === declName);
        const isRow = irAct !== undefined && analyzeRowLevelAction(irAct, area, ctx.program).eligible;
        const trName = fnCase === 'camel' ? toCamelFunctionName(`transition_${declName}`) : `transition_${sanitizeIdent(declName)}`;
        hasCaller = hasMachineCaller || (isRow && (imported?.has(trName) ?? false));
        msg = `Public action "${declName}" in area "${area.areaName}" has no callers under [${rootList}].`;
      } else if (decl.kind === 'QueryDecl') {
        hasCaller = hasQueryCaller;
        msg = `Public query "${declName}" in area "${area.areaName}" has no callers under [${rootList}]; call run${areaPascal}Query or remove pub from the declaration.`;
      } else {
        const expName = localTypeTsNames.get(declName) ?? sanitizeIdent(declName);
        hasCaller = hasTypeWildcard || reachableUsedTypes.has(typeKey(area.areaName, declName));
        if (!hasCaller && decl.kind === 'EnumDecl') {
          for (const sub of decl.subDecls) {
            if (sub.kind === 'subset') {
              if (reachableUsedTypes.has(typeKey(area.areaName, sub.name.name))) hasCaller = true;
            } else {
              for (const arm of sub.arms) {
                if (reachableUsedTypes.has(typeKey(area.areaName, arm.name.name))) hasCaller = true;
              }
            }
          }
        }
        msg = `Public type "${declName}" (exported as "${expName}") in area "${area.areaName}" has no callers under [${rootList}]; import it or remove pub from the declaration.`;
      }

      const verdict = resolveUnusedPubVerdict(mode, areaIgnored, hasCaller);
      if (verdict === 'unused_pub_ok') continue;
      const diagFile = getSpanFile(decl.span) ?? area.file;
      diags.push(
        makeDiagnostic(verdict === 'unused_pub_e518' ? 'E518' : 'W518', diagFile, decl.span, msg, {
          severity: verdict === 'unused_pub_e518' ? 'error' : 'warning',
        }),
      );
    }
  }
}
