import { toCamelFunctionName } from '../../../core/config-codegen.ts';
import { resolveWireFieldName } from '../../../core/config-codec.ts';
import type { AreaEnv, ProgramEnv } from '../../../core/env.ts';
import type { IrAction } from '../../../core/ir/types.ts';
import type { SemType } from '../../../core/types.ts';
import { codecForType, codecForTypeEntry, compileCodecConvertExpr, wireTypeTS, type AppCodecMeta } from './app-codec.ts';
import { pascalAreaName } from './app-contracts.ts';
import { tsObjPropKey, tsPropAccess, tsTypePropKey } from './app-rewrite.ts';
import type { RowActionSpec } from './app-modular-imports.ts';
import { collectRowEntities, compileRowFieldFromInternalExpr, emitRowEntityConverters, type RowEntitySpec } from './app-row-entities.ts';
import { cloneCompileCtx, hasIdentUsage, type CompileContext, type LocalEntityInfo } from './context.ts';
import { compileIrExpr } from './expr.ts';
import { resolveTypeNameTS, sanitizeIdent, typeKey, vName } from './names.ts';
import { compilePreEffectsSequential, emitIrEffects, suppressUnusedBindings } from './pre-effects.ts';
import { compileRuntimeRefinementCheck } from './refinements.ts';

