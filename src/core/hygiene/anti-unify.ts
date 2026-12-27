/**
 * Pure Core pillar 4 (`W531` — anti-unification / LGG unfactored repetition checks).
 * Zero `node:` / `bun:` / `typescript` imports.
 */

import { areaObligationsForOrigin } from '../canon_core.rules.canon.ts';
import { classifyLggCompression } from '../canon_guardrails.rules.canon.ts';
import type { LggCompressionVerdict, LggVariationKind } from '../canon_guardrails.types.canon.ts';
import { selectProgressiveBand } from '../clone-groups.ts';
import type { CanonConfig } from '../config.ts';
import { effectiveSpecHygieneMode, shouldUseProgressiveBands } from '../config-hygiene.ts';
import { makeDiagnostic, type Diagnostic } from '../diagnostics.ts';
import { fileForSpan, type ProgramEnv } from '../env.ts';
import { isSpecHygieneAllowlisted } from '../hygiene-canon.ts';
import { attachSpecHygieneRatchetKey } from '../hygiene-ratchet.ts';
import { getOrLowerArea } from '../ir/lower.ts';
import type { IrAction, IrArea, IrExpr, IrLaw, IrPat } from '../ir/types.ts';

interface NormNode {
  readonly tag: string;
  readonly children: readonly NormNode[];
}

function nodeSize(n: NormNode): number {
  let total = 1;
  for (const c of n.children) total += nodeSize(c);
  return total;
}

function serializeNorm(n: NormNode): string {
  return n.children.length === 0 ? n.tag : `${n.tag}(${n.children.map(serializeNorm).join(',')})`;
}

function subsetTag(t: import('../types.ts').SemType | undefined): string {
  if (t === undefined) return '';
  if (t.kind === 'subset') return `${t.parentEnum.area}::${t.parentEnum.name}:${t.members.join('|')}`;
  if (t.kind === 'enum' || t.kind === 'lattice') return `${t.area}::${t.name}`;
  return t.kind;
}

function alphaPat(p: IrPat, binders: Map<string, string>, depthOffset = 0): NormNode {
  switch (p.kind) {
    case 'wildcard': return { tag: '_', children: [] };
    case 'bool': return { tag: `b:${p.value}`, children: [] };
    case 'none': return { tag: 'none', children: [] };
    case 'binder': {
      const id = `v${depthOffset + binders.size}`;
      binders.set(p.name, id);
      return { tag: p.subset ? `bind:${id}:${subsetTag(p.subset)}` : `bind:${id}`, children: [] };
    }
    case 'set': return { tag: `pset:${p.items.join('|')}`, children: [] };
    case 'in_subset': return { tag: `psub:${subsetTag(p.subset)}`, children: [] };
    case 'variant': return { tag: `var:${p.variantName}`, children: p.args.map(a => alphaPat(a, binders, depthOffset)) };
    case 'record':
      return {
        tag: `prec:${p.typeName ?? ''}`,
        children: [...p.fieldPats].sort((a, b) => a.name.localeCompare(b.name)).map(f => ({ tag: f.name, children: [alphaPat(f.pattern, binders, depthOffset)] })),
      };
    case 'tuple': return { tag: 'ptup', children: p.elements.map(e => alphaPat(e, binders, depthOffset)) };
    case 'any_of': return { tag: 'por', children: p.items.map(o => alphaPat(o, binders, depthOffset)) };
    case 'some':
    case 'ok':
    case 'err':
    case 'paren': return { tag: p.kind, children: [alphaPat(p.inner, binders, depthOffset)] };
  }
}

interface HoleContext {
  readonly targetTypeKey: string;
  readonly hitValues: string[];
}

