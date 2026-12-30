/**
 * Pure AST/IR detector predicates for Pillar 7 (`W538`) spec-modeling hygiene.
 * Split from `spec-modeling.ts` to keep both files well under the 600-line limit.
 * Zero `node:*`, `bun:*`, or `typescript` imports.
 */

import type { Decl, Expr, RuleDecl } from '../ast.ts';
import type { EffectStmt, PreEffectStmt } from '../ast-expr.ts';
import { visitExpr } from '../ast-visit.ts';
import type { AreaEnv } from '../env.ts';
import type { IrExpr, IrRule } from '../ir/types.ts';
import { finiteCardinality, isFiniteType } from '../types-cardinality.ts';
import { unwrapType, type SemType } from '../types.ts';

const FINITE_GRID_PRODUCT_CAP = 4096;
const SNAKE_CODE_RE = /^[a-z][a-z0-9]*(?:_[a-z0-9]+)+$/;
const STRINGLY_FIELD_SUFFIX_RE = /(?:_code|_reason|_error|_verdict|_kind)$/;
const INDEXED_FIELD_RE = /^([a-z][a-z_]*)(\d+)_([a-z][a-z0-9_]*)$/;
const IGNORED_INDEXED_STEMS = new Set(['ipv', 'sha', 'oauth', 'base', 'utf', 'http', 'tls', 'md', 'aes', 'rsa', 'ed', 'x']);

function stripParen(e: Expr): Expr {
  let cur = e;
  while (cur.kind === 'paren') cur = cur.inner;
  return cur;
}

function isGridExpressibleGuard(e: Expr, paramNames: ReadonlySet<string>, area: AreaEnv): boolean {
  const s = stripParen(e);
  switch (s.kind) {
    case 'bool':
    case 'int':
    case 'decimal':
    case 'string':
    case 'none':
      return true;
    case 'ref': {
      const segs = s.name.segments;
      if (segs.length === 1) {
        const nm = segs[0]!.name;
        return paramNames.has(nm) || area.constructors.has(nm) || area.consts?.has(nm) === true;
      }
      return segs.length === 2;
    }
    case 'unary':
      return (s.op === 'not' || s.op === '-') && isGridExpressibleGuard(s.operand, paramNames, area);
    case 'binary':
      if (s.op === '==' || s.op === '!=' || s.op === '<' || s.op === '<=' || s.op === '>' || s.op === '>=' || s.op === 'in') {
        const refsParam = (sub: Expr): boolean => {
          const x = stripParen(sub);
          if (x.kind === 'ref') return x.name.segments.length === 1 && paramNames.has(x.name.segments[0]!.name);
          if (x.kind === 'unary') return refsParam(x.operand);
          if (x.kind === 'binary') return refsParam(x.left) || refsParam(x.right);
          if (x.kind === 'set_lit' || x.kind === 'list_lit') return x.elements.some(refsParam);
          return false;
        };
        if (refsParam(s.left) && refsParam(s.right)) return false;
      }
      if (
        s.op !== '==' &&
        s.op !== '!=' &&
        s.op !== '<' &&
        s.op !== '<=' &&
        s.op !== '>' &&
        s.op !== '>=' &&
        s.op !== 'and' &&
        s.op !== 'or' &&
        s.op !== 'in'
      ) {
        return false;
      }
      return isGridExpressibleGuard(s.left, paramNames, area) && isGridExpressibleGuard(s.right, paramNames, area);
    case 'set_lit':
    case 'list_lit':
      return s.elements.every(el => isGridExpressibleGuard(el, paramNames, area));
    default:
      return false;
  }
}

function isClosedReturnExpr(e: Expr, area: AreaEnv): boolean {
  const s = stripParen(e);
  switch (s.kind) {
    case 'bool':
    case 'int':
    case 'decimal':
    case 'string':
    case 'none':
      return true;
    case 'ref': {
      const nm = s.name.segments[s.name.segments.length - 1]?.name ?? '';
      return area.constructors.has(nm) || area.consts?.has(nm) === true;
    }
    case 'record_lit':
      return s.fields.every(f => isClosedReturnExpr(f.value, area));
    case 'call': {
      if (s.callee.kind !== 'ref') return false;
      const nm = s.callee.name.segments[s.callee.name.segments.length - 1]?.name ?? '';
      return (nm === 'some' || nm === 'ok' || nm === 'err' || area.constructors.has(nm)) && s.args.every(a => isClosedReturnExpr(a, area));
    }
    case 'tuple_lit':
      return s.elements.every(el => isClosedReturnExpr(el, area));
    default:
      return false;
  }
}

