import { buildTokenShingles, type CloneCandidateSkeleton } from '../clone-groups.ts';
import type { Span } from '../diagnostics.ts';
import { rawIrExprSize, subsetTypeKey } from './egraph-alpha.ts';
import { canonicalizeIrExpr, normKey, normalizeCrossAreaDomainNode, type CanonNormNode } from './egraph-canon.ts';
import type { IrAction, IrArea, IrEffect, IrExpr, IrLaw, IrOutcome, IrPat, IrPreEffect, IrQuery, IrRule } from './types.ts';

export interface AlphaResult {
  readonly key: string;
  readonly nodes: number;
  readonly tokens: readonly string[];
}

export interface CanonDeclSkeleton extends CloneCandidateSkeleton {
  readonly area: string;
  readonly kind: 'rule' | 'grid' | 'action' | 'query' | 'law';
  readonly paramCount: number;
  readonly crossAreaRuleKey?: string;
}

function isPureCrossAreaForwarder(rule: IrRule): boolean {
  if (rule.body.kind !== 'expr') return false;
  let e = rule.body.expr;
  while (e.kind === 'paren' || e.kind === 'labeled') e = e.kind === 'paren' ? e.inner : e.expr;
  if (e.kind !== 'call' || e.target.area === undefined || e.target.area === rule.area) return false;
  if (e.args.length !== rule.params.length) return false;
  return e.args.every((a, i) => {
    let u = a;
    while (u.kind === 'paren' || u.kind === 'labeled') u = u.kind === 'paren' ? u.inner : u.expr;
    return u.kind === 'local' && u.name === rule.params[i]!.name;
  });
}

function collectCanonTokens(node: CanonNormNode, tokens: string[]): void {
  switch (node.kind) {
    case 'leaf':
      tokens.push(node.tag);
      return;
    case 'un':
      tokens.push(`un:${node.op}`);
      collectCanonTokens(node.operand, tokens);
      return;
    case 'assoc':
      tokens.push(`assoc:${node.op}`);
      for (const it of node.items) collectCanonTokens(it, tokens);
      return;
    case 'bin':
      tokens.push(`bin:${node.op}`);
      collectCanonTokens(node.left, tokens);
      collectCanonTokens(node.right, tokens);
      return;
    case 'member_set':
      tokens.push(`mem:${node.members.length}`);
      collectCanonTokens(node.target, tokens);
      for (const m of node.members) collectCanonTokens(m, tokens);
      return;
    case 'if':
      tokens.push('if');
      collectCanonTokens(node.cond, tokens);
      collectCanonTokens(node.thenNode, tokens);
      collectCanonTokens(node.elseNode, tokens);
      return;
    case 'node':
      tokens.push(node.tag);
      for (const a of node.args) collectCanonTokens(a, tokens);
      return;
  }
}

function normPat(pat: IrPat, binderMap: Map<string, string>, counter: { n: number }, tokens: string[]): string {
  switch (pat.kind) {
    case 'wildcard':
      tokens.push('pat:_');
      return '_';
    case 'bool':
      tokens.push(`pat:bool:${pat.value}`);
      return `bool(${pat.value})`;
    case 'none':
      tokens.push('pat:none');
      return 'none';
    case 'in_subset': {
      const k = subsetTypeKey(pat.subset);
      tokens.push(`pat:in:${k}`);
      return `in(${k})`;
    }
    case 'binder': {
      const alias = `$b${counter.n++}`;
      binderMap.set(pat.name, alias);
      const subTag = pat.subset !== undefined ? `:${subsetTypeKey(pat.subset)}` : '';
      tokens.push(`pat:bind:${alias}${subTag}`);
      return `bind(${alias}${subTag})`;
    }
    case 'some':
      tokens.push('pat:some');
      return `some(${normPat(pat.inner, binderMap, counter, tokens)})`;
    case 'ok':
      tokens.push('pat:ok');
      return `ok(${normPat(pat.inner, binderMap, counter, tokens)})`;
    case 'err':
      tokens.push('pat:err');
      return `err(${normPat(pat.inner, binderMap, counter, tokens)})`;
    case 'paren':
      return normPat(pat.inner, binderMap, counter, tokens);
    case 'set':
      tokens.push(`pat:set:${pat.items.length}`);
      return `set(${pat.items.join(',')})`;
    case 'tuple':
      tokens.push('pat:tup');
      return `tup(${pat.elements.map(e => normPat(e, binderMap, counter, tokens)).join(',')})`;
    case 'record':
      tokens.push('pat:rec');
      return `rec(${pat.fieldPats.map(f => `${f.name}:${normPat(f.pattern, binderMap, counter, tokens)}`).join(',')})`;
    case 'variant':
      tokens.push(`pat:var:${pat.variantName}`);
      return `var(${pat.typeName ?? ''}:${pat.variantName}(${pat.args.map(a => normPat(a, binderMap, counter, tokens)).join(',')}))`;
    case 'any_of':
      tokens.push('pat:any');
      return `any(${pat.items.map(i => normPat(i, binderMap, counter, tokens)).join('|')})`;
  }
}

