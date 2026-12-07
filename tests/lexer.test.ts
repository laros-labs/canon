import { describe, expect, it } from 'bun:test';
import { KEYWORD_LIST, KEYWORDS, compareCodePoints, lex } from '../src/core/index.ts';

describe('tokens and keywords', () => {
  it('has exactly 100 sorted unique hard-reserved keywords with canon instead of spec', () => {
    expect(KEYWORD_LIST.length).toBe(100);
    expect(KEYWORDS.size).toBe(100);
    const sorted = [...KEYWORD_LIST].sort(compareCodePoints);
    expect([...KEYWORD_LIST]).toEqual(sorted);
    expect(KEYWORDS.has('canon')).toBe(true);
    expect(KEYWORDS.has('spec')).toBe(false);
  });

  it('keeps GenBounds contextual keys and len unreserved', () => {
    for (const word of ['len', 'alphabet', 'ascii_printable', 'utf8', 'digits', 'hex']) {
      expect(KEYWORDS.has(word)).toBe(false);
    }
    const { tokens, diagnostics } = lex('len(digits) + hex', 'test.canon');
    expect(diagnostics).toHaveLength(0);
    expect(tokens.map((t) => [t.kind, t.text])).toEqual([
      ['ident', 'len'],
      ['punct', '('],
      ['ident', 'digits'],
      ['punct', ')'],
      ['punct', '+'],
      ['ident', 'hex'],
      ['eof', ''],
    ]);
  });

  it('orders strings by Unicode scalar code point rather than UTF-16 code units', () => {
    // U+E000 (57344) < U+1F600 (128512) in UTF-32, even though UTF-16 orders 0xE000 > 0xD83D
    expect(compareCodePoints('\uE000', '😀')).toBe(-1);
    expect(compareCodePoints('😀', '\uE000')).toBe(1);
    expect(compareCodePoints('abc', 'abc')).toBe(0);
    expect(compareCodePoints('ab', 'abc')).toBe(-1);
  });
});

describe('lexer', () => {
  it('lexes integer literals as unsigned so x -1 splits minus and 1', () => {
    const { tokens, diagnostics } = lex('x -1 - 2 1_000_000', 'test.canon');
    expect(diagnostics).toHaveLength(0);
    expect(tokens.map((t) => [t.kind, t.text])).toEqual([
      ['ident', 'x'],
      ['punct', '-'],
      ['int', '1'],
      ['punct', '-'],
      ['int', '2'],
      ['int', '1_000_000'],
      ['eof', ''],
    ]);
    expect(tokens[5]?.value).toBe('1000000');
  });

  it('handles string escapes including unicode code points', () => {
    const { tokens, diagnostics } = lex('"hello\\n\\t\\"\\\\\\u{1F600}"', 'test.canon');
    expect(diagnostics).toHaveLength(0);
    expect(tokens[0]?.kind).toBe('string');
    expect(tokens[0]?.value).toBe('hello\n\t"\\\u{1F600}');
  });

  it('captures line and block comments with spans and emits E101 on unterminated block comment', () => {
    const ok = lex('a -- line comment\n/* block /* inner */ b', 'test.canon');
    expect(ok.diagnostics).toHaveLength(0);
    expect(ok.tokens.map((t) => t.text)).toEqual(['a', 'b', '']);
    expect(ok.comments.map((c) => [c.kind, c.text])).toEqual([
      ['line', '-- line comment'],
      ['block', '/* block /* inner */'],
    ]);

    const bad = lex('a /* unterminated', 'test.canon');
    expect(bad.diagnostics.map((d) => d.code)).toEqual(['E101']);
  });

  it('emits E102 on unterminated strings, trailing backslash before newline, surrogates, and invalid escapes', () => {
    const unterm = lex('"abc\n', 'test.canon');
    expect(unterm.diagnostics.map((d) => d.code)).toEqual(['E102']);

    // Trailing \ before \n must NOT swallow the next line into the string
    const trailingSlash = lex('"abc\\\nnext_token', 'test.canon');
    expect(trailingSlash.diagnostics.map((d) => d.code)).toEqual(['E102']);
    expect(trailingSlash.tokens.map((t) => t.text)).toEqual(['next_token', '']);

    const badEsc = lex('"\\q"', 'test.canon');
    expect(badEsc.diagnostics.map((d) => d.code)).toEqual(['E102']);

    const surrogate = lex('"\\u{D800}"', 'test.canon');
    expect(surrogate.diagnostics.map((d) => d.code)).toEqual(['E102']);

    const badUni = lex('"\\u{110000}"', 'test.canon');
    expect(badUni.diagnostics.map((d) => d.code)).toEqual(['E102']);
  });

  it('lexes standalone _ as punct and multi-char operators cleanly', () => {
    const { tokens, diagnostics } = lex('_ :: .. -> => := == != <= >=', 'test.canon');
    expect(diagnostics).toHaveLength(0);
    expect(tokens.slice(0, -1).every((t) => t.kind === 'punct')).toBe(true);
    expect(tokens.slice(0, -1).map((t) => t.text)).toEqual([
      '_',
      '::',
      '..',
      '->',
      '=>',
      ':=',
      '==',
      '!=',
      '<=',
      '>=',
    ]);
  });
});
