/**
 * TypeScript workflow expression, pattern-match, comprehension, and combinator emitter.
 *
 * Aligns with TS `app` representations:
 * - `Set<T>` as sorted deduplicated arrays (`readonly T[]`)
 * - `Map<K, V>` as `ReadonlyMap<K, V>` (`new Map(...)`)
 * - Unions as `{ readonly tag: ... }` discriminated objects
 * - `Decimal` via exact lowered mantissa/scale formatting
 */

import {
  toCamelFunctionName,
  unwrapType,
  type IrExpr,
  type IrPat,
  type SemType,
} from '../../../core/emitter-sdk.ts';

import {
  resolveWfEnumLit,
  resolveWfEnumMemberArray,
  resolveWfFieldIdent,
  resolveWfUnionShape,
  resolveWfVariantFieldIdent,
  wfIsNoneCheck,
  wfIsSomeCheck,
  wfNoneLit,
  type WfCodecEnv,
} from './workflow-expr-helpers.ts';
export { emitTsWfDecimalHelpers, emitTsWfSetHelpers } from './workflow-expr-helpers.ts';

type IrCombinatorExpr = Extract<IrExpr, { kind: 'combinator' }>;

function formatDecimalLit(mantissa: bigint, scale: number): string {
  if (scale <= 0) return mantissa.toString();
  const neg = mantissa < 0n;
  const digits = (neg ? -mantissa : mantissa).toString();
  const body =
    digits.length <= scale
      ? `0.${'0'.repeat(scale - digits.length)}${digits}`
      : `${digits.slice(0, digits.length - scale)}.${digits.slice(digits.length - scale)}`;
  return neg ? `-${body}` : body;
}

export const TS_WF_RESERVED = new Set([
  'break', 'case', 'catch', 'class', 'const', 'continue', 'debugger', 'default', 'delete', 'do', 'else', 'enum',
  'export', 'extends', 'false', 'finally', 'for', 'function', 'if', 'import', 'in', 'instanceof', 'let', 'new',
  'null', 'return', 'super', 'switch', 'this', 'throw', 'true', 'try', 'typeof', 'var', 'void', 'while', 'with',
  'yield', 'await', 'async', 'implements', 'interface', 'package', 'private', 'protected', 'public', 'static',
]);

export function safeTsWfIdent(name: string): string {
  const clean = name.replace(/[^A-Za-z0-9_$]/g, '_');
  const prefixed = /^[0-9]/.test(clean) ? `_${clean}` : clean || '_v';
  return TS_WF_RESERVED.has(prefixed) ? `${prefixed}_` : prefixed;
}

export interface TsWfHelperFlags {
  needsDeepEq: boolean;
  needsDecimalHelpers: boolean;
  readonly usedSetHelpers: Set<string>;
}

export interface TsWfRuleCallTarget {
  readonly ident: string;
  readonly needsState: boolean;
}

export interface TsWfExprEnv extends WfCodecEnv {
  readonly vars: ReadonlyMap<string, string>;
  readonly intMode: 'bigint' | 'number';
  readonly decimalMode: 'string' | 'number';
  readonly unionTagKey?: 'tag' | 'kind';
  readonly tsType: (t: SemType) => string;
  readonly helpers: TsWfHelperFlags;
  readonly tmpCounter: { value: number };
  readonly stateFields?: ReadonlyMap<string, string>;
  readonly ruleCalls?: ReadonlyMap<string, TsWfRuleCallTarget>;
  readonly defaultArea?: string;
}

const isDec = (t: SemType): boolean => unwrapType(t).kind === 'decimal';
function markDec(env: TsWfExprEnv): void {
  env.helpers.needsDecimalHelpers = true;
}

function nextTmp(env: TsWfExprEnv, prefix: string): string {
  env.tmpCounter.value += 1;
  return `${prefix}_${env.tmpCounter.value}`;
}

export function isTsCompositeType(t: SemType): boolean {
  const u = unwrapType(t);
  return (
    u.kind === 'record' ||
    u.kind === 'union' ||
    u.kind === 'list' ||
    u.kind === 'set' ||
    u.kind === 'map' ||
    u.kind === 'tuple' ||
    u.kind === 'result' ||
    u.kind === 'bytes'
  );
}

function markEq(env: TsWfExprEnv): string {
  env.helpers.needsDeepEq = true;
  return '_canonEq';
}

