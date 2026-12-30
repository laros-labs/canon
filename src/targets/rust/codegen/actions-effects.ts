/**
 * Stateful action/query `preEffects` and `effects` compilers for Rust Edition 2024.
 *
 * Executes §6.1 `let_expr`, `refuse`, `create`, `create_each`, `choose` and
 * effect nodes (`assign_state`, `assign_entity`, `destroy`, `block`, `if`,
 * `for_each`, `for_each_in`, `ghost_block`, `hole`) against `_next` / `_state`.
 */

import { typeKey } from '../../../core/ir/name-tables.ts';
import type { IrCreateField, IrEffect, IrPreEffect } from '../../../core/ir/types.ts';
import { unwrapType, type SemType } from '../../../core/types.ts';
import { escapeRustIdent, nextTmp, rsCodecStem, rsSnakeName, rsStrLit, type RsCompileContext } from './context.ts';
import { emitRustExpr } from './expr.ts';
import { emitOwnedRustExpr, isConcreteRsType, stripOuterParens } from './expr-ownership.ts';
import { rsType } from './types-state.ts';

function maybeLetTypeAnnotation(t: SemType | undefined, ctx: RsCompileContext): string {
  if (!t || !isConcreteRsType(t)) return '';
  const u = unwrapType(t);
  if (u.kind === 'result' || u.kind === 'option' || u.kind === 'list' || u.kind === 'set' || u.kind === 'map') {
    return `: ${rsType(t, ctx)}`;
  }
  return '';
}

export interface SavedScope {
  readonly vars: Map<string, string | undefined>;
  readonly types: Map<string, SemType | undefined>;
}

export function createSavedScope(): SavedScope {
  return { vars: new Map(), types: new Map() };
}

export function bindInScope(
  ctx: RsCompileContext,
  scope: SavedScope,
  rawName: string,
  rustName: string,
  varType?: SemType,
): void {
  if (!scope.vars.has(rawName)) scope.vars.set(rawName, ctx.vars.get(rawName));
  if (!scope.types.has(rawName)) scope.types.set(rawName, ctx.varTypes.get(rawName));
  ctx.vars.set(rawName, rustName);
  if (varType !== undefined) ctx.varTypes.set(rawName, varType);
}

export function restoreScope(ctx: RsCompileContext, scope: SavedScope): void {
  for (const [k, v] of scope.vars) {
    if (v === undefined) ctx.vars.delete(k);
    else ctx.vars.set(k, v);
  }
  for (const [k, v] of scope.types) {
    if (v === undefined) ctx.varTypes.delete(k);
    else ctx.varTypes.set(k, v);
  }
}

function entityTableInfo(area: string, name: string, ctx: RsCompileContext): { readonly field: string; readonly rowType: string } | undefined {
  const key = typeKey(area, name);
  const found = ctx.entityTables?.get(key);
  if (found !== undefined) return found;
  if (area === ctx.areaName) {
    const snake = rsSnakeName(name);
    const rsName = ctx.rsNameByKey.get(key) ?? name;
    return { field: snake, rowType: `${rsName}Row` };
  }
  return undefined;
}

function emitCreateRowExpr(
  entityType: SemType,
  fields: readonly IrCreateField[],
  rowType: string,
  ctx: RsCompileContext,
): string {
  const entU = unwrapType(entityType);
  const ghostFields = new Set<string>();
  if (ctx.stripGhost && entU.kind === 'entity') {
    for (const [fn, fi] of entU.fields) {
      if (fi.isGhost) ghostFields.add(fn);
    }
  }
  const rendered: string[] = [];
  for (const f of fields) {
    if (ghostFields.has(f.name)) continue;
    rendered.push(`${rsSnakeName(f.name)}: ${emitOwnedRustExpr(f.value, emitRustExpr, ctx)}`);
  }
  return `${rowType} { ${rendered.join(', ')} }`;
}

