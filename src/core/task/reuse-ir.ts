import type { AreaEnv, ProgramEnv } from '../env.ts';
import { canonValueEquals, enumerateFiniteValues, evalIrRule, type CanonValue } from '../evaluator.ts';
import type { IrArea, IrEffect, IrExpr, IrOutcome, IrPat, IrPreEffect, IrRule } from '../ir/types.ts';
import { visitIrEffect, visitIrExpr, visitIrOutcome } from '../ir/visit.ts';

interface AlphaResult {
  readonly key: string;
  readonly nodes: number;
}

function normPat(pat: IrPat, binderMap: Map<string, string>, counter: { n: number }): string {
  switch (pat.kind) {
    case 'wildcard':
      return '_';
    case 'bool':
      return `bool(${pat.value})`;
    case 'none':
      return 'none';
    case 'in_subset':
      return `in(${pat.subset.kind === 'subset' ? `${pat.subset.area}::${pat.subset.name}` : pat.subset.kind})`;
    case 'binder': {
      const alias = `$b${counter.n++}`;
      binderMap.set(pat.name, alias);
      return `bind(${alias})`;
    }
    case 'some':
      return `some(${normPat(pat.inner, binderMap, counter)})`;
    case 'ok':
      return `ok(${normPat(pat.inner, binderMap, counter)})`;
    case 'err':
      return `err(${normPat(pat.inner, binderMap, counter)})`;
    case 'paren':
      return normPat(pat.inner, binderMap, counter);
    case 'set':
      return `set(${pat.items.join(',')})`;
    case 'tuple':
      return `tup(${pat.elements.map((e) => normPat(e, binderMap, counter)).join(',')})`;
    case 'record':
      return `rec(${pat.fieldPats.map((f) => `${f.name}:${normPat(f.pattern, binderMap, counter)}`).join(',')})`;
    case 'variant':
      return `var(${pat.typeName ?? ''}:${pat.variantName}(${pat.args.map((a) => normPat(a, binderMap, counter)).join(',')}))`;
    case 'any_of':
      return `any(${pat.items.map((i) => normPat(i, binderMap, counter)).join('|')})`;
  }
}

