/**
 * Python 3.12+ workflow type formatter, named-type collector/emitter, expression,
 * match, comprehension, and `list_*` combinator emitter.
 */

import {
  codecForType,
  formatDecimal,
  resolveWireMemberName,
  snakeToPascal,
  toSnakeCase,
  unwrapType,
  type AppCodecMeta,
  type CodecOptions,
  type CollectedNamedTypes,
  type IrCombinatorExpr,
  type IrExpr,
  type IrPat,
  type SemType,
} from '../../../core/emitter-sdk.ts';

const PY_RESERVED = new Set([
  'False', 'None', 'True', 'and', 'as', 'assert', 'async', 'await', 'break', 'class', 'continue', 'def', 'del',
  'elif', 'else', 'except', 'finally', 'for', 'from', 'global', 'if', 'import', 'in', 'is', 'lambda', 'nonlocal',
  'not', 'or', 'pass', 'raise', 'return', 'try', 'while', 'with', 'yield',
]);

export function safePyWfIdent(name: string): string {
  const clean = name.replace(/[^A-Za-z0-9_]/g, '_');
  const prefixed = /^[0-9]/.test(clean) ? `_${clean}` : clean || '_v';
  return PY_RESERVED.has(prefixed) ? `${prefixed}_` : prefixed;
}

export interface PyWfHelperFlags {
  needsDecimalHelpers: boolean;
  needsSetSort?: boolean;
}

export interface PyWfRuleCallTarget {
  readonly ident: string;
  readonly needsState: boolean;
}

export interface PyWfExprEnv {
  readonly vars: ReadonlyMap<string, string>;
  readonly helpers: PyWfHelperFlags;
  readonly stateFields: ReadonlyMap<string, string>;
  readonly stateRoot: string;
  readonly ruleCalls: ReadonlyMap<string, PyWfRuleCallTarget>;
  readonly defaultArea: string;
  readonly activeRecScc?: ReadonlySet<string>;
  readonly areaMeta?: AppCodecMeta;
  readonly codec?: CodecOptions;
}

export function resolvePyWfEnumLit(type: SemType, member: string, env?: Pick<PyWfExprEnv, 'areaMeta' | 'codec'>): string {
  const u = unwrapType(type);
  if (u.kind === 'enum' || u.kind === 'lattice' || u.kind === 'subset') {
    if (u.intValues !== undefined && u.intValues.has(member)) return String(u.intValues.get(member)!);
    if (env?.areaMeta !== undefined) return JSON.stringify(resolveWireMemberName(member, codecForType(u, env.areaMeta, env.codec)));
    if (env?.codec !== undefined) return JSON.stringify(resolveWireMemberName(member, env.codec));
  }
  return JSON.stringify(member);
}

function asPyWfEnv(envOrVars: PyWfExprEnv | ReadonlyMap<string, string>): PyWfExprEnv {
  if (envOrVars instanceof Map) {
    return {
      vars: envOrVars,
      helpers: { needsDecimalHelpers: false },
      stateFields: new Map(),
      stateRoot: '_wf_deps.state',
      ruleCalls: new Map(),
      defaultArea: '',
    };
  }
  return envOrVars as PyWfExprEnv;
}

function withVars(env: PyWfExprEnv, vars: ReadonlyMap<string, string>): PyWfExprEnv {
  return { ...env, vars };
}

function isDecimalType(t: SemType): boolean {
  return unwrapType(t).kind === 'decimal';
}

