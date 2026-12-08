import type { Expr } from '../ast.ts';
import type { AreaEnv, ProgramEnv } from '../env.ts';
import { getOrLowerArea } from '../ir/lower.ts';
import { lowerExpr } from '../ir/lower-expr.ts';
import type { IrArea, IrExpr, IrQuery, IrRule } from '../ir/types.ts';
import { visitIrExpr, visitIrOutcome } from '../ir/visit.ts';
import { needsBoxedOption } from '../ir/canonical.ts';
import type { SemType } from '../types.ts';
import { createIrWalker } from './names-walk.ts';
import { type QueryToEmit } from './queries.ts';

export const RESERVED_EXPORT_NAMES = new Set([
  'EntityHandle', 'CanonResult', 'CanonOption', 'canonSome', 'canonNone', 'ok', 'err', 'SpecRefinementError',
  'SpecDuplicateWriteError', 'SpecDanglingReferenceError', 'SpecChooseWitnessError', 'SpecExecutionAbortError',
  '$isOk', '$isErr', 'ACTION_META', 'StepOutcome', 'ImportedStates', 'compareCodePoints', 'compareHandles', 'canonCompare',
  'canonEq', 'canonSort', 'canonSortEntries', 'serializeCanonJson', 'AreaOracleState', 'ProjectedAreaState',
  'ActionCall', 'ActionOutcome', 'StepResult', 'QueryCall', 'QueryOutcome', 'canRunQuery', 'runQuery', 'arbQueryCall', 'ConditionalLawInfo', 'CONDITIONAL_LAWS', 'LawFailure', 'createInitialState', 'canRunAction', 'stepAction',
  'initLawMemory', 'advanceLawMemory', 'checkInitialLaws', 'checkStepLaws', 'diagnoseLaw', 'arbitraries',
  'arbActionCall', 'EvalCtx', 'CANON_OPTION_BRAND', 'CANON_RESULT_BRAND', 'HANDLE_RE', 'statesEqual', 'checkRefinement', 'divInt',
  'modInt', 'mapGet', 'mapGetOpt', 'mapPut', 'mapRemove', 'setUnion', 'setInter', 'setDiff', 'setSubset',
  'setStrictSubset', 'setSuperset', 'setStrictSuperset', 'minVal', 'maxVal', 'minOf', 'maxOf', 'fc', 'eval',
  'arguments', 'Record', 'Readonly', 'Partial', 'Required', 'Pick', 'Omit', 'Map', 'Set', 'ReadonlyArray',
  'ReadonlyMap', 'ReadonlySet', 'Array', 'Object', 'Error', 'Promise', 'Date', 'RegExp', 'Math', 'JSON',
  'BigInt', 'String', 'Number', 'Boolean', 'Symbol', 'break', 'case', 'catch', 'class', 'const', 'continue',
  'debugger', 'default', 'delete', 'do', 'else', 'enum', 'export', 'extends', 'false', 'finally', 'for',
  'function', 'if', 'import', 'in', 'instanceof', 'new', 'null', 'return', 'super', 'switch', 'this',
  'throw', 'true', 'try', 'typeof', 'var', 'void', 'while', 'with', 'implements', 'interface', 'let',
  'package', 'private', 'protected', 'public', 'static', 'yield', 'await', 'unknown', 'never', 'bigint',
  'string', 'boolean', 'number', 'undefined', 'Extract', 'Exclude', 'NonNullable', 'ReturnType',
  'Parameters', 'InstanceType', 'ConstructorParameters', 'Awaited',
]);

export interface NameLookupCtx {
  readonly area: AreaEnv;
  readonly tsNameByKey: ReadonlyMap<string, string>;
}

export interface OrderedTypeEntry {
  readonly key: string;
  readonly tsName: string;
  readonly areaName: string;
  readonly origName: string;
  readonly semType: SemType;
  readonly isAlias?: boolean;
  readonly aliasWhere?: Expr;
  readonly exported: boolean;
}

export interface RuleToEmit {
  readonly irRule: IrRule;
  readonly fnName: string;
  readonly exportedName: string | null;
}

export interface NameTables {
  readonly tsNameByKey: ReadonlyMap<string, string>;
  readonly orderedTypes: readonly OrderedTypeEntry[];
  readonly ruleFnByKey: ReadonlyMap<string, string>;
  readonly isReaderByKey: ReadonlyMap<string, boolean>;
  readonly rulesToEmit: readonly RuleToEmit[];
  readonly queriesToEmit: readonly QueryToEmit[];
}

