import type {
  ActionDecl,
  AreaClause,
  AreaHeader,
  AssumeDecl,
  AtomDecl,
  BinaryOp,
  CodecOpts,
  CreateExpr,
  Decl,
  EffectStmt,
  EntityDecl,
  EnumDecl,
  ExampleDecl,
  ExampleRunStmt,
  Expr,
  FieldDecl,
  FieldInit,
  GivenStmt,
  GridDecl,
  InvariantDecl,
  LatticeDecl,
  LawDecl,
  Outcome,
  Param,
  Pattern,
  PatternAtom,
  QualifiedName,
  QuantItem,
  RecordDecl,
  RuleDecl,
  SinglePattern,
  SkipClause,
  SpecFile,
  StateDecl,
  StepBind,
  StringNode,
  SweepDecl,
  TypeDecl,
  TypeExpr,
  TypeRef,
  UseDecl,
} from './ast.ts';
import type { Comment } from './lexer.ts';
import { compareCodePoints } from './tokens.ts';

function escapeString(value: string): string {
  let out = '"';
  for (const ch of value) {
    if (ch === '"') out += '\\"';
    else if (ch === '\\') out += '\\\\';
    else if (ch === '\n') out += '\\n';
    else if (ch === '\r') out += '\\r';
    else if (ch === '\t') out += '\\t';
    else {
      const cp = ch.codePointAt(0)!;
      if (cp < 0x20) {
        out += `\\u{${cp.toString(16)}}`;
      } else {
        out += ch;
      }
    }
  }
  out += '"';
  return out;
}

class CommentCursor {
  private readonly comments: readonly Comment[];
  private idx = 0;

  constructor(comments: readonly Comment[]) {
    this.comments = comments;
  }

  takeLeading(beforeOffset: number): readonly Comment[] {
    const out: Comment[] = [];
    while (this.idx < this.comments.length) {
      const c = this.comments[this.idx]!;
      if (c.span.start.offset < beforeOffset) {
        out.push(c);
        this.idx += 1;
      } else {
        break;
      }
    }
    return out;
  }

  takeSameLineTrailing(line: number): readonly Comment[] {
    const out: Comment[] = [];
    while (this.idx < this.comments.length) {
      const c = this.comments[this.idx]!;
      if (c.span.start.line === line) {
        out.push(c);
        this.idx += 1;
      } else {
        break;
      }
    }
    return out;
  }

  takeRemaining(): readonly Comment[] {
    const out = this.comments.slice(this.idx);
    this.idx = this.comments.length;
    return out;
  }
}

function appendComments(lines: string[], comments: readonly Comment[], indent: string): void {
  for (const c of comments) {
    lines.push(`${indent}${c.text}`);
  }
}

function suffixTrailing(lineText: string, trailing: readonly Comment[]): string {
  if (trailing.length === 0) return lineText;
  return `${lineText} ${trailing.map((c) => c.text).join(' ')}`;
}

function formatTypeRef(ref: TypeRef): string {
  return ref.area !== undefined ? `${ref.area.name}::${ref.name.name}` : ref.name.name;
}

function formatQualifiedName(qn: QualifiedName): string {
  return qn.segments.map((s) => s.name).join('::');
}

function formatFieldInitsInline(
  fields: readonly FieldInit[],
  indent = '',
  cc?: CommentCursor,
): string {
  return fields.map((f) => `${f.name.name}: ${formatExpr(f.value, indent, cc)}`).join(', ');
}

function formatTypeExpr(te: TypeExpr, indent = '', cc?: CommentCursor): string {
  const opt = te.optional ? '?' : '';
  if (te.kind === 'inline_record') {
    const fs = te.fields
      .map((f) => `${f.name.name}: ${formatTypeExpr(f.type, indent, cc)}`)
      .join(', ');
    return `{ ${fs} }${opt}`;
  }
  if (te.kind === 'inline_subset') {
    const members = te.members.map((m) => m.name).join(', ');
    return `${formatTypeRef(te.enumRef)} in { ${members} }`;
  }
  let s = formatTypeRef(te.ref);
  if (te.typeArgs.length > 0) {
    s += `<${te.typeArgs.map((a) => formatTypeExpr(a, indent, cc)).join(', ')}>`;
  }
  if (te.bounds !== undefined) {
    s += `(${formatFieldInitsInline(te.bounds, indent, cc)})`;
  }
  return `${s}${opt}`;
}

function formatParams(params: readonly Param[]): string {
  return params.map((p) => `${p.name.name}: ${formatTypeExpr(p.type)}`).join(', ');
}

function formatPatternAtom(atom: PatternAtom): string {
  switch (atom.kind) {
    case 'bool':
      return atom.value ? 'true' : 'false';
    case 'none':
      return 'none';
    case 'binder':
      return atom.subset !== undefined
        ? `let ${atom.name.name} in ${formatTypeRef(atom.subset)}`
        : `let ${atom.name.name}`;
    case 'some':
      return `some(${formatPattern(atom.inner)})`;
    case 'ok':
      return `ok(${formatPattern(atom.inner)})`;
    case 'err':
      return `err(${formatPattern(atom.inner)})`;
    case 'set':
      return atom.items.length === 0
        ? '{}'
        : `{${atom.items.map((i) => i.name).join(', ')}}`;
    case 'record': {
      const fs = atom.fields
        .map((f) => `${f.name.name}: ${formatSinglePattern(f.pattern)}`)
        .join(', ');
      return fs.length === 0
        ? `${formatTypeRef(atom.typeRef)} {}`
        : `${formatTypeRef(atom.typeRef)} { ${fs} }`;
    }
    case 'variant': {
      const base = formatQualifiedName(atom.name);
      return atom.args.length === 0
        ? base
        : `${base}(${atom.args.map(formatSinglePattern).join(', ')})`;
    }
  }
}

