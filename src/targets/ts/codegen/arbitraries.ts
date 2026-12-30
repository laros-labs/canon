import { extractLinearIntBounds, extractRecordFieldLinearIntBounds, needsBoxedOption } from '../../../core/ir/canonical.ts';
import { lowerExpr } from '../../../core/ir/lower-expr.ts';
import type { IrAction } from '../../../core/ir/types.ts';
import { resolveStringSamplePool } from '../../../core/string-formats.ts';
import { unwrapType, type SemType } from '../../../core/types.ts';
import {
  collectMandatoryEntityOrAtomParams,
  compileRecRecordArbitrary,
  compileRecUnionArbitrary,
  entityAtomGuards,
  type RecArbScope,
} from './arbitraries-rec.ts';
import { compileRefinedStringArbitrary, stringUnitArb } from './arbitraries-string.ts';
import { compileDecimalArbitrary, compileIntervalArbitrary, extractLinearDecimalBounds } from './arb-v09.ts';
export { entityAtomGuards } from './arbitraries-rec.ts';
import { cloneCompileCtx, compareFnExprForType, hasIdentUsage, type CompileContext, type LocalAtomInfo } from './context.ts';
import { compileIrExpr } from './expr.ts';
import { emitImportedWorldHelpers } from './imported-world.ts';
import { resolveTypeNameTS, sanitizeIdent, typeKey, type OrderedTypeEntry } from './names.ts';

/** Applies lowered non-linear refinement predicates on `int` / `timestamp` / `duration` domains. */
export function applyNonLinearRefinementFilters(
  baseCode: string,
  t: Extract<SemType, { kind: 'refined_alias' }>,
  nonLinear: readonly import('../../../core/ast.ts').Expr[],
  ctx: CompileContext,
  wrapFilter: (code: string, pred: string) => string,
): string {
  let code = baseCode;
  const ownerArea = ctx.program.areas.get(t.area) ?? ctx.area;
  for (const nl of nonLinear) {
    const nlIr = lowerExpr(nl, { area: ownerArea, program: ctx.program, vars: new Map(), selfType: t.base }, { kind: 'bool' });
    const pred = compileIrExpr(nlIr, cloneCompileCtx(ctx, { vars: new Map([['self', 'v_self']]), selfType: t.base }));
    code = wrapFilter(code, pred);
  }
  return code;
}

