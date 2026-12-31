/**
 * Pure Core declaration- and scenario-level English verbalizers for Canon specs:
 * rules, operations (action/query/check/effect), laws/predicates, grids, and examples.
 *
 * Pure module: zero `node:*`, `bun:*`, `typescript`, or `../../targets/` imports.
 */

import type {
  ActionDecl,
  AssumeDecl,
  CheckDecl,
  EffectDecl,
  EffectStmt,
  ExampleDecl,
  ExampleRunStmt,
  Expr,
  GivenStmt,
  GridDecl,
  InvariantDecl,
  LawDecl,
  PreEffectStmt,
  QuantItem,
  QueryDecl,
  RuleDecl,
  StepBind,
} from '../ast.ts';
import { formatExpr } from '../formatter/expr.ts';
import { formatQuantItem } from '../formatter/laws.ts';
import { formatPattern, formatQualifiedName, formatTypeRef } from '../formatter/patterns.ts';
import { countRefOccurrences, wrapNestedExpr } from './english-builtins.ts';
import {
  asSimpleCall,
  formatBoolCell,
  formatIdent,
  humanizeIdent,
  unwrapParen,
  verbalizeExpr,
  verbalizePattern,
  verbalizeRuleBody,
  type EnglishContext,
} from './english-expr.ts';
import { joinBlocks, mdInlineCode, mdTable } from './types.ts';

function sentenceCase(text: string): string {
  const t = text.trim();
  if (t.length === 0 || t.startsWith('`')) return t;
  return t.charAt(0).toUpperCase() + t.slice(1);
}

function period(text: string): string {
  const t = text.trim();
  if (t.length === 0 || /[.!?]$/.test(t)) return t;
  return `${t}.`;
}

function renderBecause(because: { readonly value: string } | undefined): string | undefined {
  const text = because?.value.trim() ?? '';
  return text.length > 0 ? text : undefined;
}

/** Compiles a `rule` declaration (expression body or priority `cases`) into readable English. */
export function compileRuleToEnglish(decl: RuleDecl, ctx: EnglishContext): string {
  const depthNote =
    decl.isRec === true
      ? `Recursive rule bounded to depth \`${decl.maxDepthRef?.name ?? decl.maxDepth?.raw ?? '?'}\`.`
      : undefined;
  const blocks: (string | undefined)[] = [renderBecause(decl.because), depthNote];
  if (decl.body.kind === 'expr') {
    blocks.push(verbalizeRuleBody(decl.body.expr, ctx));
    return joinBlocks(blocks);
  }
  const lines: string[] = [];
  for (const s of decl.body.skips) {
    const why = s.because.value.trim();
    lines.push(`- **Skips** when ${verbalizeExpr(s.condition, ctx)}${why.length > 0 ? ` — ${why}` : ''}.`);
  }
  for (const w of decl.body.whens) {
    const out = w.outcome.kind === 'hole' ? '*(unspecified)*' : verbalizeExpr(w.outcome.expr, ctx);
    lines.push(`- When ${verbalizeExpr(w.condition, ctx)}, returns ${out}.`);
  }
  if (decl.body.otherwise !== undefined) {
    const out = decl.body.otherwise.kind === 'hole' ? '*(unspecified)*' : verbalizeExpr(decl.body.otherwise.expr, ctx);
    lines.push(`- Otherwise, returns ${out}.`);
  }
  blocks.push(lines.join('\n'));
  return joinBlocks(blocks);
}

function verbalizeEffectTarget(target: Extract<EffectStmt, { kind: 'assign' }>['target'], ctx: EnglishContext): string {
  const root = target.root === 'state' ? (target.area ? `${target.area.name}.${target.field.name}` : `state.${target.field.name}`) : `${target.root.name}.${target.field.name}`;
  return formatIdent(root, ctx);
}

