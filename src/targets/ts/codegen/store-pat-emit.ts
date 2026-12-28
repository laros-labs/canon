/**
 * Pattern condition compilation and effect lowering helpers for TypeScript
 * StorePort codegen (`store-commands.ts` / `store-batch-emit.ts`).
 */

import type { ProgramEnv } from '../../../core/env.ts';
import {
  collectReferencedExternAreas,
  externGuardFactoryTs,
  externInterfaceName,
  externsParamTypeTs,
  getAreaExternDepPlan,
  type AreaExternDepPlan,
} from '../../../core/glue/extern-deps.ts';
import { needsBoxedOption } from '../../../core/ir/canonical.ts';
import type { TransactionPlan } from '../../../core/ir/plan-types.ts';
import type { IrEffect, IrExpr, IrPat, ResolvedAccessPath } from '../../../core/ir/types.ts';
import { unwrapType, type SemType } from '../../../core/types.ts';
import { sanitizeIdent } from './names.ts';
import type { StoreAreaPlan } from './store-types.ts';

export interface CmdCtx {
  readonly plan: StoreAreaPlan;
  readonly txPlan: TransactionPlan;
  readonly vars: ReadonlyMap<string, string>;
  readonly varTypes: ReadonlyMap<string, SemType>;
  readonly inNext: boolean;
  readonly usesBigInt: boolean;
  readonly tmp: { value: number };
  readonly program?: ProgramEnv;
  readonly externPlan?: AreaExternDepPlan;
  readonly externVar?: string;
  readonly externOwners?: readonly string[];
}

export function makeStoreCmdCtx(
  plan: StoreAreaPlan,
  txPlan: TransactionPlan,
  vars: ReadonlyMap<string, string>,
  varTypes: ReadonlyMap<string, SemType>,
  usesBigInt: boolean,
  program: ProgramEnv,
  extPlan: AreaExternDepPlan | undefined,
  ownerAreas: readonly string[],
): CmdCtx {
  return {
    plan,
    txPlan,
    vars,
    varTypes,
    inNext: false,
    usesBigInt,
    tmp: { value: 0 },
    program,
    ...(extPlan !== undefined ? { externPlan: extPlan } : {}),
    ...(ownerAreas.length > 0 ? { externVar: '_externs', externOwners: ownerAreas } : {}),
  };
}

export function emitStoreExternPrelude(
  lines: string[],
  targetKind: 'action' | 'query',
  areaName: string,
  declName: string,
  portVar: string,
  ownerAreas: readonly string[],
): void {
  const typeExpr = externsParamTypeTs(ownerAreas);
  lines.push(
    `  const _rawExt = externs ?? (${portVar} as { readonly externs?: ${typeExpr} }).externs;`,
    `  if (_rawExt === undefined) throw new Error(${JSON.stringify(`E821: Missing required externs for ${targetKind} ${areaName}.${declName}.`)});`,
    `  const _externs = ${ownerAreas.length === 1 ? `${externGuardFactoryTs(ownerAreas[0]!)}(_rawExt)` : `{ ${ownerAreas.map(t => `${t}: ${externGuardFactoryTs(t)}(_rawExt.${t})`).join(', ')} }`};`,
  );
}

export function collectStoreExternImportLines(plan: StoreAreaPlan, program: ProgramEnv, bodyText: string): readonly string[] {
  const extPlan = getAreaExternDepPlan(plan.area, program);
  const out: string[] = [];
  for (const owner of collectReferencedExternAreas(bodyText, extPlan.allOwnerAreas, 'ts')) {
    const iface = externInterfaceName(owner);
    const factory = externGuardFactoryTs(owner);
    const parts: string[] = [];
    if (new RegExp(`\\b${iface}\\b`).test(bodyText)) parts.push(`type ${iface}`);
    if (new RegExp(`\\b${factory}\\b`).test(bodyText)) parts.push(factory);
    if (parts.length > 0) out.push(`import { ${parts.join(', ')} } from ${JSON.stringify(`./${owner}.externs.canon.ts`)};`);
  }
  return out;
}

export function vIdent(name: string): string {
  return `v_${sanitizeIdent(name)}`;
}

export function cloneCmdCtx(
  ctx: CmdCtx,
  extraVars?: ReadonlyMap<string, string>,
  extraTypes?: ReadonlyMap<string, SemType>,
  inNext?: boolean,
): CmdCtx {
  const vars = extraVars ? new Map([...ctx.vars, ...extraVars]) : ctx.vars;
  const varTypes = extraTypes ? new Map([...ctx.varTypes, ...extraTypes]) : ctx.varTypes;
  return { ...ctx, vars, varTypes, inNext: inNext ?? ctx.inNext };
}

