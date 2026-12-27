import type { IrExpr } from '../../../core/ir/types.ts';
import type { SemType } from '../../../core/types.ts';
import type { CompileContext } from './context.ts';
import { callableKey, resolveTypeNameTS, sanitizeIdent } from './names.ts';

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
    case 'binds_fn':
      return `((() => { throw new Error('External binds fn "${t.name}" requires TypeScript bindings'); })() as ${resolveTypeNameTS(expr.type, ctx)})`;
    case 'rule':
    case 'grid':
    case 'query': {
      const fnKey = callableKey(t.area ?? ctx.area.areaName, t.name);
      const fnName = ctx.ruleFnByKey.get(fnKey) ?? `fn_${sanitizeIdent(t.name)}`;
      const isReader = t.kind === 'query' ? true : (ctx.isReaderByKey.get(fnKey) ?? t.isStateReader);
      const argCodes = expr.args.map(a => compileExpr(a, ctx, 0));
      const fullArgs = isReader ? [ctx.readerCallCtxExpr ?? ctx.ctxVar, ...argCodes] : argCodes;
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
