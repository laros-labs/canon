/**
 * Rust Edition 2024 workflow type system, recursive `recordShapeKey`, expression,
 * pattern-match, comprehension, and `list_*` combinator emitter (100% `std`-only).
 */

import { unwrapType, type IrExpr, type IrPat, type SemType } from '../../../core/emitter-sdk.ts';
import { escapeRustIdent, rsPascalName, rsSnakeName } from './context.ts';
import { isConcreteRsType } from './expr-ownership.ts';

type IrCombinatorExpr = Extract<IrExpr, { kind: 'combinator' }>;

export interface RustWfRecordDef {
  readonly name: string;
  readonly fields: readonly { readonly name: string; readonly type: SemType }[];
}

export interface RustWfEnumDef {
  readonly name: string;
  readonly members: readonly string[];
}

export interface RustWfUnionDef {
  readonly name: string;
  readonly variants: readonly {
    readonly name: string;
    readonly args: readonly SemType[];
    readonly namedFields?: readonly { readonly name: string; readonly type: SemType }[];
  }[];
}

export interface RustWfRuleCallTarget {
  readonly ident: string;
  readonly needsState: boolean;
  readonly stateKeys: readonly string[];
}

export interface RustWfCtx {
  readonly wfPascal: string;
  readonly vars: ReadonlyMap<string, string>;
  readonly varTypes: ReadonlyMap<string, SemType>;
  readonly importTypesFrom?: string;
  readonly defaultArea?: string;
  readonly stateFields?: ReadonlyMap<string, string>;
  readonly ruleCalls?: ReadonlyMap<string, RustWfRuleCallTarget>;
  readonly recordByKey: Map<string, RustWfRecordDef>;
  readonly records: RustWfRecordDef[];
  readonly enumByKey: Map<string, RustWfEnumDef>;
  readonly enums: RustWfEnumDef[];
  readonly unionByKey: Map<string, RustWfUnionDef>;
  readonly unions: RustWfUnionDef[];
  usesDecimal: boolean;
  usesRoundingMode: boolean;
  usesTimestamp: boolean;
  usesDuration: boolean;
  usesInterval: boolean;
  usesWireValue: boolean;
  nextRecId: number;
}

