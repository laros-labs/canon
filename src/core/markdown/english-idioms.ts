/**
 * Pure Core idiom detection, literal formatting, and combinator/pattern helpers
 * for Canon's composable English verbalizer.
 *
 * Pure module: zero `node:*`, `bun:*`, `typescript`, or `../../targets/` imports.
 */

import type { Expr, Pattern, PatternAtom, SinglePattern } from '../ast.ts';
import { formatExpr } from '../formatter/expr.ts';
import { formatQualifiedName, formatTypeRef } from '../formatter/patterns.ts';
import { asIntLiteral, unwrapParen } from '../refinement-atoms.ts';
import type { RuleIdiomKind } from '../../targets/canon_targets.types.canon.ts';
import { mdInlineCode } from './types.ts';

export type EnglishAudience = 'dev' | 'user';
export type SelfKind = 'scalar' | 'record';
export type EnglishIdiomKind = RuleIdiomKind;
export { asIntLiteral, unwrapParen };

export interface RuleIdiomFlags {
  readonly isClampPattern: boolean;
  readonly isGuardElseCall: boolean;
  readonly isFilterOrMapPipe: boolean;
  readonly isFoldAgg: boolean;
  readonly isTopMatch: boolean;
}

export interface EnglishContext {
  readonly audience: EnglishAudience;
  readonly constValues: ReadonlyMap<string, string>;
  readonly enumMemberNames?: ReadonlyMap<string, string>;
  readonly selectIdiom?: (flags: RuleIdiomFlags) => EnglishIdiomKind;
  readonly substitutions?: ReadonlyMap<string, Expr>;
  readonly selfKind?: SelfKind;
  readonly maxDepth?: number;
}

export interface CallView {
  readonly name: string;
  readonly args: readonly Expr[];
  readonly isBuiltin: boolean;
}

export interface ClampPatternMatch {
  readonly target: Expr;
  readonly lo: Expr;
  readonly hi: Expr;
}

/** Extracts a simple builtin or identifier-callee call view from an expression. */
export function asSimpleCall(expr: Expr): CallView | undefined {
  const inner = unwrapParen(expr);
  if (inner.kind === 'builtin') {
    return { name: inner.name, args: inner.args, isBuiltin: true };
  }
  if (inner.kind === 'call') {
    const callee = unwrapParen(inner.callee);
    if (callee.kind === 'ref') {
      return { name: formatQualifiedName(callee.name), args: inner.args, isBuiltin: false };
    }
  }
  return undefined;
}

/** Adds comma grouping separators to an integer literal string (e.g. `1250` -> `1,250`). */
export function formatFriendlyInt(raw: string): string {
  const neg = raw.startsWith('-');
  const digits = neg ? raw.slice(1) : raw;
  if (!/^\d+$/.test(digits) || digits.length <= 3) return raw;
  const grouped = digits.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return neg ? `-${grouped}` : grouped;
}

/** Formats a decimal string with comma grouping on the integer part (e.g. `1250.00` -> `1,250.00`). */
export function formatFriendlyDecimal(raw: string): string {
  const dot = raw.indexOf('.');
  if (dot < 0) return formatFriendlyInt(raw);
  return `${formatFriendlyInt(raw.slice(0, dot))}${raw.slice(dot)}`;
}

/** Extracts a safe integer literal value from an expression (reuses `refinement-atoms::asIntLiteral`). */
export function readIntLiteral(expr: Expr): number | undefined {
  return asIntLiteral(expr) ?? undefined;
}

function splitHumanWords(name: string): string[] {
  const leaf = (name.includes('::') ? name.split('::').pop() ?? name : name).replace(/^state\./, '');
  const trimmed = leaf.replace(/^_+/, '').replace(/_+$/, '');
  if (trimmed.length === 0) return [];
  const spaced = trimmed
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2');
  return spaced.split(/[_\-\s]+/).filter(Boolean).map(w => w.toLowerCase());
}

/** Humanizes a `snake_case`, `PascalCase`, or `UPPER_SNAKE_CASE` identifier into readable sentence case. */
export function humanizeIdent(name: string): string {
  const words = splitHumanWords(name);
  if (words.length === 0) return name;
  words[0] = words[0]!.charAt(0).toUpperCase() + words[0]!.slice(1);
  return words.join(' ');
}

function humanizeInline(name: string): string {
  const words = splitHumanWords(name);
  if (words.length === 0) return name;
  return words.join(' ');
}

function formatConstSplicedValue(raw: string, ctx: EnglishContext): string {
  if (ctx.audience === 'dev') return raw;
  if (/^-?\d+$/.test(raw)) return formatFriendlyInt(raw);
  if (/^-?\d+\.\d+$/.test(raw)) return formatFriendlyDecimal(raw);
  if (raw === 'true') return 'Yes';
  if (raw === 'false') return 'No';
  if (raw.startsWith('"') && raw.endsWith('"')) {
    try {
      return String(JSON.parse(raw));
    } catch {
      return raw.slice(1, -1);
    }
  }
  return raw;
}

