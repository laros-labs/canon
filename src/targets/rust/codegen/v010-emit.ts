/**
 * Canon 0.10 Rust Edition 2024 emitters for:
 * - `[pub] const` (`pub const` for scalars/`&str`, `pub static LazyLock<T>` for heap types)
 * - Policy-gated `view` projections (`<ViewName>` struct, pure `project_<view>`,
 *   outbound `to_wire_<view>` / `to_json_<view>` never touching dropped/unauthorized fields)
 * - Gate #8 2-safety `CanonRng` equivalence probe helper for `pub view`s.
 */

import type { AppCodecMeta } from '../../../core/app-codec.ts';
import type { CodecOptions } from '../../../core/config-codec.ts';
import { typeKey } from '../../../core/ir/name-tables.ts';
import type { IrArea, IrExpr } from '../../../core/ir/types.ts';
import type { IrConst, IrView } from '../../../core/ir/types-v010.ts';
import { buildViewWirePlan } from '../../../core/ir/view-wire-plan.ts';
import { unwrapType, type SemType } from '../../../core/types.ts';
import { emitDecodeExpr, emitEncodeExpr } from './app-codec-expr.ts';
import { escapeRustIdent, rsPascalName, rsSnakeName, rsStrLit, useRuntime, type RsCompileContext } from './context.ts';
import { emitRustExpr } from './expr.ts';
import { stripOuterParens } from './expr-ownership.ts';
import { rsType, typeSupportsOrd } from './types-state.ts';

function isScalarConstType(t: SemType): boolean {
  const u = unwrapType(t);
  return u.kind === 'bool' || u.kind === 'int' || (u.kind === 'refined' && u.base === 'int') || u.kind === 'unit';
}

function isStringConstType(t: SemType): boolean {
  const u = unwrapType(t);
  return u.kind === 'string' || (u.kind === 'refined' && u.base === 'string') || u.kind === 'atom';
}

function emitConstValueExpr(c: IrConst, ctx: RsCompileContext): string {
  const u = unwrapType(c.type);
  if (c.resolvedValue instanceof Uint8Array || u.kind === 'bytes') {
    useRuntime(ctx, 'CanonBytes');
    if (c.resolvedValue instanceof Uint8Array) {
      const elems = [...c.resolvedValue].map(b => `${b}u8`).join(', ');
      return `vec![${elems}]`;
    }
    return emitRustExpr(c.value, ctx);
  }
  if (isStringConstType(c.type) && typeof c.resolvedValue === 'string') {
    return rsStrLit(c.resolvedValue);
  }
  if (u.kind === 'int' || (u.kind === 'refined' && u.base === 'int')) {
    if (typeof c.resolvedValue === 'bigint' || typeof c.resolvedValue === 'number') {
      return `${c.resolvedValue}${ctx.intType}`;
    }
  }
  if (u.kind === 'bool' && typeof c.resolvedValue === 'boolean') {
    return c.resolvedValue ? 'true' : 'false';
  }
  return emitRustExpr(c.value, ctx);
}

/** Emits `[pub] const` declarations (`pub const` for scalars/`&str`, `LazyLock<T>` for heap types). */
export function emitRustConsts(lines: string[], irArea: IrArea, ctx: RsCompileContext): void {
  const consts = irArea.consts ?? [];
  if (consts.length === 0) return;
  lines.push('// --- Canon 0.10 constants ---');
  for (const c of consts) {
    const vis = c.isPub ? 'pub ' : 'pub(crate) ';
    const rsName = c.name.toUpperCase().replace(/[^A-Z0-9_]/g, '_');
    const expr = emitConstValueExpr(c, ctx);
    if (isScalarConstType(c.type)) {
      lines.push(`${vis}const ${rsName}: ${rsType(c.type, ctx)} = ${expr};`);
    } else if (isStringConstType(c.type)) {
      lines.push(`${vis}const ${rsName}: &str = ${expr};`);
    } else {
      const ty = rsType(c.type, ctx);
      lines.push(`${vis}static ${rsName}: std::sync::LazyLock<${ty}> = std::sync::LazyLock::new(|| ${expr});`);
    }
  }
  lines.push('');
}

