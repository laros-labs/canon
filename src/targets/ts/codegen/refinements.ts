import { hasRefinement, needsBoxedOption } from '../../../core/ir/canonical.ts';
import type { IrStateField } from '../../../core/ir/types.ts';
import { containsEntityType, type SemType } from '../../../core/types.ts';
import { nextTmp, type CompileContext, type LocalEntityInfo } from './context.ts';
import { resolveTypeNameTS, sanitizeIdent, typeKey } from './names.ts';

function emitMapForOf(kVar: string, vVar: string, kBody: string | null, vBody: string | null, valExpr: string): string | null {
  if (kBody === null && vBody === null) return null;
  if (kBody !== null && vBody !== null) return `for (const [${kVar}, ${vVar}] of ${valExpr}) { ${kBody} ${vBody} }`;
  if (kBody !== null) return `for (const [${kVar}] of ${valExpr}) { ${kBody} }`;
  return `for (const [, ${vVar}] of ${valExpr}) { ${vBody!} }`;
}

function emitOptionCheck(
  valExpr: string,
  t: Extract<SemType, { kind: 'option' }>,
  ctx: CompileContext,
  emitElem: (elemExpr: string) => string | null,
): string | null {
  const v = nextTmp(ctx, '_rvo');
  const oTs = resolveTypeNameTS(t, ctx);
  if (needsBoxedOption(t.elem)) {
    const inner = emitElem(`${v}.value`);
    return inner !== null ? `{ const ${v} = (${valExpr}) as ${oTs}; if (${v}.tag === 'some') { ${inner} } }` : null;
  }
  const inner = emitElem(v);
  return inner !== null ? `{ const ${v} = (${valExpr}) as ${oTs}; if (${v} !== null) { ${inner} } }` : null;
}

function emitResultCheck(
  valExpr: string,
  t: Extract<SemType, { kind: 'result' }>,
  ctx: CompileContext,
  emitBranch: (branchExpr: string, bt: SemType, isOk: boolean) => string | null,
): string | null {
  const v = nextTmp(ctx, '_rvr');
  const okChk = emitBranch(`${v}.value`, t.ok, true);
  const errChk = emitBranch(`${v}.value`, t.err, false);
  if (okChk === null && errChk === null) return null;
  return `{ const ${v} = (${valExpr}) as ${resolveTypeNameTS(t, ctx)}; if (${v}.ok) { ${okChk ?? ''} } else { ${errChk ?? ''} } }`;
}

function emitUnionSwitchCheck(
  valExpr: string,
  t: Extract<SemType, { kind: 'union' }>,
  ctx: CompileContext,
  emitArg: (argExpr: string, at: SemType, vn: string, idx: number) => string | null,
): string | null {
  const v = nextTmp(ctx, '_rvu');
  const cases: string[] = [];
  for (const [vn, argTs] of t.variants) {
    const types = t.namedVariants?.get(vn)?.map(f => f.type) ?? argTs;
    const argChecks: string[] = [];
    for (let i = 0; i < types.length; i++) {
      const ac = emitArg(`${v}.args[${i}]`, types[i]!, vn, i);
      if (ac !== null) argChecks.push(ac);
    }
    if (argChecks.length > 0) cases.push(`case ${JSON.stringify(vn)}: { ${argChecks.join(' ')} break; }`);
  }
  return cases.length > 0
    ? `{ const ${v} = (${valExpr}) as ${resolveTypeNameTS(t, ctx)}; switch (${v}.kind) { ${cases.join(' ')} } }`
    : null;
}