function normExpr(
  expr: IrExpr,
  env: ReadonlyMap<string, string>,
  counter: { n: number },
): AlphaResult {
  const join = (tag: string, parts: readonly AlphaResult[]): AlphaResult => ({
    key: `${tag}(${parts.map((p) => p.key).join(',')})`,
    nodes: 1 + parts.reduce((acc, p) => acc + p.nodes, 0),
  });

  switch (expr.kind) {
    case 'paren':
      return normExpr(expr.inner, env, counter);
    case 'labeled':
      return normExpr(expr.expr, env, counter);
    case 'unit':
      return { key: 'unit', nodes: 1 };
    case 'bool':
      return { key: `bool:${expr.value}`, nodes: 1 };
    case 'int':
      return { key: `int:${expr.value.toString()}`, nodes: 1 };
    case 'string':
      return { key: `str:${JSON.stringify(expr.value)}`, nodes: 1 };
    case 'none':
      return { key: 'none', nodes: 1 };
    case 'local':
      return { key: `var:${env.get(expr.name) ?? expr.name}`, nodes: 1 };
    case 'self':
      return { key: 'self', nodes: 1 };
    case 'state_field':
      return { key: `state:${expr.area}.${expr.field}`, nodes: 1 };
    case 'unchanged_all':
      return { key: 'unchanged_all', nodes: 1 };
    case 'ctor_ref':
      return { key: `ctor:${expr.typeName}.${expr.memberOrVariant}`, nodes: 1 };
    case 'type_ref':
      return { key: `tref:${expr.area}::${expr.name}`, nodes: 1 };
    case 'unresolved':
      return { key: `unres:${expr.segments.join('::')}`, nodes: 1 };
    case 'hole':
      return { key: 'hole', nodes: 1 };
    case 'field': {
      const t = normExpr(expr.target, env, counter);
      return { key: `field(${t.key},${expr.field})`, nodes: 1 + t.nodes };
    }
    case 'tuple_proj': {
      const t = normExpr(expr.target, env, counter);
      return { key: `proj(${t.key},${expr.index})`, nodes: 1 + t.nodes };
    }
    case 'record_lit': {
      const fs = [...expr.fields].sort((a, b) => a.name.localeCompare(b.name));
      const parts = fs.map((f) => normExpr(f.value, env, counter));
      return {
        key: `rec(${fs.map((f, i) => `${f.name}:${parts[i]!.key}`).join(',')})`,
        nodes: 1 + parts.reduce((a, p) => a + p.nodes, 0),
      };
    }
    case 'record_update': {
      const t = normExpr(expr.target, env, counter);
      const fs = [...expr.fields].sort((a, b) => a.name.localeCompare(b.name));
      const parts = fs.map((f) => normExpr(f.value, env, counter));
      return {
        key: `with(${t.key};${fs.map((f, i) => `${f.name}:${parts[i]!.key}`).join(',')})`,
        nodes: 1 + t.nodes + parts.reduce((a, p) => a + p.nodes, 0),
      };
    }
    case 'set_lit':
    case 'list_lit':
    case 'tuple_lit':
      return join(expr.kind, expr.elements.map((e) => normExpr(e, env, counter)));
    case 'map_of': {
      if (expr.comp !== undefined) {
        const iter = normExpr(expr.comp.iter, env, counter);
        const b = `$b${counter.n++}`;
        const subEnv = new Map(env);
        subEnv.set(expr.comp.item, b);
        const key = normExpr(expr.comp.key, subEnv, counter);
        const val = normExpr(expr.comp.value, subEnv, counter);
        const w = expr.comp.where !== undefined ? normExpr(expr.comp.where, subEnv, counter) : undefined;
        return {
          key: `map_comp(${b};${iter.key};${key.key}=>${val.key};${w?.key ?? ''})`,
          nodes: 1 + iter.nodes + key.nodes + val.nodes + (w?.nodes ?? 0),
        };
      }
      const parts = expr.entries.flatMap((e) => [
        normExpr(e.key, env, counter),
        normExpr(e.value, env, counter),
      ]);
      return join('map_of', parts);
    }
    case 'set_comp':
    case 'list_comp': {
      const iter = normExpr(expr.iter, env, counter);
      const b = `$b${counter.n++}`;
      const subEnv = new Map(env);
      subEnv.set(expr.item, b);
      const body = normExpr(expr.expr, subEnv, counter);
      const w = expr.where !== undefined ? normExpr(expr.where, subEnv, counter) : undefined;
      return {
        key: `${expr.kind}(${b};${iter.key};${body.key};${w?.key ?? ''})`,
        nodes: 1 + iter.nodes + body.nodes + (w?.nodes ?? 0),
      };
    }
    case 'closure': {
      const roots = normExpr(expr.roots, env, counter);
      const b = `$b${counter.n++}`;
      const subEnv = new Map(env);
      subEnv.set(expr.item, b);
      const step = normExpr(expr.step, subEnv, counter);
      return {
        key: `closure(${expr.inclusive};${b};${roots.key};${step.key})`,
        nodes: 1 + roots.nodes + step.nodes,
      };
    }
    case 'quantified': {
      const iter = normExpr(expr.iter, env, counter);
      const b = `$b${counter.n++}`;
      const subEnv = new Map(env);
      subEnv.set(expr.item, b);
      const body = normExpr(expr.body, subEnv, counter);
      return {
        key: `${expr.quantifier}(${b};${iter.key};${body.key})`,
        nodes: 1 + iter.nodes + body.nodes,
      };
    }
    case 'unary':
      return join(`un:${expr.op}`, [normExpr(expr.operand, env, counter)]);
    case 'binary':
      return join(`bin:${expr.op}`, [normExpr(expr.left, env, counter), normExpr(expr.right, env, counter)]);
    case 'if':
      return join('if', [
        normExpr(expr.cond, env, counter),
        normExpr(expr.thenExpr, env, counter),
        normExpr(expr.elseExpr, env, counter),
      ]);
    case 'let': {
      const val = normExpr(expr.value, env, counter);
      const b = `$b${counter.n++}`;
      const subEnv = new Map(env);
      subEnv.set(expr.name, b);
      const body = normExpr(expr.body, subEnv, counter);
      return { key: `let(${b}=${val.key};${body.key})`, nodes: 1 + val.nodes + body.nodes };
    }
    case 'match': {
      const scr = normExpr(expr.scrutinee, env, counter);
      let nodes = 1 + scr.nodes;
      const armKeys: string[] = [];
      for (const arm of expr.arms) {
        const binders = new Map<string, string>();
        const patKey = normPat(arm.pattern, binders, counter);
        const subEnv = new Map(env);
        for (const [orig, alias] of binders) subEnv.set(orig, alias);
        const body = normExpr(arm.expr, subEnv, counter);
        nodes += body.nodes;
        armKeys.push(`${patKey}=>${body.key}`);
      }
      return { key: `match(${expr.byPriority};${scr.key};${armKeys.join('|')})`, nodes };
    }
    case 'builtin':
      return join(`builtin:${expr.name}`, expr.args.map((a) => normExpr(a, env, counter)));
    case 'call': {
      const t = expr.target;
      const tag = `call:${t.kind}:${t.area ?? ''}:${t.name}`;
      return join(tag, expr.args.map((a) => normExpr(a, env, counter)));
    }
  }
}

function normOutcome(
  outcome: IrOutcome,
  env: ReadonlyMap<string, string>,
  counter: { n: number },
): AlphaResult {
  if (outcome.kind === 'hole') return { key: 'hole', nodes: 1 };
  return normExpr(outcome.expr, env, counter);
}

