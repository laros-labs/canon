import { extractLinearIntBounds, needsBoxedOption } from '../ir/canonical.ts';
import { lowerExpr } from '../ir/lower-expr.ts';
import type { IrAction } from '../ir/types.ts';
import { unwrapType, type SemType, type StringAlphabet } from '../types.ts';
import { compileRecRecordArbitrary, compileRecUnionArbitrary } from './arbitraries-rec.ts';
import { cloneCompileCtx, compareFnExprForType, hasIdentUsage, type CompileContext, type LocalAtomInfo } from './context.ts';
import { compileIrExpr } from './expr.ts';
import { resolveTypeNameTS, sanitizeIdent, typeKey, type OrderedTypeEntry } from './names.ts';

function stringUnitArb(alphabet: StringAlphabet): string {
  switch (alphabet) {
    case 'utf8': return "'grapheme-composite'";
    case 'ascii_printable': return "'grapheme-ascii'";
    case 'digits': return `fc.constantFrom(...'0123456789'.split(''))`;
    case 'hex': return `fc.constantFrom(...'0123456789abcdef'.split(''))`;
  }
}

function collectReferencedEntityOrAtomParams(
  t: SemType,
  outEntities: Set<string>,
  outAtoms: Set<string>,
  visited = new Set<SemType>(),
): void {
  if (visited.has(t)) return;
  visited.add(t);
  switch (t.kind) {
    case 'entity': outEntities.add(t.name); return;
    case 'atom': outAtoms.add(t.name); return;
    case 'refined_alias': collectReferencedEntityOrAtomParams(t.base, outEntities, outAtoms, visited); return;
    case 'option':
    case 'list':
    case 'set':
      collectReferencedEntityOrAtomParams(t.elem, outEntities, outAtoms, visited);
      return;
    case 'result':
      collectReferencedEntityOrAtomParams(t.ok, outEntities, outAtoms, visited);
      collectReferencedEntityOrAtomParams(t.err, outEntities, outAtoms, visited);
      return;
    case 'map':
      collectReferencedEntityOrAtomParams(t.key, outEntities, outAtoms, visited);
      collectReferencedEntityOrAtomParams(t.value, outEntities, outAtoms, visited);
      return;
    case 'record':
      for (const ft of t.fields.values()) collectReferencedEntityOrAtomParams(ft, outEntities, outAtoms, visited);
      return;
    case 'tuple':
      for (const el of t.elems) collectReferencedEntityOrAtomParams(el, outEntities, outAtoms, visited);
      return;
    case 'union':
      for (const args of t.variants.values()) {
        for (const at of args) collectReferencedEntityOrAtomParams(at, outEntities, outAtoms, visited);
      }
      return;
    default: return;
  }
}

function collectMandatoryEntityOrAtomParams(
  t: SemType,
  outEntities: Set<string>,
  outAtoms: Set<string>,
  visited = new Set<SemType>(),
): void {
  if (visited.has(t)) return;
  visited.add(t);
  switch (t.kind) {
    case 'entity': outEntities.add(t.name); return;
    case 'atom': outAtoms.add(t.name); return;
    case 'refined_alias': collectMandatoryEntityOrAtomParams(t.base, outEntities, outAtoms, visited); return;
    case 'option':
    case 'set':
    case 'map':
      return;
    case 'list':
      if ((t.lenBounds?.min ?? 0) > 0) collectMandatoryEntityOrAtomParams(t.elem, outEntities, outAtoms, visited);
      return;
    case 'record':
      for (const ft of t.fields.values()) collectMandatoryEntityOrAtomParams(ft, outEntities, outAtoms, visited);
      return;
    case 'tuple':
      for (const el of t.elems) collectMandatoryEntityOrAtomParams(el, outEntities, outAtoms, visited);
      return;
    case 'result': {
      const okEnt = new Set<string>(), okAtom = new Set<string>();
      collectMandatoryEntityOrAtomParams(t.ok, okEnt, okAtom, new Set(visited));
      const errEnt = new Set<string>(), errAtom = new Set<string>();
      collectMandatoryEntityOrAtomParams(t.err, errEnt, errAtom, new Set(visited));
      for (const e of okEnt) if (errEnt.has(e)) outEntities.add(e);
      for (const a of okAtom) if (errAtom.has(a)) outAtoms.add(a);
      return;
    }
    case 'union': {
      let first = true;
      let interEnt = new Set<string>();
      let interAtom = new Set<string>();
      for (const args of t.variants.values()) {
        const vEnt = new Set<string>(), vAtom = new Set<string>();
        for (const at of args) collectMandatoryEntityOrAtomParams(at, vEnt, vAtom, new Set(visited));
        if (first) {
          interEnt = vEnt;
          interAtom = vAtom;
          first = false;
        } else {
          interEnt = new Set([...interEnt].filter((e) => vEnt.has(e)));
          interAtom = new Set([...interAtom].filter((a) => vAtom.has(a)));
        }
      }
      for (const e of interEnt) outEntities.add(e);
      for (const a of interAtom) outAtoms.add(a);
      return;
    }
    default: return;
  }
}