export function compilePatCondition(
  pat: IrPat,
  scrutVar: string,
  ctx: CmdCtx,
  bindings: Map<string, string>,
  bindTypes: Map<string, SemType>,
  scrutType?: SemType,
): string {
  const scrutU = scrutType !== undefined ? unwrapType(scrutType) : undefined;
  const isBoxedOpt = scrutU?.kind === 'option' && needsBoxedOption(scrutU.elem);
  switch (pat.kind) {
    case 'wildcard':
      return 'true';
    case 'paren':
      return compilePatCondition(pat.inner, scrutVar, ctx, bindings, bindTypes, scrutType);
    case 'bool':
      return `(${scrutVar} === ${pat.value ? 'true' : 'false'})`;
    case 'none':
      return isBoxedOpt ? `(${scrutVar}.tag === "none")` : `(${scrutVar} === null)`;
    case 'binder':
      bindings.set(pat.name, scrutVar);
      bindTypes.set(pat.name, pat.type);
      return 'true';
    case 'some':
      return isBoxedOpt
        ? `(${scrutVar}.tag === "some" && ${compilePatCondition(pat.inner, `(${scrutVar}).value`, ctx, bindings, bindTypes, scrutU.elem)})`
        : `(${scrutVar} !== null && ${compilePatCondition(pat.inner, scrutVar, ctx, bindings, bindTypes, scrutU?.kind === 'option' ? scrutU.elem : undefined)})`;
    case 'ok':
    case 'err': {
      const want = pat.kind === 'ok' ? 'true' : 'false';
      const innerT = scrutU?.kind === 'result' ? (pat.kind === 'ok' ? scrutU.ok : scrutU.err) : undefined;
      return `((${scrutVar}).ok === ${want} && ${compilePatCondition(pat.inner, `(${scrutVar}).value`, ctx, bindings, bindTypes, innerT)})`;
    }
    case 'variant': {
      if (pat.targetKind === 'enum') return `(${scrutVar} === ${JSON.stringify(pat.variantName)})`;
      const unionU = scrutU?.kind === 'union' ? scrutU : unwrapType(pat.type);
      const uDef = unionU.kind === 'union' ? unionU : undefined;
      const accessMode = ctx.txPlan.variantAccessModeFor(uDef, pat.variantName);
      const namedFields = accessMode === 'access_by_field_name' ? uDef?.namedVariants?.get(pat.variantName) : undefined;
      const posArgTs = uDef?.variants.get(pat.variantName);
      const argsCond = pat.args.map((a, i) => {
        if (accessMode === 'access_by_field_name' && namedFields !== undefined && namedFields[i] !== undefined) {
          const nf = namedFields[i]!;
          return compilePatCondition(a, `(${scrutVar}).${sanitizeIdent(nf.name)}`, ctx, bindings, bindTypes, nf.type);
        }
        return compilePatCondition(a, `(${scrutVar}).args[${i}]`, ctx, bindings, bindTypes, posArgTs?.[i] ?? pat.argTypes[i]);
      });
      return [`((${scrutVar}).kind === ${JSON.stringify(pat.variantName)})`, ...argsCond].join(' && ');
    }
    case 'tuple': {
      const parts = pat.elements.map((el, i) =>
        compilePatCondition(el, `(${scrutVar})[${i}]`, ctx, bindings, bindTypes, scrutU?.kind === 'tuple' ? scrutU.elems[i] : undefined),
      );
      return parts.length > 0 ? `(${parts.join(' && ')})` : 'true';
    }
    case 'record': {
      const parts = pat.fieldPats.map(fp =>
        compilePatCondition(
          fp.pattern,
          `(${scrutVar}).${fp.name}`,
          ctx,
          bindings,
          bindTypes,
          scrutU?.kind === 'record' ? scrutU.fields.get(fp.name) : undefined,
        ),
      );
      return parts.length > 0 ? `(${parts.join(' && ')})` : 'true';
    }
    case 'any_of': {
      const parts = pat.items.map(it => compilePatCondition(it, scrutVar, ctx, bindings, bindTypes, scrutType));
      return parts.length > 0 ? `(${parts.join(' || ')})` : 'false';
    }
    case 'set': {
      const want = JSON.stringify(pat.items);
      return `((_s: readonly unknown[], _w: readonly string[]) => { const _a = dedupSortBy(Array.isArray(_s) ? _s : Array.from(_s as Iterable<unknown>), _x => _x); return _a.length === _w.length && _w.every(_x => _a.some(_y => storeValuesEqual(_y, _x))); })(${scrutVar}, ${want})`;
    }
    case 'in_subset': {
      const su = unwrapType(pat.subset);
      const mems = su.kind === 'subset' ? su.members : [];
      return `(${JSON.stringify(mems)}.includes(${scrutVar}))`;
    }
  }
}

