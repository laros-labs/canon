/**
 * Canon 0.10 Python 3.12+ codegen helpers for `[pub] const` and policy-gated `view`
 * projections (stdlib dataclasses, Pydantic v2 models, pure `project_<view>` functions,
 * and Gate #8 twin-world 2-safety property checkers).
 */

import { type AppCodecMeta } from '../../../core/app-codec.ts';
import { mergeCodecOptions, resolveCodecBytesEncoding, type CodecOptions } from '../../../core/config-codec.ts';
import { getOrLowerArea } from '../../../core/ir/lower.ts';
import type { IrConst, IrExpr, IrView } from '../../../core/ir/types.ts';
import { buildProgramExternDepPlan, externGuardWrapExpr, externsParamTypePy } from '../../../core/glue/extern-deps.ts';
import { buildViewWirePlan } from '../../../core/ir/view-wire-plan.ts';
import { unwrapType, type SemType } from '../../../core/types.ts';
import {
  clonePyCtx,
  pyFieldForType,
  pyFieldIdent,
  pyIdent,
  pyTypeKey,
  pyVar,
  resolveTypeNamePy,
  type PyCompileContext,
} from './context.ts';
import { typeToPyDesc } from './laws-worlds.ts';
import { semTypeToPydanticExpr } from './pydantic-type-expr.ts';
import type { PydanticEmitState } from './pydantic-types.ts';
import { emitPyViewEncoderFn, snakeViewName } from './v010-view-wire.ts';

/** Emits Python `Final[...]` constants for lowered `IrConst` declarations. */
export function emitPyConsts(
  lines: string[],
  consts: readonly IrConst[] | undefined,
  ctx: PyCompileContext,
  compileExpr: (e: IrExpr, c: PyCompileContext) => string,
  pubOnly = false,
): void {
  if (consts === undefined || consts.length === 0) return;
  const items = pubOnly ? consts.filter(c => c.isPub) : consts;
  if (items.length === 0) return;
  lines.push('from typing import Final as _Final', '');
  for (const c of items) {
    const tyPy = resolveTypeNamePy(c.type, ctx);
    const valPy = compileExpr(c.value, ctx);
    lines.push(`${pyIdent(c.name)}: _Final[${tyPy}] = ${valPy}`);
  }
  lines.push('');
}

function collectOracleForeignViews(localViews: readonly IrView[] | undefined, ctx: PyCompileContext): readonly IrView[] {
  if (ctx.stripGhost === true) return [];
  const localKeys = new Set((localViews ?? []).map(v => pyTypeKey(v.area, v.name)));
  const out: IrView[] = [];
  const seen = new Set<string>(localKeys);
  for (const key of ctx.pyNameByKey.keys()) {
    if (seen.has(key)) continue;
    const sep = key.indexOf('::');
    if (sep < 0) continue;
    const aName = key.slice(0, sep);
    const tName = key.slice(sep + 2);
    if (aName === ctx.area.areaName) continue;
    const owner = ctx.program.areas.get(aName);
    if (owner === undefined || !owner.views?.has(tName)) continue;
    const fv = getOrLowerArea(owner, ctx.program).views?.find(v => v.name === tName);
    if (fv !== undefined) {
      seen.add(key);
      out.push(fv);
    }
  }
  return out;
}