/** Emits Rust structs, `project_<view>`, `to_wire_<view>`, and `to_json_<view>` for `IrView`s. */
export function emitRustViews(
  lines: string[],
  irArea: IrArea,
  ctx: RsCompileContext,
  meta: AppCodecMeta,
): void {
  const views = irArea.views ?? [];
  if (views.length === 0) return;
  lines.push('// --- Canon 0.10 policy-gated view projections ---');
  for (const view of views) {
    emitSingleRustView(lines, view, ctx, meta.areaCodec, meta);
  }
}

function collectChildEntityViewLookups(
  expr: IrExpr,
  ctx: RsCompileContext,
  out: Map<string, { readonly paramName: string; readonly rowType: string }>,
): void {
  if (expr.kind === 'call') {
    const tArea = expr.target.area ?? ctx.areaName;
    const rawTName = expr.target.name.startsWith('project_') ? expr.target.name.slice('project_'.length) : expr.target.name;
    const tAreaEnv = ctx.program.areas.get(tArea);
    const isView =
      tAreaEnv?.views?.has(expr.target.name) === true ||
      tAreaEnv?.types.get(expr.target.name)?.decl.kind === 'ViewDecl' ||
      tAreaEnv?.views?.has(rawTName) === true ||
      tAreaEnv?.types.get(rawTName)?.decl.kind === 'ViewDecl';
    if (isView && expr.args.length > 0) {
      const a0u = unwrapType(expr.args[0]!.type);
      if (a0u.kind === 'entity') {
        const k = typeKey(a0u.area, a0u.name);
        if (!out.has(k)) {
          const rowType = ctx.entityTables?.get(k)?.rowType ?? `${rsPascalName(a0u.area)}${rsPascalName(a0u.name)}Row`;
          out.set(k, { paramName: `${rsSnakeName(a0u.name)}_rows`, rowType });
        }
      }
    }
    for (const a of expr.args) collectChildEntityViewLookups(a, ctx, out);
    return;
  }
  switch (expr.kind) {
    case 'paren': collectChildEntityViewLookups(expr.inner, ctx, out); break;
    case 'labeled': collectChildEntityViewLookups(expr.expr, ctx, out); break;
    case 'unary': collectChildEntityViewLookups(expr.operand, ctx, out); break;
    case 'binary': collectChildEntityViewLookups(expr.left, ctx, out); collectChildEntityViewLookups(expr.right, ctx, out); break;
    case 'if':
      collectChildEntityViewLookups(expr.cond, ctx, out);
      collectChildEntityViewLookups(expr.thenExpr, ctx, out);
      collectChildEntityViewLookups(expr.elseExpr, ctx, out);
      break;
    case 'list_lit': case 'set_lit': case 'tuple_lit':
      for (const el of expr.elements) collectChildEntityViewLookups(el, ctx, out);
      break;
    default: break;
  }
}

