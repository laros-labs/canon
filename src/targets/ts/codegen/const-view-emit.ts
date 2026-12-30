/**
 * Canon 0.10 TypeScript codegen helpers for `[pub] const` and policy-gated `view` projections.
 *
 * Separates internal canonical views (`_O_<View>` / `fn_project_<View>`, used by
 * internal rules and child-view composition) from public wire-facing views
 * (`export interface <View>` / `encode_<View>_wire` / `project_<View>`), matching
 * the `pub rule` / `fn_<rule>` architecture and Gate #8 non-interference invariants.
 */

import { toCamelFunctionName } from '../../../core/config-codegen.ts';
import { resolveFieldOptionMode, resolveWireFieldName, type CodecOptions } from '../../../core/config-codec.ts';
import { needsBoxedOption } from '../../../core/ir/canonical.ts';
import { buildProgramExternDepPlan, externGuardWrapExpr, externsParamTypeTs } from '../../../core/glue/extern-deps.ts';
import { buildViewWirePlan } from '../../../core/ir/view-wire-plan.ts';
import type { IrView, IrViewClause } from '../../../core/ir/types-v010.ts';
import type { IrExpr } from '../../../core/ir/types.ts';
import { unwrapType, type SemType } from '../../../core/types.ts';
import { codecForType, compileCodecConvertExpr, wireTypeTS, wireOptionSuffix, type AppCodecMeta } from './app-codec.ts';
import { isWireFieldRequired } from './app-codec-wire.ts';
import { tsTypePropKey } from './app-rewrite.ts';
import { emitTsConstDecls } from './const-emit.ts';
import { cloneCompileCtx, type CompileContext } from './context.ts';
import { compileIrExpr } from './expr.ts';
import { resolveTypeNameTS, sanitizeIdent } from './names.ts';
import { applyZodOptionCombinator, emitZodTypeExpr, type ZodEmitState } from './zod-types.ts';
import type { AreaEnv, ProgramEnv } from '../../../core/env.ts';

export { emitTsConstDecls };

function rewriteSelfEntityFields(expr: IrExpr): IrExpr {
  switch (expr.kind) {
    case 'field':
      if (expr.targetKind === 'entity' && (expr.target.kind === 'self' || (expr.target.kind === 'local' && expr.target.name === 'self'))) {
        const { targetName: _tn, targetArea: _ta, ...rest } = expr;
        return { ...rest, targetKind: 'record' };
      }
      return { ...expr, target: rewriteSelfEntityFields(expr.target) };
    case 'unary':
      return { ...expr, operand: rewriteSelfEntityFields(expr.operand) };
    case 'binary':
      return { ...expr, left: rewriteSelfEntityFields(expr.left), right: rewriteSelfEntityFields(expr.right) };
    case 'if':
      return {
        ...expr,
        cond: rewriteSelfEntityFields(expr.cond),
        thenExpr: rewriteSelfEntityFields(expr.thenExpr),
        elseExpr: rewriteSelfEntityFields(expr.elseExpr),
      };
    case 'paren':
      return { ...expr, inner: rewriteSelfEntityFields(expr.inner) };
    case 'labeled':
      return { ...expr, expr: rewriteSelfEntityFields(expr.expr) };
    case 'builtin':
      return { ...expr, args: expr.args.map(rewriteSelfEntityFields) };
    case 'call':
      return { ...expr, args: expr.args.map(rewriteSelfEntityFields) };
    case 'let':
      return { ...expr, value: rewriteSelfEntityFields(expr.value), body: rewriteSelfEntityFields(expr.body) };
    case 'match':
      return {
        ...expr,
        scrutinee: rewriteSelfEntityFields(expr.scrutinee),
        arms: expr.arms.map(a => ({ ...a, expr: rewriteSelfEntityFields(a.expr) })),
      };
    case 'list_lit':
    case 'set_lit':
    case 'tuple_lit':
      return { ...expr, elements: expr.elements.map(rewriteSelfEntityFields) };
    case 'record_lit':
      return { ...expr, fields: expr.fields.map(f => ({ ...f, value: rewriteSelfEntityFields(f.value) })) };
    case 'record_update':
      return {
        ...expr,
        target: rewriteSelfEntityFields(expr.target),
        fields: expr.fields.map(f => ({ ...f, value: rewriteSelfEntityFields(f.value) })),
      };
    case 'tuple_proj':
      return { ...expr, target: rewriteSelfEntityFields(expr.target) };
    case 'quantified':
      return { ...expr, iter: rewriteSelfEntityFields(expr.iter), body: rewriteSelfEntityFields(expr.body) };
    default:
      return expr;
  }
}