/** Checks whether a non-ghost `RuleDecl` is a finite multi-factor `by priority` or `>=3`-branch closed `if/else if` chain. */
export function checkFinitePriorityRule(decl: RuleDecl, area: AreaEnv, paramTypes: readonly SemType[]): boolean {
  if (decl.isGhost === true || decl.params.length < 2) return false;
  let product = 1;
  for (const pt of paramTypes) {
    const c = finiteCardinality(pt);
    if (c === null || c <= 0) return false;
    product *= c;
    if (product > FINITE_GRID_PRODUCT_CAP) return false;
  }
  const paramNames = new Set(decl.params.map(p => p.name.name));
  if (decl.body.kind === 'cases') {
    if (!decl.byPriority || decl.body.whens.length < 2) return false;
    return decl.body.whens.every(c => isGridExpressibleGuard(c.condition, paramNames, area));
  }
  if (decl.body.kind === 'expr') {
    let depth = 0;
    let cur: Expr = stripParen(decl.body.expr);
    while (cur.kind === 'if') {
      depth += 1;
      if (!isGridExpressibleGuard(cur.cond, paramNames, area) || !isClosedReturnExpr(cur.thenExpr, area)) return false;
      cur = stripParen(cur.elseExpr);
    }
    return depth >= 3 && isClosedReturnExpr(cur, area);
  }
  return false;
}

function extractBoolPolarityFacts(expr: IrExpr, boolParams: ReadonlySet<string>): Map<string, boolean> {
  const out = new Map<string, boolean>();
  const walk = (e: IrExpr, negated: boolean): void => {
    switch (e.kind) {
      case 'local':
        if (boolParams.has(e.name)) out.set(e.name, !negated);
        return;
      case 'unary':
        if (e.op === 'not') walk(e.operand, !negated);
        return;
      case 'binary':
        if (!negated && e.op === 'and') {
          walk(e.left, false);
          walk(e.right, false);
        } else if (negated && e.op === 'or') {
          walk(e.left, true);
          walk(e.right, true);
        } else if (e.op === '==' || e.op === '!=') {
          const isEq = (e.op === '==') !== negated;
          if (e.left.kind === 'local' && boolParams.has(e.left.name) && e.right.kind === 'bool') {
            out.set(e.left.name, isEq ? e.right.value : !e.right.value);
          } else if (e.right.kind === 'local' && boolParams.has(e.right.name) && e.left.kind === 'bool') {
            out.set(e.right.name, isEq ? e.left.value : !e.left.value);
          }
        }
        return;
      default:
        return;
    }
  };
  walk(expr, false);
  return out;
}

