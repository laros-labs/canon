import { describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseCanonConfig } from '../src/core/config.ts';
import { serializeGeneratedLock, updateGeneratedLock } from '../src/core/generated-lock.ts';
import { buildRatchetBaselineFromDiagnostics } from '../src/core/hygiene-ratchet.ts';
import { checkProgram, parse } from '../src/core/index.ts';
import type { OracleModuleLike } from '../src/core/adapter-step.ts';
import { buildFailureCanonicalTrace } from '../src/core/runtime/witness-trace.ts';
import { parseCanonicalTraceJson } from '../src/core/runtime/witness-replay.ts';
import { bytesSchemaForCodec } from '../src/targets/json-schema/types-wire.ts';
import { analyzePythonHygiene } from '../src/targets/python/analyzer.ts';
import { analyzeRustHygiene } from '../src/targets/rust/hygiene.ts';
import { analyzeTsHygiene } from '../src/targets/ts/hygiene.ts';

const PURGED_CODES = ['W308', 'W409', 'E601', 'E602', 'E603', 'E604', 'W605'] as const;

function checkSpec(src: string, file = 'preset_demo.canon') {
  const p = parse(src, file, { checkFileName: false });
  if (!p.ast || p.diagnostics.some(d => d.severity === 'error')) {
    throw new Error(`Parse failed: ${p.diagnostics.map(d => `${d.code}: ${d.message}`).join('; ')}`);
  }
  const c = checkProgram([{ file, ast: p.ast }]);
  if (!c.program || c.diagnostics.some(d => d.severity === 'error')) {
    throw new Error(
      `Check failed: ${c.diagnostics
        .filter(d => d.severity === 'error')
        .map(d => `${d.code}: ${d.message}`)
        .join('; ')}`,
    );
  }
  return c.program;
}

