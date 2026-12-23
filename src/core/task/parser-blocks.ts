import { makeDiagnostic, makeSpan, type Diagnostic, type Span } from '../diagnostics.ts';
import type { Token } from '../tokens.ts';
import {
  TASK_DECL_KINDS,
  type AllowCodeItem,
  type AllowSpecItem,
  type ReproEntry,
  type ReproTarget,
  type TaskExpectDiffBlock,
  type TaskScopeBlock,
  type TaskSpecDeclKind,
  type TaskSymbolRef,
  type TaskVerifyBlock,
} from './types.ts';

export class TaskCursor {
  readonly tokens: readonly Token[];
  readonly file: string;
  readonly diags: Diagnostic[] = [];
  idx = 0;

  constructor(tokens: readonly Token[], file: string) {
    this.tokens = tokens;
    this.file = file;
  }

  peek(offset = 0): Token {
    return this.tokens[Math.min(this.idx + offset, this.tokens.length - 1)]!;
  }

  atEof(): boolean {
    return this.peek().kind === 'eof';
  }

  advance(): Token {
    const t = this.peek();
    if (t.kind !== 'eof') this.idx += 1;
    return t;
  }

  err(span: Span, message: string): void {
    this.diags.push(makeDiagnostic('E703', this.file, span, message));
  }

  matchText(text: string): Token | null {
    const t = this.peek();
    if (t.text === text && t.kind !== 'string' && t.kind !== 'eof') {
      this.idx += 1;
      return t;
    }
    return null;
  }

  expectText(text: string, what?: string): Token | null {
    const hit = this.matchText(text);
    if (hit !== null) return hit;
    const t = this.peek();
    this.err(t.span, `Expected ${what ?? `"${text}"`}, got "${t.text || '<eof>'}".`);
    return null;
  }

  expectWord(what: string): Token | null {
    const t = this.peek();
    if (t.kind === 'ident' || t.kind === 'kw') {
      this.idx += 1;
      return t;
    }
    this.err(t.span, `Expected ${what}, got "${t.text || '<eof>'}".`);
    return null;
  }

  expectString(what: string): Token | null {
    const t = this.peek();
    if (t.kind === 'string') {
      this.idx += 1;
      return t;
    }
    this.err(t.span, `Expected ${what} string literal, got "${t.text || '<eof>'}".`);
    return null;
  }

  expectBool(key: string): boolean | null {
    const t = this.peek();
    if (t.kind === 'kw' && (t.text === 'true' || t.text === 'false')) {
      this.idx += 1;
      return t.text === 'true';
    }
    this.err(t.span, `Expected Bool (true or false) for "${key}", got "${t.text || '<eof>'}".`);
    return null;
  }

  recoverToLineOrBrace(startLine: number): void {
    while (!this.atEof()) {
      const t = this.peek();
      if (t.text === '}' || t.span.start.line > startLine) break;
      this.advance();
    }
  }
}

export function parseTaskList<T>(c: TaskCursor, parseItem: () => T | null): T[] {
  const open = c.expectText('[');
  if (open === null) return [];
  const items: T[] = [];
  while (!c.atEof() && c.peek().text !== ']') {
    const beforeIdx = c.idx;
    const item = parseItem();
    if (item !== null) items.push(item);
    if (c.matchText(',') !== null) continue;
    if (c.peek().text === ']') break;
    if (c.idx === beforeIdx) {
      c.err(c.peek().span, `Unexpected token "${c.peek().text}" inside list.`);
      c.advance();
      continue;
    }
    const prevEndLine = c.tokens[c.idx - 1]!.span.end.line;
    if (c.peek().span.start.line === prevEndLine) {
      c.err(c.peek().span, `Expected "," or "]" in list, got "${c.peek().text}".`);
      break;
    }
  }
  c.expectText(']');
  return items;
}

function parseWordOrQuoted(c: TaskCursor, what: string): { text: string; isQuotedName: boolean; span: Span } | null {
  const tok = c.peek();
  if (tok.kind === 'string') {
    c.advance();
    return { text: tok.value ?? '', isQuotedName: true, span: tok.span };
  }
  const word = c.expectWord(what);
  return word === null ? null : { text: word.text, isQuotedName: false, span: word.span };
}