/** Checks whether a non-grid `IrRule` has `>=3` `Bool` params with `>=2` strictly polarity-gated by another `Bool` param. */
export function checkGatedBooleanSoup(irRule: IrRule | undefined): boolean {
  if (irRule === undefined) return false;
  const boolParams = new Set(irRule.params.filter(p => unwrapType(p.type).kind === 'bool').map(p => p.name));
  if (boolParams.size < 3) return false;
  const readsByParam = new Map<string, { count: number; consistent: Map<string, boolean | 'mixed'> }>();
  const noteRead = (name: string, env: ReadonlyMap<string, boolean>): void => {
    let rec = readsByParam.get(name);
    if (rec === undefined) {
      rec = { count: 0, consistent: new Map() };
      readsByParam.set(name, rec);
    }
    rec.count += 1;
    for (const gate of boolParams) {
      if (gate === name) continue;
      const pol = env.get(gate);
      if (pol === undefined) rec.consistent.set(gate, 'mixed');
      else {
        const prev = rec.consistent.get(gate);
        if (prev === undefined) rec.consistent.set(gate, pol);
        else if (prev !== pol) rec.consistent.set(gate, 'mixed');
      }
    }
  };
  const mergeEnv = (base: ReadonlyMap<string, boolean>, add: ReadonlyMap<string, boolean>): Map<string, boolean> => {
    const m = new Map(base);
    for (const [k, v] of add) m.set(k, v);
    return m;
  };
  const walk = (e: IrExpr, env: ReadonlyMap<string, boolean>): void => {
    switch (e.kind) {
      case 'local':
        if (boolParams.has(e.name)) noteRead(e.name, env);
        return;
      case 'if': {
        walk(e.cond, env);
        const tFacts = extractBoolPolarityFacts(e.cond, boolParams);
        const fFacts = extractBoolPolarityFacts(
          { kind: 'unary', op: 'not', operand: e.cond, type: { kind: 'bool' }, span: e.span },
          boolParams,
        );
        walk(e.thenExpr, mergeEnv(env, tFacts));
        walk(e.elseExpr, mergeEnv(env, fFacts));
        return;
      }
      case 'binary':
        if (e.op === 'and') {
          walk(e.left, env);
          walk(e.right, mergeEnv(env, extractBoolPolarityFacts(e.left, boolParams)));
        } else if (e.op === 'or') {
          walk(e.left, env);
          walk(
            e.right,
            mergeEnv(
              env,
              extractBoolPolarityFacts({ kind: 'unary', op: 'not', operand: e.left, type: { kind: 'bool' }, span: e.span }, boolParams),
            ),
          );
        } else {
          walk(e.left, env);
          walk(e.right, env);
        }
        return;
      case 'unary':
        walk(e.operand, env);
        return;
      case 'paren':
        walk(e.inner, env);
        return;
      case 'let':
        walk(e.value, env);
        walk(e.body, env);
        return;
      case 'record_lit':
        for (const f of e.fields) walk(f.value, env);
        return;
      case 'list_lit':
      case 'set_lit':
      case 'tuple_lit':
        for (const el of e.elements) walk(el, env);
        return;
      case 'call':
        for (const a of e.args) walk(a, env);
        return;
      case 'field':
      case 'tuple_proj':
        walk(e.target, env);
        return;
      case 'match':
        walk(e.scrutinee, env);
        for (const arm of e.arms) walk(arm.expr, env);
        return;
      default:
        return;
    }
  };
  if (irRule.body.kind === 'expr') {
    walk(irRule.body.expr, new Map());
  } else {
    let negEnv = new Map<string, boolean>();
    for (const br of irRule.body.branches) {
      if (br.condition === undefined) {
        if (br.outcome.kind === 'expr') walk(br.outcome.expr, negEnv);
        continue;
      }
      walk(br.condition, negEnv);
      const tFacts = extractBoolPolarityFacts(br.condition, boolParams);
      if (br.outcome.kind === 'expr') walk(br.outcome.expr, mergeEnv(negEnv, tFacts));
      const fFacts = extractBoolPolarityFacts(
        { kind: 'unary', op: 'not', operand: br.condition, type: { kind: 'bool' }, span: br.condition.span },
        boolParams,
      );
      negEnv = mergeEnv(negEnv, fFacts);
    }
    if (irRule.body.otherwise?.kind === 'expr') walk(irRule.body.otherwise.expr, negEnv);
  }
  let gatedCount = 0;
  for (const [, rec] of readsByParam) {
    if (rec.count === 0) continue;
    for (const val of rec.consistent.values()) {
      if (val === true || val === false) {
        gatedCount += 1;
        break;
      }
    }
  }
  return gatedCount >= 2;
}

function isStringOrOptString(t: SemType): boolean {
  const u = unwrapType(t);
  if (u.kind === 'string') return true;
  return u.kind === 'option' && unwrapType(u.elem).kind === 'string';
}

function collectClosedSnakeLiterals(e: Expr, locals: ReadonlyMap<string, string>, lits: Set<string>): boolean {
  const s = stripParen(e);
  switch (s.kind) {
    case 'none':
      return true;
    case 'string':
      if (!SNAKE_CODE_RE.test(s.value)) return false;
      lits.add(s.value);
      return true;
    case 'ref': {
      const bound = locals.get(s.name.segments.length === 1 ? s.name.segments[0]!.name : '');
      if (bound === undefined) return false;
      lits.add(bound);
      return true;
    }
    case 'call':
      if (
        s.callee.kind === 'ref' &&
        s.callee.name.segments.length === 1 &&
        s.callee.name.segments[0]!.name === 'some' &&
        s.args.length === 1
      ) {
        return collectClosedSnakeLiterals(s.args[0]!, locals, lits);
      }
      return false;
    case 'if':
      return collectClosedSnakeLiterals(s.thenExpr, locals, lits) && collectClosedSnakeLiterals(s.elseExpr, locals, lits);
    case 'match':
      return s.arms.every(a => collectClosedSnakeLiterals(a.expr, locals, lits));
    case 'let': {
      const v = stripParen(s.value);
      if (v.kind === 'string' && SNAKE_CODE_RE.test(v.value)) {
        const next = new Map(locals);
        next.set(s.name.name, v.value);
        return collectClosedSnakeLiterals(s.body, next, lits);
      }
      return false;
    }
    default:
      return false;
  }
}

