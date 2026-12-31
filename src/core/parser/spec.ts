import type { Decl, IdentNode, SpecFile, UseDecl } from '../ast.ts';
import { makeSpan } from '../diagnostics.ts';
import { parseActionDecl } from './decls-actions.ts';
import { parseCheckDecl, parseEffectDecl, parseQueryDecl } from './decls-callable-v06.ts';
import { parseExampleDecl } from './decls-examples.ts';
import { parseLawDecl, parseSweepDecl } from './decls-laws.ts';
import { parseAssumeDecl, parseGridDecl, parseInvariantDecl, parseRuleDecl } from './decls-rules.ts';
import {
  parseAtomDecl,
  parseEntityDecl,
  parseEnumDecl,
  parseLatticeDecl,
  parseRecordDecl,
  parseStateDecl,
  parseTypeDecl,
} from './decls-types.ts';
import { parseExternFnDecl } from './decls-extern.ts';
import { parsePortDecl } from './decls-port.ts';
import { parseProseDecl, parseSectionDecl } from './decls-prose.ts';
import { parseConstDecl, parseMixinDecl, parseViewDecl, parseWorkflowDecl } from './decls-v010.ts';
import { parseAreaHeader, parseUseDecl, parseVersionHeader } from './header.ts';
import type { ParserCursor } from './state.ts';
import { parseOptionalTypeParams } from './types.ts';

const DECL_START_KEYWORDS = new Set([
  'lattice',
  'enum',
  'opaque',
  'rec',
  'record',
  'type',
  'atom',
  'entity',
  'state',
  'assume',
  'invariant',
  'ghost',
  'rule',
  'grid',
  'check',
  'effect',
  'query',
  'env',
  'action',
  'law',
  'sweep',
  'example',
]);

function synchronizeTopLevel(p: ParserCursor): void {
  while (!p.atEof()) {
    const tok = p.peek();
    if (
      (tok.kind === 'kw' && (DECL_START_KEYWORDS.has(tok.text) || tok.text === 'use')) ||
      tok.kind === 'section' ||
      (tok.kind === 'ident' && (tok.text === 'pub' || tok.text === 'const' || tok.text === 'mixin' || tok.text === 'view' || tok.text === 'workflow' || tok.text === 'prose')) ||
      (tok.kind === 'punct' && tok.text === '@')
    ) {
      return;
    }
    p.advance();
  }
}

export function parseSpecFile(p: ParserCursor, checkFileName: boolean): SpecFile | null {
  const startPos = p.peek().span.start;

  const version = parseVersionHeader(p);
  if (version === null) {
    return null;
  }

  let area;
  if (p.peek().kind === 'ident' && p.peek().text === 'fragment') {
    const fragTok = p.advance();
    if (!p.atKw('area')) {
      const tok = p.peek();
      p.errorAt('E101', tok.span, `Expected "area" after "fragment", got ${p.describeToken(tok)}.`);
      return null;
    }
    area = parseAreaHeader(p, false, { isFragment: true, startPos: fragTok.span.start });
  } else if (!p.atKw('area')) {
    const tok = p.peek();
    p.errorAt('E101', tok.span, `Expected "area" header, got ${p.describeToken(tok)}.`);
    return null;
  } else {
    area = parseAreaHeader(p, checkFileName);
  }
  const uses: UseDecl[] = [];
  while (p.atKw('use')) {
    uses.push(parseUseDecl(p));
  }

  const decls: Decl[] = [];
  while (!p.atEof()) {
    const prevPos = p.pos;
    const decl = parseDecl(p);
    if (decl !== null) {
      decls.push(decl);
    } else {
      synchronizeTopLevel(p);
      if (p.pos === prevPos && !p.atEof()) {
        p.advance();
      }
    }
  }

  const endPos = p.prev().span.end;
  return { kind: 'SpecFile', version, area, uses, decls, comments: p.comments, span: makeSpan(startPos, endPos) };
}