export function typeKey(areaName: string, typeName: string): string {
  return `${areaName}::${typeName}`;
}

export function callableKey(areaName: string, fnName: string): string {
  return `${areaName}::${fnName}`;
}

export function sanitizeIdent(raw: string): string {
  return raw.replace(/[^A-Za-z0-9_]/g, '_');
}

export function vName(name: string): string {
  return `v_${sanitizeIdent(name)}`;
}

/** Resolves a Canon `SemType` to its emitted TypeScript type expression. */
export function resolveTypeNameTS(t: SemType, ctx: NameLookupCtx): string {
  switch (t.kind) {
    case 'unit': return 'undefined';
    case 'bool': return 'boolean';
    case 'int':
    case 'timestamp':
    case 'duration':
      return 'bigint';
    case 'string': return 'string';
    case 'never': return 'never';
    case 'error':
    case 'type_param':
    case 'any_result':
      return 'unknown';
    case 'tuple':
      return `readonly [${t.elems.map((e) => resolveTypeNameTS(e, ctx)).join(', ')}]`;
    case 'opaque':
      return ctx.tsNameByKey.get(typeKey(t.area, t.name)) ?? sanitizeIdent(t.name);
    case 'state': return 'AreaOracleState';
    case 'enum':
    case 'subset':
    case 'lattice':
    case 'record':
    case 'union': {
      if (t.name !== undefined) {
        return ctx.tsNameByKey.get(typeKey(t.area ?? ctx.area.areaName, t.name)) ?? sanitizeIdent(t.name);
      }
      if (t.kind === 'record') {
        const fields = [...t.fields.entries()]
          .map(([k, vt]) => `readonly ${k}: ${resolveTypeNameTS(vt, ctx)}`)
          .join('; ');
        return `{ ${fields} }`;
      }
      return 'unknown';
    }
    case 'atom':
    case 'entity':
      return `EntityHandle<'${t.name}'>`;
    case 'refined':
      return resolveTypeNameTS({ kind: t.base }, ctx);
    case 'refined_alias':
      return ctx.tsNameByKey.get(typeKey(t.area, t.name)) ?? resolveTypeNameTS(t.base, ctx);
    case 'option':
      return needsBoxedOption(t.elem)
        ? `CanonOption<${resolveTypeNameTS(t.elem, ctx)}>`
        : `${resolveTypeNameTS(t.elem, ctx)} | null`;
    case 'result':
      return `CanonResult<${resolveTypeNameTS(t.ok, ctx)}, ${resolveTypeNameTS(t.err, ctx)}>`;
    case 'list':
    case 'set':
      return `readonly (${resolveTypeNameTS(t.elem, ctx)})[]`;
    case 'map':
      return `readonly (readonly [${resolveTypeNameTS(t.key, ctx)}, ${resolveTypeNameTS(t.value, ctx)}])[]`;
  }
}