export function emitPyWfDecimalHelpers(): string[] {
  return [
    'def _wf_to_dec(v: Any) -> Decimal:',
    '    if isinstance(v, Decimal): return v',
    '    if isinstance(v, str): return Decimal(v)',
    '    if isinstance(v, int) and not isinstance(v, bool): return Decimal(v)',
    '    if isinstance(v, dict) and "mantissa" in v and "scale" in v: return Decimal(int(v["mantissa"])).scaleb(-int(v["scale"]))',
    '    raise TypeError(f"Expected Decimal value, got {type(v).__name__}")',
    'def _wf_dec_fmt(d: Decimal) -> str: return format(abs(d) if d == 0 else d, "f")',
    'def _wf_dec_add(a: Any, b: Any) -> str:',
    '    with _dec_localcontext() as _ctx: _ctx.prec = 76; return _wf_dec_fmt(_wf_to_dec(a) + _wf_to_dec(b))',
    'def _wf_dec_sub(a: Any, b: Any) -> str:',
    '    with _dec_localcontext() as _ctx: _ctx.prec = 76; return _wf_dec_fmt(_wf_to_dec(a) - _wf_to_dec(b))',
    'def _wf_dec_mul(a: Any, b: Any) -> str:',
    '    with _dec_localcontext() as _ctx: _ctx.prec = 76; return _wf_dec_fmt(_wf_to_dec(a) * _wf_to_dec(b))',
    'def _wf_dec_neg(a: Any) -> str: return _wf_dec_fmt(-_wf_to_dec(a))',
    'def _wf_dec_abs(a: Any) -> str: return _wf_dec_fmt(abs(_wf_to_dec(a)))',
    'def _wf_dec_min(a: Any, b: Any) -> str:',
    '    da, db = _wf_to_dec(a), _wf_to_dec(b); return _wf_dec_fmt(da if da <= db else db)',
    'def _wf_dec_max(a: Any, b: Any) -> str:',
    '    da, db = _wf_to_dec(a), _wf_to_dec(b); return _wf_dec_fmt(da if da >= db else db)',
    'def _wf_dec_cmp(op: str, a: Any, b: Any) -> bool:',
    '    da, db = _wf_to_dec(a), _wf_to_dec(b)',
    '    if op == "==": return da == db',
    '    if op == "!=": return da != db',
    '    if op == "<": return da < db',
    '    if op == "<=": return da <= db',
    '    if op == ">": return da > db',
    '    if op == ">=": return da >= db',
    '    raise ValueError(f"Unsupported decimal comparison: {op}")',
    '',
  ];
}

export function pyWfType(t: SemType): string {
  if (t.kind === 'refined_alias') return safePyWfIdent(t.name);
  const u = unwrapType(t);
  switch (u.kind) {
    case 'bool': return 'bool';
    case 'int': return 'int';
    case 'decimal': return 'str | Decimal';
    case 'string': case 'atom': case 'entity': return 'str';
    case 'bytes': return 'bytes';
    case 'opaque': return 'Any';
    case 'unit': return 'None';
    case 'option': return `${pyWfType(u.elem)} | None`;
    case 'list': return `list[${pyWfType(u.elem)}]`;
    case 'set': return `frozenset[${pyWfType(u.elem)}]`;
    case 'map': return `dict[${pyWfType(u.key)}, ${pyWfType(u.value)}]`;
    case 'result': return 'dict[str, Any]';
    case 'tuple': return u.elems.length > 0 ? `tuple[${u.elems.map(pyWfType).join(', ')}]` : 'tuple[()]';
    case 'enum': case 'subset': case 'lattice': case 'union': return safePyWfIdent(u.name);
    case 'record': return u.name !== undefined ? safePyWfIdent(u.name) : 'dict[str, Any]';
    default: return 'Any';
  }
}

export function emitPyWfNamedTypeDefs(
  named: CollectedNamedTypes,
  codecEnv?: Pick<PyWfExprEnv, 'areaMeta' | 'codec'>,
): string[] {
  const out: string[] = [];
  const fmtEnumMembers = (t: SemType, members: readonly string[]): string =>
    members.map(m => resolvePyWfEnumLit(t, m, codecEnv)).join(', ');
  for (const e of named.enums) {
    out.push(`${safePyWfIdent(e.name)} = Literal[${fmtEnumMembers(e, e.members) || 'str'}]`);
  }
  for (const s of named.subsets) {
    out.push(`${safePyWfIdent(s.name)} = Literal[${fmtEnumMembers(s, s.members) || 'str'}]`);
  }
  for (const l of named.lattices) {
    out.push(`${safePyWfIdent(l.name)} = Literal[${fmtEnumMembers(l, l.members) || 'str'}]`);
  }
  for (const ra of named.refinedAliases) {
    out.push(`${safePyWfIdent(ra.name)} = ${pyWfType(ra.base)}`);
  }
  for (const r of named.records) {
    if (r.name === undefined) continue;
    out.push('@dataclass(frozen=True)', `class ${safePyWfIdent(r.name)}:`);
    if (r.fields.size === 0) {
      out.push('    pass');
    } else {
      for (const [fn, ft] of r.fields.entries()) {
        out.push(`    ${safePyWfIdent(fn)}: ${pyWfType(ft)}`);
      }
    }
    out.push('');
  }
  for (const u of named.unions) {
    const uName = safePyWfIdent(u.name);
    const variantClasses: string[] = [];
    for (const [vName, args] of u.variants.entries()) {
      const vCls = `${uName}_${snakeToPascal(vName)}`;
      variantClasses.push(vCls);
      out.push('@dataclass(frozen=True)', `class ${vCls}:`);
      out.push(`    tag: Literal[${JSON.stringify(vName)}] = ${JSON.stringify(vName)}`);
      const namedF = u.namedVariants?.get(vName);
      if (namedF !== undefined && namedF.length > 0) {
        for (const f of namedF) out.push(`    ${safePyWfIdent(f.name)}: ${pyWfType(f.type)}`);
      } else if (args.length === 1) {
        out.push(`    value: ${pyWfType(args[0]!)}`);
      } else if (args.length > 1) {
        out.push(`    values: tuple[${args.map(pyWfType).join(', ')}]`);
      }
      out.push('');
    }
    out.push(`${uName} = ${variantClasses.length > 0 ? `Union[${variantClasses.join(', ')}]` : 'Any'}`, '');
  }
  if (out.length > 0 && out[out.length - 1] !== '') out.push('');
  return out;
}