function exprFiniteKey(expr: IrExpr): { readonly typeKey: string; readonly value: string; readonly totalMembers: number; readonly allMembers: readonly string[] } | null {
  if (expr.kind === 'bool') {
    return { typeKey: 'Bool', value: String(expr.value), totalMembers: 2, allMembers: ['false', 'true'] };
  }
  if (expr.kind === 'ctor_ref' && (expr.ctorKind === 'enum' || expr.ctorKind === 'lattice')) {
    const t = expr.type;
    if (t.kind === 'enum' || t.kind === 'lattice') {
      return { typeKey: `${t.area}::${t.name}`, value: expr.memberOrVariant, totalMembers: t.members.length, allMembers: t.members };
    }
    if (t.kind === 'subset') {
      return { typeKey: `${t.parentEnum.area}::${t.parentEnum.name}`, value: expr.memberOrVariant, totalMembers: t.members.length, allMembers: t.members };
    }
  }
  return null;
}

function alphaExpr(expr: IrExpr, env: ReadonlyMap<string, string>, hole?: HoleContext): NormNode {
  if (hole !== undefined) {
    const fk = exprFiniteKey(expr);
    if (fk !== null && fk.typeKey === hole.targetTypeKey) {
      hole.hitValues.push(fk.value);
      return { tag: `@hole(${fk.typeKey})`, children: [] };
    }
  }
  switch (expr.kind) {
    case 'unit':
    case 'none':
    case 'self':
    case 'unchanged_all': return { tag: expr.kind, children: [] };
    case 'bool': return { tag: `b:${expr.value}`, children: [] };
    case 'int': return { tag: `i:${expr.raw}`, children: [] };
    case 'decimal': return { tag: `d:${expr.raw}`, children: [] };
    case 'string': return { tag: `s:${JSON.stringify(expr.value)}`, children: [] };
    case 'local': return { tag: `l:${env.get(expr.name) ?? expr.name}`, children: [] };
    case 'state_field': return { tag: `sf:${expr.area}.${expr.field}`, children: [] };
    case 'paren': return alphaExpr(expr.inner, env, hole);
    case 'labeled': return alphaExpr(expr.expr, env, hole);
    case 'unary': return { tag: `u:${expr.op}`, children: [alphaExpr(expr.operand, env, hole)] };
    case 'binary': return { tag: `bin:${expr.op}`, children: [alphaExpr(expr.left, env, hole), alphaExpr(expr.right, env, hole)] };
    case 'if': return { tag: 'if', children: [alphaExpr(expr.cond, env, hole), alphaExpr(expr.thenExpr, env, hole), alphaExpr(expr.elseExpr, env, hole)] };
    case 'let': {
      const val = alphaExpr(expr.value, env, hole);
      const next = new Map(env);
      next.set(expr.name, `b${next.size}`);
      return { tag: 'let', children: [val, alphaExpr(expr.body, next, hole)] };
    }
    case 'field': return { tag: `f:.${expr.field}`, children: [alphaExpr(expr.target, env, hole)] };
    case 'tuple_proj': return { tag: `tp:${expr.index}`, children: [alphaExpr(expr.target, env, hole)] };
    case 'record_lit':
      return { tag: `rec:${expr.typeName ?? ''}`, children: [...expr.fields].sort((a, b) => a.name.localeCompare(b.name)).map(f => ({ tag: f.name, children: [alphaExpr(f.value, env, hole)] })) };
    case 'record_update':
      return { tag: 'rec_upd', children: [alphaExpr(expr.target, env, hole), ...[...expr.fields].sort((a, b) => a.name.localeCompare(b.name)).map(f => ({ tag: f.name, children: [alphaExpr(f.value, env, hole)] }))] };
    case 'set_lit':
    case 'list_lit':
    case 'tuple_lit': return { tag: expr.kind, children: expr.elements.map(e => alphaExpr(e, env, hole)) };
    case 'call': {
      const targetName =
        expr.target.kind === 'rule' || expr.target.kind === 'grid' || expr.target.kind === 'query' || expr.target.kind === 'binds_fn'
          ? `${expr.target.kind}:${expr.target.area ?? ''}::${expr.target.name}`
          : `${expr.target.kind}:${expr.target.name}`;
      return { tag: `call:${targetName}`, children: expr.args.map(a => alphaExpr(a, env, hole)) };
    }
    case 'builtin': return { tag: `bi:${expr.name}`, children: expr.args.map(a => alphaExpr(a, env, hole)) };
    case 'ctor_ref': return { tag: `ctor:${expr.typeName}.${expr.memberOrVariant}`, children: [] };
    case 'match':
      return {
        tag: `match:${expr.byPriority ? 'p' : 'd'}`,
        children: [alphaExpr(expr.scrutinee, env, hole), ...expr.arms.map(a => {
          const binders = new Map<string, string>();
          const pNode = alphaPat(a.pattern, binders, env.size);
          const next = new Map(env);
          for (const [k, v] of binders) next.set(k, v);
          return { tag: 'arm', children: [pNode, alphaExpr(a.expr, next, hole)] };
        })],
      };
    case 'quantified': {
      const next = new Map(env);
      next.set(expr.item, `q${next.size}`);
      return { tag: `q:${expr.quantifier}`, children: [alphaExpr(expr.iter, env, hole), alphaExpr(expr.body, next, hole)] };
    }
    case 'combinator': {
      const next = new Map(env);
      if (expr.accParam !== undefined) next.set(expr.accParam, `a${next.size}`);
      next.set(expr.itemParam, `c${next.size}`);
      const kids: NormNode[] = [alphaExpr(expr.list, env, hole)];
      if (expr.init !== undefined) kids.push(alphaExpr(expr.init, env, hole));
      kids.push(alphaExpr(expr.body, next, hole));
      if (expr.sortKeys !== undefined) {
        for (const sk of expr.sortKeys) kids.push({ tag: `sk:${sk.direction}`, children: [alphaExpr(sk.expr, next, hole)] });
      }
      return { tag: `comb:${expr.combinator}`, children: kids };
    }
    case 'set_comp':
    case 'list_comp': {
      const next = new Map(env);
      next.set(expr.item, `c${next.size}`);
      const kids: NormNode[] = [alphaExpr(expr.iter, env, hole), alphaExpr(expr.expr, next, hole)];
      if (expr.where !== undefined) kids.push(alphaExpr(expr.where, next, hole));
      return { tag: expr.kind, children: kids };
    }
    case 'map_of': {
      const kids: NormNode[] = [...expr.entries]
        .map(e => ({ tag: 'me', children: [alphaExpr(e.key, env, hole), alphaExpr(e.value, env, hole)] }))
        .sort((a, b) => serializeNorm(a).localeCompare(serializeNorm(b)));
      if (expr.comp !== undefined) {
        const next = new Map(env);
        next.set(expr.comp.item, `m${next.size}`);
        const cKids: NormNode[] = [alphaExpr(expr.comp.iter, env, hole), alphaExpr(expr.comp.key, next, hole), alphaExpr(expr.comp.value, next, hole)];
        if (expr.comp.where !== undefined) cKids.push(alphaExpr(expr.comp.where, next, hole));
        kids.push({ tag: 'mcomp', children: cKids });
      }
      return { tag: 'map_of', children: kids };
    }
    case 'closure': {
      const next = new Map(env);
      next.set(expr.item, `cl${next.size}`);
      return { tag: `closure:${expr.inclusive ? 'inc' : 'exc'}`, children: [alphaExpr(expr.roots, env, hole), alphaExpr(expr.step, next, hole)] };
    }
    case 'terminal': {
      const next = new Map(env);
      next.set(expr.item, `tm${next.size}`);
      return { tag: `terminal:${expr.maxHops ?? ''}`, children: [alphaExpr(expr.start, env, hole), alphaExpr(expr.step, next, hole)] };
    }
    case 'join_over': {
      const next = new Map(env);
      next.set(expr.item, `j${next.size}`);
      return { tag: `join:${expr.iterKind}`, children: [alphaExpr(expr.iter, env, hole), alphaExpr(expr.body, next, hole)] };
    }
    default: return { tag: expr.kind, children: [] };
  }
}