function normExpr(
  expr: IrExpr,
  env: ReadonlyMap<string, string>,
  counter: { n: number },
  tokens: string[],
): { readonly key: string; readonly nodes: number } {
  const join = (tag: string, subExprs: readonly IrExpr[], subEnv = env): { readonly key: string; readonly nodes: number } => {
    tokens.push(tag);
    const parts = subExprs.map(e => normExpr(e, subEnv, counter, tokens));
    return { key: `${tag}(${parts.map(p => p.key).join(',')})`, nodes: 1 + parts.reduce((acc, p) => acc + p.nodes, 0) };
  };
  const leaf = (tok: string): { readonly key: string; readonly nodes: number } => {
    tokens.push(tok);
    return { key: tok, nodes: 1 };
  };

  switch (expr.kind) {
    case 'paren':
      return normExpr(expr.inner, env, counter, tokens);
    case 'labeled':
      return normExpr(expr.expr, env, counter, tokens);
    case 'unit':
      return leaf('unit');
    case 'bool':
      return leaf(`bool:${expr.value}`);
    case 'int':
      return leaf(`int:${expr.value.toString()}`);
    case 'decimal':
      return leaf(`dec:${expr.mantissa.toString()}e-${expr.scale}`);
    case 'combinator': {
      const nextEnv = new Map(env);
      const bItem = `$c${counter.n++}`;
      nextEnv.set(expr.itemParam, bItem);
      if (expr.accParam !== undefined) nextEnv.set(expr.accParam, `$a${counter.n++}`);
      const listPart = normExpr(expr.list, env, counter, tokens);
      const initPart = expr.init !== undefined ? normExpr(expr.init, env, counter, tokens) : null;
      const bodyParts =
        expr.sortKeys !== undefined
          ? expr.sortKeys.map(sk => `${sk.direction}:${normExpr(sk.expr, nextEnv, counter, tokens).key}`)
          : [normExpr(expr.body, nextEnv, counter, tokens).key];
      tokens.push(`comb:${expr.combinator}`);
      return {
        key: `${expr.combinator}(${listPart.key}${initPart ? `,${initPart.key}` : ''};${bodyParts.join(',')})`,
        nodes: 1 + listPart.nodes + (initPart?.nodes ?? 0) + bodyParts.length,
      };
    }
    case 'string':
      return leaf(`str:${JSON.stringify(expr.value)}`);
    case 'none':
      return leaf('none');
    case 'local':
      return leaf(`var:${env.get(expr.name) ?? expr.name}`);
    case 'self':
      return leaf('self');
    case 'state_field':
      return leaf(`state:${expr.area}.${expr.field}`);
    case 'unchanged_all':
      return leaf('unchanged_all');
    case 'ctor_ref':
      return leaf(`ctor:${expr.typeName}.${expr.memberOrVariant}`);
    case 'type_ref':
      return leaf(`tref:${expr.area}::${expr.name}`);
    case 'unresolved':
      return leaf(`unres:${expr.segments.join('::')}`);
    case 'hole':
      return leaf('hole');
    case 'field': {
      tokens.push(`field:${expr.field}`);
      const t = normExpr(expr.target, env, counter, tokens);
      return { key: `field(${t.key},${expr.field})`, nodes: 1 + t.nodes };
    }
    case 'tuple_proj': {
      tokens.push(`proj:${expr.index}`);
      const t = normExpr(expr.target, env, counter, tokens);
      return { key: `proj(${t.key},${expr.index})`, nodes: 1 + t.nodes };
    }
    case 'record_lit': {
      tokens.push('rec');
      const fs = [...expr.fields].sort((a, b) => a.name.localeCompare(b.name));
      const parts = fs.map(f => {
        tokens.push(`rf:${f.name}`);
        return normExpr(f.value, env, counter, tokens);
      });
      return { key: `rec(${fs.map((f, i) => `${f.name}:${parts[i]!.key}`).join(',')})`, nodes: 1 + parts.reduce((a, p) => a + p.nodes, 0) };
    }
    case 'record_update': {
      tokens.push('with');
      const t = normExpr(expr.target, env, counter, tokens);
      const fs = [...expr.fields].sort((a, b) => a.name.localeCompare(b.name));
      const parts = fs.map(f => {
        tokens.push(`wf:${f.name}`);
        return normExpr(f.value, env, counter, tokens);
      });
      return {
        key: `with(${t.key};${fs.map((f, i) => `${f.name}:${parts[i]!.key}`).join(',')})`,
        nodes: 1 + t.nodes + parts.reduce((a, p) => a + p.nodes, 0),
      };
    }
    case 'set_lit':
    case 'list_lit':
    case 'tuple_lit':
      return join(expr.kind, expr.elements);
    case 'map_of': {
      if (expr.comp !== undefined) {
        tokens.push('map_comp');
        const iter = normExpr(expr.comp.iter, env, counter, tokens);
        const b = `$b${counter.n++}`;
        const subEnv = new Map(env);
        subEnv.set(expr.comp.item, b);
        const key = normExpr(expr.comp.key, subEnv, counter, tokens);
        const val = normExpr(expr.comp.value, subEnv, counter, tokens);
        const w = expr.comp.where !== undefined ? normExpr(expr.comp.where, subEnv, counter, tokens) : undefined;
        return {
          key: `map_comp(${b};${iter.key};${key.key}=>${val.key};${w?.key ?? ''})`,
          nodes: 1 + iter.nodes + key.nodes + val.nodes + (w?.nodes ?? 0),
        };
      }
      return join(
        'map_of',
        expr.entries.flatMap(e => [e.key, e.value]),
      );
    }
    case 'set_comp':
    case 'list_comp': {
      tokens.push(expr.kind);
      const iter = normExpr(expr.iter, env, counter, tokens);
      const b = `$b${counter.n++}`;
      const subEnv = new Map(env);
      subEnv.set(expr.item, b);
      const body = normExpr(expr.expr, subEnv, counter, tokens);
      const w = expr.where !== undefined ? normExpr(expr.where, subEnv, counter, tokens) : undefined;
      return { key: `${expr.kind}(${b};${iter.key};${body.key};${w?.key ?? ''})`, nodes: 1 + iter.nodes + body.nodes + (w?.nodes ?? 0) };
    }
    case 'closure':
    case 'terminal':
    case 'join_over': {
      tokens.push(expr.kind);
      const first = normExpr(
        expr.kind === 'terminal' ? expr.start : expr.kind === 'closure' ? expr.roots : expr.iter,
        env,
        counter,
        tokens,
      );
      const b = `$b${counter.n++}`;
      const subEnv = new Map(env);
      subEnv.set(expr.item, b);
      const second = normExpr(expr.kind === 'join_over' ? expr.body : expr.step, subEnv, counter, tokens);
      const tag = expr.kind === 'closure' ? `closure(${expr.inclusive}` : `${expr.kind}(`;
      return { key: `${tag};${b};${first.key};${second.key})`, nodes: 1 + first.nodes + second.nodes };
    }
    case 'quantified': {
      tokens.push(expr.quantifier);
      const iter = normExpr(expr.iter, env, counter, tokens);
      const b = `$b${counter.n++}`;
      const subEnv = new Map(env);
      subEnv.set(expr.item, b);
      const body = normExpr(expr.body, subEnv, counter, tokens);
      return { key: `${expr.quantifier}(${b};${iter.key};${body.key})`, nodes: 1 + iter.nodes + body.nodes };
    }
    case 'unary':
      return join(`un:${expr.op}`, [expr.operand]);
    case 'binary':
      return join(`bin:${expr.op}`, [expr.left, expr.right]);
    case 'if':
      return join('if', [expr.cond, expr.thenExpr, expr.elseExpr]);
    case 'let': {
      tokens.push('let');
      const val = normExpr(expr.value, env, counter, tokens);
      const b = `$b${counter.n++}`;
      const subEnv = new Map(env);
      subEnv.set(expr.name, b);
      const body = normExpr(expr.body, subEnv, counter, tokens);
      return { key: `let(${b}=${val.key};${body.key})`, nodes: 1 + val.nodes + body.nodes };
    }
    case 'match': {
      tokens.push(`match:${expr.byPriority}`);
      const scr = normExpr(expr.scrutinee, env, counter, tokens);
      let nodes = 1 + scr.nodes;
      const armKeys: string[] = [];
      for (const arm of expr.arms) {
        const binders = new Map<string, string>();
        const patKey = normPat(arm.pattern, binders, counter, tokens);
        const subEnv = new Map(env);
        for (const [orig, alias] of binders) subEnv.set(orig, alias);
        const body = normExpr(arm.expr, subEnv, counter, tokens);
        nodes += body.nodes;
        armKeys.push(`${patKey}=>${body.key}`);
      }
      return { key: `match(${expr.byPriority};${scr.key};${armKeys.join('|')})`, nodes };
    }
    case 'builtin':
      return join(`builtin:${expr.name}`, expr.args);
    case 'call':
      return join(`call:${expr.target.kind}:${expr.target.area ?? ''}:${expr.target.name}`, expr.args);
  }
}

