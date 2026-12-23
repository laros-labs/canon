import { extractLinearIntBounds, needsBoxedOption } from '../../../core/ir/canonical.ts';
import { lowerExpr } from '../../../core/ir/lower-expr.ts';
import type { IrExpr } from '../../../core/ir/types.ts';
import { visitIrExpr } from '../../../core/ir/visit.ts';
import type { IrAssumeEntry } from '../../../core/runtime/assumes.ts';
import { resolveStringSamplePool } from '../../../core/string-formats.ts';
import { matchesAlphabet } from '../../../core/string-formats.ts';
import { unwrapType, type SemType } from '../../../core/types.ts';
import { cloneCompileCtx, hasIdentUsage, type CompileContext, type LocalAtomInfo } from './context.ts';
import { compileIrExpr } from './expr.ts';
import { resolveTypeNameTS, sanitizeIdent, typeKey } from './names.ts';

function collectAssumeHints(assumes: readonly IrAssumeEntry[]): {
  readonly ints: ReadonlySet<bigint>;
  readonly strings: ReadonlySet<string>;
} {
  const ints = new Set<bigint>();
  const strings = new Set<string>();
  for (const a of assumes) {
    visitIrExpr(a.expr, node => {
      if (node.kind === 'int') {
        ints.add(node.value);
        ints.add(node.value - 1n);
        ints.add(node.value + 1n);
      } else if (node.kind === 'string') {
        strings.add(node.value);
      } else if (node.kind === 'unary' && node.op === '-' && node.operand.kind === 'int') {
        const v = -node.operand.value;
        ints.add(v);
        ints.add(v - 1n);
        ints.add(v + 1n);
        return false;
      }
    });
  }
  return { ints, strings };
}