function emitSingleRustView(
  lines: string[],
  view: IrView,
  ctx: RsCompileContext,
  areaCodec: CodecOptions,
  meta: AppCodecMeta,
): void {
  const vis = view.isPub ? 'pub ' : 'pub(crate) ';
  const viewTypeKey = typeKey(view.area, view.name);
  const alreadyEmittedType = ctx.rsNameByKey.has(viewTypeKey);
  const structName = ctx.rsNameByKey.get(viewTypeKey) ?? rsPascalName(view.name);
  const snake = rsSnakeName(view.name);
  const areaViewInfo = ctx.program.areas.get(view.area)?.views?.get(view.name);
  const areaViewTypeEntry = ctx.program.areas.get(view.area)?.types.get(view.name);
  const viewRecordU = areaViewTypeEntry ? unwrapType(areaViewTypeEntry.semType) : undefined;
  const realSourceType =
    areaViewInfo && unwrapType(areaViewInfo.sourceType).kind !== 'error' && unwrapType(areaViewInfo.sourceType).kind !== 'never'
      ? areaViewInfo.sourceType
      : view.sourceType;
  const fields: [string, SemType][] =
    viewRecordU?.kind === 'record'
      ? [...viewRecordU.fields.entries()]
      : view.outputFields.size > 0
        ? [...view.outputFields.entries()]
        : view.clauses.flatMap<[string, SemType]>(cl =>
            cl.kind === 'keep'
              ? [[cl.field, cl.type]]
              : cl.kind === 'redact'
                ? [[cl.field, cl.outType]]
                : cl.kind === 'compute'
                  ? [[cl.name, cl.type]]
                  : [],
          );
  const fieldTypeByName = new Map<string, SemType>(fields);
  const srcU = unwrapType(realSourceType);
  const srcEntKey = srcU.kind === 'entity' ? typeKey(srcU.area, srcU.name) : undefined;
  let srcRowType = srcEntKey ? ctx.entityTables?.get(srcEntKey)?.rowType : undefined;
  if (!srcRowType) {
    const srcAreaName = srcU.kind === 'entity' ? srcU.area : srcU.kind === 'record' ? srcU.area : undefined;
    const srcTypeName = srcU.kind === 'entity' ? srcU.name : srcU.kind === 'record' ? srcU.name : undefined;
    const srcEntry = srcAreaName && srcTypeName ? ctx.program.areas.get(srcAreaName)?.types.get(srcTypeName) : undefined;
    const entU = srcEntry ? unwrapType(srcEntry.semType) : srcU;
    if (entU.kind === 'entity' && srcTypeName) {
      const rowName = `${rsPascalName(srcAreaName ?? '')}${rsPascalName(srcTypeName)}Row`;
      srcRowType = rowName;
      const entFields = entU.fields ? [...entU.fields.entries()] : [];
      const rowFields = entFields.map(([fn, ft]) => `    pub ${escapeRustIdent(rsSnakeName(fn))}: ${rsType(ft.type, ctx)},`);
      const rowCanOrd = entFields.every(([, ft]) => typeSupportsOrd(ft.type));
      lines.push(
        `#[derive(${rowCanOrd ? 'Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Hash' : 'Debug, Clone, PartialEq'})]`,
        `${vis}struct ${rowName} {`,
        ...rowFields,
        '}',
        '',
      );
    } else if (srcU.kind === 'error' || srcU.kind === 'never') {
      const rowName = `${structName}InputRow`;
      srcRowType = rowName;
      const seenF = new Set<string>();
      const rowFields: string[] = [];
      const rowFieldTypes: SemType[] = [];
      for (const cl of view.clauses) {
        if (cl.kind === 'keep' && !seenF.has(cl.field)) {
          seenF.add(cl.field);
          const ft = fieldTypeByName.get(cl.field) ?? cl.type;
          rowFieldTypes.push(ft);
          rowFields.push(`    pub ${escapeRustIdent(rsSnakeName(cl.field))}: ${rsType(ft, ctx)},`);
        } else if (cl.kind === 'redact' && !seenF.has(cl.field)) {
          seenF.add(cl.field);
          const rawFt = fieldTypeByName.get(cl.field) ?? cl.outType;
          const fu = unwrapType(rawFt);
          const fTy = cl.shorthand && fu.kind === 'option' ? fu.elem : rawFt;
          rowFieldTypes.push(fTy);
          rowFields.push(`    pub ${escapeRustIdent(rsSnakeName(cl.field))}: ${rsType(fTy, ctx)},`);
        }
      }
      const rowCanOrd = rowFieldTypes.every(ft => typeSupportsOrd(ft));
      lines.push(
        `#[derive(${rowCanOrd ? 'Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Hash' : 'Debug, Clone, PartialEq'})]`,
        `${vis}struct ${rowName} {`,
        ...rowFields,
        '}',
        '',
      );
    }
  }
  const srcTy = srcRowType ?? rsType(realSourceType, ctx);
  const effCodec: CodecOptions = { ...areaCodec, ...(view.codecOpts ?? {}) };

  // 1. Output struct (skip when `#391` already registered the ViewDecl record in `area.types`).
  if (!alreadyEmittedType) {
    const viewCanOrd = fields.every(([, fType]) => typeSupportsOrd(fType));
    lines.push(`#[derive(${viewCanOrd ? 'Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Hash' : 'Debug, Clone, PartialEq'})]`);
    lines.push(`${vis}struct ${structName} {`);
    for (const [fName, fType] of fields) {
      lines.push(`    pub ${escapeRustIdent(rsSnakeName(fName))}: ${rsType(fType, ctx)},`);
    }
    lines.push('}', '');
  }

  // Collect any cross-entity child view lookups (e.g. PublicBundle calling PublicChild on a String handle).
  const childRowLookups = new Map<string, { readonly paramName: string; readonly rowType: string }>();
  for (const cl of view.clauses) {
    if (cl.kind === 'redact') {
      collectChildEntityViewLookups(cl.whenExpr, ctx, childRowLookups);
      collectChildEntityViewLookups(cl.thenExpr, ctx, childRowLookups);
      collectChildEntityViewLookups(cl.elseExpr, ctx, childRowLookups);
    } else if (cl.kind === 'compute') {
      collectChildEntityViewLookups(cl.expr, ctx, childRowLookups);
    }
  }
  const extraRowSigs = [...childRowLookups.values()].map(
    info => `${info.paramName}: &BTreeMap<String, ${info.rowType}>`,
  );
  // 2. Pure projector `project_<view>(self_: &SrcOrRow, ...params[, ..._rows]) -> <ViewName>`.
  const viewVars = new Map(ctx.vars);
  const viewVarTypes = new Map(ctx.varTypes);
  viewVars.set('self', 'self_');
  viewVarTypes.set('self', realSourceType);
  for (const p of view.params) {
    viewVars.set(p.name, escapeRustIdent(rsSnakeName(p.name)));
    viewVarTypes.set(p.name, p.type);
  }
  let viewEntityTables = ctx.entityTables;
  if (srcEntKey && ctx.entityTables) {
    const filtered = new Map(ctx.entityTables);
    filtered.delete(srcEntKey);
    viewEntityTables = filtered;
  }
  const viewEntityRowTables = new Map<string, string>();
  for (const [k, info] of childRowLookups) viewEntityRowTables.set(k, info.paramName);
  const viewCtx: RsCompileContext = {
    ...ctx,
    vars: viewVars,
    varTypes: viewVarTypes,
    entityTables: viewEntityTables,
    viewEntityRowTables,
  };

  const assigns: string[] = [];
  for (const clause of view.clauses) {
    if (clause.kind === 'drop') continue;
    if (clause.kind === 'keep') {
      const fRs = escapeRustIdent(rsSnakeName(clause.field));
      assigns.push(`        ${fRs}: self_.${fRs}.clone(),`);
    } else if (clause.kind === 'redact') {
      const fRs = escapeRustIdent(rsSnakeName(clause.field));
      const guardRs = stripOuterParens(emitRustExpr(clause.whenExpr, viewCtx));
      const thenRs = stripOuterParens(emitRustExpr(clause.thenExpr, viewCtx));
      const elseRs = stripOuterParens(emitRustExpr(clause.elseExpr, viewCtx));
      assigns.push(`        ${fRs}: if ${guardRs} { ${thenRs} } else { ${elseRs} },`);
    } else if (clause.kind === 'compute') {
      const fRs = escapeRustIdent(rsSnakeName(clause.name));
      const exprRs = stripOuterParens(emitRustExpr(clause.expr, viewCtx));
      assigns.push(`        ${fRs}: ${exprRs},`);
    }
  }

  const assignBody = assigns.join('\n');
  const paramSigs = view.params.map(p => {
    const pn = escapeRustIdent(rsSnakeName(p.name));
    const bare = pn.startsWith('r#') ? pn.slice(2) : pn;
    const used = new RegExp(`(?<![A-Za-z0-9_.])${bare.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![A-Za-z0-9_])`).test(assignBody);
    const display = used || bare.startsWith('_') ? pn : `_${bare}`;
    return `${display}: ${rsType(p.type, ctx)}`;
  });
  const allParams = [`self_: &${srcTy}`, ...paramSigs, ...extraRowSigs].join(', ');
  lines.push('#[must_use]');
  lines.push(`${vis}fn project_${snake}(${allParams}) -> ${structName} {`);

  lines.push(`    ${structName} {`);
  lines.push(...assigns);
  lines.push('    }');
  lines.push('}', '');

  // Build canonical view wire field plan from frozen Core helper (preserves explicit `keep x as x`, per-type codecs, boxed Option, omit mode).
  const fieldPlans = buildViewWirePlan(view, ctx.area, ctx.program, areaCodec, meta);
  const planByName = new Map(fieldPlans.map(fp => [fp.canonName, fp]));

  // 3. Outbound wire encoder (Gate #8: honors explicit alias, field_case, option:"omit" while keeping boxed Option<Option<T>> required!).
  useRuntime(ctx, 'WireValue');
  lines.push('#[must_use]');
  lines.push(`${vis}fn to_wire_${snake}(v: &${structName}) -> WireValue {`);
  lines.push('    let mut _entries: Vec<(String, WireValue)> = Vec::new();');
  for (const [fName, fType] of fields) {
    const fRs = escapeRustIdent(rsSnakeName(fName));
    const fp = planByName.get(fName);
    const wireName = fp?.wireName ?? fName;
    const baseFCodec = fp?.fieldCodec ?? effCodec;
    const fCodec = fp?.optionMode !== undefined ? { ...baseFCodec, option: fp.optionMode } : baseFCodec;
    const enc = emitEncodeExpr(fType, `&v.${fRs}`, ctx, fCodec);
    if (fp?.omitWhenNone === true) {
      lines.push(`    if let Some(_) = &v.${fRs} { _entries.push((String::from(${rsStrLit(wireName)}), ${enc})); }`);
    } else {
      lines.push(`    _entries.push((String::from(${rsStrLit(wireName)}), ${enc}));`);
    }
  }
  lines.push('    WireValue::Object(_entries)');
  lines.push('}', '');

  // 4. Inbound wire decoder (`from_wire_<view>` / `from_json_<view>` — validates omit, boxed Option<Option<T>>, Bytes, Decimal, refinements).
  useRuntime(ctx, 'DecodeError', 'DecodeResult');
  lines.push(`${vis}fn from_wire_${snake}(w: &WireValue, path: &str) -> DecodeResult<${structName}> {`);
  lines.push('    let entries = match w { WireValue::Object(es) => es, _ => return Err(DecodeError::new(path, "expected_object", "expected view object")) };');
  const strictExtra = (effCodec.extra_keys ?? 'reject') === 'reject';
  const fEntries = fields.map(([fName, fType], idx) => {
    const fp = planByName.get(fName);
    const baseFCodec = fp?.fieldCodec ?? effCodec;
    return {
      fName,
      fType,
      fRs: escapeRustIdent(rsSnakeName(fName)),
      wireName: fp?.wireName ?? fName,
      fCodec: fp?.optionMode !== undefined ? { ...baseFCodec, option: fp.optionMode } : baseFCodec,
      isOmitOpt: fp?.omitWhenNone === true,
      optVar: `_vf_${idx}`,
    };
  });
  for (const fe of fEntries) {
    lines.push(`    let mut ${fe.optVar}: Option<&WireValue> = None;`);
  }
  lines.push('    for (k, v) in entries {');
  lines.push('        match k.as_str() {');
  for (const fe of fEntries) {
    lines.push(`            ${rsStrLit(fe.wireName)} => { if ${fe.optVar}.is_some() { return Err(DecodeError::new(path, "duplicate_key", ${rsStrLit(`duplicate field ${fe.wireName}`)})); } ${fe.optVar} = Some(v); },`);
  }
  lines.push(strictExtra ? '            _ => return Err(DecodeError::new(path, "extra_key", format!("unexpected view field: {k}"))),' : '            _ => {},');
  lines.push('        }');
  lines.push('    }');
  const decodedAssigns: string[] = [];
  for (const fe of fEntries) {
    const fp = `&(if path.is_empty() { ${rsStrLit(fe.wireName)}.to_string() } else { format!("{}.${fe.wireName}", path) })`;
    const dec = emitDecodeExpr(fe.fType, '_wv', fp, ctx, fe.fCodec, viewTypeKey);
    if (fe.isOmitOpt) {
      decodedAssigns.push(`        ${fe.fRs}: match ${fe.optVar} { None => None, Some(_wv) => ${dec} },`);
    } else {
      decodedAssigns.push(`        ${fe.fRs}: { let _wv = ${fe.optVar}.ok_or_else(|| DecodeError::new(path, "missing_field", ${rsStrLit(`missing view field ${fe.wireName}`)}))?; ${dec} },`);
    }
  }
  lines.push(`    Ok(${structName} {`);
  lines.push(...decodedAssigns);
  lines.push('    })');
  lines.push('}', '');

  lines.push(`${vis}fn from_json_${snake}(input: &str) -> DecodeResult<${structName}> {`);
  lines.push('    let w = WireValue::parse_json(input)?;');
  lines.push(`    from_wire_${snake}(&w, "$")`);
  lines.push('}', '');

  lines.push('#[must_use]');
  lines.push(`${vis}fn to_json_${snake}(v: &${structName}) -> String {`);
  lines.push(`    to_wire_${snake}(v).to_json_string()`);
  lines.push('}', '');

  // 5. Real Gate #8 twin-world 2-safety check calling actual `project_<view>` + `to_wire_<view>`.
  const srcTypeEntry =
    (srcU.kind === 'entity' || srcU.kind === 'record') && srcU.area && srcU.name
      ? ctx.program.areas.get(srcU.area)?.types.get(srcU.name)
      : undefined;
  const srcSemU = srcTypeEntry ? unwrapType(srcTypeEntry.semType) : srcU;
  const srcFieldsList: [string, SemType][] =
    srcSemU.kind === 'record'
      ? [...srcSemU.fields.entries()]
      : srcSemU.kind === 'entity'
        ? [...srcSemU.fields.entries()].map(([fn, fe]) => [fn, fe.type])
        : [];
  if (childRowLookups.size === 0) {
    emitRealView2SafetyFn(lines, view, snake, srcTy, srcFieldsList, ctx, viewCtx);
  }
}