function normOutcome(outcome: IrOutcome, env: ReadonlyMap<string, string>, counter: { n: number }, tokens: string[]) {
  if (outcome.kind === 'hole') {
    tokens.push('hole');
    return { key: 'hole', nodes: 1 };
  }
  return normExpr(outcome.expr, env, counter, tokens);
}

/** Alpha-normalizes a lowered Core IR rule/grid/check body and emits structural tokens. */
export function alphaNormalizeIrRule(rule: IrRule): AlphaResult {
  const env = new Map<string, string>();
  for (let i = 0; i < rule.params.length; i++) env.set(rule.params[i]!.name, `$p${i}`);
  const counter = { n: 0 };
  const tokens: string[] = [];
  if (rule.body.kind === 'expr') {
    const canon = canonicalizeIrExpr(rule.body.expr, env);
    collectCanonTokens(canon.node, tokens);
    return { key: canon.key, nodes: Math.max(canon.size, rawIrExprSize(rule.body.expr)), tokens };
  }
  let nodes = 1;
  tokens.push(`cases:${rule.byPriority}`);
  const skipKeys = rule.body.skips.map(s => {
    tokens.push('skip');
    const r = normExpr(s.condition, env, counter, tokens);
    nodes += r.nodes;
    return r.key;
  });
  const branchKeys = rule.body.branches.map(br => {
    const subEnv = new Map(env);
    let patPart = '';
    if (br.patterns !== undefined) {
      const bMap = new Map<string, string>();
      patPart = br.patterns.map(p => normPat(p, bMap, counter, tokens)).join(',');
      for (const [orig, alias] of bMap) subEnv.set(orig, alias);
    }
    const condPart = br.condition !== undefined ? normExpr(br.condition, subEnv, counter, tokens) : undefined;
    const outPart = normOutcome(br.outcome, subEnv, counter, tokens);
    nodes += (condPart?.nodes ?? 0) + outPart.nodes;
    return `${patPart}?${condPart?.key ?? ''}=>${outPart.key}`;
  });
  const othPart = rule.body.otherwise !== undefined ? normOutcome(rule.body.otherwise, env, counter, tokens) : undefined;
  nodes += othPart?.nodes ?? 0;
  return {
    key: `cases(${rule.byPriority};sk:[${skipKeys.join(',')}];br:[${branchKeys.join('|')}];oth:${othPart?.key ?? ''})`,
    nodes,
    tokens,
  };
}

