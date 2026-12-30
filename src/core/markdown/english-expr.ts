/**
 * Pure Core composable English expression verbalizer for Canon specifications.
 * Supports `dev` mode (exact backticked identifiers with spliced const values)
 * and `user` mode (humanized prose, friendly literals, spliced const values).
 *
 * Pure module: zero `node:*`, `bun:*`, `typescript`, or `../../targets/` imports.
 */

import type { Decl, Expr, MatchArm } from '../ast.ts';
import type { RuleIdiomKind } from '../../targets/canon_targets.types.canon.ts';
import { formatExpr } from '../formatter/expr.ts';
import { formatQualifiedName, formatTypeRef } from '../formatter/patterns.ts';
import {
  binaryPrecedence,
  detectFitDecimalMatch,
  detectLenEmptyCheck,
  detectListTakeBound,
  detectSelfConstraint,
  exprPrecedence,
  verbalizeBuiltinCall,
  verbalizeFitDecimalMatch,
  verbalizeNegatedCall,
  verbalizeQuantifiedChain,
  wrapNestedExpr,
} from './english-builtins.ts';
import {
  asSimpleCall,
  detectClampPattern,
  detectRuleIdiom,
  formatBoolCell,
  formatFriendlyDecimal,
  formatFriendlyInt,
  formatIdent,
  humanizeIdent,
  readIntLiteral,
  unwrapParen,
  verbalizePattern,
  type CallView,
  type ClampPatternMatch,
  type EnglishAudience,
  type EnglishContext,
  type EnglishIdiomKind,
  type RuleIdiomFlags,
  type SelfKind,
} from './english-idioms.ts';
import { escapeMdTableCell, mdInlineCode, mdTable } from './types.ts';

export {
  asSimpleCall,
  detectClampPattern,
  detectRuleIdiom,
  formatBoolCell,
  formatFriendlyDecimal,
  formatFriendlyInt,
  formatIdent,
  humanizeIdent,
  unwrapParen,
  verbalizePattern,
  type CallView,
  type ClampPatternMatch,
  type EnglishAudience,
  type EnglishContext,
  type EnglishIdiomKind,
  type RuleIdiomFlags,
  type SelfKind,
};

function formatConstValue(expr: Expr): string | undefined {
  const e = unwrapParen(expr);
  if (e.kind === 'int' || e.kind === 'decimal') return e.raw;
  if (e.kind === 'bool') return e.value ? 'true' : 'false';
  if (e.kind === 'string') return JSON.stringify(e.value);
  if (e.kind === 'none') return 'none';
  if (e.kind === 'unary' && e.op === '-') {
    const inner = unwrapParen(e.operand);
    if (inner.kind === 'int' || inner.kind === 'decimal') return `-${inner.raw}`;
  }
  const call = asSimpleCall(e);
  if (call !== undefined && call.name === 'decimal_from_int' && call.args.length === 2) {
    const n = readIntLiteral(call.args[0]!);
    const scale = readIntLiteral(call.args[1]!);
    if (n !== undefined && scale !== undefined && scale >= 0 && scale <= 12) {
      return scale === 0 ? String(n) : `${n}.${'0'.repeat(scale)}`;
    }
  }
  if (call !== undefined && call.name === 'duration_of' && call.args.length === 1) {
    const ms = readIntLiteral(call.args[0]!);
    if (ms !== undefined) return `${ms} ms`;
  }
  return undefined;
}

/** Collects constant literal values keyed by declaration name for live doc splicing. */
export function buildConstValues(decls: readonly Decl[]): Map<string, string> {
  const map = new Map<string, string>();
  for (const decl of decls) {
    if (decl.kind !== 'ConstDecl') continue;
    const formatted = formatConstValue(decl.value);
    if (formatted !== undefined) map.set(decl.name.name, formatted);
  }
  return map;
}

function capitalizeSentence(text: string): string {
  if (text.length === 0 || text.startsWith('`')) return text;
  return text.charAt(0).toUpperCase() + text.slice(1);
}

function ensurePeriod(text: string): string {
  const trimmed = text.trim();
  if (trimmed.length === 0 || /[.!?]$/.test(trimmed)) return trimmed;
  return `${trimmed}.`;
}

const OP_PHRASES: Readonly<Record<string, string>> = {
  implies: 'implies',
  or: 'or',
  and: 'and',
  '==': 'equals',
  '!=': 'does not equal',
  '<': 'is less than',
  '<=': 'is at most',
  '>': 'is greater than',
  '>=': 'is at least',
  in: 'is in',
  'not in': 'is not in',
  union: 'combined with',
  inter: 'intersected with',
  diff: 'excluding',
  '..': 'through',
  '+': '+',
  '-': '-',
  '*': '×',
  div: '÷',
  mod: 'mod',
};