function compileAtomFieldCandidates(
  t: SemType,
  ctx: CompileContext,
  hintInts: ReadonlySet<bigint>,
  hintStrings: ReadonlySet<string>,
  stateVar: string,
  depth = 0,
): string {
  if (depth > 2) return '[]';
  if (t.kind === 'refined') {
    if (t.base === 'int') {
      const vals: bigint[] = [];
      const seen = new Set<bigint>();
      const pushIfValid = (v: bigint): void => {
        if (v >= BigInt(t.min) && v <= BigInt(t.max) && !seen.has(v)) {
          seen.add(v);
          vals.push(v);
        }
      };
      for (let k = 0; k < 6; k++) pushIfValid(BigInt(t.min) + BigInt(k));
      pushIfValid(BigInt(t.max));
      for (const h of hintInts) pushIfValid(h);
      return `[${vals
        .slice(0, 10)
        .map(v => `${v}n`)
        .join(', ')}]`;
    }
    const pool = resolveStringSamplePool(t);
    if (pool !== undefined && pool.length > 0) {
      return `[${pool
        .slice(0, 8)
        .map(s => JSON.stringify(s))
        .join(', ')}]`;
    }
    const minLen = Math.max(0, t.min);
    const maxLen = Math.max(minLen, t.max);
    const ch = t.alphabet === 'digits' || t.alphabet === 'hex' ? '0' : 'a';
    const alt = t.alphabet === 'digits' || t.alphabet === 'hex' ? '1' : 'b';
    const baseStrs = [ch.repeat(minLen), alt.repeat(Math.min(maxLen, Math.max(1, minLen)))];
    const valid = [...new Set([...baseStrs, ...hintStrings])].filter(s => {
      const len = [...s].length;
      return len >= minLen && len <= maxLen && (t.alphabet === undefined || matchesAlphabet(s, t.alphabet));
    });
    return `[${valid
      .slice(0, 8)
      .map(s => JSON.stringify(s))
      .join(', ')}]`;
  }
  if (t.kind === 'refined_alias') {
    const tsName = ctx.tsNameByKey.get(typeKey(t.area, t.name)) ?? sanitizeIdent(t.name);
    const bk = unwrapType(t.base).kind;
    if (bk === 'int' || bk === 'timestamp' || bk === 'duration') {
      const { min, max, nonLinear } = extractLinearIntBounds(t.where, ctx.area, ctx.program);
      if (min > max) return '[]';
      const vals: bigint[] = [];
      const seen = new Set<bigint>();
      const pushIfValid = (v: bigint): void => {
        if (v >= min && v <= max && !seen.has(v)) {
          seen.add(v);
          vals.push(v);
        }
      };
      for (let k = 0n; k < 6n; k++) pushIfValid(min + k);
      pushIfValid(max);
      for (const h of hintInts) pushIfValid(h);
      let code = `[${vals
        .slice(0, 10)
        .map(v => `${v}n`)
        .join(', ')}]`;
      const ownerArea = ctx.program.areas.get(t.area) ?? ctx.area;
      for (const nl of nonLinear) {
        const nlIr = lowerExpr(nl, { area: ownerArea, program: ctx.program, vars: new Map(), selfType: t.base }, { kind: 'bool' });
        const pred = compileIrExpr(nlIr, cloneCompileCtx(ctx, { vars: new Map([['self', 'v_self']]), selfType: t.base }));
        code = `${code}.filter((v_self) => ${pred})`;
      }
      return code;
    }
    return `${compileAtomFieldCandidates(t.base, ctx, hintInts, hintStrings, stateVar, depth + 1)}.filter(wf_${tsName})`;
  }

  const u = unwrapType(t);
  switch (u.kind) {
    case 'unit':
      return '[undefined]';
    case 'bool':
      return '[false, true]';
    case 'enum':
    case 'lattice':
    case 'subset': {
      const tsName = ctx.tsNameByKey.get(typeKey(u.area, u.name)) ?? sanitizeIdent(u.name);
      return `MEMBERS_${tsName}.slice(0, 16)`;
    }
    case 'atom': {
      const px = u.area !== ctx.area.areaName ? `imported.${u.area}.` : '';
      return `${stateVar}.${px}atoms.${u.name}`;
    }
    case 'int':
    case 'timestamp':
    case 'duration': {
      const seen = new Set<bigint>();
      const vals: bigint[] = [];
      for (const n of [0n, 1n, 2n, 3n, -1n, 4n, 10n, ...hintInts]) {
        if (!seen.has(n)) {
          seen.add(n);
          vals.push(n);
        }
      }
      return `[${vals
        .slice(0, 10)
        .map(v => `${v}n`)
        .join(', ')}]`;
    }
    case 'decimal':
      return ctx.decimalRuntime === 'metior' ? `[decimalFromInt(0n, ${u.scale})]` : `[makeCanonDecimal(0n, ${u.scale})]`;
    case 'interval':
      return `[]`;
    case 'opaque': {
      const tsName = resolveTypeNameTS(u, ctx);
      return `[${JSON.stringify(`${u.name}#1`)} as ${tsName}, ${JSON.stringify(`${u.name}#2`)} as ${tsName}]`;
    }
    case 'tuple': {
      const argCands = u.elems.map(et => compileAtomFieldCandidates(et, ctx, hintInts, hintStrings, stateVar, depth + 1));
      const decls = argCands.map((c, i) => `const _tf${i} = ${c}.slice(0, 2);`).join(' ');
      const nonEmpty = argCands.map((_, i) => `_tf${i}.length > 0`).join(' && ');
      const elems = argCands.map((_, i) => `_tf${i}[0]!`).join(', ');
      return `(() => { ${decls} return (${nonEmpty}) ? [[${elems}] as const] : ([] as ${resolveTypeNameTS(t, ctx)}[]); })()`;
    }
    case 'string': {
      const vals = [...new Set(['', 'a', 'b', '0', '1', ...hintStrings])].slice(0, 8);
      return `[${vals.map(s => JSON.stringify(s)).join(', ')}]`;
    }
    case 'option': {
      const elemArr = compileAtomFieldCandidates(u.elem, ctx, hintInts, hintStrings, stateVar, depth + 1);
      if (needsBoxedOption(u.elem)) {
        const tsEl = resolveTypeNameTS(u.elem, ctx);
        return `[canonNone<${tsEl}>(), ...${elemArr}.slice(0, 3).map(canonSome)]`;
      }
      return `[null, ...${elemArr}.slice(0, 3)]`;
    }
    case 'list': {
      const minLen = u.lenBounds?.min ?? 0;
      const elemArr = compileAtomFieldCandidates(u.elem, ctx, hintInts, hintStrings, stateVar, depth + 1);
      if (minLen === 0) return `[([] as ${resolveTypeNameTS(t, ctx)}), ...${elemArr}.slice(0, 2).map((x) => [x])]`;
      return `${elemArr}.slice(0, 2).map((x) => Array.from({ length: ${minLen} }, () => x))`;
    }
    case 'set': {
      const elemArr = compileAtomFieldCandidates(u.elem, ctx, hintInts, hintStrings, stateVar, depth + 1);
      return `[([] as ${resolveTypeNameTS(t, ctx)}), ...${elemArr}.slice(0, 2).map((x) => [x])]`;
    }
    case 'map': {
      const kArr = compileAtomFieldCandidates(u.key, ctx, hintInts, hintStrings, stateVar, depth + 1);
      const vArr = compileAtomFieldCandidates(u.value, ctx, hintInts, hintStrings, stateVar, depth + 1);
      return `(() => { const _ks = ${kArr}; const _vs = ${vArr}; const _out: ${resolveTypeNameTS(t, ctx)}[] = [[]]; if (_ks.length > 0 && _vs.length > 0) _out.push([[_ks[0]!, _vs[0]!]]); return _out; })()`;
    }
    case 'record': {
      const entries = [...u.fields.entries()];
      if (entries.length === 0) return '[{}]';
      const arrVars = entries
        .map(
          ([, ft], i) => `const _rf${i} = ${compileAtomFieldCandidates(ft, ctx, hintInts, hintStrings, stateVar, depth + 1)}.slice(0, 3);`,
        )
        .join(' ');
      const firstProps = entries.map(([fn], i) => `${fn}: _rf${i}[0]!`).join(', ');
      return `(() => { ${arrVars} const _out: ${resolveTypeNameTS(t, ctx)}[] = []; if (${entries.map((_, i) => `_rf${i}.length > 0`).join(' && ')}) _out.push({ ${firstProps} }); return _out; })()`;
    }
    case 'union': {
      const tsName = resolveTypeNameTS(t, ctx);
      const items: string[] = [];
      for (const [vn, argTs] of u.variants) {
        if (argTs.length === 0) {
          items.push(`{ kind: ${JSON.stringify(vn)} as const }`);
        } else {
          const argCands = argTs.map(at => compileAtomFieldCandidates(at, ctx, hintInts, hintStrings, stateVar, depth + 1));
          items.push(`...(${argCands.map((c, i) => `const _u${i} = ${c};`).join(' ')} _u0.length > 0 ? [] : [])`);
          // Only emit simple single-arg or first-combo safely via IIFE
          items.pop();
          const argDecls = argCands.map((c, i) => `const _ua${i} = ${c};`).join(' ');
          const nonEmpty = argCands.map((_, i) => `_ua${i}.length > 0`).join(' && ');
          const tupleVals = argCands.map((_, i) => `_ua${i}[0]!`).join(', ');
          items.push(
            `...(() => { ${argDecls} return (${nonEmpty}) ? [{ kind: ${JSON.stringify(vn)} as const, args: [${tupleVals}] as const } as ${tsName}] : ([] as ${tsName}[]); })()`,
          );
        }
        if (items.length >= 4) break;
      }
      return `[${items.join(', ')}]`;
    }
    default:
      return '([] as readonly never[])';
  }
}