/** Recursively encodes full `SemType` structure so distinct anonymous records never collide. */
export function recordShapeKey(rec: Extract<SemType, { kind: 'record' }>): string {
  const entries = [...rec.fields.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  return entries.map(([k, v]) => `${k}:${semTypeKey(v, new Set())}`).join(',');
}

function semTypeKey(t: SemType, seen: Set<SemType>): string {
  if (seen.has(t)) return 'rec';
  seen.add(t);
  const u = unwrapType(t);
  switch (u.kind) {
    case 'bool': case 'int': case 'string': case 'bytes': case 'unit':
    case 'atom': case 'entity': case 'never': case 'error':
      return u.kind;
    case 'decimal': return `decimal(${u.precision},${u.scale})`;
    case 'option': return `opt<${semTypeKey(u.elem, seen)}>`;
    case 'list': return `list<${semTypeKey(u.elem, seen)}>`;
    case 'set': return `set<${semTypeKey(u.elem, seen)}>`;
    case 'map': return `map<${semTypeKey(u.key, seen)},${semTypeKey(u.value, seen)}>`;
    case 'result': return `res<${semTypeKey(u.ok, seen)},${semTypeKey(u.err, seen)}>`;
    case 'tuple': return `tup<${u.elems.map(e => semTypeKey(e, seen)).join(';')}>`;
    case 'enum': case 'subset': case 'lattice': case 'union':
      return `${u.kind}:${u.area}::${u.name}`;
    case 'record': {
      if (u.name !== undefined) return `rec:${u.area ?? ''}::${u.name}`;
      const fs = [...u.fields.entries()].sort((a, b) => a[0].localeCompare(b[0]));
      return `{${fs.map(([k, v]) => `${k}:${semTypeKey(v, seen)}`).join(',')}}`;
    }
    default: return u.kind;
  }
}

export function isRsWfCopyType(t: SemType): boolean {
  const u = unwrapType(t);
  return (
    u.kind === 'bool' ||
    u.kind === 'int' ||
    u.kind === 'unit' ||
    u.kind === 'decimal' ||
    u.kind === 'enum' ||
    u.kind === 'subset' ||
    u.kind === 'lattice'
  );
}

export function rsWfType(t: SemType, ctx: RustWfCtx): string {
  const u = unwrapType(t);
  switch (u.kind) {
    case 'bool': return 'bool';
    case 'int': return 'i64';
    case 'decimal':
      ctx.usesDecimal = true;
      return 'CanonDecimal';
    case 'timestamp':
      ctx.usesTimestamp = true;
      return 'CanonTimestamp';
    case 'duration':
      ctx.usesDuration = true;
      return 'CanonDuration';
    case 'interval':
      ctx.usesInterval = true;
      return `CanonInterval<${rsWfType(u.elem, ctx)}>`;
    case 'opaque':
      ctx.usesWireValue = true;
      return 'WireValue';
    case 'string': case 'atom': case 'entity': return 'String';
    case 'bytes': return 'Vec<u8>';
    case 'unit': return '()';
    case 'option': return `Option<${rsWfType(u.elem, ctx)}>`;
    case 'list': return `Vec<${rsWfType(u.elem, ctx)}>`;
    case 'set': return `BTreeSet<${rsWfType(u.elem, ctx)}>`;
    case 'map': return `BTreeMap<${rsWfType(u.key, ctx)}, ${rsWfType(u.value, ctx)}>`;
    case 'result': return `Result<${rsWfType(u.ok, ctx)}, ${rsWfType(u.err, ctx)}>`;
    case 'tuple': {
      if (u.elems.length === 0) return '()';
      const parts = u.elems.map(e => rsWfType(e, ctx));
      return u.elems.length === 1 ? `(${parts[0]},)` : `(${parts.join(', ')})`;
    }
    case 'enum': case 'subset': case 'lattice': {
      const name = rsPascalName(u.name);
      if (ctx.importTypesFrom === undefined) {
        const key = `${u.kind}:${u.area ?? ''}::${u.name}`;
        if (!ctx.enumByKey.has(key)) {
          const def: RustWfEnumDef = { name, members: u.members };
          ctx.enumByKey.set(key, def);
          ctx.enums.push(def);
        }
      }
      return name;
    }
    case 'union': {
      const name = rsPascalName(u.name);
      if (ctx.importTypesFrom === undefined) {
        const key = `union:${u.area ?? ''}::${u.name}`;
        if (!ctx.unionByKey.has(key)) {
          const variants = [...u.variants.entries()].map(([vn, args]) => ({
            name: vn,
            args,
            ...(u.namedVariants?.get(vn) ? { namedFields: u.namedVariants.get(vn)! } : {}),
          }));
          const def: RustWfUnionDef = { name, variants };
          ctx.unionByKey.set(key, def);
          for (const v of variants) {
            for (const a of v.args) rsWfType(a, ctx);
            if (v.namedFields) for (const nf of v.namedFields) rsWfType(nf.type, ctx);
          }
          ctx.unions.push(def);
        }
      }
      return name;
    }
    case 'record': {
      if (u.name !== undefined && ctx.importTypesFrom !== undefined) {
        return rsPascalName(u.name);
      }
      const key = u.name !== undefined ? `named:${u.area ?? ''}::${u.name}` : `anon:${recordShapeKey(u)}`;
      let def = ctx.recordByKey.get(key);
      if (!def) {
        ctx.nextRecId += 1;
        const name = u.name !== undefined ? rsPascalName(u.name) : `${ctx.wfPascal}Record${ctx.nextRecId}`;
        const fields = [...u.fields.entries()].map(([fn, ft]) => ({ name: fn, type: ft }));
        def = { name, fields };
        ctx.recordByKey.set(key, def);
        for (const f of fields) rsWfType(f.type, ctx);
        ctx.records.push(def);
      }
      return def.name;
    }
    default: return 'String';
  }
}

function emitRsWfLocal(name: string, t: SemType, ctx: RustWfCtx, owned: boolean): string {
  const ident = ctx.vars.get(name) ?? escapeRustIdent(rsSnakeName(name));
  return owned && !isRsWfCopyType(t) ? `${ident}.clone()` : ident;
}

export function emitRsWfPat(pat: IrPat, ctx: RustWfCtx, binds: Map<string, string>, bindTypes: Map<string, SemType>): string {
  switch (pat.kind) {
    case 'wildcard': return '_';
    case 'bool': return pat.value ? 'true' : 'false';
    case 'none': return 'None';
    case 'paren': return emitRsWfPat(pat.inner, ctx, binds, bindTypes);
    case 'binder': {
      const id = escapeRustIdent(rsSnakeName(pat.name));
      binds.set(pat.name, id);
      bindTypes.set(pat.name, pat.type);
      return id;
    }
    case 'some': return `Some(${emitRsWfPat(pat.inner, ctx, binds, bindTypes)})`;
    case 'ok': return `Ok(${emitRsWfPat(pat.inner, ctx, binds, bindTypes)})`;
    case 'err': return `Err(${emitRsWfPat(pat.inner, ctx, binds, bindTypes)})`;
    case 'tuple': {
      if (pat.elements.length === 0) return '()';
      const els = pat.elements.map(e => emitRsWfPat(e, ctx, binds, bindTypes));
      return pat.elements.length === 1 ? `(${els[0]},)` : `(${els.join(', ')})`;
    }
    case 'record': {
      const tName = rsWfType(pat.type, ctx);
      const fps = pat.fieldPats.map(fp => `${escapeRustIdent(rsSnakeName(fp.name))}: ${emitRsWfPat(fp.pattern, ctx, binds, bindTypes)}`);
      return `${tName} { ${fps.join(', ')}, .. }`;
    }
    case 'variant': {
      const ty = unwrapType(pat.type);
      const tName =
        pat.typeName !== undefined
          ? rsPascalName(pat.typeName)
          : ty.kind === 'enum' || ty.kind === 'union' || ty.kind === 'lattice'
            ? rsWfType(ty, ctx)
            : 'String';
      const vName = rsPascalName(pat.variantName);
      if (pat.args.length === 0) return `${tName}::${vName}`;
      return `${tName}::${vName}(${pat.args.map(a => emitRsWfPat(a, ctx, binds, bindTypes)).join(', ')})`;
    }
    case 'any_of': return pat.items.map(it => emitRsWfPat(it, ctx, binds, bindTypes)).join(' | ');
    default: return '_';
  }
}

function emitRsWfMatch(expr: Extract<IrExpr, { kind: 'match' }>, ctx: RustWfCtx, owned: boolean): string {
  const scrut = emitRsWfExpr(expr.scrutinee, ctx, true);
  const arms = expr.arms.map(arm => {
    const subVars = new Map(ctx.vars);
    const subTypes = new Map(ctx.varTypes);
    const patCode = emitRsWfPat(arm.pattern, ctx, subVars, subTypes);
    const bodyCode = emitRsWfExpr(arm.expr, { ...ctx, vars: subVars, varTypes: subTypes }, owned);
    return `${patCode} => ${bodyCode}`;
  });
  return `match ${scrut} { ${arms.join(', ')} }`;
}

function emitRsWfCombinator(expr: IrCombinatorExpr, ctx: RustWfCtx): string {
  const xs = emitRsWfExpr(expr.list, ctx, false);
  const itemVar = escapeRustIdent(rsSnakeName(expr.itemParam));
  const subVars = new Map(ctx.vars);
  subVars.set(expr.itemParam, itemVar);
  const subTypes = new Map(ctx.varTypes);
  subTypes.set(expr.itemParam, expr.elemType);
  if (expr.combinator === 'list_fold') {
    const accVar = escapeRustIdent(rsSnakeName(expr.accParam ?? '_acc'));
    subVars.set(expr.accParam ?? '_acc', accVar);
    subTypes.set(expr.accParam ?? '_acc', expr.accType ?? expr.init?.type ?? { kind: 'int' });
    const init = emitRsWfExpr(expr.init!, ctx, true);
    const body = emitRsWfExpr(expr.body, { ...ctx, vars: subVars, varTypes: subTypes }, true);
    return `(${xs}).iter().cloned().fold(${init}, |${accVar}, ${itemVar}| ${body})`;
  }
  const subCtx: RustWfCtx = { ...ctx, vars: subVars, varTypes: subTypes };
  switch (expr.combinator) {
    case 'list_map':
      return `(${xs}).iter().map(|_wf_it| { let ${itemVar} = _wf_it.clone(); ${emitRsWfExpr(expr.body, subCtx, true)} }).collect::<Vec<_>>()`;
    case 'list_filter':
      return `(${xs}).iter().filter(|_wf_it| { let ${itemVar} = (*_wf_it).clone(); ${emitRsWfExpr(expr.body, subCtx, false)} }).cloned().collect::<Vec<_>>()`;
    case 'list_flat_map':
      return `(${xs}).iter().flat_map(|_wf_it| { let ${itemVar} = _wf_it.clone(); ${emitRsWfExpr(expr.body, subCtx, true)} }).collect::<Vec<_>>()`;
    case 'list_any':
      return `(${xs}).iter().any(|_wf_it| { let ${itemVar} = _wf_it.clone(); ${emitRsWfExpr(expr.body, subCtx, false)} })`;
    case 'list_all':
      return `(${xs}).iter().all(|_wf_it| { let ${itemVar} = _wf_it.clone(); ${emitRsWfExpr(expr.body, subCtx, false)} })`;
    case 'list_count':
      return `((${xs}).iter().filter(|_wf_it| { let ${itemVar} = (*_wf_it).clone(); ${emitRsWfExpr(expr.body, subCtx, false)} }).count() as i64)`;
    case 'list_find':
      return `(${xs}).iter().find(|_wf_it| { let ${itemVar} = (*_wf_it).clone(); ${emitRsWfExpr(expr.body, subCtx, false)} }).cloned()`;
    case 'list_partition':
      return `(${xs}).iter().cloned().partition::<Vec<_>, _>(|_wf_it| { let ${itemVar} = _wf_it.clone(); ${emitRsWfExpr(expr.body, subCtx, false)} })`;
    case 'list_dedup_by': {
      const kCode = emitRsWfExpr(expr.body, subCtx, true);
      return `{ let mut _seen = BTreeSet::new(); (${xs}).iter().filter(|_wf_it| { let ${itemVar} = (*_wf_it).clone(); _seen.insert(${kCode}) }).cloned().collect::<Vec<_>>() }`;
    }
    case 'list_group_by': {
      const kCode = emitRsWfExpr(expr.body, subCtx, true);
      return `{ let mut _g = BTreeMap::new(); for ${itemVar} in (${xs}).iter().cloned() { let _k = ${kCode}; _g.entry(_k).or_insert_with(Vec::new).push(${itemVar}); } _g }`;
    }
    case 'list_min_by':
      return `(${xs}).iter().min_by_key(|_wf_it| { let ${itemVar} = (*_wf_it).clone(); ${emitRsWfExpr(expr.body, subCtx, true)} }).cloned()`;
    case 'list_max_by':
      return `(${xs}).iter().max_by_key(|_wf_it| { let ${itemVar} = (*_wf_it).clone(); ${emitRsWfExpr(expr.body, subCtx, true)} }).cloned()`;
    case 'list_sort_by': {
      const sortKeys = expr.sortKeys ?? [{ direction: 'asc' as const, expr: expr.body, keyType: expr.keyType ?? expr.body.type, span: expr.span }];
      const cmps = sortKeys.map(sk => {
        const keA = emitRsWfExpr(sk.expr, { ...subCtx, vars: new Map(subVars).set(expr.itemParam, '_a') }, true);
        const keB = emitRsWfExpr(sk.expr, { ...subCtx, vars: new Map(subVars).set(expr.itemParam, '_b') }, true);
        const pair = sk.direction === 'desc' ? `(${keB}).cmp(&(${keA}))` : `(${keA}).cmp(&(${keB}))`;
        return `.then_with(|| ${pair})`;
      });
      return `{ let mut _s = (${xs}).clone(); _s.sort_by(|_a, _b| std::cmp::Ordering::Equal${cmps.join('')}); _s }`;
    }
  }
}

function emitRsWfBuiltin(name: string, args: readonly IrExpr[], ctx: RustWfCtx, resultType?: SemType): string {
  const a = args.map(x => emitRsWfExpr(x, ctx, false));
  const ao = args.map(x => emitRsWfExpr(x, ctx, true));
  const arg0U = args[0] ? unwrapType(args[0].type) : undefined;
  switch (name) {
    case 'is_ok': return `(${a[0]}).is_ok()`;
    case 'is_err': return `(${a[0]}).is_err()`;
    case 'unwrap': return `(${ao[0]}).unwrap()`;
    case 'unwrap_or': return `(${ao[0]}).unwrap_or(${ao[1]})`;
    case 'is_some': return `(${a[0]}).is_some()`;
    case 'is_none': return `(${a[0]}).is_none()`;
    case 'ok': return `Ok(${ao[0]})`;
    case 'err': return `Err(${ao[0]})`;
    case 'some': return `Some(${ao[0]})`;
    case 'none': {
      const ru = resultType ? unwrapType(resultType) : undefined;
      if (ru?.kind === 'option' && isConcreteRsType(ru.elem)) {
        return `Option::<${rsWfType(ru.elem, ctx)}>::None`;
      }
      return 'None';
    }
    case 'len':
    case 'size':
      if (arg0U?.kind === 'string' || (arg0U?.kind === 'refined' && arg0U.base === 'string') || arg0U?.kind === 'atom' || arg0U?.kind === 'entity') {
        return `((${a[0]}).chars().count() as i64)`;
      }
      return `((${a[0]}).len() as i64)`;
    case 'is_empty': return `(${a[0]}).is_empty()`;
    case 'contains':
    case 'has':
      if (arg0U?.kind === 'map') return `(${a[0]}).contains_key(&(${ao[1]}))`;
      if (arg0U?.kind === 'string') return `(${a[0]}).contains((${ao[1]}).as_str())`;
      return `(${a[0]}).contains(&(${ao[1]}))`;
    case 'get': return `(${a[0]}).get(&(${ao[1]})).cloned()`;
    case 'keys': return `(${a[0]}).keys().cloned().collect::<BTreeSet<_>>()`;
    case 'values': return `(${a[0]}).values().cloned().collect::<BTreeSet<_>>()`;
    case 'entries': return `(${a[0]}).iter().map(|(_k, _v)| (_k.clone(), _v.clone())).collect::<Vec<_>>()`;
    case 'to_set': return `(${a[0]}).iter().cloned().collect::<BTreeSet<_>>()`;
    case 'to_list': return `(${a[0]}).iter().cloned().collect::<Vec<_>>()`;
    case 'first': return `(${a[0]}).first().cloned()`;
    case 'last': return `(${a[0]}).last().cloned()`;
    case 'starts_with': return `(${a[0]}).starts_with((${ao[1]}).as_str())`;
    case 'ends_with': return `(${a[0]}).ends_with((${ao[1]}).as_str())`;
    case 'lower_ascii': return `(${a[0]}).to_ascii_lowercase()`;
    case 'upper_ascii': return `(${a[0]}).to_ascii_uppercase()`;
    case 'trim': return `(${a[0]}).trim().to_string()`;
    case 'concat_str': return `format!("${args.map(() => '{}').join('')}", ${a.join(', ')})`;
    case 'min': return `(${ao[0]}).min(${ao[1]})`;
    case 'max': return `(${ao[0]}).max(${ao[1]})`;
    case 'abs_decimal':
    case 'abs':
      if (name === 'abs_decimal' || (args[0] && unwrapType(args[0].type).kind === 'decimal')) {
        ctx.usesDecimal = true;
        return `{ let _wf_d = ${ao[0]}; CanonDecimal { mantissa: _wf_d.mantissa.abs(), scale: _wf_d.scale } }`;
      }
      return `(${ao[0]}).abs()`;
    case 'not': return `!(${a[0]})`;
    default: return `${escapeRustIdent(rsSnakeName(name))}(${ao.join(', ')})`;
  }
}

/** Emits a Rust Edition 2024 expression for an `IrExpr` inside a workflow. */
export function emitRsWfExpr(expr: IrExpr, ctx: RustWfCtx, owned = true): string {
  switch (expr.kind) {
    case 'unit': return '()';
    case 'bool': return expr.value ? 'true' : 'false';
    case 'int': return `${expr.value}_i64`;
    case 'decimal':
      ctx.usesDecimal = true;
      return `CanonDecimal { mantissa: ${expr.mantissa}_i128, scale: ${expr.scale}_u8 }`;
    case 'state_field': {
      const sfKey = `${expr.area}::${expr.field}`;
      const mapped = ctx.stateFields?.get(sfKey);
      if (mapped !== undefined) {
        return owned && !isRsWfCopyType(expr.type) ? `${mapped}.clone()` : mapped;
      }
      throw new Error(`Unresolved workflow state_field read "${sfKey}" in Rust workflow codegen.`);
    }
    case 'string': return owned ? `${JSON.stringify(expr.value)}.to_string()` : JSON.stringify(expr.value);
    case 'none': {
      const u = unwrapType(expr.type);
      if (u.kind === 'option' && isConcreteRsType(u.elem)) {
        return `Option::<${rsWfType(u.elem, ctx)}>::None`;
      }
      return 'None';
    }
    case 'local': return emitRsWfLocal(expr.name, expr.type, ctx, owned);
    case 'self': return emitRsWfLocal('self', expr.type, ctx, owned);
    case 'paren': return `(${emitRsWfExpr(expr.inner, ctx, owned)})`;
    case 'labeled': return emitRsWfExpr(expr.expr, ctx, owned);
    case 'field': {
      const base = emitRsWfExpr(expr.target, ctx, false);
      const fld = escapeRustIdent(rsSnakeName(expr.field));
      return owned && !isRsWfCopyType(expr.type) ? `${base}.${fld}.clone()` : `${base}.${fld}`;
    }
    case 'tuple_proj': {
      const base = emitRsWfExpr(expr.target, ctx, false);
      return owned && !isRsWfCopyType(expr.type) ? `${base}.${expr.index}.clone()` : `${base}.${expr.index}`;
    }
    case 'record_lit': {
      const tName = rsWfType(expr.type, ctx);
      const inits = expr.fields.map(f => `${escapeRustIdent(rsSnakeName(f.name))}: ${emitRsWfExpr(f.value, ctx, true)}`);
      return `${tName} { ${inits.join(', ')} }`;
    }
    case 'record_update': {
      const tName = rsWfType(expr.type, ctx);
      const base = emitRsWfExpr(expr.target, ctx, true);
      const inits = expr.fields.map(f => `${escapeRustIdent(rsSnakeName(f.name))}: ${emitRsWfExpr(f.value, ctx, true)}`);
      return `${tName} { ${inits.join(', ')}, ..${base} }`;
    }
    case 'list_lit': {
      if (expr.elements.length === 0) {
        const u = unwrapType(expr.type);
        return u.kind === 'list' && isConcreteRsType(u.elem) ? `Vec::<${rsWfType(u.elem, ctx)}>::new()` : 'Vec::new()';
      }
      return `vec![${expr.elements.map(e => emitRsWfExpr(e, ctx, true)).join(', ')}]`;
    }
    case 'set_lit': {
      if (expr.elements.length === 0) {
        const u = unwrapType(expr.type);
        return u.kind === 'set' && isConcreteRsType(u.elem) ? `BTreeSet::<${rsWfType(u.elem, ctx)}>::new()` : 'BTreeSet::new()';
      }
      return `BTreeSet::from([${expr.elements.map(e => emitRsWfExpr(e, ctx, true)).join(', ')}])`;
    }
    case 'map_of': {
      const kTy = isConcreteRsType(expr.keyType) ? rsWfType(expr.keyType, ctx) : undefined;
      const vTy = isConcreteRsType(expr.valType) ? rsWfType(expr.valType, ctx) : undefined;
      const mapNew = kTy && vTy ? `BTreeMap::<${kTy}, ${vTy}>::new()` : 'BTreeMap::new()';
      if (expr.comp !== undefined) {
        const c = expr.comp;
        const itemVar = escapeRustIdent(rsSnakeName(c.item));
        const subVars = new Map(ctx.vars);
        subVars.set(c.item, itemVar);
        const subTypes = new Map(ctx.varTypes);
        subTypes.set(c.item, c.itemType);
        const subCtx: RustWfCtx = { ...ctx, vars: subVars, varTypes: subTypes };
        const iter = emitRsWfExpr(c.iter, ctx, false);
        const ins = `_mp.insert(${emitRsWfExpr(c.key, subCtx, true)}, ${emitRsWfExpr(c.value, subCtx, true)});`;
        const body = c.where !== undefined ? `if ${emitRsWfExpr(c.where, subCtx, false)} { ${ins} }` : ins;
        return `{ let mut _mp = ${mapNew}; for _wf_it in (${iter}).iter() { let ${itemVar} = _wf_it.clone(); ${body} } _mp }`;
      }
      if (expr.entries.length === 0) return mapNew;
      const pairs = expr.entries.map(e => `(${emitRsWfExpr(e.key, ctx, true)}, ${emitRsWfExpr(e.value, ctx, true)})`).join(', ');
      return `BTreeMap::from([${pairs}])`;
    }
    case 'list_comp': {
      const itemVar = escapeRustIdent(rsSnakeName(expr.item));
      const subVars = new Map(ctx.vars);
      subVars.set(expr.item, itemVar);
      const subTypes = new Map(ctx.varTypes);
      subTypes.set(expr.item, expr.itemType);
      const subCtx: RustWfCtx = { ...ctx, vars: subVars, varTypes: subTypes };
      const iter = emitRsWfExpr(expr.iter, ctx, false);
      const body = emitRsWfExpr(expr.expr, subCtx, true);
      if (expr.where !== undefined) {
        return `(${iter}).iter().filter(|_wf_it| { let ${itemVar} = (*_wf_it).clone(); ${emitRsWfExpr(expr.where, subCtx, false)} }).map(|_wf_it| { let ${itemVar} = _wf_it.clone(); ${body} }).collect::<Vec<_>>()`;
      }
      return `(${iter}).iter().map(|_wf_it| { let ${itemVar} = _wf_it.clone(); ${body} }).collect::<Vec<_>>()`;
    }
    case 'set_comp': {
      const itemVar = escapeRustIdent(rsSnakeName(expr.item));
      const subVars = new Map(ctx.vars);
      subVars.set(expr.item, itemVar);
      const subTypes = new Map(ctx.varTypes);
      subTypes.set(expr.item, expr.itemType);
      const subCtx: RustWfCtx = { ...ctx, vars: subVars, varTypes: subTypes };
      const iter = emitRsWfExpr(expr.iter, ctx, false);
      const body = emitRsWfExpr(expr.expr, subCtx, true);
      if (expr.where !== undefined) {
        return `(${iter}).iter().filter(|_wf_it| { let ${itemVar} = (*_wf_it).clone(); ${emitRsWfExpr(expr.where, subCtx, false)} }).map(|_wf_it| { let ${itemVar} = _wf_it.clone(); ${body} }).collect::<BTreeSet<_>>()`;
      }
      return `(${iter}).iter().map(|_wf_it| { let ${itemVar} = _wf_it.clone(); ${body} }).collect::<BTreeSet<_>>()`;
    }
    case 'tuple_lit': {
      if (expr.elements.length === 0) return '()';
      const els = expr.elements.map(e => emitRsWfExpr(e, ctx, true));
      return expr.elements.length === 1 ? `(${els[0]},)` : `(${els.join(', ')})`;
    }
    case 'ctor_ref': {
      const ty = unwrapType(expr.type);
      if (ty.kind === 'enum' || ty.kind === 'subset' || ty.kind === 'lattice' || ty.kind === 'union') {
        const tName = rsWfType(ty.kind === 'subset' ? { kind: 'enum', name: ty.parentEnum.name, area: ty.parentEnum.area, members: ty.members } : ty, ctx);
        return `${tName}::${rsPascalName(expr.memberOrVariant)}`;
      }
      return owned ? `${JSON.stringify(expr.memberOrVariant)}.to_string()` : JSON.stringify(expr.memberOrVariant);
    }
    case 'unary': {
      if (expr.op === '-' && unwrapType(expr.type).kind === 'decimal') {
        ctx.usesDecimal = true;
        return `{ let _wf_d = ${emitRsWfExpr(expr.operand, ctx, true)}; CanonDecimal { mantissa: -_wf_d.mantissa, scale: _wf_d.scale } }`;
      }
      return expr.op === 'not' ? `!(${emitRsWfExpr(expr.operand, ctx, true)})` : `-(${emitRsWfExpr(expr.operand, ctx, true)})`;
    }
    case 'binary': {
      const l = emitRsWfExpr(expr.left, ctx, false);
      const r = emitRsWfExpr(expr.right, ctx, false);
      const resU = unwrapType(expr.type);
      if (resU.kind === 'decimal' && (expr.op === '+' || expr.op === '-' || expr.op === '*')) {
        ctx.usesDecimal = true;
        if (expr.op === '+') return `(${l}).add_dec(${r}, ${resU.precision}u8, ${resU.scale}u8).expect("decimal add overflow")`;
        if (expr.op === '-') return `(${l}).sub_dec(${r}, ${resU.precision}u8, ${resU.scale}u8).expect("decimal sub overflow")`;
        ctx.usesRoundingMode = true;
        return `(${l}).mul_dec(${r}, ${resU.precision}u8, ${resU.scale}u8, CanonRoundingMode::HalfEven).expect("decimal mul overflow")`;
      }
      switch (expr.op) {
        case 'and': return `(${l} && ${r})`;
        case 'or': return `(${l} || ${r})`;
        case 'implies': return `(!(${l}) || (${r}))`;
        case 'div': return `(${l} / ${r})`;
        case 'mod': return `(${l} % ${r})`;
        case 'in': {
          const ru = unwrapType(expr.rightType);
          return ru.kind === 'map'
            ? `(${r}).contains_key(&(${emitRsWfExpr(expr.left, ctx, true)}))`
            : `(${r}).contains(&(${emitRsWfExpr(expr.left, ctx, true)}))`;
        }
        case 'not in': {
          const ru = unwrapType(expr.rightType);
          return ru.kind === 'map'
            ? `!(${r}).contains_key(&(${emitRsWfExpr(expr.left, ctx, true)}))`
            : `!(${r}).contains(&(${emitRsWfExpr(expr.left, ctx, true)}))`;
        }
        case 'union': return `(${l}).union(&(${r})).cloned().collect::<BTreeSet<_>>()`;
        case 'inter': return `(${l}).intersection(&(${r})).cloned().collect::<BTreeSet<_>>()`;
        case 'diff': return `(${l}).difference(&(${r})).cloned().collect::<BTreeSet<_>>()`;
        default: return `(${l} ${expr.op} ${r})`;
      }
    }
    case 'if':
      return `if ${emitRsWfExpr(expr.cond, ctx, false)} { ${emitRsWfExpr(expr.thenExpr, ctx, owned)} } else { ${emitRsWfExpr(expr.elseExpr, ctx, owned)} }`;
    case 'let': {
      const vName = escapeRustIdent(rsSnakeName(expr.name));
      const subVars = new Map(ctx.vars);
      subVars.set(expr.name, vName);
      const subTypes = new Map(ctx.varTypes);
      subTypes.set(expr.name, expr.value.type);
      return `{ let ${vName} = ${emitRsWfExpr(expr.value, ctx, true)}; ${emitRsWfExpr(expr.body, { ...ctx, vars: subVars, varTypes: subTypes }, owned)} }`;
    }
    case 'quantified': {
      const itemVar = escapeRustIdent(rsSnakeName(expr.item));
      const subVars = new Map(ctx.vars);
      subVars.set(expr.item, itemVar);
      const subTypes = new Map(ctx.varTypes);
      subTypes.set(expr.item, expr.itemType);
      const m = expr.quantifier === 'all' ? 'all' : 'any';
      return `(${emitRsWfExpr(expr.iter, ctx, false)}).iter().${m}(|_wf_it| { let ${itemVar} = _wf_it.clone(); ${emitRsWfExpr(expr.body, { ...ctx, vars: subVars, varTypes: subTypes }, false)} })`;
    }
    case 'match': return emitRsWfMatch(expr, ctx, owned);
    case 'combinator': return emitRsWfCombinator(expr, ctx);
    case 'builtin': return emitRsWfBuiltin(expr.name, expr.args, ctx, expr.type);
    case 'call': {
      if (expr.target.kind === 'builtin') return emitRsWfBuiltin(expr.target.name, expr.args, ctx, expr.type);
      if (expr.target.kind === 'union_variant') {
        const ty = unwrapType(expr.type);
        const uName = expr.target.typeName ? rsPascalName(expr.target.typeName) : ty.kind === 'union' ? rsWfType(ty, ctx) : 'String';
        const vName = rsPascalName(expr.target.name);
        if (ty.kind === 'union') {
          const namedFields = ty.namedVariants?.get(expr.target.name);
          if (namedFields && namedFields.length > 0) {
            const inits = namedFields.map((nf, i) => `${escapeRustIdent(rsSnakeName(nf.name))}: ${emitRsWfExpr(expr.args[i]!, ctx, true)}`);
            return `${uName}::${vName} { ${inits.join(', ')} }`;
          }
        }
        if (expr.args.length === 0) return `${uName}::${vName}`;
        return `${uName}::${vName}(${expr.args.map(a => emitRsWfExpr(a, ctx, true)).join(', ')})`;
      }
      if (expr.target.kind === 'rule' || expr.target.kind === 'grid' || expr.target.kind === 'query') {
        const ownerArea = expr.target.area ?? ctx.defaultArea ?? '';
        const key = `${ownerArea}::${expr.target.name}`;
        const resolvedRule = ctx.ruleCalls?.get(key);
        if (resolvedRule !== undefined) {
          const callArgs = expr.args.map(a => emitRsWfExpr(a, ctx, true));
          if (resolvedRule.needsState) {
            for (const sk of resolvedRule.stateKeys) {
              const sfExpr = ctx.stateFields?.get(sk);
              if (sfExpr === undefined) {
                throw new Error(`Missing state snapshot binding for "${sk}" calling "${key}".`);
              }
              callArgs.push(`&${sfExpr}`);
            }
          }
          return `${resolvedRule.ident}(${callArgs.join(', ')})`;
        }
      }
      return `${escapeRustIdent(rsSnakeName(expr.target.name))}(${expr.args.map(a => emitRsWfExpr(a, ctx, true)).join(', ')})`;
    }
    default:
      throw new Error(`Unsupported workflow expression kind "${expr.kind}" in Rust workflow codegen.`);
  }
}
