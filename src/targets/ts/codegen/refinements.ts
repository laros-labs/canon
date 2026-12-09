import { hasRefinement, needsBoxedOption } from '../../../core/ir/canonical.ts';
import type { IrStateField } from '../../../core/ir/types.ts';
import { containsEntityType, type SemType } from '../../../core/types.ts';
import { nextTmp, type CompileContext, type LocalEntityInfo } from './context.ts';
import { sanitizeIdent, typeKey } from './names.ts';

function emitMapForOf(
  kVar: string,
  vVar: string,
  kBody: string | null,
  vBody: string | null,
  valExpr: string,
): string | null {
  if (kBody === null && vBody === null) return null;
  if (kBody !== null && vBody !== null) return `for (const [${kVar}, ${vVar}] of ${valExpr}) { ${kBody} ${vBody} }`;
  if (kBody !== null) return `for (const [${kVar}] of ${valExpr}) { ${kBody} }`;
  return `for (const [, ${vVar}] of ${valExpr}) { ${vBody!} }`;
}

/** Emits a runtime refinement check statement for `valExpr`, or `null` if unrefined. */
export function compileRuntimeRefinementCheck(
  valExpr: string,
  t: SemType,
  label: string,
  ctx: CompileContext,
): string | null {
  if (!hasRefinement(t)) return null;
  if (t.kind === 'refined') {
    const checks: string[] = [];
    if (t.base === 'int') {
      checks.push(`(${valExpr}) >= ${t.min}n && (${valExpr}) <= ${t.max}n`);
    } else if (t.base === 'string') {
      checks.push(`[...(${valExpr})].length >= ${t.min}`);
      checks.push(`[...(${valExpr})].length <= ${t.max}`);
      if (t.alphabet === 'digits') checks.push(`/^[0-9]*$/.test(${valExpr})`);
      if (t.alphabet === 'hex') checks.push(`/^[0-9a-fA-F]*$/.test(${valExpr})`);
      if (t.alphabet === 'ascii_printable') checks.push(`/^[\\x20-\\x7e]*$/.test(${valExpr})`);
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
    if (needsBoxedOption(t.elem)) {
      const inner = compileRuntimeRefinementCheck(`${valExpr}.value`, t.elem, `${label}?`, ctx);
      return inner !== null ? `if (${valExpr}.tag === 'some') { ${inner} }` : null;
    }
    const inner = compileRuntimeRefinementCheck(valExpr, t.elem, `${label}?`, ctx);
    return inner !== null ? `if (${valExpr} !== null) { ${inner} }` : null;
  }
  if (t.kind === 'result') {
    const okChk = compileRuntimeRefinementCheck(`${valExpr}.value`, t.ok, `${label}.ok`, ctx);
    const errChk = compileRuntimeRefinementCheck(`${valExpr}.value`, t.err, `${label}.err`, ctx);
    if (okChk === null && errChk === null) return null;
    return `if (${valExpr}.ok) { ${okChk ?? ''} } else { ${errChk ?? ''} }`;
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
    const cases: string[] = [];
    for (const [vn, argTs] of t.variants) {
      const argChecks: string[] = [];
      for (let i = 0; i < argTs.length; i++) {
        const ac = compileRuntimeRefinementCheck(`${valExpr}.args[${i}]`, argTs[i]!, `${label}.${vn}[${i}]`, ctx);
        if (ac !== null) argChecks.push(ac);
      }
      if (argChecks.length > 0) {
        cases.push(`case ${JSON.stringify(vn)}: { ${argChecks.join(' ')} break; }`);
      }
    }
    return cases.length > 0 ? `switch (${valExpr}.kind) { ${cases.join(' ')} }` : null;
  }
  return null;
}

type EntityLeafEmitter = (ent: Extract<SemType, { kind: 'entity' }>, handleExpr: string) => string;

function compileEntityPresenceCheck(
  valExpr: string,
  t: SemType,
  ctx: CompileContext,
  emitLeaf: EntityLeafEmitter,
): string | null {
  if (!containsEntityType(t)) return null;
  switch (t.kind) {
    case 'refined_alias':
      return compileEntityPresenceCheck(valExpr, t.base, ctx, emitLeaf);
    case 'entity':
      return emitLeaf(t, valExpr);
    case 'option': {
      if (needsBoxedOption(t.elem)) {
        const sub = compileEntityPresenceCheck(`${valExpr}.value`, t.elem, ctx, emitLeaf);
        return sub !== null ? `if (${valExpr}.tag === 'some') { ${sub} }` : null;
      }
      const sub = compileEntityPresenceCheck(valExpr, t.elem, ctx, emitLeaf);
      return sub !== null ? `if (${valExpr} !== null) { ${sub} }` : null;
    }
    case 'result': {
      const okSub = compileEntityPresenceCheck(`${valExpr}.value`, t.ok, ctx, emitLeaf);
      const errSub = compileEntityPresenceCheck(`${valExpr}.value`, t.err, ctx, emitLeaf);
      if (okSub === null && errSub === null) return null;
      return `if (${valExpr}.ok) { ${okSub ?? ''} } else { ${errSub ?? ''} }`;
    }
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
    case 'union': {
      const cases: string[] = [];
      for (const [vn, argTs] of t.variants) {
        const argChecks: string[] = [];
        for (let i = 0; i < argTs.length; i++) {
          const ac = compileEntityPresenceCheck(`${valExpr}.args[${i}]`, argTs[i]!, ctx, emitLeaf);
          if (ac !== null) argChecks.push(ac);
        }
        if (argChecks.length > 0) {
          cases.push(`case ${JSON.stringify(vn)}: { ${argChecks.join(' ')} break; }`);
        }
      }
      return cases.length > 0 ? `switch (${valExpr}.kind) { ${cases.join(' ')} }` : null;
    }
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
    const pool = ent.area !== ctx.area.areaName
      ? `${stateExpr}.imported.${ent.area}.entities.${ent.name}`
      : `${stateExpr}.entities.${ent.name}`;
    return `if (!${pool}.has(${h})) ${failStmt}`;
  });
}

/** Emits a runtime dangling entity handle check for `valExpr`, or `null` if none can exist. */
export function compileDanglingCheckForType(
  valExpr: string,
  t: SemType,
  path: string,
  ctx: CompileContext,
): string | null {
  return compileEntityPresenceCheck(
    valExpr,
    t,
    ctx,
    (ent, h) => `if (!nextState.entities.${ent.name}.has(${h})) throw new SpecDanglingReferenceError(\`Dangling entity reference \${${h}} at ${path}\`);`,
  );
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
      lines.push(`  if (${destroyedEntities.map((e) => `destroys_${e}.length > 0`).join(' || ')}) {`);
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