function collectFiniteTypes(expr: IrExpr, out: Map<string, readonly string[]>): void {
  const fk = exprFiniteKey(expr);
  if (fk !== null && !out.has(fk.typeKey)) out.set(fk.typeKey, fk.allMembers);
  switch (expr.kind) {
    case 'paren': collectFiniteTypes(expr.inner, out); break;
    case 'labeled': collectFiniteTypes(expr.expr, out); break;
    case 'unary': collectFiniteTypes(expr.operand, out); break;
    case 'binary': collectFiniteTypes(expr.left, out); collectFiniteTypes(expr.right, out); break;
    case 'if': collectFiniteTypes(expr.cond, out); collectFiniteTypes(expr.thenExpr, out); collectFiniteTypes(expr.elseExpr, out); break;
    case 'let': collectFiniteTypes(expr.value, out); collectFiniteTypes(expr.body, out); break;
    case 'field':
    case 'tuple_proj': collectFiniteTypes(expr.target, out); break;
    case 'record_lit': for (const f of expr.fields) collectFiniteTypes(f.value, out); break;
    case 'record_update': collectFiniteTypes(expr.target, out); for (const f of expr.fields) collectFiniteTypes(f.value, out); break;
    case 'set_lit':
    case 'list_lit':
    case 'tuple_lit': for (const e of expr.elements) collectFiniteTypes(e, out); break;
    case 'call':
    case 'builtin': for (const a of expr.args) collectFiniteTypes(a, out); break;
    case 'match':
      collectFiniteTypes(expr.scrutinee, out);
      for (const a of expr.arms) collectFiniteTypes(a.expr, out);
      break;
    case 'quantified': collectFiniteTypes(expr.iter, out); collectFiniteTypes(expr.body, out); break;
    case 'combinator':
      collectFiniteTypes(expr.list, out);
      if (expr.init !== undefined) collectFiniteTypes(expr.init, out);
      collectFiniteTypes(expr.body, out);
      if (expr.sortKeys !== undefined) for (const sk of expr.sortKeys) collectFiniteTypes(sk.expr, out);
      break;
    case 'set_comp':
    case 'list_comp':
      collectFiniteTypes(expr.iter, out);
      collectFiniteTypes(expr.expr, out);
      if (expr.where !== undefined) collectFiniteTypes(expr.where, out);
      break;
    case 'map_of':
      for (const e of expr.entries) { collectFiniteTypes(e.key, out); collectFiniteTypes(e.value, out); }
      if (expr.comp !== undefined) {
        collectFiniteTypes(expr.comp.iter, out);
        collectFiniteTypes(expr.comp.key, out);
        collectFiniteTypes(expr.comp.value, out);
        if (expr.comp.where !== undefined) collectFiniteTypes(expr.comp.where, out);
      }
      break;
    case 'closure': collectFiniteTypes(expr.roots, out); collectFiniteTypes(expr.step, out); break;
    case 'terminal': collectFiniteTypes(expr.start, out); collectFiniteTypes(expr.step, out); break;
    case 'join_over': collectFiniteTypes(expr.iter, out); collectFiniteTypes(expr.body, out); break;
    default: break;
  }
}

