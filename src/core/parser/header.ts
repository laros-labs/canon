import type { AreaClause, AreaHeader, CodecOpts, Endpoint, FieldInit, GlueRoleAst, GlueRoleAstKind, IdentNode, SpecFile, UseDecl } from '../ast.ts';
import { makeSpan, type Position } from '../diagnostics.ts';
import { parseFieldInit } from './expr.ts';
import type { ParserCursor } from './state.ts';
import { parseFnSig, parseIdentList, parseStringList, parseTypeRef } from './types.ts';
import { supportedHeader } from '../canon_core.rules.canon.ts';

function fileStem(path: string): string {
  const normalized = path.replaceAll('\\', '/');
  const base = normalized.slice(normalized.lastIndexOf('/') + 1);
  const dot = base.lastIndexOf('.');
  return dot > 0 ? base.slice(0, dot) : base;
}

export function parseVersionHeader(p: ParserCursor): SpecFile['version'] | null {
  const start = p.peek().span.start;
  if (!p.atKw('canon')) {
    const tok = p.peek();
    p.errorAt('E103', tok.span, `Expected version header "canon 1.0", "canon 0.10", "canon 0.9", or "canon 0.8", got ${p.describeToken(tok)}.`);
    if (tok.kind === 'ident' && tok.text === 'spec' && p.peek(1).kind === 'int') {
      p.advance();
    } else {
      return null;
    }
  } else {
    p.advance();
  }
  const major = p.expectInt();
  p.expectPunct('.');
  const minor = p.expectInt();
  const span = makeSpan(start, minor.span.end);
  if (!supportedHeader('canon', major.raw, minor.raw)) {
    p.errorAt('E103', span, `Unsupported spec version ${major.raw}.${minor.raw}; expected canon 1.0, 0.10, 0.9, or 0.8 (or legacy 0.5–0.7).`);
  }
  return { major: major.value, minor: minor.value, span };
}

export function parseAreaHeader(
  p: ParserCursor,
  checkFileName: boolean,
  fragmentOpts?: { readonly isFragment: true; readonly startPos: Position },
): AreaHeader {
  const startTok = p.expectKw('area');
  const name = p.expectIdent('snake', 'Area name');
  p.areaName = name.name;
  p.backfillAreaOnDiagnostics(name.name);

  if (checkFileName && !fragmentOpts?.isFragment && name.name !== '__error__') {
    const stem = fileStem(p.file);
    if (stem !== name.name) {
      p.errorAt(
        'E105',
        name.span,
        `Area name "${name.name}" does not match filename stem "${stem}".`,
        `Rename file to "${name.name}.canon" or rename the area to "${stem}".`,
      );
    }
  }

  const clauses: AreaClause[] = [];
  while (p.atKw('owns') || p.atKw('guarded') || p.atKw('imports') || p.atKw('reads') || p.atKw('binds') || p.atKw('codec')) {
    const clause = parseAreaClause(p);
    if (fragmentOpts?.isFragment) {
      p.errorAt(
        'E101',
        clause.span,
        `Area header clauses are only allowed on the primary "area ${name.name}" declaration, not on a "fragment area ${name.name}".`,
      );
    } else {
      clauses.push(clause);
    }
  }

  if (fragmentOpts?.isFragment) {
    return { kind: 'AreaHeader', name, isFragment: true, clauses: [], span: makeSpan(fragmentOpts.startPos, name.span.end) };
  }

  const end = clauses.length > 0 ? clauses[clauses.length - 1]!.span.end : name.span.end;
  return { kind: 'AreaHeader', name, clauses, span: makeSpan(startTok.span.start, end) };
}