function formatSinglePattern(pat: SinglePattern): string {
  switch (pat.kind) {
    case 'wildcard':
      return '_';
    case 'in_subset':
      return `in ${formatTypeRef(pat.subset)}`;
    case 'paren':
      return `(${formatPattern(pat.inner)})`;
    default:
      return formatPatternAtom(pat);
  }
}

function formatPattern(pat: Pattern): string {
  if (pat.kind === 'any_of') {
    return pat.items.map(formatSinglePattern).join(', ');
  }
  return formatSinglePattern(pat);
}

function formatOutcome(out: Outcome, indent = '', cc?: CommentCursor): string {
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
      return 1;
    case 'binary':
      return binaryPrecedence(expr.op);
    case 'labeled':
      return 5;
    case 'unary':
      return expr.op === 'not' ? 6 : 12;
    case 'field':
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
    case 'with':
      return true;
    case 'field':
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

function formatHeaderExpr(expr: Expr, indent = '', cc?: CommentCursor): string {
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
    case 'string':
      return escapeString(expr.value);
    case 'bool':
      return expr.value ? 'true' : 'false';
    case 'unit':
      return 'unit';
    case 'none':
      return 'none';
    case 'self':
      return 'self';
    case 'unchanged_all':
      return 'unchanged_all';
    case 'state_field':
      return `state.${expr.field.name}`;
    case 'ref':
      return formatQualifiedName(expr.name);
    case 'builtin':
      return `${expr.name}(${expr.args.map((a) => formatExpr(a, indent, cc)).join(', ')})`;
    case 'map_of': {
      const entries = expr.entries
        .map((e) => `${formatExpr(e.key, indent, cc)} -> ${formatExpr(e.value, indent, cc)}`)
        .join(', ');
      return `map_of([${entries}])`;
    }
    case 'record_lit': {
      const prefix = expr.typeRef !== undefined ? `${formatTypeRef(expr.typeRef)} ` : '';
      if (expr.fields.length === 0) return `${prefix}{}`;
      return `${prefix}{ ${formatFieldInitsInline(expr.fields, indent, cc)} }`;
    }
    case 'set_lit':
      return expr.elements.length === 0
        ? '{}'
        : `{${expr.elements.map((e) => formatExpr(e, indent, cc)).join(', ')}}`;
    case 'list_lit':
      return `[${expr.elements.map((e) => formatExpr(e, indent, cc)).join(', ')}]`;
    case 'list_comp': {
      const w = expr.where !== undefined ? ` where ${formatExpr(expr.where, indent, cc)}` : '';
      return `[${formatExpr(expr.expr, indent, cc)} for ${expr.item.name} in ${formatExpr(expr.iter, indent, cc)}${w}]`;
    }
    case 'paren':
      return `(${formatExpr(expr.inner, indent, cc)})`;
    case 'field':
      return `${formatChild(expr.target, 13, indent, cc)}.${expr.field.name}`;
    case 'call':
      return `${formatChild(expr.callee, 13, indent, cc)}(${expr.args.map((a) => formatExpr(a, indent, cc)).join(', ')})`;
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
        return `${formatChild(expr.left, p + 1, indent, cc)}..${formatChild(expr.right, p + 1, indent, cc)}`;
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
      const t = expr.type !== undefined ? `: ${formatTypeExpr(expr.type, indent, cc)}` : '';
      return `let ${expr.name.name}${t} = ${formatExpr(expr.value, indent, cc)}; ${formatExpr(expr.body, indent, cc)}`;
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
  }
}

function formatCodecOpts(opts: CodecOpts, indent: string, cc?: CommentCursor): string {
  const lines: string[] = ['with {'];
  for (const f of opts.fields) {
    appendComments(lines, cc?.takeLeading(f.span.start.offset) ?? [], `${indent}  `);
    lines.push(
      suffixTrailing(
        `${indent}  ${f.name.name}: ${formatExpr(f.value, `${indent}  `, cc)},`,
        cc?.takeSameLineTrailing(f.span.end.line) ?? [],
      ),
    );
  }
  appendComments(lines, cc?.takeLeading(opts.span.end.offset) ?? [], `${indent}  `);
  lines.push(`${indent}}`);
  return lines.join('\n');
}