/** Alpha-normalizes a lowered Core IR rule/grid/check body and counts its IR nodes. */
export function alphaNormalizeIrRule(rule: IrRule): AlphaResult {
  const env = new Map<string, string>();
  for (let i = 0; i < rule.params.length; i++) {
    env.set(rule.params[i]!.name, `$p${i}`);
  }
  const counter = { n: 0 };
  if (rule.body.kind === 'expr') {
    return normExpr(rule.body.expr, env, counter);
  }
  let nodes = 1;
  const skipKeys = rule.body.skips.map((s) => {
    const r = normExpr(s.condition, env, counter);
    nodes += r.nodes;
    return r.key;
  });
  const branchKeys = rule.body.branches.map((br) => {
    const subEnv = new Map(env);
    let patPart = '';
    if (br.patterns !== undefined) {
      const bMap = new Map<string, string>();
      patPart = br.patterns.map((p) => normPat(p, bMap, counter)).join(',');
      for (const [orig, alias] of bMap) subEnv.set(orig, alias);
    }
    const condPart = br.condition !== undefined ? normExpr(br.condition, subEnv, counter) : undefined;
    const outPart = normOutcome(br.outcome, subEnv, counter);
    nodes += (condPart?.nodes ?? 0) + outPart.nodes;
    return `${patPart}?${condPart?.key ?? ''}=>${outPart.key}`;
  });
  const othPart =
    rule.body.otherwise !== undefined ? normOutcome(rule.body.otherwise, env, counter) : undefined;
  nodes += othPart?.nodes ?? 0;
  return {
    key: `cases(${rule.byPriority};sk:[${skipKeys.join(',')}];br:[${branchKeys.join('|')}];oth:${othPart?.key ?? ''})`,
    nodes,
  };
}

/** Checks finite-domain truth-table equivalence (2..64 tuples) between two pure `IrRule`s. */
export function areFiniteRulesTruthTableEquivalent(
  a: IrRule,
  aArea: AreaEnv,
  aIr: IrArea,
  b: IrRule,
  bArea: AreaEnv,
  bIr: IrArea,
  program: ProgramEnv,
): boolean {
  if (a.purity !== 'pure' || b.purity !== 'pure') return false;
  if (a.params.length !== b.params.length || a.params.length === 0) return false;
  const domainLists: (readonly CanonValue[])[] = [];
  let total = 1;
  for (const p of a.params) {
    const vals = enumerateFiniteValues(p.type, aArea, program, { maxSize: 64 });
    if (vals === null || vals.length === 0) return false;
    total *= vals.length;
    if (total > 64) return false;
    domainLists.push(vals);
  }
  if (total < 2 || total > 64) return false;

  let tuples: CanonValue[][] = [[]];
  for (const list of domainLists) {
    const next: CanonValue[][] = [];
    for (const prefix of tuples) {
      for (const v of list) next.push([...prefix, v]);
    }
    tuples = next;
  }

  try {
    for (const tuple of tuples) {
      const va = evalIrRule(a, tuple, aIr, aArea, program, 0);
      const vb = evalIrRule(b, tuple, bIr, bArea, program, 0);
      if (!canonValueEquals(va, vb)) return false;
    }
    return true;
  } catch {
    return false;
  }
}

/** Collects all `area::symbol` call targets reached inside an `IrExpr` / `IrEffect` / `IrPreEffect`. */
export function collectCalledTargetsFromIr(
  ownerArea: string,
  out: Set<string>,
  opts: {
    readonly exprs?: readonly IrExpr[];
    readonly outcomes?: readonly IrOutcome[];
    readonly preEffects?: readonly IrPreEffect[];
    readonly effects?: readonly IrEffect[];
  },
): void {
  const onExpr = (node: IrExpr): void => {
    if (node.kind === 'call' && node.target.kind !== 'builtin') {
      out.add(`${node.target.area ?? ownerArea}::${node.target.name}`);
    }
  };
  if (opts.exprs !== undefined) {
    for (const e of opts.exprs) visitIrExpr(e, onExpr);
  }
  if (opts.outcomes !== undefined) {
    for (const o of opts.outcomes) visitIrOutcome(o, onExpr);
  }
  if (opts.preEffects !== undefined) {
    for (const pe of opts.preEffects) {
      if (pe.kind === 'let_expr') visitIrExpr(pe.value, onExpr);
      else if (pe.kind === 'create') {
        for (const f of pe.fields) visitIrExpr(f.value, onExpr);
        if (pe.when !== undefined) visitIrExpr(pe.when, onExpr);
      } else if (pe.kind === 'create_each') {
        visitIrExpr(pe.iter, onExpr);
        for (const f of pe.fields) visitIrExpr(f.value, onExpr);
      } else if (pe.kind === 'choose') {
        if (pe.domain.kind === 'in') visitIrExpr(pe.domain.iter, onExpr);
        if (pe.where !== undefined) visitIrExpr(pe.where, onExpr);
      } else if (pe.kind === 'refuse') {
        visitIrExpr(pe.condition, onExpr);
        visitIrExpr(pe.errorExpr, onExpr);
      }
    }
  }
  if (opts.effects !== undefined) {
    for (const eff of opts.effects) visitIrEffect(eff, onExpr);
  }
}
