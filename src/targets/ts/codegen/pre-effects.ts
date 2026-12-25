import { formatDecimal } from '../../../core/eval/decimal.ts';
import { enumerateFiniteValues } from '../../../core/eval/enumerate.ts';
import type { CanonValue } from '../../../core/eval/values.ts';
import { extractLinearIntBounds, needsBoxedOption } from '../../../core/ir/canonical.ts';
import type { IrCreateField, IrPreEffect } from '../../../core/ir/types.ts';
import { unwrapType, type SemType } from '../../../core/types.ts';
import { cloneCompileCtx, compareFnExprForType, hasIdentUsage, type CompileContext, type LocalEntityInfo } from './context.ts';
import { compileIrExpr } from './expr.ts';
import { resolveTypeNameTS, sanitizeIdent, typeKey, vName } from './names.ts';
import { compileRuntimeRefinementCheck } from './refinements.ts';

function canonValToTsLit(val: CanonValue, t: SemType, ctx: CompileContext): string | null {
  switch (val.kind) {
    case 'unit':
      return 'undefined';
    case 'bool':
      return val.value ? 'true' : 'false';
    case 'int':
    case 'timestamp':
    case 'duration':
      return `${val.kind === 'int' ? val.value : val.ticks}n`;
    case 'decimal':
      return ctx.decimalRuntime === 'metior'
        ? `parseCanonDecimalLiteral(${JSON.stringify(formatDecimal(val))})`
        : `makeCanonDecimal(${val.mantissa}n, ${val.scale})`;
    case 'interval': {
      const u = unwrapType(t);
      const elT = u.kind === 'interval' ? u.elem : ({ kind: 'error' } as const);
      const s = canonValToTsLit(val.start, elT, ctx);
      const e = canonValToTsLit(val.end, elT, ctx);
      return s !== null && e !== null ? `{ start: ${s}, end: ${e} }` : null;
    }
    case 'string':
      return JSON.stringify(val.value);
    case 'enum':
    case 'lattice':
      return `${JSON.stringify(val.member)} as const`;
    case 'option': {
      const u = unwrapType(t);
      const elemT = u.kind === 'option' ? u.elem : ({ kind: 'error' } as const);
      if (needsBoxedOption(elemT)) {
        if (val.value === null) return `canonNone<${resolveTypeNameTS(elemT, ctx)}>()`;
        const inner = canonValToTsLit(val.value, elemT, ctx);
        return inner !== null ? `canonSome(${inner})` : null;
      }
      if (val.value === null) return `(null as ${resolveTypeNameTS(t, ctx)})`;
      return canonValToTsLit(val.value, elemT, ctx);
    }
    case 'result': {
      const u = unwrapType(t);
      const okT = u.kind === 'result' ? u.ok : ({ kind: 'error' } as const);
      const errT = u.kind === 'result' ? u.err : ({ kind: 'error' } as const);
      const inner = canonValToTsLit(val.value, val.ok ? okT : errT, ctx);
      if (inner === null) return null;
      const okTs = resolveTypeNameTS(okT, ctx);
      const errTs = resolveTypeNameTS(errT, ctx);
      return val.ok ? `ok<${okTs}, ${errTs}>(${inner})` : `err<${errTs}, ${okTs}>(${inner})`;
    }
    case 'tuple': {
      const u = unwrapType(t);
      const els = val.elements.map((el, i) => canonValToTsLit(el, u.kind === 'tuple' ? u.elems[i]! : { kind: 'error' }, ctx));
      return els.some(x => x === null) ? null : `([${els.join(', ')}] as const)`;
    }
    case 'record': {
      const u = unwrapType(t);
      const parts = val.fields.map(f => {
        const ft = u.kind === 'record' ? (u.fields.get(f.name) ?? { kind: 'error' as const }) : { kind: 'error' as const };
        const v = canonValToTsLit(f.value, ft, ctx);
        return v !== null ? `${f.name}: ${v}` : null;
      });
      return parts.some(x => x === null) ? null : `{ ${parts.join(', ')} }`;
    }
    case 'union': {
      const u = unwrapType(t);
      const argTs = u.kind === 'union' ? (u.namedVariants?.get(val.variant)?.map(f => f.type) ?? u.variants.get(val.variant) ?? []) : [];
      if (val.args.length === 0) return `{ kind: ${JSON.stringify(val.variant)} as const }`;
      const args = val.args.map((a, i) => canonValToTsLit(a, argTs[i] ?? { kind: 'error' }, ctx));
      return args.some(x => x === null) ? null : `{ kind: ${JSON.stringify(val.variant)} as const, args: [${args.join(', ')}] as const }`;
    }
    default:
      return null;
  }
}