/** Emits a runtime refinement check statement for `valExpr`, or `null` if unrefined. */
export function compileRuntimeRefinementCheck(valExpr: string, t: SemType, label: string, ctx: CompileContext): string | null {
  if (!hasRefinement(t)) return null;
  if (t.kind === 'refined') {
    const checks: string[] = [];
    if (t.base === 'int') {
      checks.push(`(${valExpr}) >= ${t.min}n && (${valExpr}) <= ${t.max}n`);
    } else if (t.base === 'string') {
      if (t.min > 0) checks.push(`[...(${valExpr})].length >= ${t.min}`);
      if (t.max < Number.MAX_SAFE_INTEGER) checks.push(`[...(${valExpr})].length <= ${t.max}`);
      if (t.alphabet === 'digits') checks.push(`/^[0-9]*$/.test(${valExpr})`);
      if (t.alphabet === 'hex') checks.push(`/^[0-9a-fA-F]*$/.test(${valExpr})`);
      if (t.alphabet === 'ascii_printable') checks.push(`/^[\\x20-\\x7e]*$/.test(${valExpr})`);
      if (t.format !== undefined) checks.push(`checkStringFormat(${valExpr}, ${JSON.stringify(t.format)})`);
      if (t.pattern !== undefined) checks.push(`new RegExp(${JSON.stringify(t.pattern)}, "u").test(${valExpr})`);
    }
    if (checks.length === 0) return null;
    return `checkRefinement(${checks.join(' && ')}, ${JSON.stringify(`Refinement failed on ${label}`)});`;
  }
  if (t.kind === 'refined_alias') {
    const sub = compileRuntimeRefinementCheck(valExpr, t.base, label, ctx);
    const tsName = ctx.tsNameByKey.get(typeKey(t.area, t.name)) ?? sanitizeIdent(t.name);
    const own = `checkRefinement(wf_${tsName}(${valExpr}), ${JSON.stringify(`Refinement failed on ${label}`)});`;
    return sub !== null ? `${sub} ${own}` : own;
  }
  if (t.kind === 'option') {
    return emitOptionCheck(valExpr, t, ctx, el => compileRuntimeRefinementCheck(el, t.elem, `${label}?`, ctx));
  }
  if (t.kind === 'result') {
    return emitResultCheck(valExpr, t, ctx, (br, bt, ok) => compileRuntimeRefinementCheck(br, bt, `${label}.${ok ? 'ok' : 'err'}`, ctx));
  }
  if (t.kind === 'list' || t.kind === 'set') {
    const stmts: string[] = [];
    if (t.kind === 'list' && t.lenBounds !== undefined) {
      stmts.push(
        `checkRefinement((${valExpr}).length >= ${t.lenBounds.min} && (${valExpr}).length <= ${t.lenBounds.max}, ${JSON.stringify(`Length refinement failed on ${label}`)});`,
      );
    }
    const elVar = nextTmp(ctx, '_rv');
    const elChk = compileRuntimeRefinementCheck(elVar, t.elem, `${label}[]`, ctx);
    if (elChk !== null) {
      stmts.push(`for (const ${elVar} of ${valExpr}) { ${elChk} }`);
    }
    return stmts.length > 0 ? stmts.join(' ') : null;
  }
  if (t.kind === 'map') {
    const kVar = nextTmp(ctx, '_rk');
    const vVar = nextTmp(ctx, '_rv');
    const kChk = compileRuntimeRefinementCheck(kVar, t.key, `${label}.key`, ctx);
    const vChk = compileRuntimeRefinementCheck(vVar, t.value, `${label}.val`, ctx);
    return emitMapForOf(kVar, vVar, kChk, vChk, valExpr);
  }
  if (t.kind === 'record') {
    const checks: string[] = [];
    for (const [fn, ft] of t.fields) {
      const fc = compileRuntimeRefinementCheck(`${valExpr}.${fn}`, ft, `${label}.${fn}`, ctx);
      if (fc !== null) checks.push(fc);
    }
    return checks.length > 0 ? checks.join(' ') : null;
  }
  if (t.kind === 'tuple') {
    const checks: string[] = [];
    for (let i = 0; i < t.elems.length; i++) {
      const ec = compileRuntimeRefinementCheck(`${valExpr}[${i}]`, t.elems[i]!, `${label}[${i}]`, ctx);
      if (ec !== null) checks.push(ec);
    }
    return checks.length > 0 ? checks.join(' ') : null;
  }
  if (t.kind === 'union') {
    return emitUnionSwitchCheck(valExpr, t, ctx, (a, at, vn, i) => compileRuntimeRefinementCheck(a, at, `${label}.${vn}[${i}]`, ctx));
  }
  return null;
}

type EntityLeafEmitter = (ent: Extract<SemType, { kind: 'entity' }>, handleExpr: string) => string;

function compileEntityPresenceCheck(valExpr: string, t: SemType, ctx: CompileContext, emitLeaf: EntityLeafEmitter): string | null {
  if (!containsEntityType(t)) return null;
  switch (t.kind) {
    case 'refined_alias':
      return compileEntityPresenceCheck(valExpr, t.base, ctx, emitLeaf);
    case 'entity':
      return emitLeaf(t, valExpr);
    case 'option':
      return emitOptionCheck(valExpr, t, ctx, el => compileEntityPresenceCheck(el, t.elem, ctx, emitLeaf));
    case 'result':
      return emitResultCheck(valExpr, t, ctx, (br, bt) => compileEntityPresenceCheck(br, bt, ctx, emitLeaf));
    case 'list':
    case 'set': {
      const elVar = nextTmp(ctx, '_dv');
      const sub = compileEntityPresenceCheck(elVar, t.elem, ctx, emitLeaf);
      return sub !== null ? `for (const ${elVar} of ${valExpr}) { ${sub} }` : null;
    }
    case 'map': {
      const kVar = nextTmp(ctx, '_dk');
      const vVar = nextTmp(ctx, '_dv');
      const kSub = compileEntityPresenceCheck(kVar, t.key, ctx, emitLeaf);
      const vSub = compileEntityPresenceCheck(vVar, t.value, ctx, emitLeaf);
      return emitMapForOf(kVar, vVar, kSub, vSub, valExpr);
    }
    case 'record': {
      const checks: string[] = [];
      for (const [fn, ft] of t.fields) {
        const sub = compileEntityPresenceCheck(`${valExpr}.${fn}`, ft, ctx, emitLeaf);
        if (sub !== null) checks.push(sub);
      }
      return checks.length > 0 ? checks.join(' ') : null;
    }
    case 'tuple': {
      const checks: string[] = [];
      for (let i = 0; i < t.elems.length; i++) {
        const sub = compileEntityPresenceCheck(`${valExpr}[${i}]`, t.elems[i]!, ctx, emitLeaf);
        if (sub !== null) checks.push(sub);
      }
      return checks.length > 0 ? checks.join(' ') : null;
    }
    case 'union':
      return emitUnionSwitchCheck(valExpr, t, ctx, (a, at) => compileEntityPresenceCheck(a, at, ctx, emitLeaf));
    default:
      return null;
  }
}