function formatAreaClause(clause: AreaClause, cc: CommentCursor): string {
  switch (clause.kind) {
    case 'owns_code':
      return `  owns code ${clause.paths.map((p) => escapeString(p.value)).join(', ')}`;
    case 'owns_enum':
      return `  owns enum ${clause.enums.map((e) => e.name).join(', ')}`;
    case 'guarded':
      return `  guarded ${clause.paths.map((p) => escapeString(p.value)).join(', ')}`;
    case 'imports_only': {
      const sorted = [...clause.areas].map((a) => a.name).sort(compareCodePoints);
      return `  imports only ${sorted.join(', ')}`;
    }
    case 'imports_code': {
      const sorted = [...clause.areas].map((a) => a.name).sort(compareCodePoints);
      return `  imports code ${sorted.join(', ')}`;
    }
    case 'binds_schema': {
      const opts = clause.codecOpts !== undefined ? ` ${formatCodecOpts(clause.codecOpts, '  ', cc)}` : '';
      return `  binds schema ${formatTypeRef(clause.target)} = ${escapeString(clause.endpoint.module.value)}::${clause.endpoint.exportName.name}${opts}`;
    }
    case 'binds_fn': {
      const sig =
        clause.sig !== undefined
          ? `(${formatParams(clause.sig.params)}) -> ${formatTypeExpr(clause.sig.returnType)}`
          : '';
      const opts = clause.codecOpts !== undefined ? ` ${formatCodecOpts(clause.codecOpts, '  ', cc)}` : '';
      return `  binds fn ${clause.name.name}${sig} = ${escapeString(clause.endpoint.module.value)}::${clause.endpoint.exportName.name}${opts}`;
    }
    case 'binds_adapter':
      return `  binds adapter ${clause.name.name} = ${escapeString(clause.endpoint.module.value)}::${clause.endpoint.exportName.name}`;
  }
}

function formatAreaHeader(area: AreaHeader, cc: CommentCursor): string {
  const lines: string[] = [];
  const headLine = suffixTrailing(`area ${area.name.name}`, cc.takeSameLineTrailing(area.name.span.end.line));
  lines.push(headLine);
  for (const c of area.clauses) {
    appendComments(lines, cc.takeLeading(c.span.start.offset), '  ');
    const cText = formatAreaClause(c, cc);
    const cLines = cText.split('\n');
    cLines[cLines.length - 1] = suffixTrailing(
      cLines[cLines.length - 1]!,
      cc.takeSameLineTrailing(c.span.end.line),
    );
    lines.push(...cLines);
  }
  return lines.join('\n');
}

function formatUseDecl(u: UseDecl): string {
  if (u.braced || u.symbols.length !== 1) {
    const sorted = [...u.symbols].map((s) => s.name).sort(compareCodePoints);
    return `use ${u.area.name}::{ ${sorted.join(', ')} }`;
  }
  return `use ${u.area.name}::${u.symbols[0]!.name}`;
}

function formatLatticeDecl(d: LatticeDecl): string {
  return `lattice ${d.name.name} = ${d.rungs.map((r) => r.name).join(' < ')}`;
}

function formatEnumDecl(d: EnumDecl, cc: CommentCursor): string {
  const lines: string[] = [
    suffixTrailing(
      `enum ${d.name.name} = ${d.variants.map((v) => v.name).join(' | ')}`,
      cc.takeSameLineTrailing(d.variants[d.variants.length - 1]!.span.end.line),
    ),
  ];
  for (const sub of d.subDecls) {
    appendComments(lines, cc.takeLeading(sub.span.start.offset), '  ');
    if (sub.kind === 'subset') {
      lines.push(
        suffixTrailing(
          `  subset ${sub.name.name} = ${sub.members.map((m) => m.name).join(' | ')}`,
          cc.takeSameLineTrailing(sub.span.end.line),
        ),
      );
    } else {
      lines.push(`  partition ${sub.name.name} {`);
      for (const arm of sub.arms) {
        appendComments(lines, cc.takeLeading(arm.span.start.offset), '    ');
        lines.push(
          suffixTrailing(
            `    ${arm.name.name} = ${arm.members.map((m) => m.name).join(' | ')},`,
            cc.takeSameLineTrailing(arm.span.end.line),
          ),
        );
      }
      appendComments(lines, cc.takeLeading(sub.span.end.offset), '    ');
      lines.push(suffixTrailing('  }', cc.takeSameLineTrailing(sub.span.end.line)));
    }
  }
  return lines.join('\n');
}

function formatFieldDeclLine(f: FieldDecl, indent: string): string {
  return `${indent}${f.name.name}: ${formatTypeExpr(f.type, indent)}`;
}

function formatRecordDecl(d: RecordDecl, cc: CommentCursor): string {
  if (d.fields.length === 0) return `record ${d.name.name} {}`;
  const lines: string[] = [`record ${d.name.name} {`];
  for (const f of d.fields) {
    appendComments(lines, cc.takeLeading(f.span.start.offset), '  ');
    lines.push(suffixTrailing(formatFieldDeclLine(f, '  '), cc.takeSameLineTrailing(f.span.end.line)));
  }
  appendComments(lines, cc.takeLeading(d.span.end.offset), '  ');
  lines.push('}');
  return lines.join('\n');
}

function formatTypeDecl(d: TypeDecl): string {
  if (d.def.kind === 'union') {
    const vs = d.def.variants.map((v) =>
      v.payload.length === 0
        ? v.name.name
        : `${v.name.name}(${v.payload.map((p) => formatTypeExpr(p)).join(', ')})`,
    );
    return `type ${d.name.name} = ${vs.join(' | ')}`;
  }
  const w = d.def.where !== undefined ? ` where ${formatExpr(d.def.where)}` : '';
  return `type ${d.name.name} = ${formatTypeExpr(d.def.base)}${w}`;
}