export function emitStoreEffects(
  lines: string[],
  effects: readonly IrEffect[],
  ctx: CmdCtx,
  pad: string,
  compileExprFn: (e: IrExpr, c: CmdCtx) => string,
  compileAccessPathFn: (ap: ResolvedAccessPath, c: CmdCtx) => string,
): void {
  for (const eff of effects) {
    switch (eff.kind) {
      case 'ghost_block':
        continue;
      case 'assign_state':
        lines.push(`${pad}await _batch.assignState(${JSON.stringify(eff.field)}, ${compileExprFn(eff.value, ctx)});`);
        break;
      case 'assign_entity': {
        const ent = ctx.plan.entitiesByName.get(eff.entityName);
        if (ent === undefined) break;
        const target = ctx.vars.get(eff.targetVar) ?? vIdent(eff.targetVar);
        lines.push(
          `${pad}await _batch.assign${ent.pascal}Field(${target}, ${JSON.stringify(eff.field)}, ${compileExprFn(eff.value, ctx)});`,
        );
        break;
      }
      case 'destroy': {
        const ent = ctx.plan.entitiesByName.get(eff.entityName);
        if (ent === undefined) break;
        const target = ctx.vars.get(eff.targetVar) ?? vIdent(eff.targetVar);
        lines.push(`${pad}await _batch.delete${ent.pascal}(${target});`);
        break;
      }
      case 'block': {
        lines.push(`${pad}{`);
        const bVars = new Map(ctx.vars);
        const bTypes = new Map(ctx.varTypes);
        for (const b of eff.bindings) {
          const bn = vIdent(b.name);
          lines.push(`${pad}  const ${bn} = ${compileExprFn(b.value, cloneCmdCtx(ctx, bVars, bTypes))};`);
          bVars.set(b.name, bn);
          bTypes.set(b.name, b.type);
        }
        emitStoreEffects(lines, eff.effects, cloneCmdCtx(ctx, bVars, bTypes), pad + '  ', compileExprFn, compileAccessPathFn);
        lines.push(`${pad}}`);
        break;
      }
      case 'if':
        lines.push(`${pad}if (${compileExprFn(eff.condition, ctx)}) {`);
        emitStoreEffects(lines, eff.thenEffects, ctx, pad + '  ', compileExprFn, compileAccessPathFn);
        if (eff.elseEffects !== undefined) {
          lines.push(`${pad}} else {`);
          emitStoreEffects(lines, eff.elseEffects, ctx, pad + '  ', compileExprFn, compileAccessPathFn);
        }
        lines.push(`${pad}}`);
        break;
      case 'for_each': {
        const ent = ctx.plan.entitiesByName.get(eff.entityName);
        if (ent === undefined) break;
        const iv = vIdent(eff.item);
        const rowsExpr =
          eff.resolvedAccessPath !== undefined ? compileAccessPathFn(eff.resolvedAccessPath, ctx) : `(await _batch.listAll${ent.pascal}())`;
        const sub = cloneCmdCtx(ctx, new Map([[eff.item, iv]]), new Map([[eff.item, eff.entityType]]));
        const filterExpr =
          eff.resolvedAccessPath?.residualFilter !== undefined
            ? compileExprFn(eff.resolvedAccessPath.residualFilter, sub)
            : eff.resolvedAccessPath === undefined && eff.where !== undefined
              ? compileExprFn(eff.where, sub)
              : null;
        lines.push(`${pad}for (const _row of ${rowsExpr}) {`);
        lines.push(`${pad}  const ${iv} = _row.${ent.keyField};`);
        if (filterExpr !== null) lines.push(`${pad}  if (!(${filterExpr})) continue;`);
        emitStoreEffects(lines, eff.effects, sub, pad + '  ', compileExprFn, compileAccessPathFn);
        lines.push(`${pad}}`);
        break;
      }
      case 'for_each_in': {
        const iv = vIdent(eff.item);
        const rawIter = compileExprFn(eff.iter, ctx);
        const iterU = unwrapType(eff.iter.type);
        const iterExpr = iterU.kind === 'set' && unwrapType(iterU.elem).kind === 'entity' ? `dedupSortBy(${rawIter}, _x => _x)` : rawIter;
        const sub = cloneCmdCtx(ctx, new Map([[eff.item, iv]]), new Map([[eff.item, eff.itemType]]));
        lines.push(`${pad}for (const ${iv} of ${iterExpr}) {`);
        emitStoreEffects(lines, eff.effects, sub, pad + '  ', compileExprFn, compileAccessPathFn);
        lines.push(`${pad}}`);
        break;
      }
      case 'hole':
        lines.push(`${pad}throw new Error(${JSON.stringify(eff.question ?? 'Unresolved question hole')});`);
        break;
    }
  }
}
