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

function typeCycleCandidateKey(t: SemType): string | null {
  switch (t.kind) {
    case 'record':
      return t.name !== undefined ? `rec:${t.area ?? ''}::${t.name}` : null;
    case 'union':
      return `union:${t.area}::${t.name}`;
    case 'refined_alias':
      return `alias:${t.area}::${t.name}`;
    default:
      return null;
  }
}

function canReachTypeKey(t: SemType, targetKey: string, visited: Set<string>): boolean {
  const key = typeCycleCandidateKey(t);
  if (key !== null) {
    if (key === targetKey) return true;
    if (visited.has(key)) return false;
    visited.add(key);
  }
  switch (t.kind) {
    case 'refined_alias':
      return canReachTypeKey(t.base, targetKey, visited);
    case 'option':
    case 'set':
    case 'list':
    case 'interval':
      return canReachTypeKey(t.elem, targetKey, visited);
    case 'result':
      return canReachTypeKey(t.ok, targetKey, visited) || canReachTypeKey(t.err, targetKey, visited);
    case 'map':
      return canReachTypeKey(t.key, targetKey, visited) || canReachTypeKey(t.value, targetKey, visited);
    case 'tuple':
      return t.elems.some(el => canReachTypeKey(el, targetKey, visited));
    case 'record':
      for (const ft of t.fields.values()) {
        if (canReachTypeKey(ft, targetKey, visited)) return true;
      }
      return (
        t.restField !== undefined &&
        (canReachTypeKey(t.restField.keyType, targetKey, visited) || canReachTypeKey(t.restField.valueType, targetKey, visited))
      );
    case 'union':
      for (const [vn, argTs] of t.variants) {
        const types = t.namedVariants?.get(vn)?.map(f => f.type) ?? argTs;
        if (types.some(at => canReachTypeKey(at, targetKey, visited))) return true;
      }
      return false;
    default:
      return false;
  }
}

/**
 * Returns a canonical cycle key for a named `record`, `union`, or `refined_alias`
 * iff `t` can reach itself through its `SemType` descendants (direct or mutual recursion).
 */
export function cyclicTypeKey(t: SemType): string | null {
  const key = typeCycleCandidateKey(t);
  if (key === null) return null;
  const visited = new Set<string>();
  switch (t.kind) {
    case 'refined_alias':
      return canReachTypeKey(t.base, key, visited) ? key : null;
    case 'record':
      for (const ft of t.fields.values()) {
        if (canReachTypeKey(ft, key, visited)) return key;
      }
      return t.restField !== undefined &&
        (canReachTypeKey(t.restField.keyType, key, visited) || canReachTypeKey(t.restField.valueType, key, visited))
        ? key
        : null;
    case 'union':
      for (const [vn, argTs] of t.variants) {
        const types = t.namedVariants?.get(vn)?.map(f => f.type) ?? argTs;
        if (types.some(at => canReachTypeKey(at, key, visited))) return key;
      }
      return null;
    default:
      return null;
  }
}

interface HoistState {
  readonly hoistedKeys: ReadonlySet<string>;
  readonly fnByKey: Map<string, string>;
  readonly defs: string[];
  readonly forRefinement?: boolean;
}

function collectHoistedKeys(root: SemType, predicate: (t: SemType) => boolean): ReadonlySet<string> {
  const seen = new Set<string>();
  const hoisted = new Set<string>();
  const visit = (t: SemType): void => {
    if (!predicate(t)) return;
    const k = typeCycleCandidateKey(t);
    if (k !== null) {
      if (seen.has(k)) {
        hoisted.add(k);
        return;
      }
      seen.add(k);
      if (cyclicTypeKey(t) !== null) hoisted.add(k);
    }
    switch (t.kind) {
      case 'refined_alias':
        visit(t.base);
        return;
      case 'option':
      case 'set':
      case 'list':
      case 'interval':
        visit(t.elem);
        return;
      case 'result':
        visit(t.ok);
        visit(t.err);
        return;
      case 'map':
        visit(t.key);
        visit(t.value);
        return;
      case 'tuple':
        for (const el of t.elems) visit(el);
        return;
      case 'record':
        for (const ft of t.fields.values()) visit(ft);
        if (t.restField !== undefined) {
          visit(t.restField.keyType);
          visit(t.restField.valueType);
        }
        return;
      case 'union':
        for (const [vn, argTs] of t.variants) {
          const types = t.namedVariants?.get(vn)?.map(f => f.type) ?? argTs;
          for (const at of types) visit(at);
        }
        return;
      default:
        return;
    }
  };
  visit(root);
  return hoisted;
}

function hoistedTypeLabel(t: SemType, fallback: string): string {
  return 'name' in t && typeof t.name === 'string' && t.name.length > 0 ? t.name : fallback;
}