const PY_BINARY_OPS: Readonly<Record<string, (l: string, r: string) => string>> = {
  and: (l, r) => `(${l} and ${r})`,
  or: (l, r) => `(${l} or ${r})`,
  implies: (l, r) => `((not (${l})) or (${r}))`,
  div: (l, r) => `int(${l} / ${r})`,
  mod: (l, r) => `(${l} - int(${l} / ${r}) * ${r})`,
  union: (l, r) => `((${l}) | (${r}))`,
  inter: (l, r) => `((${l}) & (${r}))`,
  diff: (l, r) => `((${l}) - (${r}))`,
};

export function emitPyPatCheck(pat: IrPat, target: string, env?: Pick<PyWfExprEnv, 'areaMeta' | 'codec'>): {
  readonly cond: string;
  readonly bindings: readonly { readonly raw: string; readonly name: string; readonly expr: string }[];
} {
  switch (pat.kind) {
    case 'wildcard': return { cond: 'True', bindings: [] };
    case 'bool': return { cond: `(${target} is ${pat.value ? 'True' : 'False'})`, bindings: [] };
    case 'none': return { cond: `(${target} is None)`, bindings: [] };
    case 'paren': return emitPyPatCheck(pat.inner, target, env);
    case 'binder': return { cond: 'True', bindings: [{ raw: pat.name, name: safePyWfIdent(pat.name), expr: target }] };
    case 'some': {
      const sub = emitPyPatCheck(pat.inner, target, env);
      return { cond: `((${target} is not None) and (${sub.cond}))`, bindings: sub.bindings };
    }
    case 'ok': {
      const sub = emitPyPatCheck(pat.inner, `(${target})["value"]`, env);
      return { cond: `((isinstance(${target}, dict) and (${target}).get("ok") is True) and (${sub.cond}))`, bindings: sub.bindings };
    }
    case 'err': {
      const sub = emitPyPatCheck(pat.inner, `(${target})["value"]`, env);
      return { cond: `((isinstance(${target}, dict) and (${target}).get("ok") is False) and (${sub.cond}))`, bindings: sub.bindings };
    }
    case 'in_subset': {
      const s = unwrapType(pat.subset);
      return s.kind === 'subset'
        ? { cond: `(${target} in (${s.members.map(m => resolvePyWfEnumLit(s, m, env)).join(', ')}${s.members.length === 1 ? ',' : ''}))`, bindings: [] }
        : { cond: 'True', bindings: [] };
    }
    case 'set':
      return { cond: `(${target} == frozenset(${JSON.stringify(pat.items)}))`, bindings: [] };
    case 'tuple': {
      const conds: string[] = [];
      const bindings: { raw: string; name: string; expr: string }[] = [];
      for (let i = 0; i < pat.elements.length; i++) {
        const sub = emitPyPatCheck(pat.elements[i]!, `(${target})[${i}]`, env);
        conds.push(sub.cond);
        bindings.push(...sub.bindings);
      }
      return { cond: conds.length > 0 ? `(${conds.join(' and ')})` : 'True', bindings };
    }
    case 'record': {
      const conds: string[] = [];
      const bindings: { raw: string; name: string; expr: string }[] = [];
      for (const fp of pat.fieldPats) {
        const k = JSON.stringify(fp.name);
        const acc = `(${target}[${k}] if isinstance(${target}, dict) else getattr(${target}, ${k}))`;
        const sub = emitPyPatCheck(fp.pattern, acc, env);
        conds.push(sub.cond);
        bindings.push(...sub.bindings);
      }
      return { cond: conds.length > 0 ? `(${conds.join(' and ')})` : 'True', bindings };
    }
    case 'variant': {
      if (pat.targetKind === 'enum') {
        return { cond: `(${target} == ${resolvePyWfEnumLit(pat.type, pat.variantName, env)})`, bindings: [] };
      }
      const tagAcc = `(${target}["tag"] if isinstance(${target}, dict) else getattr(${target}, "tag", None))`;
      const conds: string[] = [`${tagAcc} == ${JSON.stringify(pat.variantName)}`];
      const bindings: { raw: string; name: string; expr: string }[] = [];
      if (pat.args.length === 1) {
        const vAcc = `(${target}["value"] if isinstance(${target}, dict) else getattr(${target}, "value"))`;
        const sub = emitPyPatCheck(pat.args[0]!, vAcc, env);
        conds.push(sub.cond);
        bindings.push(...sub.bindings);
      } else if (pat.args.length > 1) {
        const vsAcc = `(${target}["values"] if isinstance(${target}, dict) else getattr(${target}, "values"))`;
        for (let i = 0; i < pat.args.length; i++) {
          const sub = emitPyPatCheck(pat.args[i]!, `${vsAcc}[${i}]`, env);
          conds.push(sub.cond);
          bindings.push(...sub.bindings);
        }
      }
      return { cond: `(${conds.join(' and ')})`, bindings };
    }
    case 'any_of': {
      const parts = pat.items.map(it => emitPyPatCheck(it, target, env));
      const bindingsByRaw = new Map<string, { readonly raw: string; readonly name: string; readonly exprs: { readonly cond: string; readonly expr: string }[] }>();
      for (const p of parts) {
        for (const b of p.bindings) {
          let entry = bindingsByRaw.get(b.raw);
          if (entry === undefined) {
            entry = { raw: b.raw, name: b.name, exprs: [] };
            bindingsByRaw.set(b.raw, entry);
          }
          entry.exprs.push({ cond: p.cond, expr: b.expr });
        }
      }
      const bindings: { readonly raw: string; readonly name: string; readonly expr: string }[] = [];
      for (const entry of bindingsByRaw.values()) {
        if (entry.exprs.length === 1 || entry.exprs.every(e => e.expr === entry.exprs[0]!.expr)) {
          bindings.push({ raw: entry.raw, name: entry.name, expr: entry.exprs[0]!.expr });
        } else {
          let acc = entry.exprs[entry.exprs.length - 1]!.expr;
          for (let i = entry.exprs.length - 2; i >= 0; i--) {
            acc = `(${entry.exprs[i]!.expr} if ${entry.exprs[i]!.cond} else ${acc})`;
          }
          bindings.push({ raw: entry.raw, name: entry.name, expr: acc });
        }
      }
      return { cond: `(${parts.map(p => p.cond).join(' or ')})`, bindings };
    }
  }
}

