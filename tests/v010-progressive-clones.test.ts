import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildProgressiveCloneLadder, isLowEntropyTemplateSkeleton, scanClonesProgressive } from '../src/core/clone-groups.ts';
import { DEFAULT_HYGIENE_CONFIG, parseCanonConfig } from '../src/core/config.ts';
import { checkProgram, parse } from '../src/core/index.ts';
import { analyzePythonHygiene } from '../src/targets/python/analyzer.ts';
import { analyzeRustHygiene } from '../src/targets/rust/hygiene.ts';
import { analyzeTsHygiene } from '../src/targets/ts/hygiene.ts';

function minimalProgram() {
  const src = `canon 1.0\n\narea prog_demo\n\npub rule id_val(x: Int) -> Int\n  because "Minimal program for hygiene clone scan."\n  = x\n`;
  const p = parse(src, 'prog_demo.canon', { checkFileName: false });
  if (!p.ast) throw new Error('Parse failed');
  const c = checkProgram([{ file: 'prog_demo.canon', ast: p.ast }]);
  if (!c.program) throw new Error('Check failed');
  return c.program;
}

function makeTsFn(name: string, steps: number): string {
  const body = Array.from({ length: steps }, (_, i) => `  acc = acc + (x * ${i + 1}) - ${i};`).join('\n');
  return `export function ${name}(x: number): number {\n  let acc = x;\n${body}\n  return acc;\n}\n`;
}

function makePyFn(name: string, steps: number): string {
  const body = Array.from({ length: steps }, (_, i) => `    acc = acc + (x * ${i + 1}) - ${i}`).join('\n');
  return `def ${name}(x: int) -> int:\n    acc = x\n${body}\n    return acc\n`;
}

function makeRsFn(name: string, steps: number): string {
  const body = Array.from({ length: steps }, (_, i) => `    acc = acc + (x * ${i + 1}) - ${i};`).join('\n');
  return `pub fn ${name}(x: i64) -> i64 {\n    let mut acc = x;\n${body}\n    acc\n}\n`;
}

const tsBig = [
  { path: 'src/big_a.ts', content: makeTsFn('bigA', 12) },
  { path: 'src/big_b.ts', content: makeTsFn('bigB', 12) },
];
const tsMid = [
  { path: 'src/mid_a.ts', content: makeTsFn('midA', 4) },
  { path: 'src/mid_b.ts', content: makeTsFn('midB', 4) },
];
const pyBig = [
  { path: 'src/big_a.py', content: makePyFn('big_a', 12) },
  { path: 'src/big_b.py', content: makePyFn('big_b', 12) },
];
const pyMid = [
  { path: 'src/mid_a.py', content: makePyFn('mid_a', 4) },
  { path: 'src/mid_b.py', content: makePyFn('mid_b', 4) },
];
const rsBig = [
  { path: 'src/big_a.rs', content: makeRsFn('big_a', 12) },
  { path: 'src/big_b.rs', content: makeRsFn('big_b', 12) },
];
const rsMid = [
  { path: 'src/mid_a.rs', content: makeRsFn('mid_a', 4) },
  { path: 'src/mid_b.rs', content: makeRsFn('mid_b', 4) },
];

