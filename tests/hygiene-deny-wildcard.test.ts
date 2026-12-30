import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  applyHygieneDenyList,
  attachCloneMembers,
  attachContractRatchetKey,
  attachSpecHygieneRatchetKey,
  checkProgram,
  effectiveCodeHygieneMode,
  effectiveSpecHygieneMode,
  getCloneMembers,
  getContractRatchetKey,
  getSpecHygieneRatchetKey,
  isDiagnosticCodeDenied,
  isValidHygieneDenyEntry,
  makeDiagnostic,
  parse,
  type Diagnostic,
} from '../src/core/index.ts';
import { parseHygieneConfig, resolvePipelineClonesMode } from '../src/core/config-hygiene.ts';
import { ensureAreaExternPlans } from '../src/core/checker/extern-check.ts';
import { collectExternDependentRules } from '../src/core/glue/extern-rule-emit.ts';
import { emitRustExternsModule } from '../src/targets/rust/codegen/glue-externs.ts';

const CLI_BIN = resolve(import.meta.dir, '..', 'dist', 'cli', 'bin.js');

const SPAN = { start: { line: 1, col: 1, offset: 0 }, end: { line: 1, col: 2, offset: 1 } };

describe('hygiene deny wildcards and Rust Ord bounds helper', () => {
  test('parseHygieneConfig accepts exact codes, "W*", and "*", and rejects invalid entries', () => {
    expect(isValidHygieneDenyEntry('W*')).toBe(true);
    expect(isValidHygieneDenyEntry('*')).toBe(true);
    expect(isValidHygieneDenyEntry('W515')).toBe(true);
    expect(isValidHygieneDenyEntry('E506')).toBe(true);
    expect(isValidHygieneDenyEntry('W5*')).toBe(false);
    expect(isValidHygieneDenyEntry('E*')).toBe(false);
    expect(isValidHygieneDenyEntry('invalid')).toBe(false);
    expect(isValidHygieneDenyEntry('')).toBe(false);

    expect(parseHygieneConfig({ deny: ['W*'] }).deny).toEqual(['W*']);
    expect(parseHygieneConfig({ deny: ['*'] }).deny).toEqual(['*']);
    expect(parseHygieneConfig({ deny: ['W515', 'E506'] }).deny).toEqual(['W515', 'E506']);

    for (const bad of ['W5*', 'E*', 'invalid', '']) {
      expect(() => parseHygieneConfig({ deny: [bad] })).toThrow(/expected diagnostic code matching.*W\*.*"\*"/);
    }

    expect(isDiagnosticCodeDenied('W515', ['W*'])).toBe(true);
    expect(isDiagnosticCodeDenied('E506', ['W*'])).toBe(false);
    expect(isDiagnosticCodeDenied('W515', ['*'])).toBe(true);
    expect(isDiagnosticCodeDenied('E506', ['*'])).toBe(false);
    expect(isDiagnosticCodeDenied('W515', undefined)).toBe(false);
  });

  test('applyHygieneDenyList promotes warnings under "W*" / "*", leaves errors untouched, and preserves WeakMap metadata', () => {
    const wClone = attachCloneMembers(makeDiagnostic('W515', 'a.ts', SPAN, 'clone', { severity: 'warning' }), ['a.ts::f', 'b.ts::g']);
    const wContract = attachContractRatchetKey(
      makeDiagnostic('W525', 'a.ts', SPAN, 'contract', { severity: 'warning' }),
      'a.ts::T|area::T',
    );
    const wSpec = attachSpecHygieneRatchetKey(makeDiagnostic('W528', 'a.canon', SPAN, 'spec', { severity: 'warning' }), 'W528|area::law');
    const err = makeDiagnostic('E506', 'a.ts', SPAN, 'err', { severity: 'error' });

    for (const deny of [['W*'], ['*']]) {
      const out = applyHygieneDenyList([wClone, wContract, wSpec, err], deny);
      expect(out.map(d => d.severity)).toEqual(['error', 'error', 'error', 'error']);
      expect(getCloneMembers(out[0]!)).toEqual(['a.ts::f', 'b.ts::g']);
      expect(getContractRatchetKey(out[1]!)).toBe('a.ts::T|area::T');
      expect(getSpecHygieneRatchetKey(out[2]!)).toBe('W528|area::law');
      expect(out[3]).toBe(err);
    }
  });

  test('hygiene mode resolvers promote warn to error under "W*" / "*" while keeping standard/off disabled', () => {
    for (const deny of [['W*'], ['*']]) {
      const warnCfg = parseHygieneConfig({ specs: { strictness: 'warn' }, code: { strictness: 'warn' }, deny });
      expect(resolvePipelineClonesMode(warnCfg)).toBe('error');
      expect(effectiveSpecHygieneMode(warnCfg, 'chk_law_recitation', 'W528')).toBe('hygiene_error');
      expect(effectiveCodeHygieneMode(warnCfg, 'chk_policy_shadow', 'W534')).toBe('hygiene_error');

      const stdCfg = parseHygieneConfig({ deny });
      expect(effectiveSpecHygieneMode(stdCfg, 'chk_law_recitation', 'W528')).toBe('hygiene_off');
      expect(effectiveCodeHygieneMode(stdCfg, 'chk_policy_shadow', 'W534')).toBe('hygiene_off');

      const offCfg = parseHygieneConfig({
        specs: { strictness: 'warn', law_recitation: 'off' },
        code: { strictness: 'warn', policy_shadow: 'off' },
        deny,
      });
      expect(effectiveSpecHygieneMode(offCfg, 'chk_law_recitation', 'W528')).toBe('hygiene_off');
      expect(effectiveCodeHygieneMode(offCfg, 'chk_policy_shadow', 'W534')).toBe('hygiene_off');
    }
  });

  test('CLI canon check with deny = ["W*"] promotes warnings to errors and exits 1', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'canon-deny-wc-'));
    try {
      mkdirSync(join(tmp, 'specs'), { recursive: true });
      writeFileSync(
        join(tmp, 'canon.toml'),
        `[project]\nspecs_dir = "specs"\n[hygiene]\ndeny = ["W*"]\n\n[hygiene.specs]\nstrictness = "warn"\n`,
        'utf8',
      );
      writeFileSync(
        join(tmp, 'specs', 'off.canon'),
        `canon 1.0
area off
rule dup(x: Int) -> Int because "Echo target." = x + x
law dup_echo [pure] because "Pure recitation." {
  for any x: Int:
    dup(x) == x + x
}
`,
        'utf8',
      );
      const res = spawnSync(process.execPath, [CLI_BIN, 'check', '--no-cache', '--json'], { cwd: tmp, encoding: 'utf8', timeout: 60_000 });
      expect(res.status, res.stdout + res.stderr).toBe(1);
      const diags = JSON.parse(res.stdout) as Diagnostic[];
      expect(diags.some(d => d.code === 'W528' && d.severity === 'error')).toBe(true);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('Rust emitRustExternsModule emits Ord bounds for map-key type params only and compiles with rustc', () => {
    const spec = `
canon 1.0

area map_ord
  owns glue "src/ext/" implements externs

pub extern fn lookup_kv<K, V>(m: Map<K, V>, k: K) -> Option<V>
  because "Looks up a key in a generic map." ["MO-01"]

pub extern fn nested_maps<K, A, B>(m: Map<Option<K>, Map<A, B>>) -> Option<B>
  because "Traverses nested maps where only key params need Ord." ["MO-02"]
`;
    const parsed = parse(spec, 'map_ord.canon');
    expect(parsed.diagnostics.filter(d => d.severity === 'error')).toEqual([]);
    const checked = checkProgram([{ file: 'map_ord.canon', ast: parsed.ast! }]);
    expect(checked.diagnostics.filter(d => d.severity === 'error')).toEqual([]);
    const area = checked.program.areas.get('map_ord')!;
    const plans = [...ensureAreaExternPlans(area, checked.program).values()];
    const rules = collectExternDependentRules(area, checked.program, plans);
    const rsCode = emitRustExternsModule('map_ord', plans, rules, { area, program: checked.program });

    expect(rsCode).toContain('fn lookup_kv<K: Clone + Ord, V: Clone>(');
    expect(rsCode).toContain('fn nested_maps<K: Clone + Ord, A: Clone + Ord, B: Clone>(');

    const rustc = spawnSync('rustc', ['--version'], { encoding: 'utf8' });
    if (rustc.status === 0) {
      const tmp = mkdtempSync(join(tmpdir(), 'canon-ord-rs-'));
      try {
        const rsPath = join(tmp, 'lib.rs');
        writeFileSync(rsPath, rsCode, 'utf8');
        const c = spawnSync('rustc', ['--edition', '2024', '--crate-type', 'lib', rsPath, '-o', join(tmp, 'libmo.rlib')], {
          encoding: 'utf8',
        });
        expect(c.stderr).toBe('');
        expect(c.status).toBe(0);
      } finally {
        rmSync(tmp, { recursive: true, force: true });
      }
    }
  });
});
