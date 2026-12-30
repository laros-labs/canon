/**
 * Multi-line Canon expression and statement pretty-printer for readable Markdown docs.
 * Reuses `src/core/formatter/` primitives for exact Canon syntax.
 *
 * Pure module (zero `node:` / `bun:` / `typescript` / `targets/` imports).
 */

import type {
  EffectStmt,
  ExampleDecl,
  Expr,
  LawDecl,
  StepBind,
} from '../ast.ts';
import { formatExpr, formatTypeExpr } from '../formatter/expr.ts';
import { escapeString } from '../formatter/comments.ts';
import { formatPattern, formatQualifiedName, formatTypeRef } from '../formatter/patterns.ts';
import { formatQuantItem } from '../formatter/laws.ts';
import { mdCodeBlock, mdInlineCode, type MdPolicy } from './types.ts';

export const DEFAULT_MAX_COL = 84;
export const DEFAULT_INLINE_EXPR_CAP = 72;

function flattenBinary(expr: Expr, op: 'and' | 'or'): Expr[] {
  const inner = expr.kind === 'paren' ? expr.inner : expr;
  if (inner.kind === 'binary' && inner.op === op) {
    return [...flattenBinary(inner.left, op), ...flattenBinary(inner.right, op)];
  }
  return [expr];
}

function wrapIfNeeded(child: Expr, parentOp: 'and' | 'or' | 'implies', indent: string, maxCol: number): string {
  const text = prettyExpr(child, indent, maxCol);
  const needsParen =
    child.kind === 'binary' &&
    ((parentOp === 'and' && (child.op === 'or' || child.op === 'implies')) ||
      (parentOp === 'or' && child.op === 'implies'));
  if (!needsParen) return text;
  if (!text.includes('\n')) return `(${text})`;
  return `(\n${indent}  ${prettyExpr(child, `${indent}  `, maxCol)}\n${indent})`;
}

function formatIfChain(expr: Extract<Expr, { kind: 'if' }>, indent: string, maxCol: number): string {
  const branches: { cond: Expr; thenExpr: Expr }[] = [];
  let cur: Expr = expr;
  while (cur.kind === 'if') {
    branches.push({ cond: cur.cond, thenExpr: cur.thenExpr });
    cur = cur.elseExpr;
  }
  const lines: string[] = [];
  for (let i = 0; i < branches.length; i++) {
    const br = branches[i]!;
    const kw = i === 0 ? 'if' : 'else if';
    const condFlat = formatExpr(br.cond);
    const thenFlat = formatExpr(br.thenExpr);
    const oneLine = `${indent}${kw} ${condFlat} then ${thenFlat}`;
    if (br.thenExpr.kind !== 'match' && br.thenExpr.kind !== 'let' && br.thenExpr.kind !== 'if' && oneLine.length <= maxCol) {
      lines.push(i === 0 ? `${kw} ${condFlat} then ${thenFlat}` : `${indent}${kw} ${condFlat} then ${thenFlat}`);
    } else {
      const condText = condFlat.length + indent.length + kw.length + 6 <= maxCol ? condFlat : prettyExpr(br.cond, `${indent}  `, maxCol);
      const thenText = prettyExpr(br.thenExpr, `${indent}  `, maxCol);
      const prefix = i === 0 ? `${kw} ${condText} then` : `${indent}${kw} ${condText} then`;
      lines.push(`${prefix}\n${indent}  ${thenText}`);
    }
  }
  const elseFlat = formatExpr(cur);
  if (cur.kind !== 'match' && cur.kind !== 'let' && indent.length + 5 + elseFlat.length <= maxCol) {
    lines.push(`${indent}else ${elseFlat}`);
  } else {
    lines.push(`${indent}else\n${indent}  ${prettyExpr(cur, `${indent}  `, maxCol)}`);
  }
  return lines.join('\n');
}

function formatArgsOrFields(
  open: string,
  close: string,
  items: readonly string[],
  indent: string,
  maxCol: number,
  trailingComma: boolean,
): string {
  const flat = `${open}${items.join(', ')}${close}`;
  if (items.length < 2 || indent.length + flat.length <= maxCol) return flat;
  const inner = `${indent}  `;
  const lines = items.map((it, idx) => `${inner}${it}${trailingComma || idx < items.length - 1 ? ',' : ''}`);
  return `${open.trimEnd()}\n${lines.join('\n')}\n${indent}${close.trimStart()}`;
}