function entityRowTypeTS(ent: Extract<SemType, { kind: 'entity' }>, ctx: CompileContext): string {
  const fields = [...ent.fields.entries()]
    .filter(([, f]) => f.isGhost !== true)
    .map(([fn, f]) => `${tsTypePropKey(fn)}: ${resolveTypeNameTS(f.type, ctx)}`);
  return `{ readonly ${fields.join('; readonly ')} }`;
}

function recordHasEntityField(u: Extract<SemType, { kind: 'record' }>): boolean {
  for (const ft of u.fields.values()) {
    if (unwrapType(ft).kind === 'entity') return true;
  }
  return false;
}

function viewInternalSourceTypeTS(srcType: SemType, oracleCtx: CompileContext): string {
  const u = unwrapType(srcType);
  if (u.kind === 'entity') return entityRowTypeTS(u, oracleCtx);
  if (u.kind === 'record' && recordHasEntityField(u)) {
    const fields = [...u.fields.entries()].map(([fn, ft]) => {
      const fu = unwrapType(ft);
      return `${tsTypePropKey(fn)}: ${fu.kind === 'entity' ? entityRowTypeTS(fu, oracleCtx) : resolveTypeNameTS(ft, oracleCtx)}`;
    });
    return `{ readonly ${fields.join('; readonly ')} }`;
  }
  return resolveTypeNameTS(srcType, oracleCtx);
}

function viewWireKey(cl: Exclude<IrViewClause, { kind: 'drop' }>, opts?: CodecOptions): string {
  const canonName = cl.kind === 'compute' ? cl.name : cl.field;
  // Preserve explicit `keep foo as bar` overrides verbatim; otherwise apply `field_case`.
  if (cl.wireName !== canonName) return cl.wireName;
  return resolveWireFieldName(canonName, opts);
}

function viewOutputWireTypeTS(ft: SemType, wireCtx: CompileContext, vOpts: CodecOptions, meta?: AppCodecMeta): string {
  const u = unwrapType(ft);
  if (u.kind === 'option') {
    const boxed = needsBoxedOption(u.elem);
    if (boxed) {
      return `({ readonly tag: "none" } | { readonly tag: "some"; readonly value: ${viewOutputWireTypeTS(u.elem, wireCtx, { ...vOpts, option: 'null' }, meta)} })`;
    }
    const mode = vOpts.option ?? 'null';
    return `(${viewOutputWireTypeTS(u.elem, wireCtx, vOpts, meta)}${wireOptionSuffix(mode)})`;
  }
  if (
    meta !== undefined &&
    (u.kind === 'record' || u.kind === 'enum' || u.kind === 'union' || u.kind === 'lattice' || u.kind === 'subset')
  ) {
    return wireTypeTS(ft, wireCtx, vOpts, false, meta);
  }
  return wireTypeTS(ft, wireCtx, vOpts, false, meta);
}