function verbalizeAssignStmt(stmt: Extract<EffectStmt, { kind: 'assign' }>, ctx: EnglishContext): string {
  const lhs = verbalizeEffectTarget(stmt.target, ctx);
  const rhs = unwrapParen(stmt.value);
  const lhsRaw = stmt.target.root === 'state' ? `state.${stmt.target.field.name}` : `${stmt.target.root.name}.${stmt.target.field.name}`;

  if (rhs.kind === 'binary' && (rhs.op === '+' || rhs.op === '-')) {
    const lRaw = formatExpr(unwrapParen(rhs.left));
    if (lRaw === lhsRaw) {
      const verb = rhs.op === '+' ? 'Increments' : 'Decrements';
      const rightText = wrapNestedExpr(rhs.right, verbalizeExpr(rhs.right, ctx), 11);
      return `${verb} ${lhs} by ${rightText}.`;
    }
  }
  if ((rhs.kind === 'set_lit' || rhs.kind === 'list_lit') && rhs.elements.length === 0) {
    return `Clears ${lhs}.`;
  }
  if (rhs.kind === 'map_of' && rhs.entries.length === 0) {
    return `Clears ${lhs}.`;
  }
  return `Sets ${lhs} to ${verbalizeExpr(rhs, ctx)}.`;
}

function verbalizeEffects(stmts: readonly EffectStmt[], ctx: EnglishContext, indent = ''): string[] {
  const lines: string[] = [];
  for (const st of stmts) {
    switch (st.kind) {
      case 'assign':
        lines.push(`${indent}- ${verbalizeAssignStmt(st, ctx)}`);
        break;
      case 'destroy':
        lines.push(`${indent}- Removes ${formatIdent(st.target.name, ctx)}.`);
        break;
      case 'effect_call': {
        const args = st.args.map(a => verbalizeExpr(a, ctx)).join(', ');
        lines.push(`${indent}- Runs ${formatIdent(formatQualifiedName(st.target), ctx)}${args.length > 0 ? `(${args})` : ''}.`);
        break;
      }
      case 'if':
        lines.push(`${indent}- If ${verbalizeExpr(st.condition, ctx)}:`);
        lines.push(...verbalizeEffects(st.thenEffects, ctx, `${indent}  `));
        if (st.elseEffects !== undefined && st.elseEffects.length > 0) {
          lines.push(`${indent}- Otherwise:`);
          lines.push(...verbalizeEffects(st.elseEffects, ctx, `${indent}  `));
        }
        break;
      case 'for_each': {
        const wh = st.where !== undefined ? ` where ${verbalizeExpr(st.where, ctx)}` : '';
        lines.push(`${indent}- For each ${formatIdent(st.item.name, ctx)} in ${formatIdent(formatTypeRef(st.entityRef), ctx)}${wh}:`);
        lines.push(...verbalizeEffects(st.effects, ctx, `${indent}  `));
        break;
      }
      case 'for_each_in':
        lines.push(`${indent}- For each ${formatIdent(st.item.name, ctx)} in ${verbalizeExpr(st.iter, ctx)}:`);
        lines.push(...verbalizeEffects(st.effects, ctx, `${indent}  `));
        break;
      case 'ghost_block':
        if (ctx.audience === 'dev') {
          lines.push(`${indent}- *(ghost state)*:`);
          lines.push(...verbalizeEffects(st.effects, ctx, `${indent}  `));
        }
        break;
      case 'hole':
        lines.push(`${indent}- *(unspecified effect)*`);
        break;
    }
  }
  return lines;
}

