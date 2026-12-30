import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import {
  DEFAULT_CANON_CONFIG,
  analyzeCanonSpecHygiene,
  applyHygieneRatchet,
  attachSpecHygieneRatchetKey,
  buildRatchetBaselineFromDiagnostics,
  checkProgram,
  makeDiagnostic,
  parse,
  parseCanonConfig,
  type CanonConfig,
  type CheckedFileInput,
  type Diagnostic,
} from '../src/core/index.ts';
import { evalIrExpr } from '../src/core/eval/ir-exec.ts';
import { canonicalizeIrExpr, inlineLocalPureCalls, ruleBodyToExpr } from '../src/core/ir/egraph-canon.ts';
import { getOrLowerArea } from '../src/core/ir/lower.ts';

const zeroSpan = { start: { line: 1, col: 1, offset: 0 }, end: { line: 1, col: 1, offset: 0 } };
const ROOT = resolve(import.meta.dirname, '..');
const BIN = join(ROOT, 'src', 'cli', 'bin.ts');

function checkSrc(files: Readonly<Record<string, string>>) {
  const inputs: CheckedFileInput[] = Object.entries(files).map(([file, src]) => {
    const res = parse(src, file, { checkFileName: false });
    if (res.ast === null || res.diagnostics.some(d => d.severity === 'error')) {
      throw new Error(`Parse error in ${file}: ${res.diagnostics.map(d => `${d.code}: ${d.message}`).join('; ')}`);
    }
    return { file, ast: res.ast };
  });
  const checked = checkProgram(inputs);
  const errs = checked.diagnostics.filter(d => d.severity === 'error');
  if (errs.length > 0 || checked.program === null) {
    throw new Error(`Check errors: ${errs.map(d => `${d.code}: ${d.message}`).join('; ')}`);
  }
  return checked.program;
}

function runHygiene(files: Readonly<Record<string, string>>, toml = ''): readonly Diagnostic[] {
  const cfg: CanonConfig =
    toml.trim().length > 0
      ? parseCanonConfig(toml)
      : { ...DEFAULT_CANON_CONFIG, hygiene: { ...DEFAULT_CANON_CONFIG.hygiene, spec_strictness: 'warn' } };
  return analyzeCanonSpecHygiene(checkSrc(files), cfg, new Map(Object.entries(files)));
}