function formatAtomDecl(d: AtomDecl, cc: CommentCursor): string {
  const b = d.bound !== undefined ? ` bound ${d.bound.raw}` : '';
  if (!d.hasBraces && d.fields.length === 0) {
    return `atom ${d.name.name}${b}`;
  }
  if (d.fields.length === 0) {
    return `atom ${d.name.name}${b} {}`;
  }
  const lines = [`atom ${d.name.name}${b} {`];
  for (const f of d.fields) {
    appendComments(lines, cc.takeLeading(f.span.start.offset), '  ');
    lines.push(suffixTrailing(formatFieldDeclLine(f, '  '), cc.takeSameLineTrailing(f.span.end.line)));
  }
  appendComments(lines, cc.takeLeading(d.span.end.offset), '  ');
  lines.push('}');
  return lines.join('\n');
}

function formatEntityDecl(d: EntityDecl, cc: CommentCursor): string {
  const b = d.bound !== undefined ? ` bound ${d.bound.raw}` : '';
  const lines = [`entity ${d.name.name}${b} {`];
  for (const f of d.fields) {
    appendComments(lines, cc.takeLeading(f.span.start.offset), '  ');
    const mut = f.explicitMutability ? `${f.mutability} ` : '';
    lines.push(
      suffixTrailing(
        `  ${mut}${f.name.name}: ${formatTypeExpr(f.type, '  ')}`,
        cc.takeSameLineTrailing(f.span.end.line),
      ),
    );
  }
  appendComments(lines, cc.takeLeading(d.span.end.offset), '  ');
  lines.push('}');
  return lines.join('\n');
}

function formatStateDecl(d: StateDecl, cc: CommentCursor): string {
  const lines = ['state {'];
  for (const f of d.fields) {
    appendComments(lines, cc.takeLeading(f.span.start.offset), '  ');
    lines.push(
      suffixTrailing(
        `  ${f.name.name}: ${formatTypeExpr(f.type, '  ')} = ${formatExpr(f.init, '  ')}`,
        cc.takeSameLineTrailing(f.span.end.line),
      ),
    );
  }
  appendComments(lines, cc.takeLeading(d.span.end.offset), '  ');
  lines.push('}');
  return lines.join('\n');
}

function formatBecauseText(
  because: StringNode,
  decisions?: readonly StringNode[],
): string {
  const base = `because ${escapeString(because.value)}`;
  if (decisions === undefined || decisions.length === 0) return base;
  return `${base} [${decisions.map((d) => escapeString(d.value)).join(', ')}]`;
}

function formatBecauseHeader(
  headLine: string,
  headerEndLine: number,
  because: StringNode,
  cc: CommentCursor,
  decisions?: readonly StringNode[],
): string[] {
  const pre = cc.takeLeading(because.span.start.offset);
  const sameLine: Comment[] = [];
  const between: Comment[] = [];
  for (const c of pre) {
    if (c.span.start.line <= headerEndLine) sameLine.push(c);
    else between.push(c);
  }
  if (decisions !== undefined && decisions.length > 0) {
    between.push(...cc.takeLeading(decisions[decisions.length - 1]!.span.end.offset));
  }
  const out = [suffixTrailing(headLine, sameLine)];
  appendComments(out, between, '  ');
  const endLine =
    decisions !== undefined && decisions.length > 0
      ? Math.max(because.span.end.line, ...decisions.map((d) => d.span.end.line))
      : because.span.end.line;
  out.push(
    suffixTrailing(
      `  ${formatBecauseText(because, decisions)}`,
      cc.takeSameLineTrailing(endLine),
    ),
  );
  return out;
}

function formatAssumeDecl(d: AssumeDecl, cc: CommentCursor): string {
  const lines = [
    ...formatBecauseHeader(
      `assume ${d.name.name}`,
      d.name.span.end.line,
      d.because,
      cc,
      d.decisions,
    ),
    '{',
  ];
  appendComments(lines, cc.takeLeading(d.expr.span.start.offset), '  ');
  lines.push(
    suffixTrailing(
      `  ${formatExpr(d.expr, '  ', cc)}`,
      cc.takeSameLineTrailing(d.expr.span.end.line),
    ),
  );
  appendComments(lines, cc.takeLeading(d.span.end.offset), '  ');
  lines.push('}');
  return lines.join('\n');
}

function formatInvariantDecl(d: InvariantDecl, cc: CommentCursor): string {
  const ind = d.inductive ? ' [inductive]' : '';
  const lines = [
    ...formatBecauseHeader(
      `invariant ${d.name.name}${ind}`,
      d.name.span.end.line,
      d.because,
      cc,
      d.decisions,
    ),
    '{',
  ];
  appendComments(lines, cc.takeLeading(d.expr.span.start.offset), '  ');
  lines.push(
    suffixTrailing(
      `  ${formatExpr(d.expr, '  ', cc)}`,
      cc.takeSameLineTrailing(d.expr.span.end.line),
    ),
  );
  appendComments(lines, cc.takeLeading(d.span.end.offset), '  ');
  lines.push('}');
  return lines.join('\n');
}

function formatSkipClause(s: SkipClause, indent: string, cc: CommentCursor): string[] {
  const out: string[] = [];
  appendComments(out, cc.takeLeading(s.span.start.offset), indent);
  out.push(
    ...formatBecauseHeader(
      `${indent}skip when ${formatExpr(s.condition, indent, cc)}`,
      s.condition.span.end.line,
      s.because,
      cc,
      s.decisions,
    ),
  );
  return out;
}

