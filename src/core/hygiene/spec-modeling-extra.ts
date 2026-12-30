/**
 * Extended pure AST/IR detector predicates for Pillar 7 (`W538`) spec-modeling hygiene:
 * - Check 2: `parallel_let_pipeline` (cloned parallel `let` lanes in rules/actions/queries)
 * - Check 3: `gated_boolean_soup` on `GridDecl` (parallel bool axis clusters or 2 co-activating disjoint gates)
 * - Check 6B: `constant_zero_entity_fields` (un-defaulted zero-initialized entity fields at 100% of create sites)
 *
 * Pure module: zero `node:*`, `bun:*`, or `typescript` imports.
 */

import type { EntityDecl, Expr, GridDecl, Pattern, TypeRef } from '../ast.ts';
import type { AreaEnv, ProgramEnv } from '../env.ts';
import type { IrAction, IrExpr, IrPat, IrPreEffect, IrQuery, IrRule } from '../ir/types.ts';
import { unwrapType, type SemType } from '../types.ts';

// ── Check 2: Parallel `let` pipeline clone detection ───────────────────────────────────────────────

interface LetStage {
  readonly name: string;
  readonly rhs: IrExpr;
}

function unwrapIrDecorators(e: IrExpr): IrExpr {
  let cur = e;
  while (cur.kind === 'paren' || cur.kind === 'labeled') cur = cur.kind === 'paren' ? cur.inner : cur.expr;
  return cur;
}

function irTypeSlotTag(t: SemType): string {
  const u = unwrapType(t);
  switch (u.kind) {
    case 'enum':
    case 'subset':
    case 'lattice':
    case 'union':
    case 'entity':
    case 'atom':
    case 'opaque':
      return `${u.kind}:${u.area}::${u.name}`;
    case 'record':
      return u.name !== undefined ? `record:${u.area ?? ''}::${u.name}` : `record#${u.fields.size}`;
    case 'refined':
      return u.base;
    case 'option':
      return `opt<${irTypeSlotTag(u.elem)}>`;
    case 'list':
      return `list<${irTypeSlotTag(u.elem)}>`;
    case 'set':
      return `set<${irTypeSlotTag(u.elem)}>`;
    case 'map':
      return `map<${irTypeSlotTag(u.key)},${irTypeSlotTag(u.value)}>`;
    case 'result':
      return `res<${irTypeSlotTag(u.ok)},${irTypeSlotTag(u.err)}>`;
    case 'tuple':
      return `tup<${u.elems.map(irTypeSlotTag).join(',')}>`;
    default:
      return u.kind;
  }
}

function irExprSize(expr: IrExpr): number {
  const e = unwrapIrDecorators(expr);
  switch (e.kind) {
    case 'unary':
      return 1 + irExprSize(e.operand);
    case 'binary':
      return 1 + irExprSize(e.left) + irExprSize(e.right);
    case 'field':
    case 'tuple_proj':
      return 1 + irExprSize(e.target);
    case 'if':
      return 1 + irExprSize(e.cond) + irExprSize(e.thenExpr) + irExprSize(e.elseExpr);
    case 'let':
      return 1 + irExprSize(e.value) + irExprSize(e.body);
    case 'builtin':
    case 'call':
      return 1 + e.args.reduce((acc, a) => acc + irExprSize(a), 0);
    case 'record_lit':
      return 1 + e.fields.reduce((acc, f) => acc + irExprSize(f.value), 0);
    case 'record_update':
      return 1 + irExprSize(e.target) + e.fields.reduce((acc, f) => acc + irExprSize(f.value), 0);
    case 'list_lit':
    case 'set_lit':
    case 'tuple_lit':
      return 1 + e.elements.reduce((acc, el) => acc + irExprSize(el), 0);
    case 'map_of':
      return (
        1 +
        e.entries.reduce((acc, en) => acc + irExprSize(en.key) + irExprSize(en.value), 0) +
        (e.comp !== undefined
          ? irExprSize(e.comp.iter) + irExprSize(e.comp.key) + irExprSize(e.comp.value) + (e.comp.where ? irExprSize(e.comp.where) : 0)
          : 0)
      );
    case 'list_comp':
    case 'set_comp':
      return 1 + irExprSize(e.iter) + irExprSize(e.expr) + (e.where ? irExprSize(e.where) : 0);
    case 'closure':
      return 1 + irExprSize(e.roots) + irExprSize(e.step);
    case 'terminal':
      return 1 + irExprSize(e.start) + irExprSize(e.step);
    case 'join_over':
    case 'quantified':
      return 1 + irExprSize(e.iter) + irExprSize(e.body);
    case 'match':
      return 1 + irExprSize(e.scrutinee) + e.arms.reduce((acc, a) => acc + irExprSize(a.expr), 0);
    case 'combinator':
      return (
        1 +
        irExprSize(e.list) +
        (e.init ? irExprSize(e.init) : 0) +
        irExprSize(e.body) +
        (e.sortKeys ? e.sortKeys.reduce((acc, sk) => acc + irExprSize(sk.expr), 0) : 0)
      );
    default:
      return 1;
  }
}

