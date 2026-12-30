import type { BinaryOp, Expr, FieldInit, Outcome, Param, TypeExpr } from '../ast.ts';
import { CommentCursor, appendComments, escapeString, suffixTrailing } from './comments.ts';
import { formatPattern, formatQualifiedName, formatTypeRef } from './patterns.ts';

export function formatFieldInitsInline(fields: readonly FieldInit[], indent = '', cc?: CommentCursor): string {
  return fields.map(f => `${f.name.name}: ${formatExpr(f.value, indent, cc)}`).join(', ');
}

export function formatTypeExpr(te: TypeExpr, indent = '', cc?: CommentCursor): string {
  const opt = te.optional ? '?' : '';
  if (te.kind === 'tuple') {
    return `(${te.elems.map(e => formatTypeExpr(e, indent, cc)).join(', ')})${opt}`;
  }
  if (te.kind === 'inline_record') {
    const fs = te.fields.map(f => `${f.name.name}: ${formatTypeExpr(f.type, indent, cc)}`).join(', ');
    return `{ ${fs} }${opt}`;
  }
  if (te.kind === 'inline_subset') {
    const members = te.members.map(m => m.name).join(', ');
    return `${formatTypeRef(te.enumRef)} in { ${members} }`;
  }
  let s = formatTypeRef(te.ref);
  if (te.typeArgs.length > 0) {
    s += `<${te.typeArgs.map(a => formatTypeExpr(a, indent, cc)).join(', ')}>`;
  }
  if (te.bounds !== undefined) {
    s += `(${formatFieldInitsInline(te.bounds, indent, cc)})`;
  } else if (te.decimalParams !== undefined) {
    s += `(${te.decimalParams.map(a => formatExpr(a, indent, cc)).join(', ')})`;
  }
  return `${s}${opt}`;
}

export function formatParams(params: readonly Param[]): string {
  return params.map(p => `${p.name.name}: ${formatTypeExpr(p.type)}`).join(', ');
}

export function formatOutcome(out: Outcome, indent = '', cc?: CommentCursor): string {
  if (out.kind === 'hole') {
    return out.question !== undefined ? `?(${escapeString(out.question.value)})` : '?';
  }
  return formatExpr(out.expr, indent, cc);
}

function precedenceOf(expr: Expr): number {
  switch (expr.kind) {
    case 'let':
    case 'if':
    case 'match':
    case 'quantified':
    case 'lambda':
      return 1;
    case 'binary':
      return binaryPrecedence(expr.op);
    case 'labeled':
      return 5;
    case 'unary':
      return expr.op === 'not' ? 6 : 12;
    case 'field':
    case 'tuple_proj':
    case 'call':
    case 'with':
      return 13;
    default:
      return 14;
  }
}

function binaryPrecedence(op: BinaryOp): number {
  switch (op) {
    case 'implies':
      return 2;
    case 'or':
      return 3;
    case 'and':
      return 4;
    case '==':
    case '!=':
    case '<':
    case '<=':
    case '>':
    case '>=':
    case 'in':
    case 'not in':
      return 7;
    case 'union':
    case 'inter':
    case 'diff':
      return 8;
    case '..':
      return 9;
    case '+':
    case '-':
      return 10;
    case '*':
    case 'div':
    case 'mod':
      return 11;
  }
}

function containsUnparenStructBrace(expr: Expr): boolean {
  switch (expr.kind) {
    case 'record_lit':
      return expr.typeRef !== undefined;
    case 'named_variant_lit':
      return true;
    case 'with':
      return true;
    case 'field':
    case 'tuple_proj':
      return containsUnparenStructBrace(expr.target);
    case 'call':
      return containsUnparenStructBrace(expr.callee);
    case 'unary':
      return containsUnparenStructBrace(expr.operand);
    case 'labeled':
      return containsUnparenStructBrace(expr.expr);
    case 'binary':
      return containsUnparenStructBrace(expr.left) || containsUnparenStructBrace(expr.right);
    default:
      return false;
  }
}