function collectRecordFieldLeafExprs(e: Expr, fieldName: string, out: Expr[]): boolean {
  const s = stripParen(e);
  switch (s.kind) {
    case 'none':
      out.push(s);
      return true;
    case 'record_lit': {
      const hit = s.fields.find(f => f.name.name === fieldName);
      if (hit === undefined) return false;
      out.push(hit.value);
      return true;
    }
    case 'call':
      if (
        s.callee.kind === 'ref' &&
        s.callee.name.segments.length === 1 &&
        s.callee.name.segments[0]!.name === 'some' &&
        s.args.length === 1
      ) {
        return collectRecordFieldLeafExprs(s.args[0]!, fieldName, out);
      }
      return false;
    case 'if':
      return collectRecordFieldLeafExprs(s.thenExpr, fieldName, out) && collectRecordFieldLeafExprs(s.elseExpr, fieldName, out);
    case 'match':
      return s.arms.every(a => collectRecordFieldLeafExprs(a.expr, fieldName, out));
    case 'let':
      return collectRecordFieldLeafExprs(s.body, fieldName, out);
    default:
      return false;
  }
}

/** Checks whether a `pub` finite `rule`/`grid` returns solely `>=2` closed `snake_case` String error/reason literals. */
export function checkStringlyCodeOutput(
  decl: RuleDecl | Extract<Decl, { kind: 'GridDecl' }>,
  paramTypes: readonly SemType[],
  returnType: SemType,
): boolean {
  if (decl.isPub !== true || !paramTypes.every(pt => isFiniteType(pt))) return false;
  const leafExprsForPos = (fieldName?: string): Expr[] | null => {
    const out: Expr[] = [];
    const collect = (e: Expr): boolean => {
      if (fieldName === undefined) {
        out.push(e);
        return true;
      }
      return collectRecordFieldLeafExprs(e, fieldName, out);
    };
    if (decl.kind === 'GridDecl') return decl.rows.every(r => r.outcome.kind === 'expr' && collect(r.outcome.expr)) ? out : null;
    if (decl.body.kind === 'expr') return collect(decl.body.expr) ? out : null;
    if (decl.body.kind === 'cases') {
      const okWhens = decl.body.whens.every(c => c.outcome.kind === 'expr' && collect(c.outcome.expr));
      const okOther = decl.body.otherwise === undefined || (decl.body.otherwise.kind === 'expr' && collect(decl.body.otherwise.expr));
      return okWhens && okOther ? out : null;
    }
    return null;
  };
  if (isStringOrOptString(returnType)) {
    const leaves = leafExprsForPos();
    const lits = new Set<string>();
    return leaves !== null && leaves.every(e => collectClosedSnakeLiterals(e, new Map(), lits)) && lits.size >= 2;
  }
  const u = unwrapType(returnType);
  const rec = u.kind === 'option' ? unwrapType(u.elem) : u;
  if (rec.kind !== 'record') return false;
  for (const [fn, ft] of rec.fields) {
    if (!STRINGLY_FIELD_SUFFIX_RE.test(fn) || !isStringOrOptString(ft)) continue;
    const leaves = leafExprsForPos(fn);
    const lits = new Set<string>();
    if (leaves !== null && leaves.every(e => collectClosedSnakeLiterals(e, new Map(), lits)) && lits.size >= 2) return true;
  }
  return false;
}

/** Checks for sequential `<stem>1_<suf>`, `<stem>2_<suf>` clusters (`>=2` indices sharing `>=2` suffixes). */
export function checkUnrolledIndexedFields(fieldNames: readonly string[]): boolean {
  const byStem = new Map<string, Map<number, Set<string>>>();
  for (const fn of fieldNames) {
    const m = INDEXED_FIELD_RE.exec(fn);
    if (m === null) continue;
    const stem = m[1]!.replace(/_+$/, '');
    const idx = Number(m[2]!);
    const suffix = m[3]!;
    if (stem.length <= 1 || IGNORED_INDEXED_STEMS.has(stem) || !Number.isInteger(idx) || idx < 1 || idx > 20) continue;
    let stemMap = byStem.get(stem);
    if (stemMap === undefined) {
      stemMap = new Map();
      byStem.set(stem, stemMap);
    }
    let sufs = stemMap.get(idx);
    if (sufs === undefined) {
      sufs = new Set();
      stemMap.set(idx, sufs);
    }
    sufs.add(suffix);
  }
  for (const stemMap of byStem.values()) {
    const s1 = stemMap.get(1);
    const s2 = stemMap.get(2);
    if (s1 === undefined || s2 === undefined) continue;
    let shared = 0;
    for (const suf of s1) if (s2.has(suf)) shared += 1;
    if (shared >= 2) return true;
  }
  return false;
}