/** Compiles a `fast-check` arbitrary expression for `t` with empty-pool & domain guards. */
export function compileTypeArbitrary(t: SemType, ctx: CompileContext, stateVarForEntities?: string, recScope?: RecArbScope): string {
  const sVar = stateVarForEntities ?? 's0';
  const rec = (subT: SemType, s = stateVarForEntities) => compileTypeArbitrary(subT, ctx, s, recScope);
  switch (t.kind) {
    case 'unit':
      return 'fc.constant(undefined)';
    case 'bool':
      return 'fc.boolean()';
    case 'enum':
    case 'lattice':
    case 'subset': {
      const tsName = ctx.tsNameByKey.get(typeKey(t.area, t.name)) ?? sanitizeIdent(t.name);
      return `fc.constantFrom(...MEMBERS_${tsName})`;
    }
    case 'atom': {
      const tsName = resolveTypeNameTS(t, ctx);
      const px = t.area !== ctx.area.areaName ? `imported.${t.area}.` : '';
      return `(${sVar}.${px}atoms.${t.name}.length > 0 ? fc.constantFrom(...${sVar}.${px}atoms.${t.name}) : fc.constant(null).map((): ${tsName} => { throw new Error('Empty atom pool ${t.name}'); }))`;
    }
    case 'entity': {
      const tsName = resolveTypeNameTS(t, ctx);
      const px = t.area !== ctx.area.areaName ? `imported.${t.area}.` : '';
      return `(${sVar}.${px}entities.${t.name}.size > 0 ? fc.constantFrom(...Array.from(${sVar}.${px}entities.${t.name}.keys())) : fc.constant(null).map((): ${tsName} => { throw new Error('Empty entity pool ${t.name}'); }))`;
    }
    case 'int':
      return 'fc.bigInt({ min: -1_000_000n, max: 1_000_000n })';
    case 'timestamp':
      return 'fc.bigInt({ min: 0n, max: 1_000_000n })';
    case 'duration':
      return 'fc.bigInt({ min: -1_000_000n, max: 1_000_000n })';
    case 'decimal':
      return compileDecimalArbitrary(t, ctx);
    case 'interval':
      return compileIntervalArbitrary(t, ctx, rec(t.elem));
    case 'string':
      return `fc.string({ minLength: 0, maxLength: 64, unit: 'grapheme-composite' })`;
    case 'bytes': {
      const minLength = t.lenBounds !== undefined ? Math.max(0, t.lenBounds.min) : 0;
      const maxLength =
        t.lenBounds !== undefined && t.lenBounds.max < Number.MAX_SAFE_INTEGER ? Math.max(minLength, t.lenBounds.max) : Math.max(minLength, 64);
      return `fc.uint8Array({ minLength: ${minLength}, maxLength: ${maxLength} })`;
    }
    case 'opaque': {
      const tsName = resolveTypeNameTS(t, ctx);
      return `fc.integer({ min: 1, max: 32 }).map((_n): ${tsName} => (${JSON.stringify(`${t.name}#`)} + _n) as ${tsName})`;
    }
    case 'tuple': {
      const tsName = resolveTypeNameTS(t, ctx);
      return `fc.tuple(${t.elems.map(e => rec(e)).join(', ')}).map((_t): ${tsName} => _t)`;
    }
    case 'refined': {
      if (t.base === 'int') return `fc.bigInt({ min: ${t.min}n, max: ${t.max}n })`;
      const pool = resolveStringSamplePool(t);
      if (pool !== undefined && pool.length > 0) {
        return `fc.constantFrom(${pool.map(s => JSON.stringify(s)).join(', ')})`;
      }
      const minLength = Math.max(0, t.min);
      const maxLength = Math.max(minLength, t.max);
      return `fc.string({ minLength: ${minLength}, maxLength: ${maxLength}, unit: ${stringUnitArb(t.alphabet ?? 'utf8')} })`;
    }
    case 'refined_alias': {
      const tsName = ctx.tsNameByKey.get(typeKey(t.area, t.name)) ?? sanitizeIdent(t.name);
      const bu = unwrapType(t.base);
      const bk = bu.kind;
      if (bk === 'int' || bk === 'timestamp' || bk === 'duration') {
        const { min, max, nonLinear } = extractLinearIntBounds(t.where, ctx.area, ctx.program);
        if (min > max) {
          const lbl = bk === 'int' ? 'Int' : bk === 'timestamp' ? 'Timestamp' : 'Duration';
          return `fc.constant(0n).map((): bigint => { throw new Error('Unsatisfiable ${lbl} refinement domain'); })`;
        }
        return applyNonLinearRefinementFilters(
          `fc.bigInt({ min: ${min}n, max: ${max}n })`,
          t,
          nonLinear,
          ctx,
          (code, pred) => `$canonFilter(${code}, (v_self) => ${pred})`,
        );
      }
      if (bk === 'decimal' && bu.kind === 'decimal') {
        const { min, max, hasNonLinear } = extractLinearDecimalBounds(t.where, bu.precision, bu.scale);
        if (min > max) {
          return `fc.constant(null).map((): never => { throw new Error('Unsatisfiable Decimal refinement domain'); })`;
        }
        let code = compileDecimalArbitrary(bu, ctx, { min, max });
        if (hasNonLinear) code = `$canonFilter(${code}, wf_${tsName})`;
        return code;
      }
      if (bk === 'string' || (bu.kind === 'refined' && bu.base === 'string')) {
        return compileRefinedStringArbitrary(t, ctx);
      }
      return `$canonFilter(${rec(t.base)}, wf_${tsName})`;
    }
    case 'option': {
      const boxed = needsBoxedOption(t.elem);
      const fullArb = boxed
        ? `fc.oneof(fc.constant(canonNone()), ${rec(t.elem)}.map(canonSome))`
        : `fc.option(${rec(t.elem)}, { nil: null })`;
      const guards = entityAtomGuards(t.elem, sVar, false, ctx.area.areaName);
      if (guards.length > 0) {
        const emptyFallback = boxed ? `canonNone<${resolveTypeNameTS(t.elem, ctx)}>()` : `(null as ${resolveTypeNameTS(t, ctx)})`;
        return `((${guards.join(' && ')}) ? ${fullArb} : fc.constant(${emptyFallback}))`;
      }
      return fullArb;
    }
    case 'result': {
      const okTs = resolveTypeNameTS(t.ok, ctx);
      const errTs = resolveTypeNameTS(t.err, ctx);
      const okBranch = `${rec(t.ok)}.map((v) => ok<${okTs}, ${errTs}>(v))`;
      const errBranch = `${rec(t.err)}.map((e) => err<${errTs}, ${okTs}>(e))`;
      const okGuards = entityAtomGuards(t.ok, sVar, true, ctx.area.areaName);
      const errGuards = entityAtomGuards(t.err, sVar, true, ctx.area.areaName);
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
        const guards = entityAtomGuards(t.elem, sVar, false, ctx.area.areaName);
        if (guards.length > 0) {
          return `((${guards.join(' && ')}) ? ${fullArb} : fc.constant([] as (${resolveTypeNameTS(t.elem, ctx)})[]))`;
        }
      }
      return fullArb;
    }
    case 'set': {
      const cmp = compareFnExprForType(t.elem, ctx);
      const fullArb = `fc.uniqueArray(${rec(t.elem)}, { comparator: canonEq }).map((xs) => canonSort(xs, ${cmp}))`;
      const guards = entityAtomGuards(t.elem, sVar, false, ctx.area.areaName);
      if (guards.length > 0) {
        return `((${guards.join(' && ')}) ? ${fullArb} : fc.constant([] as ${resolveTypeNameTS(t, ctx)}))`;
      }
      return fullArb;
    }
    case 'map': {
      const cmp = compareFnExprForType(t.key, ctx);
      const fullArb = `fc.uniqueArray(fc.tuple(${rec(t.key)}, ${rec(t.value)}), { selector: ([k]) => k, comparator: canonEq }).map((xs) => canonSortEntries(xs, ${cmp}))`;
      const guards = [
        ...new Set([
          ...entityAtomGuards(t.key, sVar, false, ctx.area.areaName),
          ...entityAtomGuards(t.value, sVar, false, ctx.area.areaName),
        ]),
      ];
      if (guards.length > 0) {
        return `((${guards.join(' && ')}) ? ${fullArb} : fc.constant([] as ${resolveTypeNameTS(t, ctx)}))`;
      }
      return fullArb;
    }
    case 'record': {
      const recKey = t.name !== undefined ? typeKey(t.area ?? ctx.area.areaName, t.name) : undefined;
      if (recKey !== undefined && t.isRec) {
        return compileRecRecordArbitrary(t, ctx, sVar, (sub, c, sv, rs) => compileTypeArbitrary(sub, c, sv, rs), recScope);
      }
      const fieldBounds = t.where !== undefined ? extractRecordFieldLinearIntBounds(t.where, ctx.area, ctx.program) : undefined;
      const entries = [...t.fields.entries()]
        .map(([fn, ft]) => {
          const b = fieldBounds?.get(fn);
          if (b !== undefined && unwrapType(ft).kind === 'int') {
            if (b.min > b.max) {
              return `${fn}: fc.constant(0n).map((): bigint => { throw new Error('Unsatisfiable record field refinement'); })`;
            }
            return `${fn}: fc.bigInt({ min: ${b.min}n, max: ${b.max}n })`;
          }
          return `${fn}: ${rec(ft)}`;
        })
        .join(', ');
      const recArb = `fc.record({ ${entries} })`;
      if (t.where === undefined) return recArb;
      if (recKey !== undefined && t.name !== undefined) {
        const tsName = ctx.tsNameByKey.get(recKey) ?? sanitizeIdent(t.name);
        return `$canonFilter(${recArb}, wf_${tsName})`;
      }
      const ownerArea = t.area !== undefined ? (ctx.program.areas.get(t.area) ?? ctx.area) : ctx.area;
      const whereIr = lowerExpr(t.where, { area: ownerArea, program: ctx.program, vars: new Map(), selfType: t }, { kind: 'bool' });
      const pred = compileIrExpr(whereIr, cloneCompileCtx(ctx, { vars: new Map([['self', 'v_self']]), selfType: t }));
      return `$canonFilter(${recArb}, (v_self) => ${pred})`;
    }
    case 'union': {
      if (t.isRec) {
        return compileRecUnionArbitrary(
          t,
          ctx,
          sVar,
          (s, sv, mo) => entityAtomGuards(s, sv, mo, ctx.area.areaName),
          (sub, c, sv, rs) => compileTypeArbitrary(sub, c, sv, rs),
          recScope,
        );
      }
      const tsName = ctx.tsNameByKey.get(typeKey(t.area, t.name)) ?? sanitizeIdent(t.name);
      const branches: { readonly expr: string; readonly guards: readonly string[] }[] = [];
      for (const [vNameStr, argTs] of t.variants) {
        const expr =
          argTs.length === 0
            ? `fc.constant({ kind: ${JSON.stringify(vNameStr)} as const } as ${tsName})`
            : `fc.tuple(${argTs.map(at => rec(at)).join(', ')}).map((args) => ({ kind: ${JSON.stringify(vNameStr)} as const, args } as ${tsName}))`;
        const vGuards = [...new Set(argTs.flatMap(at => entityAtomGuards(at, sVar, true, ctx.area.areaName)))];
        branches.push({ expr, guards: vGuards });
      }
      if (branches.some(b => b.guards.length > 0)) {
        const pushLines = branches
          .map(b => (b.guards.length > 0 ? `if (${b.guards.join(' && ')}) _bs.push(${b.expr});` : `_bs.push(${b.expr});`))
          .join(' ');
        return `(() => { const _bs: fc.Arbitrary<${tsName}>[] = []; ${pushLines} return _bs.length > 0 ? fc.oneof(..._bs) : fc.oneof(${branches.map(b => b.expr).join(', ')}); })()`;
      }
      return `fc.oneof(${branches.map(b => b.expr).join(', ')})`;
    }
    default:
      return "fc.constant(null).map((): never => { throw new Error('Cannot synthesize arbitrary for unsupported type'); })";
  }
}