/** Emits pure stdlib `@dataclass(frozen=True)` view types, `project_<view>`, and `encode_<view>_wire`. */
export function emitPyViews(
  lines: string[],
  views: readonly IrView[] | undefined,
  ctx: PyCompileContext,
  compileExpr: (e: IrExpr, c: PyCompileContext) => string,
  pubOnly = false,
  baseOpts?: CodecOptions,
  meta?: AppCodecMeta,
): void {
  const foreignViews = pubOnly ? [] : collectOracleForeignViews(views, ctx);
  const localItems = views === undefined ? [] : pubOnly ? views.filter(v => v.isPub) : views;
  const items = [...foreignViews, ...localItems];
  if (items.length === 0) return;
  for (const v of items) {
    const clsName = v.area !== ctx.area.areaName ? (ctx.pyNameByKey.get(pyTypeKey(v.area, v.name)) ?? pyIdent(v.name)) : pyIdent(v.name);
    const fnName = `project_${snakeViewName(v.name)}`;
    const outEntries = [...v.outputFields.entries()];
    lines.push('@dataclass(frozen=True)', `class ${clsName}:`);
    if (outEntries.length === 0) {
      lines.push('    pass');
    } else {
      for (const [fn, ft] of outEntries) {
        lines.push(`    ${pyFieldIdent(fn)}: ${resolveTypeNamePy(ft, ctx)}`);
      }
    }
    lines.push('');

    const paramVars = new Map(ctx.vars);
    const paramTypes = new Map(ctx.varTypes);
    paramVars.set('self', '_src');
    paramTypes.set('self', v.sourceType);
    const srcTyU = unwrapType(v.sourceType);
    const srcPyType = srcTyU.kind === 'entity' ? 'Any' : resolveTypeNamePy(v.sourceType, ctx);
    const sigParams = [`_src: ${srcPyType}`];
    for (const p of v.params) {
      const pn = pyVar(p.name);
      paramVars.set(p.name, pn);
      paramTypes.set(p.name, p.type);
      sigParams.push(`${pn}: ${resolveTypeNamePy(p.type, ctx)}`);
    }
    const ownerAreas =
      ctx.externDepPlan !== undefined ? (buildProgramExternDepPlan(ctx.program).get(v.area)?.ownerAreasForDecl(v.name) ?? []) : [];
    if (ownerAreas.length > 0) sigParams.push(`externs: ${externsParamTypePy(ownerAreas)}`);
    const vCtx = clonePyCtx(ctx, {
      vars: paramVars,
      varTypes: paramTypes,
      selfType: v.sourceType,
      readEntityFn: '__direct__',
      activeExternVar: ownerAreas.length > 0 ? '_externs' : undefined,
      activeExternOwners: ownerAreas.length > 0 ? ownerAreas : undefined,
    });
    const kwargs: string[] = [];
    for (const cl of v.clauses) {
      if (cl.kind === 'drop') continue;
      if (cl.kind === 'keep') {
        const attr = pyFieldIdent(cl.field);
        kwargs.push(`${attr}=_src.${attr}`);
      } else if (cl.kind === 'redact') {
        const attr = pyFieldIdent(cl.field);
        const condPy = compileExpr(cl.whenExpr, vCtx);
        const thenPy = compileExpr(cl.thenExpr, vCtx);
        const elsePy = compileExpr(cl.elseExpr, vCtx);
        kwargs.push(`${attr}=(${thenPy}) if (${condPy}) else (${elsePy})`);
      } else {
        const attr = pyFieldIdent(cl.name);
        kwargs.push(`${attr}=${compileExpr(cl.expr, vCtx)}`);
      }
    }
    lines.push(`def ${fnName}(${sigParams.join(', ')}) -> ${clsName}:`);
    if (ownerAreas.length > 0) {
      lines.push(`    _externs = ${externGuardWrapExpr('externs', ownerAreas, 'python')}`);
    }
    lines.push(`    return ${clsName}(${kwargs.join(', ')})`);
    lines.push('');

    const vOpts = mergeCodecOptions(baseOpts, v.codecOpts);
    const ownerArea = ctx.program.areas.get(v.area) ?? ctx.area;
    emitPyViewEncoderFn(lines, v, clsName, vOpts, ownerArea, ctx, meta);
  }
}

