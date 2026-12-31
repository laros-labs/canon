import {
  externCodecPlanNeedsConversion,
  planExternCodecNode,
  type ExternCodecPlanNode,
  type ExternRecordFieldPlan,
} from '../../../core/glue/extern-codec-plan.ts';
import { buildProgramExternDepPlan, externCallTargetExpr, externMethodCamel, externPassArgExpr } from '../../../core/glue/extern-deps.ts';
import type { IrExpr } from '../../../core/ir/types.ts';
import type { SemType } from '../../../core/types.ts';
import { compareFnExprForType, type CompileContext } from './context.ts';
import { callableKey, resolveTypeNameTS, sanitizeIdent } from './names.ts';

function emitRecordObjectTs(
  srcExpr: string,
  fields: readonly ExternRecordFieldPlan[],
  direction: 'to_extern' | 'from_extern',
  emitChild: (code: string, node: ExternCodecPlanNode) => string,
  restField?: {
    readonly canonName: string;
    readonly key: ExternCodecPlanNode;
    readonly value: ExternCodecPlanNode;
    readonly keySemType: SemType;
  },
  ctx?: CompileContext,
  extraFixedProps: readonly string[] = [],
): string {
  const toExt = direction === 'to_extern';
  const props: string[] = [...extraFixedProps];
  const omitStmts: string[] = [];
  for (const f of fields) {
    const inKey = toExt ? f.canonName : f.wireName;
    const outKey = toExt ? f.wireName : f.canonName;
    const access = `${srcExpr}[${JSON.stringify(inKey)}]`;
    if (toExt && f.isOptional && f.optionMode === 'omit') {
      const elemCode = emitChild('_fo', f.value);
      omitStmts.push(`{ const _fo = ${access}; if (_fo !== null && _fo !== undefined) _out[${JSON.stringify(outKey)}] = ${elemCode}; }`);
      continue;
    }
    props.push(`${JSON.stringify(outKey)}: ${emitChild(access, f.value)}`);
  }
  if (restField === undefined && omitStmts.length === 0) {
    return `({ ${props.join(', ')} })`;
  }
  if (restField === undefined) {
    return `(() => { const _out: Record<string, unknown> = { ${props.join(', ')} }; ${omitStmts.join(' ')} return _out as any; })()`;
  }
  if (toExt) {
    const rk = emitChild('_ek', restField.key);
    const rv = emitChild('_ev', restField.value);
    const extra = omitStmts.length > 0 ? ` ${omitStmts.join(' ')}` : '';
    return `(() => { const _out: Record<string, unknown> = { ${props.join(', ')} };${extra} for (const [_ek, _ev] of ${srcExpr}[${JSON.stringify(restField.canonName)}]) { Object.defineProperty(_out, ${rk}, { value: ${rv}, enumerable: true, configurable: true, writable: true }); } return _out as any; })()`;
  }
  const fixedWireKeys = JSON.stringify(fields.map(f => f.wireName));
  const rk = emitChild('_ek', restField.key);
  const rv = emitChild('_ev', restField.value);
  const cmpK = ctx !== undefined ? compareFnExprForType(restField.keySemType, ctx) : 'canonCompare';
  return `(() => { const _fx = new Set<string>(${fixedWireKeys}); const _re: (readonly [any, any])[] = []; for (const [_ek, _ev] of Object.entries(${srcExpr} as Record<string, any>)) { if (!_fx.has(_ek)) _re.push([${rk}, ${rv}] as const); } return { ${[...props, `${JSON.stringify(restField.canonName)}: canonSortEntries(_re, ${cmpK})`].join(', ')} }; })()`;
}