export interface RsSampleExprOptions {
  readonly resolveEnumName: (u: Extract<SemType, { kind: 'enum' | 'subset' | 'lattice' }>) => string;
  readonly genBool: (rngVar: string) => string;
  readonly genIntRange: (rngVar: string, lo: number, hi: number) => string;
  readonly genString: (rngVar: string, lo: number, hi: number, unbounded: boolean) => string;
  readonly genBytes: (rngVar: string, lo: number, hi: number) => string;
  readonly genIndex: (rngVar: string, len: number) => string;
  readonly onDecimal?: (rngVar: string, scale: number) => string | null;
}

/** Shared Rust RNG sampling expression builder used by both `check_view_2safety_*` and adapter/concurrency harnesses. */
export function buildRsTypeSampleExpr(
  t: SemType,
  rngVar: string,
  opts: RsSampleExprOptions,
  defaultIntBound: number,
  maxBytesHi: number,
  depth = 0,
): string | null {
  if (depth > 3) return null;
  const u = unwrapType(t);
  switch (u.kind) {
    case 'bool': return opts.genBool(rngVar);
    case 'int': return opts.genIntRange(rngVar, -defaultIntBound, defaultIntBound);
    case 'refined': {
      if (u.base === 'int') {
        const lo = u.min !== undefined && Number.isFinite(u.min) ? Number(u.min) : -defaultIntBound;
        const hi = u.max !== undefined && Number.isFinite(u.max) ? Number(u.max) : defaultIntBound;
        return opts.genIntRange(rngVar, lo, hi);
      }
      const lo = u.min !== undefined && Number.isFinite(u.min) ? Math.max(0, Math.min(u.min, 8)) : 0;
      const hi = u.max !== undefined && Number.isFinite(u.max) ? Math.max(lo, Math.min(u.max, 12)) : Math.max(lo, 8);
      return opts.genString(rngVar, lo, hi, false);
    }
    case 'string':
      return opts.genString(rngVar, 0, 8, true);
    case 'bytes': {
      const lo = u.lenBounds?.min !== undefined && Number.isFinite(u.lenBounds.min) ? Math.max(0, u.lenBounds.min) : 0;
      const hi = u.lenBounds?.max !== undefined && Number.isFinite(u.lenBounds.max) ? Math.max(lo, Math.min(u.lenBounds.max, maxBytesHi)) : Math.max(lo, 8);
      return opts.genBytes(rngVar, lo, hi);
    }
    case 'enum': case 'subset': case 'lattice': {
      if (u.members.length === 0) return null;
      const eName = opts.resolveEnumName(u);
      const variants = u.members.map(m => `${eName}::${rsPascalName(m)}`);
      return `match ${opts.genIndex(rngVar, variants.length)} { ${variants.map((v, i) => `${i} => ${v},`).join(' ')} _ => unreachable!() }`;
    }
    case 'option': {
      const inner = buildRsTypeSampleExpr(u.elem, rngVar, opts, defaultIntBound, maxBytesHi, depth + 1);
      return inner ? `if ${opts.genBool(rngVar)} { Some(${inner}) } else { None }` : null;
    }
    case 'decimal':
      return opts.onDecimal ? opts.onDecimal(rngVar, u.scale ?? 2) : null;
    default:
      return null;
  }
}