function lggSimilarity(a: NormNode, b: NormNode): number {
  const matched = (x: NormNode, y: NormNode): number => {
    if (x.tag !== y.tag || x.children.length !== y.children.length) return 0;
    let total = 1;
    for (let i = 0; i < x.children.length; i++) total += matched(x.children[i]!, y.children[i]!);
    return total;
  };
  const denom = Math.max(nodeSize(a), nodeSize(b), 1);
  return matched(a, b) / denom;
}

function lawQuantEnv(law: IrLaw): Map<string, string> {
  const env = new Map<string, string>();
  for (const q of law.quantifiers) {
    if (q.kind === 'vars') for (const n of q.names) env.set(n, `q${env.size}`);
    else if (q.resultVar !== undefined) env.set(q.resultVar, `r${env.size}`);
  }
  return env;
}

function singleStepAction(law: IrLaw): string | null {
  if (law.tagTargets.length > 0) return null;
  const steps = law.quantifiers.filter(q => q.kind === 'step');
  if (steps.length !== 1) return null;
  const s = steps[0]!;
  if (s.kind !== 'step' || (s.targets !== undefined && s.targets.length > 1)) return null;
  return s.actionName ?? s.targets?.[0]?.name ?? null;
}

function exprHasUnchangedAll(expr: IrExpr): boolean {
  if (expr.kind === 'unchanged_all') return true;
  if (expr.kind === 'binary') return exprHasUnchangedAll(expr.left) || exprHasUnchangedAll(expr.right);
  if (expr.kind === 'paren') return exprHasUnchangedAll(expr.inner);
  if (expr.kind === 'if') return exprHasUnchangedAll(expr.thenExpr) || exprHasUnchangedAll(expr.elseExpr);
  return false;
}

