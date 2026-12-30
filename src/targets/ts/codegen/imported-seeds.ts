import type { AreaEnv, ProgramEnv } from '../../../core/env.ts';
import { getOrLowerArea } from '../../../core/ir/lower.ts';
import { needsBoxedOption } from '../../../core/ir/canonical.ts';
import { formatDecimal } from '../../../core/eval/decimal.ts';
import { bytesToHex } from '../../../core/expr/builtins-bytes.ts';
import { canonValueEquals, type CanonValue } from '../../../core/eval/values.ts';
import { createRuntimeInitialState } from '../../../core/runtime/state.ts';
import { verifyExamples } from '../../../core/runtime/examples.ts';
import type { RuntimeState } from '../../../core/runtime/types.ts';
import { unwrapType, type SemType } from '../../../core/types.ts';
import { cloneCompileCtx, compareFnExprForType, hasIdentUsage, type CompileContext } from './context.ts';
import { compileIrExpr } from './expr.ts';
import { buildDepReaderCtxExpr } from './imported-state.ts';
import { resolveTypeNameTS, sanitizeIdent } from './names.ts';
import { collectLocalHandles } from './types-state.ts';

function compileCanonValueLiteral(val: CanonValue, semType: SemType, depCtx: CompileContext): string | null {
  const t = unwrapType(semType);
  switch (val.kind) {
    case 'unit':
      return 'undefined';
    case 'bool':
      return val.value ? 'true' : 'false';
    case 'int':
      return `${val.value}n`;
    case 'timestamp':
    case 'duration':
      return `${val.ticks}n`;
    case 'decimal':
      return depCtx.decimalRuntime === 'metior'
        ? `parseCanonDecimalLiteral(${JSON.stringify(formatDecimal(val))})`
        : `makeCanonDecimal(${val.mantissa}n, ${val.scale})`;
    case 'interval': {
      if (t.kind !== 'interval') return null;
      const s = compileCanonValueLiteral(val.start, t.elem, depCtx);
      const e = compileCanonValueLiteral(val.end, t.elem, depCtx);
      return s !== null && e !== null ? `{ start: ${s}, end: ${e} }` : null;
    }
    case 'string':
      return JSON.stringify(val.value);
    case 'bytes':
      return `bytesHex(${JSON.stringify(bytesToHex(val.value))})`;
    case 'enum':
    case 'lattice':
      return JSON.stringify(val.member);
    case 'opaque':
      return null;
    case 'opaque_val':
      return `(${JSON.stringify(val.id)} as ${resolveTypeNameTS(semType, depCtx)})`;
    case 'handle':
      return `(${JSON.stringify(`${val.entityKind}#${val.id}`)} as ${resolveTypeNameTS(semType, depCtx)})`;
    case 'option': {
      if (t.kind !== 'option') return null;
      if (needsBoxedOption(t.elem)) {
        const elTs = resolveTypeNameTS(t.elem, depCtx);
        if (val.value === null) return `canonNone<${elTs}>()`;
        const inner = compileCanonValueLiteral(val.value, t.elem, depCtx);
        return inner !== null ? `canonSome<${elTs}>(${inner})` : null;
      }
      if (val.value === null) return `(null as ${resolveTypeNameTS(semType, depCtx)})`;
      return compileCanonValueLiteral(val.value, t.elem, depCtx);
    }
    case 'result': {
      if (t.kind !== 'result') return null;
      const okTs = resolveTypeNameTS(t.ok, depCtx);
      const errTs = resolveTypeNameTS(t.err, depCtx);
      const inner = compileCanonValueLiteral(val.value, val.ok ? t.ok : t.err, depCtx);
      if (inner === null) return null;
      return val.ok ? `ok<${okTs}, ${errTs}>(${inner})` : `err<${errTs}, ${okTs}>(${inner})`;
    }
    case 'set': {
      if (t.kind !== 'set') return null;
      if (val.elements.length === 0) return `([] as ${resolveTypeNameTS(semType, depCtx)})`;
      const els = val.elements.map(e => compileCanonValueLiteral(e, t.elem, depCtx));
      if (els.some(e => e === null)) return null;
      return `canonSort([${els.join(', ')}], ${compareFnExprForType(t.elem, depCtx)})`;
    }
    case 'list': {
      if (t.kind !== 'list') return null;
      if (val.elements.length === 0) return `([] as ${resolveTypeNameTS(semType, depCtx)})`;
      const els = val.elements.map(e => compileCanonValueLiteral(e, t.elem, depCtx));
      if (els.some(e => e === null)) return null;
      return `([${els.join(', ')}] as ${resolveTypeNameTS(semType, depCtx)})`;
    }
    case 'map': {
      if (t.kind !== 'map') return null;
      if (val.entries.length === 0) return `([] as ${resolveTypeNameTS(semType, depCtx)})`;
      const pairs: string[] = [];
      for (const e of val.entries) {
        const k = compileCanonValueLiteral(e.key, t.key, depCtx);
        const v = compileCanonValueLiteral(e.value, t.value, depCtx);
        if (k === null || v === null) return null;
        pairs.push(`[${k}, ${v}] as const`);
      }
      return `canonSortEntries([${pairs.join(', ')}], ${compareFnExprForType(t.key, depCtx)})`;
    }
    case 'tuple': {
      if (t.kind !== 'tuple' || val.elements.length !== t.elems.length) return null;
      const els = val.elements.map((e, i) => compileCanonValueLiteral(e, t.elems[i]!, depCtx));
      if (els.some(e => e === null)) return null;
      return `([${els.join(', ')}] as const)`;
    }
    case 'record': {
      if (t.kind !== 'record') return null;
      const parts: string[] = [];
      for (const [fName, fType] of t.fields) {
        const fv = val.fields.find(f => f.name === fName);
        if (fv === undefined) return null;
        const fc = compileCanonValueLiteral(fv.value, fType, depCtx);
        if (fc === null) return null;
        parts.push(`${fName}: ${fc}`);
      }
      return `{ ${parts.join(', ')} }`;
    }
    case 'union': {
      if (t.kind !== 'union') return null;
      const argTypes = t.variants.get(val.variant);
      if (argTypes === undefined || argTypes.length !== val.args.length) return null;
      const unionTs = resolveTypeNameTS(semType, depCtx);
      if (val.args.length === 0) return `({ kind: ${JSON.stringify(val.variant)} } as ${unionTs})`;
      const args = val.args.map((a, i) => compileCanonValueLiteral(a, argTypes[i]!, depCtx));
      if (args.some(a => a === null)) return null;
      return `({ kind: ${JSON.stringify(val.variant)}, args: [${args.join(', ')}] as const } as ${unionTs})`;
    }
  }
}