function rngExprForSemTypeRs(t: SemType, rngVar: string, ctx: RsCompileContext): string | null {
  return buildRsTypeSampleExpr(
    t,
    rngVar,
    {
      resolveEnumName: u => ctx.rsNameByKey.get(typeKey(u.area, u.name)) ?? rsPascalName(u.name),
      genBool: r => `${r}.next_bool()`,
      genIntRange: (r, lo, hi) => `${r}.next_i64_range(${lo}, ${hi})`,
      genString: (r, lo, hi, unbounded) =>
        unbounded
          ? `{ let _n = ${r}.next_range(8); (0.._n).map(|_| (b'a' + (${r}.next_range(26) as u8)) as char).collect::<String>() }`
          : `{ let _n = ${r}.next_i64_range(${lo}, ${hi}) as usize; (0.._n).map(|_| (b'a' + (${r}.next_range(26) as u8)) as char).collect::<String>() }`,
      genBytes: (r, lo, hi) =>
        `{ let _n = ${r}.next_i64_range(${lo}, ${hi}) as usize; (0.._n).map(|_| (${r}.next_u64() & 0xFF) as u8).collect::<Vec<u8>>() }`,
      genIndex: (r, len) => `${r}.next_range(${len})`,
      onDecimal: (r, scale) => {
        useRuntime(ctx, 'CanonDecimal');
        return `CanonDecimal::new(${r}.next_i64_range(-1000, 1000) as i128, ${scale}u8).unwrap()`;
      },
    },
    100,
    16,
  );
}