function emitW531(
  diags: Diagnostic[],
  config: CanonConfig,
  severity: 'warning' | 'error',
  areaName: string,
  file: string,
  span: IrLaw['span'],
  kind: LggVariationKind,
  verdict: LggCompressionVerdict,
  memberNames: readonly string[],
  message: string,
  hint: string,
): void {
  const sorted = [...new Set(memberNames)].sort();
  if (isSpecHygieneAllowlisted(config.hygiene.spec_hygiene_allowlist, areaName, sorted.join(','), 'W531')) return;
  const d = makeDiagnostic('W531', file, span, message, { severity, area: areaName, hint });
  attachSpecHygieneRatchetKey(d, `W531|${areaName}|${kind}|${sorted.join(',')}`);
  diags.push(d);
  void verdict;
}

function checkAreaUnrolledAndSubsetLaws(
  irArea: IrArea,
  areaFile: (span: IrLaw['span']) => string,
  config: CanonConfig,
  severity: 'warning' | 'error',
  diags: Diagnostic[],
): void {
  const finiteBuckets = new Map<string, { typeKey: string; allMembers: readonly string[]; entries: { law: IrLaw; values: Set<string> }[] }>();
  const subsetBuckets = new Map<string, { law: IrLaw; parentKey: string; subsets: string[] }[]>();

  for (const law of irArea.laws) {
    const env = lawQuantEnv(law);
    const bodyNode = alphaExpr(law.body, env);
    const whereSig = law.where !== undefined ? serializeNorm(alphaExpr(law.where, env)) : 'none';
    const bodySize = nodeSize(bodyNode);
    const types = new Map<string, readonly string[]>();
    collectFiniteTypes(law.body, types);

    for (const [typeKey, allMembers] of types) {
      const hole: HoleContext = { targetTypeKey: typeKey, hitValues: [] };
      const skelNode = alphaExpr(law.body, env, hole);
      if (hole.hitValues.length === 0 || nodeSize(skelNode) - hole.hitValues.length < 5) continue;
      const bucketKey = `${law.mode}|${typeKey}|${whereSig}|${serializeNorm(skelNode)}`;
      let bucket = finiteBuckets.get(bucketKey);
      if (bucket === undefined) {
        bucket = { typeKey, allMembers, entries: [] };
        finiteBuckets.set(bucketKey, bucket);
      }
      bucket.entries.push({ law, values: new Set(hole.hitValues) });
    }

    const subsetVars = law.quantifiers.filter(q => q.kind === 'vars' && q.varType.kind === 'subset');
    if (subsetVars.length > 0 && bodySize >= 5) {
      const parentSizes = subsetVars.map(q => (q.kind === 'vars' && q.varType.kind === 'subset' ? (q.varType.parentMembers?.length ?? q.varType.members.length) : 0));
      const sameParentProduct =
        subsetVars.length >= 2 && parentSizes.every(sz => sz > 0)
          ? parentSizes.reduce((acc, sz) => acc * sz, 1)
          : 0;
      if (subsetVars.length >= 2 && sameParentProduct > 256) continue;
      const parentSig = subsetVars.map(q => (q.kind === 'vars' && q.varType.kind === 'subset' ? `${q.varType.parentEnum.area}::${q.varType.parentEnum.name}` : '')).join(',');
      const subsets = subsetVars.map(q => (q.kind === 'vars' && q.varType.kind === 'subset' ? q.varType.name : ''));
      const key = `${law.mode}|${subsetVars.length}|${parentSig}|${whereSig}|${serializeNorm(bodyNode)}`;
      let list = subsetBuckets.get(key);
      if (list === undefined) {
        list = [];
        subsetBuckets.set(key, list);
      }
      list.push({ law, parentKey: parentSig, subsets });
    }
  }

  for (const bucket of finiteBuckets.values()) {
    if (bucket.entries.length < 2) continue;
    const distinctValues = new Set<string>();
    for (const e of bucket.entries) for (const v of e.values) distinctValues.add(v);
    if (distinctValues.size < 2) continue;
    const isPartial = bucket.allMembers.length >= 3 && distinctValues.size < bucket.allMembers.length;
    const variation: LggVariationKind = isPartial ? 'lgg_finite_enum_partial' : 'lgg_finite_enum_full';
    const verdict = classifyLggCompression(variation, bucket.entries.length >= 2, bucket.entries.length >= 3);
    if (verdict !== 'lgg_unrolled_quantifier_w531') continue;
    const missing = isPartial ? bucket.allMembers.filter(m => !distinctValues.has(m)) : [];
    const names = bucket.entries.map(e => e.law.name);
    const first = bucket.entries[0]!.law;
    const missNote = missing.length > 0 ? ` (missing: ${missing.join(', ')})` : '';
    emitW531(
      diags, config, severity, irArea.areaName, areaFile(first.span), first.span, variation, verdict, names,
      `Laws [${names.join(', ')}] unroll finite type "${bucket.typeKey}" across identical skeletons${missNote}.`,
      `Collapse into a single quantified law over "${bucket.typeKey}".`,
    );
  }

  for (const entries of subsetBuckets.values()) {
    if (entries.length < 2) continue;
    const distinctSubsetSigs = new Set(entries.map(e => e.subsets.join(',')));
    if (distinctSubsetSigs.size < 2) continue;
    const verdict = classifyLggCompression('lgg_sibling_subsets', entries.length >= 2, entries.length >= 3);
    if (verdict !== 'lgg_subset_sliced_w531') continue;
    const names = entries.map(e => e.law.name);
    const first = entries[0]!.law;
    emitW531(
      diags, config, severity, irArea.areaName, areaFile(first.span), first.span, 'lgg_sibling_subsets', verdict, names,
      `Laws [${names.join(', ')}] share an identical body sliced over sibling subsets of "${entries[0]!.parentKey}".`,
      `Quantify once over "${entries[0]!.parentKey}" with a subset guard instead of duplicating laws.`,
    );
  }
}