/** Emits a pre-state liveness guard for direct or nested (`Option<E>`, `List<E>`, etc.) entity parameters. */
export function compileParamLivenessCheckForType(
  valExpr: string,
  t: SemType,
  stateExpr: string,
  failStmt: string,
  ctx: CompileContext,
): string | null {
  return compileEntityPresenceCheck(valExpr, t, ctx, (ent, h) => {
    const pool =
      ent.area !== ctx.area.areaName ? `${stateExpr}.imported.${ent.area}.entities.${ent.name}` : `${stateExpr}.entities.${ent.name}`;
    return `if (!${pool}.has(${h})) ${failStmt}`;
  });
}

/** Emits a runtime dangling entity handle check for `valExpr`, or `null` if none can exist. */
export function compileDanglingCheckForType(valExpr: string, t: SemType, path: string, ctx: CompileContext): string | null {
  return compileEntityPresenceCheck(valExpr, t, ctx, (ent, h) => {
    const pool = ent.area !== ctx.area.areaName ? `nextState.imported.${ent.area}.entities.${ent.name}` : `nextState.entities.${ent.name}`;
    return `if (!${pool}.has(${h})) throw new SpecDanglingReferenceError(\`Dangling entity reference \${${h}} at ${path}\`);`;
  });
}

/** Emits post-step dangling handle checks (when entities are destroyed) and state/entity refinement checks. */
export function emitPostStateChecks(
  lines: string[],
  localEntities: readonly LocalEntityInfo[],
  stateFields: readonly IrStateField[],
  destroyedEntities: readonly string[],
  baseCtx: CompileContext,
): void {
  if (destroyedEntities.length > 0) {
    const danglingChecks: string[] = [];
    for (const sf of stateFields) {
      const dc = compileDanglingCheckForType(`nextState.state.${sf.name}`, sf.type, `state.${sf.name}`, baseCtx);
      if (dc !== null) danglingChecks.push(`    ${dc}`);
    }
    for (const e of localEntities) {
      const rowChecks: string[] = [];
      for (const [fn, fi] of e.sem.fields) {
        const dc = compileDanglingCheckForType(`row.${fn}`, fi.type, `${e.name}.${fn}`, baseCtx);
        if (dc !== null) rowChecks.push(dc);
      }
      if (rowChecks.length > 0) {
        danglingChecks.push(`    for (const [, row] of nextState.entities.${e.name}) { ${rowChecks.join(' ')} }`);
      }
    }
    if (danglingChecks.length > 0) {
      lines.push(`  if (${destroyedEntities.map(e => `destroys_${e}.length > 0`).join(' || ')}) {`);
      lines.push(...danglingChecks);
      lines.push('  }');
    }
  }
  for (const sf of stateFields) {
    if (!sf.needsRefinement) continue;
    const rf = compileRuntimeRefinementCheck(`nextState.state.${sf.name}`, sf.type, `state.${sf.name}`, baseCtx);
    if (rf !== null) lines.push(`  ${rf}`);
  }
  for (const e of localEntities) {
    for (const ac of e.sem.acyclics ?? []) {
      lines.push(`  for (const [_startH, _startRow] of nextState.entities.${e.name}) {`);
      lines.push(`    const _vis = new Set<string>([_startH]);`);
      lines.push(`    let _cur = _startRow.${ac.field};`);
      lines.push(`    let _hops = 0;`);
      lines.push(`    while (_cur !== null) {`);
      lines.push(`      _hops += 1;`);
      lines.push(
        `      if (_vis.has(_cur)) throw new SpecRefinementError(\`Cycle detected on acyclic field "${e.name}.${ac.field}" starting at \${_startH}\`);`,
      );
      lines.push(
        `      if (_hops > ${ac.maxHops}) throw new SpecRefinementError(\`Acyclic chain on "${e.name}.${ac.field}" starting at \${_startH} exceeds max_hops (${ac.maxHops})\`);`,
      );
      lines.push(`      _vis.add(_cur);`);
      lines.push(`      _cur = nextState.entities.${e.name}.get(_cur)?.${ac.field} ?? null;`);
      lines.push(`    }`);
      lines.push(`  }`);
    }
    const entChecks: string[] = [];
    for (const [fn, fi] of e.sem.fields) {
      const rf = compileRuntimeRefinementCheck(`row.${fn}`, fi.type, `${e.name}.${fn}`, baseCtx);
      if (rf !== null) entChecks.push(rf);
    }
    if (entChecks.length > 0) {
      lines.push(`  for (const [, row] of nextState.entities.${e.name}) { ${entChecks.join(' ')} }`);
    }
  }
}