/**
 * Pretty-prints a Canon expression across multiple indented lines whenever it branches
 * (`match`, `let`, long `if`/`else if`) or exceeds `maxCol`.
 */
export function prettyExpr(expr: Expr, indent = '', maxCol = DEFAULT_MAX_COL): string {
  const flat = formatExpr(expr);
  if (expr.kind !== 'match' && expr.kind !== 'let' && indent.length + flat.length <= maxCol) {
    return flat;
  }

  switch (expr.kind) {
    case 'match': {
      const prio = expr.byPriority ? ' by priority' : '';
      const header = `match${prio} ${formatExpr(expr.scrutinee)} {`;
      const armIndent = `${indent}  `;
      const arms = expr.arms.map(arm => {
        const pat = formatPattern(arm.pattern);
        const bodyFlat = formatExpr(arm.expr);
        const single = `${armIndent}| ${pat} => ${bodyFlat}`;
        if (arm.expr.kind !== 'match' && arm.expr.kind !== 'let' && single.length <= maxCol) {
          return single;
        }
        const bodyPretty = prettyExpr(arm.expr, `${armIndent}  `, maxCol);
        if (!bodyPretty.includes('\n') && armIndent.length + pat.length + 6 + bodyPretty.length <= maxCol) {
          return `${armIndent}| ${pat} => ${bodyPretty}`;
        }
        return `${armIndent}| ${pat} =>\n${armIndent}  ${bodyPretty}`;
      });
      return `${header}\n${arms.join('\n')}\n${indent}}`;
    }
    case 'let': {
      const t = expr.type !== undefined ? `: ${formatTypeExpr(expr.type)}` : '';
      const valPretty = prettyExpr(expr.value, `${indent}  `, maxCol);
      const valSingle = `let ${expr.name.name}${t} = ${valPretty};`;
      const head =
        valPretty.includes('\n') || indent.length + valSingle.length > maxCol
          ? `let ${expr.name.name}${t} =\n${indent}  ${valPretty};`
          : valSingle;
      return `${head}\n${indent}${prettyExpr(expr.body, indent, maxCol)}`;
    }
    case 'if':
      return formatIfChain(expr, indent, maxCol);
    case 'binary': {
      if (expr.op === 'implies') {
        const left = wrapIfNeeded(expr.left, 'implies', indent, maxCol);
        const right = prettyExpr(expr.right, `${indent}  `, maxCol);
        return `${left}\n${indent}  implies ${right}`;
      }
      if (expr.op === 'and' || expr.op === 'or') {
        const terms = flattenBinary(expr, expr.op);
        if (terms.length > 1) {
          const rendered = terms.map(term => wrapIfNeeded(term, expr.op as 'and' | 'or', `${indent}  `, maxCol));
          const [first, ...rest] = rendered;
          return [first!, ...rest.map(r => `${indent}  ${expr.op} ${r}`)].join('\n');
        }
      }
      return `${prettyExpr(expr.left, indent, maxCol)} ${expr.op} ${prettyExpr(expr.right, `${indent}  `, maxCol)}`;
    }
    case 'paren': {
      const inner = prettyExpr(expr.inner, `${indent}  `, maxCol);
      if (!inner.includes('\n') && indent.length + inner.length + 2 <= maxCol) {
        return `(${inner})`;
      }
      return `(\n${indent}  ${inner}\n${indent})`;
    }
    case 'record_lit': {
      const ta = expr.typeArgs !== undefined && expr.typeArgs.length > 0 ? `<${expr.typeArgs.map(t => formatTypeExpr(t)).join(', ')}>` : '';
      const prefix = expr.typeRef !== undefined ? `${formatTypeRef(expr.typeRef)}${ta} ` : '';
      const items = expr.fields.map(f => `${f.name.name}: ${prettyExpr(f.value, `${indent}  `, maxCol)}`);
      return formatArgsOrFields(`${prefix}{ `, ' }', items, indent, maxCol, true);
    }
    case 'named_variant_lit': {
      const items = expr.fields.map(f => `${f.name.name}: ${prettyExpr(f.value, `${indent}  `, maxCol)}`);
      return formatArgsOrFields(`${formatQualifiedName(expr.name)} { `, ' }', items, indent, maxCol, true);
    }
    case 'with': {
      const target = prettyExpr(expr.target, indent, maxCol);
      const items = expr.fields.map(f => `${f.name.name}: ${prettyExpr(f.value, `${indent}  `, maxCol)}`);
      return formatArgsOrFields(`${target} with { `, ' }', items, indent, maxCol, true);
    }
    case 'call': {
      const callee = prettyExpr(expr.callee, indent, maxCol);
      const items = expr.args.map(a => prettyExpr(a, `${indent}  `, maxCol));
      return formatArgsOrFields(`${callee}(`, ')', items, indent, maxCol, false);
    }
    case 'builtin': {
      const items = expr.args.map(a => prettyExpr(a, `${indent}  `, maxCol));
      return formatArgsOrFields(`${expr.name}(`, ')', items, indent, maxCol, false);
    }
    case 'list_lit': {
      const items = expr.elements.map(e => prettyExpr(e, `${indent}  `, maxCol));
      return formatArgsOrFields('[', ']', items, indent, maxCol, false);
    }
    case 'set_lit': {
      const items = expr.elements.map(e => prettyExpr(e, `${indent}  `, maxCol));
      return formatArgsOrFields('{', '}', items, indent, maxCol, false);
    }
    case 'tuple_lit': {
      const items = expr.elements.map(e => prettyExpr(e, `${indent}  `, maxCol));
      return formatArgsOrFields('(', ')', items, indent, maxCol, false);
    }
    case 'quantified': {
      const iter = formatExpr(expr.iter);
      const body = prettyExpr(expr.body, `${indent}  `, maxCol);
      return `${expr.quantifier}(${expr.item.name} in ${iter}:\n${indent}  ${body}\n${indent})`;
    }
    case 'lambda': {
      const ps = expr.params.map(p => (p.type !== undefined ? `${p.name.name}: ${formatTypeExpr(p.type)}` : p.name.name)).join(', ');
      const body = prettyExpr(expr.body, `${indent}  `, maxCol);
      return !body.includes('\n') && indent.length + ps.length + body.length + 7 <= maxCol
        ? `fn(${ps}) => ${body}`
        : `fn(${ps}) =>\n${indent}  ${body}`;
    }
    case 'labeled':
      return `@${expr.label.name}: ${prettyExpr(expr.expr, indent, maxCol)}`;
    case 'unary':
      return expr.op === 'not' ? `not ${prettyExpr(expr.operand, `${indent}  `, maxCol)}` : `-${prettyExpr(expr.operand, indent, maxCol)}`;
    default:
      return flat;
  }
}