function verbalizePreEffects(stmts: readonly PreEffectStmt[], ctx: EnglishContext): string[] {
  const lines: string[] = [];
  for (const st of stmts) {
    if (st.kind === 'refuse') {
      lines.push(`- Refuses with ${verbalizeExpr(st.clause.errorExpr, ctx)} when ${verbalizeExpr(st.clause.condition, ctx)}.`);
    } else if (st.kind === 'check_call') {
      const args = st.args.map(a => wrapNestedExpr(a, verbalizeExpr(a, ctx))).join(', ');
      lines.push(`- Enforces ${formatIdent(formatQualifiedName(st.target), ctx)}${args.length > 0 ? `(${args})` : ''}.`);
    } else {
      const val = st.stmt.value;
      const name = formatIdent(st.stmt.name.name, ctx);
      if (val.kind === 'CreateExpr') {
        const fields = val.fields
          .map(f => `${formatIdent(f.name.name, ctx)}: ${wrapNestedExpr(f.value, verbalizeExpr(f.value, ctx))}`)
          .join(', ');
        const wh = val.when !== undefined ? ` when ${verbalizeExpr(val.when, ctx)}` : '';
        lines.push(
          `- Creates ${name} as ${formatIdent(formatTypeRef(val.entityRef), ctx, ctx.audience === 'user')}${fields.length > 0 ? ` (${fields})` : ''}${wh}.`,
        );
      } else if (val.kind === 'CreateEachExpr') {
        lines.push(
          `- Creates one ${formatIdent(formatTypeRef(val.entityRef), ctx, ctx.audience === 'user')} per ${formatIdent(val.item.name, ctx)} in ${verbalizeExpr(val.iter, ctx)}.`,
        );
      } else if (val.kind === 'ChooseExpr') {
        const dom = val.domain.kind === 'in' ? verbalizeExpr(val.domain.expr, ctx) : formatIdent(formatExpr({ kind: 'unit', span: val.span }), ctx);
        const wh = val.where !== undefined ? ` where ${verbalizeExpr(val.where, ctx)}` : '';
        lines.push(`- Chooses ${name} from ${dom}${wh}.`);
      } else {
        lines.push(`- Lets ${name} be ${verbalizeExpr(val, ctx)}.`);
      }
    }
  }
  return lines;
}

/** Compiles an `action`, `query`, `check`, or `effect` declaration into readable English sections. */
export function compileOperationToEnglish(
  decl: ActionDecl | QueryDecl | CheckDecl | EffectDecl,
  ctx: EnglishContext,
): string {
  const blocks: (string | undefined)[] = [renderBecause(decl.because)];

  if ('requires' in decl && decl.requires.length > 0) {
    blocks.push(`**Preconditions:**\n${decl.requires.map(r => `- ${period(sentenceCase(verbalizeExpr(r, ctx)))}`).join('\n')}`);
  }
  if ('preEffects' in decl && decl.preEffects.length > 0) {
    const lines = verbalizePreEffects(decl.preEffects, ctx);
    const hasSetup = decl.preEffects.some(st => st.kind === 'let');
    const heading = hasSetup ? '**Guards and setup:**' : '**Checks and refusals:**';
    if (lines.length > 0) blocks.push(`${heading}\n${lines.join('\n')}`);
  }
  if ('effects' in decl && decl.effects.length > 0) {
    const lines = verbalizeEffects(decl.effects, ctx);
    if (lines.length > 0) blocks.push(`**Effects:**\n${lines.join('\n')}`);
  }
  if ('returnExpr' in decl && decl.returnExpr !== undefined) {
    const call = asSimpleCall(decl.returnExpr);
    if (call !== undefined && call.name === 'next' && call.args.length === 1) {
      const innerText = verbalizeExpr(call.args[0]!, ctx);
      const cleaned = ctx.audience === 'user' ? innerText.replace(/^current\s+/i, '') : innerText;
      blocks.push(`**Returns:** the updated ${cleaned}.`);
    } else {
      blocks.push(`**Returns:** ${verbalizeExpr(decl.returnExpr, ctx)}.`);
    }
  }
  return joinBlocks(blocks);
}

function verbalizeQuantifier(q: QuantItem, ctx: EnglishContext): string {
  if (q.kind === 'vars') {
    const names = q.names.map(n => formatIdent(n.name, ctx)).join(', ');
    if (q.domain.kind === 'state') return `${names} in any valid state`;
    if (q.domain.kind === 'permutation') return `${names} in any permutation of ${verbalizeExpr(q.domain.expr, ctx)}`;
    return ctx.audience === 'dev' ? mdInlineCode(formatQuantItem(q)) : `${names}`;
  }
  const act = q.action !== undefined ? formatIdent(q.action.name, ctx) : 'any action';
  const params =
    q.stepParams !== undefined && q.stepParams.length > 0
      ? `(${q.stepParams.map(sp => formatIdent(sp.name.name, ctx)).join(', ')})`
      : '';
  const res = q.resultVar !== undefined ? ` producing ${formatIdent(q.resultVar.name, ctx)}` : '';
  return `step ${act}${params}${res}`;
}

