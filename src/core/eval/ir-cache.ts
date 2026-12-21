import type { Expr } from '../ast.ts';
import type { AreaEnv, ProgramEnv } from '../env.ts';
import { lowerExpr } from '../ir/lower-expr.ts';
import type { IrArea, IrExpr } from '../ir/types.ts';
import { formatSemType, typeEquals, type SemType } from '../types.ts';
import { canonValueToSemType } from './hints.ts';
import type { CanonValue } from './values.ts';

const astExprIrCache = new WeakMap<AreaEnv, WeakMap<Expr, IrExpr>>();
const pureFallbackCache = new WeakMap<AreaEnv, WeakMap<Expr, Map<string, IrExpr>>>();

function getAstToIrExprMap(area: AreaEnv, irArea: IrArea): WeakMap<Expr, IrExpr> {
  const cached = astExprIrCache.get(area);
  if (cached !== undefined) return cached;
  const map = new WeakMap<Expr, IrExpr>();
  for (const decl of area.spec.decls) {
    if (decl.kind !== 'RuleDecl' && decl.kind !== 'GridDecl') continue;
    const irRule = irArea.rulesByName.get(decl.name.name);
    if (irRule === undefined || irRule.span !== decl.span) continue;
    if (decl.kind === 'RuleDecl') {
      if (decl.body.kind === 'expr' && irRule.body.kind === 'expr') {
        map.set(decl.body.expr, irRule.body.expr);
      } else if (decl.body.kind === 'cases' && irRule.body.kind === 'cases') {
        for (let i = 0; i < decl.body.skips.length; i++) {
          const irSk = irRule.body.skips[i];
          if (irSk !== undefined) map.set(decl.body.skips[i]!.condition, irSk.condition);
        }
        for (let i = 0; i < decl.body.whens.length; i++) {
          const wh = decl.body.whens[i]!,
            br = irRule.body.branches[i];
          if (br !== undefined) {
            if (br.condition !== undefined) map.set(wh.condition, br.condition);
            if (wh.outcome.kind === 'expr' && br.outcome.kind === 'expr') map.set(wh.outcome.expr, br.outcome.expr);
          }
        }
        if (decl.body.otherwise?.kind === 'expr' && irRule.body.otherwise?.kind === 'expr') {
          map.set(decl.body.otherwise.expr, irRule.body.otherwise.expr);
        }
      }
    } else if (irRule.body.kind === 'cases') {
      for (let i = 0; i < decl.skips.length; i++) {
        const irSk = irRule.body.skips[i];
        if (irSk !== undefined) map.set(decl.skips[i]!.condition, irSk.condition);
      }
      for (let i = 0; i < decl.rows.length; i++) {
        const row = decl.rows[i]!,
          br = irRule.body.branches[i];
        if (br !== undefined && row.outcome.kind === 'expr' && br.outcome.kind === 'expr') {
          map.set(row.outcome.expr, br.outcome.expr);
        }
      }
    }
  }
  astExprIrCache.set(area, map);
  return map;
}

/** Resolves or caches the lowered `IrExpr` for an AST `Expr` under `env`/`selfVal`/`expectedHint`. */
export function resolveIrExprForPureEval(
  expr: Expr,
  env: ReadonlyMap<string, CanonValue>,
  irArea: IrArea,
  area: AreaEnv,
  program: ProgramEnv,
  selfVal: CanonValue | undefined,
  expectedHint: SemType | undefined,
): IrExpr {
  const indexed = getAstToIrExprMap(area, irArea).get(expr);
  if (indexed !== undefined && (expectedHint === undefined || typeEquals(indexed.type, expectedHint))) {
    return indexed;
  }
  const vars = new Map<string, SemType>();
  for (const [k, v] of env) vars.set(k, canonValueToSemType(v, area, program));
  const selfType = selfVal !== undefined ? canonValueToSemType(selfVal, area, program) : undefined;
  const sig =
    vars.size === 0 && selfType === undefined && expectedHint === undefined
      ? ''
      : `${selfType !== undefined ? formatSemType(selfType) : ''}|${expectedHint !== undefined ? formatSemType(expectedHint) : ''}|${[
          ...vars.entries(),
        ]
          .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
          .map(([k, t]) => `${k}:${formatSemType(t)}`)
          .join(',')}`;

  let areaCache = pureFallbackCache.get(area);
  if (areaCache === undefined) {
    areaCache = new WeakMap();
    pureFallbackCache.set(area, areaCache);
  }
  let sigMap = areaCache.get(expr);
  if (sigMap === undefined) {
    sigMap = new Map();
    areaCache.set(expr, sigMap);
  }
  const cached = sigMap.get(sig);
  if (cached !== undefined) return cached;

  const lowered = lowerExpr(expr, { area, program, vars, ...(selfType !== undefined ? { selfType } : {}) }, expectedHint);
  sigMap.set(sig, lowered);
  return lowered;
}