function emitPyMatch(expr: Extract<IrExpr, { kind: 'match' }>, env: PyWfExprEnv): string {
  const scrut = emitPyWfExpr(expr.scrutinee, env);
  let acc = `(_ for _ in ()).throw(RuntimeError("Non-exhaustive match in workflow"))`;
  for (let i = expr.arms.length - 1; i >= 0; i--) {
    const arm = expr.arms[i]!;
    const { cond, bindings } = emitPyPatCheck(arm.pattern, '_m', env);
    const subVars = new Map(env.vars);
    for (const b of bindings) subVars.set(b.raw, b.name);
    let body = emitPyWfExpr(arm.expr, withVars(env, subVars));
    for (let bi = bindings.length - 1; bi >= 0; bi--) {
      const b = bindings[bi]!;
      body = `(lambda ${b.name}: ${body})(${b.expr})`;
    }
    acc = `(${body} if ${cond} else ${acc})`;
  }
  return `(lambda _m: ${acc})(${scrut})`;
}

function formatPyUnionVariant(tag: string, args: readonly string[]): string {
  const tagLit = JSON.stringify(tag);
  if (args.length === 0) return `{"tag": ${tagLit}}`;
  if (args.length === 1) return `{"tag": ${tagLit}, "value": ${args[0]}}`;
  return `{"tag": ${tagLit}, "values": (${args.join(', ')})}`;
}