function parseAreaClause(p: ParserCursor): AreaClause {
  const start = p.peek().span.start;
  const errorClause = (msg: string, fallback: 'owns_code' | 'imports_only'): AreaClause => {
    const tok = p.peek();
    p.errorAt('E101', tok.span, `${msg}, got ${p.describeToken(tok)}.`);
    return fallback === 'owns_code'
      ? { kind: 'owns_code', paths: [], span: makeSpan(start, tok.span.end) }
      : { kind: 'imports_only', areas: [], span: makeSpan(start, tok.span.end) };
  };

  const parseTwoFormClause = (
    headKw: 'owns' | 'imports',
    kw1: string,
    kw2: string,
    make1: () => AreaClause,
    make2: () => AreaClause,
    fallback: 'owns_code' | 'imports_only',
  ): AreaClause => {
    if (p.matchKw(kw1)) return make1();
    if (p.matchKw(kw2)) return make2();
    return errorClause(`Expected "${kw1}" or "${kw2}" after "${headKw}"`, fallback);
  };
  if (p.matchKw('owns')) {
    const next = p.peek();
    if (next.kind === 'ident' && next.text === 'glue') {
      p.advance();
      const paths = parseStringList(p);
      const implTok = p.peek();
      if (implTok.kind === 'ident' && implTok.text === 'implements') {
        p.advance();
      } else {
        p.errorAt('E101', implTok.span, `Expected "implements" after "owns glue" paths, got ${p.describeToken(implTok)}.`);
      }
      const roles = parseGlueRoleList(p);
      return { kind: 'owns_glue', paths, roles, span: makeSpan(start, p.prev().span.end) };
    }
    return parseTwoFormClause(
      'owns',
      'code',
      'enum',
      () => ({ kind: 'owns_code', paths: parseStringList(p), span: makeSpan(start, p.prev().span.end) }),
      () => ({ kind: 'owns_enum', enums: parseIdentList(p, 'pascal', 'Owned enum'), span: makeSpan(start, p.prev().span.end) }),
      'owns_code',
    );
  }
  if (p.matchKw('guarded')) return { kind: 'guarded', paths: parseStringList(p), span: makeSpan(start, p.prev().span.end) };
  if (p.matchKw('imports')) {
    return parseTwoFormClause(
      'imports',
      'only',
      'code',
      () => ({ kind: 'imports_only', areas: parseIdentList(p, 'snake', 'Imported area'), span: makeSpan(start, p.prev().span.end) }),
      () => ({ kind: 'imports_code', areas: parseIdentList(p, 'snake', 'Imported code area'), span: makeSpan(start, p.prev().span.end) }),
      'imports_only',
    );
  }

  if (p.matchKw('reads')) {
    const areas = parseIdentList(p, 'snake', 'Read area');
    return { kind: 'reads', areas, span: makeSpan(start, p.prev().span.end) };
  }

  if (p.matchKw('codec')) {
    const codecOpts = parseCodecOpts(p);
    return { kind: 'codec', codecOpts, span: makeSpan(start, p.prev().span.end) };
  }

  p.expectKw('binds');
  const parseBindTail = () => {
    const forTarget = p.matchKw('for') ? p.expectContextualIdent('snake', 'Target name') : undefined;
    p.expectPunct('=');
    const endpoint = parseEndpoint(p);
    const codecOpts = p.atKw('with') ? parseCodecOpts(p) : undefined;
    return {
      ...(forTarget !== undefined ? { forTarget } : {}),
      endpoint,
      ...(codecOpts !== undefined ? { codecOpts } : {}),
      span: makeSpan(start, p.prev().span.end),
    };
  };
  if (p.matchKw('schema')) {
    const target = parseTypeRef(p, 'pascal');
    return { kind: 'binds_schema', target, ...parseBindTail() };
  }
  if (p.matchKw('fn')) {
    const name = p.expectIdent('snake', 'Bound function');
    const sig = p.atPunct('(') ? parseFnSig(p) : undefined;
    return { kind: 'binds_fn', name, ...(sig !== undefined ? { sig } : {}), ...parseBindTail() };
  }
  if (p.matchKw('adapter')) {
    const name = p.expectIdent('snake', 'Bound adapter');
    return { kind: 'binds_adapter', name, ...parseBindTail() };
  }

  const tok = p.peek();
  p.errorAt('E101', tok.span, `Expected "schema", "fn", or "adapter" after "binds", got ${p.describeToken(tok)}.`);
  return {
    kind: 'binds_adapter',
    name: { name: '__error__', span: tok.span },
    endpoint: { module: { value: '', span: tok.span }, exportName: { name: '', span: tok.span }, span: tok.span },
    span: makeSpan(start, tok.span.end),
  };
}