function normalizeIrPat(pat: IrPat, binders: Map<string, string>, nextId: { n: number }): string {
  switch (pat.kind) {
    case 'paren': return normalizeIrPat(pat.inner, binders, nextId);
    case 'wildcard': return '_';
    case 'bool': return pat.value ? 'true' : 'false';
    case 'none': return 'none';
    case 'in_subset': return `in<${irTypeSlotTag(pat.subset)}>`;
    case 'binder': {
      const slot = `$b${nextId.n++}`;
      binders.set(pat.name, slot);
      return pat.subset !== undefined ? `${slot}:in<${irTypeSlotTag(pat.subset)}>` : slot;
    }
    case 'some': return `some(${normalizeIrPat(pat.inner, binders, nextId)})`;
    case 'ok': return `ok(${normalizeIrPat(pat.inner, binders, nextId)})`;
    case 'err': return `err(${normalizeIrPat(pat.inner, binders, nextId)})`;
    case 'set': return `set<${irTypeSlotTag(pat.elemType)}:${pat.items.length}>`;
    case 'tuple': return `(${pat.elements.map(el => normalizeIrPat(el, binders, nextId)).join(',')})`;
    case 'record': return `rec{${pat.fieldPats.map(f => `${f.name}:${normalizeIrPat(f.pattern, binders, nextId)}`).join(',')}}`;
    case 'variant':
      return pat.targetKind === 'enum'
        ? `$enum:${irTypeSlotTag(pat.type)}`
        : `${pat.variantName}(${pat.args.map(a => normalizeIrPat(a, binders, nextId)).join(',')})`;
    case 'any_of': return `any(${pat.items.map(it => normalizeIrPat(it, binders, nextId)).join('|')})`;
  }
}