function formatPyListFold(accVar: string, itemVar: string, xs: string, init: string, body: string): string {
  return `__import__("functools").reduce(lambda ${accVar}, ${itemVar}: (${body}), (${xs}), (${init}))`;
}

function emitPyCombinator(expr: IrCombinatorExpr, env: PyWfExprEnv): string {
  const xs = emitPyWfExpr(expr.list, env);
  const itemVar = safePyWfIdent(expr.itemParam);
  if (expr.combinator === 'list_fold') {
    const accName = expr.accParam ?? '_acc';
    const accVar = safePyWfIdent(accName);
    const subVars = new Map(env.vars).set(accName, accVar).set(expr.itemParam, itemVar);
    return formatPyListFold(accVar, itemVar, xs, emitPyWfExpr(expr.init!, env), emitPyWfExpr(expr.body, withVars(env, subVars)));
  }
  const subVars = new Map(env.vars);
  subVars.set(expr.itemParam, itemVar);
  const subEnv = withVars(env, subVars);
  const body = emitPyWfExpr(expr.body, subEnv);
  switch (expr.combinator) {
    case 'list_map': return `[${body} for ${itemVar} in (${xs})]`;
    case 'list_filter': return `[${itemVar} for ${itemVar} in (${xs}) if (${body})]`;
    case 'list_flat_map': return `[_el for ${itemVar} in (${xs}) for _el in (${body})]`;
    case 'list_any': return `any((${body}) for ${itemVar} in (${xs}))`;
    case 'list_all': return `all((${body}) for ${itemVar} in (${xs}))`;
    case 'list_count': return `sum(1 for ${itemVar} in (${xs}) if (${body}))`;
    case 'list_find': return `next((${itemVar} for ${itemVar} in (${xs}) if (${body})), None)`;
    case 'list_partition':
      return `(lambda _xs: ([${itemVar} for ${itemVar} in _xs if (${body})], [${itemVar} for ${itemVar} in _xs if not (${body})]))(${xs})`;
    case 'list_dedup_by':
      return `(lambda _xs: (lambda _seen: [x for x in _xs if not (lambda _k: _k in _seen or _seen.append(_k))((lambda ${itemVar}: (${body}))(x))])([]))(${xs})`;
    case 'list_group_by':
      return `(lambda _xs: (lambda _g: ([_g.setdefault((lambda ${itemVar}: (${body}))(_x), []).append(_x) for _x in _xs] and _g or _g))({}))(${xs})`;
    case 'list_min_by':
      return `(lambda _xs: None if not _xs else min(_xs, key=lambda ${itemVar}: (${body})))(${xs})`;
    case 'list_max_by':
      return `(lambda _xs: None if not _xs else max(_xs, key=lambda ${itemVar}: (${body})))(${xs})`;
    case 'list_sort_by': {
      const sortKeys = expr.sortKeys ?? [{ direction: 'asc' as const, expr: expr.body, keyType: expr.keyType ?? expr.body.type, span: expr.span }];
      if (sortKeys.length === 1) {
        const sk = sortKeys[0]!;
        const rev = sk.direction === 'desc' ? 'True' : 'False';
        return `sorted(${xs}, key=lambda ${itemVar}: (${emitPyWfExpr(sk.expr, subEnv)}), reverse=${rev})`;
      }
      let cur = `list(${xs})`;
      for (let i = sortKeys.length - 1; i >= 0; i--) {
        const sk = sortKeys[i]!;
        const rev = sk.direction === 'desc' ? 'True' : 'False';
        cur = `sorted(${cur}, key=lambda ${itemVar}: (${emitPyWfExpr(sk.expr, subEnv)}), reverse=${rev})`;
      }
      return cur;
    }
  }
}