function snapshotFingerprint(s: RuntimeState): string {
  const ents = [...s.entities.entries()].map(([k, p]) => [k, [...p.live.entries()].map(([id, fm]) => [id, [...fm.entries()]])]);
  const st = [...s.state.entries()];
  const af = [...s.atomFields.entries()].map(([k, m]) => [k, [...m.entries()].map(([i, fm]) => [i, [...fm.entries()]])]);
  return JSON.stringify({ ents, st, af }, (_k, v: unknown) => (typeof v === 'bigint' ? v.toString() : v));
}

function collectForeignHandles(
  val: CanonValue,
  dep: AreaEnv,
  program: ProgramEnv,
  out: Map<string, { readonly area: string; readonly kind: string; readonly handleStr: string }>,
): void {
  switch (val.kind) {
    case 'handle': {
      const te = dep.types.get(val.entityKind) ?? dep.importedTypes.get(val.entityKind);
      if (te !== undefined && te.area !== dep.areaName && unwrapType(te.semType).kind === 'entity') {
        const hs = `${val.entityKind}#${val.id}`;
        out.set(`${te.area}::${hs}`, { area: te.area, kind: val.entityKind, handleStr: hs });
      }
      return;
    }
    case 'option':
      if (val.value !== null) collectForeignHandles(val.value, dep, program, out);
      return;
    case 'result':
      collectForeignHandles(val.value, dep, program, out);
      return;
    case 'set':
    case 'list':
    case 'tuple':
      for (const el of val.elements) collectForeignHandles(el, dep, program, out);
      return;
    case 'map':
      for (const e of val.entries) {
        collectForeignHandles(e.key, dep, program, out);
        collectForeignHandles(e.value, dep, program, out);
      }
      return;
    case 'record':
      for (const f of val.fields) collectForeignHandles(f.value, dep, program, out);
      return;
    case 'union':
      for (const a of val.args) collectForeignHandles(a, dep, program, out);
      return;
    default:
      return;
  }
}