/** Emits Pydantic v2 `BaseModel` schemas for `pub view` projections (honoring `option: "omit"` on unboxed options). */
export function emitPyPydanticViews(
  bodyLines: string[],
  views: readonly IrView[] | undefined,
  baseOpts: CodecOptions,
  state: PydanticEmitState,
  pubOnly = true,
  program?: PyCompileContext['program'],
  area?: PyCompileContext['area'],
): void {
  if (views === undefined || views.length === 0) return;
  for (const v of views) {
    if (pubOnly && !v.isPub) continue;
    const clsName = pyIdent(v.name);
    const vOpts = mergeCodecOptions(baseOpts, v.codecOpts);
    const ownerArea = program?.areas.get(v.area) ?? area;
    const plan = program !== undefined && ownerArea !== undefined ? buildViewWirePlan(v, ownerArea, program, vOpts, state.meta) : [];
    state.usedPydanticImports.add('BaseModel');
    state.usedPydanticImports.add('ConfigDict');
    bodyLines.push(`class ${clsName}(BaseModel):`);
    bodyLines.push('    model_config = ConfigDict(frozen=True, extra="forbid", populate_by_name=True)');
    if (plan.length === 0) {
      bodyLines.push('    pass');
    } else {
      for (const fp of plan) {
        const attr = pyFieldIdent(fp.canonName);
        const tyPy = semTypeToPydanticExpr(fp.type, fp.fieldCodec, state);
        if (fp.wireName !== attr) {
          state.usedPydanticImports.add('Field');
          bodyLines.push(
            fp.omitWhenNone
              ? `    ${attr}: ${tyPy} = Field(default=None, alias=${JSON.stringify(fp.wireName)})`
              : `    ${attr}: ${tyPy} = Field(alias=${JSON.stringify(fp.wireName)})`,
          );
        } else {
          bodyLines.push(fp.omitWhenNone ? `    ${attr}: ${tyPy} = None` : `    ${attr}: ${tyPy}`);
        }
      }
    }
    bodyLines.push('');
  }
}

/** Emits a strict RFC 4648 / hex `Bytes` Pydantic v2 `Annotated[bytes, ...]` type honoring `bytes_encoding` + `lenBounds`. */
export function emitPyPydanticBytesType(sem: Extract<SemType, { kind: 'bytes' }>, opts: CodecOptions, state: PydanticEmitState): string {
  const enc = resolveCodecBytesEncoding(opts);
  const lo = sem.lenBounds?.min ?? 0;
  const hi = sem.lenBounds?.max ?? null;
  state.usedTypingImports.add('Annotated');
  state.usedPydanticImports.add('BeforeValidator');
  state.usedPydanticImports.add('PlainSerializer');
  state.usedStdlibImports.add('base64');
  state.usedStdlibImports.add('re');
  const decName = `_canon_pyd_dec_bytes_${enc}_${lo}_${hi ?? 'none'}`;
  const encName = `_canon_pyd_enc_bytes_${enc}`;
  const decKey = `bytes_dec_${enc}_${lo}_${hi ?? 'none'}`;
  const encKey = `bytes_enc_${enc}`;
  if (!state.usedHelpers.has(decKey)) {
    state.usedHelpers.add(decKey);
    const hiCheck = hi !== null ? ` or len(_b) > ${hi}` : '';
    const checkType = enc === 'raw' ? 'isinstance(v, (bytes, bytearray))' : 'isinstance(v, str)';
    state.deferredAdapters.push(`def ${decName}(v: Any) -> bytes:`);
    state.deferredAdapters.push(`    if isinstance(v, bytes): _b = v`);
    state.deferredAdapters.push(`    elif ${checkType}:`);
    if (enc === 'raw') {
      state.deferredAdapters.push(`        _b = bytes(v)`);
    } else if (enc === 'hex') {
      state.deferredAdapters.push(
        `        if len(v) % 2 != 0 or re.fullmatch(r"[0-9a-fA-F]*", v) is None:`,
        `            raise ValueError("Invalid hex bytes")`,
        `        _b = bytes.fromhex(v)`,
      );
    } else if (enc === 'base64url') {
      state.deferredAdapters.push(
        `        if len(v) % 4 == 1 or re.fullmatch(r"[A-Za-z0-9_-]*", v) is None:`,
        `            raise ValueError("Invalid base64url bytes")`,
        `        try: _b = base64.urlsafe_b64decode(v + "=" * ((4 - len(v) % 4) % 4))`,
        `        except Exception as _e: raise ValueError(f"Invalid base64url bytes: {_e}") from _e`,
        `        if base64.urlsafe_b64encode(_b).decode("ascii").rstrip("=") != v:`,
        `            raise ValueError("Non-canonical base64url bytes")`,
      );
    } else {
      state.deferredAdapters.push(
        `        if len(v) % 4 != 0 or re.fullmatch(r"(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?", v) is None:`,
        `            raise ValueError("Invalid base64 bytes")`,
        `        try: _b = base64.b64decode(v, validate=True)`,
        `        except Exception as _e: raise ValueError(f"Invalid base64 bytes: {_e}") from _e`,
        `        if base64.b64encode(_b).decode("ascii") != v:`,
        `            raise ValueError("Non-canonical base64 bytes")`,
      );
    }
    state.deferredAdapters.push(
      `    else: raise ValueError("Expected ${enc === 'raw' ? 'bytes' : `${enc} string`}")`,
      `    if len(_b) < ${lo}${hiCheck}: raise ValueError(f"Byte length {len(_b)} out of bounds")`,
      `    return _b`,
    );
  }
  if (!state.usedHelpers.has(encKey)) {
    state.usedHelpers.add(encKey);
    const encBody =
      enc === 'base64url'
        ? 'base64.urlsafe_b64encode(v).decode("ascii").rstrip("=")'
        : enc === 'hex'
          ? 'v.hex()'
          : enc === 'raw'
            ? 'v'
            : 'base64.b64encode(v).decode("ascii")';
    state.deferredAdapters.push(`def ${encName}(v: bytes) -> Any: return ${encBody}`);
  }
  return `Annotated[bytes, BeforeValidator(${decName}), PlainSerializer(${encName}, return_type=${enc === 'raw' ? 'bytes' : 'str'}, when_used="json")]`;
}