function markSet(env: TsWfExprEnv, fn: string): string {
  env.helpers.needsDeepEq = true;
  env.helpers.usedSetHelpers.add(fn);
  if (fn === '_wfSetSort' || fn === '_wfSetUnion') env.helpers.usedSetHelpers.add('_wfCmp');
  if (fn === '_wfSetUnion') env.helpers.usedSetHelpers.add('_wfSetSort');
  if (fn === '_wfSetInter' || fn === '_wfSetDiff') env.helpers.usedSetHelpers.add('_wfSetHas');
  return fn;
}

export function emitTsPatCheck(pat: IrPat, target: string, env: TsWfExprEnv): {
  readonly cond: string;
  readonly bindings: readonly { readonly raw: string; readonly name: string; readonly expr: string; readonly type: SemType }[];
} {
  switch (pat.kind) {
    case 'wildcard':
      return { cond: 'true', bindings: [] };
    case 'bool':
      return { cond: `(${target} === ${pat.value ? 'true' : 'false'})`, bindings: [] };
    case 'none':
      return { cond: wfIsNoneCheck(target, env.optionMode), bindings: [] };
    case 'paren':
      return emitTsPatCheck(pat.inner, target, env);
    case 'binder':
      return { cond: 'true', bindings: [{ raw: pat.name, name: safeTsWfIdent(pat.name), expr: target, type: pat.type }] };
    case 'some': {
      const inner = emitTsPatCheck(pat.inner, target, env);
      return { cond: `(${wfIsSomeCheck(target, env.optionMode)} && (${inner.cond}))`, bindings: inner.bindings };
    }
    case 'ok': {
      const inner = emitTsPatCheck(pat.inner, `(${target}).value`, env);
      return { cond: `((${target}).ok === true && (${inner.cond}))`, bindings: inner.bindings };
    }
    case 'err': {
      const inner = emitTsPatCheck(pat.inner, `(${target}).value`, env);
      return { cond: `((${target}).ok === false && (${inner.cond}))`, bindings: inner.bindings };
    }
    case 'in_subset': {
      const sub = unwrapType(pat.subset);
      if (sub.kind === 'subset' || sub.kind === 'enum' || sub.kind === 'lattice') {
        return { cond: `${resolveWfEnumMemberArray(sub, env)}.includes(${target})`, bindings: [] };
      }
      return { cond: 'true', bindings: [] };
    }
    case 'set': {
      const eq = markEq(env);
      const wantItems = pat.items.map(m => resolveWfEnumLit(pat.elemType, m, env)).sort();
      return { cond: `${eq}(${target}, [${wantItems.join(', ')}])`, bindings: [] };
    }
    case 'tuple': {
      const conds: string[] = [];
      const bindings: { raw: string; name: string; expr: string; type: SemType }[] = [];
      for (let i = 0; i < pat.elements.length; i++) {
        const sub = emitTsPatCheck(pat.elements[i]!, `(${target})[${i}]`, env);
        conds.push(sub.cond);
        bindings.push(...sub.bindings);
      }
      return { cond: conds.length > 0 ? `(${conds.join(' && ')})` : 'true', bindings };
    }
    case 'record': {
      const conds: string[] = [];
      const bindings: { raw: string; name: string; expr: string; type: SemType }[] = [];
      for (const fp of pat.fieldPats) {
        const wireField = resolveWfFieldIdent(fp.name, pat.type, env, safeTsWfIdent);
        const sub = emitTsPatCheck(fp.pattern, `(${target}).${wireField}`, env);
        conds.push(sub.cond);
        bindings.push(...sub.bindings);
      }
      return { cond: conds.length > 0 ? `(${conds.join(' && ')})` : 'true', bindings };
    }
    case 'variant': {
      if (pat.targetKind === 'enum') {
        return { cond: `(${target} === ${resolveWfEnumLit(pat.type, pat.variantName, env)})`, bindings: [] };
      }
      const shape = resolveWfUnionShape(pat.type, pat.variantName, env.unionTagKey, env, safeTsWfIdent);
      const conds: string[] = [`(${target}).${shape.tagProp} === ${shape.wireTagLit}`];
      const bindings: { raw: string; name: string; expr: string; type: SemType }[] = [];
      const patU = unwrapType(pat.type);
      const namedF = patU.kind === 'union' ? patU.namedVariants?.get(pat.variantName) : undefined;
      if (namedF !== undefined && namedF.length > 0) {
        for (let i = 0; i < Math.min(pat.args.length, namedF.length); i++) {
          const wfField = resolveWfVariantFieldIdent(pat.variantName, namedF[i]!.name, patU, env, safeTsWfIdent);
          const sub = emitTsPatCheck(pat.args[i]!, `(${target}).${wfField}`, env);
          conds.push(sub.cond);
          bindings.push(...sub.bindings);
        }
      } else if (shape.isModular) {
        for (let i = 0; i < pat.args.length; i++) {
          const sub = emitTsPatCheck(pat.args[i]!, `(${target}).${shape.contentKey}[${i}]`, env);
          conds.push(sub.cond);
          bindings.push(...sub.bindings);
        }
      } else if (pat.args.length === 1) {
        const sub = emitTsPatCheck(pat.args[0]!, `(${target}).value`, env);
        conds.push(sub.cond);
        bindings.push(...sub.bindings);
      } else if (pat.args.length > 1) {
        for (let i = 0; i < pat.args.length; i++) {
          const sub = emitTsPatCheck(pat.args[i]!, `(${target}).values[${i}]`, env);
          conds.push(sub.cond);
          bindings.push(...sub.bindings);
        }
      }
      return { cond: `(${conds.join(' && ')})`, bindings };
    }
    case 'any_of': {
      const parts = pat.items.map(it => emitTsPatCheck(it, target, env));
      return {
        cond: `(${parts.map(p => p.cond).join(' || ')})`,
        bindings: parts[0]?.bindings ?? [],
      };
    }
  }
}