function normPreEffects(preEffects: readonly IrPreEffect[], env: Map<string, string>, counter: { n: number }, tokens: string[]): string[] {
  const out: string[] = [];
  for (const pe of preEffects) {
    if (pe.kind === 'let_expr') {
      tokens.push('pe:let');
      const v = normExpr(pe.value, env, counter, tokens);
      const b = `$b${counter.n++}`;
      env.set(pe.name, b);
      out.push(`let:${b}=${v.key}`);
    } else if (pe.kind === 'create' || pe.kind === 'create_each') {
      tokens.push(`pe:${pe.kind}:${pe.entityName}`);
      if (pe.kind === 'create_each') {
        const it = normExpr(pe.iter, env, counter, tokens);
        const bItem = `$b${counter.n++}`;
        const subEnv = new Map(env);
        subEnv.set(pe.item, bItem);
        const fs = pe.fields.map(f => `${f.name}:${normExpr(f.value, subEnv, counter, tokens).key}`).join(',');
        const b = `$b${counter.n++}`;
        env.set(pe.name, b);
        out.push(`create_each:${b}(${bItem} in ${it.key}){${fs}}`);
      } else {
        const fs = pe.fields.map(f => `${f.name}:${normExpr(f.value, env, counter, tokens).key}`).join(',');
        const w = pe.when !== undefined ? normExpr(pe.when, env, counter, tokens).key : '';
        const b = `$b${counter.n++}`;
        env.set(pe.name, b);
        out.push(`create:${b}{${fs};w:${w}}`);
      }
    } else if (pe.kind === 'choose') {
      tokens.push('pe:choose');
      const dom = pe.domain.kind === 'in' ? normExpr(pe.domain.iter, env, counter, tokens).key : 'type';
      const b = `$b${counter.n++}`;
      env.set(pe.binderName, b);
      env.set(pe.name, b);
      const w = pe.where !== undefined ? normExpr(pe.where, env, counter, tokens).key : '';
      out.push(`choose:${b}(${dom};${w})`);
    } else if (pe.kind === 'refuse') {
      tokens.push('pe:refuse');
      out.push(`refuse(${normExpr(pe.condition, env, counter, tokens).key}=>${normExpr(pe.errorExpr, env, counter, tokens).key})`);
    }
  }
  return out;
}