/** Builds collision-free TypeScript identifier tables for types and rules in `area`. */
export function buildNameTables(area: AreaEnv, program: ProgramEnv, irArea: IrArea): NameTables {
  const tsNameByKey = new Map<string, string>();
  const usedTypeNames = new Set<string>(RESERVED_EXPORT_NAMES);
  const orderedTypes: OrderedTypeEntry[] = [];

  const registerType = (
    areaName: string,
    origName: string,
    semType: SemType,
    exported: boolean,
    isAlias?: boolean,
    aliasWhere?: Expr,
  ): void => {
    const k = typeKey(areaName, origName);
    if (tsNameByKey.has(k)) return;
    let tsName = exported ? sanitizeIdent(origName) : `${sanitizeIdent(areaName)}__${sanitizeIdent(origName)}`;
    while (usedTypeNames.has(tsName)) tsName = `Spec_${tsName}`;
    usedTypeNames.add(tsName);
    tsNameByKey.set(k, tsName);
    orderedTypes.push({ key: k, tsName, areaName, origName, semType, isAlias, aliasWhere, exported });
  };

  for (const [name, te] of area.types) {
    if (te.typeParams !== undefined && te.typeParams.length > 0) continue;
    registerType(te.area, name, te.semType, true, te.isAlias, te.aliasWhere);
  }
  for (const [, te] of area.importedTypes) {
    if (te.typeParams !== undefined && te.typeParams.length > 0) continue;
    registerType(te.area, te.name, te.semType, false, te.isAlias, te.aliasWhere);
  }
  for (const gt of irArea.generatedTypes ?? []) {
    registerType(gt.area, gt.name, gt.semType, gt.area === area.areaName);
  }

  const ruleFnByKey = new Map<string, string>();
  const isReaderByKey = new Map<string, boolean>();
  const rulesToEmit: RuleToEmit[] = [];
  const queriesToEmit: QueryToEmit[] = [];
  const usedFnNames = new Set<string>(RESERVED_EXPORT_NAMES);

  const allocateCallableNames = (
    cArea: string,
    cName: string,
    isLocal: boolean,
    localPrefix: string,
    foreignSubPrefix: string,
    exportPrefix: string,
    isReader: boolean,
  ): { readonly fnName: string; readonly exportedName: string | null } | null => {
    const k = callableKey(cArea, cName);
    if (ruleFnByKey.has(k)) return null;
    const safeName = sanitizeIdent(cName);
    let fnName = isLocal
      ? `${localPrefix}${safeName}`
      : `fn_${sanitizeIdent(cArea)}__${foreignSubPrefix}${safeName}`;
    while (usedFnNames.has(fnName)) fnName = `_${fnName}`;
    usedFnNames.add(fnName);
    ruleFnByKey.set(k, fnName);
    isReaderByKey.set(k, isReader);
    let exportedName: string | null = null;
    if (isLocal) {
      let exp = `${exportPrefix}${safeName}`;
      while (usedFnNames.has(exp)) exp = `Spec_${exp}`;
      usedFnNames.add(exp);
      exportedName = exp;
    }
    return { fnName, exportedName };
  };

  const registerRule = (irRule: IrRule, isLocal: boolean): void => {
    const allocated = allocateCallableNames(irRule.area, irRule.name, isLocal, 'fn_', '', '', irRule.purity === 'state_reader');
    if (allocated !== null) rulesToEmit.push({ irRule, ...allocated });
  };

  const registerQuery = (irQuery: IrQuery, isLocal: boolean): void => {
    const allocated = allocateCallableNames(irQuery.area, irQuery.name, isLocal, 'fn_query_', 'query_', 'query_', true);
    if (allocated !== null) queriesToEmit.push({ irQuery, ...allocated });
  };

  for (const r of irArea.rules) registerRule(r, true);
  for (const c of area.importedCallables.values()) {
    if (c.kind === 'rule' || c.kind === 'grid') {
      const ownerArea = program.areas.get(c.area);
      const irRule = ownerArea !== undefined ? getOrLowerArea(ownerArea, program).rulesByName.get(c.name) : undefined;
      if (irRule !== undefined) registerRule(irRule, false);
    } else if (c.kind === 'query') {
      const ownerArea = program.areas.get(c.area);
      const irQuery = ownerArea !== undefined ? getOrLowerArea(ownerArea, program).queriesByName.get(c.name) : undefined;
      if (irQuery !== undefined) registerQuery(irQuery, false);
    }
  }

  const visitedTypes = new Set<SemType>();
  const ensureType = (t: SemType): void => {
    if (visitedTypes.has(t)) return;
    visitedTypes.add(t);
    switch (t.kind) {
      case 'refined_alias': registerType(t.area, t.name, t, false, true, t.where); ensureType(t.base); return;
      case 'enum': case 'lattice': case 'opaque': registerType(t.area, t.name, t, false); return;
      case 'tuple': for (const el of t.elems) ensureType(el); return;
      case 'subset': {
        registerType(t.area, t.name, t, false);
        const pe = program.areas.get(t.parentEnum.area)?.types.get(t.parentEnum.name);
        if (pe !== undefined) ensureType(pe.semType);
        return;
      }
      case 'record':
        if (t.name !== undefined && t.area !== undefined) registerType(t.area, t.name, t, false);
        for (const ft of t.fields.values()) ensureType(ft);
        return;
      case 'union':
        registerType(t.area, t.name, t, false);
        for (const argTs of t.variants.values()) for (const at of argTs) ensureType(at);
        return;
      case 'atom': registerType(t.area, t.name, t, false); for (const ft of t.fields.values()) ensureType(ft); return;
      case 'entity': registerType(t.area, t.name, t, false); for (const fi of t.fields.values()) ensureType(fi.type); return;
      case 'option': case 'list': case 'set': ensureType(t.elem); return;
      case 'result': ensureType(t.ok); ensureType(t.err); return;
      case 'map': ensureType(t.key); ensureType(t.value); return;
    }
  };

  const enqueueCallable = (kind: 'rule' | 'query', areaName: string, fnName: string): void => {
    const ownerArea = program.areas.get(areaName);
    if (ownerArea === undefined) return;
    const lowered = getOrLowerArea(ownerArea, program);
    const isLocal = ownerArea.areaName === area.areaName;
    if (kind === 'rule') {
      const r = lowered.rulesByName.get(fnName);
      if (r !== undefined) registerRule(r, isLocal);
    } else {
      const q = lowered.queriesByName.get(fnName);
      if (q !== undefined) registerQuery(q, isLocal);
    }
  };

  const { walkExpr, walkRule, walkQuery, walkLocalArea } = createIrWalker({
    program,
    ensureType,
    enqueueRule: (aName, fnName) => enqueueCallable('rule', aName, fnName),
    enqueueQuery: (aName, qName) => enqueueCallable('query', aName, qName),
  });

  walkLocalArea(irArea, area);

  let ruleCursor = 0;
  let queryCursor = 0;
  let typeCursor = 0;
  while (ruleCursor < rulesToEmit.length || queryCursor < queriesToEmit.length || typeCursor < orderedTypes.length) {
    while (ruleCursor < rulesToEmit.length) walkRule(rulesToEmit[ruleCursor++]!.irRule);
    while (queryCursor < queriesToEmit.length) walkQuery(queriesToEmit[queryCursor++]!.irQuery);
    while (typeCursor < orderedTypes.length) {
      const td = orderedTypes[typeCursor++]!;
      ensureType(td.semType);
      if (td.isAlias && td.aliasWhere !== undefined && td.semType.kind === 'refined_alias') {
        const ownerArea = program.areas.get(td.areaName) ?? area;
        const whereIr = lowerExpr(
          td.aliasWhere,
          { area: ownerArea, program, vars: new Map(), selfType: td.semType.base },
          { kind: 'bool' },
        );
        walkExpr(whereIr, ownerArea.areaName);
      }
    }
  }

  const exprNeedsRuntimeCtx = (expr: IrExpr, defaultArea: string): boolean => {
    let found = false;
    visitIrExpr(expr, (node) => {
      if (found) return false;
      if (node.kind === 'state_field' || node.kind === 'unchanged_all') {
        found = true;
        return false;
      }
      if (node.kind === 'field' && (node.targetKind === 'entity' || node.targetKind === 'atom')) {
        found = true;
        return false;
      }
      if (node.kind === 'call') {
        const tgt = node.target;
        if (
          tgt.kind === 'query' ||
          (tgt.kind === 'builtin' && (tgt.name === 'instances' || tgt.name === 'live' || tgt.name === 'unchanged')) ||
          ((tgt.kind === 'rule' || tgt.kind === 'grid') &&
            isReaderByKey.get(callableKey(tgt.area ?? defaultArea, tgt.name)) === true)
        ) {
          found = true;
          return false;
        }
      }
      return undefined;
    });
    return found;
  };

  let readerChanged = true;
  while (readerChanged) {
    readerChanged = false;
    for (const r of rulesToEmit) {
      const k = callableKey(r.irRule.area, r.irRule.name);
      if (isReaderByKey.get(k) === true) continue;
      let needsCtx = false;
      const body = r.irRule.body;
      if (body.kind === 'expr') {
        needsCtx = exprNeedsRuntimeCtx(body.expr, r.irRule.area);
      } else {
        for (const sk of body.skips) {
          if (exprNeedsRuntimeCtx(sk.condition, r.irRule.area)) { needsCtx = true; break; }
        }
        if (!needsCtx) {
          for (const br of body.branches) {
            if (br.condition !== undefined && exprNeedsRuntimeCtx(br.condition, r.irRule.area)) { needsCtx = true; break; }
            visitIrOutcome(br.outcome, (n) => {
              if (!needsCtx && exprNeedsRuntimeCtx(n, r.irRule.area)) needsCtx = true;
            });
            if (needsCtx) break;
          }
        }
        if (!needsCtx && body.otherwise !== undefined) {
          visitIrOutcome(body.otherwise, (n) => {
            if (!needsCtx && exprNeedsRuntimeCtx(n, r.irRule.area)) needsCtx = true;
          });
        }
      }
      if (needsCtx) {
        isReaderByKey.set(k, true);
        readerChanged = true;
      }
    }
  }

  return { tsNameByKey, orderedTypes, ruleFnByKey, isReaderByKey, rulesToEmit, queriesToEmit };
}