function formatRuleDecl(d: RuleDecl, cc: CommentCursor): string {
  const prio = d.byPriority ? ' by priority' : '';
  const head = `rule ${d.name.name}(${formatParams(d.params)}) -> ${formatTypeExpr(d.returnType)}${prio}`;
  const headerLines = formatBecauseHeader(
    head,
    d.returnType.span.end.line,
    d.because,
    cc,
    d.decisions,
  );

  if (d.body.kind === 'expr') {
    const lines: string[] = [...headerLines];
    appendComments(lines, cc.takeLeading(d.body.expr.span.start.offset), '  ');
    lines.push(
      suffixTrailing(
        `  = ${formatExpr(d.body.expr, '  ', cc)}`,
        cc.takeSameLineTrailing(d.body.expr.span.end.line),
      ),
    );
    return lines.join('\n');
  }

  const lines: string[] = [...headerLines, '{'];
  for (const s of d.body.skips) {
    lines.push(...formatSkipClause(s, '  ', cc));
  }
  for (const w of d.body.whens) {
    appendComments(lines, cc.takeLeading(w.span.start.offset), '  ');
    lines.push(
      suffixTrailing(
        `  when ${formatExpr(w.condition, '  ', cc)} => ${formatOutcome(w.outcome, '  ', cc)}`,
        cc.takeSameLineTrailing(w.span.end.line),
      ),
    );
  }
  if (d.body.otherwise !== undefined) {
    appendComments(lines, cc.takeLeading(d.body.otherwise.span.start.offset), '  ');
    lines.push(
      suffixTrailing(
        `  otherwise => ${formatOutcome(d.body.otherwise, '  ', cc)}`,
        cc.takeSameLineTrailing(d.body.otherwise.span.end.line),
      ),
    );
  }
  appendComments(lines, cc.takeLeading(d.span.end.offset), '  ');
  lines.push('}');
  return lines.join('\n');
}

function formatGridDecl(d: GridDecl, cc: CommentCursor): string {
  const lines: string[] = [
    ...formatBecauseHeader(
      `grid ${d.name.name}(${formatParams(d.params)}) -> ${formatTypeExpr(d.returnType)}`,
      d.returnType.span.end.line,
      d.because,
      cc,
      d.decisions,
    ),
    '{',
  ];
  for (const s of d.skips) {
    lines.push(...formatSkipClause(s, '  ', cc));
  }

  const numCols = d.params.length;
  const colWidths = new Array<number>(numCols).fill(0);
  const headerNames = d.headerParams.map((h) => h.name);
  for (let c = 0; c < numCols; c++) {
    colWidths[c] = Math.max(colWidths[c] ?? 0, (headerNames[c] ?? '').length);
  }

  const formattedRows = d.rows.map((row) => ({
    row,
    pats: row.patterns.map(formatPattern),
    outMeasure: `=> ${formatOutcome(row.outcome, '  ')}`,
  }));

  for (const item of formattedRows) {
    for (let c = 0; c < numCols; c++) {
      colWidths[c] = Math.max(colWidths[c] ?? 0, (item.pats[c] ?? '').length);
    }
  }

  const headerOut = `=> ${d.outcomeLabel.name}`;
  let outWidth = headerOut.length;
  for (const item of formattedRows) {
    if (!item.outMeasure.includes('\n')) {
      outWidth = Math.max(outWidth, item.outMeasure.length);
    }
  }

  if (d.headerParams.length > 0) {
    appendComments(lines, cc.takeLeading(d.headerParams[0]!.span.start.offset), '  ');
  }
  const headerCells = headerNames.map((h, c) => h.padEnd(colWidths[c] ?? h.length));
  lines.push(
    suffixTrailing(
      `  | ${headerCells.join(' | ')} | ${headerOut.padEnd(outWidth)} |`,
      cc.takeSameLineTrailing(d.outcomeLabel.span.end.line),
    ),
  );

  for (const item of formattedRows) {
    appendComments(lines, cc.takeLeading(item.row.span.start.offset), '  ');
    const cells = item.pats.map((p, c) => p.padEnd(colWidths[c] ?? p.length));
    const outText = `=> ${formatOutcome(item.row.outcome, '  ', cc)}`;
    const paddedOut = outText.includes('\n') ? outText : outText.padEnd(outWidth);
    lines.push(
      suffixTrailing(
        `  | ${cells.join(' | ')} | ${paddedOut} |`,
        cc.takeSameLineTrailing(item.row.span.end.line),
      ),
    );
  }

  appendComments(lines, cc.takeLeading(d.span.end.offset), '  ');
  lines.push('}');
  return lines.join('\n');
}

function formatCreateExpr(c: CreateExpr, indent: string, cc?: CommentCursor): string {
  if (c.fields.length === 0) {
    return `create ${c.entityName.name} {}`;
  }
  const lines: string[] = [`create ${c.entityName.name} {`];
  for (const f of c.fields) {
    appendComments(lines, cc?.takeLeading(f.span.start.offset) ?? [], `${indent}  `);
    lines.push(
      suffixTrailing(
        `${indent}  ${f.name.name}: ${formatExpr(f.value, `${indent}  `, cc)},`,
        cc?.takeSameLineTrailing(f.span.end.line) ?? [],
      ),
    );
  }
  appendComments(lines, cc?.takeLeading(c.span.end.offset) ?? [], `${indent}  `);
  lines.push(`${indent}}`);
  return lines.join('\n');
}