function viewOutputFromInternalExpr(
  expr: string,
  ft: SemType,
  wireCtx: CompileContext,
  oracleCtx: CompileContext,
  vOpts: CodecOptions,
  meta: AppCodecMeta,
): string {
  const u = unwrapType(ft);
  if (u.kind === 'option') {
    if (needsBoxedOption(u.elem)) {
      const innerConv = viewOutputFromInternalExpr('_o.value', u.elem, wireCtx, oracleCtx, { ...vOpts, option: 'null' }, meta);
      return `((_o) => _o.tag === "none" ? { tag: "none" as const } : { tag: "some" as const, value: ${innerConv} })(${expr})`;
    }
    const mode = vOpts.option ?? 'null';
    const noneToUndef = mode === 'undefined' || mode === 'omit';
    const innerConv = viewOutputFromInternalExpr('_ov', u.elem, wireCtx, oracleCtx, vOpts, meta);
    if (innerConv !== '_ov') {
      const noneVal = noneToUndef ? 'undefined' : '_ov';
      return `((_ov) => _ov === null || _ov === undefined ? ${noneVal} : ${innerConv})(${expr})`;
    }
    return noneToUndef ? `((${expr}) ?? undefined)` : expr;
  }
  if (u.kind === 'list') {
    const elConv = viewOutputFromInternalExpr('_el', u.elem, wireCtx, oracleCtx, vOpts, meta);
    return elConv === '_el' ? expr : `(${expr}).map((_el) => ${elConv})`;
  }
  if (u.kind === 'set') {
    const elConv = viewOutputFromInternalExpr('_el', u.elem, wireCtx, oracleCtx, vOpts, meta);
    return elConv === '_el' ? `Array.from(${expr})` : `Array.from(${expr}).map((_el) => ${elConv})`;
  }
  if (u.kind === 'map') {
    const kConv = viewOutputFromInternalExpr('_mk', u.key, wireCtx, oracleCtx, vOpts, meta);
    const vConv = viewOutputFromInternalExpr('_mv', u.value, wireCtx, oracleCtx, vOpts, meta);
    return kConv === '_mk' && vConv === '_mv' ? expr : `(${expr}).map(([_mk, _mv]) => [${kConv}, ${vConv}] as const)`;
  }
  if (u.kind === 'tuple') {
    const elConvs = u.elems.map((et, i) => viewOutputFromInternalExpr(`_tv[${i}]`, et, wireCtx, oracleCtx, vOpts, meta));
    const unchanged = elConvs.every((c, i) => c === `_tv[${i}]`);
    return unchanged ? expr : `((_tv) => [${elConvs.join(', ')}] as const)(${expr})`;
  }
  if (u.kind === 'record' && u.area !== undefined && u.name !== undefined) {
    const ownerArea = u.area === wireCtx.area.areaName ? wireCtx.area : wireCtx.program.areas.get(u.area);
    if (ownerArea?.views?.has(u.name)) {
      const encName =
        u.area === wireCtx.area.areaName
          ? sanitizeIdent(u.name)
          : (wireCtx.tsNameByKey.get(`${u.area}::${u.name}`) ?? sanitizeIdent(u.name));
      return `encode_${encName}_wire(${expr})`;
    }
  }
  return compileCodecConvertExpr(expr, ft, wireCtx, meta, vOpts, 'from', oracleCtx);
}

function buildViewWireEncoderLines(
  v: IrView,
  vName: string,
  oName: string,
  wireCtx: CompileContext,
  oracleCtx: CompileContext,
  vOpts: CodecOptions,
  meta: AppCodecMeta,
): { readonly wireFieldLines: readonly string[]; readonly lines: readonly string[] } {
  const wireFieldLines: string[] = [];
  const encPropStmts: string[] = [];
  const encPropEntries: string[] = [];
  for (const field of buildViewWirePlan(v, wireCtx.area, wireCtx.program, vOpts, meta)) {
    const cKey = tsTypePropKey(field.canonName);
    const wKey = tsTypePropKey(field.wireName);
    const ft = field.type;
    const fOpts: CodecOptions = { ...field.fieldCodec, option: field.optionMode };
    const isOpt = unwrapType(ft).kind === 'option' && !field.isBoxedOption;
    const optMark = isOpt && !isWireFieldRequired(true, field.optionMode, false, false) ? '?' : '';
    wireFieldLines.push(`  readonly ${wKey}${optMark}: ${viewOutputWireTypeTS(ft, wireCtx, fOpts, meta)};`);
    const conv = viewOutputFromInternalExpr(`v.${cKey}`, ft, wireCtx, oracleCtx, fOpts, meta);
    if (field.omitWhenNone) {
      encPropStmts.push(`  { const _ov = ${conv}; if (_ov !== undefined && _ov !== null) _out[${JSON.stringify(field.wireName)}] = _ov; }`);
    } else {
      encPropEntries.push(`    ${wKey}: ${conv},`);
    }
  }
  const lines: string[] = [
    `export interface ${vName} {`,
    ...wireFieldLines,
    '}',
    `export function encode_${vName}_wire(v: ${oName}): ${vName} {`,
  ];
  if (encPropStmts.length > 0) {
    const mutFields = wireFieldLines.map(fl => fl.replace(/^ {2}readonly /, ''));
    lines.push(`  const _out: { ${mutFields.join(' ')} } = {`);
    lines.push(...encPropEntries.map(e => `  ${e}`));
    lines.push('  };');
    lines.push(...encPropStmts);
    lines.push('  return _out;');
  } else {
    lines.push('  return {');
    lines.push(...encPropEntries);
    lines.push('  };');
  }
  lines.push('}');
  const camelEnc = toCamelFunctionName(`encode_${vName}_wire`);
  if (camelEnc !== `encode_${vName}_wire`) {
    lines.push(`export const ${camelEnc} = encode_${vName}_wire;`);
  }
  return { wireFieldLines, lines };
}