export function compileChooseDomainExpr(
  pe: Extract<IrPreEffect, { kind: 'choose' }>,
  stepCtx: CompileContext,
  baseCtx: CompileContext,
): string {
  if (pe.domain.kind === 'in') {
    return compileIrExpr(pe.domain.iter, stepCtx);
  }
  const t = pe.domain.domainType;
  const u = unwrapType(t);
  if (u.kind === 'entity') {
    const prefix = u.area !== baseCtx.area.areaName ? `imported.${u.area}.` : '';
    return `canonSort([...${stepCtx.ctxVar}.state.${prefix}entities.${u.name}.keys()], compareHandles)`;
  }
  if (u.kind === 'atom') {
    const prefix = u.area !== baseCtx.area.areaName ? `imported.${u.area}.` : '';
    return `${stepCtx.ctxVar}.state.${prefix}atoms.${u.name}`;
  }
  if (u.kind === 'bool') return '([false, true] as const)';
  if (u.kind === 'enum' || u.kind === 'lattice' || u.kind === 'subset') {
    const tsName = baseCtx.tsNameByKey.get(typeKey(u.area, u.name)) ?? sanitizeIdent(u.name);
    return `MEMBERS_${tsName}`;
  }
  if (t.kind === 'refined' && t.base === 'int' && t.max - t.min <= 256) {
    const els: string[] = [];
    for (let v = t.min; v <= t.max; v++) els.push(`${v}n`);
    return `[${els.join(', ')}]`;
  }
  if (t.kind === 'refined_alias' && (u.kind === 'int' || u.kind === 'timestamp' || u.kind === 'duration')) {
    const { min, max } = extractLinearIntBounds(t.where, baseCtx.area, baseCtx.program);
    if (min <= max && max - min <= 256n) {
      const els: string[] = [];
      for (let v = min; v <= max; v++) els.push(`${v}n`);
      const tsName = baseCtx.tsNameByKey.get(typeKey(t.area, t.name)) ?? sanitizeIdent(t.name);
      return `[${els.join(', ')}].filter(wf_${tsName})`;
    }
  }
  const finite = enumerateFiniteValues(t, baseCtx.area, baseCtx.program, { allowOpaqueLeaf: false, maxSize: 256 });
  if (finite !== null) {
    const items = finite.map(v => canonValToTsLit(v, t, baseCtx));
    if (items.every((x): x is string => x !== null)) {
      return `([${items.join(', ')}] as readonly (${resolveTypeNameTS(t, baseCtx)})[])`;
    }
  }
  return `([] as readonly (${resolveTypeNameTS(t, baseCtx)})[])`;
}

function emitCreateAlloc(
  lines: string[],
  pad: string,
  handleVar: string,
  suffix: string,
  entName: string,
  entTs: string,
  fields: readonly IrCreateField[],
  evalCtx: CompileContext,
  baseCtx: CompileContext,
): void {
  const fieldsCode = fields.map(fi => `${fi.name}: ${compileIrExpr(fi.value, evalCtx)}`).join(', ');
  lines.push(`${pad}const _off_${suffix} = nextIdOffset[${JSON.stringify(entName)}] ?? 0;`);
  lines.push(`${pad}nextIdOffset[${JSON.stringify(entName)}] = _off_${suffix} + 1;`);
  lines.push(`${pad}const ${handleVar} = \`${entName}#\${state.nextEntityIds.${entName} + _off_${suffix}}\` as ${entTs};`);
  lines.push(`${pad}const _row_${suffix}: ${entTs}_Fields = { ${fieldsCode} };`);
  for (const fi of fields) {
    if (!fi.needsRefinement) continue;
    const rf = compileRuntimeRefinementCheck(`_row_${suffix}.${fi.name}`, fi.fieldType, `create ${entName}.${fi.name}`, baseCtx);
    if (rf !== null) lines.push(`${pad}${rf}`);
  }
  lines.push(`${pad}let _tmap_${suffix} = tentative[${JSON.stringify(entName)}];`);
  lines.push(
    `${pad}if (_tmap_${suffix} === undefined) { _tmap_${suffix} = new Map(); tentative[${JSON.stringify(entName)}] = _tmap_${suffix}; }`,
  );
  lines.push(`${pad}_tmap_${suffix}.set(${handleVar}, _row_${suffix});`);
  lines.push(`${pad}createdQueue.push(${handleVar});`);
  lines.push(`${pad}pendingCreates_${entName}.push({ handle: ${handleVar}, fields: { ..._row_${suffix} } });`);
}

