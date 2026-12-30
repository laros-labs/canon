import { describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { checkProgram, parse, parseCanonConfig } from '../src/core/index.ts';
import { analyzePythonHygiene } from '../src/targets/python/analyzer.ts';
import { analyzeRustHygiene } from '../src/targets/rust/hygiene.ts';
import { analyzeTsHygiene } from '../src/targets/ts/hygiene.ts';

const ROOT = resolve(import.meta.dirname, '..');

function minimalProgram() {
  const src = `canon 1.0\narea pipe_demo\npub rule id(x: Int) -> Int because "Minimal." = x\n`;
  const p = parse(src, 'pipe_demo.canon', { checkFileName: false });
  return checkProgram([{ file: 'pipe_demo.canon', ast: p.ast! }]).program!;
}

function makeBlock(lang: 'ts' | 'py' | 'rs', prefix: string, count: number, indent: string): string {
  return Array.from({ length: count }, (_, i) =>
    lang === 'ts'
      ? `${indent}acc = acc + (${prefix} * ${i + 1}) - ${i};`
      : lang === 'py'
        ? `${indent}acc = acc + (${prefix} * ${i + 1}) - ${i}`
        : `${indent}acc = acc + (${prefix} * ${i + 1}) - ${i};`,
  ).join('\n');
}

function makeDivergentWrapper(lang: 'ts' | 'py' | 'rs', name: string, kind: 'a' | 'b', sharedMid: string): string {
  if (lang === 'ts') {
    const setup =
      kind === 'a'
        ? Array.from({ length: 14 }, (_, i) => `  const s${i} = (x + ${i}) * 2; acc += s${i};`).join('\n')
        : Array.from({ length: 14 }, (_, i) => `  if (x > ${i}) { acc = acc - ${i + 1}; } else { acc = acc ^ ${i + 3}; }`).join('\n');
    const tail =
      kind === 'a'
        ? Array.from({ length: 14 }, (_, i) => `  const t${i} = acc - ${i + 5}; acc = t${i} + 1;`).join('\n')
        : Array.from({ length: 14 }, (_, i) => `  acc = (acc + ${i}) === 0 ? 1 : Math.max(acc, ${i + 2});`).join('\n');
    return `export function ${name}(x: number, flag: boolean): number {\n  let acc = ${kind === 'a' ? 11 : 73};\n${setup}\n  if (flag) {\n${sharedMid}\n  }\n${tail}\n  return acc;\n}\n`;
  }
  if (lang === 'py') {
    const setup =
      kind === 'a'
        ? Array.from({ length: 14 }, (_, i) => `    s${i} = (x + ${i}) * 2\n    acc += s${i}`).join('\n')
        : Array.from(
            { length: 14 },
            (_, i) => `    if x > ${i}:\n        acc = acc - ${i + 1}\n    else:\n        acc = acc ^ ${i + 3}`,
          ).join('\n');
    const tail =
      kind === 'a'
        ? Array.from({ length: 14 }, (_, i) => `    t${i} = acc - ${i + 5}\n    acc = t${i} + 1`).join('\n')
        : Array.from({ length: 14 }, (_, i) => `    acc = 1 if (acc + ${i}) == 0 else max(acc, ${i + 2})`).join('\n');
    return `def ${name}(x: int, flag: bool) -> int:\n    acc = ${kind === 'a' ? 11 : 73}\n${setup}\n    if flag:\n${sharedMid}\n${tail}\n    return acc\n`;
  }
  const setup =
    kind === 'a'
      ? Array.from({ length: 14 }, (_, i) => `    let s${i} = (x + ${i}) * 2; acc += s${i};`).join('\n')
      : Array.from({ length: 14 }, (_, i) => `    if x > ${i} { acc = acc - ${i + 1}; } else { acc = acc ^ ${i + 3}; }`).join('\n');
  const tail =
    kind === 'a'
      ? Array.from({ length: 14 }, (_, i) => `    let t${i} = acc - ${i + 5}; acc = t${i} + 1;`).join('\n')
      : Array.from({ length: 14 }, (_, i) => `    acc = if (acc + ${i}) == 0 { 1 } else { acc.max(${i + 2}) };`).join('\n');
  return `pub fn ${name}(x: i64, flag: bool) -> i64 {\n    let mut acc = ${kind === 'a' ? 11 : 73};\n${setup}\n    if flag {\n${sharedMid}\n    }\n${tail}\n    acc\n}\n`;
}

function makeOrchestrator(
  lang: 'ts' | 'py' | 'rs',
  name: string,
  sharedCalls: readonly string[],
  extraCalls: readonly string[],
  noiseCount: number,
): string {
  const noise = Array.from({ length: noiseCount }, (_, i) =>
    lang === 'ts'
      ? `  const n${i} = x + ${i * 3 + 1}; acc += n${i};`
      : lang === 'py'
        ? `    n${i} = x + ${i * 3 + 1}\n    acc += n${i}`
        : `    let n${i} = x + ${i * 3 + 1}; acc += n${i};`,
  ).join('\n');
  const calls = [...sharedCalls, ...extraCalls]
    .map((fn, i) =>
      lang === 'ts' ? `  acc = ${fn}(acc, ${i});` : lang === 'py' ? `    acc = ${fn}(acc, ${i})` : `    acc = ${fn}(acc, ${i});`,
    )
    .join('\n');
  if (lang === 'ts') {
    const imports = [...sharedCalls, ...extraCalls].map(fn => `import { ${fn} } from '../../core/shared.ts';`).join('\n');
    return `${imports}\nexport function ${name}(x: number): number {\n  let acc = x;\n${noise}\n${calls}\n  return acc;\n}\n`;
  }
  if (lang === 'py') {
    const imports = `from core.shared import ${[...sharedCalls, ...extraCalls].join(', ')}`;
    return `${imports}\ndef ${name}(x: int) -> int:\n    acc = x\n${noise}\n${calls}\n    return acc\n`;
  }
  const imports = `use crate::core::shared::{${[...sharedCalls, ...extraCalls].join(', ')}};`;
  return `${imports}\npub fn ${name}(x: i64) -> i64 {\n    let mut acc = x;\n${noise}\n${calls}\n    acc\n}\n`;
}

describe('Canon 0.10.0 unified hygiene pipeline & Type-3 / pipeline clone detectors', () => {
  test('Part 1: TS, Python, and Rust hygiene adapters all route through runTargetHygienePipeline without cross-target Detector 2/3 noise', () => {
    const program = minimalProgram();
    const cfg = parseCanonConfig(`[project]\n[hygiene]\npreset = "full"\n`);
    const ws = mkdtempSync(join(tmpdir(), 'canon-pipe-self-'));
    try {
      const files = ['src/targets/ts/hygiene.ts', 'src/targets/python/analyzer.ts', 'src/targets/rust/hygiene.ts'].map(path => ({
        path,
        content: readFileSync(join(ROOT, path), 'utf8'),
      }));
      for (const f of files) expect(f.content).toContain('runTargetHygienePipeline');
      const diags = analyzeTsHygiene({ program, config: cfg, workspaceRoot: ws, files });
      expect(
        diags.filter(d => d.code === 'W515' && /Shared upstream call sequence|Oversized sibling adapter hooks/.test(d.message)),
      ).toEqual([]);
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  test('Detector 1: sub-block compound-stage clones fire across TS, Python, and Rust and stay suppressed when enclosing functions match', () => {
    const program = minimalProgram();
    const cfg = parseCanonConfig(`[project]\n[hygiene]\npreset = "progressive"\n`);
    const ws = mkdtempSync(join(tmpdir(), 'canon-pipe-d1-'));
    try {
      for (const [lang, ext, run] of [
        ['ts', 'ts', analyzeTsHygiene],
        ['py', 'py', analyzePythonHygiene],
        ['rs', 'rs', analyzeRustHygiene],
      ] as const) {
        const sharedMid = makeBlock(lang, 'x', 20, lang === 'py' ? '        ' : '    ');
        const divergent = [
          { path: `src/pipe_a.${ext}`, content: makeDivergentWrapper(lang, 'alpha_fn', 'a', sharedMid) },
          { path: `src/pipe_b.${ext}`, content: makeDivergentWrapper(lang, 'beta_fn', 'b', sharedMid) },
        ];
        const d1 = run({ program, config: cfg, workspaceRoot: ws, files: divergent }).filter(d => d.code === 'W515');
        expect(
          d1.some(d => /sub-block|compound stage/i.test(d.message)),
          `${lang}: ${d1.map(d => d.message).join('\n')}`,
        ).toBe(true);

        const identical = [
          { path: `src/same_a.${ext}`, content: makeDivergentWrapper(lang, 'same_a', 'a', sharedMid) },
          { path: `src/same_b.${ext}`, content: makeDivergentWrapper(lang, 'same_b', 'a', sharedMid) },
        ];
        const dSame = run({ program, config: cfg, workspaceRoot: ws, files: identical }).filter(d => d.code === 'W515');
        expect(dSame.some(d => /sub-block|compound stage/i.test(d.message))).toBe(false);
      }
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  test('Detector 2: shared-upstream call-sequence alignment fires across TS, Python, and Rust; honors progressive bands, off, and error', () => {
    const program = minimalProgram();
    const warnCfg = parseCanonConfig(`[project]\n[hygiene]\npreset = "full"\n\n[hygiene.clones]\npipeline = "warn"\n`);
    const progCfg = parseCanonConfig(`[project]\n[hygiene]\npreset = "progressive"\n\n[hygiene.clones]\npipeline = "warn"\n`);
    const offCfg = parseCanonConfig(`[project]\n[hygiene]\npreset = "full"\n\n[hygiene.clones]\npipeline = "off"\n`);
    const errCfg = parseCanonConfig(`[project]\n[hygiene]\npreset = "full"\n\n[hygiene.clones]\npipeline = "error"\n`);
    const ws = mkdtempSync(join(tmpdir(), 'canon-pipe-d2-'));
    try {
      const seq7 = ['stage_one', 'stage_two', 'stage_three', 'stage_four', 'stage_five', 'stage_six', 'stage_seven'];
      const seq6 = ['mid_one', 'mid_two', 'mid_three', 'mid_four', 'mid_five', 'mid_six'];
      for (const [lang, ext, run] of [
        ['ts', 'ts', analyzeTsHygiene],
        ['py', 'py', analyzePythonHygiene],
        ['rs', 'rs', analyzeRustHygiene],
      ] as const) {
        const files = [
          { path: `src/flow/orch_a.${ext}`, content: makeOrchestrator(lang, 'orch_a', seq7, [], 3) },
          { path: `src/flow/orch_b.${ext}`, content: makeOrchestrator(lang, 'orch_b', seq7, ['extra_b'], 12) },
        ];
        const w = run({ program, config: warnCfg, workspaceRoot: ws, files }).filter(d => d.code === 'W515');
        expect(
          w.some(d => d.message.includes('Shared upstream call sequence')),
          `${lang}: ${w.map(d => d.message).join('\n')}`,
        ).toBe(true);
        expect(
          run({ program, config: offCfg, workspaceRoot: ws, files }).filter(
            d => d.code === 'W515' && d.message.includes('Shared upstream call sequence'),
          ),
        ).toEqual([]);
        const e = run({ program, config: errCfg, workspaceRoot: ws, files }).filter(
          d => d.code === 'W515' && d.message.includes('Shared upstream call sequence'),
        );
        expect(e.length).toBeGreaterThanOrEqual(1);
        expect(e.every(d => d.severity === 'error')).toBe(true);

        // Progressive banding [95, 88, 80]: 100% containment pair suppresses 86% (6/7) containment pair
        const bandedFiles = [
          ...files,
          { path: `src/flow/mid_a.${ext}`, content: makeOrchestrator(lang, 'mid_a', seq6, ['m_only_a'], 3) },
          { path: `src/flow/mid_b.${ext}`, content: makeOrchestrator(lang, 'mid_b', seq6, ['m_only_b', 'm_only_c'], 10) },
        ];
        const bp = run({ program, config: progCfg, workspaceRoot: ws, files: bandedFiles }).filter(
          d => d.code === 'W515' && d.message.includes('Shared upstream call sequence'),
        );
        expect(bp.some(d => d.message.includes('orch_a') || d.message.includes('orch_b'))).toBe(true);
        expect(bp.some(d => d.message.includes('mid_a') || d.message.includes('mid_b'))).toBe(false);
      }
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  test('Detector 3: oversized sibling adapter hooks across sibling dirs fire W515 across TS, Python, and Rust', () => {
    const program = minimalProgram();
    const cfg = parseCanonConfig(`[project]\n[hygiene]\npreset = "full"\n`);
    const ws = mkdtempSync(join(tmpdir(), 'canon-pipe-d3-'));
    try {
      const seq4 = ['prep_ctx', 'load_plan', 'apply_step', 'finalize_out'];
      for (const [lang, ext, run] of [
        ['ts', 'ts', analyzeTsHygiene],
        ['py', 'py', analyzePythonHygiene],
        ['rs', 'rs', analyzeRustHygiene],
      ] as const) {
        const files = [
          { path: `src/targets/alpha/emit.${ext}`, content: makeOrchestrator(lang, 'emit_target', seq4, [], 18) },
          { path: `src/targets/beta/emit.${ext}`, content: makeOrchestrator(lang, 'emit_target', seq4, ['beta_extra'], 24) },
        ];
        const d3 = run({ program, config: cfg, workspaceRoot: ws, files }).filter(d => d.code === 'W515');
        expect(
          d3.some(d => d.message.includes('Oversized sibling adapter hooks')),
          `${lang}: ${d3.map(d => d.message).join('\n')}`,
        ).toBe(true);
      }
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  test('Phase A/B polish: nested sub-block dedup, parentName clone_allowlist, K>=3 clustering, and direct-sibling-root hook scoping', () => {
    const program = minimalProgram();
    const fullCfg = parseCanonConfig(`[project]\n[hygiene]\npreset = "full"\n`);
    const allowCfg = parseCanonConfig(`[project]\n[hygiene]\npreset = "full"\n\n[hygiene.clones]\nallowlist = ["alpha_fn|beta_fn"]\n`);
    const ws = mkdtempSync(join(tmpdir(), 'canon-pipe-polish-'));
    try {
      // 1. Nested child sub-block suppressed when enclosing sub-block already matches
      const inner = makeBlock('ts', 'x', 14, '      ');
      const outer = `    if (x > 0) {\n${inner}\n    }\n    acc += 1;`;
      const nestedFiles = [
        { path: 'src/pipe_a.ts', content: makeDivergentWrapper('ts', 'alpha_fn', 'a', outer) },
        { path: 'src/pipe_b.ts', content: makeDivergentWrapper('ts', 'beta_fn', 'b', outer) },
      ];
      const subHits = analyzeTsHygiene({ program, config: fullCfg, workspaceRoot: ws, files: nestedFiles }).filter(
        d => d.code === 'W515' && /compound stage|sub-block/i.test(d.message),
      );
      expect(subHits).toHaveLength(1);

      // 2. clone_allowlist honors enclosing parentName pair ("alpha_fn|beta_fn")
      const allowedHits = analyzeTsHygiene({ program, config: allowCfg, workspaceRoot: ws, files: nestedFiles }).filter(
        d => d.code === 'W515' && /compound stage|sub-block/i.test(d.message),
      );
      expect(allowedHits).toEqual([]);

      // 3. K>=3 Detector 2 connected component clusters into 1 diagnostic (not C(3,2)=3)
      const seq7 = ['st1', 'st2', 'st3', 'st4', 'st5', 'st6', 'st7'];
      const k3Files = [
        { path: 'src/k/a.ts', content: makeOrchestrator('ts', 'orch_a', seq7, [], 3) },
        { path: 'src/k/b.ts', content: makeOrchestrator('ts', 'orch_b', seq7, ['xb'], 10) },
        { path: 'src/k/c.ts', content: makeOrchestrator('ts', 'orch_c', seq7, ['xc'], 17) },
      ];
      const k3Hits = analyzeTsHygiene({ program, config: fullCfg, workspaceRoot: ws, files: k3Files }).filter(
        d => d.code === 'W515' && d.message.includes('Shared upstream call sequence'),
      );
      expect(k3Hits).toHaveLength(1);
      expect(k3Hits[0]!.message).toContain('3 functions');

      // 4. Direct-sibling-root scoping: deep codegen/ leaf emitters do NOT trigger Detector 3 (4 calls), while depth-1 roots DO
      const seq4 = ['h1', 'h2', 'h3', 'h4'];
      const deepFiles = [
        { path: 'src/targets/alpha/codegen/leaf.ts', content: makeOrchestrator('ts', 'emit_leaf', seq4, [], 18) },
        { path: 'src/targets/beta/codegen/leaf.ts', content: makeOrchestrator('ts', 'emit_leaf', seq4, ['bx'], 24) },
      ];
      const deepHits = analyzeTsHygiene({ program, config: fullCfg, workspaceRoot: ws, files: deepFiles }).filter(
        d => d.code === 'W515' && d.message.includes('Oversized sibling adapter hooks'),
      );
      expect(deepHits).toEqual([]);
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });
});
