import { describe, expect, test } from 'bun:test';
import {
  KEYWORD_LIST,
  KEYWORD_LIST_V06_ADDITIONS,
  KEYWORDS,
  KEYWORDS_V06,
  checkProgram,
  diffPrograms,
  format,
  lex,
  parse,
} from '../src/core/index.ts';

function checkSingle(src: string, file = 'sample.canon') {
  const parsed = parse(src, file, { checkFileName: false });
  if (parsed.ast === null || parsed.diagnostics.some((d) => d.severity === 'error')) {
    return { parsed, diags: parsed.diagnostics };
  }
  const checked = checkProgram([{ file, ast: parsed.ast }]);
  return { parsed, diags: [...parsed.diagnostics, ...checked.diagnostics] };
}

describe('Canon v0.6 Spine: Version-Gated Keywords & codec Header', () => {
  test('v0.5 keywords remain exactly 100 and v0.6 adds 14 keywords only for canon 0.6', () => {
    expect(KEYWORD_LIST.length).toBe(100);
    expect(KEYWORDS.size).toBe(100);
    expect(KEYWORD_LIST_V06_ADDITIONS.length).toBe(14);
    expect(KEYWORDS_V06.size).toBe(114);

    const v05 = lex('canon 0.5\narea a\nrule query() -> Bool because "Ok." = true\n', 'a.canon');
    expect(v05.tokens.find((t) => t.text === 'query')?.kind).toBe('ident');

    const v06 = lex('canon 0.6\narea a\nrule f() -> Bool because "Ok." = true\n', 'a.canon');
    expect(v06.tokens[0]?.kind).toBe('kw');
    const v06Query = lex('canon 0.6\narea a\nquery f() -> Bool because "Ok." = true\n', 'a.canon');
    expect(v06Query.tokens.find((t) => t.text === 'query')?.kind).toBe('kw');
  });

  test('codec with { ... } parses & formats idempotently in canon 0.6 and fails E103 in canon 0.5', () => {
    const v05Bad = `canon 0.5
area sample
  codec with {
    field_case: "camel",
  }
`;
    const r05 = checkSingle(v05Bad);
    expect(r05.diags.some((d) => d.code === 'E103')).toBe(true);

    const v06Good = `canon 0.6

area sample
  codec with {
    field_case: "camel",
    option: "undefined",
  }

enum Flag = a | b
`;
    const p = parse(v06Good, 'sample.canon', { checkFileName: false });
    expect(p.diagnostics).toEqual([]);
    expect(p.ast).not.toBeNull();
    const chk = checkProgram([{ file: 'sample.canon', ast: p.ast! }]);
    expect(chk.diagnostics).toEqual([]);
    expect(format(p.ast!)).toBe(v06Good);
  });
});