function normEffects(effects: readonly IrEffect[], env: ReadonlyMap<string, string>, counter: { n: number }, tokens: string[]): string[] {
  return effects.map(eff => {
    tokens.push(`eff:${eff.kind}`);
    switch (eff.kind) {
      case 'assign_state':
        return `set:${eff.field}=${normExpr(eff.value, env, counter, tokens).key}`;
      case 'assign_entity':
        return `sete:${env.get(eff.targetVar) ?? eff.targetVar}.${eff.field}=${normExpr(eff.value, env, counter, tokens).key}`;
      case 'destroy':
        return `del:${env.get(eff.targetVar) ?? eff.targetVar}`;
      case 'ghost_block':
        return `ghost{${normEffects(eff.effects, env, counter, tokens).join(';')}}`;
      case 'hole':
        return 'hole';
      case 'if': {
        const c = normExpr(eff.condition, env, counter, tokens).key;
        const th = normEffects(eff.thenEffects, env, counter, tokens).join(';');
        const el = eff.elseEffects ? normEffects(eff.elseEffects, env, counter, tokens).join(';') : '';
        return `if(${c}){${th}}else{${el}}`;
      }
      case 'block': {
        const sub = new Map(env);
        const bs = eff.bindings
          .map(bd => {
            const val = normExpr(bd.value, sub, counter, tokens).key;
            const b = `$b${counter.n++}`;
            sub.set(bd.name, b);
            return `${b}=${val}`;
          })
          .join(',');
        return `blk(${bs}){${normEffects(eff.effects, sub, counter, tokens).join(';')}}`;
      }
      case 'for_each': {
        const sub = new Map(env);
        const b = `$b${counter.n++}`;
        sub.set(eff.item, b);
        const w = eff.where !== undefined ? normExpr(eff.where, sub, counter, tokens).key : '';
        return `for(${b}:${eff.entityName};${w}){${normEffects(eff.effects, sub, counter, tokens).join(';')}}`;
      }
      case 'for_each_in': {
        const iter = normExpr(eff.iter, env, counter, tokens).key;
        const sub = new Map(env);
        const b = `$b${counter.n++}`;
        sub.set(eff.item, b);
        return `forin(${b}:${iter}){${normEffects(eff.effects, sub, counter, tokens).join(';')}}`;
      }
    }
  });
}

export function alphaNormalizeIrActionOrQuery(decl: IrAction | IrQuery, kind: 'action' | 'query'): AlphaResult {
  const env = new Map<string, string>();
  for (let i = 0; i < decl.params.length; i++) env.set(decl.params[i]!.name, `$p${i}`);
  const counter = { n: 0 };
  const tokens: string[] = [kind];
  const reqs = decl.requires.map(r => {
    tokens.push('req');
    return normExpr(r, env, counter, tokens).key;
  });
  const pes = normPreEffects(decl.preEffects, env, counter, tokens);
  const effs = kind === 'action' ? normEffects((decl as IrAction).effects, env, counter, tokens) : [];
  const ret = decl.returnExpr !== undefined ? (tokens.push('ret'), normExpr(decl.returnExpr, env, counter, tokens).key) : '';
  return {
    key: `${kind}(p:${decl.params.length};r:[${reqs.join(',')}];pe:[${pes.join(',')}];e:[${effs.join(',')}];ret:${ret})`,
    nodes: tokens.length,
    tokens,
  };
}

