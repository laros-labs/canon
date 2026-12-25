import type { Expr } from '../ast.ts';
import type { AreaEnv, ProgramEnv } from '../env.ts';
import { unwrapType, type SemType } from '../types.ts';
import { getOrLowerArea, lowerProgram } from './lower.ts';
import { lowerExpr } from './lower-expr.ts';
import { createIrWalker } from './name-walk.ts';
import { stripGhostIr } from './strip-ghost.ts';
import type { IrArea, IrExpr, IrProgram, IrQuery, IrRule } from './types.ts';
import { visitIrExpr, visitIrOutcome } from './visit.ts';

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

export interface QueryToEmit {
  readonly irQuery: IrQuery;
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

/**
 * Builds collision-free target identifier tables for types, rules, and queries
 * reachable from `area`, plus transitive `StateReader` purity propagation.
 */
export function buildNameTables(
  area: AreaEnv,
  program: ProgramEnv,
  irArea: IrArea,
  reservedNames: ReadonlySet<string> = new Set(),
): NameTables {
  const tsNameByKey = new Map<string, string>();
  const usedTypeNames = new Set<string>(reservedNames);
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
  const usedFnNames = new Set<string>(reservedNames);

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
    let fnName = isLocal ? `${localPrefix}${safeName}` : `fn_${sanitizeIdent(cArea)}__${foreignSubPrefix}${safeName}`;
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

  const isGhostStripped = irArea !== getOrLowerArea(area, program);
  let strippedProgram: IrProgram | undefined;
  const loweredForArea = (ownerArea: AreaEnv): IrArea => {
    if (ownerArea.areaName === area.areaName) return irArea;
    if (!isGhostStripped) return getOrLowerArea(ownerArea, program);
    if (strippedProgram === undefined) strippedProgram = stripGhostIr(lowerProgram(program));
    return strippedProgram.areas.get(ownerArea.areaName) ?? getOrLowerArea(ownerArea, program);
  };

  for (const r of irArea.rules) registerRule(r, true);
  for (const c of area.importedCallables.values()) {
    if (c.kind === 'rule' || c.kind === 'grid') {
      const ownerArea = program.areas.get(c.area);
      const irRule = ownerArea !== undefined ? loweredForArea(ownerArea).rulesByName.get(c.name) : undefined;
      if (irRule !== undefined) registerRule(irRule, false);
    } else if (c.kind === 'query') {
      const ownerArea = program.areas.get(c.area);
      const irQuery = ownerArea !== undefined ? loweredForArea(ownerArea).queriesByName.get(c.name) : undefined;
      if (irQuery !== undefined) registerQuery(irQuery, false);
    }
  }

  const visitedTypes = new Set<SemType>();
  const ensureType = (t: SemType): void => {
    if (visitedTypes.has(t)) return;
    visitedTypes.add(t);
    switch (t.kind) {
      case 'refined_alias':
        registerType(t.area, t.name, t, false, true, t.where);
        ensureType(t.base);
        return;
      case 'enum':
      case 'lattice':
      case 'opaque':
        registerType(t.area, t.name, t, false);
        return;
      case 'tuple':
        for (const el of t.elems) ensureType(el);
        return;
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
      case 'atom':
        registerType(t.area, t.name, t, false);
        for (const ft of t.fields.values()) ensureType(ft);
        return;
      case 'entity':
        registerType(t.area, t.name, t, false);
        for (const fi of t.fields.values()) ensureType(fi.type);
        return;
      case 'option':
      case 'list':
      case 'set':
        ensureType(t.elem);
        return;
      case 'result':
        ensureType(t.ok);
        ensureType(t.err);
        return;
      case 'map':
        ensureType(t.key);
        ensureType(t.value);
        return;
    }
  };

  const enqueueCallable = (kind: 'rule' | 'query', areaName: string, fnName: string): void => {
    const ownerArea = program.areas.get(areaName);
    if (ownerArea === undefined) return;
    const lowered = loweredForArea(ownerArea);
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
      } else {
        const ru = unwrapType(td.semType);
        if (ru.kind === 'record' && ru.where !== undefined) {
          const ownerArea = program.areas.get(td.areaName) ?? area;
          const whereIr = lowerExpr(ru.where, { area: ownerArea, program, vars: new Map(), selfType: ru }, { kind: 'bool' });
          walkExpr(whereIr, ownerArea.areaName);
        }
      }
    }
  }

  const exprNeedsRuntimeCtx = (expr: IrExpr, defaultArea: string): boolean => {
    let found = false;
    visitIrExpr(expr, node => {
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
          ((tgt.kind === 'rule' || tgt.kind === 'grid') && isReaderByKey.get(callableKey(tgt.area ?? defaultArea, tgt.name)) === true)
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
          if (exprNeedsRuntimeCtx(sk.condition, r.irRule.area)) {
            needsCtx = true;
            break;
          }
        }
        if (!needsCtx) {
          for (const br of body.branches) {
            if (br.condition !== undefined && exprNeedsRuntimeCtx(br.condition, r.irRule.area)) {
              needsCtx = true;
              break;
            }
            visitIrOutcome(br.outcome, n => {
              if (!needsCtx && exprNeedsRuntimeCtx(n, r.irRule.area)) needsCtx = true;
            });
            if (needsCtx) break;
          }
        }
        if (!needsCtx && body.otherwise !== undefined) {
          visitIrOutcome(body.otherwise, n => {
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