function ensureTopLevelRefHelper(t: SemType, label: string, ctx: CompileContext): string | null | undefined {
  const reg = ctx.refinementHelpers;
  if (reg === undefined || typeCycleCandidateKey(t) === null) return undefined;
  const tsType = resolveTypeNameTS(t, ctx);
  const fnName = `_chk_rf_${tsType}`;
  if (!reg.has(fnName)) {
    reg.set(fnName, { name: fnName, lines: [] });
    const innerHoist: HoistState = { hoistedKeys: collectHoistedKeys(t, hasRefinement), fnByKey: new Map(), defs: [], forRefinement: true };
    const body = compileRuntimeRefinementCheckBody('_cv', t, hoistedTypeLabel(t, label), ctx, innerHoist);
    if (body === null) { reg.delete(fnName); return null; }
    const full = innerHoist.defs.length > 0 ? `${innerHoist.defs.join(' ')} ${body}` : body;
    reg.set(fnName, { name: fnName, lines: [`function ${fnName}(_cv: ${tsType}): void { ${full} }`] });
  }
  return fnName;
}

function maybeHoistVoidHelper(
  valExpr: string,
  t: SemType,
  ctx: CompileContext,
  hoist: HoistState,
  compileBody: (argVar: string) => string | null,
): string | null | undefined {
  const key = typeCycleCandidateKey(t);
  if (key === null) return undefined;
  if (ctx.refinementHelpers !== undefined && hoist.forRefinement === true) {
    const fnName = ensureTopLevelRefHelper(t, hoistedTypeLabel(t, key), ctx);
    if (fnName === null) return null;
    if (fnName !== undefined) return `${fnName}((${valExpr}) as ${resolveTypeNameTS(t, ctx)});`;
  }
  if (!hoist.hoistedKeys.has(key)) return undefined;
  const tsType = resolveTypeNameTS(t, ctx);
  const existing = hoist.fnByKey.get(key);
  if (existing !== undefined) {
    return `${existing}((${valExpr}) as ${tsType});`;
  }
  const fnVar = nextTmp(ctx, '_chk');
  const argVar = nextTmp(ctx, '_cv');
  hoist.fnByKey.set(key, fnVar);
  const body = compileBody(argVar);
  if (body === null) {
    hoist.fnByKey.delete(key);
    return null;
  }
  hoist.defs.push(`const ${fnVar} = (${argVar}: ${tsType}): void => { ${body} };`);
  return `${fnVar}((${valExpr}) as ${tsType});`;
}

function maybeHoistBoolHelper(
  valExpr: string,
  t: SemType,
  ctx: CompileContext,
  hoist: HoistState,
  failStmt: string,
  compileBody: (argVar: string) => string | null,
): string | null | undefined {
  const key = typeCycleCandidateKey(t);
  if (key === null || !hoist.hoistedKeys.has(key)) return undefined;
  const tsType = resolveTypeNameTS(t, ctx);
  const existing = hoist.fnByKey.get(key);
  if (existing !== undefined) {
    return `if (!${existing}((${valExpr}) as ${tsType})) ${failStmt}`;
  }
  const fnVar = nextTmp(ctx, '_chk');
  const argVar = nextTmp(ctx, '_cv');
  hoist.fnByKey.set(key, fnVar);
  const body = compileBody(argVar);
  if (body === null) {
    hoist.fnByKey.delete(key);
    return null;
  }
  hoist.defs.push(`const ${fnVar} = (${argVar}: ${tsType}): boolean => { ${body} return true; };`);
  return `if (!${fnVar}((${valExpr}) as ${tsType})) ${failStmt}`;
}