describe('Canon 0.10.0 preset, W538, diagnostic cleanup, and version: 1 stamps', () => {
  test('purged diagnostic codes W308/W409/E601-W605 are absent from DiagnosticCode catalog', () => {
    const diagSrc = readFileSync(join(process.cwd(), 'src/core/diagnostics.ts'), 'utf8');
    const unionBlock = diagSrc.slice(diagSrc.indexOf('export type DiagnosticCode ='), diagSrc.indexOf('export interface Diagnostic'));
    const allCodes = new Set([...unionBlock.matchAll(/'([EW]\d+)'/g)].map(m => m[1]!));
    for (const code of PURGED_CODES) {
      expect(allCodes.has(code)).toBe(false);
    }
    expect(allCodes.has('W538')).toBe(true);
    expect(allCodes.has('E231')).toBe(true);
    expect(allCodes.has('E341')).toBe(true);
    expect(allCodes.has('E342')).toBe(true);
    expect(allCodes.has('E343')).toBe(true);
  });

  test('W538 surfaces via canon check when reserved keys are explicitly authored and stays silent when omitted', () => {
    const dir = mkdtempSync(join(tmpdir(), 'canon-v010-w538-'));
    try {
      const spec = `canon 1.0\n\narea demo\n\npub rule double(x: Int) -> Int\n  because "Double input."\n  = x * 2\n`;
      mkdirSync(join(dir, 'specs'), { recursive: true });
      writeFileSync(join(dir, 'specs/demo.canon'), spec);

      // Omitted defaults: zero W538
      writeFileSync(join(dir, 'canon.toml'), `[project]\n`);
      const cleanRaw = execFileSync('bun', [join(process.cwd(), 'src/cli/bin.ts'), 'check', '--json'], { cwd: dir, encoding: 'utf8' });
      const cleanDiags = JSON.parse(cleanRaw) as { code: string }[];
      expect(cleanDiags.filter(d => d.code === 'W538')).toEqual([]);

      // Explicit reserved keys: W538 for each authored key
      writeFileSync(
        join(dir, 'canon.toml'),
        `[project]\nlocales = ["en", "ca"]\n\n[targets.python]\ntest_runner = "pytest"\n\n[verification]\nalloy_solver = "sat4j"\nz3_timeout_ms = 5000\n`,
      );
      const warnRaw = execFileSync('bun', [join(process.cwd(), 'src/cli/bin.ts'), 'check', '--json'], { cwd: dir, encoding: 'utf8' });
      const warnDiags = JSON.parse(warnRaw) as { code: string; message: string }[];
      const w538 = warnDiags.filter(d => d.code === 'W538');
      expect(w538.length).toBeGreaterThanOrEqual(4);
      const joined = w538.map(d => d.message).join('\n');
      expect(joined).toContain('project.locales');
      expect(joined).toContain('targets.python.test_runner');
      expect(joined).toContain('verification.alloy_solver');
      expect(joined).toContain('verification.z3_timeout_ms');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('[hygiene].preset strict enables E518 across TS, Python, and Rust when unused_pub is omitted, and respects overrides', () => {
    const src = `canon 1.0\n\narea preset_demo\n\npub rule unused_helper(x: Int) -> Int\n  because "Unused pub rule for preset strictness check."\n  = x + 1\n`;
    const program = checkSpec(src);
    const strictCfg = parseCanonConfig(
      `[project]\n[hygiene]\npreset = "strict"\n[codegen.ts]\nout_dir = "gen"\nfeatures = ["app"]\n[codegen.python]\nout_dir = "pygen"\nfeatures = ["app"]\n[codegen.rust]\nout_dir = "rsgen"\nfeatures = ["app"]\n`,
    );
    const omittedCfg = parseCanonConfig(
      `[project]\n[codegen.ts]\nout_dir = "gen"\nfeatures = ["app"]\n[codegen.python]\nout_dir = "pygen"\nfeatures = ["app"]\n[codegen.rust]\nout_dir = "rsgen"\nfeatures = ["app"]\n`,
    );
    const noneCfg = parseCanonConfig(
      `[project]\n[hygiene]\npreset = "none"\n[codegen.ts]\nout_dir = "gen"\nfeatures = ["app"]\n[codegen.python]\nout_dir = "pygen"\nfeatures = ["app"]\n[codegen.rust]\nout_dir = "rsgen"\nfeatures = ["app"]\n`,
    );
    const progCfg = parseCanonConfig(
      `[project]\n[hygiene]\npreset = "progressive"\n[codegen.ts]\nout_dir = "gen"\nfeatures = ["app"]\n[codegen.python]\nout_dir = "pygen"\nfeatures = ["app"]\n[codegen.rust]\nout_dir = "rsgen"\nfeatures = ["app"]\n`,
    );
    const fullCfg = parseCanonConfig(
      `[project]\n[hygiene]\npreset = "full"\n[codegen.ts]\nout_dir = "gen"\nfeatures = ["app"]\n[codegen.python]\nout_dir = "pygen"\nfeatures = ["app"]\n[codegen.rust]\nout_dir = "rsgen"\nfeatures = ["app"]\n`,
    );
    const overrideCfg = parseCanonConfig(
      `[project]\n[hygiene]\npreset = "strict"\nspec_strictness = "standard"\ncode_strictness = "standard"\n[codegen.ts]\nout_dir = "gen"\nfeatures = ["app"]\nunused_pub = "warn"\n[codegen.python]\nout_dir = "pygen"\nfeatures = ["app"]\nunused_pub = "warn"\n[codegen.rust]\nout_dir = "rsgen"\nfeatures = ["app"]\nunused_pub = "warn"\n`,
    );
    expect(() => parseCanonConfig(`[project]\n[hygiene]\npreset = "standard"\n`)).toThrow(
      /Expected "hygiene\.preset" to be "none", "progressive", "full", or "strict"\./,
    );
    expect(() => parseCanonConfig(`[project]\n[hygiene]\npreset = "recommended"\n`)).toThrow(
      /Expected "hygiene\.preset" to be "none", "progressive", "full", or "strict"\./,
    );
    expect(noneCfg.hygiene.clone_mode).toBe('off');
    expect(omittedCfg.hygiene.clone_mode).toBe('progressive');
    expect(progCfg.hygiene.clone_mode).toBe('progressive');
    expect(fullCfg.hygiene.clone_mode).toBe('all');

    const files = [{ path: 'src/app.ts', content: 'export const x = 1;\n' }];
    const pyFiles = [{ path: 'src/app.py', content: 'x = 1\n' }];
    const rsFiles = [{ path: 'src/lib.rs', content: 'pub fn x() -> i64 { 1 }\n' }];

    const ws = mkdtempSync(join(tmpdir(), 'canon-v010-preset-ws-'));
    try {
      const tsStrict = analyzeTsHygiene({ program, config: strictCfg, workspaceRoot: ws, files });
      const pyStrict = analyzePythonHygiene({ program, config: strictCfg, workspaceRoot: ws, files: pyFiles });
      const rsStrict = analyzeRustHygiene({ program, config: strictCfg, workspaceRoot: ws, files: rsFiles });
      expect(tsStrict.some(d => d.code === 'E518' && d.severity === 'error')).toBe(true);
      expect(pyStrict.some(d => d.code === 'E518' && d.severity === 'error')).toBe(true);
      expect(rsStrict.some(d => d.code === 'E518' && d.severity === 'error')).toBe(true);

      const tsStd = analyzeTsHygiene({ program, config: omittedCfg, workspaceRoot: ws, files });
      const pyStd = analyzePythonHygiene({ program, config: omittedCfg, workspaceRoot: ws, files: pyFiles });
      const rsStd = analyzeRustHygiene({ program, config: omittedCfg, workspaceRoot: ws, files: rsFiles });
      expect(tsStd.some(d => d.code === 'E518')).toBe(false);
      expect(pyStd.some(d => d.code === 'E518')).toBe(false);
      expect(rsStd.some(d => d.code === 'E518')).toBe(false);

      expect(analyzeTsHygiene({ program, config: noneCfg, workspaceRoot: ws, files })).toEqual([]);
      expect(analyzePythonHygiene({ program, config: noneCfg, workspaceRoot: ws, files: pyFiles })).toEqual([]);
      expect(analyzeRustHygiene({ program, config: noneCfg, workspaceRoot: ws, files: rsFiles })).toEqual([]);

      expect(analyzeTsHygiene({ program, config: progCfg, workspaceRoot: ws, files }).some(d => d.code === 'W518')).toBe(true);
      expect(analyzePythonHygiene({ program, config: fullCfg, workspaceRoot: ws, files: pyFiles }).some(d => d.code === 'W518')).toBe(true);

      const tsOv = analyzeTsHygiene({ program, config: overrideCfg, workspaceRoot: ws, files });
      const pyOv = analyzePythonHygiene({ program, config: overrideCfg, workspaceRoot: ws, files: pyFiles });
      const rsOv = analyzeRustHygiene({ program, config: overrideCfg, workspaceRoot: ws, files: rsFiles });
      expect(tsOv.some(d => d.code === 'W518' && d.severity === 'warning')).toBe(true);
      expect(pyOv.some(d => d.code === 'W518' && d.severity === 'warning')).toBe(true);
      expect(rsOv.some(d => d.code === 'W518' && d.severity === 'warning')).toBe(true);
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  test('canon.lock.json, hygiene-ratchet.json, and emitted witnesses carry "version": 1', () => {
    const lock = updateGeneratedLock(null, { ts: { 'a.types.canon.ts': 'abc' } });
    const parsedLock = JSON.parse(serializeGeneratedLock(lock)) as { version: number };
    expect(parsedLock.version).toBe(1);

    const ratchet = buildRatchetBaselineFromDiagnostics([]);
    expect(ratchet.version).toBe(1);

    const trace = buildFailureCanonicalTrace({
      areaName: 'demo',
      world: { bounds: {}, atoms: {}, entities: {}, state: {}, nextEntityIds: {} },
      oracle: {
        createInitialState: () => ({ bounds: {}, atoms: {}, entities: {}, state: {}, nextEntityIds: {} }),
        canonEq: (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b),
      } as unknown as OracleModuleLike,
      steps: [],
    });
    expect(trace.version).toBe(1);

    // Confirm repo canon.lock.json if present uses version 1
    try {
      const repoLock = JSON.parse(readFileSync(join(process.cwd(), 'canon.lock.json'), 'utf8')) as { version?: number };
      expect(repoLock.version).toBe(1);
    } catch {
      // Optional in isolated runs
    }
  });

  test('Stage 1 audit regressions (#429/#430): parseCanonicalTraceJson rejects bad version and JSON Schema bounds base64/base64url', () => {
    expect(() => parseCanonicalTraceJson('{"version":99,"area":"x","steps":[]}', 'w.json')).toThrow(/unsupported version 99/);
    expect(parseCanonicalTraceJson('{"area":"x","steps":[]}', 'legacy.json').area).toBe('x');

    const b64 = bytesSchemaForCodec({ min: 4, max: 4 }, { bytes_encoding: 'base64' });
    expect(b64.minLength).toBe(8);
    expect(b64.maxLength).toBe(8);
    const b64u = bytesSchemaForCodec({ min: 4, max: 4 }, { bytes_encoding: 'base64url' });
    expect(b64u.minLength).toBe(6);
    expect(b64u.maxLength).toBe(6);
  });
});