function emitTsMatch(expr: Extract<IrExpr, { kind: 'match' }>, env: TsWfExprEnv): string {
  const scrutVar = nextTmp(env, '_m');
  const scrutCode = emitTsWfExpr(expr.scrutinee, env);
  const resType = env.tsType(expr.type);
  const lines: string[] = [`const ${scrutVar} = ${scrutCode};`];
  for (const arm of expr.arms) {
    const { cond, bindings } = emitTsPatCheck(arm.pattern, scrutVar, env);
    const subVars = new Map(env.vars);
    const bindDecls: string[] = [];
    for (const b of bindings) {
      subVars.set(b.raw, b.name);
      bindDecls.push(`const ${b.name}: ${env.tsType(b.type)} = ${b.expr};`);
    }
    const bodyCode = emitTsWfExpr(arm.expr, { ...env, vars: subVars });
    lines.push(`if (${cond}) { ${bindDecls.join(' ')} return ${bodyCode}; }`);
  }
  lines.push(`throw new Error("Non-exhaustive match in workflow");`);
  return `(((): ${resType} => { ${lines.join(' ')} })())`;
}

function emitTsCombinator(expr: IrCombinatorExpr, env: TsWfExprEnv): string {
  const xs = emitTsWfExpr(expr.list, env);
  const itemVar = safeTsWfIdent(expr.itemParam);
  if (expr.combinator === 'list_fold') {
    const init = emitTsWfExpr(expr.init!, env);
    const accVar = safeTsWfIdent(expr.accParam ?? '_acc');
    const subVars = new Map(env.vars);
    subVars.set(expr.accParam ?? '_acc', accVar);
    subVars.set(expr.itemParam, itemVar);
    const body = emitTsWfExpr(expr.body, { ...env, vars: subVars });
    return `(${xs}).reduce((${accVar}, ${itemVar}) => (${body}), ${init})`;
  }
  const subVars = new Map(env.vars);
  subVars.set(expr.itemParam, itemVar);
  const subEnv = { ...env, vars: subVars };
  const body = emitTsWfExpr(expr.body, subEnv);
  switch (expr.combinator) {
    case 'list_map': return `(${xs}).map((${itemVar}) => (${body}))`;
    case 'list_filter': return `(${xs}).filter((${itemVar}) => (${body}))`;
    case 'list_flat_map': return `(${xs}).flatMap((${itemVar}) => (${body}))`;
    case 'list_any': return `(${xs}).some((${itemVar}) => (${body}))`;
    case 'list_all': return `(${xs}).every((${itemVar}) => (${body}))`;
    case 'list_count': return `(${xs}).filter((${itemVar}) => (${body})).length`;
    case 'list_find': return `((${xs}).find((${itemVar}) => (${body})) ?? ${wfNoneLit(env.optionMode)})`;
    case 'list_partition': {
      const tVar = nextTmp(env, '_t');
      const fVar = nextTmp(env, '_f');
      const elTy = env.tsType(expr.elemType);
      return `(() => { const ${tVar}: (${elTy})[] = []; const ${fVar}: (${elTy})[] = []; for (const ${itemVar} of ${xs}) { if (${body}) ${tVar}.push(${itemVar}); else ${fVar}.push(${itemVar}); } return [${tVar}, ${fVar}] as const; })()`;
    }
    case 'list_dedup_by': {
      const eq = markEq(env);
      const outVar = nextTmp(env, '_dd');
      const seenVar = nextTmp(env, '_sn');
      const elTy = env.tsType(expr.elemType);
      const kVar = nextTmp(env, '_k');
      return `(() => { const ${outVar}: (${elTy})[] = []; const ${seenVar}: unknown[] = []; for (const ${itemVar} of ${xs}) { const ${kVar} = ${body}; if (!${seenVar}.some(_x => ${eq}(_x, ${kVar}))) { ${seenVar}.push(${kVar}); ${outVar}.push(${itemVar}); } } return ${outVar}; })()`;
    }
    case 'list_group_by': {
      const outVar = nextTmp(env, '_gb');
      const kVar = nextTmp(env, '_gk');
      const arrVar = nextTmp(env, '_ga');
      const elTy = env.tsType(expr.elemType);
      const kTy = env.tsType(expr.keyType ?? expr.body.type);
      return `(() => { const ${outVar} = new Map<${kTy}, (${elTy})[]>(); for (const ${itemVar} of ${xs}) { const ${kVar} = ${body}; const ${arrVar} = ${outVar}.get(${kVar}); if (${arrVar}) ${arrVar}.push(${itemVar}); else ${outVar}.set(${kVar}, [${itemVar}]); } return ${outVar}; })()`;
    }
    case 'list_min_by':
    case 'list_max_by': {
      const op = expr.combinator === 'list_min_by' ? '<' : '>';
      const decKey = isDec(expr.keyType ?? expr.body.type);
      if (decKey) markDec(env);
      const cmpExpr = (a: string, b: string): string => (decKey ? `(_decCmp(${a}, ${b}) ${op} 0)` : `(${a} ${op} ${b})`);
      const arrVar = nextTmp(env, '_arr');
      const bestVar = nextTmp(env, '_b');
      const bkVar = nextTmp(env, '_bk');
      const ckVar = nextTmp(env, '_ck');
      return `(() => { const ${arrVar} = ${xs}; if (${arrVar}.length === 0) return ${wfNoneLit(env.optionMode)}; let ${bestVar} = ${arrVar}[0]!; let ${bkVar} = ((${itemVar}) => (${body}))(${bestVar}); for (let _i = 1; _i < ${arrVar}.length; _i++) { const _c = ${arrVar}[_i]!; const ${ckVar} = ((${itemVar}) => (${body}))(_c); if ${cmpExpr(ckVar, bkVar)} { ${bestVar} = _c; ${bkVar} = ${ckVar}; } } return ${bestVar}; })()`;
    }
    case 'list_sort_by': {
      const sortKeys = expr.sortKeys ?? [{ direction: 'asc' as const, expr: expr.body, keyType: expr.keyType ?? expr.body.type, span: expr.span }];
      const hasNonDec = sortKeys.some(sk => !isDec(sk.keyType));
      const cmp = hasNonDec ? markSet(env, '_wfCmp') : '';
      const checks = sortKeys.map(sk => {
        const dir = sk.direction === 'desc' ? -1 : 1;
        const ke = emitTsWfExpr(sk.expr, subEnv);
        const fn = isDec(sk.keyType) ? (markDec(env), '_decCmp') : cmp;
        return `{ const _d = ${fn}(((${itemVar}) => (${ke}))(_a), ((${itemVar}) => (${ke}))(_b)); if (_d !== 0) return _d * ${dir}; }`;
      });
      return `[...(${xs})].sort((_a, _b) => { ${checks.join(' ')} return 0; })`;
    }
  }
}