function checkAreaStepAndRefuseLaws(
  irArea: IrArea,
  areaFile: (span: IrAction['span']) => string,
  config: CanonConfig,
  severity: 'warning' | 'error',
  diags: Diagnostic[],
): void {
  const stepLaws: { law: IrLaw; action: string; body: NormNode; bodyKey: string; allUnchanged: boolean }[] = [];
  for (const law of irArea.laws) {
    if (law.mode !== 'reachable' && law.mode !== 'any') continue;
    const action = singleStepAction(law);
    if (action === null) continue;
    const body = alphaExpr(law.body, lawQuantEnv(law));
    stepLaws.push({ law, action, body, bodyKey: serializeNorm(body), allUnchanged: exprHasUnchangedAll(law.body) });
  }
  const used = new Set<number>();
  for (let i = 0; i < stepLaws.length; i++) {
    if (used.has(i)) continue;
    const seed = stepLaws[i]!;
    const cluster = [seed];
    const actions = new Set<string>([seed.action]);
    for (let j = i + 1; j < stepLaws.length; j++) {
      if (used.has(j)) continue;
      const cand = stepLaws[j]!;
      if (cand.law.mode !== seed.law.mode) continue;
      if (cand.bodyKey === seed.bodyKey || lggSimilarity(seed.body, cand.body) >= 0.7) {
        cluster.push(cand);
        actions.add(cand.action);
        used.add(j);
      }
    }
    if (cluster.length >= 3 && actions.size >= 3) {
      const verdict = classifyLggCompression('lgg_step_action_names', true, true);
      if (verdict === 'lgg_use_on_tag_w531') {
        const names = cluster.map(c => c.law.name);
        const queryHint = cluster.every(c => c.allUnchanged) ? ' (and mark read-only actions as query)' : '';
        emitW531(
          diags, config, severity, irArea.areaName, areaFile(seed.law.span), seed.law.span, 'lgg_step_action_names', verdict, names,
          `Laws [${names.join(', ')}] repeat the same postcondition across ${actions.size} actions.`,
          `Replace with a single "on @<tag>" law${queryHint}.`,
        );
      }
    }
  }

  const guardBuckets = new Map<string, { actions: Set<string>; span: IrAction['span'] }>();
  for (const act of irArea.actions) {
    for (const eff of act.preEffects) {
      if (eff.kind !== 'refuse' || eff.condition.kind === 'call') continue;
      const norm = alphaExpr(eff.condition, new Map());
      if (nodeSize(norm) < 8) continue;
      const key = serializeNorm(norm);
      let entry = guardBuckets.get(key);
      if (entry === undefined) {
        entry = { actions: new Set(), span: eff.span };
        guardBuckets.set(key, entry);
      }
      entry.actions.add(act.name);
    }
  }
  for (const bucket of guardBuckets.values()) {
    if (bucket.actions.size < 3) continue;
    const verdict = classifyLggCompression('lgg_repeated_refuse_guard', true, true);
    if (verdict !== 'lgg_extract_guard_rule_w531') continue;
    const actionNames = [...bucket.actions].sort();
    emitW531(
      diags, config, severity, irArea.areaName, areaFile(bucket.span), bucket.span, 'lgg_repeated_refuse_guard', verdict, actionNames,
      `Actions [${actionNames.join(', ')}] repeat the same refuse-when guard condition.`,
      'Extract the shared guard into a reusable rule.',
    );
  }
}

