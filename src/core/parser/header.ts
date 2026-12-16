import type {
  AreaClause,
  AreaHeader,
  CodecOpts,
  Endpoint,
  FieldInit,
  IdentNode,
  SpecFile,
  UseDecl,
} from '../ast.ts';
import { makeSpan, type Position } from '../diagnostics.ts';
import { parseFieldInit } from './expr.ts';
import type { ParserCursor } from './state.ts';
import { parseFnSig, parseIdentList, parseStringList, parseTypeRef } from './types.ts';

const SUPPORTED_MINOR_VERSIONS = new Set(['5', '6', '7', '8']);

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
    p.errorAt(
      'E103',
      tok.span,
      `Expected version header "canon 0.8", got ${p.describeToken(tok)}.`,
    );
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
  if (major.raw !== '0' || !SUPPORTED_MINOR_VERSIONS.has(minor.raw)) {
    p.errorAt(
      'E103',
      span,
      `Unsupported spec version ${major.raw}.${minor.raw}; expected canon 0.8 (or legacy 0.5–0.7).`,
    );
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
  while (
    p.atKw('owns') ||
    p.atKw('guarded') ||
    p.atKw('imports') ||
    p.atKw('reads') ||
    p.atKw('binds') ||
    p.atKw('codec')
  ) {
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
    return {
      kind: 'AreaHeader',
      name,
      isFragment: true,
      clauses: [],
      span: makeSpan(fragmentOpts.startPos, name.span.end),
    };
  }

  const end = clauses.length > 0 ? clauses[clauses.length - 1]!.span.end : name.span.end;
  return {
    kind: 'AreaHeader',
    name,
    clauses,
    span: makeSpan(startTok.span.start, end),
  };
}

function parseAreaClause(p: ParserCursor): AreaClause {
  const start = p.peek().span.start;
  if (p.matchKw('owns')) {
    if (p.matchKw('code')) {
      const paths = parseStringList(p);
      return { kind: 'owns_code', paths, span: makeSpan(start, p.prev().span.end) };
    }
    if (p.matchKw('enum')) {
      const enums = parseIdentList(p, 'pascal', 'Owned enum');
      return { kind: 'owns_enum', enums, span: makeSpan(start, p.prev().span.end) };
    }
    const tok = p.peek();
    p.errorAt(
      'E101',
      tok.span,
      `Expected "code" or "enum" after "owns", got ${p.describeToken(tok)}.`,
    );
    return { kind: 'owns_code', paths: [], span: makeSpan(start, tok.span.end) };
  }

  if (p.matchKw('guarded')) {
    const paths = parseStringList(p);
    return { kind: 'guarded', paths, span: makeSpan(start, p.prev().span.end) };
  }

  if (p.matchKw('imports')) {
    if (p.matchKw('only')) {
      const areas = parseIdentList(p, 'snake', 'Imported area');
      return { kind: 'imports_only', areas, span: makeSpan(start, p.prev().span.end) };
    }
    if (p.matchKw('code')) {
      const areas = parseIdentList(p, 'snake', 'Imported code area');
      return { kind: 'imports_code', areas, span: makeSpan(start, p.prev().span.end) };
    }
    const tok = p.peek();
    p.errorAt(
      'E101',
      tok.span,
      `Expected "only" or "code" after "imports", got ${p.describeToken(tok)}.`,
    );
    return { kind: 'imports_only', areas: [], span: makeSpan(start, tok.span.end) };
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
  const parseForTarget = () =>
    p.matchKw('for') ? p.expectContextualIdent('snake', 'Target name') : undefined;
  if (p.matchKw('schema')) {
    const target = parseTypeRef(p, 'pascal');
    const forTarget = parseForTarget();
    p.expectPunct('=');
    const endpoint = parseEndpoint(p);
    const codecOpts = p.atKw('with') ? parseCodecOpts(p) : undefined;
    return {
      kind: 'binds_schema',
      target,
      ...(forTarget !== undefined ? { forTarget } : {}),
      endpoint,
      ...(codecOpts !== undefined ? { codecOpts } : {}),
      span: makeSpan(start, p.prev().span.end),
    };
  }
  if (p.matchKw('fn')) {
    const name = p.expectIdent('snake', 'Bound function');
    const sig = p.atPunct('(') ? parseFnSig(p) : undefined;
    const forTarget = parseForTarget();
    p.expectPunct('=');
    const endpoint = parseEndpoint(p);
    const codecOpts = p.atKw('with') ? parseCodecOpts(p) : undefined;
    return {
      kind: 'binds_fn',
      name,
      ...(sig !== undefined ? { sig } : {}),
      ...(forTarget !== undefined ? { forTarget } : {}),
      endpoint,
      ...(codecOpts !== undefined ? { codecOpts } : {}),
      span: makeSpan(start, p.prev().span.end),
    };
  }
  if (p.matchKw('adapter')) {
    const name = p.expectIdent('snake', 'Bound adapter');
    const forTarget = parseForTarget();
    p.expectPunct('=');
    const endpoint = parseEndpoint(p);
    const codecOpts = p.atKw('with') ? parseCodecOpts(p) : undefined;
    return {
      kind: 'binds_adapter',
      name,
      ...(forTarget !== undefined ? { forTarget } : {}),
      endpoint,
      ...(codecOpts !== undefined ? { codecOpts } : {}),
      span: makeSpan(start, p.prev().span.end),
    };
  }

  const tok = p.peek();
  p.errorAt(
    'E101',
    tok.span,
    `Expected "schema", "fn", or "adapter" after "binds", got ${p.describeToken(tok)}.`,
  );
  return {
    kind: 'binds_adapter',
    name: { name: '__error__', span: tok.span },
    endpoint: { module: { value: '', span: tok.span }, exportName: { name: '', span: tok.span }, span: tok.span },
    span: makeSpan(start, tok.span.end),
  };
}

function parseEndpoint(p: ParserCursor): Endpoint {
  const mod = p.expectString();
  p.expectPunct('::');
  const exportName = p.expectIdent('none', 'TypeScript export name');
  return {
    module: mod,
    exportName,
    span: makeSpan(mod.span.start, exportName.span.end),
  };
}

function parseCodecOpts(p: ParserCursor): CodecOpts {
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
  return {
    kind: 'UseDecl',
    area,
    symbols,
    braced,
    span: makeSpan(start, p.prev().span.end),
  };
}