function verbalizeAssertionBody(body: Expr, ctx: EnglishContext): string {
  const inner = unwrapParen(body);
  if (inner.kind === 'binary' && inner.op === 'implies') {
    return `whenever ${verbalizeExpr(inner.left, ctx)}, ${verbalizeExpr(inner.right, ctx)}`;
  }
  return verbalizeExpr(inner, ctx);
}

function collectTopLevelConjuncts(expr: Expr): Expr[] {
  const inner = unwrapParen(expr);
  if (inner.kind === 'labeled') return collectTopLevelConjuncts(inner.expr);
  if (inner.kind === 'binary' && inner.op === 'and') {
    return [...collectTopLevelConjuncts(inner.left), ...collectTopLevelConjuncts(inner.right)];
  }
  return [inner];
}

/** Compiles a `law` declaration into natural quantified English. */
export function compileLawToEnglish(decl: LawDecl, ctx: EnglishContext): string {
  const blocks: (string | undefined)[] = [renderBecause(decl.because)];
  const qs = decl.quantifiers.map(q => verbalizeQuantifier(q, ctx)).join(', ');
  const guard = decl.where !== undefined ? ` where ${verbalizeExpr(decl.where, ctx)}` : '';
  const conjuncts = collectTopLevelConjuncts(decl.body);
  if (conjuncts.length >= 2) {
    const header = qs.length > 0 ? `For every ${qs}${guard}:` : 'All of the following hold:';
    const bullets = conjuncts.map(c => `- ${period(sentenceCase(verbalizeAssertionBody(c, ctx)))}`);
    blocks.push(`${header}\n${bullets.join('\n')}`);
    return joinBlocks(blocks);
  }
  const body = verbalizeAssertionBody(decl.body, ctx);
  const statement = qs.length > 0 ? `For every ${qs}${guard}: ${body}.` : `${sentenceCase(body)}.`;
  blocks.push(period(statement));
  return joinBlocks(blocks);
}

/** Compiles an `assume` or `invariant` predicate into natural English. */
export function compilePredicateToEnglish(decl: AssumeDecl | InvariantDecl, ctx: EnglishContext): string {
  const blocks: (string | undefined)[] = [renderBecause(decl.because)];
  const inner = unwrapParen(decl.expr);
  if (inner.kind === 'quantified') {
    blocks.push(period(sentenceCase(verbalizeExpr(inner, ctx))));
  } else if (inner.kind === 'binary' && inner.op === 'implies') {
    blocks.push(period(sentenceCase(verbalizeAssertionBody(inner, ctx))));
  } else {
    const label = decl.kind === 'InvariantDecl' ? 'Always holds that' : 'Assumes that';
    blocks.push(period(`${label} ${verbalizeExpr(inner, ctx)}`));
  }
  return joinBlocks(blocks);
}

/** Compiles a decision `grid` into an aligned Markdown table (`Yes`/`No`/`Any` in `user` mode). */
export function compileGridToHumanTable(decl: GridDecl, ctx: EnglishContext): string {
  const blocks: (string | undefined)[] = [renderBecause(decl.because)];
  if (decl.skips.length > 0) {
    const skipLines = decl.skips.map(s => {
      const why = s.because.value.trim();
      return `- ${verbalizeExpr(s.condition, ctx)}${why.length > 0 ? ` — ${why}` : ''}`;
    });
    blocks.push(`**Excluded inputs:**\n${skipLines.join('\n')}`);
  }
  const headers = [
    ...decl.headerParams.map(p => (ctx.audience === 'user' ? humanizeIdent(p.name) : mdInlineCode(p.name))),
    ctx.audience === 'user' ? `→ ${humanizeIdent(decl.outcomeLabel.name)}` : `→ ${mdInlineCode(decl.outcomeLabel.name)}`,
  ];
  const rows = decl.rows.map(row => {
    const cells = row.patterns.map(pat => {
      if (pat.kind === 'wildcard') return formatBoolCell('_', ctx);
      if (pat.kind === 'bool') return formatBoolCell(pat.value ? 'true' : 'false', ctx);
      if (ctx.audience === 'dev') return mdInlineCode(formatPattern(pat));
      return verbalizePattern(pat, ctx);
    });
    const out = row.outcome.kind === 'hole' ? '*(unspecified)*' : verbalizeExpr(row.outcome.expr, ctx);
    return [...cells, out];
  });
  blocks.push(mdTable(headers, rows));
  return joinBlocks(blocks);
}