/** Thin TypeScript emitter consuming pure Core's `ExternCodecPlanNode`. */
function emitExternValueTs(code: string, plan: ExternCodecPlanNode, direction: 'to_extern' | 'from_extern', ctx: CompileContext): string {
  if (!externCodecPlanNeedsConversion(plan, direction)) return code;
  const toExt = direction === 'to_extern';
  const rec = (c: string, p: ExternCodecPlanNode): string => emitExternValueTs(c, p, direction, ctx);

  switch (plan.kind) {
    case 'identity':
      return code;
    case 'int':
      return plan.wireMode === 'number' ? (toExt ? `Number(${code})` : `BigInt(${code})`) : code;
    case 'decimal':
      if (toExt) {
        const formatted = `formatCanonDecimal(${code})`;
        return plan.wireMode === 'number' ? `Number(${formatted})` : formatted;
      }
      return plan.wireMode === 'number' ? `parseCanonDecimalLiteral(String(${code}))` : `parseCanonDecimalLiteral(${code})`;
    case 'bytes':
      if (plan.encoding === 'raw') return code;
      return toExt
        ? `(encodeBytesWire(${code}, ${JSON.stringify(plan.encoding)}) as string)`
        : `decodeBytesWire(${code}, ${JSON.stringify(plan.encoding)})`;
    case 'enum': {
      const map = toExt ? plan.canonToWire : plan.wireToCanon;
      const wireUnion = toExt ? ` as (${plan.wireMembers.map(m => JSON.stringify(m)).join(' | ')})` : '';
      return `((_e) => (((${JSON.stringify(map)} as Record<string, string>)[_e] ?? _e)${wireUnion}))(${code})`;
    }
    case 'option': {
      if (toExt) {
        const absent = plan.wireMode === 'undefined' || plan.wireMode === 'omit' ? 'undefined' : 'null';
        return plan.boxedOracle
          ? `((_o) => _o.tag === "some" ? ${rec('_o.value', plan.elem)} : ${absent})(${code})`
          : `((_o) => _o === null || _o === undefined ? ${absent} : ${rec('_o', plan.elem)})(${code})`;
      }
      const isAbsent =
        plan.wireMode === 'undefined' || plan.wireMode === 'omit' || plan.wireMode === 'nullish'
          ? '_o === null || _o === undefined'
          : '_o === null';
      return plan.boxedOracle
        ? `((_o) => (${isAbsent}) ? { tag: "none" as const } : { tag: "some" as const, value: ${rec('_o', plan.elem)} })(${code})`
        : `((_o) => (${isAbsent}) ? null : ${rec('_o', plan.elem)})(${code})`;
    }
    case 'list':
    case 'set':
      return `(${code}).map((_el) => ${rec('_el', plan.elem)})`;
    case 'tuple':
      return `((_tp) => [${plan.elems.map((el, i) => rec(`_tp[${i}]`, el)).join(', ')}] as const)(${code})`;
    case 'map': {
      if (plan.wireShape === 'entries') {
        const mapped = `(${code}).map(([_mk, _mv]) => [${rec('_mk', plan.key)}, ${rec('_mv', plan.value)}] as const)`;
        if (toExt) return mapped;
        const cmpK = compareFnExprForType(plan.keySemType, ctx);
        return `canonSortEntries(${mapped}, ${cmpK})`;
      }
      if (toExt) {
        return `new Map((${code}).map(([_mk, _mv]) => [${rec('_mk', plan.key)}, ${rec('_mv', plan.value)}] as const))`;
      }
      const cmpK = compareFnExprForType(plan.keySemType, ctx);
      return `canonSortEntries([...(${code}).entries()].map(([_mk, _mv]) => [${rec('_mk', plan.key)}, ${rec('_mv', plan.value)}] as const), ${cmpK})`;
    }
    case 'result':
      return `((_r) => _r.ok ? { ok: true as const, value: ${rec('_r.value', plan.ok)} } : { ok: false as const, value: ${rec('_r.value', plan.err)} })(${code})`;
    case 'record':
      return `((_rc) => ${emitRecordObjectTs('_rc', plan.fields, direction, rec, plan.restField, ctx)})(${code})`;
    case 'union': {
      const arms = plan.variants.map(v => {
        const inTagField = toExt ? 'kind' : v.tagField;
        const inTag = toExt ? v.canonTag : v.wireTag;
        const outTagField = toExt ? v.tagField : 'kind';
        const outTag = toExt ? v.wireTag : v.canonTag;
        const tagProp = `${JSON.stringify(outTagField)}: ${JSON.stringify(outTag)} as const`;
        let body: string;
        if (v.namedFields !== undefined) {
          body = emitRecordObjectTs('_uv', v.namedFields, direction, rec, undefined, ctx, [tagProp]);
        } else {
          const args = v.positionalArgs ?? [];
          if (args.length === 0) {
            body = `{ ${tagProp} }`;
          } else {
            const inContent = toExt ? 'args' : v.contentField;
            const outContent = toExt ? v.contentField : 'args';
            const mapped = args.map((ap, i) => rec(`_uv[${JSON.stringify(inContent)}][${i}]`, ap)).join(', ');
            body = `{ ${tagProp}, ${JSON.stringify(outContent)}: [${mapped}] as const }`;
          }
        }
        return `if ((_uv as Record<string, unknown>)[${JSON.stringify(inTagField)}] === ${JSON.stringify(inTag)}) return ${body};`;
      });
      return `((_uv: any) => { ${arms.join(' ')} return _uv; })(${code})`;
    }
  }
}

/** Compiles a lowered `ctor_ref` node to its TypeScript literal representation. */
export function compileCtorRef(expr: Extract<IrExpr, { kind: 'ctor_ref' }>): string {
  if (expr.ctorKind === 'enum' || expr.ctorKind === 'lattice') {
    return `${JSON.stringify(expr.memberOrVariant)} as const`;
  }
  return `{ kind: ${JSON.stringify(expr.memberOrVariant)} as const }`;
}

