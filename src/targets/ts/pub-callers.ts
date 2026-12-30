import { disambiguateAppContractTypeNames, pascalAreaName } from '../../core/app-codec.ts';
import { getDeclName } from '../../core/ast.ts';
import {
  DEFAULT_JS_FILE_SUFFIX,
  DEFAULT_JS_ZOD_FILE_SUFFIX,
  DEFAULT_TS_APP_FILE_SUFFIX,
  DEFAULT_TS_ZOD_FILE_SUFFIX,
  toCamelFunctionName,
  type TsAppUnusedPubMode,
} from '../../core/config-codegen.ts';
import { resolvePresetUnusedPubMode } from '../../core/config-hygiene.ts';
import { makeDiagnostic, type Diagnostic } from '../../core/diagnostics.ts';
import { isExternalArea } from '../../core/env.ts';
import { collectUnboundResultActionErrors, collectWorkflowDeps, collectWorkflowTypes, snakeToPascal } from '../../core/emitter-sdk.ts';
import { formatPortSymbols } from '../../core/glue/port-codegen-plan.ts';
import { collectAreaPubDeclsAndMixinEdges, collectTransitiveViewTypeKeys, getViewProjectionSymbols } from '../../core/pub-inventory.ts';
import { getOrLowerArea } from '../../core/ir/lower.ts';
import { matchesFolderPrefix, matchesGlobPattern, toPosixPath } from '../../core/paths.ts';
import { getSpanFile } from '../../core/span-files.ts';
import type { TargetAnalysisContext } from '../../core/target.ts';
import { forEachSemType, type SemType } from '../../core/types.ts';
import { tsAppUnusedPubPolicy, tsAppUnusedPubSubject } from './canon_typescript.rules.canon.ts';
import type { PubSurfaceKind } from './canon_typescript.types.canon.ts';
import { buildReservedPublicNamesWithCompanions } from './codegen/app-modular-catalog.ts';
import { assignExportedRuleNames } from './codegen/dep-external.ts';
import { isLocallyEmittedModularType } from './codegen/app-modular-imports.ts';
import { collectAreaPubSurface, resolveTsAppExportFilter } from './codegen/app-modular-pub.ts';
import { APP_CONTRACT_RESERVED_NAMES } from './codegen/app-rewrite.ts';
import { analyzeRowLevelAction } from './codegen/app-row-analysis.ts';
import { SHARED_RUNTIME_TYPES, SHARED_RUNTIME_VALUES } from './codegen/app-shared-runtime.ts';
import { buildNameTables, sanitizeIdent, typeKey } from './codegen/names.ts';
import { isGeneratedHygieneExempt } from './hygiene-lock.ts';
import { buildGeneratedModuleRegex, buildZodModuleRegexes, isTypeDirectlyImported, recordSpecImports } from './pub-caller-imports.ts';
import { collectTypeExprRefs, computeReachableUsedTypes, type UsedPubSeed } from '../../core/pub-reach.ts';
import type { TsFamilyTargetFlavor } from './target-match.ts';
import type { TsSourceCache } from './ts-source-cache.ts';

function resolveUnusedPubVerdict(
  mode: TsAppUnusedPubMode,
  areaIgnored: boolean,
  hasCaller: boolean,
): 'unused_pub_ok' | 'unused_pub_w518' | 'unused_pub_e518' {
  const mapped = mode === 'off' ? 'unused_pub_off' : mode === 'warn' ? 'unused_pub_warn' : 'unused_pub_error';
  return tsAppUnusedPubPolicy(mapped, areaIgnored, hasCaller);
}

function collectSemTypeKeys(t: SemType, out: Set<string>): void {
  forEachSemType(
    t,
    node => {
      if (node.kind === 'subset') {
        out.add(typeKey(node.area, node.name));
        out.add(typeKey(node.parentEnum.area, node.parentEnum.name));
        return;
      }
      if (node.kind === 'record') {
        if (node.area !== undefined && node.name !== undefined) out.add(typeKey(node.area, node.name));
        return;
      }
      if (
        node.kind === 'enum' ||
        node.kind === 'lattice' ||
        node.kind === 'opaque' ||
        node.kind === 'atom' ||
        node.kind === 'union' ||
        node.kind === 'entity' ||
        node.kind === 'refined_alias'
      ) {
        out.add(typeKey(node.area, node.name));
      }
    },
    { enterNamedRecord: true, enterUnion: true, enterEntity: true },
  );
}