function buildInternalViewFieldLines(v: IrView, oracleCtx: CompileContext): string[] {
  const fieldLines: string[] = [];
  for (const cl of v.clauses) {
    if (cl.kind === 'drop') continue;
    const cKey = tsTypePropKey(cl.kind === 'compute' ? cl.name : cl.field);
    const ft = cl.kind === 'keep' ? cl.type : cl.kind === 'redact' ? cl.outType : cl.type;
    fieldLines.push(`  readonly ${cKey}: ${resolveTypeNameTS(ft, oracleCtx)};`);
  }
  return fieldLines;
}

function buildInternalViewProjectFnLines(
  v: IrView,
  vName: string,
  oName: string,
  oracleCtx: CompileContext,
  exported = true,
): readonly string[] {
  const srcU = unwrapType(v.sourceType);
  const isEntSrc = srcU.kind === 'entity';
  const intSrcTs = viewInternalSourceTypeTS(v.sourceType, oracleCtx);
  const paramEntries = v.params.map(p => ({
    canonName: p.name,
    tsName: `v_${sanitizeIdent(p.name)}`,
    intType: resolveTypeNameTS(p.type, oracleCtx),
  }));
  const varMap = new Map<string, string>([['self', 'self']]);
  for (const pe of paramEntries) varMap.set(pe.canonName, pe.tsName);
  const ownerAreas =
    oracleCtx.externDepPlan !== undefined
      ? (buildProgramExternDepPlan(oracleCtx.program).get(v.area)?.ownerAreasForDecl(v.name) ?? [])
      : [];
  const vOracleCtx = cloneCompileCtx(oracleCtx, {
    vars: varMap,
    selfType: v.sourceType,
    activeExternVar: ownerAreas.length > 0 ? '_externs' : undefined,
    activeExternOwners: ownerAreas.length > 0 ? ownerAreas : undefined,
  });
  const normExpr = (e: IrExpr): string => compileIrExpr(isEntSrc ? rewriteSelfEntityFields(e) : e, vOracleCtx);
  const intParamParts = [`self: ${intSrcTs}`, ...paramEntries.map(p => `${p.tsName}: ${p.intType}`)];
  if (ownerAreas.length > 0) intParamParts.push(`_externs: ${externsParamTypeTs(ownerAreas)}`);
  const intParamSig = intParamParts.join(', ');
  const exp = exported ? 'export ' : '';
  const lines: string[] = [`${exp}function fn_project_${vName}(${intParamSig}): ${oName} {`, '  return {'];
  for (const cl of v.clauses) {
    if (cl.kind === 'drop') continue;
    const cKey = tsTypePropKey(cl.kind === 'compute' ? cl.name : cl.field);
    if (cl.kind === 'keep') {
      lines.push(`    ${cKey}: self.${sanitizeIdent(cl.field)},`);
    } else if (cl.kind === 'redact') {
      const redactVarMap = new Map(varMap);
      redactVarMap.set(cl.field, `self.${sanitizeIdent(cl.field)}`);
      const redactCtx = cloneCompileCtx(vOracleCtx, { vars: redactVarMap });
      const resolveBareRedactField = (e: IrExpr): IrExpr => {
        if (e.kind === 'unresolved' && e.segments.length === 1 && e.segments[0] === cl.field) {
          return { kind: 'local', name: cl.field, type: cl.outType, span: e.span };
        }
        if (e.kind === 'paren') return { ...e, inner: resolveBareRedactField(e.inner) };
        if (e.kind === 'labeled') return { ...e, expr: resolveBareRedactField(e.expr) };
        return e;
      };
      const normRedactExpr = (e: IrExpr): string =>
        compileIrExpr(isEntSrc ? rewriteSelfEntityFields(resolveBareRedactField(e)) : resolveBareRedactField(e), redactCtx);
      lines.push(`    ${cKey}: (${normExpr(cl.whenExpr)}) ? (${normRedactExpr(cl.thenExpr)}) : (${normExpr(cl.elseExpr)}),`);
    } else {
      lines.push(`    ${cKey}: ${normExpr(cl.expr)},`);
    }
  }
  lines.push('  };', '}');
  return lines;
}