function formatEffectStmt(eff: EffectStmt, indent: string, cc: CommentCursor): string[] {
  const lines: string[] = [];
  appendComments(lines, cc.takeLeading(eff.span.start.offset), indent);
  switch (eff.kind) {
    case 'assign': {
      const root = eff.target.root === 'state' ? 'state' : eff.target.root.name;
      lines.push(
        suffixTrailing(
          `${indent}${root}.${eff.target.field.name} := ${formatExpr(eff.value, indent, cc)}`,
          cc.takeSameLineTrailing(eff.span.end.line),
        ),
      );
      return lines;
    }
    case 'destroy':
      lines.push(
        suffixTrailing(
          `${indent}destroy ${eff.target.name}`,
          cc.takeSameLineTrailing(eff.span.end.line),
        ),
      );
      return lines;
    case 'if': {
      lines.push(
        suffixTrailing(
          `${indent}if ${formatHeaderExpr(eff.condition, indent, cc)} {`,
          cc.takeSameLineTrailing(eff.condition.span.end.line),
        ),
      );
      for (const s of eff.thenEffects) {
        lines.push(...formatEffectStmt(s, `${indent}  `, cc));
      }
      if (eff.thenEndOffset !== undefined) {
        appendComments(lines, cc.takeLeading(eff.thenEndOffset), `${indent}  `);
      }
      if (eff.elseEffects !== undefined) {
        lines.push(`${indent}} else {`);
        for (const s of eff.elseEffects) {
          lines.push(...formatEffectStmt(s, `${indent}  `, cc));
        }
      }
      appendComments(lines, cc.takeLeading(eff.span.end.offset), `${indent}  `);
      lines.push(suffixTrailing(`${indent}}`, cc.takeSameLineTrailing(eff.span.end.line)));
      return lines;
    }
    case 'for_each': {
      const w = eff.where !== undefined ? ` where ${formatHeaderExpr(eff.where, indent, cc)}` : '';
      const headLine = eff.where !== undefined ? eff.where.span.end.line : eff.entityRef.span.end.line;
      lines.push(
        suffixTrailing(
          `${indent}for each ${eff.item.name}: ${formatTypeRef(eff.entityRef)}${w} {`,
          cc.takeSameLineTrailing(headLine),
        ),
      );
      for (const s of eff.effects) {
        lines.push(...formatEffectStmt(s, `${indent}  `, cc));
      }
      appendComments(lines, cc.takeLeading(eff.span.end.offset), `${indent}  `);
      lines.push(suffixTrailing(`${indent}}`, cc.takeSameLineTrailing(eff.span.end.line)));
      return lines;
    }
  }
}

function formatActionDecl(d: ActionDecl, cc: CommentCursor): string {
  const ret = d.returnType !== undefined ? ` -> ${formatTypeExpr(d.returnType)}` : '';
  const err = d.errorType !== undefined ? ` ! ${formatTypeExpr(d.errorType)}` : '';
  const headLine = (d.errorType ?? d.returnType ?? d.name).span.end.line;
  const lines: string[] = [
    ...formatBecauseHeader(
      `action ${d.name.name}(${formatParams(d.params)})${ret}${err}`,
      headLine,
      d.because,
      cc,
      d.decisions,
    ),
    '{',
  ];
  for (const req of d.requires) {
    appendComments(lines, cc.takeLeading(req.span.start.offset), '  ');
    lines.push(
      suffixTrailing(
        `  requires ${formatExpr(req, '  ', cc)}`,
        cc.takeSameLineTrailing(req.span.end.line),
      ),
    );
  }
  for (const l of d.lets) {
    appendComments(lines, cc.takeLeading(l.span.start.offset), '  ');
    const t = l.type !== undefined ? `: ${formatTypeExpr(l.type, '  ', cc)}` : '';
    const v =
      l.value.kind === 'CreateExpr'
        ? formatCreateExpr(l.value, '  ', cc)
        : formatExpr(l.value, '  ', cc);
    lines.push(suffixTrailing(`  let ${l.name.name}${t} = ${v}`, cc.takeSameLineTrailing(l.span.end.line)));
  }
  for (const ref of d.refuses) {
    appendComments(lines, cc.takeLeading(ref.span.start.offset), '  ');
    lines.push(
      suffixTrailing(
        `  refuse when ${formatExpr(ref.condition, '  ', cc)} => ${formatExpr(ref.errorExpr, '  ', cc)}`,
        cc.takeSameLineTrailing(ref.span.end.line),
      ),
    );
  }
  for (const eff of d.effects) {
    lines.push(...formatEffectStmt(eff, '  ', cc));
  }
  if (d.returnExpr !== undefined) {
    appendComments(lines, cc.takeLeading(d.returnExpr.span.start.offset), '  ');
    lines.push(
      suffixTrailing(
        `  return ${formatExpr(d.returnExpr, '  ', cc)}`,
        cc.takeSameLineTrailing(d.returnExpr.span.end.line),
      ),
    );
  }
  appendComments(lines, cc.takeLeading(d.span.end.offset), '  ');
  lines.push('}');
  return lines.join('\n');
}

