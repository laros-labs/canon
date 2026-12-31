import type {
  EnumDecl,
  EnumSubDecl,
  Expr,
  FieldDecl,
  IdentNode,
  IntNode,
  LatticeDecl,
  NamedVariantFieldDecl,
  RecordDecl,
  SubsetBind,
  TypeDecl,
  TypeExpr,
  VariantDecl,
} from '../ast.ts';
import type { Position, Span } from '../diagnostics.ts';
import { makeSpan } from '../diagnostics.ts';
import { parseExpr } from './expr.ts';
import { parseCodecOpts } from './header.ts';
import type { ParserCursor } from './state.ts';
import { parseFieldDecl, parseOptionalTypeParams, parseTypeExpr } from './types.ts';

export { parseAtomDecl, parseEntityDecl, parseStateDecl } from './decls-types-entities.ts';

function parseLatticeChain(p: ParserCursor): IdentNode[] {
  const chain: IdentNode[] = [];
  chain.push(p.expectContextualIdent('snake', 'Lattice rung'));
  p.expectPunct('<');
  chain.push(p.expectContextualIdent('snake', 'Lattice rung'));
  while (p.matchPunct('<')) {
    chain.push(p.expectContextualIdent('snake', 'Lattice rung'));
  }
  return chain;
}

export function parseLatticeDecl(p: ParserCursor): LatticeDecl {
  const start = p.expectKw('lattice').span.start;
  const name = p.expectIdent('pascal', 'Lattice name');
  if (p.matchPunct('{')) {
    const chains = p.parseDelimited('}', () => parseLatticeChain(p), {
      trailingComma: true,
      allowEmpty: false,
      emptyMessage: 'Partial-order lattice block requires at least one "<" chain.',
    });
    const end = p.expectPunct('}').span.end;
    const seen = new Set<string>();
    const rungs: IdentNode[] = [];
    for (const ch of chains) {
      for (const r of ch) {
        if (!seen.has(r.name)) {
          seen.add(r.name);
          rungs.push(r);
        }
      }
    }
    return { kind: 'LatticeDecl', name, rungs, chains, span: makeSpan(start, end) };
  }
  p.expectPunct('=');
  const rungs = parseLatticeChain(p);
  return { kind: 'LatticeDecl', name, rungs, span: makeSpan(start, p.prev().span.end) };
}