/** Emits tree-shakable internal view interfaces and `fn_project_<View>` functions for oracle codegen. */
export function emitTsOracleViewItems(
  views: readonly IrView[],
  oracleCtx: CompileContext,
  existingTypeKeys?: ReadonlySet<string>,
): readonly { readonly exported: boolean; readonly name: string; readonly lines: readonly string[] }[] {
  const items: { readonly exported: boolean; readonly name: string; readonly lines: readonly string[] }[] = [];
  const seen = new Set<string>();
  for (const v of views) {
    const vKey = `${v.area}::${v.name}`;
    if (seen.has(vKey)) continue;
    seen.add(vKey);
    const isLocal = v.area === oracleCtx.area.areaName;
    const vName = isLocal ? sanitizeIdent(v.name) : (oracleCtx.tsNameByKey.get(vKey)?.replace(/^_O_/, '') ?? sanitizeIdent(v.name));
    const oName = oracleCtx.tsNameByKey.get(vKey) ?? vName;
    const exp = isLocal && v.isPub;
    if (existingTypeKeys === undefined || !existingTypeKeys.has(vKey)) {
      items.push({
        exported: exp,
        name: oName,
        lines: [`${exp ? 'export ' : ''}interface ${oName} {`, ...buildInternalViewFieldLines(v, oracleCtx), '}'],
      });
    }
    items.push({ exported: exp, name: `fn_project_${vName}`, lines: buildInternalViewProjectFnLines(v, vName, oName, oracleCtx, exp) });
  }
  return items;
}

/** Emits TypeScript wire interface + encoder (and optional `fn_project_`) for cross-area views referenced in inline output. */
export function emitTsCrossAreaViewDecls(
  views: readonly { readonly view: IrView; readonly includeFnProject: boolean }[],
  wireCtx: CompileContext,
  oracleCtx: CompileContext,
  meta: AppCodecMeta,
  baseOpts: CodecOptions,
): readonly string[] {
  const lines: string[] = [];
  for (const { view: v, includeFnProject } of views) {
    const vKey = `${v.area}::${v.name}`;
    const vName = wireCtx.tsNameByKey.get(vKey) ?? sanitizeIdent(v.name);
    const oName = oracleCtx.tsNameByKey.get(vKey) ?? `_O_${vName}`;
    const vOpts: CodecOptions = v.codecOpts !== undefined ? { ...baseOpts, ...v.codecOpts } : baseOpts;
    if (includeFnProject) {
      lines.push(...buildInternalViewProjectFnLines(v, vName, oName, oracleCtx, true));
    }
    lines.push(...buildViewWireEncoderLines(v, vName, oName, wireCtx, oracleCtx, vOpts, meta).lines);
    lines.push('');
  }
  return lines;
}

