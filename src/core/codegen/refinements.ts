import { hasRefinement, needsBoxedOption } from '../ir/canonical.ts';
import { containsEntityType, type SemType } from '../types.ts';
import { nextTmp, type CompileContext } from './context.ts';
import { sanitizeIdent, typeKey } from './names.ts';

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
    if (kChk === null && vChk === null) return null;
    return `for (const [${kVar}, ${vVar}] of ${valExpr}) { ${kChk ?? ''} ${vChk ?? ''} }`;
  }
  if (t.kind === 'record') {
    const checks: string[] = [];
    for (const [fn, ft] of t.fields) {
      const fc = compileRuntimeRefinementCheck(`${valExpr}.${fn}`, ft, `${label}.${fn}`, ctx);
      if (fc !== null) checks.push(fc);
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

/** Emits a runtime dangling entity handle check for `valExpr`, or `null` if none can exist. */
export function compileDanglingCheckForType(
  valExpr: string,
  t: SemType,
  path: string,
  ctx: CompileContext,
): string | null {
  if (!containsEntityType(t)) return null;
  switch (t.kind) {
    case 'refined_alias':
      return compileDanglingCheckForType(valExpr, t.base, path, ctx);
    case 'entity':
      return `if (!nextState.entities.${t.name}.has(${valExpr})) throw new SpecDanglingReferenceError(\`Dangling entity reference \${${valExpr}} at ${path}\`);`;
    case 'option': {
      if (needsBoxedOption(t.elem)) {
        const sub = compileDanglingCheckForType(`${valExpr}.value`, t.elem, path, ctx);
        return sub !== null ? `if (${valExpr}.tag === 'some') { ${sub} }` : null;
      }
      const sub = compileDanglingCheckForType(valExpr, t.elem, path, ctx);
      return sub !== null ? `if (${valExpr} !== null) { ${sub} }` : null;
    }
    case 'result': {
      const okSub = compileDanglingCheckForType(`${valExpr}.value`, t.ok, path, ctx);
      const errSub = compileDanglingCheckForType(`${valExpr}.value`, t.err, path, ctx);
      if (okSub === null && errSub === null) return null;
      return `if (${valExpr}.ok) { ${okSub ?? ''} } else { ${errSub ?? ''} }`;
    }
    case 'list':
    case 'set': {
      const elVar = nextTmp(ctx, '_dv');
      const sub = compileDanglingCheckForType(elVar, t.elem, path, ctx);
      return sub !== null ? `for (const ${elVar} of ${valExpr}) { ${sub} }` : null;
    }
    case 'map': {
      const kVar = nextTmp(ctx, '_dk');
      const vVar = nextTmp(ctx, '_dv');
      const kSub = compileDanglingCheckForType(kVar, t.key, path, ctx);
      const vSub = compileDanglingCheckForType(vVar, t.value, path, ctx);
      if (kSub === null && vSub === null) return null;
      return `for (const [${kVar}, ${vVar}] of ${valExpr}) { ${kSub ?? ''} ${vSub ?? ''} }`;
    }
    case 'record': {
      const checks: string[] = [];
      for (const [fn, ft] of t.fields) {
        const sub = compileDanglingCheckForType(`${valExpr}.${fn}`, ft, `${path}.${fn}`, ctx);
        if (sub !== null) checks.push(sub);
      }
      return checks.length > 0 ? checks.join(' ') : null;
    }
    case 'union': {
      const cases: string[] = [];
      for (const [vn, argTs] of t.variants) {
        const argChecks: string[] = [];
        for (let i = 0; i < argTs.length; i++) {
          const ac = compileDanglingCheckForType(`${valExpr}.args[${i}]`, argTs[i]!, `${path}.${vn}[${i}]`, ctx);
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