/** Compiles a pre-resolved `IrExpr` call node (rule, grid, union variant, binds fn, or builtin). */
export function compileCallIrExpr(
  expr: Extract<IrExpr, { kind: 'call' }>,
  ctx: CompileContext,
  compileExpr: (e: IrExpr, c: CompileContext, p?: number) => string,
  compileBuiltin: (name: string, args: readonly IrExpr[], resultType: SemType, c: CompileContext, p?: number) => string,
  parentPrec = 0,
): string {
  const t = expr.target;
  switch (t.kind) {
    case 'binds_fn': {
      if (ctx.activeExternVar !== undefined) {
        const ownerArea = t.area ?? ctx.area.areaName;
        const target = externCallTargetExpr(
          ctx.activeExternVar,
          ownerArea,
          externMethodCamel(t.name),
          ctx.activeExternOwners ?? [ownerArea],
          'ts',
        );
        const argCodes = expr.args.map(a =>
          emitExternValueTs(compileExpr(a, ctx, 0), planExternCodecNode(a.type, ctx.externCodecMeta), 'to_extern', ctx),
        );
        const rawCall = `${target}(${argCodes.join(', ')})`;
        const retPlan = planExternCodecNode(expr.type, ctx.externCodecMeta);
        return `(${emitExternValueTs(rawCall, retPlan, 'from_extern', ctx)} as ${resolveTypeNameTS(expr.type, ctx)})`;
      }
      return `((() => { throw new Error('External binds fn "${t.name}" requires TypeScript bindings'); })() as ${resolveTypeNameTS(expr.type, ctx)})`;
    }
    case 'rule':
    case 'grid':
    case 'query': {
      const calleeArea = t.area ?? ctx.area.areaName;
      const fnKey = callableKey(calleeArea, t.name);
      const fnName = ctx.ruleFnByKey.get(fnKey) ?? `fn_${sanitizeIdent(t.name)}`;
      const isReader = t.kind === 'query' ? true : (ctx.isReaderByKey.get(fnKey) ?? t.isStateReader);
      const argCodes = expr.args.map(a => compileExpr(a, ctx, 0));
      const fullArgs = isReader ? [ctx.readerCallCtxExpr ?? ctx.ctxVar, ...argCodes] : [...argCodes];
      if (ctx.activeExternVar !== undefined) {
        const calleeOwners = buildProgramExternDepPlan(ctx.program).get(calleeArea)?.ownerAreasForDecl(t.name) ?? [];
        if (calleeOwners.length > 0) {
          fullArgs.push(externPassArgExpr(ctx.activeExternVar, ctx.activeExternOwners ?? [], calleeOwners, 'ts'));
        }
      }
      if (t.kind === 'rule' && ctx.activeRecScc?.has(fnKey)) {
        fullArgs.push('_rem - 1');
      }
      return `${fnName}(${fullArgs.join(', ')})`;
    }
    case 'union_variant': {
      const argCodes = expr.args.map(a => compileExpr(a, ctx, 0));
      if (argCodes.length === 0) {
        return `{ kind: ${JSON.stringify(t.name)} as const }`;
      }
      return `{ kind: ${JSON.stringify(t.name)} as const, args: [${argCodes.join(', ')}] as const }`;
    }
    case 'builtin':
      return compileBuiltin(t.name, expr.args, expr.type, ctx, parentPrec);
    case 'unresolved': {
      const qualIdx = t.name.lastIndexOf('::');
      const qualArea = qualIdx >= 0 ? t.name.slice(0, qualIdx) : undefined;
      const bareName = qualIdx >= 0 ? t.name.slice(qualIdx + 2) : t.name;
      const viewName = bareName.startsWith('project_') ? bareName.slice('project_'.length) : bareName;
      const resolvedAreaName = t.area ?? qualArea ?? ctx.area.importedTypes.get(viewName)?.area;
      const targetArea = (resolvedAreaName !== undefined ? ctx.program.areas.get(resolvedAreaName) : undefined) ?? ctx.area;
      if (targetArea.views?.has(viewName)) {
        const argCodes = expr.args.map(a => compileExpr(a, ctx, 0));
        const viewKey = `${targetArea.areaName}::${viewName}`;
        const fnViewName =
          targetArea.areaName === ctx.area.areaName
            ? sanitizeIdent(viewName)
            : (ctx.tsNameByKey.get(viewKey)?.replace(/^_O_/, '') ?? sanitizeIdent(viewName));
        return `fn_project_${fnViewName}(${argCodes.join(', ')})`;
      }
      return `(() => { throw new Error('Unresolved call ${t.name}'); })()`;
    }
  }
}