/** Formats an identifier token according to `dev` or `user` audience rules with const splicing. */
export function formatIdent(name: string, ctx: EnglishContext, capitalize = false): string {
  const leaf = name.includes('::') ? name.split('::').pop() ?? name : name;
  const constVal = ctx.constValues.get(name) ?? ctx.constValues.get(leaf);
  if (constVal !== undefined) {
    const rendered = formatConstSplicedValue(constVal, ctx);
    return ctx.audience === 'dev' ? `${mdInlineCode(name)} (${mdInlineCode(rendered)})` : rendered;
  }
  if (ctx.audience === 'dev') return mdInlineCode(name);
  const displayName = ctx.enumMemberNames?.get(name) ?? ctx.enumMemberNames?.get(leaf) ?? name;
  return capitalize ? humanizeIdent(displayName) : humanizeInline(displayName);
}

/** Formats a table boolean or wildcard cell for `dev` or `user` audiences. */
export function formatBoolCell(value: 'true' | 'false' | '_', ctx: EnglishContext): string {
  if (ctx.audience === 'user') {
    if (value === 'true') return 'Yes';
    if (value === 'false') return 'No';
    return 'Any';
  }
  if (value === '_') return '_';
  return mdInlineCode(value);
}

function exprKey(expr: Expr): string {
  return formatExpr(unwrapParen(expr));
}

function matchBoundCheck(cond: Expr, reversed: boolean): { dir: 'lo' | 'hi'; target: Expr; bound: Expr } | undefined {
  const c = unwrapParen(cond);
  if (c.kind !== 'binary') return undefined;
  const isLt = c.op === '<' || c.op === '<=';
  const isGt = c.op === '>' || c.op === '>=';
  if (!isLt && !isGt) return undefined;
  // For reversed forms (`lo > x` or `hi < x`), swap operand roles and direction.
  const dir: 'lo' | 'hi' = reversed ? (isGt ? 'lo' : 'hi') : isLt ? 'lo' : 'hi';
  return { dir, target: unwrapParen(reversed ? c.right : c.left), bound: unwrapParen(reversed ? c.left : c.right) };
}

function collectBoundCandidates(cond: Expr): { dir: 'lo' | 'hi'; target: Expr; bound: Expr }[] {
  return [matchBoundCheck(cond, false), matchBoundCheck(cond, true)].filter(
    (x): x is { dir: 'lo' | 'hi'; target: Expr; bound: Expr } => x !== undefined,
  );
}

function checkClampPair(
  firstCond: { dir: 'lo' | 'hi'; target: Expr; bound: Expr },
  firstThen: Expr,
  elseBranch: Expr,
): ClampPatternMatch | undefined {
  if (exprKey(firstThen) !== exprKey(firstCond.bound)) return undefined;
  const eb = unwrapParen(elseBranch);
  if (eb.kind !== 'if') return undefined;
  for (const secondCond of collectBoundCandidates(eb.cond)) {
    if (secondCond.dir === firstCond.dir) continue;
    if (exprKey(secondCond.target) !== exprKey(firstCond.target)) continue;
    if (exprKey(eb.thenExpr) !== exprKey(secondCond.bound)) continue;
    if (exprKey(eb.elseExpr) !== exprKey(firstCond.target)) continue;
    return firstCond.dir === 'lo'
      ? { target: firstCond.target, lo: firstCond.bound, hi: secondCond.bound }
      : { target: firstCond.target, lo: secondCond.bound, hi: firstCond.bound };
  }
  return undefined;
}

/** Detects clamp expressions (`if x < lo then lo else if x > hi then hi else x` and reversed/nested forms). */
export function detectClampPattern(expr: Expr): ClampPatternMatch | undefined {
  const e = unwrapParen(expr);
  if (e.kind !== 'if') return undefined;
  for (const first of collectBoundCandidates(e.cond)) {
    const m = checkClampPair(first, e.thenExpr, e.elseExpr);
    if (m !== undefined) return m;
  }
  return undefined;
}

function defaultSelectIdiom(flags: RuleIdiomFlags): EnglishIdiomKind {
  if (flags.isClampPattern) return 'idiom_clamp_bounds';
  if (flags.isGuardElseCall) return 'idiom_guard_delegate';
  if (flags.isFilterOrMapPipe) return 'idiom_filter_map';
  if (flags.isFoldAgg) return 'idiom_fold_count_or_sum';
  if (flags.isTopMatch) return 'idiom_match_cases';
  return 'idiom_general_expr';
}