function emitTsWfBuiltin(name: string, args: readonly IrExpr[], env: TsWfExprEnv): string {
  const a = args.map(x => emitTsWfExpr(x, env));
  const arg0U = args[0] ? unwrapType(args[0].type) : undefined;
  switch (name) {
    case 'is_ok': return `(${a[0]}).ok === true`;
    case 'is_err': return `(${a[0]}).ok === false`;
    case 'unwrap': return `(${a[0]}).value`;
    case 'unwrap_or': return `(${a[0]} ?? ${a[1]})`;
    case 'is_some': return wfIsSomeCheck(a[0]!, env.optionMode);
    case 'is_none': return wfIsNoneCheck(a[0]!, env.optionMode);
    case 'ok': return `{ ok: true as const, value: ${a[0]} }`;
    case 'err': return `{ ok: false as const, value: ${a[0]} }`;
    case 'some': return `(${a[0]})`;
    case 'none': return wfNoneLit(env.optionMode);
    case 'len':
    case 'size':
      return arg0U?.kind === 'map' ? `(${a[0]}).size` : `(${a[0]}).length`;
    case 'is_empty':
      return arg0U?.kind === 'map' ? `(${a[0]}).size === 0` : `(${a[0]}).length === 0`;
    case 'contains':
    case 'has': {
      if (arg0U?.kind === 'map') return `(${a[0]}).has(${a[1]})`;
      if (arg0U?.kind === 'set') return `${markSet(env, '_wfSetHas')}(${a[0]}, ${a[1]})`;
      return `(${a[0]}).includes(${a[1]})`;
    }
    case 'get': return `(${a[0]}).get(${a[1]}) ?? ${wfNoneLit(env.optionMode)}`;
    case 'keys': return `${markSet(env, '_wfSetSort')}([...(${a[0]}).keys()])`;
    case 'values': return `${markSet(env, '_wfSetSort')}([...(${a[0]}).values()])`;
    case 'entries': return `[...(${a[0]}).entries()]`;
    case 'to_set': return `${markSet(env, '_wfSetSort')}(${a[0]})`;
    case 'to_list': return `[...(${a[0]})]`;
    case 'first': return `(${a[0]}).length > 0 ? (${a[0]})[0]! : ${wfNoneLit(env.optionMode)}`;
    case 'last': return `(${a[0]}).length > 0 ? (${a[0]})[(${a[0]}).length - 1]! : ${wfNoneLit(env.optionMode)}`;
    case 'starts_with': return `(${a[0]}).startsWith(${a[1]})`;
    case 'ends_with': return `(${a[0]}).endsWith(${a[1]})`;
    case 'lower_ascii': return `(${a[0]}).replace(/[A-Z]/g, _c => _c.toLowerCase())`;
    case 'upper_ascii': return `(${a[0]}).replace(/[a-z]/g, _c => _c.toUpperCase())`;
    case 'trim': return `(${a[0]}).trim()`;
    case 'concat_str': return `(${a.map(x => `String(${x})`).join(' + ')})`;
    case 'min':
      if (arg0U?.kind === 'decimal') { markDec(env); return `(_decCmp(String(${a[0]}), String(${a[1]})) <= 0 ? ${a[0]} : ${a[1]})`; }
      return `(${a[0]} < ${a[1]} ? ${a[0]} : ${a[1]})`;
    case 'max':
      if (arg0U?.kind === 'decimal') { markDec(env); return `(_decCmp(String(${a[0]}), String(${a[1]})) >= 0 ? ${a[0]} : ${a[1]})`; }
      return `(${a[0]} > ${a[1]} ? ${a[0]} : ${a[1]})`;
    case 'abs':
      if (arg0U?.kind === 'decimal') {
        markDec(env);
        return env.decimalMode === 'number'
          ? `(_decCmp(String(${a[0]}), "0") < 0 ? Number(_decNeg(String(${a[0]}))) : ${a[0]})`
          : `(_decCmp(${a[0]}, "0") < 0 ? _decNeg(${a[0]}) : ${a[0]})`;
      }
      return `(${a[0]} < ${env.intMode === 'bigint' ? '0n' : '0'} ? -(${a[0]}) : (${a[0]}))`;
    case 'not': return `!(${a[0]})`;
    default: return `${safeTsWfIdent(toCamelFunctionName(name))}(${a.join(', ')})`;
  }
}