function emitPyWfBuiltin(name: string, args: readonly IrExpr[], env: PyWfExprEnv): string {
  const a = args.map(x => emitPyWfExpr(x, env));
  const hasDecArg = args.some(x => isDecimalType(x.type));
  switch (name) {
    case 'is_ok': return `((${a[0]}).get("ok") is True)`;
    case 'is_err': return `((${a[0]}).get("ok") is False)`;
    case 'unwrap': return `(${a[0]})["value"]`;
    case 'unwrap_or': return `(${a[1]} if (${a[0]}) is None else (${a[0]}))`;
    case 'is_some': return `(${a[0]} is not None)`;
    case 'is_none': return `(${a[0]} is None)`;
    case 'ok': return `{"ok": True, "value": ${a[0]}}`;
    case 'err': return `{"ok": False, "value": ${a[0]}}`;
    case 'some': return `(${a[0]})`;
    case 'none': return 'None';
    case 'len':
    case 'size': return `len(${a[0]})`;
    case 'is_empty': return `(len(${a[0]}) == 0)`;
    case 'contains':
    case 'has': return `(${a[1]} in ${a[0]})`;
    case 'get': return `(${a[0]}).get(${a[1]})`;
    case 'keys': return `frozenset((${a[0]}).keys())`;
    case 'values': return `frozenset((${a[0]}).values())`;
    case 'entries': return `list((${a[0]}).items())`;
    case 'to_set': return `frozenset(${a[0]})`;
    case 'to_list': return `list(${a[0]})`;
    case 'first': return `((${a[0]})[0] if len(${a[0]}) > 0 else None)`;
    case 'last': return `((${a[0]})[-1] if len(${a[0]}) > 0 else None)`;
    case 'starts_with': return `(${a[0]}).startswith(${a[1]})`;
    case 'ends_with': return `(${a[0]}).endswith(${a[1]})`;
    case 'lower_ascii': return `(${a[0]}).lower()`;
    case 'upper_ascii': return `(${a[0]}).upper()`;
    case 'trim': return `(${a[0]}).strip()`;
    case 'concat_str': return `(${a.map(x => `str(${x})`).join(' + ')})`;
    case 'int_to_str': return `str(${a[0]})`;
    case 'join_str': return `(${a[1]}).join(${a[0]})`;
    case 'slice_str': return `(lambda _s, _st, _en: (lambda _lo: _s[_lo:max(_lo, min(_en, len(_s)))])(max(0, min(_st, len(_s)))))(${a[0]}, ${a[1]}, ${a[2]})`;
    case 'index_of_str': return `(lambda _s, _sub, _f=0: (lambda _st: None if _st > len(_s) else (_st if _sub == "" else (lambda _i: None if _i < 0 else _i)(_s.find(_sub, _st))))(max(0, _f)))(${a.join(', ')})`;
    case 'min':
      if (hasDecArg) { env.helpers.needsDecimalHelpers = true; return `_wf_dec_min(${a[0]}, ${a[1]})`; }
      return `min(${a[0]}, ${a[1]})`;
    case 'max':
      if (hasDecArg) { env.helpers.needsDecimalHelpers = true; return `_wf_dec_max(${a[0]}, ${a[1]})`; }
      return `max(${a[0]}, ${a[1]})`;
    case 'abs':
      if (hasDecArg) { env.helpers.needsDecimalHelpers = true; return `_wf_dec_abs(${a[0]})`; }
      return `abs(${a[0]})`;
    case 'not': return `(not (${a[0]}))`;
    default: return `${safePyWfIdent(toSnakeCase(name))}(${a.join(', ')})`;
  }
}