function normalizeStageRhs(
  rhs: IrExpr,
  stageHashByName: ReadonlyMap<string, string>,
  stageIdxByName: ReadonlyMap<string, number>,
): { readonly hash: string; readonly deps: ReadonlySet<number> } {
  const deps = new Set<number>();
  const nextId = { n: 0 };

  const norm = (expr: IrExpr, binders: ReadonlyMap<string, string>): string => {
    const e = unwrapIrDecorators(expr);
    switch (e.kind) {
      case 'unit': return 'unit';
      case 'bool': return e.value ? 'B:1' : 'B:0';
      case 'int': return `I:${e.raw}`;
      case 'decimal': return `D:${e.raw}`;
      case 'string': return `S:${JSON.stringify(e.value)}`;
      case 'none': return 'none';
      case 'self': return 'self';
      case 'unchanged_all': return 'unchanged_all';
      case 'state_field': return `state.${irTypeSlotTag(e.type)}`;
      case 'hole': return '?';
      case 'type_ref': return `T:${irTypeSlotTag(e.type)}`;
      case 'unresolved': return `U:${e.segments.join('.')}`;
      case 'ctor_ref':
        return e.ctorKind === 'enum' || e.ctorKind === 'lattice'
          ? `$enum:${irTypeSlotTag(e.type)}`
          : `ctor:${e.typeName}.${e.memberOrVariant}`;
      case 'local': {
        const bound = binders.get(e.name);
        if (bound !== undefined) return bound;
        const stHash = stageHashByName.get(e.name);
        if (stHash !== undefined) {
          const idx = stageIdxByName.get(e.name);
          if (idx !== undefined) deps.add(idx);
          return `$letRef(${stHash})`;
        }
        return `$var:${irTypeSlotTag(e.type)}`;
      }
      case 'unary': return `un(${e.op},${norm(e.operand, binders)})`;
      case 'binary': return `bin(${e.op},${norm(e.left, binders)},${norm(e.right, binders)})`;
      case 'field': return `fld(${norm(e.target, binders)},${irTypeSlotTag(e.type)})`;
      case 'tuple_proj': return `proj(${norm(e.target, binders)},${e.index})`;
      case 'if': return `if(${norm(e.cond, binders)},${norm(e.thenExpr, binders)},${norm(e.elseExpr, binders)})`;
      case 'let': {
        const cb = new Map(binders);
        cb.set(e.name, `$b${nextId.n++}`);
        return `let(${norm(e.value, binders)},${norm(e.body, cb)})`;
      }
      case 'builtin': return `bi:${e.name}(${e.args.map(a => norm(a, binders)).join(',')})`;
      case 'call': return `call:${e.target.kind}:${e.target.name}(${e.args.map(a => norm(a, binders)).join(',')})`;
      case 'record_lit': return `rec:${irTypeSlotTag(e.type)}{${e.fields.map(f => `${f.name}:${norm(f.value, binders)}`).join(',')}}`;
      case 'record_update': return `upd(${norm(e.target, binders)},{${e.fields.map(f => `${f.name}:${norm(f.value, binders)}`).join(',')}})`;
      case 'list_lit': return `list[${e.elements.map(el => norm(el, binders)).join(',')}]`;
      case 'set_lit': return `set{${e.elements.map(el => norm(el, binders)).join(',')}}`;
      case 'tuple_lit': return `tup(${e.elements.map(el => norm(el, binders)).join(',')})`;
      case 'map_of': {
        if (e.comp !== undefined) {
          const cb = new Map(binders);
          cb.set(e.comp.item, `$b${nextId.n++}`);
          const w = e.comp.where !== undefined ? `,${norm(e.comp.where, cb)}` : '';
          return `mapC(${norm(e.comp.iter, binders)},${norm(e.comp.key, cb)},${norm(e.comp.value, cb)}${w})`;
        }
        return `map[${e.entries.map(en => `${norm(en.key, binders)}->${norm(en.value, binders)}`).join(',')}]`;
      }
      case 'list_comp':
      case 'set_comp': {
        const cb = new Map(binders);
        cb.set(e.item, `$b${nextId.n++}`);
        return `${e.kind}(${norm(e.iter, binders)},${norm(e.expr, cb)}${e.where ? `,${norm(e.where, cb)}` : ''})`;
      }
      case 'closure': {
        const cb = new Map(binders);
        cb.set(e.item, `$b${nextId.n++}`);
        return `cls(${e.inclusive ? 1 : 0},${norm(e.roots, binders)},${norm(e.step, cb)})`;
      }
      case 'terminal': {
        const cb = new Map(binders);
        cb.set(e.item, `$b${nextId.n++}`);
        return `term(${norm(e.start, binders)},${norm(e.step, cb)})`;
      }
      case 'join_over':
      case 'quantified': {
        const cb = new Map(binders);
        cb.set(e.item, `$b${nextId.n++}`);
        return `${e.kind === 'quantified' ? `q:${e.quantifier}` : 'join'}(${norm(e.iter, binders)},${norm(e.body, cb)})`;
      }
      case 'match': {
        const arms = e.arms.map(a => {
          const ab = new Map(binders);
          return `${normalizeIrPat(a.pattern, ab, nextId)}=>${norm(a.expr, ab)}`;
        });
        return `match(${norm(e.scrutinee, binders)},${arms.join('|')})`;
      }
      case 'combinator': {
        const cb = new Map(binders);
        if (e.accParam !== undefined) cb.set(e.accParam, `$b${nextId.n++}`);
        cb.set(e.itemParam, `$b${nextId.n++}`);
        const sk = e.sortKeys ? `[${e.sortKeys.map(s => `${s.direction}:${norm(s.expr, cb)}`).join(',')}]` : '';
        return `comb:${e.combinator}(${norm(e.list, binders)},${e.init ? norm(e.init, binders) : ''},${norm(e.body, cb)}${sk})`;
      }
      default:
        return '?';
    }
  };

  return { hash: norm(rhs, new Map()), deps };
}