function entityAtomGuards(t: SemType, stateVar: string, mandatoryOnly = false): string[] {
  const reqEntities = new Set<string>();
  const reqAtoms = new Set<string>();
  if (mandatoryOnly) collectMandatoryEntityOrAtomParams(t, reqEntities, reqAtoms);
  else collectReferencedEntityOrAtomParams(t, reqEntities, reqAtoms);
  const guards: string[] = [];
  for (const e of reqEntities) guards.push(`${stateVar}.entities.${e}.size > 0`);
  for (const a of reqAtoms) guards.push(`${stateVar}.atoms.${a}.length > 0`);
  return guards;
}

/** Compiles a `fast-check` arbitrary expression for `t` with empty-pool & domain guards. */
export function compileTypeArbitrary(
  t: SemType,
  ctx: CompileContext,
  stateVarForEntities?: string,
  recBindings?: ReadonlyMap<string, string>,
): string {
  const sVar = stateVarForEntities ?? 's0';
  const rec = (subT: SemType, s = stateVarForEntities) => compileTypeArbitrary(subT, ctx, s, recBindings);
  switch (t.kind) {
    case 'unit': return 'fc.constant(undefined)';
    case 'bool': return 'fc.boolean()';
    case 'enum':
    case 'lattice':
    case 'subset': {
      const tsName = ctx.tsNameByKey.get(typeKey(t.area, t.name)) ?? sanitizeIdent(t.name);
      return `fc.constantFrom(...MEMBERS_${tsName})`;
    }
    case 'atom': {
      const tsName = resolveTypeNameTS(t, ctx);
      return `(${sVar}.atoms.${t.name}.length > 0 ? fc.constantFrom(...${sVar}.atoms.${t.name}) : fc.constant(null).map((): ${tsName} => { throw new Error('Empty atom pool ${t.name}'); }))`;
    }
    case 'entity': {
      const tsName = resolveTypeNameTS(t, ctx);
      return `(${sVar}.entities.${t.name}.size > 0 ? fc.constantFrom(...Array.from(${sVar}.entities.${t.name}.keys())) : fc.constant(null).map((): ${tsName} => { throw new Error('Empty entity pool ${t.name}'); }))`;
    }
    case 'int': return 'fc.bigInt({ min: -1_000_000n, max: 1_000_000n })';
    case 'timestamp': return 'fc.bigInt({ min: 0n, max: 1_000_000n })';
    case 'duration': return 'fc.bigInt({ min: -1_000_000n, max: 1_000_000n })';
    case 'string': return `fc.string({ minLength: 0, maxLength: 64, unit: 'grapheme-composite' })`;
    case 'opaque': {
      const tsName = resolveTypeNameTS(t, ctx);
      return `fc.integer({ min: 1, max: 32 }).map((_n): ${tsName} => (${JSON.stringify(`${t.name}#`)} + _n) as ${tsName})`;
    }
    case 'tuple': {
      const tsName = resolveTypeNameTS(t, ctx);
      return `fc.tuple(${t.elems.map((e) => rec(e)).join(', ')}).map((_t): ${tsName} => _t)`;
    }
    case 'refined': {
      if (t.base === 'int') return `fc.bigInt({ min: ${t.min}n, max: ${t.max}n })`;
      const minLength = Math.max(0, t.min);
      const maxLength = Math.max(minLength, t.max);
      return `fc.string({ minLength: ${minLength}, maxLength: ${maxLength}, unit: ${stringUnitArb(t.alphabet ?? 'utf8')} })`;
    }
    case 'refined_alias': {
      const tsName = ctx.tsNameByKey.get(typeKey(t.area, t.name)) ?? sanitizeIdent(t.name);
      const bk = unwrapType(t.base).kind;
      if (bk === 'int' || bk === 'timestamp' || bk === 'duration') {
        const { min, max, nonLinear } = extractLinearIntBounds(t.where, ctx.area, ctx.program);
        if (min > max) {
          const lbl = bk === 'int' ? 'Int' : bk === 'timestamp' ? 'Timestamp' : 'Duration';
          return `fc.constant(0n).map((): bigint => { throw new Error('Unsatisfiable ${lbl} refinement domain'); })`;
        }
        let code = `fc.bigInt({ min: ${min}n, max: ${max}n })`;
        const ownerArea = ctx.program.areas.get(t.area) ?? ctx.area;
        for (const nl of nonLinear) {
          const nlIr = lowerExpr(
            nl,
            { area: ownerArea, program: ctx.program, vars: new Map(), selfType: t.base },
            { kind: 'bool' },
          );
          const pred = compileIrExpr(
            nlIr,
            cloneCompileCtx(ctx, { vars: new Map([['self', 'v_self']]), selfType: t.base }),
          );
          code += `.filter((v_self) => ${pred})`;
        }
        return code;
      }
      return `${rec(t.base)}.filter(wf_${tsName})`;
    }
    case 'option': {
      const boxed = needsBoxedOption(t.elem);
      const fullArb = boxed
        ? `fc.oneof(fc.constant(canonNone()), ${rec(t.elem)}.map(canonSome))`
        : `fc.option(${rec(t.elem)}, { nil: null })`;
      const guards = entityAtomGuards(t.elem, sVar);
      if (guards.length > 0) {
        const emptyFallback = boxed
          ? `canonNone<${resolveTypeNameTS(t.elem, ctx)}>()`
          : `(null as ${resolveTypeNameTS(t, ctx)})`;
        return `((${guards.join(' && ')}) ? ${fullArb} : fc.constant(${emptyFallback}))`;
      }
      return fullArb;
    }
    case 'result': {
      const okTs = resolveTypeNameTS(t.ok, ctx);
      const errTs = resolveTypeNameTS(t.err, ctx);
      const okBranch = `${rec(t.ok)}.map((v) => ok<${okTs}, ${errTs}>(v))`;
      const errBranch = `${rec(t.err)}.map((e) => err<${errTs}, ${okTs}>(e))`;
      const okGuards = entityAtomGuards(t.ok, sVar, true);
      const errGuards = entityAtomGuards(t.err, sVar, true);
      if (okGuards.length > 0 || errGuards.length > 0) {
        const okCond = okGuards.length > 0 ? okGuards.join(' && ') : 'true';
        const errCond = errGuards.length > 0 ? errGuards.join(' && ') : 'true';
        return `(() => { const _bs: fc.Arbitrary<CanonResult<${okTs}, ${errTs}>>[] = []; if (${okCond}) _bs.push(${okBranch}); if (${errCond}) _bs.push(${errBranch}); return _bs.length > 0 ? fc.oneof(..._bs) : fc.oneof(${okBranch}, ${errBranch}); })()`;
      }
      return `fc.oneof(${okBranch}, ${errBranch})`;
    }
    case 'list': {
      const minLength = t.lenBounds?.min ?? 0;
      const maxLength = t.lenBounds?.max ?? Math.max(12, minLength);
      const fullArb = `fc.array(${rec(t.elem)}, { minLength: ${minLength}, maxLength: ${maxLength} })`;
      if (minLength === 0) {
        const guards = entityAtomGuards(t.elem, sVar);
        if (guards.length > 0) {
          return `((${guards.join(' && ')}) ? ${fullArb} : fc.constant([] as (${resolveTypeNameTS(t.elem, ctx)})[]))`;
        }
      }
      return fullArb;
    }
    case 'set': {
      const cmp = compareFnExprForType(t.elem, ctx);
      const fullArb = `fc.uniqueArray(${rec(t.elem)}, { comparator: canonEq }).map((xs) => canonSort(xs, ${cmp}))`;
      const guards = entityAtomGuards(t.elem, sVar);
      if (guards.length > 0) {
        return `((${guards.join(' && ')}) ? ${fullArb} : fc.constant([] as ${resolveTypeNameTS(t, ctx)}))`;
      }
      return fullArb;
    }
    case 'map': {
      const cmp = compareFnExprForType(t.key, ctx);
      const fullArb = `fc.uniqueArray(fc.tuple(${rec(t.key)}, ${rec(t.value)}), { selector: ([k]) => k, comparator: canonEq }).map((xs) => canonSortEntries(xs, ${cmp}))`;
      const guards = [...new Set([...entityAtomGuards(t.key, sVar), ...entityAtomGuards(t.value, sVar)])];
      if (guards.length > 0) {
        return `((${guards.join(' && ')}) ? ${fullArb} : fc.constant([] as ${resolveTypeNameTS(t, ctx)}))`;
      }
      return fullArb;
    }
    case 'record': {
      const recKey = t.name !== undefined ? typeKey(t.area ?? ctx.area.areaName, t.name) : undefined;
      if (recKey !== undefined) {
        const bound = recBindings?.get(recKey);
        if (bound !== undefined) return bound;
        if (t.isRec) {
          return compileRecRecordArbitrary(t, ctx, sVar, (sub, c, sv, rb) =>
            compileTypeArbitrary(sub, c, sv, rb),
          );
        }
      }
      const entries = [...t.fields.entries()]
        .map(([fn, ft]) => `${fn}: ${rec(ft)}`)
        .join(', ');
      return `fc.record({ ${entries} })`;
    }
    case 'union': {
      const bound = recBindings?.get(typeKey(t.area, t.name));
      if (bound !== undefined) return bound;
      if (t.isRec) {
        return compileRecUnionArbitrary(t, ctx, sVar, entityAtomGuards, (sub, c, sv, rb) =>
          compileTypeArbitrary(sub, c, sv, rb),
        );
      }
      const tsName = ctx.tsNameByKey.get(typeKey(t.area, t.name)) ?? sanitizeIdent(t.name);
      const branches: { readonly expr: string; readonly guards: readonly string[] }[] = [];
      for (const [vNameStr, argTs] of t.variants) {
        const expr =
          argTs.length === 0
            ? `fc.constant({ kind: ${JSON.stringify(vNameStr)} as const } as ${tsName})`
            : `fc.tuple(${argTs.map((at) => rec(at)).join(', ')}).map((args) => ({ kind: ${JSON.stringify(vNameStr)} as const, args } as ${tsName}))`;
        const vGuards = [...new Set(argTs.flatMap((at) => entityAtomGuards(at, sVar, true)))];
        branches.push({ expr, guards: vGuards });
      }
      if (branches.some((b) => b.guards.length > 0)) {
        const pushLines = branches
          .map((b) => (b.guards.length > 0 ? `if (${b.guards.join(' && ')}) _bs.push(${b.expr});` : `_bs.push(${b.expr});`))
          .join(' ');
        return `(() => { const _bs: fc.Arbitrary<${tsName}>[] = []; ${pushLines} return _bs.length > 0 ? fc.oneof(..._bs) : fc.oneof(${branches.map((b) => b.expr).join(', ')}); })()`;
      }
      return `fc.oneof(${branches.map((b) => b.expr).join(', ')})`;
    }
    default: return "fc.constant(null).map((): never => { throw new Error('Cannot synthesize arbitrary for unsupported type'); })";
  }
}