function isSimpleSubstitutable(expr: Expr): boolean {
  const e = unwrapParen(expr);
  if (e.kind === 'int' || e.kind === 'decimal' || e.kind === 'string' || e.kind === 'bool' || e.kind === 'none') {
    return true;
  }
  if (e.kind === 'named_variant_lit' || e.kind === 'record_lit') return true;
  const call = asSimpleCall(e);
  return call !== undefined && (call.name === 'decimal_from_int' || call.name === 'interval_of' || call.name === 'duration_of' || call.name === 'some');
}

function countUsesAfter(stmts: readonly ExampleRunStmt[], startIndex: number, name: string): number {
  let uses = 0;
  for (let j = startIndex + 1; j < stmts.length; j++) {
    const later = stmts[j]!;
    if (later.kind === 'expect') uses += countRefOccurrences(later.expr, name);
    else if (later.kind === 'let') uses += countRefOccurrences(later.value, name);
    else if (later.kind === 'step') {
      for (const a of later.args) uses += countRefOccurrences(a, name);
    }
  }
  return uses;
}

function buildSingleUseSubstitutions(stmts: readonly ExampleRunStmt[]): { subs: Map<string, Expr>; inlinedNames: Set<string> } {
  const subs = new Map<string, Expr>();
  const inlinedNames = new Set<string>();
  for (let i = 0; i < stmts.length; i++) {
    const st = stmts[i]!;
    if (st.kind !== 'let' || st.bind !== undefined || !isSimpleSubstitutable(st.value)) continue;
    const name = st.name.name;
    if (countUsesAfter(stmts, i, name) === 1) {
      subs.set(name, st.value);
      inlinedNames.add(name);
    }
  }
  return { subs, inlinedNames };
}

function verbalizeGiven(g: GivenStmt, ctx: EnglishContext): string {
  switch (g.kind) {
    case 'typed': {
      const fields = g.fields?.map(f => `${formatIdent(f.name.name, ctx)}: ${verbalizeExpr(f.value, ctx)}`).join(', ') ?? '';
      return `${formatIdent(g.name.name, ctx)} is a ${formatIdent(formatTypeRef(g.typeRef), ctx, ctx.audience === 'user')}${fields.length > 0 ? ` (${fields})` : ''}`;
    }
    case 'assigned':
      return `${formatIdent(g.name.name, ctx)} is ${g.value.kind === 'CreateExpr' ? formatIdent(formatTypeRef(g.value.entityRef), ctx, ctx.audience === 'user') : verbalizeExpr(g.value, ctx)}`;
    case 'state':
      return `${formatIdent(g.area ? `${g.area.name}.${g.field.name}` : `state.${g.field.name}`, ctx)} starts at ${verbalizeExpr(g.value, ctx)}`;
    case 'given_fn': {
      const args = g.args.map(a => verbalizeExpr(a, ctx)).join(', ');
      return `${formatIdent(formatQualifiedName(g.target), ctx)}(${args}) returns ${verbalizeExpr(g.value, ctx)}`;
    }
  }
}

function verbalizeStepBind(
  bind: StepBind | undefined,
  ctx: EnglishContext,
  isUnusedOkBinder = false,
): string {
  if (bind === undefined) return '';
  if (bind.kind === 'ok') {
    if (isUnusedOkBinder) return ' → succeeds';
    return ` → succeeds with ${verbalizeStepBindInner(bind.inner, ctx)}`;
  }
  if (bind.kind === 'err') return ` → refuses with ${verbalizeStepBindInner(bind.inner, ctx)}`;
  if (bind.kind === 'some') return ` → returns ${verbalizeStepBindInner(bind.inner, ctx)}`;
  if (bind.kind === 'none') return ' → returns none';
  return ` → returns ${formatIdent(bind.name.name, ctx)}`;
}