function spineHasParallelLanes(stages: readonly LetStage[]): boolean {
  if (stages.length < 4) return false;
  const stageHashByName = new Map<string, string>();
  const stageIdxByName = new Map<string, number>();
  const hashes: string[] = [];
  const sizes: number[] = [];
  const ancestors: Set<number>[] = [];

  for (let i = 0; i < stages.length; i++) {
    const st = stages[i]!;
    const { hash, deps } = normalizeStageRhs(st.rhs, stageHashByName, stageIdxByName);
    const anc = new Set<number>(deps);
    for (const d of deps) for (const up of ancestors[d] ?? []) anc.add(up);
    hashes.push(hash);
    sizes.push(irExprSize(st.rhs));
    ancestors.push(anc);
    stageHashByName.set(st.name, hash);
    stageIdxByName.set(st.name, i);
  }

  const byHash = new Map<string, number[]>();
  for (let i = 0; i < stages.length; i++) {
    if (sizes[i]! < 3) continue;
    const h = hashes[i]!;
    const list = byHash.get(h) ?? [];
    list.push(i);
    byHash.set(h, list);
  }

  const laneA = new Set<number>();
  const laneB = new Set<number>();
  let pairCount = 0;
  let sizeA = 0;
  let sizeB = 0;
  const crossDepends = (candA: number, candB: number): boolean => {
    if (ancestors[candB]!.has(candA) || ancestors[candA]!.has(candB)) return true;
    for (const a of laneA) if (ancestors[candB]!.has(a) || ancestors[a]!.has(candB)) return true;
    for (const b of laneB) if (ancestors[candA]!.has(b) || ancestors[b]!.has(candA)) return true;
    return false;
  };

  for (const idxs of byHash.values()) {
    if (idxs.length < 2) continue;
    const used = new Set<number>();
    for (let x = 0; x < idxs.length; x++) {
      const a = idxs[x]!;
      if (used.has(a) || laneA.has(a) || laneB.has(a)) continue;
      for (let y = x + 1; y < idxs.length; y++) {
        const b = idxs[y]!;
        if (used.has(b) || laneA.has(b) || laneB.has(b)) continue;
        const pick = !crossDepends(a, b) ? [a, b] : !crossDepends(b, a) ? [b, a] : null;
        if (pick !== null) {
          laneA.add(pick[0]!);
          laneB.add(pick[1]!);
          used.add(a);
          used.add(b);
          pairCount += 1;
          sizeA += sizes[pick[0]!]!;
          sizeB += sizes[pick[1]!]!;
          break;
        }
      }
    }
  }
  return pairCount >= 2 && sizeA >= 12 && sizeB >= 12;
}

function unwindIrLetSpine(expr: IrExpr): LetStage[] {
  const stages: LetStage[] = [];
  let cur = unwrapIrDecorators(expr);
  while (cur.kind === 'let') {
    stages.push({ name: cur.name, rhs: cur.value });
    cur = unwrapIrDecorators(cur.body);
  }
  return stages;
}

