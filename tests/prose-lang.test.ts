import { describe, expect, test } from 'bun:test';
import { diffPrograms } from '../src/core/diff.ts';
import { checkFile, checkProgram, format, lex, parse } from '../src/core/index.ts';
import { parseProseReferences } from '../src/core/prose/index.ts';
import { KEYWORD_LIST } from '../src/core/tokens.ts';
import { makeSpan } from '../src/core/diagnostics.ts';

function parseOrThrow(src: string, file = 'sample.canon') {
  const res = parse(src, file);
  expect(res.diagnostics.filter(d => d.severity === 'error')).toEqual([]);
  expect(res.ast).not.toBeNull();
  return res.ast!;
}

describe('Track 1A: section headings, prose blocks, formatter, diff, and reference checking', () => {
  test('KEYWORD_LIST remains at 115 keywords', () => {
    expect(KEYWORD_LIST.length).toBe(115);
  });

  test('lexes and parses top-level #, ##, ### section headings', () => {
    const src = `canon 1.0

area doc_demo

# Top Section

## Sub Section

### Detail Section

pub const MAX: Int = 1
`;
    const ast = parseOrThrow(src, 'doc_demo.canon');
    const sections = ast.decls.filter(d => d.kind === 'SectionDecl');
    expect(sections).toHaveLength(3);
    expect(sections.map(s => [s.depth, s.title])).toEqual([
      [1, 'Top Section'],
      [2, 'Sub Section'],
      [3, 'Detail Section'],
    ]);
  });

  test('rejects ####, empty heading, missing space, mid-line #, and pub # with E101', () => {
    const badCases = [
      'canon 1.0\n\narea a\n\n#### Too Deep\n',
      'canon 1.0\n\narea a\n\n#   \n',
      'canon 1.0\n\narea a\n\n#notitle\n',
      'canon 1.0\n\narea a\n\npub const X: Int = 1 # mid\n',
      'canon 1.0\n\narea a\n\npub # Title\n',
      'canon 1.0\n\narea a\n\nprose {\n  unterminated\n',
    ];
    for (const src of badCases) {
      const res = parse(src, 'a.canon');
      const errors = res.diagnostics.filter(d => d.severity === 'error');
      expect(errors.length).toBeGreaterThan(0);
      expect(errors.some(e => e.code === 'E101')).toBe(true);
    }
  });

  test('keeps prose valid as a contextual identifier outside declaration position', () => {
    const src = `canon 1.0

area prose_ctx

record Note {
  prose: String
}

pub rule read_prose(prose: String) -> String
  because "Contextual prose parameter stays valid."
  = prose
`;
    const ast = parseOrThrow(src, 'prose_ctx.canon');
    const checked = checkFile({ file: 'prose_ctx.canon', ast }, { skipRuntimeChecks: true });
    expect(checked.diagnostics.filter(d => d.severity === 'error')).toEqual([]);
  });

  test('lexes prose blocks with nested JSON braces inside fenced code blocks and inline backticks', () => {
    const src = `canon 1.0

area prose_fence

prose {
  Intro paragraph with \`{inline: "brace"}\`.

  \`\`\`json
  {
    "nested": { "ok": true }
  }
  \`\`\`

  Nested literal { brace } is balanced.
}
`;
    const ast = parseOrThrow(src, 'prose_fence.canon');
    const prose = ast.decls.find(d => d.kind === 'ProseDecl');
    expect(prose).toBeDefined();
    expect(prose?.markdown).toContain('"nested": { "ok": true }');
    expect(prose?.markdown).toContain('Nested literal { brace } is balanced.');
    expect(prose?.markdown.startsWith('Intro paragraph')).toBe(true);
  });

  test('preserves comments between prose keyword and opening brace', () => {
    const src = `canon 1.0

area prose_cmt

prose -- leading comment
{
  Body text.
}
`;
    const lexed = lex(src, 'prose_cmt.canon');
    expect(lexed.diagnostics).toEqual([]);
    expect(lexed.comments.some(c => c.text.includes('leading comment'))).toBe(true);
    expect(lexed.tokens.some(t => t.kind === 'prose_body')).toBe(true);
  });

  test('formatter is idempotent for sections, empty prose, internal prose, and pub prose', () => {
    const src = `canon 1.0

area fmt_prose

# Heading One

prose {}

pub prose {
    Line one.

      Indented line.
}

## Heading Two

prose {
  Hello world.
}
`;
    const ast1 = parseOrThrow(src, 'fmt_prose.canon');
    const out1 = format(ast1);
    const ast2 = parseOrThrow(out1, 'fmt_prose.canon');
    const out2 = format(ast2);
    expect(out2).toBe(out1);
    expect(out1).toContain('# Heading One');
    expect(out1).toContain('prose {}');
    expect(out1).toContain('pub prose {\n  Line one.\n\n    Indented line.\n}');
    expect(out1).toContain('## Heading Two');
  });

  test('parseProseReferences extracts @[...] and @embed(...) while skipping code and plain links', () => {
    const base = makeSpan({ line: 10, col: 1, offset: 100 }, { line: 30, col: 1, offset: 600 });
    const md = [
      'Plain [link](https://example.com) and email a@b.com stay ignored.',
      'Valid: @[Symbol], @[Owner.member], @[area::Symbol], @[area::Owner.member].',
      'Examples: @["example title"], @[other title], @embed(Symbol), @embed(area::Symbol), @embed("example title").',
      'Inline code `@[Ignored]` and `@embed(Ignored)` are skipped.',
      '```',
      '@[FenceIgnored] @embed(FenceIgnored)',
      '```',
    ].join('\n');
    const refs = parseProseReferences(md, base);
    expect(refs.map(r => [r.syntax, r.area ?? '', r.owner ?? '', r.name, r.isExampleTitle])).toEqual([
      ['inline', '', '', 'Symbol', false],
      ['inline', '', 'Owner', 'member', false],
      ['inline', 'area', '', 'Symbol', false],
      ['inline', 'area', 'Owner', 'member', false],
      ['inline', '', '', 'example title', true],
      ['inline', '', '', 'other title', true],
      ['embed', '', '', 'Symbol', false],
      ['embed', 'area', '', 'Symbol', false],
      ['embed', '', '', 'example title', true],
    ]);
  });

  test('checks @[...] and @embed(...) visibility and emits E201, E320, E343 accurately', () => {
    const sharedSrc = `canon 1.0

area shared_defs

pub const LIMIT: Int = 10
`;
    const mainSrc = `canon 1.0

area prose_check
  reads shared_defs

pub const LOCAL_MAX: Int = 5

pub record Account {
  id: String
  secret: String
}

pub entity Ledger {
  key id: String
  ghost audit_note: String = ""
}

pub view PublicAccount of Account because "Exposes only public id field." {
  keep id
  drop secret
}

rule helper_priv(x: Int) -> Int
  because "Private helper rule."
  = x + 1

ghost rule helper_ghost(x: Int) -> Int
  because "Ghost helper rule."
  = x + 2

example "pub ok"
  because "References only public const."
{
  expect LOCAL_MAX == 5
}

example "priv ex"
  because "References private helper."
{
  expect helper_priv(1) == 2
}

example "ghost ex"
  because "References ghost helper."
{
  expect helper_ghost(1) == 3
}

prose {
  Internal prose may reference @[helper_priv], @[helper_ghost], @[PublicAccount.secret], @["ghost ex"], and @[shared_defs::LIMIT].
}

pub prose {
  Valid: @[LOCAL_MAX], @[shared_defs::LIMIT], @[PublicAccount.id], @["pub ok"], @embed("pub ok").
  Missing: @[MissingThing].
  Ghost: @[helper_ghost], @[Ledger.audit_note], @embed("ghost ex").
  Private: @[helper_priv], @[PublicAccount.secret], @["priv ex"].
}
`;
    const sharedAst = parseOrThrow(sharedSrc, 'shared_defs.canon');
    const mainAst = parseOrThrow(mainSrc, 'prose_check.canon');
    const res = checkProgram(
      [
        { file: 'shared_defs.canon', ast: sharedAst },
        { file: 'prose_check.canon', ast: mainAst },
      ],
      { skipRuntimeChecks: true },
    );
    const errors = res.diagnostics.filter(d => d.severity === 'error');
    const countByCode = (code: string) => errors.filter(e => e.code === code).length;
    expect(countByCode('E201')).toBe(1);
    expect(countByCode('E320')).toBe(3);
    expect(countByCode('E343')).toBe(3);
  });

  test('diff ignores added/edited sections and prose blocks as non-semantic doc changes', () => {
    const baseSrc = `canon 1.0

area diff_doc

pub const X: Int = 1
`;
    const headSrc = `canon 1.0

area diff_doc

# Overview

prose {
  Updated documentation explaining @[X].
}

pub const X: Int = 1
`;
    const baseCheck = checkFile({ file: 'diff_doc.canon', ast: parseOrThrow(baseSrc, 'diff_doc.canon') }, { skipRuntimeChecks: true });
    const headCheck = checkFile({ file: 'diff_doc.canon', ast: parseOrThrow(headSrc, 'diff_doc.canon') }, { skipRuntimeChecks: true });
    const diff = diffPrograms(baseCheck.program, headCheck.program);
    expect(diff.changed_symbols).toEqual([]);
  });
});