/** Emits a Python expression for an `IrExpr` inside a workflow. */
export function emitPyWfExpr(expr: IrExpr, envOrVars: PyWfExprEnv | ReadonlyMap<string, string>): string {
  const env = asPyWfEnv(envOrVars);
  const { vars } = env;
  switch (expr.kind) {
    case 'unit':
    case 'none': return 'None';
    case 'bool': return expr.value ? 'True' : 'False';
    case 'int': return `${expr.value}`;
    case 'decimal':
      env.helpers.needsDecimalHelpers = true;
      return JSON.stringify(formatDecimal({ kind: 'decimal', mantissa: expr.mantissa, scale: expr.scale }));
    case 'string': return JSON.stringify(expr.value);
    case 'local': return vars.get(expr.name) ?? safePyWfIdent(expr.name);
    case 'self': return vars.get('self') ?? 'self';
    case 'state_field': {
      const owner = expr.area || env.defaultArea;
      const key = `${owner}::${expr.field}`;
      const mapped = env.stateFields.get(key);
      if (mapped !== undefined) return mapped;
      const a = safePyWfIdent(owner);
      const fld = safePyWfIdent(expr.field);
      return `(${env.stateRoot}[${JSON.stringify(owner)}][${JSON.stringify(expr.field)}] if isinstance(${env.stateRoot}, dict) else getattr(getattr(${env.stateRoot}, ${JSON.stringify(a)}), ${JSON.stringify(fld)}))`;
    }
    case 'paren': return `(${emitPyWfExpr(expr.inner, env)})`;
    case 'labeled': return emitPyWfExpr(expr.expr, env);
    case 'field': {
      const tgt = emitPyWfExpr(expr.target, env);
      const u = unwrapType(expr.target.type);
      const key = JSON.stringify(expr.field);
      if (u.kind === 'record' || u.kind === 'union') {
        return `(${tgt}[${key}] if isinstance(${tgt}, dict) else getattr(${tgt}, ${key}))`;
      }
      return `getattr(${tgt}, ${key})`;
    }
    case 'tuple_proj': return `${emitPyWfExpr(expr.target, env)}[${expr.index}]`;
    case 'record_lit': {
      const u = unwrapType(expr.type);
      if (u.kind === 'record' && u.name !== undefined) {
        const kw = expr.fields.map(f => `${safePyWfIdent(f.name)}=${emitPyWfExpr(f.value, env)}`);
        return `${safePyWfIdent(u.name)}(${kw.join(', ')})`;
      }
      const entries = expr.fields.map(f => `${JSON.stringify(f.name)}: ${emitPyWfExpr(f.value, env)}`);
      return `{${entries.join(', ')}}`;
    }
    case 'record_update': {
      const u = unwrapType(expr.type);
      const tgt = emitPyWfExpr(expr.target, env);
      if (u.kind === 'record' && u.name !== undefined) {
        const kw = expr.fields.map(f => `${safePyWfIdent(f.name)}=${emitPyWfExpr(f.value, env)}`);
        return `replace(${tgt}, ${kw.join(', ')})`;
      }
      const entries = expr.fields.map(f => `${JSON.stringify(f.name)}: ${emitPyWfExpr(f.value, env)}`);
      return `{**${tgt}, ${entries.join(', ')}}`;
    }
    case 'list_lit': return `[${expr.elements.map(e => emitPyWfExpr(e, env)).join(', ')}]`;
    case 'set_lit': return `frozenset([${expr.elements.map(e => emitPyWfExpr(e, env)).join(', ')}])`;
    case 'map_of': {
      if (expr.comp !== undefined) {
        const c = expr.comp;
        const itemVar = safePyWfIdent(c.item);
        const subEnv = withVars(env, new Map(vars).set(c.item, itemVar));
        const guard = c.where !== undefined ? ` if (${emitPyWfExpr(c.where, subEnv)})` : '';
        return `{${emitPyWfExpr(c.key, subEnv)}: ${emitPyWfExpr(c.value, subEnv)} for ${itemVar} in (${emitPyWfExpr(c.iter, env)})${guard}}`;
      }
      const pairs = expr.entries.map(e => `${emitPyWfExpr(e.key, env)}: ${emitPyWfExpr(e.value, env)}`);
      return `{${pairs.join(', ')}}`;
    }
    case 'list_comp': {
      const itemVar = safePyWfIdent(expr.item);
      const subEnv = withVars(env, new Map(vars).set(expr.item, itemVar));
      const guard = expr.where !== undefined ? ` if (${emitPyWfExpr(expr.where, subEnv)})` : '';
      return `[${emitPyWfExpr(expr.expr, subEnv)} for ${itemVar} in (${emitPyWfExpr(expr.iter, env)})${guard}]`;
    }
    case 'set_comp': {
      const itemVar = safePyWfIdent(expr.item);
      const subEnv = withVars(env, new Map(vars).set(expr.item, itemVar));
      const guard = expr.where !== undefined ? ` if (${emitPyWfExpr(expr.where, subEnv)})` : '';
      return `frozenset(${emitPyWfExpr(expr.expr, subEnv)} for ${itemVar} in (${emitPyWfExpr(expr.iter, env)})${guard})`;
    }
    case 'tuple_lit': {
      const elems = expr.elements.map(e => emitPyWfExpr(e, env));
      return elems.length === 1 ? `(${elems[0]},)` : `(${elems.join(', ')})`;
    }
    case 'ctor_ref':
      return expr.ctorKind === 'union_nullary'
        ? `{"tag": ${JSON.stringify(expr.memberOrVariant)}}`
        : resolvePyWfEnumLit(expr.type, expr.memberOrVariant, env);
    case 'unary': {
      const opd = emitPyWfExpr(expr.operand, env);
      if (expr.op === 'not') return `(not (${opd}))`;
      if (isDecimalType(expr.operand.type)) {
        env.helpers.needsDecimalHelpers = true;
        return `_wf_dec_neg(${opd})`;
      }
      return `(-(${opd}))`;
    }
    case 'binary': {
      const l = emitPyWfExpr(expr.left, env);
      const r = emitPyWfExpr(expr.right, env);
      if (isDecimalType(expr.left.type) || isDecimalType(expr.right.type)) {
        if (expr.op === '+') { env.helpers.needsDecimalHelpers = true; return `_wf_dec_add(${l}, ${r})`; }
        if (expr.op === '-') { env.helpers.needsDecimalHelpers = true; return `_wf_dec_sub(${l}, ${r})`; }
        if (expr.op === '*') { env.helpers.needsDecimalHelpers = true; return `_wf_dec_mul(${l}, ${r})`; }
        if (expr.op === '==' || expr.op === '!=' || expr.op === '<' || expr.op === '<=' || expr.op === '>' || expr.op === '>=') {
          env.helpers.needsDecimalHelpers = true;
          return `_wf_dec_cmp(${JSON.stringify(expr.op)}, ${l}, ${r})`;
        }
      }
      const opFmt = PY_BINARY_OPS[expr.op];
      return opFmt !== undefined ? opFmt(l, r) : `(${l} ${expr.op} ${r})`;
    }
    case 'if':
      return `(${emitPyWfExpr(expr.thenExpr, env)} if ${emitPyWfExpr(expr.cond, env)} else ${emitPyWfExpr(expr.elseExpr, env)})`;
    case 'let': {
      const vName = safePyWfIdent(expr.name);
      const subEnv = withVars(env, new Map(vars).set(expr.name, vName));
      return `(lambda ${vName}: ${emitPyWfExpr(expr.body, subEnv)})(${emitPyWfExpr(expr.value, env)})`;
    }
    case 'quantified': {
      const itemVar = safePyWfIdent(expr.item);
      const subEnv = withVars(env, new Map(vars).set(expr.item, itemVar));
      const fn = expr.quantifier === 'all' ? 'all' : 'any';
      return `${fn}((${emitPyWfExpr(expr.body, subEnv)}) for ${itemVar} in (${emitPyWfExpr(expr.iter, env)}))`;
    }
    case 'match': return emitPyMatch(expr, env);
    case 'combinator': return emitPyCombinator(expr, env);
    case 'builtin': return emitPyWfBuiltin(expr.name, expr.args, env);
    case 'call': {
      const t = expr.target;
      const args = expr.args.map(a => emitPyWfExpr(a, env));
      if (t.kind === 'builtin') return emitPyWfBuiltin(t.name, expr.args, env);
      if (t.kind === 'union_variant') return formatPyUnionVariant(t.name, args);
      if (t.kind === 'rule' || t.kind === 'grid' || t.kind === 'binds_fn') {
        const key = `${t.area || env.defaultArea}::${t.name}`;
        const resolved = env.ruleCalls.get(key);
        if (resolved !== undefined) {
          const fullArgs = resolved.needsState ? [...args, env.stateRoot] : [...args];
          if (t.kind === 'rule' && env.activeRecScc?.has(key)) fullArgs.push('_rem - 1');
          return `${resolved.ident}(${fullArgs.join(', ')})`;
        }
      }
      return `${safePyWfIdent(toSnakeCase(t.name))}(${args.join(', ')})`;
    }
    case 'type_ref': return safePyWfIdent(expr.name);
    case 'unresolved': return expr.segments.map(safePyWfIdent).join('.');
    default:
      throw new Error(`Unsupported workflow expression kind: ${expr.kind}`);
  }
}