function emitSingleRowTransition(
  lines: string[],
  ra: RowActionSpec,
  entitySpecs: readonly RowEntitySpec[],
  localEntities: readonly LocalEntityInfo[],
  area: AreaEnv,
  wireCtx: CompileContext,
  oracleCtx: CompileContext,
  meta: AppCodecMeta,
  functionCase: 'snake' | 'camel',
): void {
  const act: IrAction = ra.action;
  const an = ra.analysis;
  const actPascal = pascalAreaName(act.name);
  const fnName = functionCase === 'camel' ? toCamelFunctionName(`transition_${act.name}`) : `transition_${sanitizeIdent(act.name)}`;
  const specByKey = new Map(entitySpecs.map(e => [e.key, e]));
  const epByParam = new Map(an.entityParams.map(ep => [ep.paramName, ep]));
  const inFields = act.params.map(p => {
    const wk = resolveWireFieldName(p.name, meta.areaCodec);
    const ep = epByParam.get(p.name);
    const tStr =
      ep !== undefined
        ? specByKey.get(typeKey(ep.entityArea, ep.entityName))!.rowTypeName
        : wireTypeTS(p.type, wireCtx, codecForType(p.type, meta), false, meta);
    return `  readonly ${tsTypePropKey(wk)}: ${tStr};`;
  });
  lines.push(`export interface ${actPascal}TransitionInput {`, ...inFields, '}');

  const patchProps = an.mutatedParams.map(pn => {
    const ep = epByParam.get(pn)!;
    return `readonly ${tsTypePropKey(resolveWireFieldName(pn, meta.areaCodec))}: Partial<${specByKey.get(typeKey(ep.entityArea, ep.entityName))!.rowTypeName}>`;
  });
  const createdProps = an.createdVars.map(
    cv =>
      `readonly ${tsTypePropKey(resolveWireFieldName(cv.varName, meta.areaCodec))}${cv.conditional ? '?' : ''}: ${specByKey.get(typeKey(cv.entityArea, cv.entityName))!.rowTypeName}`,
  );
  const retW = wireTypeTS(act.returnType, wireCtx, codecForType(act.returnType, meta), true, meta);
  const okParts = [`readonly ok: true`, `readonly patches: { ${patchProps.join('; ')} }`];
  if (createdProps.length > 0) okParts.push(`readonly created: { ${createdProps.join('; ')} }`);
  if (an.destroyedParams.length > 0) okParts.push('readonly destroyed: readonly string[]');
  okParts.push(`readonly result: ${retW === 'void' ? 'undefined' : retW}`);

  const variants = [`  | { ${okParts.join('; ')} }`, `  | { readonly ok: false; readonly reason: 'precondition' }`];
  if (act.errorType.kind !== 'never')
    variants.push(
      `  | { readonly ok: false; readonly reason: 'refused'; readonly error: ${wireTypeTS(act.errorType, wireCtx, codecForType(act.errorType, meta), false, meta)} }`,
    );
  lines.push(`export type ${actPascal}TransitionResult =`, variants.join('\n') + ';', '');

  const body: string[] = [];
  const aVars = new Map<string, string>();
  const aTypes = new Map<string, SemType>();
  for (const p of act.params) {
    aVars.set(p.name, vName(p.name));
    aTypes.set(p.name, p.type);
  }
  const preCtx = cloneCompileCtx(oracleCtx, { ctxVar: 'preCtx', vars: aVars, varTypes: aTypes });
  const reqLines = act.requires.map(r => `  if (!(${compileIrExpr(r, preCtx)})) return { ok: false, reason: 'precondition' };`);
  const preLines: string[] = [];
  const stepCtxInit = cloneCompileCtx(oracleCtx, { ctxVar: 'stepCtx', vars: new Map(aVars), varTypes: new Map(aTypes) });
  const { finalCtx, declaredBindings } = compilePreEffectsSequential(
    preLines,
    act.preEffects,
    stepCtxInit,
    oracleCtx,
    localEntities,
    act.name,
    act.errorType,
    false,
    false,
    (errCode, hasRef) => {
      const eo = codecForType(act.errorType, meta);
      const outLines: string[] = [];
      if (hasRef) {
        const errRf = compileRuntimeRefinementCheck('_errVal', act.errorType, `refusal of ${act.name}`, oracleCtx);
        outLines.push(`    const _errVal: ${resolveTypeNameTS(act.errorType, oracleCtx)} = ${errCode};`);
        if (errRf !== null) outLines.push(`    ${errRf}`);
        outLines.push(
          `    return { ok: false, reason: 'refused', error: ${compileCodecConvertExpr('_errVal', act.errorType, wireCtx, meta, eo, 'from', oracleCtx)} };`,
        );
      } else {
        outLines.push(
          `    return { ok: false, reason: 'refused', error: ${compileCodecConvertExpr(errCode, act.errorType, wireCtx, meta, eo, 'from', oracleCtx)} };`,
        );
      }
      return outLines;
    },
  );
  const effLines: string[] = [];
  emitIrEffects(effLines, act.effects, finalCtx, '  ');
  const retCtx = cloneCompileCtx(finalCtx, { nextCtxVar: 'nextCtx' });
  const rawRet = act.returnExpr !== undefined ? compileIrExpr(act.returnExpr, retCtx) : 'undefined';
  const retRf = compileRuntimeRefinementCheck('_retVal', act.returnType, `return of ${act.name}`, oracleCtx);
  suppressUnusedBindings(preLines, declaredBindings, `${effLines.join('\n')}\n${rawRet}\n${retRf ?? ''}`);
  const fullText = [...reqLines, ...preLines, ...effLines, rawRet, retRf ?? ''].join('\n');

  if (act.params.length === 0) body.push('  void input;');
  for (const p of act.params) {
    const pn = vName(p.name);
    const wk = resolveWireFieldName(p.name, meta.areaCodec);
    const argExpr = tsPropAccess('input', wk);
    const ep = epByParam.get(p.name);
    if (ep !== undefined) {
      const sp = specByKey.get(typeKey(ep.entityArea, ep.entityName))!;
      body.push(`  const ${pn} = ${JSON.stringify(ep.handleId)} as ${sp.oracleTypeName};`);
      body.push(`  const _rowFields_${pn} = _rowTo_${sp.converterSuffix}(${argExpr});`);
    } else if (hasIdentUsage(fullText, pn) || compileRuntimeRefinementCheck(pn, p.type, p.name, oracleCtx) !== null) {
      const po = codecForType(p.type, meta);
      body.push(`  const ${pn} = ${compileCodecConvertExpr(argExpr, p.type, wireCtx, meta, po, 'to', oracleCtx)};`);
      const rf = compileRuntimeRefinementCheck(pn, p.type, `param ${p.name}`, oracleCtx);
      if (rf !== null) body.push(`  try { ${rf} } catch { return { ok: false, reason: 'precondition' }; }`);
    }
  }

  const entGroups = new Map<string, RowEntitySpec>();
  for (const es of entitySpecs) entGroups.set(es.key, es);
  const localPoolInits = localEntities.map(le => {
    const matches = an.entityParams.filter(ep => ep.entityArea === area.areaName && ep.entityName === le.name);
    const initPairs = matches.map(m => `[${vName(m.paramName)}, _rowFields_${vName(m.paramName)}]`);
    return `${le.name}: new Map(${initPairs.length > 0 ? `[${initPairs.join(', ')}]` : ''})`;
  });
  const importedAreas = [...new Set(an.entityParams.filter(ep => ep.entityArea !== area.areaName).map(ep => ep.entityArea))];
  const importedInitParts = importedAreas.map(depName => {
    const depEntities = [...new Set(an.entityParams.filter(ep => ep.entityArea === depName).map(ep => ep.entityName))];
    const depPools = depEntities.map(eName => {
      const pairs = an.entityParams
        .filter(ep => ep.entityArea === depName && ep.entityName === eName)
        .map(m => `[${vName(m.paramName)}, _rowFields_${vName(m.paramName)}]`);
      return `${eName}: new Map([${pairs.join(', ')}])`;
    });
    return `${depName}: { entities: { ${depPools.join(', ')} } }`;
  });

  body.push(`  const state = {`);
  body.push(`    entities: { ${localPoolInits.join(', ')} },`);
  body.push(`    state: {},`);
  body.push(`    nextEntityIds: { ${localEntities.map(le => `${le.name}: 1000`).join(', ')} },`);
  if (importedInitParts.length > 0) body.push(`    imported: { ${importedInitParts.join(', ')} },`);
  body.push(`  };`);
  const stateDeclEndIdx = body.length;
  if (hasIdentUsage(reqLines.join('\n'), 'preCtx')) body.push('  const preCtx = { state };');
  body.push(...reqLines);

  const hasCreates = an.createdVars.length > 0;
  if (hasCreates) {
    body.push('  const tentative: Record<string, Map<EntityHandle, unknown>> = {};');
    body.push('  const nextIdOffset: Record<string, number> = {};');
    body.push('  const createdQueue: EntityHandle[] = [];');
    for (const le of localEntities) {
      if (hasIdentUsage(fullText, `pendingCreates_${le.name}`)) {
        body.push(`  const pendingCreates_${le.name}: { readonly handle: ${le.tsName}; readonly fields: ${le.tsName}_Fields }[] = [];`);
      }
    }
  }
  if (hasIdentUsage([...preLines, ...effLines, rawRet].join('\n'), 'stepCtx')) {
    body.push(`  const stepCtx = { state${hasCreates ? ', tentative' : ''} };`);
  }
  body.push(...preLines);

  const hasMut = hasCreates || an.mutatedParams.length > 0 || an.destroyedParams.length > 0;
  if (an.mutatedParams.length > 0) body.push('  const entityWriteKeys = new Set<string>();');
  if (hasMut)
    body.push(`  const nextEntities = { ${localEntities.map(le => `${le.name}: new Map(state.entities.${le.name})`).join(', ')} };`);
  if (hasCreates) {
    for (const le of localEntities) {
      if (hasIdentUsage(fullText, `pendingCreates_${le.name}`)) {
        body.push(`  for (const cr of pendingCreates_${le.name}) nextEntities.${le.name}.set(cr.handle, cr.fields);`);
      }
    }
  }
  for (const en of [...new Set(an.mutatedParams.map(p => epByParam.get(p)!.entityName))]) {
    const sp = entGroups.get(typeKey(area.areaName, en))!;
    body.push(
      `  const entityUpdates_${en}: { readonly handle: ${sp.oracleTypeName}; readonly patch: Partial<${sp.oracleTypeName}_Fields> }[] = [];`,
    );
  }
  for (const en of [...new Set(an.destroyedParams.map(p => epByParam.get(p)!.entityName))]) {
    const sp = entGroups.get(typeKey(area.areaName, en))!;
    body.push(`  const destroys_${en}: ${sp.oracleTypeName}[] = [];`);
  }
  body.push(...effLines);

  for (const en of [...new Set(an.mutatedParams.map(p => epByParam.get(p)!.entityName))]) {
    body.push(
      `  for (const upd of entityUpdates_${en}) { const cur = nextEntities.${en}.get(upd.handle); if (cur !== undefined) nextEntities.${en}.set(upd.handle, { ...cur, ...upd.patch }); }`,
    );
  }
  for (const en of [...new Set(an.destroyedParams.map(p => epByParam.get(p)!.entityName))]) {
    body.push(`  for (const h of destroys_${en}) nextEntities.${en}.delete(h);`);
  }
  if (hasIdentUsage(rawRet, 'nextCtx')) {
    body.push(`  const nextCtx = { state: { ...state, entities: ${hasMut ? 'nextEntities' : 'state.entities'} } };`);
  }
  let outRet: string;
  if (retW === 'void' && retRf === null) {
    if (rawRet !== 'undefined') body.push(`  void (${rawRet});`);
    outRet = 'undefined';
  } else {
    body.push(`  const _retVal: ${resolveTypeNameTS(act.returnType, oracleCtx)} = ${rawRet};`);
    if (retRf !== null) body.push(`  ${retRf}`);
    outRet =
      retW === 'void'
        ? 'undefined'
        : compileCodecConvertExpr('_retVal', act.returnType, wireCtx, meta, codecForType(act.returnType, meta), 'from', oracleCtx);
  }

  const patchEntries: string[] = [];
  for (const pn of an.mutatedParams) {
    const ep = epByParam.get(pn)!;
    const sp = entGroups.get(typeKey(ep.entityArea, ep.entityName))!;
    const opts = codecForTypeEntry(ep.entityArea, ep.entityName, meta);
    const pVar = `_patch_${sanitizeIdent(pn)}`;
    const vn = vName(pn);
    body.push(`  const ${pVar}: Partial<${sp.rowTypeName}> = {};`);
    body.push(`  const _after_${vn} = nextEntities.${ep.entityName}.get(${vn});`);
    body.push(`  if (_after_${vn} !== undefined) {`);
    body.push(`    const _mut_${vn} = ${pVar} as Record<string, unknown>;`);
    for (const [fn, ft] of sp.fields) {
      const conv = compileRowFieldFromInternalExpr(fn, ft, `_after_${vn}.${fn}`, wireCtx, oracleCtx, meta, opts);
      body.push(
        `    if (!canonEq(_after_${vn}.${fn}, _rowFields_${vn}.${fn})) _mut_${vn}[${JSON.stringify(conv.wk)}] = ${conv.valueExpr};`,
      );
    }
    body.push('  }');
    patchEntries.push(`${tsObjPropKey(resolveWireFieldName(pn, meta.areaCodec))}: ${pVar}`);
  }

  const createdEntries: string[] = [];
  const createdOmitStmts: string[] = [];
  for (const cv of an.createdVars) {
    const vn = vName(cv.varName);
    const wk = resolveWireFieldName(cv.varName, meta.areaCodec);
    const sp = entGroups.get(typeKey(cv.entityArea, cv.entityName))!;
    const conv = `_fieldsToRow_${sp.converterSuffix}(nextEntities.${cv.entityName}.get(${vn})!)`;
    if (cv.conditional) {
      createdOmitStmts.push(`if (${vn} !== null) _created[${JSON.stringify(wk)}] = ${conv};`);
    } else {
      createdEntries.push(`${tsObjPropKey(wk)}: ${conv}`);
    }
  }

  const retObjParts = [`ok: true`, `patches: { ${patchEntries.join(', ')} }`];
  if (createdOmitStmts.length > 0) {
    body.push(`  const _created: Record<string, unknown> = { ${createdEntries.join(', ')} };`);
    for (const cs of createdOmitStmts) body.push(`  ${cs}`);
    retObjParts.push(`created: _created`);
  } else if (createdEntries.length > 0) {
    retObjParts.push(`created: { ${createdEntries.join(', ')} }`);
  }
  if (an.destroyedParams.length > 0) {
    const dList = an.destroyedParams.map(pn => {
      const ep = epByParam.get(pn)!;
      const sp = entGroups.get(typeKey(ep.entityArea, ep.entityName))!;
      const wk = resolveWireFieldName(pn, meta.areaCodec);
      const rawId = `(${tsPropAccess('input', wk)}.id ?? ${JSON.stringify(wk)})`;
      const idExpr = sp.hasNonStringIdField ? `String(${rawId})` : rawId;
      return `(!nextEntities.${ep.entityName}.has(${vName(pn)}) ? [${idExpr}] : [])`;
    });
    retObjParts.push(`destroyed: [${dList.map(d => `...${d}`).join(', ')}]`);
  }
  retObjParts.push(`result: ${outRet}`);
  body.push(`  return { ${retObjParts.join(', ')} };`);
  if (!hasIdentUsage(body.slice(stateDeclEndIdx).join('\n'), 'state')) {
    body.splice(stateDeclEndIdx, 0, '  void state;');
  }

  lines.push(`export function ${fnName}(input: ${actPascal}TransitionInput): ${actPascal}TransitionResult {`, ...body, '}', '');
}