export function parseSymbolRef(c: TaskCursor): TaskSymbolRef | null {
  const areaTok = c.expectWord('area name');
  if (areaTok === null || c.expectText('::') === null) return null;
  const sym = parseWordOrQuoted(c, 'symbol name');
  if (sym === null) return null;
  return { area: areaTok.text, symbol: sym.text, isQuotedName: sym.isQuotedName, span: makeSpan(areaTok.span.start, sym.span.end) };
}

function parseAllowSpecItem(c: TaskCursor): AllowSpecItem | null {
  const plus = c.matchText('+');
  if (plus === null) {
    const ref = parseSymbolRef(c);
    return ref === null ? null : { kind: 'symbol', add: false, ...ref };
  }
  const first = c.expectWord('declaration kind or area name');
  if (first === null) return null;
  if (c.matchText('::') !== null) {
    const sym = parseWordOrQuoted(c, 'symbol name');
    if (sym === null) return null;
    return {
      kind: 'symbol',
      add: true,
      area: first.text,
      symbol: sym.text,
      isQuotedName: sym.isQuotedName,
      span: makeSpan(plus.span.start, sym.span.end),
    };
  }
  if (!TASK_DECL_KINDS.has(first.text) || first.text === 'area_header') {
    c.err(first.span, `Invalid declaration kind "+${first.text}" in allow_spec.`);
    return null;
  }
  const declKind = first.text as TaskSpecDeclKind;
  const areaTok = c.expectWord('area name');
  if (areaTok === null) return null;
  if (c.matchText('::') !== null) {
    const sym = parseWordOrQuoted(c, 'symbol name');
    if (sym === null) return null;
    return {
      kind: 'symbol',
      add: true,
      declKind,
      area: areaTok.text,
      symbol: sym.text,
      isQuotedName: sym.isQuotedName,
      span: makeSpan(plus.span.start, sym.span.end),
    };
  }
  return { kind: 'add_kind', declKind, area: areaTok.text, span: makeSpan(plus.span.start, areaTok.span.end) };
}

function parseAllowCodeItem(c: TaskCursor): AllowCodeItem | null {
  const t = c.peek();
  if (t.kind === 'string') {
    c.advance();
    const pat = t.value ?? '';
    if (pat.trim().length === 0) {
      c.err(t.span, 'allow_code pattern string cannot be empty.');
      return null;
    }
    return { kind: 'pattern', pattern: pat, span: t.span };
  }
  if (t.text === 'owns') {
    c.advance();
    if (c.expectText('(') === null) return null;
    const areaTok = c.expectWord('area name');
    const close = c.expectText(')');
    if (areaTok === null || close === null) return null;
    return { kind: 'owns', area: areaTok.text, span: makeSpan(t.span.start, close.span.end) };
  }
  c.err(t.span, `Expected owns(<area>) or path glob string in allow_code, got "${t.text || '<eof>'}".`);
  c.advance();
  return null;
}

export function parseScopeBlock(c: TaskCursor): TaskScopeBlock {
  const open = c.expectText('{');
  const seen = new Set<string>();
  let allowSpecExplicit = false;
  let allowSpec: AllowSpecItem[] = [];
  let allowCode: AllowCodeItem[] = [];
  while (!c.atEof() && c.peek().text !== '}') {
    const keyTok = c.expectWord('scope field');
    if (keyTok === null) {
      c.recoverToLineOrBrace(c.peek().span.start.line);
      continue;
    }
    if (seen.has(keyTok.text)) c.err(keyTok.span, `Duplicate "${keyTok.text}" field in scope block.`);
    seen.add(keyTok.text);
    c.expectText(':');
    if (keyTok.text === 'allow_spec') {
      allowSpecExplicit = true;
      allowSpec = parseTaskList(c, () => parseAllowSpecItem(c));
    } else if (keyTok.text === 'allow_code') allowCode = parseTaskList(c, () => parseAllowCodeItem(c));
    else {
      c.err(keyTok.span, `Unknown field "${keyTok.text}" in scope block.`);
      c.recoverToLineOrBrace(keyTok.span.start.line);
    }
  }
  const close = c.expectText('}');
  return { allowSpecExplicit, allowSpec, allowCode, span: open && close ? makeSpan(open.span.start, close.span.end) : c.peek().span };
}

