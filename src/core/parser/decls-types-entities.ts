/**
 * Atom, entity, and state declaration parsers split from `decls-types.ts`.
 *
 * Pure module (zero `node:` / `bun:` / `typescript` imports).
 */

import type {
  AtomDecl,
  EntityAcyclicDecl,
  EntityDecl,
  EntityField,
  EntityIndexDecl,
  FieldDecl,
  IntNode,
  StateDecl,
  StateField,
} from '../ast.ts';
import { makeSpan } from '../diagnostics.ts';
import { parseExpr } from './expr.ts';
import type { ParserCursor } from './state.ts';
import { parseFieldDecl, parseTypeExpr } from './types.ts';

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
  return { kind: 'AtomDecl', name, ...(bound !== undefined ? { bound } : {}), fields, hasBraces, span: makeSpan(start, p.prev().span.end) };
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
  const keys: EntityField[] = [];
  const indexes: EntityIndexDecl[] = [];
  const acyclics: EntityAcyclicDecl[] = [];
  while (!p.atPunct('}') && !p.atEof()) {
    const before = p.pos;
    const fStart = p.peek().span.start;
    const tok0 = p.peek();
    if (
      tok0.kind === 'ident' &&
      (tok0.text === 'index' || tok0.text === 'unique') &&
      !p.atFieldColonAhead(1) &&
      p.atContextualIdent(1) &&
      p.atPunct('(', 2)
    ) {
      const idxKind = p.advance().text as 'index' | 'unique';
      const idxName = p.expectContextualIdent('snake', `${idxKind} name`);
      p.expectPunct('(');
      const idxFields = p.atPunct(')')
        ? []
        : p.parseDelimited(')', () => p.expectFieldName(true), { trailingComma: true, allowEmpty: true });
      const idxEnd = p.expectPunct(')').span.end;
      p.matchPunct(',');
      indexes.push({ kind: idxKind, name: idxName, fields: idxFields, span: makeSpan(fStart, idxEnd) });
      if (p.pos === before) p.advance();
      continue;
    }
    if (
      tok0.kind === 'ident' &&
      tok0.text === 'acyclic' &&
      !p.atFieldColonAhead(1) &&
      p.atContextualIdent(1) &&
      !p.atPunct(':', 2)
    ) {
      p.advance();
      const acField = p.expectFieldName(true);
      let maxHops: IntNode | undefined;
      let isNegative = false;
      let acEnd = acField.span.end;
      if (p.matchPunct('(')) {
        const optName = p.expectContextualIdent('snake', 'acyclic option');
        if (optName.name !== 'max_hops') {
          p.errorAt('E101', optName.span, `Unknown acyclic option "${optName.name}"; expected "max_hops".`);
        }
        p.expectPunct(':');
        if (p.matchPunct('-')) isNegative = true;
        maxHops = p.expectInt();
        acEnd = p.expectPunct(')').span.end;
      }
      p.matchPunct(',');
      acyclics.push({
        field: acField,
        ...(maxHops !== undefined ? { maxHops } : {}),
        ...(isNegative ? { isNegative: true } : {}),
        span: makeSpan(fStart, acEnd),
      });
      if (p.pos === before) p.advance();
      continue;
    }
    let isGhost = false;
    if (!p.atFieldColonAhead() && p.matchKw('ghost')) {
      isGhost = true;
    }
    let isKey = false;
    const tokAfterGhost = p.peek();
    if (
      tokAfterGhost.kind === 'ident' &&
      tokAfterGhost.text === 'key' &&
      !p.atFieldColonAhead(1) &&
      p.atContextualIdent(1) &&
      p.atPunct(':', 2)
    ) {
      p.advance();
      isKey = true;
    }
    let mutability: 'static' | 'var' = 'static';
    let explicitMutability = false;
    if (!isKey && !p.atFieldColonAhead() && p.matchKw('static')) {
      mutability = 'static';
      explicitMutability = true;
    } else if (!isKey && !p.atFieldColonAhead() && p.matchKw('var')) {
      mutability = 'var';
      explicitMutability = true;
    }
    const fName = p.expectFieldName(true);
    p.expectPunct(':');
    const fType = parseTypeExpr(p);
    const defaultValue = p.matchPunct('=') ? parseExpr(p, true) : undefined;
    p.matchPunct(',');
    const field: EntityField = {
      ...(isGhost ? { isGhost: true } : {}),
      ...(isKey ? { isKey: true } : {}),
      mutability,
      explicitMutability,
      name: fName,
      type: fType,
      ...(defaultValue !== undefined ? { defaultValue } : {}),
      span: makeSpan(fStart, defaultValue?.span.end ?? fType.span.end),
    };
    fields.push(field);
    if (isKey) keys.push(field);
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
    ...(keys.length > 0 ? { keys } : {}),
    ...(indexes.length > 0 ? { indexes } : {}),
    ...(acyclics.length > 0 ? { acyclics } : {}),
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
      const fStart = p.peek().span.start;
      let isGhost = false;
      if (!p.atFieldColonAhead() && p.matchKw('ghost')) {
        isGhost = true;
      }
      let mutability: 'static' | 'var' | undefined;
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
      const type = parseTypeExpr(p);
      p.expectPunct('=');
      const init = parseExpr(p, true);
      p.matchPunct(',');
      fields.push({
        ...(isGhost ? { isGhost: true } : {}),
        ...(mutability !== undefined ? { mutability, explicitMutability } : {}),
        name: fName,
        type,
        init,
        span: makeSpan(fStart, init.span.end),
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