function isFilterOrMapCall(expr: Expr): boolean {
  const call = asSimpleCall(expr);
  return call !== undefined && (call.name === 'list_filter' || call.name === 'list_map');
}

function isFoldCall(expr: Expr): boolean {
  const call = asSimpleCall(expr);
  return call !== undefined && call.name === 'list_fold';
}

function isGuardElseCallExpr(expr: Expr): boolean {
  const e = unwrapParen(expr);
  if (e.kind !== 'if') return false;
  let cur: Expr = e.elseExpr;
  while (unwrapParen(cur).kind === 'if') {
    cur = (unwrapParen(cur) as Extract<Expr, { kind: 'if' }>).elseExpr;
  }
  const c = asSimpleCall(cur);
  return c !== undefined && !c.isBuiltin;
}

/** Classifies a rule body expression into its highest-priority verbalization idiom. */
export function detectRuleIdiom(expr: Expr, ctx: EnglishContext): EnglishIdiomKind {
  const inner = unwrapParen(expr);
  const flags: RuleIdiomFlags = {
    isClampPattern: detectClampPattern(inner) !== undefined,
    isGuardElseCall: isGuardElseCallExpr(inner),
    isFilterOrMapPipe: isFilterOrMapCall(inner),
    isFoldAgg: isFoldCall(inner),
    isTopMatch: inner.kind === 'match',
  };
  return (ctx.selectIdiom ?? defaultSelectIdiom)(flags);
}

function verbalizePatternAtom(atom: PatternAtom, ctx: EnglishContext): string {
  switch (atom.kind) {
    case 'bool':
      return formatBoolCell(atom.value ? 'true' : 'false', ctx);
    case 'none':
      return ctx.audience === 'user' ? 'none' : mdInlineCode('none');
    case 'binder':
      return atom.subset !== undefined
        ? `${formatIdent(atom.name.name, ctx)} in ${formatIdent(formatTypeRef(atom.subset), ctx)}`
        : formatIdent(atom.name.name, ctx);
    case 'some':
      return ctx.audience === 'user'
        ? verbalizePattern(atom.inner, ctx, true)
        : `some(${verbalizePattern(atom.inner, ctx, true)})`;
    case 'ok':
      return `success (${verbalizePattern(atom.inner, ctx, true)})`;
    case 'err':
      return `error (${verbalizePattern(atom.inner, ctx, true)})`;
    case 'set':
      return atom.items.length === 0 ? 'empty set' : atom.items.map(i => formatIdent(i.name, ctx)).join(', ');
    case 'tuple':
      return `(${atom.elements.map(e => verbalizePattern(e, ctx, true)).join(', ')})`;
    case 'record': {
      const fields = atom.fields.map(
        f => `${formatIdent(f.name.name, ctx)} = ${verbalizeSinglePattern(f.pattern, ctx, true)}`,
      );
      return fields.length === 0
        ? formatIdent(formatTypeRef(atom.typeRef), ctx)
        : `${formatIdent(formatTypeRef(atom.typeRef), ctx)} with ${fields.join(', ')}`;
    }
    case 'variant': {
      const name = formatIdent(formatQualifiedName(atom.name), ctx, ctx.audience === 'user');
      if (atom.namedFields !== undefined) {
        const parts = atom.namedFields.map(f => {
          const isPunned =
            f.pattern.kind === 'binder' && f.pattern.subset === undefined && f.pattern.name.name === f.name.name;
          return isPunned
            ? formatIdent(f.name.name, ctx)
            : `${formatIdent(f.name.name, ctx)} = ${verbalizeSinglePattern(f.pattern, ctx, true)}`;
        });
        return parts.length === 0 ? name : `${name} with ${parts.join(', ')}`;
      }
      return atom.args.length === 0
        ? name
        : `${name}(${atom.args.map(a => verbalizeSinglePattern(a, ctx, true)).join(', ')})`;
    }
  }
}

function verbalizeSinglePattern(pat: SinglePattern, ctx: EnglishContext, nested: boolean): string {
  switch (pat.kind) {
    case 'wildcard':
      if (nested) return 'any';
      return ctx.audience === 'user' ? 'Any other case' : 'otherwise';
    case 'in_subset':
      return `in ${formatIdent(formatTypeRef(pat.subset), ctx)}`;
    case 'paren':
      return verbalizePattern(pat.inner, ctx, nested);
    default:
      return verbalizePatternAtom(pat, ctx);
  }
}

/** Verbalizes a match pattern into readable prose, supporting punned named-field variants. */
export function verbalizePattern(pat: Pattern, ctx: EnglishContext, nested = false): string {
  if (pat.kind === 'any_of') return pat.items.map(i => verbalizeSinglePattern(i, ctx, nested)).join(' or ');
  return verbalizeSinglePattern(pat, ctx, nested);
}