const CONTEXTUAL_GLUE_ROLES = new Set<GlueRoleAstKind>(['store', 'externs', 'ffi', 'surface', 'port', 'component']);

function parseGlueRoleTarget(p: ParserCursor): string {
  const segs: string[] = [];
  const seps: string[] = [];
  segs.push(p.expectContextualIdent('none', 'Glue role target').name);
  while (p.atPunct('.') || p.atPunct('::')) {
    const sep = p.advance().text;
    seps.push(sep);
    segs.push(p.expectContextualIdent('none', 'Glue role target segment').name);
  }
  let out = segs[0] ?? '';
  for (let i = 0; i < seps.length; i++) {
    out += `${seps[i]}${segs[i + 1] ?? ''}`;
  }
  return out;
}

function parseGlueRole(p: ParserCursor): GlueRoleAst {
  const tok = p.peek();
  if (tok.kind === 'ident' && CONTEXTUAL_GLUE_ROLES.has(tok.text as GlueRoleAstKind)) {
    const roleKind = tok.text as GlueRoleAstKind;
    p.advance();
    if (roleKind === 'port' || roleKind === 'component') {
      p.expectPunct('(');
      const target = parseGlueRoleTarget(p);
      const close = p.expectPunct(')');
      if (target.trim().length === 0) {
        p.errorAt('E101', makeSpan(tok.span.start, close.span.end), `Glue role "${roleKind}" requires a non-empty qualified target.`);
      }
      return { kind: roleKind, target, span: makeSpan(tok.span.start, close.span.end) };
    }
    if (p.atPunct('(')) {
      p.errorAt('E101', p.peek().span, `Glue role "${roleKind}" does not accept a target argument.`);
    }
    return { kind: roleKind, span: tok.span };
  }
  p.errorAt(
    'E101',
    tok.span,
    `Expected glue role (store, externs, ffi, surface, port(Name), or component(Name)), got ${p.describeToken(tok)}.`,
  );
  if (!p.atEof()) p.advance();
  return { kind: 'store', span: tok.span };
}

function parseGlueRoleList(p: ParserCursor): readonly GlueRoleAst[] {
  const roles: GlueRoleAst[] = [];
  roles.push(parseGlueRole(p));
  while (p.matchPunct(',')) {
    roles.push(parseGlueRole(p));
  }
  return roles;
}

function parseEndpoint(p: ParserCursor): Endpoint {
  const mod = p.expectString();
  p.expectPunct('::');
  const exportName = p.expectIdent('none', 'TypeScript export name');
  return { module: mod, exportName, span: makeSpan(mod.span.start, exportName.span.end) };
}

export function parseCodecOpts(p: ParserCursor): CodecOpts {
  const start = p.expectKw('with').span.start;
  p.expectPunct('{');
  const prev = p.inCodecOpts;
  p.inCodecOpts = true;
  let fields: FieldInit[];
  try {
    fields = p.parseDelimited('}', () => parseFieldInit(p), {
      trailingComma: true,
      allowEmpty: false,
      emptyMessage: 'Codec options "with { ... }" cannot be empty.',
    });
  } finally {
    p.inCodecOpts = prev;
  }
  const end = p.expectPunct('}').span.end;
  return { fields, span: makeSpan(start, end) };
}

export function parseUseDecl(p: ParserCursor): UseDecl {
  const start = p.expectKw('use').span.start;
  const area = p.expectIdent('snake', 'Area name');
  p.expectPunct('::');
  let symbols: IdentNode[] = [];
  let braced = false;
  if (p.matchPunct('{')) {
    braced = true;
    symbols = p.parseDelimited('}', () => p.expectIdent('none', 'Imported symbol'), {
      trailingComma: true,
      allowEmpty: false,
      emptyMessage: 'Braced "use" import list cannot be empty.',
    });
    p.expectPunct('}');
  } else {
    symbols.push(p.expectIdent('none', 'Imported symbol'));
  }
  return { kind: 'UseDecl', area, symbols, braced, span: makeSpan(start, p.prev().span.end) };
}