/** Check 2: detects parallel cloned `let` pipelines in an `IrRule` (`expr` body or `cases` arms). */
export function checkParallelLetPipelineInRule(irRule: IrRule | undefined): boolean {
  if (irRule === undefined) return false;
  if (irRule.body.kind === 'expr') return spineHasParallelLanes(unwindIrLetSpine(irRule.body.expr));
  for (const br of irRule.body.branches) {
    if (br.outcome.kind === 'expr' && spineHasParallelLanes(unwindIrLetSpine(br.outcome.expr))) return true;
  }
  return irRule.body.otherwise?.kind === 'expr' && spineHasParallelLanes(unwindIrLetSpine(irRule.body.otherwise.expr));
}

/** Check 2: detects parallel cloned `let` pipelines in `ActionDecl` / `QueryDecl` pre-effects. */
export function checkParallelLetPipelineInCallable(callable: IrAction | IrQuery | undefined): boolean {
  if (callable === undefined) return false;
  const preEffects: readonly IrPreEffect[] = callable.preEffects;
  let run: LetStage[] = [];
  for (const pe of preEffects) {
    if (pe.kind === 'let_expr') {
      run.push({ name: pe.name, rhs: pe.value });
    } else {
      if (spineHasParallelLanes(run)) return true;
      run = [];
    }
  }
  return spineHasParallelLanes(run);
}

// ── Check 3: Gated boolean soup on `GridDecl` ────────────────────────────────────────────────────

const BOOL_AXIS_STOPWORDS = new Set([
  'is', 'has', 'can', 'allow', 'allows', 'allowed', 'enable', 'enabled', 'require', 'requires', 'required',
  'need', 'needs', 'use', 'uses', 'used', 'with', 'without', 'no', 'not', 'non', 'in', 'on', 'at', 'by',
  'to', 'of', 'for', 'from', 'ok', 'valid', 'match', 'matches', 'flag', 'check', 'mode', 'state', 'active',
  'ready', 'present', 'missing', 'empty', 'any', 'all', 'same', 'new', 'old', 'was', 'were', 'should',
  'must', 'will', 'bool', 'true', 'false',
]);

function hasParallelAxisClusters(boolNames: readonly string[]): boolean {
  const checkMap = (clusters: Map<string, Set<string>>): boolean => {
    const entries = [...clusters.entries()].filter(([, stems]) => stems.size >= 2);
    for (let i = 0; i < entries.length; i++) {
      for (let j = i + 1; j < entries.length; j++) {
        let shared = 0;
        for (const s of entries[i]![1]) if (entries[j]![1].has(s)) shared += 1;
        if (shared >= 2) return true;
      }
    }
    return false;
  };
  const byPrefix = new Map<string, Set<string>>();
  const bySuffix = new Map<string, Set<string>>();
  const byInfix = new Map<string, Set<string>>();
  const add = (map: Map<string, Set<string>>, axis: string, stem: string): void => {
    if (axis.length < 2 || stem.length === 0 || BOOL_AXIS_STOPWORDS.has(axis)) return;
    const set = map.get(axis) ?? new Set<string>();
    set.add(stem);
    map.set(axis, set);
  };
  for (const name of boolNames) {
    const parts = name.split('_').filter(p => p.length > 0);
    if (parts.length < 2) continue;
    add(byPrefix, parts[0]!, parts.slice(1).join('_'));
    add(bySuffix, parts[parts.length - 1]!, parts.slice(0, -1).join('_'));
    if (parts.length >= 3 && BOOL_AXIS_STOPWORDS.has(parts[0]!)) {
      add(byInfix, parts[1]!, [parts[0]!, ...parts.slice(2)].join('_'));
    }
  }
  return checkMap(byPrefix) || checkMap(bySuffix) || checkMap(byInfix);
}

function literalBoolOfAstPat(pat: Pattern): boolean | null {
  let cur: Pattern = pat;
  while (cur.kind === 'paren') cur = cur.inner;
  return cur.kind === 'bool' ? cur.value : null;
}