export interface EmitTsViewsOptions {
  readonly oracleCtx?: CompileContext;
  readonly meta?: AppCodecMeta;
  readonly baseOpts?: CodecOptions;
}

/** Emits internal `_O_<View>` / `fn_project_<View>` and public wire `<View>` / `encode_<View>_wire` / `project_<View>`. */
export function emitTsViewDecls(
  views: readonly IrView[] | undefined,
  wireCtx: CompileContext,
  functionCase: 'snake' | 'camel' = 'snake',
  allowedNames?: ReadonlySet<string>,
  optsOrBase?: CodecOptions | EmitTsViewsOptions,
): readonly string[] {
  if (views === undefined || views.length === 0) return [];
  const extra: EmitTsViewsOptions =
    optsOrBase !== undefined && ('oracleCtx' in optsOrBase || 'meta' in optsOrBase || 'baseOpts' in optsOrBase)
      ? (optsOrBase as EmitTsViewsOptions)
      : { ...(optsOrBase !== undefined ? { baseOpts: optsOrBase as CodecOptions } : {}) };
  const oracleCtx = extra.oracleCtx ?? wireCtx;
  const meta: AppCodecMeta = extra.meta ?? { areaCodec: extra.baseOpts ?? {}, byTypeName: new Map(), byAreaName: new Map() };
  const baseOpts = extra.baseOpts ?? meta.areaCodec;
  const lines: string[] = [];

  for (const v of views) {
    if (allowedNames !== undefined && !allowedNames.has(v.name)) continue;
    const vName = sanitizeIdent(v.name);
    const oName = `_O_${vName}`;
    const vOpts: CodecOptions = v.codecOpts !== undefined ? { ...baseOpts, ...v.codecOpts } : baseOpts;
    const srcU = unwrapType(v.sourceType);
    const isEntSrc = srcU.kind === 'entity';
    const isRecWithEnt = srcU.kind === 'record' && recordHasEntityField(srcU);
    const useInternalSrcForPublic = isEntSrc || isRecWithEnt;
    const intSrcTs = viewInternalSourceTypeTS(v.sourceType, oracleCtx);
    const wireSrcTs = useInternalSrcForPublic ? intSrcTs : wireTypeTS(v.sourceType, wireCtx, vOpts, false, meta);

    const paramEntries = v.params.map(p => ({
      canonName: p.name,
      tsName: `v_${sanitizeIdent(p.name)}`,
      intType: resolveTypeNameTS(p.type, oracleCtx),
      wireType: wireTypeTS(p.type, wireCtx, vOpts, false, meta),
      semType: p.type,
    }));
    // Internal domain view interface + pure function (canonical names + internal types).
    lines.push(`export interface ${oName} {`, ...buildInternalViewFieldLines(v, oracleCtx), '}');
    lines.push(...buildInternalViewProjectFnLines(v, vName, oName, oracleCtx, true));

    // Public wire view interface + outbound encoder (never touches dropped/unauthorized fields).
    lines.push(...buildViewWireEncoderLines(v, vName, oName, wireCtx, oracleCtx, vOpts, meta).lines);

    // Public wire-facing projection function.
    const rawFnName = `project_${vName}`;
    const fnName = functionCase === 'camel' ? toCamelFunctionName(rawFnName) : rawFnName;
    const ownerAreas =
      oracleCtx.externDepPlan !== undefined
        ? (buildProgramExternDepPlan(oracleCtx.program).get(v.area)?.ownerAreasForDecl(v.name) ?? [])
        : [];
    const pubParamParts = [`self: ${wireSrcTs}`, ...paramEntries.map(p => `${p.tsName}: ${p.wireType}`)];
    if (ownerAreas.length > 0) pubParamParts.push(`externs: ${externsParamTypeTs(ownerAreas)}`);
    const pubParamSig = pubParamParts.join(', ');
    const srcConv = useInternalSrcForPublic ? 'self' : compileCodecConvertExpr('self', v.sourceType, wireCtx, meta, vOpts, 'to', oracleCtx);
    const paramConvs = paramEntries.map(p => compileCodecConvertExpr(p.tsName, p.semType, wireCtx, meta, vOpts, 'to', oracleCtx));
    const callParts = [srcConv, ...paramConvs];
    if (ownerAreas.length > 0) callParts.push(externGuardWrapExpr('externs', ownerAreas, 'ts'));
    const callArgs = callParts.join(', ');
    lines.push(`export function ${fnName}(${pubParamSig}): ${vName} {`);
    lines.push(`  return encode_${vName}_wire(fn_project_${vName}(${callArgs}));`);
    lines.push('}');
    lines.push('');
  }
  return lines;
}