/** Alpha-normalizes a lowered Core IR `law` declaration and emits structural tokens. */
export function alphaNormalizeIrLaw(law: IrLaw): AlphaResult {
  const env = new Map<string, string>();
  const qParts: string[] = [];
  let qIdx = 0;
  const tokens: string[] = [`law:${law.mode}`];
  for (const q of law.quantifiers) {
    if (q.kind === 'vars') {
      for (const n of q.names) env.set(n, `$q${qIdx++}`);
      qParts.push(`v:${q.domainKind}:${q.names.length}`);
      tokens.push(`q:${q.domainKind}`);
    } else {
      if (q.resultVar !== undefined) env.set(q.resultVar, `$res${qIdx++}`);
      qParts.push(`step:${q.actionArea ?? ''}:${q.actionName ?? ''}`);
      tokens.push(`step:${q.actionName ?? ''}`);
    }
  }
  const whereCanon = law.where !== undefined ? canonicalizeIrExpr(law.where, env) : null;
  if (whereCanon !== null) {
    tokens.push('where');
    collectCanonTokens(whereCanon.node, tokens);
  }
  const bodyCanon = canonicalizeIrExpr(law.body, env);
  collectCanonTokens(bodyCanon.node, tokens);
  return {
    key: `law(${law.mode};tags:[${law.tagTargets.join(',')}];q:[${qParts.join(',')}];w:${whereCanon?.key ?? ''};b:${bodyCanon.key})`,
    nodes: (whereCanon?.size ?? 0) + bodyCanon.size + qParts.length,
    tokens,
  };
}

/** Extracts alpha-normalized skeletons + 4-gram shingles for all rules, grids, actions, queries, and laws in `irArea`. */
export function extractAreaIrSkeletons(resolveFile: string | ((span: Span) => string), irArea: IrArea): CanonDeclSkeleton[] {
  const fileFor = typeof resolveFile === 'string' ? () => resolveFile : resolveFile;
  const out: CanonDeclSkeleton[] = [];
  for (const r of irArea.rules) {
    const alpha = alphaNormalizeIrRule(r);
    let crossAreaRuleKey: string | undefined;
    if (r.sourceKind === 'rule' && r.body.kind === 'expr' && !isPureCrossAreaForwarder(r)) {
      const env = new Map(r.params.map((pm, i) => [pm.name, `$p${i}`]));
      const canon = canonicalizeIrExpr(r.body.expr, env);
      crossAreaRuleKey = `rule(${r.params.length}:${normKey(normalizeCrossAreaDomainNode(canon.node))})`;
    }
    out.push({
      area: irArea.areaName,
      kind: r.sourceKind,
      file: fileFor(r.span),
      name: r.name,
      line: r.span.start.line,
      endLine: r.span.end.line,
      paramCount: r.params.length,
      nodeCount: Math.max(alpha.tokens.length, alpha.nodes),
      exactKey: alpha.key,
      shingles: buildTokenShingles(alpha.tokens),
      ...(crossAreaRuleKey !== undefined ? { crossAreaRuleKey } : {}),
    });
  }
  for (const q of irArea.queries) {
    const alpha = alphaNormalizeIrActionOrQuery(q, 'query');
    out.push({
      area: irArea.areaName,
      kind: 'query',
      file: fileFor(q.span),
      name: q.name,
      line: q.span.start.line,
      endLine: q.span.end.line,
      paramCount: q.params.length,
      nodeCount: alpha.tokens.length,
      exactKey: alpha.key,
      shingles: buildTokenShingles(alpha.tokens),
    });
  }
  for (const a of irArea.actions) {
    const alpha = alphaNormalizeIrActionOrQuery(a, 'action');
    out.push({
      area: irArea.areaName,
      kind: 'action',
      file: fileFor(a.span),
      name: a.name,
      line: a.span.start.line,
      endLine: a.span.end.line,
      paramCount: a.params.length,
      nodeCount: alpha.tokens.length,
      exactKey: alpha.key,
      shingles: buildTokenShingles(alpha.tokens),
    });
  }
  for (const law of irArea.laws) {
    const alpha = alphaNormalizeIrLaw(law);
    out.push({
      area: irArea.areaName,
      kind: 'law',
      file: fileFor(law.span),
      name: law.name,
      line: law.span.start.line,
      endLine: law.span.end.line,
      paramCount: law.quantifiers.length,
      nodeCount: alpha.tokens.length,
      exactKey: alpha.key,
      shingles: buildTokenShingles(alpha.tokens),
    });
  }
  return out;
}