function irExprMentionsSelfField(expr: IrExpr, fieldName: string): boolean {
  if (expr.kind === 'field' && expr.field === fieldName && expr.target.kind === 'self') return true;
  for (const v of Object.values(expr)) {
    if (v === null || typeof v !== 'object') continue;
    if (Array.isArray(v)) {
      for (const item of v) {
        if (item !== null && typeof item === 'object' && 'kind' in item && irExprMentionsSelfField(item as IrExpr, fieldName)) return true;
      }
    } else if ('kind' in v && irExprMentionsSelfField(v as IrExpr, fieldName)) {
      return true;
    }
  }
  return false;
}

function resolveElseViewCall(expr: IrExpr, ctx: PyCompileContext): { readonly view: IrView; readonly args: readonly IrExpr[] } | null {
  if (expr.kind !== 'call' || expr.target.kind !== 'unresolved') return null;
  const sep = expr.target.name.indexOf('::');
  const qualArea = sep >= 0 ? expr.target.name.slice(0, sep) : undefined;
  const rawName = sep >= 0 ? expr.target.name.slice(sep + 2) : expr.target.name;
  const bareName = rawName.startsWith('project_') ? rawName.slice(8) : rawName;
  const ownerName =
    qualArea ??
    expr.target.area ??
    (ctx.area.views?.has(bareName) ? ctx.area.areaName : ctx.area.importedTypes.get(bareName)?.area) ??
    ctx.area.areaName;
  const ownerArea = ctx.program.areas.get(ownerName);
  if (ownerArea === undefined || !ownerArea.views?.has(bareName)) return null;
  const view = getOrLowerArea(ownerArea, ctx.program).views?.find(v => v.name === bareName);
  return view !== undefined ? { view, args: expr.args } : null;
}