function parseReproTarget(c: TaskCursor, allowUnparenAdapter: boolean): { target: ReproTarget; endPos: Span['end'] } | null {
  const targetTok = c.peek();
  if (targetTok.text === 'spec') {
    c.advance();
    return { target: { kind: 'spec' }, endPos: targetTok.span.end };
  }
  if (targetTok.text === 'binds') {
    c.advance();
    return { target: { kind: 'binds', span: targetTok.span }, endPos: targetTok.span.end };
  }
  if (targetTok.text === 'adapter') {
    c.advance();
    if (allowUnparenAdapter && c.peek().kind === 'string') {
      const idTok = c.expectString('adapter id');
      if (idTok === null) return null;
      return {
        target: { kind: 'adapter', adapterId: idTok.value ?? '', span: makeSpan(targetTok.span.start, idTok.span.end) },
        endPos: idTok.span.end,
      };
    }
    if (c.expectText('(') === null) return null;
    const idTok = c.expectString('adapter id');
    const close = c.expectText(')');
    if (idTok === null || close === null) return null;
    return {
      target: { kind: 'adapter', adapterId: idTok.value ?? '', span: makeSpan(targetTok.span.start, close.span.end) },
      endPos: close.span.end,
    };
  }
  c.err(targetTok.span, `Expected "spec", "binds", or adapter("<id>") after "on", got "${targetTok.text}".`);
  return null;
}

export function parseReproBlock(c: TaskCursor): { entries: ReproEntry[]; span: Span } {
  const open = c.expectText('{');
  const entries: ReproEntry[] = [];
  while (!c.atEof() && c.peek().text !== '}') {
    const head = c.peek();
    if (head.text === 'law' && head.kind !== 'string') {
      const kw = c.advance();
      const areaTok = c.expectWord('area name');
      if (areaTok === null || c.expectText('::') === null) {
        c.recoverToLineOrBrace(kw.span.start.line);
        continue;
      }
      const lawTok = c.expectWord('law name');
      if (lawTok === null || c.expectText('witness', '"witness"') === null) {
        c.recoverToLineOrBrace(kw.span.start.line);
        continue;
      }
      const witnessTok = c.expectString('witness path');
      if (witnessTok === null || c.expectText('on') === null) {
        c.recoverToLineOrBrace(kw.span.start.line);
        continue;
      }
      const parsedTarget = parseReproTarget(c, true);
      if (parsedTarget === null) {
        c.recoverToLineOrBrace(kw.span.start.line);
        continue;
      }
      entries.push({
        kind: 'law',
        area: areaTok.text,
        lawName: lawTok.text,
        witnessPath: witnessTok.value ?? '',
        target: parsedTarget.target,
        span: makeSpan(kw.span.start, parsedTarget.endPos),
      });
      continue;
    }

    const kw = c.expectText('example', '"example" or "law"');
    if (kw === null) {
      c.recoverToLineOrBrace(c.peek().span.start.line);
      continue;
    }
    const areaTok = c.expectWord('area name');
    if (areaTok === null || c.expectText('::') === null) {
      c.recoverToLineOrBrace(kw.span.start.line);
      continue;
    }
    const nameTok = c.expectString('example name');
    if (nameTok === null || c.expectText('on') === null) {
      c.recoverToLineOrBrace(kw.span.start.line);
      continue;
    }
    const parsedTarget = parseReproTarget(c, false);
    if (parsedTarget === null) {
      c.recoverToLineOrBrace(kw.span.start.line);
      continue;
    }
    entries.push({
      area: areaTok.text,
      exampleName: nameTok.value ?? '',
      target: parsedTarget.target,
      span: makeSpan(kw.span.start, parsedTarget.endPos),
    });
  }
  const close = c.expectText('}');
  return { entries, span: open && close ? makeSpan(open.span.start, close.span.end) : c.peek().span };
}