/**
 * Emits a REAL Gate #8 twin-world 2-safety verifier inside `<area>.canon.rs` calling the
 * actual generated `project_<view>` and `to_wire_<view>` functions (zero tautological stubs).
 */
function emitRealView2SafetyFn(
  lines: string[],
  view: IrView,
  snake: string,
  srcTy: string,
  srcFields: readonly [string, SemType][],
  ctx: RsCompileContext,
  viewCtx: RsCompileContext,
): void {
  if (!view.isPub || srcFields.length === 0) return;
  const paramGens = view.params.map(p => ({ name: escapeRustIdent(rsSnakeName(p.name)), gen: rngExprForSemTypeRs(p.type, '_rng', ctx) }));
  const fieldGens = srcFields.map(([fn, ft]) => ({ fn, rs: escapeRustIdent(rsSnakeName(fn)), gen: rngExprForSemTypeRs(ft, '_rng', ctx) }));
  if (paramGens.some(p => p.gen === null) || fieldGens.some(f => f.gen === null)) return;
  const droppedSet = new Set(view.clauses.filter(c => c.kind === 'drop').map(c => c.field));
  const redactGuards = new Map<string, string>();
  for (const c of view.clauses) {
    if (c.kind === 'redact') {
      const guardExpr = emitRustExpr(c.whenExpr, viewCtx);
      const selfBind = /\bself_\b/.test(guardExpr) ? 'let self_ = &_w1; ' : '';
      redactGuards.set(c.field, selfBind ? `{ ${selfBind}${guardExpr} }` : guardExpr);
    }
  }
  const declassChecks = (view.declassifyExprs ?? []).map(d => {
    const dcExpr = emitRustExpr(d.expr, viewCtx);
    const self1 = /\bself_\b/.test(dcExpr) ? `{ let self_ = &_w1; ${dcExpr} }` : dcExpr;
    const self2 = /\bself_\b/.test(dcExpr) ? `{ let self_ = &_w2; ${dcExpr} }` : dcExpr;
    return `        if ${self1} != ${self2} { continue; }`;
  });
  useRuntime(ctx, 'CanonRng', 'WireValue');
  lines.push(
    `/// Real Gate #8 twin-world 2-safety check invoking \`project_${snake}\` and \`to_wire_${snake}\`.`,
    `pub fn check_view_2safety_${snake}(seed: u64, runs: u64) -> Result<u64, String> {`,
    '    let mut _rng = CanonRng::seeded(seed);',
    '    let mut _checked: u64 = 0;',
    '    for _run in 0..runs {',
    ...paramGens.map(p => `        let ${p.name} = ${p.gen};`),
    `        let _w1 = ${srcTy} {`,
    ...fieldGens.map(f => `            ${f.rs}: ${f.gen},`),
    '        };',
    `        let _w2 = ${srcTy} {`,
    ...fieldGens.map(f => {
      if (droppedSet.has(f.fn)) return `            ${f.rs}: ${f.gen},`;
      const rg = redactGuards.get(f.fn);
      if (rg !== undefined) {
        return `            ${f.rs}: if ${stripOuterParens(rg)} { _w1.${f.rs}.clone() } else { ${f.gen} },`;
      }
      return `            ${f.rs}: _w1.${f.rs}.clone(),`;
    }),
    '        };',
    ...declassChecks,
    `        let _p1 = project_${snake}(&_w1${paramGens.length > 0 ? `, ${paramGens.map(p => `${p.name}.clone()`).join(', ')}` : ''});`,
    `        let _p2 = project_${snake}(&_w2${paramGens.length > 0 ? `, ${paramGens.map(p => `${p.name}.clone()`).join(', ')}` : ''});`,
    `        if to_wire_${snake}(&_p1) != to_wire_${snake}(&_p2) {`,
    `            return Err(format!("Gate #8 2-safety violation in view ${view.name} at run {_run}"));`,
    '        }',
    '        _checked += 1;',
    '    }',
    '    Ok(_checked)',
    '}',
    '',
  );
}

/** Emits Gate #8 2-safety helper into standalone `<area>.oracle.canon.rs` (no tautological stub!). */
export function emitRustViewSafetyProbes(irArea: IrArea): string[] {
  const views = (irArea.views ?? []).filter(v => v.isPub);
  if (views.length === 0) return [];
  const lines: string[] = ['// --- Gate #8: 2-safety view non-interference helpers ---'];
  for (const view of views) {
    const snake = rsSnakeName(view.name);
    lines.push(
      `pub fn verify_view_2safety_${snake}<T>(`,
      '    project_w1: impl FnOnce() -> T,',
      '    project_w2: impl FnOnce() -> T,',
      '    to_wire: impl Fn(&T) -> WireValue,',
      ') -> bool {',
      '    let w1 = project_w1();',
      '    let w2 = project_w2();',
      '    to_wire(&w1) == to_wire(&w2)',
      '}',
      '',
    );
  }
  return lines;
}