function formatQuantItem(q: QuantItem, indent = '', cc?: CommentCursor): string {
  if (q.kind === 'step') {
    let s = 'step';
    if (q.action !== undefined) {
      s += ` ${q.action.name}(${(q.args ?? []).map((a) => a.name).join(', ')})`;
    }
    if (q.resultVar !== undefined) {
      s += ` -> ${q.resultVar.name}`;
    }
    return s;
  }
  const names = q.names.map((n) => n.name).join(', ');
  if (q.domain.kind === 'state') return `${names}: state`;
  if (q.domain.kind === 'permutation') {
    return `${names}: permutation(${formatExpr(q.domain.expr, indent, cc)})`;
  }
  return `${names}: ${formatTypeExpr(q.domain.type, indent, cc)}`;
}

function formatLawDecl(d: LawDecl, cc: CommentCursor): string {
  const mods: string[] = [d.mode];
  if (d.inductive) mods.push('inductive');
  if (d.steps !== undefined) {
    mods.push(
      d.steps.max !== undefined
        ? `steps ${d.steps.min.raw}..${d.steps.max.raw}`
        : `steps ${d.steps.min.raw}`,
    );
  }
  const onPart = d.adapters.length > 0 ? ` on ${d.adapters.map((a) => a.name).join(', ')}` : '';
  const lines: string[] = [
    ...formatBecauseHeader(
      `law ${d.name.name} [${mods.join(', ')}${onPart}]`,
      d.name.span.end.line,
      d.because,
      cc,
      d.decisions,
    ),
    '{',
  ];
  if (d.quantifiers.length > 0) {
    appendComments(lines, cc.takeLeading(d.quantifiers[0]!.span.start.offset), '  ');
    const w = d.where !== undefined ? ` where ${formatExpr(d.where, '  ', cc)}` : '';
    lines.push(`  for any ${d.quantifiers.map((q) => formatQuantItem(q, '  ', cc)).join(', ')}${w}:`);
    appendComments(lines, cc.takeLeading(d.body.span.start.offset), '    ');
    lines.push(
      suffixTrailing(
        `    ${formatExpr(d.body, '    ', cc)}`,
        cc.takeSameLineTrailing(d.body.span.end.line),
      ),
    );
  } else {
    appendComments(lines, cc.takeLeading(d.body.span.start.offset), '  ');
    lines.push(
      suffixTrailing(
        `  ${formatExpr(d.body, '  ', cc)}`,
        cc.takeSameLineTrailing(d.body.span.end.line),
      ),
    );
  }
  appendComments(lines, cc.takeLeading(d.span.end.offset), '  ');
  lines.push('}');
  return lines.join('\n');
}

function formatSweepDecl(d: SweepDecl, cc: CommentCursor): string {
  const lines: string[] = [
    ...formatBecauseHeader(
      `sweep ${d.name.name} on ${formatQualifiedName(d.target)}`,
      d.target.span.end.line,
      d.because,
      cc,
      d.decisions,
    ),
    '{',
    `  seeds [${d.seeds.map((s) => escapeString(s.value)).join(', ')}]`,
    `  axes [${d.axes.map(formatQualifiedName).join(', ')}]`,
  ];
  for (const sk of d.skips) {
    appendComments(lines, cc.takeLeading(sk.span.start.offset), '  ');
    lines.push(
      suffixTrailing(
        `  skips [${sk.axes.map(formatQualifiedName).join(', ')}] ${formatBecauseText(sk.because, sk.decisions)}`,
        cc.takeSameLineTrailing(sk.span.end.line),
      ),
    );
  }
  if (d.mustStay.length > 0) {
    lines.push(`  must_stay [${d.mustStay.map((s) => escapeString(s.value)).join(', ')}]`);
  }
  appendComments(lines, cc.takeLeading(d.expectExpr.span.start.offset), '  ');
  const [p1, p2, p3] = d.expectParams;
  lines.push(
    suffixTrailing(
      `  expect (${p1.name}, ${p2.name}, ${p3.name}): ${formatExpr(d.expectExpr, '  ', cc)}`,
      cc.takeSameLineTrailing(d.expectExpr.span.end.line),
    ),
  );
  appendComments(lines, cc.takeLeading(d.span.end.offset), '  ');
  lines.push('}');
  return lines.join('\n');
}

function formatGivenStmt(g: GivenStmt, cc: CommentCursor): string {
  if (g.kind === 'typed') {
    const f =
      g.fields !== undefined
        ? g.fields.length === 0
          ? ' {}'
          : ` { ${formatFieldInitsInline(g.fields, '  ', cc)} }`
        : '';
    return `  given ${g.name.name}: ${formatTypeRef(g.typeRef)}${f}`;
  }
  const v =
    g.value.kind === 'CreateExpr'
      ? formatCreateExpr(g.value, '  ', cc)
      : formatExpr(g.value, '  ', cc);
  return `  given ${g.name.name} = ${v}`;
}

function formatStepBind(b: StepBind): string {
  if (b.kind === 'plain') return b.name.name;
  return `${b.kind}(${b.name.name})`;
}

