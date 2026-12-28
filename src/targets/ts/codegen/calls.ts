import { codecForType, wireEnumMembers, type AppCodecMeta } from '../../../core/app-codec.ts';
import type { CodecOptions } from '../../../core/config-codec.ts';
import { buildProgramExternDepPlan, externCallTargetExpr, externMethodCamel, externPassArgExpr } from '../../../core/glue/extern-deps.ts';
import { needsBoxedOption } from '../../../core/ir/canonical.ts';
import type { IrExpr } from '../../../core/ir/types.ts';
import { unwrapType, type SemType } from '../../../core/types.ts';
import type { CompileContext } from './context.ts';
import { callableKey, resolveTypeNameTS, sanitizeIdent } from './names.ts';

function buildEnumMapEntries(
  t: Extract<SemType, { kind: 'enum' | 'subset' | 'lattice' }>,
  opts: CodecOptions,
  direction: 'to_extern' | 'from_extern',
): Readonly<Record<string, string>> | null {
  if (t.intValues !== undefined) return null;
  const wireMems = wireEnumMembers(t, opts);
  const entries: Record<string, string> = {};
  let changed = false;
  for (let i = 0; i < t.members.length; i++) {
    const canonM = t.members[i]!;
    const wireM = wireMems[i]!;
    if (canonM !== wireM) changed = true;
    if (direction === 'to_extern') entries[canonM] = wireM;
    else entries[wireM] = canonM;
  }
  return changed ? entries : null;
}

function resolveTypeCodec(semType: SemType, meta: AppCodecMeta | undefined): CodecOptions | undefined {
  return meta !== undefined ? codecForType(semType, meta) : undefined;
}

function needsExternConversion(semType: SemType, meta: AppCodecMeta | undefined, direction: 'to_extern' | 'from_extern'): boolean {
  const u = unwrapType(semType);
  const opts = resolveTypeCodec(semType, meta);
  switch (u.kind) {
    case 'decimal':
    case 'option':
      return true;
    case 'result':
      return direction === 'from_extern' || needsExternConversion(u.ok, meta, direction) || needsExternConversion(u.err, meta, direction);
    case 'int':
      return opts?.int === 'number';
    case 'refined':
      return u.base === 'int' && opts?.int === 'number';
    case 'enum':
    case 'subset':
    case 'lattice':
      return opts !== undefined && buildEnumMapEntries(u, opts, direction) !== null;
    case 'list':
    case 'set':
      return needsExternConversion(u.elem, meta, direction);
    case 'tuple':
      return u.elems.some(e => needsExternConversion(e, meta, direction));
    case 'record':
      return [...u.fields.values()].some(ft => needsExternConversion(ft, meta, direction));
    default:
      return false;
  }
}

function convertExternValueTs(code: string, semType: SemType, direction: 'to_extern' | 'from_extern', meta?: AppCodecMeta): string {
  if (!needsExternConversion(semType, meta, direction)) return code;
  const rec = (c: string, t: SemType): string => convertExternValueTs(c, t, direction, meta);
  const u = unwrapType(semType);
  const opts = resolveTypeCodec(semType, meta);
  const toExt = direction === 'to_extern';
  if (u.kind === 'decimal') {
    if (toExt) {
      const formatted = `formatCanonDecimal(${code})`;
      return opts?.decimal === 'number' ? `Number(${formatted})` : formatted;
    }
    return opts?.decimal === 'number' ? `parseCanonDecimalLiteral(String(${code}))` : `parseCanonDecimalLiteral(${code})`;
  }
  if (u.kind === 'int' || (u.kind === 'refined' && u.base === 'int')) {
    return opts?.int === 'number' ? (toExt ? `Number(${code})` : `BigInt(${code})`) : code;
  }
  if (u.kind === 'enum' || u.kind === 'subset' || u.kind === 'lattice') {
    const map = opts !== undefined ? buildEnumMapEntries(u, opts, direction) : null;
    if (map === null) return code;
    const wireUnion =
      toExt && opts !== undefined
        ? ` as (${wireEnumMembers(u, opts)
            .map(m => JSON.stringify(m))
            .join(' | ')})`
        : '';
    return `((_e) => (((${JSON.stringify(map)} as Record<string, string>)[_e] ?? _e)${wireUnion}))(${code})`;
  }
  if (u.kind === 'option') {
    if (toExt) {
      const absent = opts?.option === 'undefined' || opts?.option === 'omit' ? 'undefined' : 'null';
      return needsBoxedOption(u.elem)
        ? `((_o) => _o.tag === "some" ? ${rec('_o.value', u.elem)} : ${absent})(${code})`
        : `((_o) => _o === null || _o === undefined ? ${absent} : ${rec('_o', u.elem)})(${code})`;
    }
    const isAbsent =
      opts?.option === 'undefined' || opts?.option === 'omit' || opts?.option === 'nullish'
        ? '_o === null || _o === undefined'
        : '_o === null';
    return `((_o) => (${isAbsent}) ? { tag: "none" as const } : { tag: "some" as const, value: ${rec('_o', u.elem)} })(${code})`;
  }
  if (u.kind === 'result') {
    return `((_r) => _r.ok ? { ok: true as const, value: ${rec('_r.value', u.ok)} } : { ok: false as const, value: ${rec('_r.value', u.err)} })(${code})`;
  }
  if (u.kind === 'list' || u.kind === 'set') {
    return `(${code}).map((_el) => ${rec('_el', u.elem)})`;
  }
  if (u.kind === 'tuple') {
    return `((_tp) => [${u.elems.map((el, i) => rec(`_tp[${i}]`, el)).join(', ')}] as const)(${code})`;
  }
  if (u.kind === 'record') {
    const props = [...u.fields.entries()].map(([fn, ft]) => `${JSON.stringify(fn)}: ${rec(`_rc.${fn}`, ft)}`);
    return `((_rc) => ({ ${props.join(', ')} }))(${code})`;
  }
  return code;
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
        const argCodes = expr.args.map(a => convertExternValueTs(compileExpr(a, ctx, 0), a.type, 'to_extern', ctx.externCodecMeta));
        const rawCall = `${target}(${argCodes.join(', ')})`;
        return `(${convertExternValueTs(rawCall, expr.type, 'from_extern', ctx.externCodecMeta)} as ${resolveTypeNameTS(expr.type, ctx)})`;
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