export interface EmitAssumesOptions {
  readonly stateTypeName?: string;
  readonly checkFnName?: string;
  readonly solveFnName?: string;
  readonly evalCtxTypeDecl?: string;
  readonly readerImpCtxExpr?: string;
}

/** Emits `$checkAssumes` and `$solveInitialAtomWorld` when `assumes.length > 0`. */
export function emitAssumesHelpers(
  lines: string[],
  localAtoms: readonly LocalAtomInfo[],
  assumes: readonly IrAssumeEntry[],
  baseCtx: CompileContext,
  opts?: EmitAssumesOptions,
): void {
  if (assumes.length === 0) return;
  const stateTypeName = opts?.stateTypeName ?? 'AreaOracleState';
  const checkFnName = opts?.checkFnName ?? '$checkAssumes';
  const solveFnName = opts?.solveFnName ?? '$solveInitialAtomWorld';
  const evalCtxTypeDecl = opts?.evalCtxTypeDecl ?? 'EvalCtx';

  lines.push(`function ${checkFnName}(state: ${stateTypeName}): boolean {`);
  const checkBody: string[] = [];
  const evalCtx = cloneCompileCtx(baseCtx, { ctxVar: 'ctx' });
  for (const a of assumes) {
    checkBody.push(`  if (!(${compileIrExpr(a.expr, evalCtx)})) return false;`);
  }
  const checkText = checkBody.join('\n');
  if (hasIdentUsage(checkText, 'ctx')) {
    lines.push(`  const ctx: ${evalCtxTypeDecl} = { state };`);
  }
  if (opts?.readerImpCtxExpr !== undefined && hasIdentUsage(checkText, '_impCtx')) {
    lines.push(`  const _impCtx = ${opts.readerImpCtxExpr};`);
  }
  if (!hasIdentUsage(checkText, 'ctx') && !(opts?.readerImpCtxExpr !== undefined && hasIdentUsage(checkText, '_impCtx'))) {
    lines.push('  void state;');
  }
  lines.push(...checkBody);
  lines.push('  return true;');
  lines.push('}');
  lines.push('');

  const atomsWithFields = localAtoms.filter(a => a.sem.fields.size > 0);
  lines.push(`function ${solveFnName}(initial: ${stateTypeName}): ${stateTypeName} {`);
  lines.push(`  if (${checkFnName}(initial)) return initial;`);
  if (atomsWithFields.length === 0) {
    lines.push("  throw new Error('Cannot satisfy area assume clauses in createInitialState');");
    lines.push('}');
    lines.push('');
    return;
  }

  const { ints: hintInts, strings: hintStrings } = collectAssumeHints(assumes);
  for (const a of atomsWithFields) {
    lines.push(`  const _m_${a.name} = new Map(initial.atomFields.${a.name});`);
  }
  const mapOverrides = atomsWithFields.map(a => `${a.name}: _m_${a.name}`).join(', ');
  lines.push(`  const _draft: ${stateTypeName} = { ...initial, atomFields: { ...initial.atomFields, ${mapOverrides} } };`);
  lines.push('  const _slots: { readonly len: number; readonly instIdx: number; readonly apply: (idx: number) => void }[] = [];');

  for (const a of atomsWithFields) {
    const candLines: string[] = [];
    const fieldEntries = [...a.sem.fields.entries()];
    for (const [fn, ft] of fieldEntries) {
      const candExpr = compileAtomFieldCandidates(ft, baseCtx, hintInts, hintStrings, 'initial');
      candLines.push(`  const _c_${a.name}_${fn}: readonly (${resolveTypeNameTS(ft, baseCtx)})[] = ${candExpr};`);
    }
    lines.push(...candLines);
    lines.push(`  for (let _i = 0; _i < initial.atoms.${a.name}.length; _i++) {`);
    lines.push(`    const _h = initial.atoms.${a.name}[_i]!;`);
    for (const [fn] of fieldEntries) {
      lines.push(`    if (_c_${a.name}_${fn}.length > 1) {`);
      lines.push(`      _slots.push({`);
      lines.push(`        len: _c_${a.name}_${fn}.length,`);
      lines.push(`        instIdx: _i,`);
      lines.push(`        apply: (_idx: number) => {`);
      lines.push(`          const _prev = _m_${a.name}.get(_h)!;`);
      lines.push(`          _m_${a.name}.set(_h, { ..._prev, ${fn}: _c_${a.name}_${fn}[_idx]! });`);
      lines.push(`        },`);
      lines.push(`      });`);
      lines.push(`    }`);
    }
    lines.push('  }');
  }

  lines.push("  if (_slots.length === 0) throw new Error('Cannot satisfy area assume clauses in createInitialState');");
  lines.push('  let _evals = 0;');
  lines.push('  const _MAX_EVALS = 512;');
  lines.push('  for (const _sl of _slots) _sl.apply(_sl.instIdx % _sl.len);');
  lines.push('  _evals++;');
  lines.push(`  if (${checkFnName}(_draft)) return _draft;`);
  lines.push('  let _product = 1;');
  lines.push('  for (const _sl of _slots) _product = Math.min(1024, _product * _sl.len);');
  lines.push('  const _dfsBudget = _product <= 384 ? _MAX_EVALS : 384;');
  lines.push('  const _maxPerSlot = _product <= 384 ? 16 : 4;');
  lines.push('  const _dfs = (_depth: number): boolean => {');
  lines.push('    if (_evals >= _dfsBudget) return false;');
  lines.push('    if (_depth === _slots.length) {');
  lines.push('      _evals++;');
  lines.push(`      return ${checkFnName}(_draft);`);
  lines.push('    }');
  lines.push('    const _sl = _slots[_depth]!;');
  lines.push('    const _lim = Math.min(_sl.len, _maxPerSlot);');
  lines.push('    for (let _k = 0; _k < _lim; _k++) {');
  lines.push('      _sl.apply(_k);');
  lines.push('      if (_dfs(_depth + 1)) return true;');
  lines.push('      if (_evals >= _dfsBudget) return false;');
  lines.push('    }');
  lines.push('    return false;');
  lines.push('  };');
  lines.push('  if (_dfs(0)) return _draft;');
  lines.push('  let _seed = 42;');
  lines.push('  while (_evals < _MAX_EVALS) {');
  lines.push('    _evals++;');
  lines.push('    for (const _sl of _slots) {');
  lines.push('      _seed = (Math.imul(_seed, 1664525) + 1013904223) >>> 0;');
  lines.push('      _sl.apply(_seed % _sl.len);');
  lines.push('    }');
  lines.push(`    if (${checkFnName}(_draft)) return _draft;`);
  lines.push('  }');
  lines.push("  throw new Error('Cannot satisfy area assume clauses in createInitialState');");
  lines.push('}');
  lines.push('');
}