export function isIntFieldType(t: SemType): boolean {
  const u = unwrapType(t);
  return u.kind === 'int' || (u.kind === 'refined' && u.base === 'int');
}

export function exprMentionsField(e: Expr, fn: string): boolean {
  let hit = false;
  visitExpr(e, sub => {
    if (sub.kind === 'field' && sub.field.name === fn) hit = true;
    else if (sub.kind === 'state_field' && sub.field.name === fn) hit = true;
    else if (sub.kind === 'ref' && sub.name.segments.length === 1 && sub.name.segments[0]!.name === fn) hit = true;
  });
  return hit;
}

export function effectsMentionField(stmts: readonly EffectStmt[], fieldName: string, skipAssignTarget?: string): boolean {
  for (const st of stmts) {
    if (st.kind === 'assign') {
      const targetField = st.target.field.name;
      if (targetField === skipAssignTarget && isMonotonicCounterAssign(fieldName, st.value)) continue;
      if (targetField === fieldName && targetField !== skipAssignTarget) return true;
      if (exprMentionsField(st.value, fieldName)) return true;
    } else if (st.kind === 'effect_call' && st.args.some(a => exprMentionsField(a, fieldName))) {
      return true;
    } else if (st.kind === 'if') {
      if (
        exprMentionsField(st.condition, fieldName) ||
        effectsMentionField(st.thenEffects, fieldName, skipAssignTarget) ||
        (st.elseEffects !== undefined && effectsMentionField(st.elseEffects, fieldName, skipAssignTarget))
      ) {
        return true;
      }
    } else if (st.kind === 'for_each') {
      if (
        (st.where !== undefined && exprMentionsField(st.where, fieldName)) ||
        effectsMentionField(st.effects, fieldName, skipAssignTarget)
      ) {
        return true;
      }
    } else if (st.kind === 'for_each_in') {
      if (exprMentionsField(st.iter, fieldName) || effectsMentionField(st.effects, fieldName, skipAssignTarget)) return true;
    } else if (st.kind === 'ghost_block' && effectsMentionField(st.effects, fieldName, skipAssignTarget)) {
      return true;
    }
  }
  return false;
}

export function preEffectsMentionField(stmts: readonly PreEffectStmt[], fieldName: string): boolean {
  for (const st of stmts) {
    if (st.kind === 'refuse') {
      if (exprMentionsField(st.clause.condition, fieldName) || exprMentionsField(st.clause.errorExpr, fieldName)) return true;
    } else if (st.kind === 'check_call') {
      if (st.args.some(a => exprMentionsField(a, fieldName))) return true;
    } else if (st.kind === 'let') {
      const val = st.stmt.value;
      if (val.kind === 'CreateExpr') {
        if (
          val.fields.some(f => exprMentionsField(f.value, fieldName)) ||
          (val.when !== undefined && exprMentionsField(val.when, fieldName))
        ) {
          return true;
        }
      } else if (val.kind === 'CreateEachExpr') {
        if (exprMentionsField(val.iter, fieldName) || val.fields.some(f => exprMentionsField(f.value, fieldName))) return true;
      } else if (val.kind === 'ChooseExpr') {
        if (
          (val.domain.kind === 'in' && exprMentionsField(val.domain.expr, fieldName)) ||
          (val.where !== undefined && exprMentionsField(val.where, fieldName))
        ) {
          return true;
        }
      } else if (exprMentionsField(val, fieldName)) {
        return true;
      }
    }
  }
  return false;
}

export function isPositiveCounterIncrement(targetField: string, value: Expr): boolean {
  const v = stripParen(value);
  if (v.kind === 'binary' && v.op === '+') {
    const l = stripParen(v.left);
    const r = stripParen(v.right);
    const isSelf = (x: Expr): boolean =>
      ((x.kind === 'field' || x.kind === 'state_field') && x.field.name === targetField) ||
      (x.kind === 'ref' && x.name.segments.length === 1 && x.name.segments[0]!.name === targetField);
    const isPosInt = (x: Expr): boolean => x.kind === 'int' && Number(x.value) > 0;
    return (isSelf(l) && isPosInt(r)) || (isSelf(r) && isPosInt(l));
  }
  return false;
}

export function isMonotonicCounterAssign(targetField: string, value: Expr): boolean {
  const v = stripParen(value);
  return (v.kind === 'int' && v.value === '0') || isPositiveCounterIncrement(targetField, value);
}