/** Pillar 4 (`W531`): detects unfactored finite-domain laws, subset slices, repeated step laws, and refuse guards. */
export function checkAntiUnifyHygiene(program: ProgramEnv, config: CanonConfig): readonly Diagnostic[] {
  const mode = effectiveSpecHygieneMode(config.hygiene, 'chk_unfactored_laws', 'W531');
  if (mode === 'hygiene_off') return [];
  const severity: 'warning' | 'error' = mode === 'hygiene_error' ? 'error' : 'warning';
  const diags: Diagnostic[] = [];

  for (const area of program.areaOrder) {
    if (!areaObligationsForOrigin(area.origin).check_hygiene) continue;
    const irArea = getOrLowerArea(area, program);
    const areaFile = (span: IrLaw['span']) => fileForSpan(area, span);
    const areaDiags: Diagnostic[] = [];
    checkAreaUnrolledAndSubsetLaws(irArea, areaFile, config, severity, areaDiags);
    checkAreaStepAndRefuseLaws(irArea, areaFile, config, severity, areaDiags);
    const scored = areaDiags.map(d => {
      const m = /Laws \[([^\]]+)\]|Actions \[([^\]]+)\]/.exec(d.message);
      const list = m?.[1] ?? m?.[2] ?? '';
      return { diag: d, size: list.length > 0 ? list.split(',').length : 0 };
    });
    const minGroupSize = scored.some(s => s.size === 2) ? 2 : 3;
    const band = selectProgressiveBand(scored, s => s.size, [6, 4, 3], minGroupSize, shouldUseProgressiveBands(config.hygiene));
    for (const s of band.items) diags.push(s.diag);
  }
  return diags;
}