/** Shared emitter for `arbActionCall` and `arbQueryCall` fast-check generators. */
export function emitCallArbitrary(
  lines: string[],
  fnName: string,
  callType: 'ActionCall' | 'QueryCall',
  discriminator: 'action' | 'query',
  emptyError: string,
  callables: readonly { readonly name: string; readonly params: readonly { readonly name: string; readonly type: SemType }[] }[],
  baseCtx: CompileContext,
): void {
  lines.push(`export function ${fnName}(state: AreaOracleState): fc.Arbitrary<${callType}> {`);
  if (callables.length === 0) {
    lines.push('  void state;');
    lines.push(`  throw new Error(${JSON.stringify(emptyError)});`);
    lines.push('}');
    return;
  }
  lines.push(`  const arbs: fc.Arbitrary<${callType}>[] = [];`);
  const entries: { readonly name: string; readonly guards: readonly string[]; readonly calArb: string }[] = [];
  const callLines: string[] = [];
  for (const cal of callables) {
    const reqEntities = new Set<string>();
    const reqAtoms = new Set<string>();
    for (const p of cal.params) collectMandatoryEntityOrAtomParams(p.type, reqEntities, reqAtoms);
    const guards: string[] = [];
    for (const key of reqEntities) {
      const [aName, eName] = key.split('::') as [string, string];
      const px = aName !== baseCtx.area.areaName ? `imported.${aName}.` : '';
      guards.push(`state.${px}entities.${eName}.size > 0`);
    }
    for (const key of reqAtoms) {
      const [aName, atName] = key.split('::') as [string, string];
      const px = aName !== baseCtx.area.areaName ? `imported.${aName}.` : '';
      guards.push(`state.${px}atoms.${atName}.length > 0`);
    }
    const argEntries = cal.params.map(p => `${p.name}: ${compileTypeArbitrary(p.type, baseCtx, 'state')}`).join(', ');
    const argsArb = cal.params.length === 0 ? 'fc.constant({})' : `fc.record({ ${argEntries} })`;
    const variantTs = `Extract<${callType}, { ${discriminator}: ${JSON.stringify(cal.name)} }>`;
    const calArb = `fc.record<${variantTs}>({ ${discriminator}: fc.constant(${JSON.stringify(cal.name)} as const), args: ${argsArb} })`;
    entries.push({ name: cal.name, guards, calArb });
    if (guards.length > 0) {
      callLines.push(`  if (${guards.join(' && ')}) {`);
      callLines.push(`    arbs.push(${calArb});`);
      callLines.push('  }');
    } else {
      callLines.push(`  arbs.push(${calArb});`);
    }
  }
  if (!hasIdentUsage(callLines.join('\n'), 'state')) lines.push('  void state;');
  lines.push(...callLines);
  lines.push(`  if (arbs.length === 0) throw new Error('No callable calls available in current state');`);
  lines.push('  return fc.oneof(...arbs);');
  lines.push('}');
  if (fnName === 'arbActionCall' || fnName === 'arbQueryCall') {
    const isAction = fnName === 'arbActionCall';
    const canSampleName = isAction ? 'canSampleAction' : 'canSampleQuery';
    const byNameMap = isAction ? 'arbActionByName' : 'arbQueryByName';
    const kindWord = isAction ? 'action' : 'query';
    lines.push('');
    lines.push(`export const ${canSampleName}: Readonly<Record<string, (state: AreaOracleState) => boolean>> = {`);
    for (const { name, guards } of entries) {
      if (guards.length > 0) {
        lines.push(`  ${JSON.stringify(name)}: (state: AreaOracleState): boolean => ${guards.join(' && ')},`);
      } else {
        lines.push(`  ${JSON.stringify(name)}: (_state: AreaOracleState): boolean => true,`);
      }
    }
    lines.push('};');
    lines.push('');
    lines.push(`export const ${byNameMap}: Readonly<Record<string, (state: AreaOracleState) => fc.Arbitrary<${callType}>>> = {`);
    for (const { name, guards, calArb } of entries) {
      if (guards.length > 0) {
        lines.push(
          `  ${JSON.stringify(name)}: (state: AreaOracleState): fc.Arbitrary<${callType}> => { if (!(${guards.join(' && ')})) throw new Error(${JSON.stringify(`Empty entity or atom pool for ${kindWord} ${name}`)}); return ${calArb}; },`,
        );
      } else {
        const paramName = hasIdentUsage(calArb, 'state') ? 'state' : '_state';
        lines.push(`  ${JSON.stringify(name)}: (${paramName}: AreaOracleState): fc.Arbitrary<${callType}> => ${calArb},`);
      }
    }
    lines.push('};');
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

  emitCallArbitrary(lines, 'arbActionCall', 'ActionCall', 'action', 'No actions declared in area', actions, baseCtx);
  lines.push('');
  const hasImportedArb = emitImportedWorldHelpers(lines, baseCtx);
  lines.push('export function arbValidWorld(bounds?: Partial<Record<string, number>>): fc.Arbitrary<AreaOracleState> {');
  lines.push('  const base = createInitialState(bounds);');
  const atomsWithFields = localAtoms.filter(a => a.sem.fields.size > 0);
  if (hasImportedArb) {
    lines.push('  const impArb: fc.Arbitrary<ImportedStates> = $arbImportedStates(base.imported);');
  }
  if (atomsWithFields.length === 0) {
    if (!hasImportedArb) {
      lines.push(hasAssumes ? '  return fc.constant(base).filter((s) => $checkAssumes(s));' : '  return fc.constant(base);');
    } else {
      lines.push('  const worldArb = impArb.map((imported): AreaOracleState => ({ ...base, imported }));');
      lines.push(hasAssumes ? '  return worldArb.filter((s) => $checkAssumes(s));' : '  return worldArb;');
    }
    lines.push('}');
    return;
  }
  const recProps: string[] = [];
  const mapAssigns: string[] = [];
  for (const a of atomsWithFields) {
    const fieldProps = [...a.sem.fields.entries()].map(([fn, ft]) => `${fn}: ${compileTypeArbitrary(ft, baseCtx, 'base')}`).join(', ');
    recProps.push(
      `${a.name}: fc.array(fc.record({ ${fieldProps} }), { minLength: base.atoms.${a.name}.length, maxLength: base.atoms.${a.name}.length })`,
    );
    mapAssigns.push(`${a.name}: new Map(base.atoms.${a.name}.map((h, idx) => [h, rows.${a.name}[idx]!]))`);
  }
  if (hasImportedArb) {
    lines.push(
      `  const worldArb = fc.record({ rows: fc.record({ ${recProps.join(', ')} }), imported: impArb }).map(({ rows, imported }): AreaOracleState => ({`,
    );
    lines.push('    ...base,');
    lines.push(`    atomFields: { ...base.atomFields, ${mapAssigns.join(', ')} },`);
    lines.push('    imported,');
    lines.push('  }));');
  } else {
    lines.push(`  const worldArb = fc.record({ ${recProps.join(', ')} }).map((rows): AreaOracleState => ({`);
    lines.push('    ...base,');
    lines.push(`    atomFields: { ...base.atomFields, ${mapAssigns.join(', ')} },`);
    lines.push('  }));');
  }
  lines.push(hasAssumes ? '  return worldArb.filter((s) => $checkAssumes(s));' : '  return worldArb;');
  lines.push('}');
}