/** Renders an expression inline or as a fenced `canon` block according to `policy.classifyExprStyle`. */
export function renderExprByPolicy(expr: Expr, inlinePrefix: string, policy: MdPolicy): string {
  const flat = formatExpr(expr);
  const pretty = prettyExpr(expr);
  const cap = policy.inlineExprCap ?? DEFAULT_INLINE_EXPR_CAP;
  const isBranching = expr.kind === 'match' || expr.kind === 'let' || expr.kind === 'if';
  const style = policy.classifyExprStyle(pretty.includes('\n'), flat.length > cap, isBranching);
  if (style === 'md_expr_inline') {
    return `${inlinePrefix}${mdInlineCode(flat)}.`;
  }
  return mdCodeBlock(pretty);
}

/** Formats a list of `EffectStmt`s in readable multi-line Canon syntax. */
export function formatEffectStmtsCanon(stmts: readonly EffectStmt[], indent = ''): string[] {
  const lines: string[] = [];
  for (const eff of stmts) {
    switch (eff.kind) {
      case 'assign': {
        const root =
          eff.target.root === 'state'
            ? eff.target.area !== undefined
              ? `${eff.target.area.name}::state`
              : 'state'
            : eff.target.root.name;
        lines.push(`${indent}${root}.${eff.target.field.name} := ${prettyExpr(eff.value, `${indent}  `)}`);
        break;
      }
      case 'destroy':
        lines.push(`${indent}destroy ${eff.target.name}`);
        break;
      case 'effect_call': {
        const args = eff.args.map(a => prettyExpr(a, `${indent}  `));
        lines.push(`${indent}effect ${formatArgsOrFields(`${formatQualifiedName(eff.target)}(`, ')', args, indent, DEFAULT_MAX_COL, false)}`);
        break;
      }
      case 'if':
        lines.push(`${indent}if ${prettyExpr(eff.condition, `${indent}  `)} {`);
        lines.push(...formatEffectStmtsCanon(eff.thenEffects, `${indent}  `));
        if (eff.elseEffects !== undefined && eff.elseEffects.length > 0) {
          lines.push(`${indent}} else {`);
          lines.push(...formatEffectStmtsCanon(eff.elseEffects, `${indent}  `));
        }
        lines.push(`${indent}}`);
        break;
      case 'for_each': {
        const wh = eff.where !== undefined ? ` where ${prettyExpr(eff.where, `${indent}  `)}` : '';
        lines.push(`${indent}for each ${eff.item.name} in ${formatTypeRef(eff.entityRef)}${wh} {`);
        lines.push(...formatEffectStmtsCanon(eff.effects, `${indent}  `));
        lines.push(`${indent}}`);
        break;
      }
      case 'for_each_in':
        lines.push(`${indent}for each ${eff.item.name} in ${prettyExpr(eff.iter, `${indent}  `)} {`);
        lines.push(...formatEffectStmtsCanon(eff.effects, `${indent}  `));
        lines.push(`${indent}}`);
        break;
      case 'ghost_block':
        lines.push(`${indent}ghost {`);
        lines.push(...formatEffectStmtsCanon(eff.effects, `${indent}  `));
        lines.push(`${indent}}`);
        break;
      case 'hole':
        lines.push(`${indent}${eff.question !== undefined ? `?(${escapeString(eff.question.value)})` : '?'}`);
        break;
    }
  }
  return lines;
}

/** Formats a `LawDecl` body as multi-line Canon syntax. */
export function formatLawBodyCanon(decl: LawDecl): string {
  if (decl.quantifiers.length === 0) return prettyExpr(decl.body, '');
  const quants = decl.quantifiers.map(q => formatQuantItem(q)).join(', ');
  const whereFlat = decl.where !== undefined ? ` where ${formatExpr(decl.where)}` : '';
  const head = `for any ${quants}${whereFlat}:`;
  if (head.length <= DEFAULT_MAX_COL || decl.where === undefined) {
    return `${head}\n  ${prettyExpr(decl.body, '  ')}`;
  }
  return `for any ${quants}\n  where ${prettyExpr(decl.where, '  ')}:\n  ${prettyExpr(decl.body, '  ')}`;
}

function formatStepBindCanon(b: StepBind): string {
  if (b.kind === 'plain') return b.name.name;
  if (b.kind === 'none') return 'none';
  return `${b.kind}(${formatStepBindCanon(b.inner)})`;
}

/** Formats an `ExampleDecl` body with `given`, `let`, `step` bindings, and wrapped `expect` lines. */
export function formatExampleBodyCanon(decl: ExampleDecl): string {
  const lines: string[] = [];
  for (const g of decl.givens) {
    if (g.kind === 'typed') {
      const f = g.fields !== undefined ? ` { ${g.fields.map(fi => `${fi.name.name}: ${prettyExpr(fi.value, '  ')}`).join(', ')} }` : '';
      lines.push(`given ${g.name.name}: ${formatTypeRef(g.typeRef)}${f}`);
    } else if (g.kind === 'assigned') {
      const v =
        g.value.kind === 'CreateExpr'
          ? `create ${formatTypeRef(g.value.entityRef)} { ${g.value.fields.map(fi => `${fi.name.name}: ${prettyExpr(fi.value, '  ')}`).join(', ')} }`
          : prettyExpr(g.value, '  ');
      lines.push(`given ${g.name.name} = ${v}`);
    } else if (g.kind === 'state') {
      lines.push(`given ${g.area !== undefined ? `${g.area.name}::` : ''}state.${g.field.name} = ${prettyExpr(g.value, '  ')}`);
    } else {
      const args = g.args.map(a => formatExpr(a)).join(', ');
      lines.push(`given fn ${formatQualifiedName(g.target)}(${args}) = ${prettyExpr(g.value, '  ')}`);
    }
  }
  for (const st of decl.stmts) {
    if (st.kind === 'let') {
      const lhs = st.bind !== undefined ? formatStepBindCanon(st.bind) : `${st.name.name}${st.type !== undefined ? `: ${formatTypeExpr(st.type)}` : ''}`;
      lines.push(`let ${lhs} = ${prettyExpr(st.value, '  ')}`);
    } else if (st.kind === 'step') {
      const bind = st.bind !== undefined ? `${formatStepBindCanon(st.bind)} = ` : '';
      const args = st.args.map(a => prettyExpr(a, '  '));
      lines.push(`step ${bind}${formatArgsOrFields(`${st.action.name}(`, ')', args, '', DEFAULT_MAX_COL, false)}`);
    } else {
      lines.push(`expect ${prettyExpr(st.expr, '  ')}`);
    }
  }
  return lines.join('\n');
}