describe('Canon 0.10.0 progressive W515 clone scanning', () => {
  test('buildProgressiveCloneLadder and default config values (80 -> 70 -> 60 -> 50, near_clone_pct = 80)', () => {
    expect(buildProgressiveCloneLadder([80, 70, 60, 50], 50)).toEqual([80, 70, 60, 50]);
    expect(buildProgressiveCloneLadder([80, 70, 60, 50], 35)).toEqual([80, 70, 60, 50, 40, 35]);
    expect(buildProgressiveCloneLadder([100, 60], 60)).toEqual([100, 60]);
    expect(DEFAULT_HYGIENE_CONFIG.clone_mode).toBe('progressive');
    expect(DEFAULT_HYGIENE_CONFIG.clone_steps).toEqual([80, 70, 60, 50]);

    const cfg = parseCanonConfig(`[project]\n`);
    expect(cfg.hygiene.clone_mode).toBe('progressive');
    expect(cfg.hygiene.min_clone_nodes).toBe(50);
    expect(cfg.hygiene.near_clone_pct).toBe(80);
  });

  test('low-entropy string-array templates are filtered from near-clone false positives', () => {
    const templateShingles = new Map<string, number>([
      ['STR', 24],
      ['ARR', 1],
    ]);
    expect(isLowEntropyTemplateSkeleton(templateShingles)).toBe(true);
    const logicShingles = new Map<string, number>([
      ['BIN_+', 4],
      ['BIN_-', 4],
      ['BIN_*', 4],
      ['VAR', 4],
    ]);
    expect(isLowEntropyTemplateSkeleton(logicShingles)).toBe(false);

    const res = scanClonesProgressive(
      [
        { name: 't1', file: 'src/t1.ts', line: 1, endLine: 20, nodeCount: 90, exactKey: 'h1', shingles: templateShingles },
        { name: 't2', file: 'src/t2.ts', line: 1, endLine: 20, nodeCount: 92, exactKey: 'h2', shingles: templateShingles },
      ],
      { mode: 'progressive', steps: [80, 70, 60, 50], floorMinNodes: 50, nearClonePct: 80, minSizeRatio: 0.7, allowSet: new Set() },
    );
    expect(res.exactGroups).toEqual([]);
    expect(res.nearPairs).toEqual([]);
  });

  test('zero-config progressive W515 fires tier >= 80 first, steps down after removal, and honors all/off/min_clone_nodes=0/custom steps across TS, Python, and Rust', () => {
    const program = minimalProgram();
    const ws = mkdtempSync(join(tmpdir(), 'canon-prog-clones-'));
    try {
      const defaultCfg = parseCanonConfig(`[project]\n`);
      const allCfg = parseCanonConfig(`[project]\n[hygiene]\nclone_mode = "all"\nmin_clone_nodes = 40\n`);
      const offCfg = parseCanonConfig(`[project]\n[hygiene]\nclone_mode = "off"\n`);
      const zeroCfg = parseCanonConfig(`[project]\n[hygiene]\nmin_clone_nodes = 0\n`);
      const customStepsCfg = parseCanonConfig(`[project]\n[hygiene]\nclone_steps = [120, 90, 50]\nnear_clone_pct = 100\n`);

      const targets = [
        { name: 'ts', run: analyzeTsHygiene, big: tsBig, mid: tsMid, clean: [{ path: 'src/ok.ts', content: 'export const ok = 1;\n' }] },
        { name: 'py', run: analyzePythonHygiene, big: pyBig, mid: pyMid, clean: [{ path: 'src/ok.py', content: 'ok = 1\n' }] },
        {
          name: 'rs',
          run: analyzeRustHygiene,
          big: rsBig,
          mid: rsMid,
          clean: [{ path: 'src/ok.rs', content: 'pub fn ok() -> i64 { 1 }\n' }],
        },
      ] as const;

      for (const t of targets) {
        // 1. Both big (80+) and mid (50+) present -> fires ONLY tier >= 80 first
        const bothW515 = t
          .run({ program, config: defaultCfg, workspaceRoot: ws, files: [...t.big, ...t.mid] })
          .filter(d => d.code === 'W515');
        expect(bothW515.length).toBeGreaterThanOrEqual(1);
        expect(bothW515.every(d => d.message.includes('tier >= 80'))).toBe(true);
        expect(bothW515.some(d => d.message.includes('big'))).toBe(true);
        expect(bothW515.some(d => d.message.includes('mid'))).toBe(false);

        // 2. Removing big automatically steps down to mid
        const midOnlyW515 = t.run({ program, config: defaultCfg, workspaceRoot: ws, files: t.mid }).filter(d => d.code === 'W515');
        expect(midOnlyW515.length).toBeGreaterThanOrEqual(1);
        expect(midOnlyW515.some(d => d.message.includes('mid'))).toBe(true);

        // 3. Removing mid yields zero W515
        expect(t.run({ program, config: defaultCfg, workspaceRoot: ws, files: t.clean }).filter(d => d.code === 'W515')).toEqual([]);

        // 4. clone_mode = "all" flags BOTH big and mid simultaneously
        const allW515 = t.run({ program, config: allCfg, workspaceRoot: ws, files: [...t.big, ...t.mid] }).filter(d => d.code === 'W515');
        expect(allW515.some(d => d.message.includes('big'))).toBe(true);
        expect(allW515.some(d => d.message.includes('mid'))).toBe(true);

        // 5. clone_mode = "off" and min_clone_nodes = 0 disable W515
        expect(t.run({ program, config: offCfg, workspaceRoot: ws, files: [...t.big, ...t.mid] }).filter(d => d.code === 'W515')).toEqual(
          [],
        );
        expect(t.run({ program, config: zeroCfg, workspaceRoot: ws, files: [...t.big, ...t.mid] }).filter(d => d.code === 'W515')).toEqual(
          [],
        );

        // 6. Custom clone_steps + near_clone_pct = 100 (exact-only) flags exact big pair at tier >= 120
        const customW515 = t
          .run({ program, config: customStepsCfg, workspaceRoot: ws, files: [...t.big, ...t.mid] })
          .filter(d => d.code === 'W515');
        expect(customW515.length).toBeGreaterThanOrEqual(1);
        expect(customW515.every(d => d.message.includes('tier >= 120'))).toBe(true);
      }
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  test('4-mode [hygiene].preset (none/progressive/full/strict) and Bucket 2 progressive W514 line-budget bands across TS, Python, and Rust', () => {
    const program = minimalProgram();
    const ws = mkdtempSync(join(tmpdir(), 'canon-preset-bands-'));
    try {
      const noneCfg = parseCanonConfig(`[project]\n[hygiene]\npreset = "none"\nmax_code_lines = 600\n`);
      const progCfg = parseCanonConfig(`[project]\n[hygiene]\npreset = "progressive"\nmax_code_lines = 600\n`);
      const fullCfg = parseCanonConfig(`[project]\n[hygiene]\npreset = "full"\nmax_code_lines = 600\n`);
      const strictCfg = parseCanonConfig(`[project]\n[hygiene]\npreset = "strict"\nmax_code_lines = 600\n`);

      const mkLines = (n: number, lang: 'ts' | 'py' | 'rs') =>
        lang === 'ts'
          ? Array.from({ length: n }, (_, i) => `export const v${i} = ${i};`).join('\n') + '\n'
          : lang === 'py'
            ? Array.from({ length: n }, (_, i) => `v${i} = ${i}`).join('\n') + '\n'
            : Array.from({ length: n }, (_, i) => `pub const V${i}: i64 = ${i};`).join('\n') + '\n';

      for (const [lang, ext, run] of [
        ['ts', 'ts', analyzeTsHygiene],
        ['py', 'py', analyzePythonHygiene],
        ['rs', 'rs', analyzeRustHygiene],
      ] as const) {
        const files = [
          { path: `src/huge.${ext}`, content: mkLines(850, lang) },
          { path: `src/medium.${ext}`, content: mkLines(650, lang) },
          ...(lang === 'ts' ? tsBig : lang === 'py' ? pyBig : rsBig),
        ];

        // preset = "none" suppresses ALL hygiene checks
        expect(run({ program, config: noneCfg, workspaceRoot: ws, files })).toEqual([]);

        // preset = "progressive" bands W514 at tier >= 800 (huge only, medium deferred)
        const progW514 = run({ program, config: progCfg, workspaceRoot: ws, files }).filter(d => d.code === 'W514');
        expect(progW514).toHaveLength(1);
        expect(progW514[0]!.message).toContain('huge');
        expect(progW514[0]!.message).toContain('tier >= 800');

        // preset = "full" and "strict" report BOTH huge and medium immediately (no banding)
        const fullW514 = run({ program, config: fullCfg, workspaceRoot: ws, files }).filter(d => d.code === 'W514');
        expect(fullW514).toHaveLength(2);
        const strictW514 = run({ program, config: strictCfg, workspaceRoot: ws, files }).filter(d => d.code === 'W514');
        expect(strictW514).toHaveLength(2);
      }
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  test('.canon Bucket 2 progressive W515 (default floor 25), W532, W529, W531, W536, and W537 bands', async () => {
    const { analyzeCanonSpecHygiene } = await import('../src/core/hygiene-canon.ts');
    const { findCodeRecordAndRevisionTwins, analyzeCodeTestBlocks } = await import('../src/core/code-hygiene/code-twins-and-tests.ts');
    const makeRule = (name: string, n: number) =>
      `pub rule ${name}(x: Int) -> Int\n  because "Rule ${name}."\n  = ${Array.from({ length: n }, (_, i) => `(x + ${i})`).join(' + ')}\n`;
    const src = [
      'canon 1.0',
      'area spec_band',
      makeRule('big_a', 14),
      makeRule('big_b', 14),
      makeRule('small_a', 7),
      makeRule('small_b', 7),
      `example "huge ex" because "Over 120 lines." {\n${Array.from({ length: 130 }, (_, i) => `  let v${i} = ${i}`).join('\n')}\n  expect v0 == 0\n}`,
      `example "mid ex" because "Over 80 lines." {\n${Array.from({ length: 90 }, (_, i) => `  let w${i} = ${i}`).join('\n')}\n  expect w0 == 0\n}`,
    ].join('\n\n');
    const p = parse(src, 'spec_band.canon', { checkFileName: false });
    const checked = checkProgram([{ file: 'spec_band.canon', ast: p.ast! }]);
    const contents = new Map([['spec_band.canon', src]]);
    const progCfg = parseCanonConfig(`[project]\n[hygiene]\npreset = "progressive"\n`);
    const fullCfg = parseCanonConfig(`[project]\n[hygiene]\npreset = "full"\n`);
    const noneCfg = parseCanonConfig(`[project]\n[hygiene]\npreset = "none"\n`);

    expect(analyzeCanonSpecHygiene(checked.program!, noneCfg, contents)).toEqual([]);

    const progDiags = analyzeCanonSpecHygiene(checked.program!, progCfg, contents);
    const progW515 = progDiags.filter(d => d.code === 'W515');
    expect(progW515.length).toBeGreaterThanOrEqual(1);
    expect(progW515.some(d => d.message.includes('big_'))).toBe(true);
    expect(progW515.some(d => d.message.includes('small_'))).toBe(false);
    expect(progW515.every(d => d.message.includes('[tier >= ') && d.message.includes('floor 25]'))).toBe(true);

    const progW532 = progDiags.filter(d => d.code === 'W532' && d.message.includes('lines'));
    expect(progW532).toHaveLength(1);
    expect(progW532[0]!.message).toContain('huge ex');

    const fullW532 = analyzeCanonSpecHygiene(checked.program!, fullCfg, contents).filter(
      d => d.code === 'W532' && d.message.includes('lines'),
    );
    expect(fullW532.length).toBeGreaterThanOrEqual(2);

    // W529 shadow-twin bands [95, 85, 70]: 100% twin (exact fields) suppresses 80% twin under progressive
    const twinSrc = [
      'canon 1.0',
      'area twin_band',
      'pub record Base { a: Int\n b: Int\n c: Int\n d: Int\n e: Int\n f: Int }',
      'record ExactTwin { a: Int\n b: Int\n c: Int\n d: Int\n e: Int\n f: Int }',
      'record PartialTwin { a: Int\n b: Int\n c: Int\n d: Int\n e: Int\n z: Int }',
    ].join('\n\n');
    const tp = parse(twinSrc, 'twin_band.canon', { checkFileName: false });
    const tc = checkProgram([{ file: 'twin_band.canon', ast: tp.ast! }]);
    const progTwins = analyzeCanonSpecHygiene(tc.program!, progCfg, new Map([['twin_band.canon', twinSrc]])).filter(
      d => d.code === 'W529' && d.message.includes('shadow twin'),
    );
    expect(progTwins.some(d => d.message.includes('ExactTwin'))).toBe(true);
    expect(progTwins.some(d => d.message.includes('PartialTwin'))).toBe(false);
    const fullTwins = analyzeCanonSpecHygiene(tc.program!, fullCfg, new Map([['twin_band.canon', twinSrc]])).filter(
      d => d.code === 'W529' && d.message.includes('shadow twin'),
    );
    expect(fullTwins.some(d => d.message.includes('ExactTwin'))).toBe(true);
    expect(fullTwins.some(d => d.message.includes('PartialTwin'))).toBe(true);

    // W531 LGG group bands [6, 4, 3]: 6-law group suppresses 3-law group under progressive
    const mkLaws = (prefix: string, vals: string[]) =>
      vals
        .map(v => `law ${prefix}_${v} [pure] because "Checks ${v}." {\n  for any x: Int: (${prefix}_fn(${v}) >= 0) implies (x == x)\n}`)
        .join('\n\n');
    const lggSrc = [
      'canon 1.0',
      'area lgg_band',
      'pub enum BigE = b1 | b2 | b3 | b4 | b5 | b6 | b7',
      'pub enum SmallE = s1 | s2 | s3 | s4',
      'pub rule big_fn(e: BigE) -> Int because "Big." = match e { | b1 => 1 | b2 => 2 | b3 => 3 | b4 => 4 | b5 => 5 | b6 => 6 | b7 => 7 }',
      'pub rule small_fn(e: SmallE) -> Int because "Small." = match e { | s1 => 1 | s2 => 2 | s3 => 3 | s4 => 4 }',
      mkLaws('big', ['b1', 'b2', 'b3', 'b4', 'b5', 'b6']),
      mkLaws('small', ['s1', 's2', 's3']),
    ].join('\n\n');
    const lp = parse(lggSrc, 'lgg_band.canon', { checkFileName: false });
    const lc = checkProgram([{ file: 'lgg_band.canon', ast: lp.ast! }]);
    const progW531 = analyzeCanonSpecHygiene(lc.program!, progCfg, new Map([['lgg_band.canon', lggSrc]])).filter(d => d.code === 'W531');
    const fullW531 = analyzeCanonSpecHygiene(lc.program!, fullCfg, new Map([['lgg_band.canon', lggSrc]])).filter(d => d.code === 'W531');
    expect(progW531.length).toBeGreaterThanOrEqual(1);
    expect(fullW531.length).toBeGreaterThanOrEqual(progW531.length);
    if (fullW531.length >= 2) {
      expect(progW531.some(d => d.message.includes('big_b1'))).toBe(true);
      expect(progW531.some(d => d.message.includes('small_s1'))).toBe(false);
    }

    // W536 code twin bands [95, 88, 80]
    const mkFields = (names: string[]) => new Map(names.map(n => [n, 'string']));
    const recs = [
      {
        file: 'src/a.ts',
        name: 'Order',
        line: 1,
        endLine: 10,
        kind: 'interface' as const,
        fields: mkFields(['a', 'b', 'c', 'd', 'e']),
        baseNames: [],
      },
      {
        file: 'src/a.ts',
        name: 'Order_v2',
        line: 12,
        endLine: 20,
        kind: 'interface' as const,
        fields: mkFields(['a', 'b', 'c', 'd', 'e']),
        baseNames: [],
      },
      {
        file: 'src/b.ts',
        name: 'Invoice',
        line: 1,
        endLine: 10,
        kind: 'interface' as const,
        fields: mkFields(['m1', 'm2', 'm3', 'm4', 'm5', 'm6', 'm7']),
        baseNames: [],
      },
      {
        file: 'src/b.ts',
        name: 'BillDto',
        line: 12,
        endLine: 20,
        kind: 'interface' as const,
        fields: mkFields(['m1', 'm2', 'm3', 'm4', 'm5', 'm6', 'x7']),
        baseNames: [],
      },
    ];
    const progCodeTwins = findCodeRecordAndRevisionTwins(recs, checked.program!, progCfg);
    const fullCodeTwins = findCodeRecordAndRevisionTwins(recs, checked.program!, fullCfg);
    expect(progCodeTwins.some(t => t.record.name === 'Order_v2')).toBe(true);
    expect(progCodeTwins.some(t => t.record.name === 'BillDto')).toBe(false);
    expect(fullCodeTwins.some(t => t.record.name === 'Order_v2')).toBe(true);
    expect(fullCodeTwins.some(t => t.record.name === 'BillDto')).toBe(true);

    // W537 unrolled test-group bands [6, 4, 3]
    const mkTests = (prefix: string, count: number, key: string) =>
      Array.from({ length: count }, (_, i) => ({
        file: 'tests/t.test.ts',
        name: `${prefix}_${i}`,
        line: i * 5 + 1,
        endLine: i * 5 + 4,
        assertionCount: 1,
        onlyTrivialAssertions: false,
        mocksSubjectUnderTest: false,
        recitesExhaustiveBoundFn: false,
        calledBoundFns: [],
        normalizedSkeletonKey: key,
        nodeCount: 10,
      }));
    const allTests = [...mkTests('big', 6, 'k_big'), ...mkTests('small', 3, 'k_small')];
    const progUnrolled = analyzeCodeTestBlocks(allTests, new Set(), progCfg).filter(r => r.verdict === 'test_unrolled_clone_group_w537');
    const fullUnrolled = analyzeCodeTestBlocks(allTests, new Set(), fullCfg).filter(r => r.verdict === 'test_unrolled_clone_group_w537');
    expect(progUnrolled.every(r => r.test.name.startsWith('big_'))).toBe(true);
    expect(progUnrolled).toHaveLength(6);
    expect(fullUnrolled).toHaveLength(9);
  });
});