function verbalizeStepBindInner(bind: StepBind, ctx: EnglishContext): string {
  if (bind.kind === 'plain') return formatIdent(bind.name.name, ctx);
  if (bind.kind === 'none') return 'none';
  if (bind.kind === 'ok') return `ok(${verbalizeStepBindInner(bind.inner, ctx)})`;
  if (bind.kind === 'err') return `err(${verbalizeStepBindInner(bind.inner, ctx)})`;
  return verbalizeStepBindInner(bind.inner, ctx);
}

interface GroupedExpect {
  readonly callee: string;
  readonly callText: string;
  readonly expectedText: string;
}

function asEqualityExpect(st: ExampleRunStmt, ctx: EnglishContext): GroupedExpect | undefined {
  if (st.kind !== 'expect') return undefined;
  const e = unwrapParen(st.expr);
  if (e.kind !== 'binary' || e.op !== '==') return undefined;
  const call = asSimpleCall(e.left);
  if (call === undefined) return undefined;
  const args = call.args.map(a => verbalizeExpr(a, ctx)).join(', ');
  return {
    callee: call.name,
    callText: `${formatIdent(call.name, ctx)}(${args})`,
    expectedText: verbalizeExpr(e.right, ctx),
  };
}

/** Compiles an `example` scenario into readable Given / When / Outcomes prose and grouped tables. */
export function compileExampleToEnglish(decl: ExampleDecl, ctx: EnglishContext): string {
  const { subs, inlinedNames } = buildSingleUseSubstitutions(decl.stmts);
  const evalCtx: EnglishContext = subs.size > 0 ? { ...ctx, substitutions: subs } : ctx;

  const givenLines = decl.givens.map(g => `- ${verbalizeGiven(g, evalCtx)}`);
  const stepLines: string[] = [];

  let i = 0;
  while (i < decl.stmts.length) {
    const st = decl.stmts[i]!;
    if (st.kind === 'let') {
      if (inlinedNames.has(st.name.name)) {
        i++;
        continue;
      }
      if (st.bind !== undefined) {
        stepLines.push(`- **When** ${verbalizeExpr(st.value, evalCtx)}${verbalizeStepBind(st.bind, evalCtx)}.`);
      } else {
        givenLines.push(`- ${formatIdent(st.name.name, evalCtx)} is ${verbalizeExpr(st.value, evalCtx)}`);
      }
      i++;
      continue;
    }
    if (st.kind === 'step') {
      const args = st.args.map(a => wrapNestedExpr(a, verbalizeExpr(a, evalCtx))).join(', ');
      const isUnusedOk =
        st.bind?.kind === 'ok' &&
        st.bind.inner.kind === 'plain' &&
        countUsesAfter(decl.stmts, i, st.bind.inner.name.name) === 0;
      stepLines.push(`- **When** calling ${formatIdent(st.action.name, evalCtx)}(${args})${verbalizeStepBind(st.bind, evalCtx, isUnusedOk)}.`);
      i++;
      continue;
    }
    const first = asEqualityExpect(st, evalCtx);
    if (first !== undefined) {
      const group: GroupedExpect[] = [first];
      let j = i + 1;
      while (j < decl.stmts.length) {
        const next = asEqualityExpect(decl.stmts[j]!, evalCtx);
        if (next === undefined || next.callee !== first.callee) break;
        group.push(next);
        j++;
      }
      if (group.length >= 2) {
        const table = mdTable(['Call', 'Expected'], group.map(g => [g.callText, g.expectedText]));
        stepLines.push(`**Outcomes for ${formatIdent(first.callee, evalCtx)}:**\n\n${table}`);
        i = j;
        continue;
      }
    }
    stepLines.push(`- **Expect** ${verbalizeExpr(st.expr, evalCtx)}.`);
    i++;
  }

  const blocks: (string | undefined)[] = [renderBecause(decl.because)];
  if (givenLines.length > 0) blocks.push(`**Given:**\n${givenLines.join('\n')}`);
  if (stepLines.length > 0) blocks.push(stepLines.join('\n\n'));
  return joinBlocks(blocks);
}