/** Emits `<area>.transitions.gen.ts` body (excluding module imports, added by `app-modular.ts`). */
export function emitRowTransitionBody(
  rowActions: readonly RowActionSpec[],
  area: AreaEnv,
  program: ProgramEnv,
  localEntities: readonly LocalEntityInfo[],
  wireCtx: CompileContext,
  oracleCtx: CompileContext,
  meta: AppCodecMeta,
  functionCase: 'snake' | 'camel',
): readonly string[] {
  const lines: string[] = [];
  const entitySpecs = collectRowEntities(rowActions, area, program, wireCtx, oracleCtx);
  for (const spec of entitySpecs) emitRowEntityConverters(lines, spec, wireCtx, oracleCtx, meta);

  const bodyTextLines: string[] = [];
  for (const ra of rowActions) {
    emitSingleRowTransition(bodyTextLines, ra, entitySpecs, localEntities, area, wireCtx, oracleCtx, meta, functionCase);
  }
  const fullText = [...lines, ...bodyTextLines].join('\n');
  const rwHelpers: string[] = [];
  if (hasIdentUsage(fullText, 'readEntityField')) {
    const localRows = entitySpecs
      .filter(sp => sp.areaName === area.areaName)
      .map(sp => `${sp.entityName}: ${sp.oracleTypeName}_Fields`)
      .join('; ');
    rwHelpers.push(
      `interface $LocalRowEntities { ${localRows} }`,
      'function readEntityField<K extends keyof $LocalRowEntities>(ctx: { readonly state: { readonly entities: Record<string, ReadonlyMap<string, unknown>> }; readonly tentative?: Record<string, Map<string, unknown>> }, kind: K, handle: string): $LocalRowEntities[K] {',
      '  const tent = ctx.tentative?.[kind as string]?.get(handle);',
      '  if (tent !== undefined) return tent as $LocalRowEntities[K];',
      '  const row = ctx.state.entities[kind as string]?.get(handle);',
      '  if (row === undefined) throw new SpecDanglingReferenceError(`Entity ${handle} is not live`);',
      '  return row as $LocalRowEntities[K];',
      '}',
    );
  }
  if (hasIdentUsage(fullText, '$readImportedEntityField')) {
    const byDep = new Map<string, RowEntitySpec[]>();
    for (const sp of entitySpecs) {
      if (sp.areaName === area.areaName) continue;
      const arr = byDep.get(sp.areaName) ?? [];
      arr.push(sp);
      byDep.set(sp.areaName, arr);
    }
    const depFields = [...byDep.entries()]
      .map(([dn, specs]) => `readonly ${dn}: { ${specs.map(s => `readonly ${s.entityName}: ${s.oracleTypeName}_Fields`).join('; ')} }`)
      .join('; ');
    rwHelpers.push(
      `interface $ImportedRowEntities { ${depFields} }`,
      'function $readImportedEntityField<A extends keyof $ImportedRowEntities, K extends keyof $ImportedRowEntities[A] & string>(ctx: { readonly state: { readonly imported?: Record<string, { readonly entities: Record<string, ReadonlyMap<string, unknown>> }> } }, dep: A, kind: K, handle: string): $ImportedRowEntities[A][K] {',
      '  const row = ctx.state.imported?.[dep as string]?.entities?.[kind as string]?.get(handle);',
      '  if (row === undefined) throw new SpecDanglingReferenceError(`Imported entity ${String(dep)}.${kind} ${handle} is not live`);',
      '  return row as $ImportedRowEntities[A][K];',
      '}',
    );
  }
  if (rwHelpers.length > 0) rwHelpers.push('');
  return [...lines, ...rwHelpers, ...bodyTextLines];
}
