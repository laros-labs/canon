import type { Expr } from '../ast.ts';
import type { AreaEnv, ProgramEnv } from '../env.ts';
import { getOrLowerArea } from '../ir/lower.ts';
import { lowerExpr } from '../ir/lower-expr.ts';
import type { IrArea, IrEffect, IrExpr, IrOutcome, IrPat, IrRule } from '../ir/types.ts';
import { needsBoxedOption } from '../ir/canonical.ts';
import type { SemType } from '../types.ts';

export const RESERVED_EXPORT_NAMES = new Set([
  'EntityHandle', 'CanonResult', 'CanonOption', 'canonSome', 'canonNone', 'ok', 'err', 'SpecRefinementError',
  'SpecDuplicateWriteError', 'SpecDanglingReferenceError', 'compareCodePoints', 'compareHandles', 'canonCompare',
  'canonEq', 'canonSort', 'canonSortEntries', 'serializeCanonJson', 'AreaOracleState', 'ProjectedAreaState',
  'ActionCall', 'ActionOutcome', 'StepResult', 'LawFailure', 'createInitialState', 'canRunAction', 'stepAction',
  'initLawMemory', 'advanceLawMemory', 'checkInitialLaws', 'checkStepLaws', 'diagnoseLaw', 'arbitraries',
  'arbActionCall', 'EvalCtx', 'CANON_OPTION_BRAND', 'HANDLE_RE', 'statesEqual', 'checkRefinement', 'divInt',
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
    case 'int': return 'bigint';
    case 'string': return 'string';
    case 'never': return 'never';
    case 'error':
    case 'any_result':
      return 'unknown';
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
    registerType(te.area, name, te.semType, true, te.isAlias, te.aliasWhere);
  }
  for (const [, te] of area.importedTypes) {
    registerType(te.area, te.name, te.semType, false, te.isAlias, te.aliasWhere);
  }

  const ruleFnByKey = new Map<string, string>();
  const isReaderByKey = new Map<string, boolean>();
  const rulesToEmit: RuleToEmit[] = [];
  const usedFnNames = new Set<string>(RESERVED_EXPORT_NAMES);

  const registerRule = (irRule: IrRule, isLocal: boolean): void => {
    const k = callableKey(irRule.area, irRule.name);
    if (ruleFnByKey.has(k)) return;
    const baseFn = isLocal
      ? `fn_${sanitizeIdent(irRule.name)}`
      : `fn_${sanitizeIdent(irRule.area)}__${sanitizeIdent(irRule.name)}`;
    let fnName = baseFn;
    while (usedFnNames.has(fnName)) fnName = `_${fnName}`;
    usedFnNames.add(fnName);
    ruleFnByKey.set(k, fnName);
    isReaderByKey.set(k, irRule.purity === 'state_reader');
    let exportedName: string | null = null;
    if (isLocal) {
      let exp = sanitizeIdent(irRule.name);
      while (usedFnNames.has(exp)) exp = `Spec_${exp}`;
      usedFnNames.add(exp);
      exportedName = exp;
    }
    rulesToEmit.push({ irRule, fnName, exportedName });
  };

  for (const r of irArea.rules) registerRule(r, true);
  for (const c of area.importedCallables.values()) {
    if (c.kind === 'rule' || c.kind === 'grid') {
      const ownerArea = program.areas.get(c.area);
      const irRule = ownerArea !== undefined ? getOrLowerArea(ownerArea, program).rulesByName.get(c.name) : undefined;
      if (irRule !== undefined) registerRule(irRule, false);
    }
  }

  const visitedTypes = new Set<SemType>();
  const ensureType = (t: SemType): void => {
    if (visitedTypes.has(t)) return;
    visitedTypes.add(t);
    switch (t.kind) {
      case 'refined_alias': registerType(t.area, t.name, t, false, true, t.where); ensureType(t.base); return;
      case 'enum': case 'lattice': registerType(t.area, t.name, t, false); return;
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

  const enqueueRule = (areaName: string, fnName: string): void => {
    const ownerArea = program.areas.get(areaName);
    const calleeRule = ownerArea !== undefined ? getOrLowerArea(ownerArea, program).rulesByName.get(fnName) : undefined;
    if (calleeRule !== undefined) registerRule(calleeRule, ownerArea!.areaName === area.areaName);
  };

  const walkPat = (pat: IrPat): void => {
    ensureType(pat.type);
    switch (pat.kind) {
      case 'in_subset': ensureType(pat.subset); return;
      case 'binder': if (pat.subset !== undefined) ensureType(pat.subset); return;
      case 'some': case 'ok': case 'err': case 'paren': walkPat(pat.inner); return;
      case 'set': ensureType(pat.elemType); return;
      case 'record':
        for (const ft of pat.fields.values()) ensureType(ft);
        for (const fp of pat.fieldPats) { ensureType(fp.fieldType); walkPat(fp.pattern); }
        return;
      case 'variant': for (const at of pat.argTypes) ensureType(at); for (const a of pat.args) walkPat(a); return;
      case 'any_of': for (const item of pat.items) walkPat(item); return;
    }
  };

  const walkExpr = (expr: IrExpr, defaultArea: string): void => {
    ensureType(expr.type);
    switch (expr.kind) {
      case 'labeled': walkExpr(expr.expr, defaultArea); return;
      case 'paren': walkExpr(expr.inner, defaultArea); return;
      case 'field': walkExpr(expr.target, defaultArea); return;
      case 'unary': walkExpr(expr.operand, defaultArea); return;
      case 'record_lit':
        if (expr.schema !== undefined) for (const ft of expr.schema.values()) ensureType(ft);
        for (const f of expr.fields) walkExpr(f.value, defaultArea);
        return;
      case 'record_update':
        if (expr.schema !== undefined) for (const ft of expr.schema.values()) ensureType(ft);
        walkExpr(expr.target, defaultArea); for (const f of expr.fields) walkExpr(f.value, defaultArea);
        return;
      case 'set_lit': case 'list_lit': ensureType(expr.elemType); for (const el of expr.elements) walkExpr(el, defaultArea); return;
      case 'map_of':
        ensureType(expr.keyType); ensureType(expr.valType);
        for (const e of expr.entries) { walkExpr(e.key, defaultArea); walkExpr(e.value, defaultArea); }
        return;
      case 'list_comp':
        ensureType(expr.itemType); walkExpr(expr.expr, defaultArea); walkExpr(expr.iter, defaultArea);
        if (expr.where !== undefined) walkExpr(expr.where, defaultArea);
        return;
      case 'quantified': ensureType(expr.itemType); walkExpr(expr.iter, defaultArea); walkExpr(expr.body, defaultArea); return;
      case 'binary': ensureType(expr.leftType); ensureType(expr.rightType); walkExpr(expr.left, defaultArea); walkExpr(expr.right, defaultArea); return;
      case 'if': walkExpr(expr.cond, defaultArea); walkExpr(expr.thenExpr, defaultArea); walkExpr(expr.elseExpr, defaultArea); return;
      case 'let': if (expr.declaredType !== undefined) ensureType(expr.declaredType); walkExpr(expr.value, defaultArea); walkExpr(expr.body, defaultArea); return;
      case 'match': walkExpr(expr.scrutinee, defaultArea); for (const arm of expr.arms) { walkPat(arm.pattern); walkExpr(arm.expr, defaultArea); } return;
      case 'builtin': for (const a of expr.args) walkExpr(a, defaultArea); return;
      case 'call':
        for (const pt of expr.target.paramTypes) ensureType(pt);
        if (expr.target.kind === 'rule' || expr.target.kind === 'grid') enqueueRule(expr.target.area ?? defaultArea, expr.target.name);
        for (const a of expr.args) walkExpr(a, defaultArea);
        return;
      case 'type_ref': {
        const te = program.areas.get(expr.area)?.types.get(expr.name);
        if (te !== undefined) ensureType(te.semType);
        return;
      }
    }
  };

  const walkOutcome = (o: IrOutcome, defaultArea: string): void => { if (o.kind === 'expr') walkExpr(o.expr, defaultArea); };
  const walkRule = (irRule: IrRule): void => {
    for (const p of irRule.params) ensureType(p.type);
    ensureType(irRule.returnType);
    if (irRule.body.kind === 'expr') { walkExpr(irRule.body.expr, irRule.area); return; }
    for (const sk of irRule.body.skips) walkExpr(sk.condition, irRule.area);
    for (const br of irRule.body.branches) {
      if (br.patterns !== undefined) for (const p of br.patterns) walkPat(p);
      if (br.condition !== undefined) walkExpr(br.condition, irRule.area);
      walkOutcome(br.outcome, irRule.area);
    }
    if (irRule.body.otherwise !== undefined) walkOutcome(irRule.body.otherwise, irRule.area);
  };

  const walkEffect = (eff: IrEffect, defaultArea: string): void => {
    if (eff.kind === 'assign_state' || eff.kind === 'assign_entity') { ensureType(eff.fieldType); walkExpr(eff.value, defaultArea); }
    else if (eff.kind === 'if') {
      walkExpr(eff.condition, defaultArea);
      for (const e of eff.thenEffects) walkEffect(e, defaultArea);
      if (eff.elseEffects !== undefined) for (const e of eff.elseEffects) walkEffect(e, defaultArea);
    } else if (eff.kind === 'for_each') {
      ensureType(eff.entityType);
      if (eff.where !== undefined) walkExpr(eff.where, defaultArea);
      for (const e of eff.effects) walkEffect(e, defaultArea);
    }
  };

  for (const sf of irArea.stateFields) { ensureType(sf.type); walkExpr(sf.init, area.areaName); }
  for (const inv of irArea.invariants) walkExpr(inv.expr, area.areaName);
  for (const law of irArea.laws) {
    for (const q of law.quantifiers) {
      if (q.kind === 'vars') { ensureType(q.varType); if (q.permExpr !== undefined) walkExpr(q.permExpr, area.areaName); }
      else { if (q.args !== undefined) for (const a of q.args) ensureType(a.type); if (q.resultType !== undefined) ensureType(q.resultType); }
    }
    if (law.where !== undefined) walkExpr(law.where, area.areaName);
    walkExpr(law.body, area.areaName);
  }
  for (const act of irArea.actions) {
    for (const p of act.params) ensureType(p.type);
    ensureType(act.returnType); ensureType(act.errorType);
    for (const req of act.requires) walkExpr(req, area.areaName);
    for (const l of act.lets) {
      if (l.kind === 'create') {
        ensureType(l.entityType);
        for (const f of l.fields) { ensureType(f.fieldType); walkExpr(f.value, area.areaName); }
      } else {
        ensureType(l.type); if (l.declaredType !== undefined) ensureType(l.declaredType);
        walkExpr(l.value, area.areaName);
      }
    }
    for (const ref of act.refuses) { walkExpr(ref.condition, area.areaName); walkExpr(ref.errorExpr, area.areaName); }
    for (const eff of act.effects) walkEffect(eff, area.areaName);
    if (act.returnExpr !== undefined) walkExpr(act.returnExpr, area.areaName);
  }

  let ruleCursor = 0;
  let typeCursor = 0;
  while (ruleCursor < rulesToEmit.length || typeCursor < orderedTypes.length) {
    while (ruleCursor < rulesToEmit.length) walkRule(rulesToEmit[ruleCursor++]!.irRule);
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

  return { tsNameByKey, orderedTypes, ruleFnByKey, isReaderByKey, rulesToEmit };
}