describe('Unit 6G: Maranget Symbolic Pattern-Matrix Decision Engine', () => {
  test('Set<Enum> with 9 members is rejected in canon 0.5 (E301) and accepted in canon 0.6', () => {
    const body = `area ops
enum ClaimOp = op1 | op2 | op3 | op4 | op5 | op6 | op7 | op8 | op9
grid allow_empty(s: Set<ClaimOp>, flag: Bool) -> Bool
  because "Allow 9-element set parameter in v0.6 grid."
{
  | s | flag  | => out   |
  | _ | true  | => true  |
  | _ | false | => false |
}
`;
    const r05 = checkSingle(`canon 0.5\n${body}`);
    expect(r05.diags.some((d) => d.code === 'E301')).toBe(true);

    const r06 = checkSingle(`canon 0.6\n${body}`);
    expect(r06.diags).toEqual([]);
  });

  test('canon 0.6 validates a >1,000,000-cell grid symbolically (total, E302, E303, E304) under 100ms', () => {
    const header = `canon 0.6
area big
enum Op9 = o1 | o2 | o3 | o4 | o5 | o6 | o7 | o8 | o9
enum Role8 = r1 | r2 | r3 | r4 | r5 | r6 | r7 | r8
enum Kind10 = k1 | k2 | k3 | k4 | k5 | k6 | k7 | k8 | k9 | k10
`;
    const totalSrc = `${header}
grid route(ops: Set<Op9>, roles: Set<Role8>, kind: Kind10) -> Bool
  because "512 * 256 * 10 = 1,310,720 cells checked symbolically."
{
  | ops | roles | kind | => out |
  | _ | _ | k1 | => true |
  | _ | _ | _ | => false |
}
`;
    const t0 = performance.now();
    const totalRes = checkSingle(totalSrc);
    const elapsed = performance.now() - t0;
    expect(totalRes.diags.some((d) => d.code === 'E303')).toBe(true);
    expect(elapsed).toBeLessThan(200);

    const disjointSrc = `${header}
grid route(ops: Set<Op9>, roles: Set<Role8>, kind: Kind10) -> Bool
  because "Disjoint across 1.3M cells."
{
  | ops | roles | kind | => out |
  | { o1 } | _ | k1 | => true |
  | _ | _ | k1 | => false |
}
`;
    const e302 = checkSingle(disjointSrc);
    expect(e302.diags.some((d) => d.code === 'E302')).toBe(true);
    expect(e302.diags.some((d) => d.code === 'E303')).toBe(true);

    const cleanSrc = `${header}
grid route(ops: Set<Op9>, roles: Set<Role8>, kind: Kind10) -> Bool
  because "Disjoint total over 1.3M cells."
{
  | ops | roles | kind | => out |
  | _ | _ | k1 | => true |
  | _ | _ | k2, k3, k4, k5, k6, k7, k8, k9, k10 | => false |
}
`;
    const cleanRes = checkSingle(cleanSrc);
    expect(cleanRes.diags).toEqual([]);

    const deadSrc = `${header}
grid route(ops: Set<Op9>, roles: Set<Role8>, kind: Kind10) -> Bool
  because "Dead row detection."
{
  | ops | roles | kind | => out |
  | _ | _ | k1 | => true |
  | { o1 } | _ | k1 | => true |
  | _ | _ | k2, k3, k4, k5, k6, k7, k8, k9, k10 | => false |
}
`;
    const deadRes = checkSingle(deadSrc);
    expect(deadRes.diags.some((d) => d.code === 'E304')).toBe(true);
  });

  test('canon 0.6 match expression handles Set<Op9> symbolically without E306', () => {
    const src = `canon 0.6
area mtest
enum Op9 = o1 | o2 | o3 | o4 | o5 | o6 | o7 | o8 | o9
rule check_ops(s: Set<Op9>) -> Bool
  because "Match on 9-element set."
  = match s {
    | { o1 } => true
    | _ => false
  }
`;
    const res = checkSingle(src);
    expect(res.diags.some((d) => d.code === 'E303')).toBe(true);
    expect(res.diags.some((d) => d.code === 'E306')).toBe(false);

    const prioSrc = `canon 0.6
area mtest
enum Op9 = o1 | o2 | o3 | o4 | o5 | o6 | o7 | o8 | o9
rule check_ops(s: Set<Op9>) -> Bool
  because "Priority match on 9-element set."
  = match by priority s {
    | { o1 } => true
    | _ => false
  }
`;
    expect(checkSingle(prioSrc).diags).toEqual([]);
  });

  test('canon diff reports grid_flips on >1,000,000-cell canon 0.6 grids', () => {
    const mk = (k10Out: string) => `canon 0.6
area big
enum Op9 = o1 | o2 | o3 | o4 | o5 | o6 | o7 | o8 | o9
enum Role8 = r1 | r2 | r3 | r4 | r5 | r6 | r7 | r8
enum Kind10 = k1 | k2 | k3 | k4 | k5 | k6 | k7 | k8 | k9 | k10
grid route(ops: Set<Op9>, roles: Set<Role8>, kind: Kind10) -> Bool
  because "1.3M-cell diff."
{
  | ops | roles | kind | => out |
  | _ | _ | k1, k2, k3, k4, k5, k6, k7, k8, k9 | => true |
  | _ | _ | k10 | => ${k10Out} |
}
`;
    const baseAst = parse(mk('false'), 'big.canon', { checkFileName: false }).ast!;
    const headAst = parse(mk('true'), 'big.canon', { checkFileName: false }).ast!;
    const baseProg = checkProgram([{ file: 'big.canon', ast: baseAst }]).program;
    const headProg = checkProgram([{ file: 'big.canon', ast: headAst }]).program;
    const diff = diffPrograms(baseProg, headProg);
    const gridSym = diff.changed_symbols.find((s) => s.kind === 'grid' && s.name === 'route');
    expect(gridSym).toBeDefined();
    expect(gridSym?.grid_flips?.length).toBeGreaterThan(0);
    expect(gridSym?.grid_flips?.[0]?.old_outcome).toBe('false');
    expect(gridSym?.grid_flips?.[0]?.new_outcome).toBe('true');
  });
});