/** Widens a Zod field schema when a `redact` clause has a non-`none` `elseExpr` (e.g. `"[redacted]"` on a UUID field). */
function widenRedactElseZodSchema(
  baseSchema: string,
  elseExpr: IrExpr,
  state: ZodEmitState,
  opts: CodecOptions,
): string {
  if (elseExpr.kind === 'none') return baseSchema;
  let alt: string;
  if (elseExpr.kind === 'string') {
    alt = `z.literal(${JSON.stringify(elseExpr.value)})`;
  } else if (elseExpr.kind === 'bool') {
    alt = `z.literal(${elseExpr.value ? 'true' : 'false'})`;
  } else if (elseExpr.kind === 'int') {
    alt = opts.int === 'bigint' ? `z.literal(${elseExpr.value}n)` : `z.literal(${elseExpr.value.toString()})`;
  } else {
    alt = emitZodTypeExpr(elseExpr.type, state, opts);
  }
  return alt === baseSchema ? baseSchema : `z.union([${baseSchema}, ${alt}])`;
}

/** Emits Zod 4 wire schemas for `pub view` projections (output fields only). */
export function emitTsViewZodSchemaLines(
  views: readonly IrView[] | undefined,
  state: ZodEmitState,
  baseOpts: CodecOptions,
  pubOnly = false,
  area?: AreaEnv,
  program?: ProgramEnv,
): readonly string[] {
  if (views === undefined || views.length === 0) return [];
  const lines: string[] = [];
  for (const v of views) {
    if (pubOnly && !v.isPub) continue;
    const vName = sanitizeIdent(v.name);
    const vOpts = v.codecOpts !== undefined ? { ...baseOpts, ...v.codecOpts } : baseOpts;
    const fields: string[] = [];
    const redactElseByField = new Map<string, IrExpr>();
    for (const cl of v.clauses) {
      if (cl.kind === 'redact' && cl.elseExpr.kind !== 'none') redactElseByField.set(cl.field, cl.elseExpr);
    }
    if (area !== undefined && program !== undefined) {
      for (const field of buildViewWirePlan(v, area, program, vOpts, state.meta)) {
        const uf = unwrapType(field.type);
        const isOpt = uf.kind === 'option' && !field.isBoxedOption;
        const fOpts: CodecOptions = { ...field.fieldCodec, option: field.optionMode };
        const elseExpr = redactElseByField.get(field.canonName);
        let schema: string;
        if (isOpt) {
          const inner = emitZodTypeExpr(uf.elem, state, codecForType(uf.elem, state.meta, fOpts));
          schema = applyZodOptionCombinator(elseExpr !== undefined ? widenRedactElseZodSchema(inner, elseExpr, state, fOpts) : inner, field.optionMode);
        } else {
          const raw = emitZodTypeExpr(field.type, state, fOpts);
          schema = elseExpr !== undefined ? widenRedactElseZodSchema(raw, elseExpr, state, fOpts) : raw;
        }
        fields.push(`${tsTypePropKey(field.wireName)}: ${schema}`);
      }
    } else {
      for (const cl of v.clauses) {
        if (cl.kind === 'drop') continue;
        const ft = cl.kind === 'keep' ? cl.type : cl.kind === 'redact' ? cl.outType : cl.type;
        const canonName = cl.kind === 'compute' ? cl.name : cl.field;
        const wk = viewWireKey(cl, vOpts);
        const fOpts: CodecOptions = { ...vOpts, option: resolveFieldOptionMode(canonName, wk, vOpts) };
        const raw = emitZodTypeExpr(ft, state, fOpts);
        const schema = cl.kind === 'redact' && cl.elseExpr.kind !== 'none'
          ? widenRedactElseZodSchema(raw, cl.elseExpr, state, fOpts)
          : raw;
        fields.push(`${tsTypePropKey(wk)}: ${schema}`);
      }
    }
    lines.push(`export const ${vName}WireSchema = z.strictObject({ ${fields.join(', ')} });`);
    lines.push(`export type ${vName}Wire = z.infer<typeof ${vName}WireSchema>;`);
  }
  return lines;
}