function parseDecl(p: ParserCursor, allowPub = true): Decl | null {
  const tok = p.peek();
  if (tok.kind === 'ident' && tok.text === 'pub') {
    const pubTok = p.advance();
    if (!allowPub) {
      p.errorAt('E101', pubTok.span, 'Duplicate "pub" visibility modifier.');
      return null;
    }
    const inner = parseDecl(p, false);
    if (inner === null) return null;
    if (
      inner.kind === 'StateDecl' ||
      inner.kind === 'AssumeDecl' ||
      inner.kind === 'InvariantDecl' ||
      inner.kind === 'CheckDecl' ||
      inner.kind === 'EffectDecl' ||
      inner.kind === 'LawDecl' ||
      inner.kind === 'SweepDecl' ||
      inner.kind === 'ExampleDecl' ||
      inner.kind === 'SectionDecl'
    ) {
      p.errorAt(
        'E101',
        pubTok.span,
        `"pub" visibility modifier is not allowed on ${inner.kind.replace('Decl', '').toLowerCase()} declarations.`,
      );
      return null;
    }
    return { ...inner, isPub: true, span: makeSpan(pubTok.span.start, inner.span.end) };
  }
  if (tok.kind === 'section') {
    return parseSectionDecl(p);
  }
  if (tok.kind === 'ident' && tok.text === 'prose') {
    return parseProseDecl(p);
  }
  if (tok.kind === 'punct' && tok.text === '@') {
    return parsePrefixedCallableDecl(p);
  }
  if (tok.kind === 'ident' && tok.text === 'const') {
    return parseConstDecl(p);
  }
  if (tok.kind === 'ident' && tok.text === 'mixin') {
    return parseMixinDecl(p);
  }
  if (tok.kind === 'ident' && tok.text === 'view') {
    return parseViewDecl(p);
  }
  if (tok.kind === 'ident' && tok.text === 'workflow') {
    return parseWorkflowDecl(p);
  }
  if (
    (tok.kind === 'ident' && tok.text === 'extern' && p.atKw('fn', 1)) ||
    (tok.kind === 'ident' && tok.text === 'async' && p.peek(1).kind === 'ident' && p.peek(1).text === 'extern' && p.atKw('fn', 2))
  ) {
    return parseExternFnDecl(p);
  }
  if (tok.kind === 'ident' && tok.text === 'port') {
    return parsePortDecl(p);
  }
  if (tok.kind !== 'kw') {
    p.errorAt('E101', tok.span, `Expected top-level declaration, got ${p.describeToken(tok)}.`);
    p.advance();
    return null;
  }

  switch (tok.text) {
    case 'lattice':
      return parseLatticeDecl(p);
    case 'enum':
      return parseEnumDecl(p);
    case 'opaque': {
      const start = p.advance().span.start;
      p.expectKw('type');
      const name = p.expectIdent('pascal', 'Opaque type name');
      const typeParams = parseOptionalTypeParams(p);
      const end = typeParams !== undefined ? p.prev().span.end : name.span.end;
      return {
        kind: 'TypeDecl',
        name,
        ...(typeParams !== undefined ? { typeParams } : {}),
        def: { kind: 'opaque' },
        span: { start, end },
      };
    }
    case 'rec': {
      const recStart = p.advance().span.start;
      if (p.atKw('record')) return parseRecordDecl(p, recStart);
      if (p.atKw('type')) return parseTypeDecl(p, recStart);
      if (p.atKw('rule')) return parseRuleDecl(p, recStart);
      const next = p.peek();
      p.errorAt('E101', next.span, `Expected "record", "type", or "rule" after "rec", got ${p.describeToken(next)}.`);
      return null;
    }
    case 'record':
      return parseRecordDecl(p);
    case 'type':
      return parseTypeDecl(p);
    case 'atom':
      return parseAtomDecl(p);
    case 'entity':
      return parseEntityDecl(p);
    case 'state':
      return parseStateDecl(p);
    case 'assume':
      return parseAssumeDecl(p);
    case 'invariant':
      return parseInvariantDecl(p);
    case 'rule':
      return parseRuleDecl(p);
    case 'ghost': {
      const ghostStart = p.advance().span.start;
      const recStart = p.atKw('rec') ? p.advance().span.start : undefined;
      if (!p.atKw('rule')) {
        const next = p.peek();
        p.errorAt(
          'E101',
          next.span,
          `Expected ${recStart !== undefined ? '"rule" after "ghost rec"' : '"rule" or "rec rule" after "ghost"'}, got ${p.describeToken(next)}.`,
        );
        return null;
      }
      const rule = parseRuleDecl(p, recStart);
      return { ...rule, isGhost: true, span: makeSpan(ghostStart, rule.span.end) };
    }
    case 'grid':
      return parseGridDecl(p);
    case 'check':
      return parseCheckDecl(p);
    case 'effect':
      return parseEffectDecl(p);
    case 'query':
    case 'env':
      return parsePrefixedCallableDecl(p);
    case 'action':
      return parseActionDecl(p);
    case 'law':
      return parseLawDecl(p);
    case 'sweep':
      return parseSweepDecl(p);
    case 'example':
      return parseExampleDecl(p);
    default:
      p.errorAt('E101', tok.span, `Unexpected keyword "${tok.text}" at top level.`);
      p.advance();
      return null;
  }
}

function parsePrefixedCallableDecl(p: ParserCursor): Decl | null {
  const startPos = p.peek().span.start;
  const isEnv = p.matchKw('env');
  const tags: IdentNode[] = [];
  while (p.matchPunct('@')) {
    tags.push(p.expectIdent('snake', 'Callable tag'));
  }
  if (p.atKw('action')) {
    return parseActionDecl(p, { isEnv, tags, startPos });
  }
  if (p.atKw('query')) {
    return parseQueryDecl(p, { isEnv, tags, startPos });
  }
  const tok = p.peek();
  p.errorAt('E101', tok.span, `Expected "action" or "query" after ${isEnv ? '"env"' : 'tag annotation'}, got ${p.describeToken(tok)}.`);
  return null;
}