function withTemp(prefix: string, files: Readonly<Record<string, string>>, fn: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), `canon-opus-hyg-${prefix}-`));
  try {
    for (const [rel, content] of Object.entries(files)) {
      const abs = join(dir, rel);
      mkdirSync(dirname(abs), { recursive: true });
      writeFileSync(abs, content, 'utf8');
    }
    fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function runCanon(args: readonly string[], cwd: string) {
  return spawnSync('bun', [BIN, ...args], { cwd, encoding: 'utf8', env: { ...process.env, NO_COLOR: '1' } });
}

describe('Opus hygiene audit regressions (#176)', () => {
  test('P1 #1 & #1b: list_comp, list_fold, and list_any preserve bodies (0 false W515, W528, W531)', () => {
    const spec = `canon 1.0
area binders
pub rule comp_a(xs: List<Int>, n: Int) -> Int because "Comp A." = len([x for x in xs where x > n])
pub rule comp_b(xs: List<Int>, n: Int) -> Int because "Comp B." = len([x * 9 for x in xs where x < n + 5])
pub rule fold_a(xs: List<Int>, n: Int) -> Int because "Fold A." = list_fold(xs, n, fn(acc, x) => acc + x)
pub rule fold_b(xs: List<Int>) -> Int because "Fold B." = list_fold(xs, 0, fn(acc, x) => acc * x)
law any_ckv_ok [pure] because "Distinct list_any predicates are not contradictory." {
  for any xs: List<Int>:
    (list_any(xs, fn(x) => x > 0) and not list_any(xs, fn(x) => x < 0)) implies len(xs) >= 1
}
law comp_law_a [pure] because "Comp A law." {
  for any xs: List<Int>, n: Int: comp_a(xs, n) >= 0 and len([x for x in xs where x > n]) >= 0
}
law comp_law_b [pure] because "Comp B law." {
  for any xs: List<Int>, n: Int: comp_b(xs, n) >= 0 and len([x * 9 for x in xs where x < n + 5]) >= 0
}
`;
    const diags = runHygiene({ 'binders.canon': spec }, `[hygiene.clones]\nmin_canon_nodes = 6\n[hygiene.specs]\nstrictness = "warn"\n`);
    expect(diags.filter(d => d.code === 'W515')).toEqual([]);
    expect(diags.filter(d => d.code === 'W528' && d.message.includes('any_ckv_ok'))).toEqual([]);
    expect(diags.filter(d => d.code === 'W531')).toEqual([]);
  });

  test('P1 #2: match arm patterns are preserved (swapped variants & bool args are not W515 clones)', () => {
    const spec = `canon 1.0
area shapes
pub type Shape = | circle(Int) | square(Int)
pub type Pair = | pair(Int, Bool)
pub rule s1(s: Shape) -> Int because "Shape 1." = match s {
  | circle(let k) => k + 1
  | square(let k) => k + 2
}
pub rule s2(s: Shape) -> Int because "Shape 2 swapped." = match s {
  | circle(let k) => k + 2
  | square(let k) => k + 1
}
pub rule p1(p: Pair) -> Int because "Pair true." = match by priority p {
  | pair(let k, true) => k + 10
  | _ => 0
}
pub rule p2(p: Pair) -> Int because "Pair false." = match by priority p {
  | pair(let k, false) => k + 10
  | _ => 0
}
`;
    const diags = runHygiene({ 'shapes.canon': spec }, `[hygiene.clones]\nmin_canon_nodes = 6\n[hygiene.specs]\nstrictness = "warn"\n`);
    expect(diags.filter(d => d.code === 'W515')).toEqual([]);
  });

  test('P1 #3: capture-avoiding beta-inlining makes f(x)=g(x) and m(z)=g(z) alpha-equivalent', () => {
    const spec = `canon 1.0
area cap_inl
pub rule g(y: Int) -> Bool because "Exists helper." = exists(x in [1, 2]: x == y)
pub rule f(x: Int) -> Bool because "Same param name as inner binder." = g(x)
pub rule m(z: Int) -> Bool because "Distinct param name." = g(z)
law law_x [pure] because "Over x." { for any x: Int: f(x) or x > 2 or x < 1 }
law law_z [pure] because "Over z." { for any z: Int: m(z) or z > 2 or z < 1 }
`;
    const prog = checkSrc({ 'cap_inl.canon': spec });
    const ir = getOrLowerArea(prog.areas.get('cap_inl')!, prog);
    const fk = canonicalizeIrExpr(inlineLocalPureCalls(ruleBodyToExpr(ir.rules.find(r => r.name === 'f')!)!, ir)).key.replace(
      /var:x/g,
      'var:V',
    );
    const mk = canonicalizeIrExpr(inlineLocalPureCalls(ruleBodyToExpr(ir.rules.find(r => r.name === 'm')!)!, ir)).key.replace(
      /var:z/g,
      'var:V',
    );
    expect(fk).toBe(mk);
    expect(fk).not.toBe('bool:true');
    const diags = analyzeCanonSpecHygiene(
      prog,
      { ...DEFAULT_CANON_CONFIG, hygiene: { ...DEFAULT_CANON_CONFIG.hygiene, spec_strictness: 'warn' } },
      new Map([['cap_inl.canon', spec]]),
    );
    expect(diags.filter(d => d.code === 'W528')).toEqual([]);
  });

  test('P1 #4: ratchet allows W531 shrinkage, W530 dominant drift, and never downgrades error severity', () => {
    const mk = (code: 'W531' | 'W530' | 'W528', key: string, severity: 'warning' | 'error' = 'warning') =>
      attachSpecHygieneRatchetKey(makeDiagnostic(code, 'a.canon', zeroSpan, key, { severity, area: 'a' }), key);
    const base = buildRatchetBaselineFromDiagnostics([
      mk('W531', 'W531|a|lgg_finite_enum_full|l1,l2,l3'),
      mk('W530', 'W530|cons::f|own_a'),
    ]);
    const res = applyHygieneRatchet(
      [
        mk('W531', 'W531|a|lgg_finite_enum_full|l1,l2'),
        mk('W530', 'W530|cons::f|own_b'),
        mk('W530', 'W530|cons::f|own_b::Beta'),
        mk('W528', 'W528|a|strict_err', 'error'),
      ],
      base,
    );
    expect(res.regressions).toBe(1);
    expect(res.improvements).toBeGreaterThanOrEqual(1);
    expect(res.diagnostics.find(d => d.message.includes('l1,l2'))?.severity).toBe('warning');
    expect(res.diagnostics.find(d => d.message === 'W530|cons::f|own_b')?.severity).toBe('warning');
    expect(res.diagnostics.find(d => d.message.includes('own_b::Beta'))?.severity).toBe('error');
    expect(res.diagnostics.find(d => d.message.includes('strict_err'))?.severity).toBe('error');
  });

  test('P1 #5: deny = ["W515"] behaves consistently across --ratchet, ratchet_file, and --ratchet-update', () => {
    const cloneSpec = `canon 1.0
area dup_a
pub rule r1(x: Int) -> Int because "First copy." = (x + 1) * (x + 2) + (x + 3)
pub rule r2(y: Int) -> Int because "Second copy." = (y + 1) * (y + 2) + (y + 3)
`;
    withTemp(
      'deny',
      {
        'canon.toml': `[project]\nspecs_dir = "specs"\n[hygiene]\nratchet_file = ".canon/ratchet.json"\n\n[hygiene.clones]\nmin_canon_nodes = 6\n`,
        'specs/dup_a.canon': cloneSpec,
      },
      dir => {
        expect(runCanon(['check', '--no-cache', '--ratchet-update'], dir).status).toBe(0);

        writeFileSync(
          join(dir, 'canon.toml'),
          `[project]\nspecs_dir = "specs"\n[hygiene]\ndeny = ["W515"]\nratchet_file = ".canon/ratchet.json"\n\n[hygiene.clones]\nmin_canon_nodes = 6\n`,
          'utf8',
        );
        expect(runCanon(['check', '--no-cache', '--ratchet-update'], dir).status).toBe(2);
        expect(runCanon(['check', '--no-cache', '--ratchet'], dir).status).toBe(1);
        expect(runCanon(['check', '--no-cache'], dir).status).toBe(1);
      },
    );
  });

  test('P2s: nested 8^8 budget, conjoined recitations, alias slice count, parity names, W530 set_lit, and W533 trace abort', () => {
    // 1. Nested 8^8 literal-list unrolling terminates fast under budget
    const nested = `canon 1.0
area blowup
pub rule deep_ex() -> Bool because "Nested literal exists." =
  exists(a in [1,2,3,4,5,6,7,8]: exists(b in [1,2,3,4,5,6,7,8]: exists(c in [1,2,3,4,5,6,7,8]: exists(d in [1,2,3,4,5,6,7,8]: exists(e in [1,2,3,4,5,6,7,8]: exists(f in [1,2,3,4,5,6,7,8]: exists(g in [1,2,3,4,5,6,7,8]: exists(h in [1,2,3,4,5,6,7,8]: a + b + c + d + e + f + g + h == 8))))))))
`;
    const t0 = performance.now();
    const bProg = checkSrc({ 'blowup.canon': nested });
    const bIr = getOrLowerArea(bProg.areas.get('blowup')!, bProg);
    canonicalizeIrExpr(inlineLocalPureCalls(ruleBodyToExpr(bIr.rules[0]!)!, bIr));
    expect(performance.now() - t0).toBeLessThan(500);

    // 2. Conjoined recitations, alias slice count, and parity names
    const w528Spec = `canon 1.0
area w528_p2
pub rule dbl(x: Int) -> Int because "Double." = x + x
pub rule tpl(x: Int) -> Int because "Triple." = x + x + x
pub rule gate(a: Bool, b: Bool, c: Bool, d: Bool) -> Bool
  because "Multi-branch gate."
  = if not a then false else if b and c and d then true else if b or c then d else false
pub rule gate_alias(a: Bool, b: Bool, c: Bool, d: Bool) -> Bool
  because "Pass-through alias."
  = gate(a, b, c, d)
pub rule ok_fn(x: Int) -> Int because "Ok." = x + 1
law conjoined [pure] because "Two recitations conjoined." {
  for any x: Int: dbl(x) == x + x and tpl(x) == x + x + x
}
law slice_direct [pure] because "Direct slice." {
  for any b: Bool, c: Bool, d: Bool: not gate(false, b, c, d)
}
law slice_alias [pure] because "Alias slice." {
  for any c: Bool, d: Bool: not gate_alias(false, false, c, d)
}
law last_seen_ts [pure] because "Legit _ts name." { for any x: Int: ok_fn(x) > x }
law bound_total_nonneg [pure] because "Legit bound_ name." { for any x: Int: x >= 0 implies ok_fn(x) >= 1 }
law foo_matches_ts [pure] because "Fake parity name." { for any x: Int: ok_fn(x) > x }
`;
    const w528Msgs = runHygiene({ 'w528_p2.canon': w528Spec })
      .filter(d => d.code === 'W528')
      .map(d => d.message)
      .join('\n');
    expect(w528Msgs).toContain('conjoined');
    expect(w528Msgs).toContain('slice_direct');
    expect(w528Msgs).toContain('slice_alias');
    expect(w528Msgs).toContain('foo_matches_ts');
    expect(w528Msgs).not.toContain('last_seen_ts');
    expect(w528Msgs).not.toContain('bound_total_nonneg');

    // 3. W530 catches set_lit `in` / `not in` and nested `some(c) == some(red)` on foreign enum
    const owner = `canon 1.0\narea own_c\npub enum Color = red | green | blue\n`;
    const cons = `canon 1.0\narea use_c\nuse own_c::{ Color }\nstate { n: Int = 0 }\naction paint(c: Color) because "Set membership branch." {\n  requires (c in { red, green }) and (c not in { blue })\n  state.n := state.n + 1\n}\npub rule is_red_opt(c: Option<Color>) -> Bool because "Nested Option ctor branch." = c == some(red)\n`;
    const w530 = runHygiene({ 'own_c.canon': owner, 'use_c.canon': cons }).filter(d => d.code === 'W530');
    expect(w530.some(d => d.message.includes('Color') && d.message.includes('paint'))).toBe(true);
    expect(w530.some(d => d.message.includes('Color') && d.message.includes('is_red_opt'))).toBe(true);

    // 3b. Ground 0-quantifier multi-call law fires W528
    const tierSpec = `canon 1.0
area tiers
pub enum Tier = free | pro | ent
pub rule score(t: Tier) -> Int because "Tier score." = match t {
  | free => 1
  | pro => 2
  | ent => 3
}
law ordered_tiers [pure] because "Ground constant ordering." {
  score(free) < score(pro) and score(pro) < score(ent)
}
`;
    const tierW528 = runHygiene({ 'tiers.canon': tierSpec }).filter(d => d.code === 'W528');
    expect(tierW528.some(d => d.message.includes('ordered_tiers'))).toBe(true);

    // 4. Traced `exists` short-circuits cleanly when a later element would abort
    const trSpec = `canon 1.0
area tr_ex
pub rule ok_ex() -> Bool because "First element witnesses, second divides by zero." = exists(x in [1, 0]: 10 div x == 10)
`;
    const trProg = checkSrc({ 'tr_ex.canon': trSpec });
    const trIr = getOrLowerArea(trProg.areas.get('tr_ex')!, trProg);
    const hits: string[] = [];
    const val = evalIrExpr(ruleBodyToExpr(trIr.rules[0]!)!, new Map(), trIr, trProg.areas.get('tr_ex')!, trProg, undefined, 0, {
      onTraceHit: tag => hits.push(tag),
      readStateField: () => {
        throw new Error('unexpected readStateField');
      },
      readEntityField: () => {
        throw new Error('unexpected readEntityField');
      },
      instancesOf: () => [],
      isLive: () => false,
    });
    expect(val).toEqual({ kind: 'bool', value: true });
    expect(hits.length).toBe(1);
  });
});