export function parseEnumDecl(p: ParserCursor): EnumDecl {
  const start = p.expectKw('enum').span.start;
  const name = p.expectIdent('pascal', 'Enum name');
  let backingType: 'Int' | undefined;
  if (p.matchPunct(':')) {
    const bt = p.expectIdent('pascal', 'Enum backing type');
    if (bt.name !== 'Int') {
      p.errorAt('E101', bt.span, `Unsupported enum backing type "${bt.name}"; only "Int" is supported.`);
    } else {
      backingType = 'Int';
    }
  }
  p.expectPunct('=');
  p.matchPunct('|');
  const variants: IdentNode[] = [];
  const rawValues: (number | undefined)[] = [];
  let sawAnyValue = false;
  const parseMember = (): void => {
    variants.push(p.expectContextualIdent('snake', 'Enum variant'));
    if (p.matchPunct('=')) {
      const neg = p.matchPunct('-');
      const lit = p.expectInt();
      sawAnyValue = true;
      const rawBig = neg ? -BigInt(lit.value) : BigInt(lit.value);
      if (rawBig > BigInt(Number.MAX_SAFE_INTEGER) || rawBig < BigInt(Number.MIN_SAFE_INTEGER)) {
        p.errorAt('E101', lit.span, `Numeric enum value "${rawBig}" exceeds safe integer range.`);
        rawValues.push(undefined);
      } else {
        rawValues.push(Number(rawBig));
      }
    } else {
      rawValues.push(undefined);
    }
  };
  parseMember();
  while (p.matchPunct('|')) {
    parseMember();
  }
  const subDecls: EnumSubDecl[] = [];
  while (p.atKw('subset') || p.atKw('partition')) {
    if (p.matchKw('subset')) {
      const sStart = p.prev().span.start;
      const sName = p.expectIdent('pascal', 'Subset name');
      p.expectPunct('=');
      const members: IdentNode[] = [p.expectContextualIdent('snake', 'Subset member')];
      while (p.matchPunct('|')) {
        members.push(p.expectContextualIdent('snake', 'Subset member'));
      }
      subDecls.push({ kind: 'subset', name: sName, members, span: makeSpan(sStart, p.prev().span.end) });
    } else {
      const pStart = p.expectKw('partition').span.start;
      const pName = p.expectIdent('pascal', 'Partition name');
      p.expectPunct('{');
      const arms = p.parseDelimited(
        '}',
        (): SubsetBind => {
          const armName = p.expectIdent('pascal', 'Partition arm subset');
          p.expectPunct('=');
          const members: IdentNode[] = [p.expectContextualIdent('snake', 'Partition member')];
          while (p.matchPunct('|')) {
            members.push(p.expectContextualIdent('snake', 'Partition member'));
          }
          return { name: armName, members, span: makeSpan(armName.span.start, p.prev().span.end) };
        },
        { trailingComma: true, allowEmpty: false, emptyMessage: 'Partition block requires at least one subset arm.' },
      );
      const pEnd = p.expectPunct('}').span.end;
      subDecls.push({ kind: 'partition', name: pName, arms, span: makeSpan(pStart, pEnd) });
    }
  }
  const codecOpts = p.matchKw('codec') ? parseCodecOpts(p) : undefined;
  return {
    kind: 'EnumDecl',
    name,
    ...(backingType !== undefined ? { backingType } : {}),
    variants,
    ...(sawAnyValue ? { variantValues: rawValues } : {}),
    subDecls,
    ...(codecOpts !== undefined ? { codecOpts } : {}),
    span: makeSpan(start, p.prev().span.end),
  };
}

export function parseRecDepthClause(
  p: ParserCursor,
  recStart: Position | undefined,
  ownerLabel: string,
  anchor: IdentNode,
): { maxDepth?: IntNode; maxDepthRef?: IdentNode } {
  let maxDepth: IntNode | undefined;
  let maxDepthRef: IdentNode | undefined;
  if (p.matchKw('depth')) {
    const tok = p.peek();
    if (tok.kind === 'ident') {
      p.advance();
      maxDepthRef = { name: tok.text, span: tok.span };
      if (recStart === undefined) {
        p.errorAt('E101', maxDepthRef.span, `"depth ${maxDepthRef.name}" requires "rec ${ownerLabel}".`);
      }
    } else {
      maxDepth = p.expectInt();
      if (recStart === undefined) {
        p.errorAt('E101', maxDepth.span, `"depth ${maxDepth.raw}" requires "rec ${ownerLabel}".`);
      }
    }
  } else if (recStart !== undefined) {
    p.errorAt('E101', anchor.span, `"rec ${ownerLabel} ${anchor.name}" requires "depth N".`);
  }
  return { ...(maxDepth !== undefined ? { maxDepth } : {}), ...(maxDepthRef !== undefined ? { maxDepthRef } : {}) };
}