export function parseExpectDiffBlock(c: TaskCursor): TaskExpectDiffBlock {
  const open = c.expectText('{');
  const seen = new Set<string>();
  const out = {
    mustModify: [] as TaskSymbolRef[],
    mustAdd: [] as TaskSymbolRef[],
    mustReuse: [] as TaskSymbolRef[],
    preserveLaws: true,
    preserveInvariants: true,
    preserveExamples: true,
    noWildcardAbsorptions: true,
    forbidReimplementation: true,
    allowWeaken: [] as TaskSymbolRef[],
  };
  while (!c.atEof() && c.peek().text !== '}') {
    const keyTok = c.expectWord('expect_diff field');
    if (keyTok === null) {
      c.recoverToLineOrBrace(c.peek().span.start.line);
      continue;
    }
    if (seen.has(keyTok.text)) c.err(keyTok.span, `Duplicate "${keyTok.text}" field in expect_diff block.`);
    seen.add(keyTok.text);
    c.expectText(':');
    switch (keyTok.text) {
      case 'must_modify':
        out.mustModify = parseTaskList(c, () => parseSymbolRef(c));
        break;
      case 'must_add':
        out.mustAdd = parseTaskList(c, () => parseSymbolRef(c));
        break;
      case 'must_reuse':
        out.mustReuse = parseTaskList(c, () => parseSymbolRef(c));
        break;
      case 'allow_weaken':
        out.allowWeaken = parseTaskList(c, () => parseSymbolRef(c));
        break;
      case 'preserve_laws':
        out.preserveLaws = c.expectBool(keyTok.text) ?? out.preserveLaws;
        break;
      case 'preserve_invariants':
        out.preserveInvariants = c.expectBool(keyTok.text) ?? out.preserveInvariants;
        break;
      case 'preserve_examples':
        out.preserveExamples = c.expectBool(keyTok.text) ?? out.preserveExamples;
        break;
      case 'no_wildcard_absorptions':
        out.noWildcardAbsorptions = c.expectBool(keyTok.text) ?? out.noWildcardAbsorptions;
        break;
      case 'forbid_reimplementation':
        out.forbidReimplementation = c.expectBool(keyTok.text) ?? out.forbidReimplementation;
        break;
      default:
        c.err(keyTok.span, `Unknown field "${keyTok.text}" in expect_diff block.`);
        c.recoverToLineOrBrace(keyTok.span.start.line);
        break;
    }
  }
  const close = c.expectText('}');
  return { ...out, span: open && close ? makeSpan(open.span.start, close.span.end) : c.peek().span };
}

export function parseVerifyBlock(c: TaskCursor): TaskVerifyBlock {
  const open = c.expectText('{');
  const seen = new Set<string>();
  let areas: string[] | undefined;
  let concurrency = false;
  let draft = false;
  let allowHoles = false;
  while (!c.atEof() && c.peek().text !== '}') {
    const keyTok = c.expectWord('verify field');
    if (keyTok === null) {
      c.recoverToLineOrBrace(c.peek().span.start.line);
      continue;
    }
    if (seen.has(keyTok.text)) c.err(keyTok.span, `Duplicate "${keyTok.text}" field in verify block.`);
    seen.add(keyTok.text);
    c.expectText(':');
    if (keyTok.text === 'areas') areas = parseTaskList(c, () => c.expectWord('area name')?.text ?? null);
    else if (keyTok.text === 'concurrency') concurrency = c.expectBool('concurrency') ?? false;
    else if (keyTok.text === 'draft') draft = c.expectBool('draft') ?? false;
    else if (keyTok.text === 'allow_holes') allowHoles = c.expectBool('allow_holes') ?? false;
    else {
      c.err(keyTok.span, `Unknown field "${keyTok.text}" in verify block (expected "areas", "concurrency", "draft", or "allow_holes").`);
      c.recoverToLineOrBrace(keyTok.span.start.line);
    }
  }
  const close = c.expectText('}');
  return {
    ...(areas !== undefined ? { areas } : {}),
    concurrency,
    draft,
    ...(allowHoles ? { allowHoles: true } : {}),
    span: open && close ? makeSpan(open.span.start, close.span.end) : c.peek().span,
  };
}