function verbalizeMatchInline(arms: readonly MatchArm[], scrutinee: string, ctx: EnglishContext, depth: number): string {
  const parts = arms.map(a => `${verbalizePattern(a.pattern, ctx)} → ${verbalizeExpr(a.expr, ctx, depth + 1)}`);
  return `for ${scrutinee}: ${parts.join('; ')}`;
}

/** Verbalizes a Canon expression into natural English according to `ctx.audience` and `selfKind`. */
export function verbalizeExpr(
  expr: Expr,
  ctx: EnglishContext,
  depth = 0,
  selfKind?: SelfKind,
): string {
  const effCtx: EnglishContext =
    selfKind !== undefined && ctx.selfKind !== selfKind ? { ...ctx, selfKind } : ctx;
  const maxDepth = effCtx.maxDepth ?? 12;
  if (depth > maxDepth) return mdInlineCode(formatExpr(expr));
  const e = unwrapParen(expr);
  const sub = (child: Expr): string => verbalizeExpr(child, effCtx, depth + 1);
  const subAtom = (child: Expr): string => wrapNestedExpr(child, sub(child));

  if (e.kind === 'ref' && effCtx.substitutions !== undefined) {
    const qn = formatQualifiedName(e.name);
    const substituted = effCtx.substitutions.get(qn);
    if (substituted !== undefined && depth < maxDepth) {
      return verbalizeExpr(substituted, { ...effCtx, substitutions: undefined }, depth + 1);
    }
  }

  const clamp = detectClampPattern(e);
  if (clamp !== undefined) {
    return `clamps ${subAtom(clamp.target)} between ${subAtom(clamp.lo)} and ${subAtom(clamp.hi)}`;
  }

  switch (e.kind) {
    case 'int':
      return effCtx.audience === 'user' ? formatFriendlyInt(e.raw) : mdInlineCode(e.raw);
    case 'decimal':
      return effCtx.audience === 'user' ? formatFriendlyDecimal(e.raw) : mdInlineCode(e.raw);
    case 'string':
      return effCtx.audience === 'user' ? `"${e.value}"` : mdInlineCode(JSON.stringify(e.value));
    case 'bool':
      return effCtx.audience === 'user' ? (e.value ? 'Yes' : 'No') : mdInlineCode(e.value ? 'true' : 'false');
    case 'unit':
      return 'nothing';
    case 'none':
      return effCtx.audience === 'user' ? 'none' : mdInlineCode('none');
    case 'self':
      return effCtx.selfKind === 'scalar' ? 'the value' : 'this record';
    case 'unchanged_all':
      return 'all fields remain unchanged';
    case 'state_field': {
      if (effCtx.audience === 'user') {
        const fieldLabel = effCtx.selfKind === 'scalar' ? humanizeIdent(e.field.name).toLowerCase() : `current ${humanizeIdent(e.field.name).toLowerCase()}`;
        return e.area ? `${humanizeIdent(e.area.name)} ${fieldLabel}` : fieldLabel;
      }
      return formatIdent(e.area ? `${e.area.name}.${e.field.name}` : `state.${e.field.name}`, effCtx);
    }
    case 'ref':
      return formatIdent(formatQualifiedName(e.name), effCtx);
    case 'field': {
      if (unwrapParen(e.target).kind === 'self') return formatIdent(e.field.name, effCtx);
      const targetText = wrapNestedExpr(e.target, sub(e.target), 13);
      return `${targetText}'s ${formatIdent(e.field.name, effCtx)}`;
    }
    case 'tuple_proj':
      return `element ${e.rawIndex} of ${wrapNestedExpr(e.target, sub(e.target), 13)}`;
    case 'unary': {
      if (e.op === 'not') {
        const negCall = verbalizeNegatedCall(e.operand, effCtx, depth, verbalizeExpr);
        if (negCall !== undefined) return negCall;
        return `not (${sub(e.operand)})`;
      }
      return `-${wrapNestedExpr(e.operand, sub(e.operand), 12)}`;
    }
    case 'labeled':
      return sub(e.expr);
    case 'binary': {
      if (e.op === '==' || e.op === '!=') {
        const takeBound = detectListTakeBound(e.left, e.right);
        if (takeBound !== undefined) {
          const verb = e.op === '==' ? 'has at most' : 'has more than';
          return `${subAtom(takeBound.xs)} ${verb} ${subAtom(takeBound.n)} items`;
        }
      }
      const lenEmpty = detectLenEmptyCheck(e.op, e.left, e.right);
      if (lenEmpty !== undefined) {
        return `${subAtom(lenEmpty.target)} ${lenEmpty.isEmpty ? 'is empty' : 'is not empty'}`;
      }
      const p = binaryPrecedence(e.op);
      const isCmp =
        e.op === '==' ||
        e.op === '!=' ||
        e.op === '<' ||
        e.op === '<=' ||
        e.op === '>' ||
        e.op === '>=' ||
        e.op === 'in' ||
        e.op === 'not in';
      const leftMin = e.op === 'implies' || e.op === '..' || isCmp ? p + 1 : p;
      const rightMin = e.op === 'implies' ? p : p + 1;
      const leftText = wrapNestedExpr(e.left, sub(e.left), leftMin);
      const rightText = wrapNestedExpr(e.right, sub(e.right), rightMin);
      return `${leftText} ${OP_PHRASES[e.op] ?? e.op} ${rightText}`;
    }
    case 'quantified':
      return verbalizeQuantifiedChain(e, effCtx, depth, verbalizeExpr);
    case 'builtin':
    case 'call': {
      const call = asSimpleCall(e);
      if (call !== undefined) {
        const combo = verbalizeBuiltinCall(call, effCtx, depth, verbalizeExpr);
        if (combo !== undefined) return combo;
        const argsText = call.args.map(subAtom).join(', ');
        return argsText.length === 0 ? formatIdent(call.name, effCtx) : `${formatIdent(call.name, effCtx)}(${argsText})`;
      }
      return mdInlineCode(formatExpr(e));
    }
    case 'if': {
      const cond = wrapNestedExpr(e.cond, sub(e.cond), 2);
      const thenText = wrapNestedExpr(e.thenExpr, sub(e.thenExpr));
      const elseUnwrapped = unwrapParen(e.elseExpr);
      const elseCall = asSimpleCall(elseUnwrapped);
      const elseText =
        elseCall !== undefined && !elseCall.isBuiltin
          ? `delegates to ${sub(elseUnwrapped)}`
          : elseUnwrapped.kind === 'with'
            ? `(${sub(elseUnwrapped)})`
            : sub(elseUnwrapped);
      return `${thenText} when ${cond}; otherwise ${elseText}`;
    }
    case 'match': {
      const fitMatch = detectFitDecimalMatch(e);
      if (fitMatch !== undefined) {
        return verbalizeFitDecimalMatch(fitMatch, effCtx, depth, verbalizeExpr);
      }
      return verbalizeMatchInline(e.arms, subAtom(e.scrutinee), effCtx, depth);
    }
    case 'let':
      return `with ${formatIdent(e.name.name, effCtx)} set to ${subAtom(e.value)}, ${sub(e.body)}`;
    case 'with': {
      const updates = e.fields.map(f => `${formatIdent(f.name.name, effCtx)} set to ${subAtom(f.value)}`);
      return `${wrapNestedExpr(e.target, sub(e.target), 13)} with ${updates.join(', ')}`;
    }
    case 'record_lit': {
      const typeName = e.typeRef !== undefined ? `${formatIdent(formatTypeRef(e.typeRef), effCtx, effCtx.audience === 'user')} ` : '';
      const fields = e.fields.map(f => `${formatIdent(f.name.name, effCtx)}: ${subAtom(f.value)}`);
      return `${typeName}{${fields.join(', ')}}`;
    }
    case 'named_variant_lit': {
      const vName = formatIdent(formatQualifiedName(e.name), effCtx, effCtx.audience === 'user');
      const fields = e.fields.map(f => `${formatIdent(f.name.name, effCtx)}: ${subAtom(f.value)}`);
      return fields.length === 0 ? vName : `${vName} (${fields.join(', ')})`;
    }
    case 'set_lit':
      return e.elements.length === 0 ? '{}' : `{${e.elements.map(subAtom).join(', ')}}`;
    case 'list_lit':
      return e.elements.length === 0 ? '[]' : `[${e.elements.map(subAtom).join(', ')}]`;
    case 'tuple_lit':
      return `(${e.elements.map(subAtom).join(', ')})`;
    case 'list_comp': {
      const wh = e.where !== undefined ? ` where ${sub(e.where)}` : '';
      return `each ${sub(e.expr)} for ${formatIdent(e.item.name, effCtx)} in ${subAtom(e.iter)}${wh}`;
    }
    case 'set_comp': {
      const wh = e.where !== undefined ? ` where ${sub(e.where)}` : '';
      return `each distinct ${sub(e.expr)} for ${formatIdent(e.item.name, effCtx)} in ${subAtom(e.iter)}${wh}`;
    }
    case 'map_of':
      return e.entries.length === 0
        ? 'empty map'
        : `{${e.entries.map(en => `${subAtom(en.key)} → ${subAtom(en.value)}`).join(', ')}}`;
    default:
      return mdInlineCode(formatExpr(e));
  }
}