export function parseRecordDecl(p: ParserCursor, recStart?: Position): RecordDecl {
  const kwTok = p.expectKw('record');
  const start = recStart ?? kwTok.span.start;
  const name = p.expectIdent('pascal', 'Record name');
  const typeParams = parseOptionalTypeParams(p);
  const { maxDepth, maxDepthRef } = parseRecDepthClause(p, recStart, 'record', name);
  p.expectPunct('{');
  const fields: FieldDecl[] = [];
  const mixins: { readonly target: TypeExpr; readonly span: Span }[] = [];
  let restField: FieldDecl | undefined;
  while (!p.atPunct('}') && !p.atEof()) {
    const before = p.pos;
    if (p.matchPunct('...')) {
      const mixStart = p.prev().span.start;
      const target = parseTypeExpr(p);
      mixins.push({ target, span: makeSpan(mixStart, target.span.end) });
      p.matchPunct(',');
    } else if (p.matchPunct('..')) {
      const restStart = p.prev().span.start;
      const rf = parseFieldDecl(p);
      const restDecl: FieldDecl = { ...rf, span: makeSpan(restStart, rf.span.end) };
      if (restField !== undefined) {
        p.errorAt('E101', restDecl.span, `Record "${name.name}" can declare at most one ".." rest field.`);
      } else {
        restField = restDecl;
      }
    } else {
      fields.push(parseFieldDecl(p));
    }
    if (p.pos === before) {
      p.advance();
    }
  }
  const end = p.expectPunct('}').span.end;
  const where = !p.atFieldColonAhead() && p.matchKw('where') ? parseExpr(p, true) : undefined;
  const codecOpts = p.matchKw('codec') ? parseCodecOpts(p) : undefined;
  return {
    kind: 'RecordDecl',
    ...(recStart !== undefined ? { isRec: true } : {}),
    name,
    ...(typeParams !== undefined ? { typeParams } : {}),
    ...(maxDepth !== undefined ? { maxDepth } : {}),
    ...(maxDepthRef !== undefined ? { maxDepthRef } : {}),
    fields,
    ...(mixins.length > 0 ? { mixins } : {}),
    ...(restField !== undefined ? { restField } : {}),
    ...(where !== undefined ? { where } : {}),
    ...(codecOpts !== undefined ? { codecOpts } : {}),
    span: makeSpan(start, codecOpts !== undefined ? codecOpts.span.end : where !== undefined ? where.span.end : end),
  };
}

function looksLikeTaggedUnion(p: ParserCursor): boolean {
  if (p.atPunct('|')) return true;
  if (!p.atContextualIdent()) return false;
  let offset = 1;
  const open = p.atPunct('(', offset) ? '(' : p.atPunct('{', offset) ? '{' : undefined;
  if (open !== undefined) {
    const close = open === '(' ? ')' : '}';
    let depth = 1;
    offset += 1;
    while (depth > 0) {
      const t = p.peek(offset);
      if (t.kind === 'eof') return false;
      if (t.kind === 'punct' && t.text === open) depth += 1;
      else if (t.kind === 'punct' && t.text === close) depth -= 1;
      offset += 1;
    }
  }
  return p.atPunct('|', offset);
}

function parseNamedVariantFields(p: ParserCursor): {
  fields: NamedVariantFieldDecl[];
  mixins: { readonly target: TypeExpr; readonly span: Span }[];
} {
  const fields: NamedVariantFieldDecl[] = [];
  const mixins: { readonly target: TypeExpr; readonly span: Span }[] = [];
  while (!p.atPunct('}') && !p.atEof()) {
    const before = p.pos;
    if (p.matchPunct('...')) {
      const mixStart = p.prev().span.start;
      const target = parseTypeExpr(p);
      const mEndLine = target.span.end.line;
      mixins.push({ target, span: makeSpan(mixStart, target.span.end) });
      if (!p.matchPunct(',') && !p.atPunct('}') && !p.atEof() && p.peek().span.start.line === mEndLine) {
        p.errorAt('E101', p.peek().span, `Expected "," or newline after mixin spread, got ${p.describeToken(p.peek())}.`);
      }
    } else {
      const fName = p.expectFieldName(true);
      p.expectPunct(':');
      const fType = parseTypeExpr(p);
      const defaultValue = p.matchPunct('=') ? parseExpr(p, true) : undefined;
      const fEndLine = p.prev().span.end.line;
      fields.push({
        name: fName,
        type: fType,
        ...(defaultValue !== undefined ? { defaultValue } : {}),
        span: makeSpan(fName.span.start, p.prev().span.end),
      });
      if (!p.matchPunct(',') && !p.atPunct('}') && !p.atEof() && p.peek().span.start.line === fEndLine) {
        p.errorAt('E101', p.peek().span, `Expected "," or newline between named variant fields, got ${p.describeToken(p.peek())}.`);
      }
    }
    if (p.pos === before && !p.atEof()) p.advance();
  }
  return { fields, mixins };
}