/**
 * Emits `$seedDep_<dep>(init)` from passing `example` traces of `dep` (returns function name or `null`).
 */
export function emitDepExampleSeedsFn(
  lines: string[],
  dep: AreaEnv,
  subDeps: readonly AreaEnv[],
  iface: string,
  baseCtx: CompileContext,
): string | null {
  const depIr = getOrLowerArea(dep, baseCtx.program);
  if (depIr.examples.length === 0) return null;
  const initRes = createRuntimeInitialState(dep, baseCtx.program);
  if ('error' in initRes) return null;

  const seedInfo = verifyExamples(dep, baseCtx.program, [], initRes.state, { draft: true });
  if (seedInfo.allValidStates.length === 0) return null;

  const baseFp = snapshotFingerprint(initRes.state);
  const seen = new Set<string>([baseFp]);
  const distinct: RuntimeState[] = [];
  for (const snap of seedInfo.allValidStates) {
    const fp = snapshotFingerprint(snap);
    if (seen.has(fp)) continue;
    seen.add(fp);
    distinct.push(snap);
  }
  if (distinct.length === 0) return null;

  // Prefer snapshots with more live entities so deep multi-step setups are retained
  distinct.sort((a, b) => {
    const countEnts = (s: RuntimeState) => [...s.entities.values()].reduce((acc, p) => acc + p.live.size, 0);
    return countEnts(b) - countEnts(a);
  });
  const selected = distinct.slice(0, 8);

  const px = sanitizeIdent(dep.areaName);
  const depCtx = cloneCompileCtx(baseCtx, { area: dep, readEntityFn: `$readDep_${px}` });
  const { localAtoms, localEntities } = collectLocalHandles(depCtx);
  const blocks: string[] = [];

  for (const snap of selected) {
    const guards: string[] = [];
    const foreign = new Map<string, { readonly area: string; readonly kind: string; readonly handleStr: string }>();
    const atomOverrides: string[] = [];

    const encodeSeedFields = (
      fieldEntries: Iterable<readonly [string, SemType]>,
      rowMap: ReadonlyMap<string, CanonValue>,
    ): string[] | null => {
      const parts: string[] = [];
      for (const [fn, ft] of fieldEntries) {
        const fv = rowMap.get(fn);
        const lit = fv !== undefined ? compileCanonValueLiteral(fv, ft, depCtx) : null;
        if (lit === null) return null;
        collectForeignHandles(fv!, dep, baseCtx.program, foreign);
        parts.push(`${fn}: ${lit}`);
      }
      return parts;
    };

    for (const a of localAtoms) {
      const snapMap = snap.atomFields.get(a.name);
      const initMap = initRes.state.atomFields.get(a.name);
      if (snapMap === undefined || initMap === undefined || a.sem.fields.size === 0) continue;
      const customEntries: string[] = [];
      for (const [idNum, fm] of snapMap) {
        const initFm = initMap.get(idNum);
        const differs = initFm === undefined || [...fm.entries()].some(([k, v]) => !canonValueEquals(v, initFm.get(k)!));
        if (!differs) continue;
        const fieldsCode = encodeSeedFields(a.sem.fields.entries(), fm);
        if (fieldsCode !== null) {
          guards.push(`init.bounds.${a.name} >= ${idNum}`);
          customEntries.push(`_am_${a.name}.set(init.atoms.${a.name}[${idNum - 1}]!, { ${fieldsCode.join(', ')} });`);
        }
      }
      if (customEntries.length > 0) {
        atomOverrides.push(
          `${a.name}: (() => { const _am_${a.name} = new Map(init.atomFields.${a.name}); ${customEntries.join(' ')} return _am_${a.name}; })()`,
        );
      }
    }

    let okSnap = true;
    const entParts: string[] = [];
    const nextIdParts: string[] = [];
    for (const e of localEntities) {
      const pool = snap.entities.get(e.name);
      const liveRows: string[] = [];
      let maxId = 0;
      if (pool !== undefined) {
        const entFieldEntries = [...e.sem.fields.entries()].map(([fn, fi]) => [fn, fi.type] as const);
        for (const [id, fm] of pool.live) {
          if (id > maxId) maxId = id;
          const fieldParts = encodeSeedFields(entFieldEntries, fm);
          if (fieldParts === null) {
            okSnap = false;
            break;
          }
          liveRows.push(`[${JSON.stringify(`${e.name}#${id}`)} as ${e.tsName}, { ${fieldParts.join(', ')} }]`);
        }
        if (!okSnap) break;
        if (pool.live.size > 0) guards.push(`init.bounds.${e.name} >= ${pool.live.size}`);
        const needNext = Math.max(pool.nextId, maxId + 1);
        nextIdParts.push(`${e.name}: Math.max(init.nextEntityIds.${e.name}, ${needNext})`);
      } else {
        nextIdParts.push(`${e.name}: init.nextEntityIds.${e.name}`);
      }
      entParts.push(`${e.name}: new Map<${e.tsName}, ${e.tsName}_Fields>([${liveRows.join(', ')}])`);
    }
    if (!okSnap) continue;

    const stParts: string[] = [];
    for (const sf of depIr.stateFields) {
      const sv = snap.state.get(sf.name);
      const lit = sv !== undefined ? compileCanonValueLiteral(sv, sf.type, depCtx) : null;
      if (lit === null) {
        okSnap = false;
        break;
      }
      collectForeignHandles(sv!, dep, baseCtx.program, foreign);
      stParts.push(`${sf.name}: ${lit}`);
    }
    if (!okSnap) continue;

    for (const fh of foreign.values()) {
      const fhTs = resolveTypeNameTS({ kind: 'entity', area: fh.area, name: fh.kind, fields: new Map() }, depCtx);
      guards.push(`init.imported.${fh.area}.entities.${fh.kind}.has(${JSON.stringify(fh.handleStr)} as ${fhTs})`);
    }

    const atomFieldsExpr = atomOverrides.length === 0 ? 'init.atomFields' : `{ ...init.atomFields, ${atomOverrides.join(', ')} }`;
    const importedSuffix = subDeps.length > 0 ? ', imported: init.imported' : '';
    const candExpr = `{ atoms: init.atoms, atomFields: ${atomFieldsExpr}, entities: { ${entParts.join(', ')} }, state: { ${stParts.join(', ')} }, bounds: init.bounds, nextEntityIds: { ${nextIdParts.join(', ')} }${importedSuffix} }`;

    let invCheckCode: string;
    if (depIr.invariants.length > 0) {
      const invCtx = cloneCompileCtx(depCtx, { ctxVar: 'invCtx', readerCallCtxExpr: 'invImpCtx' });
      const invConds = depIr.invariants.map(inv => compileIrExpr(inv.expr, invCtx));
      const invJoined = invConds.join('\n');
      const decls: string[] = [];
      if (hasIdentUsage(invJoined, 'invCtx')) decls.push('const invCtx = { state: cand };');
      if (hasIdentUsage(invJoined, 'invImpCtx')) decls.push(`const invImpCtx = ${buildDepReaderCtxExpr(dep, subDeps, 'cand')};`);
      invCheckCode = ` ${decls.join(' ')} if (${invConds.map(c => `(${c})`).join(' && ')}) { out.push(cand); }`;
    } else {
      invCheckCode = ' out.push(cand);';
    }

    const guardCond = guards.length > 0 ? [...new Set(guards)].join(' && ') : 'true';
    blocks.push(`  if (${guardCond}) { const cand: ${iface} = ${candExpr};${invCheckCode} }`);
  }

  if (blocks.length === 0) return null;
  const fnName = `$seedDep_${px}`;
  lines.push(`function ${fnName}(init: ${iface}): readonly ${iface}[] {`);
  lines.push(`  const out: ${iface}[] = [];`);
  lines.push(...blocks);
  lines.push('  return out;');
  lines.push('}');
  lines.push('');
  return fnName;
}