/** Check 3: detects `gated_boolean_soup` on `GridDecl` with >=5 non-optional `Bool` columns while exempting linear waterfalls. */
export function checkGridGatedBooleanSoup(decl: GridDecl, paramTypes: readonly SemType[]): boolean {
  const paramTypeByName = new Map<string, SemType>();
  for (let i = 0; i < decl.params.length; i++) {
    const pt = paramTypes[i];
    if (pt !== undefined) paramTypeByName.set(decl.params[i]!.name.name, pt);
  }
  const boolCols: { readonly colIdx: number; readonly name: string }[] = [];
  for (let c = 0; c < decl.headerParams.length; c++) {
    const colName = decl.headerParams[c]!.name;
    const pt = paramTypeByName.get(colName);
    if (pt !== undefined && unwrapType(pt).kind === 'bool') boolCols.push({ colIdx: c, name: colName });
  }
  if (boolCols.length < 5) return false;
  if (hasParallelAxisClusters(boolCols.map(c => c.name))) return true;

  const rowBools = decl.rows.map(r => r.patterns.map(literalBoolOfAstPat));
  const litRowIdxs = new Map<number, number[]>();
  for (const bc of boolCols) {
    const idxs: number[] = [];
    for (let r = 0; r < rowBools.length; r++) if (rowBools[r]![bc.colIdx] !== null) idxs.push(r);
    litRowIdxs.set(bc.colIdx, idxs);
  }
  const strictlyGates = (gCol: number, pol: boolean, dCol: number): boolean => {
    if (gCol === dCol) return false;
    const dRows = litRowIdxs.get(dCol) ?? [];
    if (dRows.length === 0 || !dRows.every(r => rowBools[r]![gCol] === pol)) return false;
    return rowBools.some(rb => rb[gCol] === !pol && rb[dCol] === null);
  };

  const gates: { readonly col: number; readonly pol: boolean; readonly gated: ReadonlySet<number> }[] = [];
  for (const bc of boolCols) {
    for (const pol of [true, false] as const) {
      const gated = new Set<number>();
      for (const other of boolCols) if (strictlyGates(bc.colIdx, pol, other.colIdx)) gated.add(other.colIdx);
      if (gated.size >= 2) gates.push({ col: bc.colIdx, pol, gated });
    }
  }
  for (let i = 0; i < gates.length; i++) {
    const g1 = gates[i]!;
    for (let j = i + 1; j < gates.length; j++) {
      const g2 = gates[j]!;
      if (g1.col === g2.col || g1.gated.has(g2.col) || g2.gated.has(g1.col)) continue;
      const d1 = [...g1.gated].filter(c => c !== g2.col && !g2.gated.has(c));
      const d2 = [...g2.gated].filter(c => c !== g1.col && !g1.gated.has(c));
      if (d1.length < 2 || d2.length < 2) continue;
      if (rowBools.some(rb => rb[g1.col] === g1.pol && rb[g2.col] === g2.pol && d1.some(c => rb[c] !== null) && d2.some(c => rb[c] !== null))) {
        return true;
      }
    }
  }
  return false;
}

// ── Check 6B: Constant zero-initialized un-defaulted entity fields ───────────────────────────────

type ZeroableFieldKind = 'option' | 'set' | 'list' | 'map' | 'bool';

function isZeroInitExpr(expr: Expr, kind: ZeroableFieldKind): boolean {
  let e = expr;
  while (e.kind === 'paren') e = e.inner;
  if (kind === 'option') return e.kind === 'none';
  if (kind === 'set') return e.kind === 'set_lit' && e.elements.length === 0;
  if (kind === 'list') return e.kind === 'list_lit' && e.elements.length === 0;
  if (kind === 'map') {
    if (e.kind === 'map_of' && e.comp === undefined && e.entries.length === 0) return true;
    if (e.kind === 'set_lit' && e.elements.length === 0) return true;
    if (e.kind === 'builtin' && e.name === 'map_empty' && e.args.length === 0) return true;
    return (
      e.kind === 'call' &&
      e.args.length === 0 &&
      e.callee.kind === 'ref' &&
      e.callee.name.segments.length === 1 &&
      e.callee.name.segments[0]?.name === 'map_empty'
    );
  }
  return e.kind === 'bool' && e.value === false;
}