function formatExampleRunStmt(s: ExampleRunStmt, cc: CommentCursor): string {
  switch (s.kind) {
    case 'let': {
      const t = s.type !== undefined ? `: ${formatTypeExpr(s.type, '  ', cc)}` : '';
      return `  let ${s.name.name}${t} = ${formatExpr(s.value, '  ', cc)}`;
    }
    case 'step': {
      const b = s.bind !== undefined ? `${formatStepBind(s.bind)} = ` : '';
      return `  step ${b}${s.action.name}(${s.args.map((a) => formatExpr(a, '  ', cc)).join(', ')})`;
    }
    case 'expect':
      return `  expect ${formatExpr(s.expr, '  ', cc)}`;
  }
}

function formatExampleDecl(d: ExampleDecl, cc: CommentCursor): string {
  const lines: string[] = [
    ...formatBecauseHeader(
      `example ${escapeString(d.name.value)}`,
      d.name.span.end.line,
      d.because,
      cc,
      d.decisions,
    ),
    '{',
  ];
  for (const g of d.givens) {
    appendComments(lines, cc.takeLeading(g.span.start.offset), '  ');
    lines.push(suffixTrailing(formatGivenStmt(g, cc), cc.takeSameLineTrailing(g.span.end.line)));
  }
  for (const s of d.stmts) {
    appendComments(lines, cc.takeLeading(s.span.start.offset), '  ');
    lines.push(suffixTrailing(formatExampleRunStmt(s, cc), cc.takeSameLineTrailing(s.span.end.line)));
  }
  appendComments(lines, cc.takeLeading(d.span.end.offset), '  ');
  lines.push('}');
  return lines.join('\n');
}

function formatDecl(decl: Decl, cc: CommentCursor): string {
  switch (decl.kind) {
    case 'LatticeDecl':
      return formatLatticeDecl(decl);
    case 'EnumDecl':
      return formatEnumDecl(decl, cc);
    case 'RecordDecl':
      return formatRecordDecl(decl, cc);
    case 'TypeDecl':
      return formatTypeDecl(decl);
    case 'AtomDecl':
      return formatAtomDecl(decl, cc);
    case 'EntityDecl':
      return formatEntityDecl(decl, cc);
    case 'StateDecl':
      return formatStateDecl(decl, cc);
    case 'AssumeDecl':
      return formatAssumeDecl(decl, cc);
    case 'InvariantDecl':
      return formatInvariantDecl(decl, cc);
    case 'RuleDecl':
      return formatRuleDecl(decl, cc);
    case 'GridDecl':
      return formatGridDecl(decl, cc);
    case 'ActionDecl':
      return formatActionDecl(decl, cc);
    case 'LawDecl':
      return formatLawDecl(decl, cc);
    case 'SweepDecl':
      return formatSweepDecl(decl, cc);
    case 'ExampleDecl':
      return formatExampleDecl(decl, cc);
  }
}

function attachLeadingBlock(leading: readonly Comment[], text: string, trailing: readonly Comment[]): string {
  const lines: string[] = [];
  appendComments(lines, leading, '');
  const bodyLines = text.split('\n');
  bodyLines[bodyLines.length - 1] = suffixTrailing(bodyLines[bodyLines.length - 1]!, trailing);
  lines.push(...bodyLines);
  return lines.join('\n');
}

export function formatDeclWithoutComments(decl: Decl): string {
  return formatDecl(decl, new CommentCursor([]));
}

export function format(ast: SpecFile): string {
  const cc = new CommentCursor(ast.comments);
  const sections: string[] = [];

  const verLead = cc.takeLeading(ast.version.span.start.offset);
  const verText = `canon ${ast.version.major}.${ast.version.minor}`;
  const verTrail = cc.takeSameLineTrailing(ast.version.span.end.line);
  sections.push(attachLeadingBlock(verLead, verText, verTrail));

  const areaLead = cc.takeLeading(ast.area.span.start.offset);
  const areaText = formatAreaHeader(ast.area, cc);
  const areaTrail = cc.takeSameLineTrailing(ast.area.span.end.line);
  sections.push(attachLeadingBlock(areaLead, areaText, areaTrail));

  if (ast.uses.length > 0) {
    const useItems = ast.uses.map((u) => ({
      use: u,
      leading: cc.takeLeading(u.span.start.offset),
      text: formatUseDecl(u),
      trailing: cc.takeSameLineTrailing(u.span.end.line),
    }));
    useItems.sort(
      (a, b) =>
        compareCodePoints(a.use.area.name, b.use.area.name) || compareCodePoints(a.text, b.text),
    );
    const useLines: string[] = [];
    for (const item of useItems) {
      appendComments(useLines, item.leading, '');
      useLines.push(suffixTrailing(item.text, item.trailing));
    }
    sections.push(useLines.join('\n'));
  }

  for (const decl of ast.decls) {
    const lead = cc.takeLeading(decl.span.start.offset);
    const body = formatDecl(decl, cc);
    const trail = cc.takeSameLineTrailing(decl.span.end.line);
    sections.push(attachLeadingBlock(lead, body, trail));
  }

  const remaining = cc.takeRemaining();
  if (remaining.length > 0) {
    const tailLines: string[] = [];
    appendComments(tailLines, remaining, '');
    sections.push(tailLines.join('\n'));
  }

  return `${sections.join('\n\n')}\n`;
}