function parseVariantDecl(p: ParserCursor): VariantDecl {
  const name = p.expectContextualIdent('snake', 'Union variant constructor');
  if (name.name === 'err' && (p.atPunct('(') || p.atPunct('{'))) {
    p.errorAt('E104', name.span, 'Variant "err" with payload conflicts with Result "err(...)"; rename the variant or omit payload.');
  }
  let payload: TypeExpr[] = [];
  let namedFields: NamedVariantFieldDecl[] | undefined;
  let mixins: { readonly target: TypeExpr; readonly span: Span }[] | undefined;
  if (p.matchPunct('(')) {
    payload = p.parseDelimited(')', () => parseTypeExpr(p), {
      trailingComma: false,
      allowEmpty: false,
      emptyMessage: 'Union variant parentheses cannot be empty.',
    });
    p.expectPunct(')');
  } else if (p.matchPunct('{')) {
    const parsed = parseNamedVariantFields(p);
    namedFields = parsed.fields;
    if (parsed.mixins.length > 0) mixins = parsed.mixins;
    if (namedFields.length === 0 && mixins === undefined) {
      p.errorAt('E101', p.peek().span, 'Named union variant braces cannot be empty; omit braces for a unit variant.');
    }
    p.expectPunct('}');
    payload = namedFields.map(f => f.type);
  }
  return {
    name,
    payload,
    ...(namedFields !== undefined ? { namedFields } : {}),
    ...(mixins !== undefined ? { mixins } : {}),
    span: makeSpan(name.span.start, p.prev().span.end),
  };
}

export function parseTypeDecl(p: ParserCursor, recStart?: Position): TypeDecl {
  const kwTok = p.expectKw('type');
  const start = recStart ?? kwTok.span.start;
  const name = p.expectIdent('pascal', 'Type name');
  const typeParams = parseOptionalTypeParams(p);
  const { maxDepth, maxDepthRef } = parseRecDepthClause(p, recStart, 'type', name);
  p.expectPunct('=');

  if (looksLikeTaggedUnion(p)) {
    p.matchPunct('|');
    const variants: VariantDecl[] = [];
    variants.push(parseVariantDecl(p));
    while (p.matchPunct('|')) {
      variants.push(parseVariantDecl(p));
    }
    const codecOpts = p.matchKw('codec') ? parseCodecOpts(p) : undefined;
    return {
      kind: 'TypeDecl',
      ...(recStart !== undefined ? { isRec: true } : {}),
      name,
      ...(typeParams !== undefined ? { typeParams } : {}),
      ...(maxDepth !== undefined ? { maxDepth } : {}),
      ...(maxDepthRef !== undefined ? { maxDepthRef } : {}),
      def: { kind: 'union', variants },
      ...(codecOpts !== undefined ? { codecOpts } : {}),
      span: makeSpan(start, p.prev().span.end),
    };
  }

  const base = parseTypeExpr(p);
  let where: Expr | undefined;
  if (p.matchKw('where')) {
    where = parseExpr(p, true);
  }
  const codecOpts = p.matchKw('codec') ? parseCodecOpts(p) : undefined;
  return {
    kind: 'TypeDecl',
    ...(recStart !== undefined ? { isRec: true } : {}),
    name,
    ...(typeParams !== undefined ? { typeParams } : {}),
    ...(maxDepth !== undefined ? { maxDepth } : {}),
    ...(maxDepthRef !== undefined ? { maxDepthRef } : {}),
    def: { kind: 'alias', base, ...(where !== undefined ? { where } : {}) },
    ...(codecOpts !== undefined ? { codecOpts } : {}),
    span: makeSpan(start, p.prev().span.end),
  };
}