function compileRuntimeRefinementCheckBody(
  valExpr: string,
  t: SemType,
  label: string,
  ctx: CompileContext,
  hoist: HoistState,
): string | null {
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
    const sub = compileRuntimeRefinementCheckInner(valExpr, t.base, label, ctx, hoist);
    const tsName = ctx.tsNameByKey.get(typeKey(t.area, t.name)) ?? sanitizeIdent(t.name);
    const own = `checkRefinement(wf_${tsName}(${valExpr}), ${JSON.stringify(`Refinement failed on ${label}`)});`;
    return sub !== null ? `${sub} ${own}` : own;
  }
  if (t.kind === 'option') {
    return emitOptionCheck(valExpr, t, ctx, el => compileRuntimeRefinementCheckInner(el, t.elem, `${label}?`, ctx, hoist));
  }
  if (t.kind === 'result') {
    return emitResultCheck(valExpr, t, ctx, (br, bt, ok) =>
      compileRuntimeRefinementCheckInner(br, bt, `${label}.${ok ? 'ok' : 'err'}`, ctx, hoist),
    );
  }
  if (t.kind === 'list' || t.kind === 'set') {
    const stmts: string[] = [];
    if (t.kind === 'list' && t.lenBounds !== undefined) {
      stmts.push(
        `checkRefinement((${valExpr}).length >= ${t.lenBounds.min} && (${valExpr}).length <= ${t.lenBounds.max}, ${JSON.stringify(`Length refinement failed on ${label}`)});`,
      );
    }
    const elVar = nextTmp(ctx, '_rv');
    const elChk = compileRuntimeRefinementCheckInner(elVar, t.elem, `${label}[]`, ctx, hoist);
    if (elChk !== null) {
      stmts.push(`for (const ${elVar} of ${valExpr}) { ${elChk} }`);
    }
    return stmts.length > 0 ? stmts.join(' ') : null;
  }
  if (t.kind === 'map') {
    const kVar = nextTmp(ctx, '_rk');
    const vVar = nextTmp(ctx, '_rv');
    const kChk = compileRuntimeRefinementCheckInner(kVar, t.key, `${label}.key`, ctx, hoist);
    const vChk = compileRuntimeRefinementCheckInner(vVar, t.value, `${label}.val`, ctx, hoist);
    return emitMapForOf(kVar, vVar, kChk, vChk, valExpr);
  }
  if (t.kind === 'record') {
    const checks: string[] = [];
    for (const [fn, ft] of t.fields) {
      const fc = compileRuntimeRefinementCheckInner(`${valExpr}.${fn}`, ft, `${label}.${fn}`, ctx, hoist);
      if (fc !== null) checks.push(fc);
    }
    return checks.length > 0 ? checks.join(' ') : null;
  }
  if (t.kind === 'tuple') {
    const checks: string[] = [];
    for (let i = 0; i < t.elems.length; i++) {
      const ec = compileRuntimeRefinementCheckInner(`${valExpr}[${i}]`, t.elems[i]!, `${label}[${i}]`, ctx, hoist);
      if (ec !== null) checks.push(ec);
    }
    return checks.length > 0 ? checks.join(' ') : null;
  }
  if (t.kind === 'union') {
    return emitUnionSwitchCheck(valExpr, t, ctx, (a, at, vn, i) =>
      compileRuntimeRefinementCheckInner(a, at, `${label}.${vn}[${i}]`, ctx, hoist),
    );
  }
  return null;
}

function compileRuntimeRefinementCheckInner(
  valExpr: string,
  t: SemType,
  label: string,
  ctx: CompileContext,
  hoist: HoistState,
): string | null {
  if (!hasRefinement(t)) return null;
  const hoisted = maybeHoistVoidHelper(valExpr, t, ctx, hoist, argVar =>
    compileRuntimeRefinementCheckBody(argVar, t, hoistedTypeLabel(t, label), ctx, hoist),
  );
  if (hoisted !== undefined) return hoisted;
  return compileRuntimeRefinementCheckBody(valExpr, t, label, ctx, hoist);
}

/** Emits a runtime refinement check statement for `valExpr`, or `null` if unrefined. */
export function compileRuntimeRefinementCheck(valExpr: string, t: SemType, label: string, ctx: CompileContext): string | null {
  if (!hasRefinement(t)) return null;
  if (ctx.refinementHelpers !== undefined && typeCycleCandidateKey(t) !== null) {
    const fnName = ensureTopLevelRefHelper(t, hoistedTypeLabel(t, label), ctx);
    if (fnName === null) return null;
    if (fnName !== undefined) return `${fnName}((${valExpr}) as ${resolveTypeNameTS(t, ctx)});`;
  }
  const hoist: HoistState = { hoistedKeys: collectHoistedKeys(t, hasRefinement), fnByKey: new Map(), defs: [], forRefinement: true };
  const stmt = compileRuntimeRefinementCheckInner(valExpr, t, label, ctx, hoist);
  if (stmt === null) return null;
  return hoist.defs.length > 0 ? `{ ${hoist.defs.join(' ')} ${stmt} }` : stmt;
}

type EntityLeafEmitter = (ent: Extract<SemType, { kind: 'entity' }>, handleExpr: string) => string;