export interface PreEffectCompileResult {
  readonly finalCtx: CompileContext;
  readonly declaredBindings: readonly { readonly vn: string; readonly lineIdx: number }[];
}

/** Suppresses `--noUnusedLocals` for declared bindings not referenced in subsequent text. */
export function suppressUnusedBindings(
  lines: string[],
  bindings: readonly { readonly vn: string; readonly lineIdx: number }[],
  trailingText: string,
): void {
  const insertions: { readonly idx: number; readonly stmt: string }[] = [];
  for (const b of bindings) {
    const rest = [lines.slice(b.lineIdx + 1).join('\n'), trailingText].join('\n');
    if (!hasIdentUsage(rest, b.vn)) insertions.push({ idx: b.lineIdx, stmt: `  void ${b.vn};` });
  }
  for (let i = insertions.length - 1; i >= 0; i--) {
    const ins = insertions[i]!;
    lines.splice(ins.idx + 1, 0, ins.stmt);
  }
}

/** Compiles sequential `IrPreEffect` statements (`let`, `create`, `create_each`, `choose`, `refuse`) into `lines`. */
export function compilePreEffectsSequential(
  lines: string[],
  preEffects: readonly IrPreEffect[],
  stepCtx: CompileContext,
  baseCtx: CompileContext,
  localEntities: readonly LocalEntityInfo[],
  actionName: string,
  errorType: SemType,
  isQuery: boolean,
  returnNullOnAbort = false,
  onRefuse?: (errCodeExpr: string, hasErrorRefinement: boolean) => readonly string[],
): PreEffectCompileResult {
  const stepVars = new Map(stepCtx.vars);
  const stepTypes = new Map(stepCtx.varTypes);
  const curCtx = () => cloneCompileCtx(stepCtx, { vars: stepVars, varTypes: stepTypes });
  const declaredBindings: { readonly vn: string; readonly lineIdx: number }[] = [];

  for (let i = 0; i < preEffects.length; i++) {
    const pe = preEffects[i]!;
    const c = curCtx();
    switch (pe.kind) {
      case 'let_expr': {
        const vn = vName(pe.name);
        const valCode = compileIrExpr(pe.value, c);
        const rf =
          pe.needsRefinement && pe.declaredType !== undefined
            ? compileRuntimeRefinementCheck(vn, pe.declaredType, `let ${pe.name}`, baseCtx)
            : null;
        const typeAnn = rf !== null && pe.declaredType !== undefined ? `: ${resolveTypeNameTS(pe.declaredType, baseCtx)}` : '';
        lines.push(`  const ${vn}${typeAnn} = ${valCode};`);
        const declIdx = lines.length - 1;
        if (rf !== null) {
          lines.push(`  ${rf}`);
        } else {
          declaredBindings.push({ vn, lineIdx: declIdx });
        }
        stepVars.set(pe.name, vn);
        stepTypes.set(pe.name, pe.type);
        break;
      }
      case 'refuse': {
        const condCode = compileIrExpr(pe.condition, c);
        const errCode = compileIrExpr(pe.errorExpr, c);
        lines.push(`  if (${condCode}) {`);
        if (onRefuse !== undefined) {
          lines.push(...onRefuse(errCode, pe.errorNeedsRefinement));
        } else if (isQuery) {
          if (pe.errorNeedsRefinement) {
            const errRf = compileRuntimeRefinementCheck('_errVal', errorType, `refusal of ${actionName}`, baseCtx);
            const errTypeAnn = errRf !== null ? `: ${resolveTypeNameTS(errorType, baseCtx)}` : '';
            lines.push(`    const _errVal${errTypeAnn} = ${errCode};`);
            if (errRf !== null) lines.push(`    ${errRf}`);
            lines.push('    return err(_errVal);');
          } else {
            lines.push(`    return err(${errCode});`);
          }
        } else if (returnNullOnAbort) {
          lines.push(`    void (${errCode}); return null;`);
        } else {
          lines.push('    if (checkOnly) return { enabled: true };');
          if (pe.errorNeedsRefinement) {
            const errRf = compileRuntimeRefinementCheck('_errVal', errorType, `refusal of ${actionName}`, baseCtx);
            const errTypeAnn = errRf !== null ? `: ${resolveTypeNameTS(errorType, baseCtx)}` : '';
            lines.push(`    const _errVal${errTypeAnn} = ${errCode};`);
            if (errRf !== null) lines.push(`    ${errRf}`);
            lines.push(
              `    return { enabled: true, step: { nextState: state, outcome: { action: ${JSON.stringify(actionName)}, result: err(_errVal) }, createdQueue: [] } };`,
            );
          } else {
            lines.push(
              `    return { enabled: true, step: { nextState: state, outcome: { action: ${JSON.stringify(actionName)}, result: err(${errCode}) }, createdQueue: [] } };`,
            );
          }
        }
        lines.push('  }');
        break;
      }
      case 'choose': {
        const vn = vName(pe.name);
        const itemTs = resolveTypeNameTS(pe.itemType, baseCtx);
        const resTs = resolveTypeNameTS(pe.itemType, baseCtx);
        const rawDomain = compileChooseDomainExpr(pe, c, baseCtx);
        let filteredExpr = rawDomain;
        if (pe.where !== undefined) {
          const bVar = vName(pe.binderName);
          const wVars = new Map(stepVars);
          const wTypes = new Map(stepTypes);
          wVars.set(pe.binderName, bVar);
          wTypes.set(pe.binderName, pe.itemType);
          const whereCode = compileIrExpr(pe.where, cloneCompileCtx(c, { vars: wVars, varTypes: wTypes }));
          const voidB = hasIdentUsage(whereCode, bVar) ? '' : `void ${bVar}; `;
          filteredExpr = `(${rawDomain}).filter((${bVar}: ${itemTs}) => { ${voidB}return ${whereCode}; })`;
        }
        const cmp = compareFnExprForType(pe.itemType, baseCtx);
        lines.push(`  const _cands_${vn} = canonSort(${filteredExpr}, ${cmp});`);
        if (isQuery) {
          lines.push(
            `  if (_cands_${vn}.length === 0) throw new SpecExecutionAbortError(${JSON.stringify(`Empty choose domain for "${pe.binderName}" in query "${actionName}"`)});`,
          );
          lines.push(`  const ${vn}: ${resTs} = _cands_${vn}[0]!;`);
        } else if (returnNullOnAbort) {
          lines.push(`  if (_cands_${vn}.length === 0) return null;`);
          lines.push(`  const ${vn}: ${resTs} = _cands_${vn}[0]!;`);
          lines.push('  void witnesses;');
        } else {
          lines.push(
            `  if (_cands_${vn}.length === 0) { if (checkOnly) return { enabled: false }; throw new SpecExecutionAbortError(${JSON.stringify(`Empty choose domain for "${pe.binderName}" in action "${actionName}"`)}); }`,
          );
          lines.push(`  let ${vn}: ${resTs};`);
          lines.push('  if (witnesses !== undefined) {');
          lines.push(
            `    if (!Object.prototype.hasOwnProperty.call(witnesses, ${JSON.stringify(pe.binderName)})) throw new SpecChooseWitnessError(${JSON.stringify(`Missing witness for "${pe.binderName}" in action "${actionName}"`)});`,
          );
          lines.push(`    const _w_${vn} = witnesses[${JSON.stringify(pe.binderName)}];`);
          lines.push(`    const _hit_${vn} = _cands_${vn}.find((_c) => canonEq(_c, _w_${vn}));`);
          lines.push(
            `    if (_hit_${vn} === undefined) throw new SpecChooseWitnessError(${JSON.stringify(`Invalid witness for "${pe.binderName}" in action "${actionName}"`)});`,
          );
          lines.push(`    ${vn} = _hit_${vn};`);
          lines.push('  } else {');
          lines.push(`    ${vn} = _cands_${vn}[0]!;`);
          lines.push('  }');
        }
        if (pe.needsRefinement && pe.declaredType !== undefined) {
          const rf = compileRuntimeRefinementCheck(vn, pe.declaredType, `choose ${pe.name}`, baseCtx);
          if (rf !== null) lines.push(`  ${rf}`);
        } else {
          declaredBindings.push({ vn, lineIdx: lines.length - 1 });
        }
        stepVars.set(pe.name, vn);
        stepTypes.set(pe.name, pe.itemType);
        break;
      }
      case 'create': {
        const vn = vName(pe.name);
        const entName = pe.entityName;
        const entTs = localEntities.find(e => e.name === entName)?.tsName ?? sanitizeIdent(entName);
        if (pe.when !== undefined) {
          const boxed = needsBoxedOption(pe.entityType);
          const optTs = resolveTypeNameTS(pe.type, baseCtx);
          const noneExpr = boxed ? `canonNone<${entTs}>()` : `(null as ${optTs})`;
          lines.push(`  let ${vn}: ${optTs} = ${noneExpr};`);
          const declIdx = lines.length - 1;
          lines.push(`  if (${compileIrExpr(pe.when, c)}) {`);
          emitCreateAlloc(lines, '    ', `_h_${vn}`, vn, entName, entTs, pe.fields, c, baseCtx);
          lines.push(`    ${vn} = ${boxed ? `canonSome(_h_${vn})` : `_h_${vn}`};`);
          lines.push('  }');
          declaredBindings.push({ vn, lineIdx: lines.length - 1 });
          void declIdx;
        } else {
          emitCreateAlloc(lines, '  ', vn, vn, entName, entTs, pe.fields, c, baseCtx);
          declaredBindings.push({ vn, lineIdx: lines.length - 1 });
        }
        stepVars.set(pe.name, vn);
        stepTypes.set(pe.name, pe.type);
        break;
      }
      case 'create_each': {
        const vn = vName(pe.name);
        const entName = pe.entityName;
        const entTs = localEntities.find(e => e.name === entName)?.tsName ?? sanitizeIdent(entName);
        const itemVn = vName(pe.item);
        const iterCode = compileIrExpr(pe.iter, c);
        lines.push(
          `  const ${vn}: (${pe.collectionKind === 'set' ? `readonly [${resolveTypeNameTS(pe.itemType, baseCtx)}, ${entTs}]` : entTs})[] = [];`,
        );
        lines.push(`  for (const ${itemVn} of ${iterCode}) {`);
        const loopVars = new Map(stepVars);
        const loopTypes = new Map(stepTypes);
        loopVars.set(pe.item, itemVn);
        loopTypes.set(pe.item, pe.itemType);
        const loopCtx = cloneCompileCtx(c, { vars: loopVars, varTypes: loopTypes });
        const bodyBuf: string[] = [];
        emitCreateAlloc(bodyBuf, '    ', `_h_${vn}`, vn, entName, entTs, pe.fields, loopCtx, baseCtx);
        if (pe.collectionKind === 'set') bodyBuf.push(`    ${vn}.push([${itemVn}, _h_${vn}] as const);`);
        else bodyBuf.push(`    ${vn}.push(_h_${vn});`);
        if (!hasIdentUsage(bodyBuf.join('\n'), itemVn)) lines.push(`    void ${itemVn};`);
        lines.push(...bodyBuf);
        lines.push('  }');
        declaredBindings.push({ vn, lineIdx: lines.length - 1 });
        stepVars.set(pe.name, vn);
        stepTypes.set(pe.name, pe.type);
        break;
      }
    }
  }
  return { finalCtx: curCtx(), declaredBindings };
}

export { emitIrEffects } from './effects.ts';