/** Emits action/query `preEffects` in exact Canon §6.1 order. */
export function emitRustPreEffects(
  lines: string[],
  preEffects: readonly IrPreEffect[],
  ctx: RsCompileContext,
  scope: SavedScope,
  pad: string,
  stateIdent: string,
  onRefuse: (errExpr: string) => string,
  onDisabled: () => string,
): void {
  for (const pe of preEffects) {
    switch (pe.kind) {
      case 'let_expr': {
        const val = stripOuterParens(emitOwnedRustExpr(pe.value, emitRustExpr, ctx));
        const rName = escapeRustIdent(pe.name);
        lines.push(`${pad}let ${rName}${maybeLetTypeAnnotation(pe.type, ctx)} = ${val};`);
        bindInScope(ctx, scope, pe.name, rName, pe.type);
        break;
      }
      case 'refuse': {
        const cond = stripOuterParens(emitRustExpr(pe.condition, ctx));
        const errExpr = stripOuterParens(emitRustExpr(pe.errorExpr, ctx));
        lines.push(`${pad}if ${cond} { ${onRefuse(errExpr)} }`);
        break;
      }
      case 'create': {
        const entInfo = entityTableInfo(pe.entityArea, pe.entityName, ctx);
        const rName = escapeRustIdent(pe.name);
        const hTmp = nextTmp(ctx, '_h');
        if (!entInfo) {
          lines.push(`${pad}let ${rName}: String = { ${stateIdent}._seq += 1; format!(${rsStrLit(`${pe.entityName}#{}`)}, ${stateIdent}._seq) };`);
          bindInScope(ctx, scope, pe.name, rName, pe.type);
          break;
        }
        const rowExpr = emitCreateRowExpr(pe.entityType, pe.fields, entInfo.rowType, ctx);
        const entKey = typeKey(pe.entityArea, pe.entityName);
        const snapInsert = ctx.createdSnapEntities?.has(entKey)
          ? `let _crow = ${rowExpr}; _created_snap_${entInfo.field}.insert(${hTmp}.clone(), _crow.clone()); ${stateIdent}.${entInfo.field}.insert(${hTmp}.clone(), _crow);`
          : `${stateIdent}.${entInfo.field}.insert(${hTmp}.clone(), ${rowExpr});`;
        if (pe.when !== undefined) {
          const cond = emitRustExpr(pe.when, ctx);
          lines.push(
            `${pad}let ${rName}: Option<String> = if ${cond} { ${stateIdent}._seq += 1; let ${hTmp} = format!(${rsStrLit(`${pe.entityName}#{}`)}, ${stateIdent}._seq); ${snapInsert} Some(${hTmp}) } else { None };`,
          );
        } else {
          lines.push(
            `${pad}let ${rName}: String = { ${stateIdent}._seq += 1; let ${hTmp} = format!(${rsStrLit(`${pe.entityName}#{}`)}, ${stateIdent}._seq); ${snapInsert} ${hTmp} };`,
          );
        }
        bindInScope(ctx, scope, pe.name, rName, pe.type);
        break;
      }
      case 'create_each': {
        const entU = unwrapType(pe.entityType);
        const entArea = entU.kind === 'entity' ? entU.area : ctx.areaName;
        const entInfo = entityTableInfo(entArea, pe.entityName, ctx);
        const rName = escapeRustIdent(pe.name);
        const itemRs = escapeRustIdent(pe.item);
        const iterExpr = emitRustExpr(pe.iter, ctx);
        const outTmp = nextTmp(ctx, '_ce');
        const hTmp = nextTmp(ctx, '_h');
        const kTmp = nextTmp(ctx, '_k');
        const outU = unwrapType(pe.type);
        const isMap = outU.kind === 'map';
        const isSet = !isMap && pe.collectionKind === 'set';
        lines.push(`${pad}let ${rName} = {`);
        lines.push(`${pad}    let mut ${outTmp} = ${isMap ? 'BTreeMap::new()' : isSet ? 'BTreeSet::new()' : 'Vec::new()'};`);
        lines.push(`${pad}    for ${itemRs} in (${iterExpr}).iter().cloned() {`);
        const innerScope = createSavedScope();
        bindInScope(ctx, innerScope, pe.item, itemRs, pe.itemType);
        const entKey = typeKey(entArea, pe.entityName);
        if (entInfo) {
          const rowExpr = emitCreateRowExpr(pe.entityType, pe.fields, entInfo.rowType, ctx);
          if (isMap) lines.push(`${pad}        let ${kTmp} = ${itemRs}.clone();`);
          lines.push(`${pad}        ${stateIdent}._seq += 1;`);
          lines.push(`${pad}        let ${hTmp} = format!(${rsStrLit(`${pe.entityName}#{}`)}, ${stateIdent}._seq);`);
          if (ctx.createdSnapEntities?.has(entKey)) {
            lines.push(`${pad}        let _crow = ${rowExpr};`);
            lines.push(`${pad}        _created_snap_${entInfo.field}.insert(${hTmp}.clone(), _crow.clone());`);
            lines.push(`${pad}        ${stateIdent}.${entInfo.field}.insert(${hTmp}.clone(), _crow);`);
          } else {
            lines.push(`${pad}        ${stateIdent}.${entInfo.field}.insert(${hTmp}.clone(), ${rowExpr});`);
          }
          if (isMap) {
            lines.push(`${pad}        ${outTmp}.insert(${kTmp}, ${hTmp});`);
          } else {
            lines.push(`${pad}        ${outTmp}.${isSet ? 'insert' : 'push'}(${hTmp});`);
          }
        }
        restoreScope(ctx, innerScope);
        lines.push(`${pad}    }`);
        lines.push(`${pad}    ${outTmp}`);
        lines.push(`${pad}};`);
        bindInScope(ctx, scope, pe.name, rName, pe.type);
        break;
      }
      case 'choose': {
        const rName = escapeRustIdent(pe.binderName);
        const candTmp = nextTmp(ctx, '_cand');
        const handleSortStmt = (vecExpr: string): string =>
          `{ let mut _c = ${vecExpr}; _c.sort_by(|_a, _b| { let _pa = _a.rsplit_once('#').and_then(|(p, n)| n.parse::<u64>().ok().map(|v| (p, v))).unwrap_or((_a.as_str(), u64::MAX)); let _pb = _b.rsplit_once('#').and_then(|(p, n)| n.parse::<u64>().ok().map(|v| (p, v))).unwrap_or((_b.as_str(), u64::MAX)); _pa.cmp(&_pb).then_with(|| _a.cmp(_b)) }); _c }`;
        if (pe.domain.kind === 'in') {
          const iterExpr = emitRustExpr(pe.domain.iter, ctx);
          const itemU = unwrapType(pe.itemType);
          const rawVec = `(${iterExpr}).iter().cloned().collect::<Vec<_>>()`;
          lines.push(`${pad}let ${candTmp} = ${itemU.kind === 'entity' ? handleSortStmt(rawVec) : rawVec};`);
        } else {
          const du = unwrapType(pe.domain.domainType);
          if (du.kind === 'entity') {
            const entInfo = entityTableInfo(du.area, du.name, ctx);
            const preTbl = entInfo ? `${ctx.stateVar ?? '_state'}.${entInfo.field}` : undefined;
            lines.push(
              `${pad}let ${candTmp} = ${preTbl ? handleSortStmt(`${preTbl}.keys().cloned().collect::<Vec<_>>()`) : `Vec::<String>::new()`};`,
            );
          } else if (du.kind === 'enum' || du.kind === 'subset' || du.kind === 'lattice') {
            const upper = rsCodecStem(ctx, du.area, du.name).toUpperCase();
            lines.push(`${pad}let ${candTmp} = ${upper}_MEMBERS.iter().copied().collect::<Vec<_>>();`);
          } else if (du.kind === 'bool') {
            lines.push(`${pad}let ${candTmp} = vec![false, true];`);
          } else {
            lines.push(`${pad}let ${candTmp}: Vec<${rsType(pe.itemType, ctx)}> = Vec::new();`);
          }
        }
        if (pe.where !== undefined) {
          const innerScope = createSavedScope();
          const itemRs = escapeRustIdent(pe.binderName);
          bindInScope(ctx, innerScope, pe.binderName, itemRs, pe.itemType);
          const pred = emitRustExpr(pe.where, ctx);
          restoreScope(ctx, innerScope);
          lines.push(
            `${pad}let ${rName} = match ${candTmp}.into_iter().find(|${itemRs}| { let ${itemRs} = ${itemRs}.clone(); ${pred} }) { Some(_v) => _v, None => { ${onDisabled()} } };`,
          );
        } else {
          lines.push(
            `${pad}let ${rName} = match ${candTmp}.into_iter().next() { Some(_v) => _v, None => { ${onDisabled()} } };`,
          );
        }
        bindInScope(ctx, scope, pe.name, rName, pe.itemType);
        if (pe.binderName !== pe.name) {
          bindInScope(ctx, scope, pe.binderName, rName, pe.itemType);
        }
        break;
      }
    }
  }
}

/** Returns true when `effects` (recursively) contains at least one effect of `kind`. */
export function hasEffectKind(effects: readonly IrEffect[], kind: IrEffect['kind']): boolean {
  for (const eff of effects) {
    if (eff.kind === kind) return true;
    if (eff.kind === 'block' || eff.kind === 'for_each' || eff.kind === 'for_each_in' || eff.kind === 'ghost_block') {
      if (hasEffectKind(eff.effects, kind)) return true;
    } else if (eff.kind === 'if') {
      if (hasEffectKind(eff.thenEffects, kind)) return true;
      if (eff.elseEffects && hasEffectKind(eff.elseEffects, kind)) return true;
    }
  }
  return false;
}

/** Emits action `effects` mutating `_next` in exact source order. */
export function emitRustEffects(
  lines: string[],
  effects: readonly IrEffect[],
  ctx: RsCompileContext,
  pad: string,
): void {
  for (const eff of effects) {
    switch (eff.kind) {
      case 'assign_state': {
        const val = stripOuterParens(emitOwnedRustExpr(eff.value, emitRustExpr, ctx));
        lines.push(`${pad}if !_written_state.insert(${rsStrLit(eff.field)}) { return StepOutcome::Disabled; }`);
        lines.push(`${pad}_next.${rsSnakeName(eff.field)} = ${val};`);
        break;
      }
      case 'assign_entity': {
        const target = ctx.vars.get(eff.targetVar) ?? escapeRustIdent(eff.targetVar);
        const val = stripOuterParens(emitOwnedRustExpr(eff.value, emitRustExpr, ctx));
        const valTmp = nextTmp(ctx, '_val');
        const tgtTmp = nextTmp(ctx, '_tgt');
        const entTy = ctx.varTypes.get(eff.targetVar);
        const entU = entTy ? unwrapType(entTy) : undefined;
        const entArea = entU?.kind === 'entity' ? entU.area : ctx.areaName;
        const entInfo = entityTableInfo(entArea, eff.entityName, ctx);
        if (entInfo) {
          lines.push(`${pad}let ${tgtTmp} = ${target}.clone();`);
          lines.push(`${pad}let ${valTmp} = ${val};`);
          lines.push(`${pad}if !_written_ent.insert((${rsStrLit(eff.entityName)}, ${tgtTmp}.clone(), ${rsStrLit(eff.field)})) { return StepOutcome::Disabled; }`);
          lines.push(
            `${pad}if let Some(_row) = _next.${entInfo.field}.get_mut(&${tgtTmp}) { _row.${rsSnakeName(eff.field)} = ${valTmp}; }`,
          );
        }
        break;
      }
      case 'destroy': {
        const target = ctx.vars.get(eff.targetVar) ?? escapeRustIdent(eff.targetVar);
        const entTy = ctx.varTypes.get(eff.targetVar);
        const entU = entTy ? unwrapType(entTy) : undefined;
        const entArea = entU?.kind === 'entity' ? entU.area : ctx.areaName;
        const entInfo = entityTableInfo(entArea, eff.entityName, ctx);
        if (entInfo) {
          lines.push(`${pad}_next.${entInfo.field}.remove(&${target});`);
        }
        break;
      }
      case 'block': {
        const scope = createSavedScope();
        lines.push(`${pad}{`);
        for (const b of eff.bindings) {
          const val = stripOuterParens(emitOwnedRustExpr(b.value, emitRustExpr, ctx));
          const rName = escapeRustIdent(b.name);
          lines.push(`${pad}    let ${rName}${maybeLetTypeAnnotation(b.type, ctx)} = ${val};`);
          bindInScope(ctx, scope, b.name, rName, b.type);
        }
        emitRustEffects(lines, eff.effects, ctx, `${pad}    `);
        restoreScope(ctx, scope);
        lines.push(`${pad}}`);
        break;
      }
      case 'if': {
        const cond = stripOuterParens(emitRustExpr(eff.condition, ctx));
        lines.push(`${pad}if ${cond} {`);
        emitRustEffects(lines, eff.thenEffects, ctx, `${pad}    `);
        if (eff.elseEffects && eff.elseEffects.length > 0) {
          lines.push(`${pad}} else {`);
          emitRustEffects(lines, eff.elseEffects, ctx, `${pad}    `);
        }
        lines.push(`${pad}}`);
        break;
      }
      case 'for_each': {
        const entInfo = entityTableInfo(eff.entityArea, eff.entityName, ctx);
        if (!entInfo) break;
        const itemRs = escapeRustIdent(eff.item);
        const listTmp = nextTmp(ctx, '_fe');
        const readTbl = `${ctx.stateVar ?? '_state'}.${entInfo.field}`;
        if (eff.where !== undefined) {
          const innerScope = createSavedScope();
          bindInScope(ctx, innerScope, eff.item, itemRs, eff.entityType);
          const pred = emitRustExpr(eff.where, ctx);
          restoreScope(ctx, innerScope);
          lines.push(
            `${pad}let ${listTmp}: Vec<String> = ${readTbl}.keys().cloned().filter(|${itemRs}| { let ${itemRs} = ${itemRs}.clone(); ${pred} }).collect();`,
          );
        } else {
          lines.push(`${pad}let ${listTmp}: Vec<String> = ${readTbl}.keys().cloned().collect();`);
        }
        const innerScope = createSavedScope();
        bindInScope(ctx, innerScope, eff.item, itemRs, eff.entityType);
        lines.push(`${pad}for ${itemRs} in ${listTmp} {`);
        emitRustEffects(lines, eff.effects, ctx, `${pad}    `);
        lines.push(`${pad}}`);
        restoreScope(ctx, innerScope);
        break;
      }
      case 'for_each_in': {
        const itemRs = escapeRustIdent(eff.item);
        const iterExpr = emitRustExpr(eff.iter, ctx);
        const innerScope = createSavedScope();
        bindInScope(ctx, innerScope, eff.item, itemRs, eff.itemType);
        lines.push(`${pad}for ${itemRs} in (${iterExpr}).iter().cloned() {`);
        emitRustEffects(lines, eff.effects, ctx, `${pad}    `);
        lines.push(`${pad}}`);
        restoreScope(ctx, innerScope);
        break;
      }
      case 'ghost_block': {
        if (!ctx.stripGhost) {
          lines.push(`${pad}{`);
          emitRustEffects(lines, eff.effects, ctx, `${pad}    `);
          lines.push(`${pad}}`);
        }
        break;
      }
      case 'hole':
        lines.push(`${pad}panic!(${rsStrLit(`unresolved question hole: ${eff.question ?? '?'}`)});`);
        break;
    }
  }
}