/** Verbalizes a scalar refinement or record invariant `where` constraint cleanly. */
export function verbalizeConstraint(
  expr: Expr,
  ctx: EnglishContext,
  selfKind: SelfKind = 'scalar',
): string {
  const effCtx: EnglishContext = ctx.selfKind === selfKind ? ctx : { ...ctx, selfKind };
  if (selfKind === 'scalar') {
    const pat = detectSelfConstraint(expr);
    if (pat !== undefined) {
      if (pat.kind === 'between') {
        return ensurePeriod(`Must be between ${verbalizeExpr(pat.lo, effCtx)} and ${verbalizeExpr(pat.hi, effCtx)}`);
      }
      const phrase =
        pat.op === '>=' ? 'at least' : pat.op === '>' ? 'greater than' : pat.op === '<=' ? 'at most' : 'less than';
      return ensurePeriod(`Must be ${phrase} ${verbalizeExpr(pat.bound, effCtx)}`);
    }
    return ensurePeriod(`Must satisfy ${verbalizeExpr(expr, effCtx)}`);
  }
  return ensurePeriod(capitalizeSentence(verbalizeExpr(expr, effCtx)));
}

function renderRuleIdiomBody(idiom: RuleIdiomKind, inner: Expr, ctx: EnglishContext): string {
  switch (idiom) {
    case 'idiom_clamp_bounds': {
      const clamp = detectClampPattern(inner)!;
      return ensurePeriod(
        `Clamps ${verbalizeExpr(clamp.target, ctx)} between ${verbalizeExpr(clamp.lo, ctx)} and ${verbalizeExpr(clamp.hi, ctx)}`,
      );
    }
    case 'idiom_guard_delegate': {
      const e = inner as Extract<Expr, { kind: 'if' }>;
      const clauses: string[] = [];
      let cur: Expr = e;
      while (unwrapParen(cur).kind === 'if') {
        const br = unwrapParen(cur) as Extract<Expr, { kind: 'if' }>;
        clauses.push(`returns ${verbalizeExpr(br.thenExpr, ctx)} when ${verbalizeExpr(br.cond, ctx)}`);
        cur = br.elseExpr;
      }
      const tail = verbalizeExpr(cur, ctx);
      return ensurePeriod(capitalizeSentence(`${clauses.join('; ')}; otherwise delegates to ${tail}`));
    }
    case 'idiom_filter_map':
    case 'idiom_fold_count_or_sum':
      return ensurePeriod(capitalizeSentence(verbalizeExpr(inner, ctx)));
    case 'idiom_match_cases': {
      const m = inner as Extract<Expr, { kind: 'match' }>;
      const fitMatch = detectFitDecimalMatch(m);
      if (fitMatch !== undefined) {
        return ensurePeriod(capitalizeSentence(verbalizeFitDecimalMatch(fitMatch, ctx, 0, verbalizeExpr)));
      }
      const scrut = verbalizeExpr(m.scrutinee, ctx);
      const rows = m.arms.map(a => [escapeMdTableCell(verbalizePattern(a.pattern, ctx)), escapeMdTableCell(verbalizeExpr(a.expr, ctx))]);
      return `Matches ${scrut}:\n\n${mdTable(['Case', 'Result'], rows)}`;
    }
    case 'idiom_general_expr': {
      const text = verbalizeExpr(inner, ctx);
      const startsWithVerb = /^(appends|collects|keeps|maps|counts|sums|folds|concatenates|returns|clamps)\b/i.test(text);
      return ensurePeriod(capitalizeSentence(startsWithVerb ? text : `Returns ${text}`));
    }
  }
}

/** Verbalizes a rule body expression using idiom-level Markdown output (tables for `match`, crisp sentences otherwise). */
export function verbalizeRuleBody(expr: Expr, ctx: EnglishContext): string {
  const inner = unwrapParen(expr);
  return renderRuleIdiomBody(detectRuleIdiom(inner, ctx), inner, ctx);
}

export { exprPrecedence };