function compileEntityPresenceCheckBody(
  valExpr: string,
  t: SemType,
  ctx: CompileContext,
  emitLeaf: EntityLeafEmitter,
  hoist: HoistState,
  boolFailStmt?: string,
  inBoolHelper = false,
): string | null {
  switch (t.kind) {
    case 'refined_alias':
      return compileEntityPresenceCheckInner(valExpr, t.base, ctx, emitLeaf, hoist, boolFailStmt, inBoolHelper);
    case 'entity':
      return emitLeaf(t, valExpr);
    case 'option':
      return emitOptionCheck(valExpr, t, ctx, el =>
        compileEntityPresenceCheckInner(el, t.elem, ctx, emitLeaf, hoist, boolFailStmt, inBoolHelper),
      );
    case 'result':
      return emitResultCheck(valExpr, t, ctx, (br, bt) =>
        compileEntityPresenceCheckInner(br, bt, ctx, emitLeaf, hoist, boolFailStmt, inBoolHelper),
      );
    case 'list':
    case 'set': {
      const elVar = nextTmp(ctx, '_dv');
      const sub = compileEntityPresenceCheckInner(elVar, t.elem, ctx, emitLeaf, hoist, boolFailStmt, inBoolHelper);
      return sub !== null ? `for (const ${elVar} of ${valExpr}) { ${sub} }` : null;
    }
    case 'map': {
      const kVar = nextTmp(ctx, '_dk');
      const vVar = nextTmp(ctx, '_dv');
      const kSub = compileEntityPresenceCheckInner(kVar, t.key, ctx, emitLeaf, hoist, boolFailStmt, inBoolHelper);
      const vSub = compileEntityPresenceCheckInner(vVar, t.value, ctx, emitLeaf, hoist, boolFailStmt, inBoolHelper);
      return emitMapForOf(kVar, vVar, kSub, vSub, valExpr);
    }
    case 'record': {
      const checks: string[] = [];
      for (const [fn, ft] of t.fields) {
        const sub = compileEntityPresenceCheckInner(`${valExpr}.${fn}`, ft, ctx, emitLeaf, hoist, boolFailStmt, inBoolHelper);
        if (sub !== null) checks.push(sub);
      }
      return checks.length > 0 ? checks.join(' ') : null;
    }
    case 'tuple': {
      const checks: string[] = [];
      for (let i = 0; i < t.elems.length; i++) {
        const sub = compileEntityPresenceCheckInner(`${valExpr}[${i}]`, t.elems[i]!, ctx, emitLeaf, hoist, boolFailStmt, inBoolHelper);
        if (sub !== null) checks.push(sub);
      }
      return checks.length > 0 ? checks.join(' ') : null;
    }
    case 'union':
      return emitUnionSwitchCheck(valExpr, t, ctx, (a, at) =>
        compileEntityPresenceCheckInner(a, at, ctx, emitLeaf, hoist, boolFailStmt, inBoolHelper),
      );
    default:
      return null;
  }
}

function compileEntityPresenceCheckInner(
  valExpr: string,
  t: SemType,
  ctx: CompileContext,
  emitLeaf: EntityLeafEmitter,
  hoist: HoistState,
  boolFailStmt?: string,
  inBoolHelper = false,
): string | null {
  if (!containsEntityType(t)) return null;
  if (boolFailStmt !== undefined) {
    const innerLeaf: EntityLeafEmitter = (ent, h) => emitLeaf(ent, h).replace(boolFailStmt, 'return false;');
    const callFail = inBoolHelper ? 'return false;' : boolFailStmt;
    const hoisted = maybeHoistBoolHelper(valExpr, t, ctx, hoist, callFail, argVar =>
      compileEntityPresenceCheckBody(argVar, t, ctx, innerLeaf, hoist, boolFailStmt, true),
    );
    if (hoisted !== undefined) return hoisted;
  } else {
    const hoisted = maybeHoistVoidHelper(valExpr, t, ctx, hoist, argVar =>
      compileEntityPresenceCheckBody(argVar, t, ctx, emitLeaf, hoist),
    );
    if (hoisted !== undefined) return hoisted;
  }
  return compileEntityPresenceCheckBody(valExpr, t, ctx, emitLeaf, hoist, boolFailStmt, inBoolHelper);
}

function compileEntityPresenceCheck(
  valExpr: string,
  t: SemType,
  ctx: CompileContext,
  emitLeaf: EntityLeafEmitter,
  boolFailStmt?: string,
): string | null {
  if (!containsEntityType(t)) return null;
  const hoist: HoistState = { hoistedKeys: collectHoistedKeys(t, containsEntityType), fnByKey: new Map(), defs: [] };
  const stmt = compileEntityPresenceCheckInner(valExpr, t, ctx, emitLeaf, hoist, boolFailStmt, false);
  if (stmt === null) return null;
  return hoist.defs.length > 0 ? `{ ${hoist.defs.join(' ')} ${stmt} }` : stmt;
}

/** Emits a pre-state liveness guard for direct or nested (`Option<E>`, `List<E>`, etc.) entity parameters. */
export function compileParamLivenessCheckForType(
  valExpr: string,
  t: SemType,
  stateExpr: string,
  failStmt: string,
  ctx: CompileContext,
): string | null {
  return compileEntityPresenceCheck(
    valExpr,
    t,
    ctx,
    (ent, h) => {
      const pool =
        ent.area !== ctx.area.areaName ? `${stateExpr}.imported.${ent.area}.entities.${ent.name}` : `${stateExpr}.entities.${ent.name}`;
      return `if (!${pool}.has(${h})) ${failStmt}`;
    },
    failStmt,
  );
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