/** Emits a TypeScript expression for an `IrExpr` inside a workflow body or contract. */
export function emitTsWfExpr(expr: IrExpr, env: TsWfExprEnv): string {
  switch (expr.kind) {
    case 'unit': return 'undefined';
    case 'bool': return expr.value ? 'true' : 'false';
    case 'int': return env.intMode === 'bigint' ? `${expr.value}n` : `${Number(expr.value)}`;
    case 'decimal': {
      const formatted = formatDecimalLit(expr.mantissa, expr.scale);
      return env.decimalMode === 'number' ? `${Number(formatted)}` : JSON.stringify(formatted);
    }
    case 'string': return JSON.stringify(expr.value);
    case 'none': return wfNoneLit(env.optionMode);
    case 'local': return env.vars.get(expr.name) ?? safeTsWfIdent(expr.name);
    case 'self': return env.vars.get('self') ?? 'self';
    case 'state_field': {
      const k = `${expr.area}::${expr.field}`;
      const mapped = env.stateFields?.get(k);
      if (mapped !== undefined) return mapped;
      throw new Error(`Unresolved state_field "${k}" in workflow expression codegen.`);
    }
    case 'paren': return `(${emitTsWfExpr(expr.inner, env)})`;
    case 'labeled': return emitTsWfExpr(expr.expr, env);
    case 'field': return `${emitTsWfExpr(expr.target, env)}.${resolveWfFieldIdent(expr.field, expr.target.type, env, safeTsWfIdent)}`;
    case 'tuple_proj': return `${emitTsWfExpr(expr.target, env)}[${expr.index}]`;
    case 'record_lit': {
      const fields = expr.fields.map(f => `${resolveWfFieldIdent(f.name, expr.type, env, safeTsWfIdent)}: ${emitTsWfExpr(f.value, env)}`);
      return `{ ${fields.join(', ')} }`;
    }
    case 'record_update': {
      const fields = expr.fields.map(f => `${resolveWfFieldIdent(f.name, expr.type, env, safeTsWfIdent)}: ${emitTsWfExpr(f.value, env)}`);
      return `{ ...${emitTsWfExpr(expr.target, env)}, ${fields.join(', ')} }`;
    }
    case 'list_lit': return `[${expr.elements.map(e => emitTsWfExpr(e, env)).join(', ')}]`;
    case 'set_lit': {
      if (expr.elements.length === 0) {
        const elT = expr.elemType.kind !== 'error' && expr.elemType.kind !== 'never' ? env.tsType(expr.elemType) : 'never';
        return `([] as readonly (${elT})[])`;
      }
      const sortFn = markSet(env, '_wfSetSort');
      return `${sortFn}([${expr.elements.map(e => emitTsWfExpr(e, env)).join(', ')}])`;
    }
    case 'map_of': {
      const kT = env.tsType(expr.keyType);
      const vT = env.tsType(expr.valType);
      if (expr.comp !== undefined) {
        const c = expr.comp;
        const itemVar = safeTsWfIdent(c.item);
        const subVars = new Map(env.vars);
        subVars.set(c.item, itemVar);
        const subEnv = { ...env, vars: subVars };
        const iter = emitTsWfExpr(c.iter, env);
        const k = emitTsWfExpr(c.key, subEnv);
        const v = emitTsWfExpr(c.value, subEnv);
        const mVar = nextTmp(env, '_mp');
        const guard = c.where !== undefined ? `if (${emitTsWfExpr(c.where, subEnv)}) ` : '';
        return `(() => { const ${mVar} = new Map<${kT}, ${vT}>(); for (const ${itemVar} of ${iter}) { ${guard}${mVar}.set(${k}, ${v}); } return ${mVar}; })()`;
      }
      if (expr.entries.length === 0) return `new Map<${kT}, ${vT}>()`;
      const pairs = expr.entries.map(e => `[${emitTsWfExpr(e.key, env)}, ${emitTsWfExpr(e.value, env)}] as const`).join(', ');
      return `new Map<${kT}, ${vT}>([${pairs}])`;
    }
    case 'list_comp': {
      const itemVar = safeTsWfIdent(expr.item);
      const subVars = new Map(env.vars);
      subVars.set(expr.item, itemVar);
      const subEnv = { ...env, vars: subVars };
      const iter = emitTsWfExpr(expr.iter, env);
      const body = emitTsWfExpr(expr.expr, subEnv);
      if (expr.where !== undefined) {
        const outVar = nextTmp(env, '_lc');
        const elT = env.tsType(expr.expr.type);
        return `(() => { const ${outVar}: (${elT})[] = []; for (const ${itemVar} of ${iter}) { if (${emitTsWfExpr(expr.where, subEnv)}) ${outVar}.push(${body}); } return ${outVar}; })()`;
      }
      return `(${iter}).map((${itemVar}) => (${body}))`;
    }
    case 'set_comp': {
      const itemVar = safeTsWfIdent(expr.item);
      const subVars = new Map(env.vars);
      subVars.set(expr.item, itemVar);
      const subEnv = { ...env, vars: subVars };
      const iter = emitTsWfExpr(expr.iter, env);
      const body = emitTsWfExpr(expr.expr, subEnv);
      const sortFn = markSet(env, '_wfSetSort');
      if (expr.where !== undefined) {
        const outVar = nextTmp(env, '_sc');
        const elT = env.tsType(expr.expr.type);
        return `${sortFn}((() => { const ${outVar}: (${elT})[] = []; for (const ${itemVar} of ${iter}) { if (${emitTsWfExpr(expr.where, subEnv)}) ${outVar}.push(${body}); } return ${outVar}; })())`;
      }
      return `${sortFn}((${iter}).map((${itemVar}) => (${body})))`;
    }
    case 'tuple_lit': return `[${expr.elements.map(e => emitTsWfExpr(e, env)).join(', ')}] as const`;
    case 'ctor_ref':
      return expr.ctorKind === 'union_nullary'
        ? `{ ${env.unionTagKey ?? 'tag'}: ${JSON.stringify(expr.memberOrVariant)} as const }`
        : resolveWfEnumLit(expr.type, expr.memberOrVariant, env);
    case 'unary':
      if (expr.op === 'not') return `!(${emitTsWfExpr(expr.operand, env)})`;
      if (isDec(expr.operand.type)) {
        markDec(env);
        const opnd = emitTsWfExpr(expr.operand, env);
        return env.decimalMode === 'number' ? `Number(_decNeg(String(${opnd})))` : `_decNeg(${opnd})`;
      }
      return `-(${emitTsWfExpr(expr.operand, env)})`;
    case 'binary': {
      const l = emitTsWfExpr(expr.left, env);
      const r = emitTsWfExpr(expr.right, env);
      if (isDec(expr.leftType) || isDec(expr.rightType)) {
        const dl = env.decimalMode === 'number' ? `String(${l})` : l;
        const dr = env.decimalMode === 'number' ? `String(${r})` : r;
        const wrap = (c: string): string => (env.decimalMode === 'number' ? `Number(${c})` : c);
        if (expr.op === '+' || expr.op === '-' || expr.op === '*' || expr.op === '==' || expr.op === '!=' || expr.op === '<' || expr.op === '<=' || expr.op === '>' || expr.op === '>=') {
          markDec(env);
          if (expr.op === '+') return wrap(`_decAdd(${dl}, ${dr})`);
          if (expr.op === '-') return wrap(`_decSub(${dl}, ${dr})`);
          if (expr.op === '*') return wrap(`_decMul(${dl}, ${dr})`);
          return `(_decCmp(${dl}, ${dr}) ${expr.op === '==' ? '===' : expr.op === '!=' ? '!==' : expr.op} 0)`;
        }
      }
      switch (expr.op) {
        case 'and': return `(${l} && ${r})`;
        case 'or': return `(${l} || ${r})`;
        case 'implies': return `(!(${l}) || (${r}))`;
        case '==':
          return isTsCompositeType(expr.leftType) || isTsCompositeType(expr.rightType) ? `${markEq(env)}(${l}, ${r})` : `(${l} === ${r})`;
        case '!=':
          return isTsCompositeType(expr.leftType) || isTsCompositeType(expr.rightType) ? `!${markEq(env)}(${l}, ${r})` : `(${l} !== ${r})`;
        case 'div':
          return env.intMode === 'bigint' ? `(${l} / ${r})` : `Math.trunc(${l} / ${r})`;
        case 'mod':
          return `(${l} % ${r})`;
        case 'in': {
          const ru = unwrapType(expr.rightType);
          if (ru.kind === 'subset' || ru.kind === 'enum' || ru.kind === 'lattice') {
            return `${resolveWfEnumMemberArray(ru, env)}.includes(${l})`;
          }
          if (expr.right.kind === 'type_ref') {
            const tu = unwrapType(expr.right.type);
            if (tu.kind === 'subset' || tu.kind === 'enum' || tu.kind === 'lattice') {
              return `${resolveWfEnumMemberArray(tu, env)}.includes(${l})`;
            }
            throw new Error(`Cannot emit membership check against type "${expr.right.name}" in workflow codegen.`);
          }
          if (ru.kind === 'map') return `(${r}).has(${l})`;
          if (ru.kind === 'set') return `${markSet(env, '_wfSetHas')}(${r}, ${l})`;
          return `(${r}).includes(${l})`;
        }
        case 'not in': {
          const ru = unwrapType(expr.rightType);
          if (ru.kind === 'subset' || ru.kind === 'enum' || ru.kind === 'lattice') {
            return `!${resolveWfEnumMemberArray(ru, env)}.includes(${l})`;
          }
          if (expr.right.kind === 'type_ref') {
            const tu = unwrapType(expr.right.type);
            if (tu.kind === 'subset' || tu.kind === 'enum' || tu.kind === 'lattice') {
              return `!${resolveWfEnumMemberArray(tu, env)}.includes(${l})`;
            }
            throw new Error(`Cannot emit membership check against type "${expr.right.name}" in workflow codegen.`);
          }
          if (ru.kind === 'map') return `!(${r}).has(${l})`;
          if (ru.kind === 'set') return `!${markSet(env, '_wfSetHas')}(${r}, ${l})`;
          return `!(${r}).includes(${l})`;
        }
        case 'union': return `${markSet(env, '_wfSetUnion')}(${l}, ${r})`;
        case 'inter': return `${markSet(env, '_wfSetInter')}(${l}, ${r})`;
        case 'diff': return `${markSet(env, '_wfSetDiff')}(${l}, ${r})`;
        default: return `(${l} ${expr.op} ${r})`;
      }
    }
    case 'if':
      return `(${emitTsWfExpr(expr.cond, env)} ? ${emitTsWfExpr(expr.thenExpr, env)} : ${emitTsWfExpr(expr.elseExpr, env)})`;
    case 'let': {
      const vName = safeTsWfIdent(expr.name);
      const subVars = new Map(env.vars);
      subVars.set(expr.name, vName);
      return `((${vName}: ${env.tsType(expr.value.type)}) => (${emitTsWfExpr(expr.body, { ...env, vars: subVars })}))(${emitTsWfExpr(expr.value, env)})`;
    }
    case 'quantified': {
      const itemVar = safeTsWfIdent(expr.item);
      const subVars = new Map(env.vars);
      subVars.set(expr.item, itemVar);
      const m = expr.quantifier === 'all' ? 'every' : 'some';
      return `Array.from(${emitTsWfExpr(expr.iter, env)}).${m}((${itemVar}) => ${emitTsWfExpr(expr.body, { ...env, vars: subVars })})`;
    }
    case 'match': return emitTsMatch(expr, env);
    case 'combinator': return emitTsCombinator(expr, env);
    case 'builtin': return emitTsWfBuiltin(expr.name, expr.args, env);
    case 'call': {
      const t = expr.target;
      if (t.kind === 'builtin') return emitTsWfBuiltin(t.name, expr.args, env);
      if (t.kind === 'union_variant') {
        const args = expr.args.map(a => emitTsWfExpr(a, env));
        const resU = unwrapType(expr.type);
        const shape = resolveWfUnionShape(resU, t.name, env.unionTagKey, env, safeTsWfIdent);
        const namedF = resU.kind === 'union' ? resU.namedVariants?.get(t.name) : undefined;
        if (namedF !== undefined && namedF.length > 0) {
          const props = namedF.map(
            (f, i) => `${resolveWfVariantFieldIdent(t.name, f.name, resU, env, safeTsWfIdent)}: ${args[i] ?? wfNoneLit(env.optionMode)}`,
          );
          return `{ ${shape.tagProp}: ${shape.wireTagLit} as const, ${props.join(', ')} }`;
        }
        if (args.length === 0) return `{ ${shape.tagProp}: ${shape.wireTagLit} as const }`;
        if (shape.isModular) {
          return `{ ${shape.tagProp}: ${shape.wireTagLit} as const, ${shape.contentKey}: [${args.join(', ')}] as const }`;
        }
        if (args.length === 1) return `{ ${shape.tagProp}: ${shape.wireTagLit} as const, value: ${args[0]} }`;
        return `{ ${shape.tagProp}: ${shape.wireTagLit} as const, values: [${args.join(', ')}] as const }`;
      }
      const ruleArea = t.area ?? env.defaultArea ?? '';
      const mappedRule = env.ruleCalls?.get(`${ruleArea}::${t.name}`) ?? env.ruleCalls?.get(t.name);
      const argList = expr.args.map(a => emitTsWfExpr(a, env));
      if (mappedRule !== undefined) {
        if (mappedRule.needsState) argList.push('_wf_deps.state');
        return `${mappedRule.ident}(${argList.join(', ')})`;
      }
      return `${safeTsWfIdent(toCamelFunctionName(t.name))}(${argList.join(', ')})`;
    }
    case 'type_ref': return safeTsWfIdent(expr.name);
    case 'unresolved': return expr.segments.map(safeTsWfIdent).join('.');
    default:
      throw new Error(`Unsupported workflow expression kind "${expr.kind}" in TypeScript/JavaScript workflow codegen.`);
  }
}