function resolveEntityRefKey(ref: TypeRef, siteArea: AreaEnv): string {
  return `${ref.area?.name ?? siteArea.importedTypes.get(ref.name.name)?.area ?? siteArea.areaName}::${ref.name.name}`;
}

export interface EntityCreateSiteIndex {
  readonly byEntityKey: ReadonlyMap<string, readonly { readonly inExampleGiven: boolean; readonly fields: ReadonlyMap<string, Expr> }[]>;
}

/** Collects all `create` / `create_each` sites across the program once per `checkSpecModelingHygiene` pass. */
export function buildEntityCreateSiteIndex(program: ProgramEnv): EntityCreateSiteIndex {
  const byEntityKey = new Map<string, { readonly inExampleGiven: boolean; readonly fields: ReadonlyMap<string, Expr> }[]>();
  const addSite = (siteArea: AreaEnv, entityRef: TypeRef, fields: readonly { readonly name: { readonly name: string }; readonly value: Expr }[], inExampleGiven: boolean): void => {
    const key = resolveEntityRefKey(entityRef, siteArea);
    const list = byEntityKey.get(key) ?? [];
    const fMap = new Map<string, Expr>();
    for (const f of fields) fMap.set(f.name.name, f.value);
    list.push({ inExampleGiven, fields: fMap });
    byEntityKey.set(key, list);
  };
  for (const area of program.areaOrder) {
    for (const decl of area.spec.decls) {
      if (decl.kind === 'ActionDecl' || decl.kind === 'QueryDecl') {
        for (const pe of decl.preEffects) {
          if (pe.kind === 'let' && (pe.stmt.value.kind === 'CreateExpr' || pe.stmt.value.kind === 'CreateEachExpr')) {
            addSite(area, pe.stmt.value.entityRef, pe.stmt.value.fields, false);
          }
        }
      } else if (decl.kind === 'ExampleDecl') {
        for (const g of decl.givens) {
          if (g.kind === 'assigned' && g.value.kind === 'CreateExpr') addSite(area, g.value.entityRef, g.value.fields, true);
        }
      }
    }
  }
  return { byEntityKey };
}

/** Check 6B: returns the names of >=5 un-defaulted zero-initialized fields when criteria match, else `null`. */
export function checkConstantZeroEntityFields(decl: EntityDecl, area: AreaEnv, siteIndex: EntityCreateSiteIndex): readonly string[] | null {
  const te = area.types.get(decl.name.name);
  if (te?.semType.kind !== 'entity') return null;
  const nonKeyNonGhost = decl.fields.filter(f => !f.isKey && !f.isGhost);
  if (nonKeyNonGhost.length < 6) return null;
  const candidates: { readonly name: string; readonly kind: ZeroableFieldKind }[] = [];
  for (const f of nonKeyNonGhost) {
    if (f.defaultValue !== undefined) continue;
    const semField = te.semType.fields.get(f.name.name);
    if (semField === undefined) continue;
    const u = unwrapType(semField.type);
    if (u.kind === 'option' || u.kind === 'set' || u.kind === 'list' || u.kind === 'map' || u.kind === 'bool') {
      candidates.push({ name: f.name.name, kind: u.kind });
    }
  }
  if (candidates.length < 5) return null;
  const sites = siteIndex.byEntityKey.get(`${area.areaName}::${decl.name.name}`) ?? [];
  if (sites.filter(s => s.inExampleGiven).length < 1 && sites.length < 2) return null;
  const constantZeroFields = candidates
    .filter(c => sites.every(s => { const init = s.fields.get(c.name); return init !== undefined && isZeroInitExpr(init, c.kind); }))
    .map(c => c.name);
  return constantZeroFields.length >= 5 ? constantZeroFields : null;
}