/** Emits a `fast-check` Gate #8 2-safety non-interference check helper for a view. */
export function emitTsView2SafetyHelper(v: IrView, ctx: CompileContext, _functionCase: 'snake' | 'camel' = 'snake'): readonly string[] {
  const vName = sanitizeIdent(v.name);
  const srcTs = viewInternalSourceTypeTS(v.sourceType, ctx);
  const isEntSrc = unwrapType(v.sourceType).kind === 'entity';
  const normExpr = (e: IrExpr, c: CompileContext): string => compileIrExpr(isEntSrc ? rewriteSelfEntityFields(e) : e, c);
  const fnName = `fn_project_${vName}`;
  const paramEntries = v.params.map(p => ({
    canonName: p.name,
    tsName: `v_${sanitizeIdent(p.name)}`,
    type: resolveTypeNameTS(p.type, ctx),
  }));
  const varMap = new Map<string, string>();
  for (const pe of paramEntries) varMap.set(pe.canonName, pe.tsName);

  const equivChecks: string[] = [];
  for (const cl of v.clauses) {
    if (cl.kind === 'keep') {
      const f = sanitizeIdent(cl.field);
      equivChecks.push(`canonEq(w1.${f}, w2.${f})`);
    } else if (cl.kind === 'redact') {
      const f = sanitizeIdent(cl.field);
      const w1Ctx = cloneCompileCtx(ctx, { vars: new Map([...varMap, ['self', 'w1']]), selfType: v.sourceType });
      const g1 = normExpr(cl.whenExpr, w1Ctx);
      equivChecks.push(`(!(${g1}) || canonEq(w1.${f}, w2.${f}))`);
    } else if (cl.kind === 'compute' && cl.hasDeclassify === true && (v.declassifyExprs === undefined || v.declassifyExprs.length === 0)) {
      const w1Ctx = cloneCompileCtx(ctx, { vars: new Map([...varMap, ['self', 'w1']]), selfType: v.sourceType });
      const w2Ctx = cloneCompileCtx(ctx, { vars: new Map([...varMap, ['self', 'w2']]), selfType: v.sourceType });
      equivChecks.push(`canonEq(${normExpr(cl.expr, w1Ctx)}, ${normExpr(cl.expr, w2Ctx)})`);
    }
  }
  for (const dec of v.declassifyExprs ?? []) {
    const w1Ctx = cloneCompileCtx(ctx, { vars: new Map([...varMap, ['self', 'w1']]), selfType: v.sourceType });
    const w2Ctx = cloneCompileCtx(ctx, { vars: new Map([...varMap, ['self', 'w2']]), selfType: v.sourceType });
    equivChecks.push(`canonEq(${normExpr(dec.expr, w1Ctx)}, ${normExpr(dec.expr, w2Ctx)})`);
  }
  const paramSig = [`w1: ${srcTs}`, `w2: ${srcTs}`, ...paramEntries.map(p => `${p.tsName}: ${p.type}`)].join(', ');
  const callArgs = paramEntries.map(p => p.tsName).join(', ');
  const tailArgs = callArgs.length > 0 ? `, ${callArgs}` : '';
  const equivExpr = equivChecks.length > 0 ? equivChecks.join(' && ') : 'true';
  return [
    `export function check${vName}NonInterference(${paramSig}): boolean {`,
    `  if (!(${equivExpr})) return true;`,
    `  return canonEq(${fnName}(w1${tailArgs}), ${fnName}(w2${tailArgs}));`,
    '}',
  ];
}