/** Emits `arbitraries`, `arbActionCall`, and `arbValidWorld` fast-check generators for `area`. */
export function emitArbitraries(
  lines: string[],
  orderedTypes: readonly OrderedTypeEntry[],
  actions: readonly IrAction[],
  baseCtx: CompileContext,
  localAtoms: readonly LocalAtomInfo[] = [],
  hasAssumes = false,
): void {
  lines.push('export const arbitraries = {');
  lines.push('  Unit: () => fc.constant(undefined),');
  lines.push('  Bool: () => fc.boolean(),');
  lines.push('  Int: () => fc.bigInt({ min: -1_000_000n, max: 1_000_000n }),');
  lines.push('  Timestamp: () => fc.bigInt({ min: 0n, max: 1_000_000n }),');
  lines.push('  Duration: () => fc.bigInt({ min: -1_000_000n, max: 1_000_000n }),');
  lines.push("  String: () => fc.string({ minLength: 0, maxLength: 64, unit: 'grapheme-composite' }),");
  for (const td of orderedTypes) {
    if (!td.exported) continue;
    const u = unwrapType(td.semType);
    const arbExpr = compileTypeArbitrary(td.semType, baseCtx, 'state');
    if (u.kind === 'atom' || u.kind === 'entity') {
      lines.push(`  ${td.origName}: (state: AreaOracleState): fc.Arbitrary<${td.tsName}> => ${arbExpr},`);
    } else {
      const param = hasIdentUsage(arbExpr, 'state') ? 'state' : '_state';
      lines.push(`  ${td.origName}: (${param}: AreaOracleState = createInitialState()): fc.Arbitrary<${td.tsName}> => ${arbExpr},`);
    }
  }
  lines.push('};');
  lines.push('');

  lines.push('export function arbActionCall(state: AreaOracleState): fc.Arbitrary<ActionCall> {');
  if (actions.length === 0) {
    lines.push('  void state;');
    lines.push("  throw new Error('No actions declared in area');");
    lines.push('}');
  } else {
    lines.push('  const arbs: fc.Arbitrary<ActionCall>[] = [];');
    const actLines: string[] = [];
    for (const act of actions) {
      const reqEntities = new Set<string>();
      const reqAtoms = new Set<string>();
      for (const p of act.params) collectMandatoryEntityOrAtomParams(p.type, reqEntities, reqAtoms);
      const guards: string[] = [];
      for (const e of reqEntities) guards.push(`state.entities.${e}.size > 0`);
      for (const a of reqAtoms) guards.push(`state.atoms.${a}.length > 0`);
      const argEntries = act.params.map((p) => `${p.name}: ${compileTypeArbitrary(p.type, baseCtx, 'state')}`).join(', ');
      const argsArb = act.params.length === 0 ? 'fc.constant({})' : `fc.record({ ${argEntries} })`;
      const variantTs = `Extract<ActionCall, { action: ${JSON.stringify(act.name)} }>`;
      const actArb = `fc.record<${variantTs}>({ action: fc.constant(${JSON.stringify(act.name)} as const), args: ${argsArb} })`;
      if (guards.length > 0) {
        actLines.push(`  if (${guards.join(' && ')}) {`);
        actLines.push(`    arbs.push(${actArb});`);
        actLines.push('  }');
      } else {
        actLines.push(`  arbs.push(${actArb});`);
      }
    }
    if (!hasIdentUsage(actLines.join('\n'), 'state')) lines.push('  void state;');
    lines.push(...actLines);
    lines.push("  if (arbs.length === 0) throw new Error('No action calls available in current state');");
    lines.push('  return fc.oneof(...arbs);');
    lines.push('}');
  }
  lines.push('');
  lines.push('export function arbValidWorld(bounds?: Partial<Record<string, number>>): fc.Arbitrary<AreaOracleState> {');
  lines.push('  const base = createInitialState(bounds);');
  const atomsWithFields = localAtoms.filter((a) => a.sem.fields.size > 0);
  if (atomsWithFields.length === 0) {
    lines.push(hasAssumes ? '  return fc.constant(base).filter((s) => $checkAssumes(s));' : '  return fc.constant(base);');
    lines.push('}');
    return;
  }
  const recProps: string[] = [];
  const mapAssigns: string[] = [];
  for (const a of atomsWithFields) {
    const fieldProps = [...a.sem.fields.entries()]
      .map(([fn, ft]) => `${fn}: ${compileTypeArbitrary(ft, baseCtx, 'base')}`)
      .join(', ');
    recProps.push(`${a.name}: fc.array(fc.record({ ${fieldProps} }), { minLength: base.atoms.${a.name}.length, maxLength: base.atoms.${a.name}.length })`);
    mapAssigns.push(`${a.name}: new Map(base.atoms.${a.name}.map((h, idx) => [h, rows.${a.name}[idx]!]))`);
  }
  lines.push(`  const worldArb = fc.record({ ${recProps.join(', ')} }).map((rows): AreaOracleState => ({`);
  lines.push('    ...base,');
  lines.push(`    atomFields: { ...base.atomFields, ${mapAssigns.join(', ')} },`);
  lines.push('  }));');
  lines.push(hasAssumes ? '  return worldArb.filter((s) => $checkAssumes(s));' : '  return worldArb;');
  lines.push('}');
}
