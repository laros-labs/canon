import type {
  AtomDecl,
  EntityDecl,
  EntityField,
  EnumDecl,
  EnumSubDecl,
  Expr,
  FieldDecl,
  IdentNode,
  IntNode,
  LatticeDecl,
  RecordDecl,
  StateDecl,
  StateField,
  SubsetBind,
  TypeDecl,
  TypeExpr,
  VariantDecl,
} from '../ast.ts';
import type { Position } from '../diagnostics.ts';
import { makeSpan } from '../diagnostics.ts';
import { parseExpr } from './expr.ts';
import type { ParserCursor } from './state.ts';
import { parseFieldDecl, parseOptionalTypeParams, parseTypeExpr } from './types.ts';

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
  p.expectPunct('=');
  const variants: IdentNode[] = [];
  variants.push(p.expectContextualIdent('snake', 'Enum variant'));
  while (p.matchPunct('|')) {
    variants.push(p.expectContextualIdent('snake', 'Enum variant'));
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
      subDecls.push({
        kind: 'subset',
        name: sName,
        members,
        span: makeSpan(sStart, p.prev().span.end),
      });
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
          return {
            name: armName,
            members,
            span: makeSpan(armName.span.start, p.prev().span.end),
          };
        },
        {
          trailingComma: true,
          allowEmpty: false,
          emptyMessage: 'Partition block requires at least one subset arm.',
        },
      );
      const pEnd = p.expectPunct('}').span.end;
      subDecls.push({
        kind: 'partition',
        name: pName,
        arms,
        span: makeSpan(pStart, pEnd),
      });
    }
  }
  return {
    kind: 'EnumDecl',
    name,
    variants,
    subDecls,
    span: makeSpan(start, p.prev().span.end),
  };
}

function parseRecDepthClause(p: ParserCursor, recStart: Position | undefined, ownerLabel: string, anchor: IdentNode): IntNode | undefined {
  let maxDepth: IntNode | undefined;
  if (p.matchKw('depth')) {
    maxDepth = p.expectInt();
    if (recStart === undefined) {
      p.errorAt('E101', maxDepth.span, `"depth ${maxDepth.raw}" requires "rec ${ownerLabel}".`);
    }
  } else if (recStart !== undefined) {
    p.errorAt('E101', anchor.span, `"rec ${ownerLabel} ${anchor.name}" requires "depth N".`);
  }
  return maxDepth;
}

export function parseRecordDecl(p: ParserCursor, recStart?: Position): RecordDecl {
  const kwTok = p.expectKw('record');
  const start = recStart ?? kwTok.span.start;
  const name = p.expectIdent('pascal', 'Record name');
  const typeParams = parseOptionalTypeParams(p);
  const maxDepth = parseRecDepthClause(p, recStart, 'record', name);
  p.expectPunct('{');
  const fields: FieldDecl[] = [];
  while (!p.atPunct('}') && !p.atEof()) {
    const before = p.pos;
    fields.push(parseFieldDecl(p));
    if (p.pos === before) {
      p.advance();
    }
  }
  const end = p.expectPunct('}').span.end;
  return {
    kind: 'RecordDecl',
    ...(recStart !== undefined ? { isRec: true } : {}),
    name,
    ...(typeParams !== undefined ? { typeParams } : {}),
    ...(maxDepth !== undefined ? { maxDepth } : {}),
    fields,
    span: makeSpan(start, end),
  };
}

function looksLikeTaggedUnion(p: ParserCursor): boolean {
  if (!p.atContextualIdent()) return false;
  let offset = 1;
  if (p.atPunct('(', offset)) {
    let depth = 1;
    offset += 1;
    while (depth > 0) {
      const t = p.peek(offset);
      if (t.kind === 'eof') return false;
      if (t.kind === 'punct' && t.text === '(') depth += 1;
      else if (t.kind === 'punct' && t.text === ')') depth -= 1;
      offset += 1;
    }
  }
  return p.atPunct('|', offset);
}

function parseVariantDecl(p: ParserCursor): VariantDecl {
  const name = p.expectContextualIdent('snake', 'Union variant constructor');
  if (name.name === 'err' && p.atPunct('(')) {
    p.errorAt('E104', name.span, 'Variant "err(...)" with payload parentheses conflicts with Result "err(...)"; rename the variant or omit payload.');
  }
  let payload: TypeExpr[] = [];
  if (p.matchPunct('(')) {
    payload = p.parseDelimited(')', () => parseTypeExpr(p), {
      trailingComma: false,
      allowEmpty: false,
      emptyMessage: 'Union variant parentheses cannot be empty.',
    });
    p.expectPunct(')');
  }
  return { name, payload, span: makeSpan(name.span.start, p.prev().span.end) };
}