export function formatHeaderExpr(expr: Expr, indent = '', cc?: CommentCursor): string {
  const s = formatExpr(expr, indent, cc);
  if (expr.kind !== 'paren' && containsUnparenStructBrace(expr)) {
    return `(${s})`;
  }
  return s;
}

function formatChild(child: Expr, minPrec: number, indent = '', cc?: CommentCursor): string {
  const s = formatExpr(child, indent, cc);
  if (child.kind !== 'paren' && precedenceOf(child) < minPrec) {
    return `(${s})`;
  }
  return s;
}

export function formatExpr(expr: Expr, indent = '', cc?: CommentCursor): string {
  switch (expr.kind) {
    case 'int':
      return expr.raw;
    case 'decimal':
      return expr.raw;
    case 'string':
      return escapeString(expr.value);
    case 'bool':
      return expr.value ? 'true' : 'false';
    case 'unit':
      return 'unit';
    case 'none':
      return 'none';
    case 'hole':
      return expr.question !== undefined ? `?(${escapeString(expr.question.value)})` : '?';
    case 'self':
      return 'self';
    case 'unchanged_all':
      return 'unchanged_all';
    case 'state_field':
      return expr.area !== undefined ? `${expr.area.name}::state.${expr.field.name}` : `state.${expr.field.name}`;
    case 'ref':
      return formatQualifiedName(expr.name);
    case 'builtin':
      return `${expr.name}(${expr.args.map(a => formatExpr(a, indent, cc)).join(', ')})`;
    case 'map_of': {
      if (expr.comp !== undefined) {
        const w = expr.comp.where !== undefined ? ` where ${formatExpr(expr.comp.where, indent, cc)}` : '';
        return `map_of([${formatExpr(expr.comp.key, indent, cc)} -> ${formatExpr(expr.comp.value, indent, cc)} for ${expr.comp.item.name} in ${formatExpr(expr.comp.iter, indent, cc)}${w}])`;
      }
      const entries = expr.entries.map(e => `${formatExpr(e.key, indent, cc)} -> ${formatExpr(e.value, indent, cc)}`).join(', ');
      return `map_of([${entries}])`;
    }
    case 'named_variant_lit': {
      const prefix = `${formatQualifiedName(expr.name)} `;
      if (expr.fields.length === 0) return `${prefix}{}`;
      return `${prefix}{ ${formatFieldInitsInline(expr.fields, indent, cc)} }`;
    }
    case 'record_lit': {
      const ta =
        expr.typeArgs !== undefined && expr.typeArgs.length > 0
          ? `<${expr.typeArgs.map(a => formatTypeExpr(a, indent, cc)).join(', ')}>`
          : '';
      const prefix = expr.typeRef !== undefined ? `${formatTypeRef(expr.typeRef)}${ta} ` : '';
      if (expr.fields.length === 0) return `${prefix}{}`;
      return `${prefix}{ ${formatFieldInitsInline(expr.fields, indent, cc)} }`;
    }
    case 'set_lit':
      return expr.elements.length === 0 ? '{}' : `{${expr.elements.map(e => formatExpr(e, indent, cc)).join(', ')}}`;
    case 'list_lit':
      return `[${expr.elements.map(e => formatExpr(e, indent, cc)).join(', ')}]`;
    case 'tuple_lit':
      return `(${expr.elements.map(e => formatExpr(e, indent, cc)).join(', ')})`;
    case 'set_comp': {
      const w = expr.where !== undefined ? ` where ${formatExpr(expr.where, indent, cc)}` : '';
      return `{${formatExpr(expr.expr, indent, cc)} for ${expr.item.name} in ${formatExpr(expr.iter, indent, cc)}${w}}`;
    }
    case 'list_comp': {
      const w = expr.where !== undefined ? ` where ${formatExpr(expr.where, indent, cc)}` : '';
      return `[${formatExpr(expr.expr, indent, cc)} for ${expr.item.name} in ${formatExpr(expr.iter, indent, cc)}${w}]`;
    }
    case 'closure': {
      const kw = expr.inclusive ? 'closure_inclusive' : 'closure';
      return `${kw}(${expr.item.name} in ${formatExpr(expr.roots, indent, cc)}: ${formatExpr(expr.step, indent, cc)})`;
    }
    case 'terminal':
      return `terminal(${expr.item.name} in ${formatExpr(expr.start, indent, cc)}: ${formatExpr(expr.step, indent, cc)})`;
    case 'join_over':
      return `join_over(${expr.item.name} in ${formatExpr(expr.iter, indent, cc)}: ${formatExpr(expr.body, indent, cc)})`;
    case 'paren':
      return `(${formatExpr(expr.inner, indent, cc)})`;
    case 'field':
      return `${formatChild(expr.target, 13, indent, cc)}.${expr.field.name}`;
    case 'tuple_proj':
      return `${formatChild(expr.target, 13, indent, cc)}.${expr.rawIndex}`;
    case 'call':
      return `${formatChild(expr.callee, 13, indent, cc)}(${expr.args.map(a => formatExpr(a, indent, cc)).join(', ')})`;
    case 'with':
      return `${formatChild(expr.target, 13, indent, cc)} with { ${formatFieldInitsInline(expr.fields, indent, cc)} }`;
    case 'unary': {
      if (expr.op === 'not') {
        return `not ${formatChild(expr.operand, 6, indent, cc)}`;
      }
      const inner = formatChild(expr.operand, 12, indent, cc);
      // Never collapse unary minus of unary minus (`- -x`) into `--x` line comment.
      return inner.startsWith('-') ? `- ${inner}` : `-${inner}`;
    }
    case 'labeled':
      return `@${expr.label.name}: ${formatChild(expr.expr, 6, indent, cc)}`;
    case 'binary': {
      const p = binaryPrecedence(expr.op);
      if (expr.op === 'implies') {
        return `${formatChild(expr.left, p + 1, indent, cc)} implies ${formatChild(expr.right, p, indent, cc)}`;
      }
      if (expr.op === '..') {
        const isOpenEnded =
          expr.right.kind === 'int' &&
          expr.right.raw === String(Number.MAX_SAFE_INTEGER) &&
          expr.right.span.start.offset === expr.right.span.end.offset;
        return isOpenEnded
          ? `${formatChild(expr.left, p + 1, indent, cc)}..`
          : `${formatChild(expr.left, p + 1, indent, cc)}..${formatChild(expr.right, p + 1, indent, cc)}`;
      }
      if (
        expr.op === '==' ||
        expr.op === '!=' ||
        expr.op === '<' ||
        expr.op === '<=' ||
        expr.op === '>' ||
        expr.op === '>=' ||
        expr.op === 'in' ||
        expr.op === 'not in'
      ) {
        return `${formatChild(expr.left, p + 1, indent, cc)} ${expr.op} ${formatChild(expr.right, p + 1, indent, cc)}`;
      }
      return `${formatChild(expr.left, p, indent, cc)} ${expr.op} ${formatChild(expr.right, p + 1, indent, cc)}`;
    }
    case 'quantified':
      return `${expr.quantifier}(${expr.item.name} in ${formatExpr(expr.iter, indent, cc)}: ${formatExpr(expr.body, indent, cc)})`;
    case 'if':
      return `if ${formatExpr(expr.cond, indent, cc)} then ${formatExpr(expr.thenExpr, indent, cc)} else ${formatExpr(expr.elseExpr, indent, cc)}`;
    case 'let': {
      const bindings: {
        readonly name: string;
        readonly type?: TypeExpr;
        readonly value: Expr;
        readonly span: Expr['span'];
      }[] = [];
      let cur: Expr = expr;
      while (cur.kind === 'let') {
        bindings.push({
          name: cur.name.name,
          ...(cur.type !== undefined ? { type: cur.type } : {}),
          value: cur.value,
          span: cur.span,
        });
        cur = cur.body;
      }
      const tail = cur;
      const formattedBindings = bindings.map((b, idx) => {
        const leading = idx > 0 ? (cc?.takeLeading(b.span.start.offset) ?? []) : [];
        const valLeading = cc?.takeLeading(b.value.span.start.offset) ?? [];
        const t = b.type !== undefined ? `: ${formatTypeExpr(b.type, indent, cc)}` : '';
        const val = formatExpr(b.value, indent, cc);
        const nextStartLine = idx + 1 < bindings.length ? bindings[idx + 1]!.span.start.line : tail.span.start.line;
        const trailing = nextStartLine > b.value.span.end.line ? (cc?.takeSameLineTrailing(b.value.span.end.line) ?? []) : [];
        return { text: `let ${b.name}${t} = ${val};`, leading, valLeading, trailing, hasNewline: val.includes('\n'), name: b.name, t, val };
      });
      const tailLeading = cc?.takeLeading(tail.span.start.offset) ?? [];
      const tailText = formatExpr(tail, indent, cc);
      const anyComment =
        tailLeading.length > 0 ||
        formattedBindings.some(b => b.leading.length > 0 || b.valLeading.length > 0 || b.trailing.length > 0);
      const singleLine = `${formattedBindings.map(b => b.text).join(' ')} ${tailText}`;
      const tailFirstLine = tailText.split('\n', 1)[0] ?? '';
      const singleHeaderLen = indent.length + formattedBindings.map(b => b.text).join(' ').length + 1 + tailFirstLine.length;
      const tailIsInlineMatch =
        bindings.length === 1 && tail.kind === 'match' && !formattedBindings[0]!.hasNewline && !anyComment && singleHeaderLen <= 100;
      const shouldBreak =
        bindings.length >= 2 ||
        anyComment ||
        formattedBindings.some(b => b.hasNewline) ||
        (tailText.includes('\n') && !tailIsInlineMatch) ||
        (!tailText.includes('\n') && indent.length + singleLine.length > 100);
      if (!shouldBreak) {
        return singleLine;
      }
      const lines: string[] = [];
      for (let i = 0; i < formattedBindings.length; i++) {
        const b = formattedBindings[i]!;
        if (i > 0) appendComments(lines, b.leading, indent);
        const prefix = i === 0 ? '' : indent;
        if (b.valLeading.length > 0) {
          lines.push(`${prefix}let ${b.name}${b.t} =`);
          appendComments(lines, b.valLeading, `${indent}  `);
          lines.push(suffixTrailing(`${indent}  ${b.val};`, b.trailing));
        } else {
          lines.push(suffixTrailing(`${prefix}${b.text}`, b.trailing));
        }
      }
      appendComments(lines, tailLeading, indent);
      lines.push(`${indent}${tailText}`);
      return lines.join('\n');
    }
    case 'match': {
      const prio = expr.byPriority ? 'by priority ' : '';
      const lines: string[] = [
        suffixTrailing(
          `match ${prio}${formatHeaderExpr(expr.scrutinee, indent, cc)} {`,
          cc?.takeSameLineTrailing(expr.scrutinee.span.end.line) ?? [],
        ),
      ];
      for (const arm of expr.arms) {
        appendComments(lines, cc?.takeLeading(arm.span.start.offset) ?? [], `${indent}  `);
        const armLine = `${indent}  | ${formatPattern(arm.pattern)} => ${formatExpr(arm.expr, `${indent}  `, cc)}`;
        lines.push(suffixTrailing(armLine, cc?.takeSameLineTrailing(arm.span.end.line) ?? []));
      }
      appendComments(lines, cc?.takeLeading(expr.span.end.offset) ?? [], `${indent}  `);
      lines.push(`${indent}}`);
      return lines.join('\n');
    }
    case 'lambda': {
      const ps = expr.params
        .map(p => (p.type !== undefined ? `${p.name.name}: ${formatTypeExpr(p.type, indent, cc)}` : p.name.name))
        .join(', ');
      return `fn(${ps}) => ${formatExpr(expr.body, indent, cc)}`;
    }
  }
}