/** Emits Gate #8 wire-level 2-safety checks and twin-world `verify_<view>_2safety` / `run_view_2safety_checks`. */
export function emitPyView2SafetyChecks(
  lines: string[],
  views: readonly IrView[] | undefined,
  ctx: PyCompileContext,
  compileExpr?: (e: IrExpr, c: PyCompileContext) => string,
): void {
  if (views === undefined || views.length === 0) return;
  const verifyCalls: string[] = [];
  for (const v of views) {
    const snake = snakeViewName(v.name);
    const fnName = `check_${snake}_2safety`;
    const verifyName = `verify_${snake}_2safety`;
    const projFn = `project_${snake}`;
    const encFn = `encode_${snake}_wire`;
    const paramNames = v.params.map(p => pyVar(p.name));
    const callTail = paramNames.length > 0 ? `, ${paramNames.join(', ')}` : '';
    const srcU = unwrapType(v.sourceType);
    const srcPyType = srcU.kind === 'entity' ? 'Any' : resolveTypeNamePy(v.sourceType, ctx);
    const sig = [`w1: ${srcPyType}`, `w2: ${srcPyType}`, ...v.params.map(p => `${pyVar(p.name)}: ${resolveTypeNamePy(p.type, ctx)}`)];
    lines.push(`def ${fnName}(${sig.join(', ')}) -> bool:`);
    lines.push(`    return ${encFn}(${projFn}(w1${callTail})) == ${encFn}(${projFn}(w2${callTail}))`);
    lines.push('');

    const paramVars = new Map(ctx.vars);
    const paramTypes = new Map(ctx.varTypes);
    paramVars.set('self', '_w1');
    paramTypes.set('self', v.sourceType);
    for (const p of v.params) {
      paramVars.set(p.name, pyVar(p.name));
      paramTypes.set(p.name, p.type);
    }
    const w1Ctx = clonePyCtx(ctx, { vars: paramVars, varTypes: paramTypes, selfType: v.sourceType, readEntityFn: '__direct__' });
    const w2Vars = new Map(paramVars);
    w2Vars.set('self', '_w2');
    const w2Ctx = clonePyCtx(ctx, { vars: w2Vars, varTypes: paramTypes, selfType: v.sourceType, readEntityFn: '__direct__' });
    const keepFields = new Set(v.clauses.filter(c => c.kind === 'keep').map(c => c.field));
    const decls = v.declassifyExprs ?? [];

    lines.push(`def ${verifyName}(num_runs: int = 32, seed: int = 42) -> LawFailure | None:`);
    lines.push('    _rng = _LcgRng(seed)');
    lines.push('    for _ in range(max(1, num_runs)):');
    lines.push('        try: _ws: AreaOracleState | None = sample_valid_world(_rng)');
    lines.push('        except Exception: _ws = None');
    if (srcU.kind === 'entity') {
      const isCrossArea = srcU.area !== undefined && srcU.area !== ctx.area.areaName;
      if (isCrossArea) {
        const srcFieldSpecs = [...srcU.fields.entries()]
          .map(([fn, fi]) => `(${JSON.stringify(pyFieldForType(fn, srcU))}, ${typeToPyDesc(fi.type, ctx)})`)
          .join(', ');
        lines.push(`        _pool: list[Any] = []`);
        lines.push(`        if _ws is not None:`);
        lines.push(
          `            _imp = _ws.imported.get(${JSON.stringify(srcU.area)}) if isinstance(_ws.imported, dict) else getattr(_ws.imported, ${JSON.stringify(srcU.area)}, None)`,
        );
        lines.push(
          `            _imp_ents = _imp.get('entities', {}) if isinstance(_imp, dict) else getattr(_imp, 'entities', {}) if _imp is not None else {}`,
        );
        lines.push(`            _pool = list(_imp_ents.get(${JSON.stringify(srcU.name)}, {}).values())`);
        lines.push(`        if _pool:`);
        lines.push(`            _w1 = _rng.choice(_pool)`);
        lines.push(`        else:`);
        lines.push(`            try:`);
        lines.push(
          `                _w1 = canon_record_make({k: sample_value(fd, _rng, _ws) for k, fd in (${srcFieldSpecs}${srcU.fields.size === 1 ? ',' : ''})})`,
        );
        lines.push(`            except (ValueError, SpecRefinementError): continue`);
      } else {
        lines.push(`        if _ws is None: continue`);
        lines.push(`        _pool = list(_ws.entities.get(${JSON.stringify(srcU.name)}, {}).values())`);
        lines.push('        if not _pool: continue');
        lines.push('        _w1 = _rng.choice(_pool)');
      }
    } else {
      lines.push(`        try: _w1 = sample_value(${typeToPyDesc(v.sourceType, ctx)}, _rng, _ws)`);
      lines.push('        except (ValueError, SpecRefinementError): continue');
    }
    if (v.params.length > 0) {
      lines.push('        try:');
      for (const p of v.params) {
        lines.push(`            ${pyVar(p.name)} = sample_value(${typeToPyDesc(p.type, ctx)}, _rng, _ws)`);
      }
      lines.push('        except (ValueError, SpecRefinementError): continue');
    }
    const mutFields: {
      attr: string;
      desc: string;
      whenCond: string | null;
      nestedMut?: readonly { attr: string; desc: string; whenCond: string | null }[];
    }[] = [];
    const redactClauseByField = new Map<string, Extract<IrView['clauses'][number], { kind: 'redact' }>>();
    for (const cl of v.clauses) if (cl.kind === 'redact') redactClauseByField.set(cl.field, cl);
    if (srcU.kind === 'entity' || srcU.kind === 'record') {
      for (const [fn, rawField] of srcU.fields.entries()) {
        if (keepFields.has(fn)) continue;
        const ft = srcU.kind === 'entity' ? (rawField as { readonly type: SemType }).type : (rawField as SemType);
        const attr = pyFieldForType(fn, srcU);
        const desc = typeToPyDesc(ft, ctx);
        const cl = redactClauseByField.get(fn);
        const whenCond = cl !== undefined && compileExpr !== undefined ? compileExpr(cl.whenExpr, w1Ctx) : null;
        if (cl !== undefined && !cl.shorthand && irExprMentionsSelfField(cl.elseExpr, fn)) {
          const elseViewCall = resolveElseViewCall(cl.elseExpr, ctx);
          const ftU = unwrapType(ft);
          if (elseViewCall !== null && (ftU.kind === 'record' || ftU.kind === 'entity')) {
            const evKeep = new Set(elseViewCall.view.clauses.filter(c => c.kind === 'keep').map(c => c.field));
            const evRedact = new Map<string, IrExpr>();
            for (const ec of elseViewCall.view.clauses) if (ec.kind === 'redact') evRedact.set(ec.field, ec.whenExpr);
            const evVars = new Map(paramVars);
            const evTypes = new Map(paramTypes);
            evVars.set('self', `getattr(_w1, ${JSON.stringify(attr)})`);
            evTypes.set('self', ft);
            if (compileExpr !== undefined) {
              elseViewCall.view.params.forEach((ep, pi) => {
                const argE = elseViewCall.args[pi + 1];
                if (argE !== undefined) {
                  evVars.set(ep.name, `(${compileExpr(argE, w1Ctx)})`);
                  evTypes.set(ep.name, ep.type);
                }
              });
            }
            const evCtx = clonePyCtx(ctx, { vars: evVars, varTypes: evTypes, selfType: ft, readEntityFn: '__direct__' });
            const nestedMut: { attr: string; desc: string; whenCond: string | null }[] = [];
            for (const [sfn, sRaw] of ftU.fields.entries()) {
              if (evKeep.has(sfn)) continue;
              const sft = ftU.kind === 'entity' ? (sRaw as { readonly type: SemType }).type : (sRaw as SemType);
              const sWhen = evRedact.get(sfn);
              const sCond = sWhen !== undefined && compileExpr !== undefined ? compileExpr(sWhen, evCtx) : null;
              nestedMut.push({ attr: pyFieldForType(sfn, ftU), desc: typeToPyDesc(sft, ctx), whenCond: sCond });
            }
            if (nestedMut.length > 0) mutFields.push({ attr, desc, whenCond, nestedMut });
          }
          continue;
        }
        mutFields.push({ attr, desc, whenCond });
      }
    }
    const maxTries = decls.length > 0 && compileExpr !== undefined ? 24 : 1;
    lines.push('        _w2 = _w1', '        _twin_ok = False');
    lines.push(`        for _ in range(${maxTries}):`);
    lines.push('            _upd: dict[str, Any] = {}');
    const emitSampleMut = (p: string, targetExpr: string, updDict: string, attr: string, desc: string): void => {
      lines.push(
        `${p}try:`,
        `${p}    _cur = getattr(${targetExpr}, ${JSON.stringify(attr)})`,
        `${p}    _nv = sample_value(${desc}, _rng, _ws)`,
        `${p}    for _ in range(3):`,
        `${p}        if not canon_eq(_nv, _cur): break`,
        `${p}        _nv = sample_value(${desc}, _rng, _ws)`,
        `${p}    ${updDict}[${JSON.stringify(attr)}] = _nv`,
        `${p}except (ValueError, SpecRefinementError): pass`,
      );
    };
    for (const mf of mutFields) {
      const ind = mf.whenCond !== null ? '                ' : '            ';
      if (mf.whenCond !== null) lines.push(`            if not (${mf.whenCond}):`);
      if (mf.nestedMut !== undefined) {
        const subTarget = `getattr(_w1, ${JSON.stringify(mf.attr)})`;
        lines.push(`${ind}_n_upd: dict[str, Any] = {}`);
        for (const nm of mf.nestedMut) {
          const nInd = nm.whenCond !== null ? `${ind}    ` : ind;
          if (nm.whenCond !== null) lines.push(`${ind}if not (${nm.whenCond}):`);
          emitSampleMut(nInd, subTarget, '_n_upd', nm.attr, nm.desc);
        }
        lines.push(`${ind}if _n_upd:`);
        lines.push(`${ind}    try: _upd[${JSON.stringify(mf.attr)}] = canon_record_update(${subTarget}, _n_upd)`);
        lines.push(`${ind}    except (ValueError, SpecRefinementError): pass`);
      } else {
        emitSampleMut(ind, '_w1', '_upd', mf.attr, mf.desc);
      }
    }
    lines.push('            try: _w2 = canon_record_update(_w1, _upd) if _upd else _w1');
    lines.push('            except (ValueError, SpecRefinementError): continue');
    if (decls.length > 0 && compileExpr !== undefined) {
      const eqChecks = decls.map(d => `canon_eq(${compileExpr(d.expr, w1Ctx)}, ${compileExpr(d.expr, w2Ctx)})`).join(' and ');
      lines.push('            try:');
      lines.push(`                if not (${eqChecks}): continue`);
      lines.push('            except Exception: continue');
    }
    lines.push('            _twin_ok = True', '            break');
    lines.push(`        if _twin_ok and not ${fnName}(_w1, _w2${callTail}):`);
    lines.push(
      `            return LawFailure(law=${JSON.stringify(`view_2safety:${v.name}`)}, label=None, witness={"view": ${JSON.stringify(v.name)}, "out1": ${encFn}(${projFn}(_w1${callTail})), "out2": ${encFn}(${projFn}(_w2${callTail}))})`,
    );
    lines.push('    return None', '');
    verifyCalls.push(verifyName);
  }
  lines.push('def run_view_2safety_checks(options: dict[str, Any] | None = None) -> LawFailure | None:');
  lines.push('    _opts = options or {}');
  lines.push('    _seed = int(_opts.get("seed", 42))');
  lines.push('    _num_runs = int(_opts.get("num_runs", _opts.get("numRuns", 32)))');
  for (const vc of verifyCalls) {
    lines.push(`    if (_vf := ${vc}(_num_runs, _seed)) is not None: return _vf`);
  }
  lines.push('    return None', '');
}