export function parseTypeDecl(p: ParserCursor, recStart?: Position): TypeDecl {
  const kwTok = p.expectKw('type');
  const start = recStart ?? kwTok.span.start;
  const name = p.expectIdent('pascal', 'Type name');
  const typeParams = parseOptionalTypeParams(p);
  const maxDepth = parseRecDepthClause(p, recStart, 'type', name);
  p.expectPunct('=');

  if (looksLikeTaggedUnion(p)) {
    const variants: VariantDecl[] = [];
    variants.push(parseVariantDecl(p));
    while (p.matchPunct('|')) {
      variants.push(parseVariantDecl(p));
    }
    return {
      kind: 'TypeDecl',
      ...(recStart !== undefined ? { isRec: true } : {}),
      name,
      ...(typeParams !== undefined ? { typeParams } : {}),
      ...(maxDepth !== undefined ? { maxDepth } : {}),
      def: { kind: 'union', variants },
      span: makeSpan(start, p.prev().span.end),
    };
  }

  const base = parseTypeExpr(p);
  let where: Expr | undefined;
  if (p.matchKw('where')) {
    where = parseExpr(p, true);
  }
  return {
    kind: 'TypeDecl',
    ...(recStart !== undefined ? { isRec: true } : {}),
    name,
    ...(typeParams !== undefined ? { typeParams } : {}),
    ...(maxDepth !== undefined ? { maxDepth } : {}),
    def: { kind: 'alias', base, ...(where !== undefined ? { where } : {}) },
    span: makeSpan(start, p.prev().span.end),
  };
}

export function parseAtomDecl(p: ParserCursor): AtomDecl {
  const start = p.expectKw('atom').span.start;
  const name = p.expectIdent('pascal', 'Atom name');
  let bound: IntNode | undefined;
  if (p.matchKw('bound')) {
    bound = p.expectInt();
  }
  const fields: FieldDecl[] = [];
  let hasBraces = false;
  if (p.matchPunct('{')) {
    hasBraces = true;
    while (!p.atPunct('}') && !p.atEof()) {
      const before = p.pos;
      fields.push(parseFieldDecl(p));
      if (p.pos === before) {
        p.advance();
      }
    }
    p.expectPunct('}');
  }
  return {
    kind: 'AtomDecl',
    name,
    ...(bound !== undefined ? { bound } : {}),
    fields,
    hasBraces,
    span: makeSpan(start, p.prev().span.end),
  };
}

export function parseEntityDecl(p: ParserCursor): EntityDecl {
  const start = p.expectKw('entity').span.start;
  const name = p.expectIdent('pascal', 'Entity name');
  let bound: IntNode | undefined;
  if (p.matchKw('bound')) {
    bound = p.expectInt();
  }
  p.expectPunct('{');
  const fields: EntityField[] = [];
  while (!p.atPunct('}') && !p.atEof()) {
    const before = p.pos;
    const fStart = p.peek().span.start;
    let mutability: 'static' | 'var' = 'static';
    let explicitMutability = false;
    if (!p.atFieldColonAhead() && p.matchKw('static')) {
      mutability = 'static';
      explicitMutability = true;
    } else if (!p.atFieldColonAhead() && p.matchKw('var')) {
      mutability = 'var';
      explicitMutability = true;
    }
    const fName = p.expectFieldName(true);
    p.expectPunct(':');
    const fType = parseTypeExpr(p);
    const defaultValue = p.matchPunct('=') ? parseExpr(p, true) : undefined;
    p.matchPunct(',');
    fields.push({
      mutability,
      explicitMutability,
      name: fName,
      type: fType,
      ...(defaultValue !== undefined ? { defaultValue } : {}),
      span: makeSpan(fStart, defaultValue?.span.end ?? fType.span.end),
    });
    if (p.pos === before) {
      p.advance();
    }
  }
  const end = p.expectPunct('}').span.end;
  return {
    kind: 'EntityDecl',
    name,
    ...(bound !== undefined ? { bound } : {}),
    fields,
    span: makeSpan(start, end),
  };
}

export function parseStateDecl(p: ParserCursor): StateDecl {
  const start = p.expectKw('state').span.start;
  p.expectPunct('{');
  const fields: StateField[] = [];
  if (!p.atPunct('}')) {
    while (!p.atPunct('}') && !p.atEof()) {
      const before = p.pos;
      const fName = p.expectFieldName(true);
      p.expectPunct(':');
      const type = parseTypeExpr(p);
      p.expectPunct('=');
      const init = parseExpr(p, true);
      p.matchPunct(',');
      fields.push({
        name: fName,
        type,
        init,
        span: makeSpan(fName.span.start, init.span.end),
      });
      if (p.pos === before) {
        p.advance();
      }
    }
  } else {
    p.errorAt('E101', p.peek().span, 'State block requires at least one field.');
  }
  const end = p.expectPunct('}').span.end;
  return { kind: 'StateDecl', fields, span: makeSpan(start, end) };
}