interface AreaCallerState extends UsedPubSeed {
  readonly areaIgnored: boolean;
  readonly exportedRuleNames: ReadonlyMap<string, string>;
  readonly imported: ReadonlySet<string> | undefined;
  readonly hasRuleWildcard: boolean;
  readonly hasWorkflowWildcard: boolean;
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
  targetFlavor: TsFamilyTargetFlavor = 'typescript',
): void {
  const jsCfg = ctx.config.codegen.js;
  const appCfg =
    targetFlavor === 'javascript'
      ? jsCfg !== undefined && (jsCfg.features === undefined || jsCfg.features.includes('app'))
        ? jsCfg
        : undefined
      : ctx.config.codegen.ts?.features?.includes('app')
        ? ctx.config.codegen.ts
        : undefined;
  const mode = resolvePresetUnusedPubMode(ctx.config.hygiene, appCfg !== undefined, appCfg?.unused_pub);
  if (mode === 'off') return;

  const callerRoots = appCfg?.caller_roots !== undefined && appCfg.caller_roots.length > 0 ? appCfg.caller_roots : ['src'];
  const ignoredAreas = new Set(appCfg?.unused_pub_ignore_areas ?? []);
  const fileSuffix =
    appCfg?.file_suffix ?? (targetFlavor === 'javascript' ? DEFAULT_JS_FILE_SUFFIX : DEFAULT_TS_APP_FILE_SUFFIX);
  const fnCase = appCfg?.function_case ?? (targetFlavor === 'javascript' ? 'camel' : 'snake');
  const modRx = buildGeneratedModuleRegex(fileSuffix);
  const zodRxs = buildZodModuleRegexes(
    fileSuffix,
    targetFlavor === 'javascript' ? DEFAULT_JS_ZOD_FILE_SUFFIX : DEFAULT_TS_ZOD_FILE_SUFFIX,
    appCfg?.validator_file_suffix,
  );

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
      zodRxs,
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
    if (isExternalArea(area)) continue;
    const areaIgnored = ignoredAreas.has(area.areaName);
    const irArea = getOrLowerArea(area, ctx.program);
    const pubSurface = collectAreaPubSurface(area);
    const filtered = resolveTsAppExportFilter(appCfg?.exports, pubSurface.areaHasPub);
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
    const exportedRuleNames = assignExportedRuleNames(
      tables,
      area.areaName,
      usedRuleNames,
      fnCase,
      ruleName => !(filtered && !pubSurface.pubRules.has(ruleName)),
    );

    const imported = importedByArea.get(area.areaName);
    const typeImported = typeImportedByArea.get(area.areaName);
    const hasRuleWildcard = wildcardKeys.has(`${area.areaName}:rules`) || wildcardKeys.has(`${area.areaName}:contract`);
    const hasWorkflowWildcard = wildcardKeys.has(`${area.areaName}:workflows`) || wildcardKeys.has(`${area.areaName}:contract`);
    const hasActionWildcard =
      wildcardKeys.has(`${area.areaName}:transitions`) ||
      wildcardKeys.has(`${area.areaName}:machine`) ||
      wildcardKeys.has(`${area.areaName}:contract`);
    const hasTypesWildcard = typeWildcardKeys.has(`${area.areaName}:types`);
    const hasContractWildcard = typeWildcardKeys.has(`${area.areaName}:contract`);
    const hasZodWildcard = typeWildcardKeys.has(`${area.areaName}:zod`);
    const hasPortsWildcard = wildcardKeys.has(`${area.areaName}:ports`) || typeWildcardKeys.has(`${area.areaName}:ports`);
    const hasExternsWildcard = wildcardKeys.has(`${area.areaName}:externs`) || typeWildcardKeys.has(`${area.areaName}:externs`);
    const hasTypeWildcard = hasTypesWildcard || hasContractWildcard || hasZodWildcard;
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
    const usedPorts = new Set<string>();
    const usedExterns = new Set<string>();
    const directTypeKeys = new Set<string>();
    for (const decl of area.spec.decls) {
      const declName = getDeclName(decl);
      if (declName === undefined) continue;
      if (decl.kind === 'PortDecl') {
        const portSyms = formatPortSymbols(declName).allTsSymbols;
        if (hasPortsWildcard || portSyms.some(sym => (typeImported?.has(sym) ?? false) || (imported?.has(sym) ?? false))) {
          usedPorts.add(declName);
        }
        continue;
      }
      if (decl.kind === 'ExternFnDecl') {
        const camelName = toCamelFunctionName(sanitizeIdent(declName));
        if (
          hasExternsWildcard ||
          (typeImported?.has(`${areaPascal}Externs`) ?? false) ||
          (imported?.has(`createGuarded${areaPascal}Externs`) ?? false) ||
          (imported?.has(declName) ?? false) ||
          (imported?.has(camelName) ?? false)
        ) {
          usedExterns.add(declName);
        }
        continue;
      }
      if (!('isPub' in decl) || decl.isPub !== true) continue;
      if (decl.kind === 'RuleDecl' || decl.kind === 'GridDecl') {
        const expName =
          exportedRuleNames.get(declName) ?? (fnCase === 'camel' ? toCamelFunctionName(sanitizeIdent(declName)) : sanitizeIdent(declName));
        if (hasRuleWildcard || (imported?.has(expName) ?? false)) usedRules.add(declName);
      } else if (decl.kind === 'WorkflowDecl') {
        const runnerName = `run${snakeToPascal(declName)}`;
        if (hasWorkflowWildcard || (imported?.has(runnerName) ?? false)) {
          const enqueueDirect = (k: string): void => {
            directTypeKeys.add(k);
          };
          for (const p of decl.params) collectTypeExprRefs(p.type, area, enqueueDirect);
          collectTypeExprRefs(decl.returnType, area, enqueueDirect);
          const irWf = irArea.workflows?.find(w => w.name === declName);
          if (irWf !== undefined) {
            const wfTypes: SemType[] = [
              ...collectWorkflowTypes([irWf]),
              ...irWf.params.map(p => p.type),
              irWf.returnType,
              ...irWf.refuses.map(r => r.error.type),
            ];
            collectUnboundResultActionErrors(irWf.body, wfTypes);
            const wfDeps = collectWorkflowDeps(irWf, area.areaName);
            for (const r of wfDeps.rules.values()) {
              if (r.area === area.areaName) usedRules.add(r.name);
            }
            for (const a of wfDeps.actions.values()) {
              if (a.area === area.areaName) usedActions.add(a.name);
            }
            for (const q of wfDeps.queries.values()) {
              if (q.area === area.areaName) usedQueries.add(q.name);
            }
            for (const p of wfDeps.ports.values()) {
              if (p.area === area.areaName && p.port !== undefined) usedPorts.add(p.port);
            }
            for (const bucket of [wfDeps.actions, wfDeps.queries, wfDeps.ports]) {
              for (const sig of bucket.values()) {
                wfTypes.push(...sig.argTypes, sig.resultType);
              }
            }
            for (const sf of wfDeps.stateFields.values()) wfTypes.push(sf.type);
            for (const t of wfTypes) collectSemTypeKeys(t, directTypeKeys);
          }
        }
      } else if (decl.kind === 'ActionDecl') {
        const irAct = irArea.actions.find(a => a.name === declName);
        const isRow = irAct !== undefined && analyzeRowLevelAction(irAct, area, ctx.program).eligible;
        const trName = fnCase === 'camel' ? toCamelFunctionName(`transition_${declName}`) : `transition_${sanitizeIdent(declName)}`;
        if (hasMachineCaller || (isRow && (imported?.has(trName) ?? false))) usedActions.add(declName);
      } else if (decl.kind === 'QueryDecl' && hasQueryCaller) {
        usedQueries.add(declName);
      }
    }

    const localTypeTsNames = new Map<string, string>();
    for (const td of disambigTables.orderedTypes) {
      const k = typeKey(td.areaName, td.origName);
      if (td.areaName === area.areaName) localTypeTsNames.set(td.origName, td.tsName);
      const wildcardCovers =
        hasContractWildcard ||
        hasZodWildcard ||
        (hasTypesWildcard &&
          (appCfg?.runtime === 'inline' || isLocallyEmittedModularType(td, area.areaName, ctx.program, appCfg?.imports)));
      if (wildcardCovers || isTypeDirectlyImported(td, area.areaName, typeImported, companions)) directTypeKeys.add(k);
    }
    if (hasTypeWildcard) {
      for (const pubTypeName of pubSurface.pubTypes) directTypeKeys.add(typeKey(area.areaName, pubTypeName));
    }
    for (const pubDecl of collectAreaPubDeclsAndMixinEdges(area).pubDecls) {
      if (pubDecl.kind === 'ViewDecl') {
        const viewSyms = pubDecl.viewProjectionSymbols ?? getViewProjectionSymbols(pubDecl.name);
        const allViewSyms = new Set<string>(viewSyms);
        for (const s of viewSyms) {
          if (s.startsWith('encode_') && s.endsWith('_wire')) {
            allViewSyms.add(`decode_${s.slice('encode_'.length)}`);
          }
        }
        allViewSyms.add(`${pubDecl.name}Schema`);
        allViewSyms.add(`${pubDecl.name}WireSchema`);
        let viewLive = hasRuleWildcard || hasTypeWildcard;
        if (!viewLive) {
          for (const sym of allViewSyms) {
            if ((imported?.has(sym) ?? false) || (typeImported?.has(sym) ?? false)) {
              viewLive = true;
              break;
            }
          }
        }
        if (viewLive) {
          directTypeKeys.add(pubDecl.key);
          for (const tk of collectTransitiveViewTypeKeys(area, ctx.program, pubDecl.name)) {
            directTypeKeys.add(tk);
          }
        }
        continue;
      }
      if (!pubDecl.isTypeSurface || localTypeTsNames.has(pubDecl.name)) continue;
      if (pubDecl.kind !== 'ConstDecl' && pubDecl.kind !== 'MixinDecl' && pubDecl.kind !== 'RecordDecl' && pubDecl.kind !== 'TypeDecl') {
        continue;
      }
      const expName = sanitizeIdent(pubDecl.name);
      localTypeTsNames.set(pubDecl.name, expName);
      const usedAsType = typeImported?.has(expName) ?? false;
      const usedAsValue = imported?.has(expName) ?? false;
      if (usedAsType || (pubDecl.kind === 'ConstDecl' && usedAsValue)) {
        directTypeKeys.add(pubDecl.key);
      }
    }

    areaStates.push({
      area,
      irArea,
      areaIgnored,
      exportedRuleNames,
      imported,
      hasRuleWildcard,
      hasWorkflowWildcard,
      hasTypeWildcard,
      hasMachineCaller,
      hasQueryCaller,
      directTypeKeys,
      usedRules,
      usedActions,
      usedQueries,
      usedPorts,
      usedExterns,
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
      hasWorkflowWildcard,
      hasTypeWildcard,
      hasMachineCaller,
      hasQueryCaller,
      usedRules,
      usedActions,
      usedQueries,
      localTypeTsNames,
    } = state;
    const areaPascal = pascalAreaName(area.areaName);
    for (const decl of area.spec.decls) {
      if (!('isPub' in decl) || decl.isPub !== true) continue;
      if (decl.kind === 'PortDecl' || decl.kind === 'ExternFnDecl') continue;
      const declName = getDeclName(decl);
      if (declName === undefined) continue;

      const subjectKind: PubSurfaceKind =
        decl.kind === 'GridDecl'
          ? 'pub_grid_kind'
          : decl.kind === 'RuleDecl' || decl.kind === 'WorkflowDecl'
            ? 'pub_rule_kind'
            : decl.kind === 'ActionDecl'
              ? 'pub_action_kind'
              : decl.kind === 'QueryDecl'
                ? 'pub_query_kind'
                : 'pub_type_kind';
      if (!tsAppUnusedPubSubject(subjectKind)) continue;

      let hasCaller: boolean;
      let msg: string;
      if (decl.kind === 'RuleDecl' || decl.kind === 'GridDecl') {
        const irRule = irArea.rulesByName.get(declName);
        if (irRule?.purity === 'state_reader') continue;
        const expName =
          exportedRuleNames.get(declName) ?? (fnCase === 'camel' ? toCamelFunctionName(sanitizeIdent(declName)) : sanitizeIdent(declName));
        hasCaller = hasRuleWildcard || usedRules.has(declName) || (imported?.has(expName) ?? false);
        const label = `${decl.kind === 'GridDecl' ? 'grid' : 'rule'} "${declName}" (exported as "${expName}")`;
        msg = `Public ${label} in area "${area.areaName}" has no callers under [${rootList}].`;
      } else if (decl.kind === 'WorkflowDecl') {
        const runnerName = `run${snakeToPascal(declName)}`;
        hasCaller = hasWorkflowWildcard || (imported?.has(runnerName) ?? false);
        msg = `Public workflow "${declName}" (exported as "${runnerName}") in area "${area.areaName}" has no callers under [${rootList}].`;
      } else if (decl.kind === 'ActionDecl') {
        const irAct = irArea.actions.find(a => a.name === declName);
        const isRow = irAct !== undefined && analyzeRowLevelAction(irAct, area, ctx.program).eligible;
        const trName = fnCase === 'camel' ? toCamelFunctionName(`transition_${declName}`) : `transition_${sanitizeIdent(declName)}`;
        hasCaller = hasMachineCaller || usedActions.has(declName) || (isRow && (imported?.has(trName) ?? false));
        msg = `Public action "${declName}" in area "${area.areaName}" has no callers under [${rootList}].`;
      } else if (decl.kind === 'QueryDecl') {
        hasCaller = hasQueryCaller || usedQueries.has(declName);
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
