import { unwrapType, type SemType } from '../types.ts';
import type { CompileContext } from './context.ts';
import { sanitizeIdent, typeKey } from './names.ts';

function typeReferencesKey(
  t: SemType,
  targetKey: string,
  visited: Set<SemType> = new Set(),
): boolean {
  if (visited.has(t)) return false;
  visited.add(t);
  const u = unwrapType(t);
  switch (u.kind) {
    case 'union': {
      if (typeKey(u.area, u.name) === targetKey) return true;
      for (const args of u.variants.values()) {
        for (const at of args) {
          if (typeReferencesKey(at, targetKey, visited)) return true;
        }
      }
      return false;
    }
    case 'option':
    case 'list':
    case 'set':
      return typeReferencesKey(u.elem, targetKey, visited);
    case 'result':
      return typeReferencesKey(u.ok, targetKey, visited) || typeReferencesKey(u.err, targetKey, visited);
    case 'map':
      return typeReferencesKey(u.key, targetKey, visited) || typeReferencesKey(u.value, targetKey, visited);
    case 'tuple':
      return u.elems.some((e) => typeReferencesKey(e, targetKey, visited));
    case 'record':
      for (const ft of u.fields.values()) {
        if (typeReferencesKey(ft, targetKey, visited)) return true;
      }
      return false;
    default:
      return false;
  }
}

export type CompileArbFn = (
  t: SemType,
  ctx: CompileContext,
  stateVar: string,
  recBindings?: ReadonlyMap<string, string>,
) => string;

/** Compiles a depth-bounded fast-check arbitrary for a `rec type ... depth N` union. */
export function compileRecUnionArbitrary(
  t: Extract<SemType, { kind: 'union' }>,
  ctx: CompileContext,
  stateVar: string,
  entityAtomGuards: (sub: SemType, sVar: string, mandatoryOnly: boolean) => string[],
  compileArb: CompileArbFn,
): string {
  const tsName = ctx.tsNameByKey.get(typeKey(t.area, t.name)) ?? sanitizeIdent(t.name);
  const selfKey = typeKey(t.area, t.name);
  const maxDepth = Math.max(0, t.maxDepth ?? 4);
  const recMap = new Map<string, string>([[selfKey, '_rec(d - 1)']]);
  const leafFallbackMap = new Map<string, string>([[selfKey, `fc.constant(null as never)`]]);

  const mkBranch = (vn: string, argTs: readonly SemType[], bindings: ReadonlyMap<string, string>) => {
    const expr =
      argTs.length === 0
        ? `fc.constant({ kind: ${JSON.stringify(vn)} as const } as ${tsName})`
        : `fc.tuple(${argTs.map((at) => compileArb(at, ctx, stateVar, bindings)).join(', ')}).map((args) => ({ kind: ${JSON.stringify(vn)} as const, args } as ${tsName}))`;
    const guards = [...new Set(argTs.flatMap((at) => entityAtomGuards(at, stateVar, true)))];
    return { expr, guards, isBase: !argTs.some((at) => typeReferencesKey(at, selfKey)) };
  };

  const allBranches = [...t.variants.entries()].map(([vn, argTs]) => mkBranch(vn, argTs, recMap));
  const baseBranches = allBranches.filter((b) => b.isBase);
  const leafList =
    baseBranches.length > 0
      ? baseBranches
      : [...t.variants.entries()].map(([vn, argTs]) => mkBranch(vn, argTs, leafFallbackMap));

  const pickExpr = (list: readonly { readonly expr: string; readonly guards: readonly string[] }[]): string => {
    if (list.some((b) => b.guards.length > 0)) {
      const pushLines = list
        .map((b) => (b.guards.length > 0 ? `if (${b.guards.join(' && ')}) _bs.push(${b.expr});` : `_bs.push(${b.expr});`))
        .join(' ');
      return `(() => { const _bs: fc.Arbitrary<${tsName}>[] = []; ${pushLines} return _bs.length > 0 ? fc.oneof(..._bs) : fc.oneof(${list.map((b) => b.expr).join(', ')}); })()`;
    }
    return list.length === 1 ? list[0]!.expr : `fc.oneof(${list.map((b) => b.expr).join(', ')})`;
  };

  return `((() => { const _rec = (d: number): fc.Arbitrary<${tsName}> => { if (d <= 0) return ${pickExpr(leafList)}; return ${pickExpr(allBranches)}; }; return _rec(${maxDepth}); })())`;
}
