import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
  checkFile,
  checkProgram,
  enumerateFiniteValues,
  EvalAbortError,
  evalPureExpr,
  evaluatePreToolHook,
  format,
  formatDiagnosticsHuman,
  formatTaskContract,
  parseTaskContract,
  lex,
  parse,
  parseGeneratedLock,
  resolveProgram,
  toPosixPath,
  VERSION,
} from '../src/core/index.ts';
import { generateOracleCode } from '../src/targets/ts/emitter.ts';
import { EMBEDDED_LLMS_MD } from '../src/cli/embedded-llms.ts';
import { EMBEDDED_REVIEW_MD } from '../src/cli/embedded-review.ts';
import { EMBEDDED_SKILL_MD } from '../src/cli/embedded-skill.ts';

const ROOT = resolve(import.meta.dirname, '..');
const TSC_JS = join(ROOT, 'node_modules', 'typescript', 'bin', 'tsc');

function getNodeMajorVersion(nodePath: string): number | null {
  const ver = spawnSync(nodePath, ['-v'], { encoding: 'utf8' });
  if (ver.status !== 0) return null;
  const match = /^v(\d+)\./.exec(ver.stdout.trim());
  return match !== null ? Number(match[1]) : null;
}

function resolveNodeBin(): string {
  const probe = spawnSync('which', ['node'], { encoding: 'utf8' });
  if (probe.status === 0 && probe.stdout.trim().length > 0) {
    const candidate = probe.stdout.trim();
    const major = getNodeMajorVersion(candidate);
    if (major !== null && major >= 22) return candidate;
  }
  const nvmDir = join(homedir(), '.nvm', 'versions', 'node');
  if (existsSync(nvmDir)) {
    const versions = readdirSync(nvmDir)
      .map(dir => {
        const m = /^v(\d+)\.(\d+)\.(\d+)$/.exec(dir);
        return m !== null ? { dir, major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]) } : null;
      })
      .filter((v): v is { dir: string; major: number; minor: number; patch: number } => v !== null && v.major >= 22)
      .sort((a, b) => b.major - a.major || b.minor - a.minor || b.patch - a.patch);
    for (const v of versions) {
      const candidate = join(nvmDir, v.dir, 'bin', 'node');
      if (existsSync(candidate)) return candidate;
    }
  }
  return 'node';
}

const NODE_BIN = resolveNodeBin();

function runCli(args: readonly string[], options?: { cwd?: string; stdin?: string; env?: Record<string, string> }) {
  return spawnSync(process.execPath, [join(ROOT, 'src/cli/bin.ts'), ...args], {
    cwd: options?.cwd ?? ROOT,
    input: options?.stdin,
    encoding: 'utf8',
    env: { ...process.env, ...(options?.env ?? {}) },
  });
}

function collectTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...collectTsFiles(full));
    else if (entry.isFile() && entry.name.endsWith('.ts')) out.push(full);
  }
  return out;
}

function countLines(content: string): number {
  if (content.length === 0) return 0;
  const trimmed = content.endsWith('\r\n') ? content.slice(0, -2) : content.endsWith('\n') ? content.slice(0, -1) : content;
  return trimmed.length === 0 ? 1 : trimmed.split(/\r?\n/).length;
}

function runStrictTsc(paths: readonly string[]): void {
  const res = spawnSync(
    process.execPath,
    [
      TSC_JS,
      '--noEmit',
      '--strict',
      '--noUncheckedIndexedAccess',
      '--erasableSyntaxOnly',
      '--verbatimModuleSyntax',
      '--noUnusedLocals',
      '--noPropertyAccessFromIndexSignature',
      '--target',
      'ES2023',
      '--module',
      'preserve',
      '--moduleResolution',
      'bundler',
      ...paths,
    ],
    { cwd: ROOT, encoding: 'utf8' },
  );
  if (res.status !== 0) {
    throw new Error(`strict tsc failed:\n${res.stderr}\n${res.stdout}`);
  }
}

describe('Polish Wave 2 — §1 Architecture, Dogfooding & Purity', () => {
  test('repo-root canon check passes with 0 diagnostics', () => {
    const res = runCli(['check', '--json']);
    expect(res.status).toBe(0);
    expect(JSON.parse(res.stdout)).toEqual([]);
  }, 30_000);

  test('static architecture invariants hold across src/', () => {
    const coreFiles = collectTsFiles(join(ROOT, 'src', 'core'));
    const allSrcFiles = collectTsFiles(join(ROOT, 'src'));
    const codegenFiles = collectTsFiles(join(ROOT, 'src', 'targets', 'ts', 'codegen'));

    for (const file of coreFiles) {
      const txt = readFileSync(file, 'utf8');
      expect(txt).not.toMatch(/from\s+['"](?:node:|bun:|typescript(?:\/|['"]))/);
      expect(txt).not.toMatch(/require\s*\(\s*['"](?:node:|bun:|typescript)/);
    }

    const lockPath = join(ROOT, 'canon.lock.json');
    const parsedLock = existsSync(lockPath) ? parseGeneratedLock(readFileSync(lockPath, 'utf8')) : null;
    const lockedFiles = new Set<string>();
    if (parsedLock !== null) {
      for (const targetFiles of Object.values(parsedLock.targets)) {
        for (const rel of Object.keys(targetFiles)) lockedFiles.add(rel);
      }
    }

    for (const file of allSrcFiles) {
      const txt = readFileSync(file, 'utf8');
      expect(txt).not.toMatch(/\bBun\.(?:file|write|spawn|spawnSync|serve)\b/);
      if (!lockedFiles.has(toPosixPath(relative(ROOT, file)))) {
        expect(countLines(txt)).toBeLessThanOrEqual(600);
      }
    }

    const wireCastExcludedRe = /^(app-codec.*|zod-.*|store-.*|adapter-.*|app-row-.*|app-contracts.*)\.ts$/;
    for (const file of codegenFiles) {
      const base = file.split(/[\\/]/).pop() ?? '';
      if (wireCastExcludedRe.test(base)) continue;
      const txt = readFileSync(file, 'utf8');
      expect(txt).not.toContain('as unknown as');
    }
  });
});

describe('Polish Wave 2 — §2 Generated TS Oracle Quality', () => {
  test('minimal pure oracle and rich stateful oracle pass strict tsc (--noUnusedLocals, --noPropertyAccessFromIndexSignature), zero as-unknown-as, and CANON_RESULT_BRAND', async () => {
    const minimalSrc = `canon 1.0
area minimal
rule add1(x: Int) -> Int because "Adds one." = x + 1
`;
    const richSrc = `canon 1.0
area rich
enum Err = bad
record FakeRes { ok: Bool, value: Int, tag: String }
state {
  scores: Map<String, Int> = map_empty()
}
rule min_safe(xs: List<Int>) -> Int because "Uses lazy min_of." = min_of(xs, 0)
rule max_safe(xs: Set<Int>) -> Int because "Uses lazy max_of." = max_of(xs, 0)
rule make_fake() -> FakeRes because "Record with ok/value/tag fields." = FakeRes { ok: true, value: 1, tag: "x" }
action bump(k: String, v: Int) -> Int ! Err because "Updates map and returns Result." {
  refuse when v < 0 => bad
  state.scores := put(state.scores, k, v)
  return next(unwrap_or(get(state.scores, k), 0))
}
`;
    const minParsed = parse(minimalSrc, 'minimal.canon');
    const richParsed = parse(richSrc, 'rich.canon');
    expect(minParsed.diagnostics).toEqual([]);
    expect(richParsed.diagnostics).toEqual([]);

    const minChecked = checkProgram([{ file: 'minimal.canon', ast: minParsed.ast! }]);
    const richChecked = checkProgram([{ file: 'rich.canon', ast: richParsed.ast! }]);
    expect(minChecked.diagnostics).toEqual([]);
    expect(richChecked.diagnostics).toEqual([]);

    const minOracle = generateOracleCode(minChecked.program.areas.get('minimal')!, minChecked.program);
    const richOracle = generateOracleCode(richChecked.program.areas.get('rich')!, richChecked.program);
    expect(minOracle).not.toContain('as unknown as');
    expect(richOracle).not.toContain('as unknown as');
    expect(richOracle).toContain('CANON_RESULT_BRAND');

    const tmpDir = mkdtempSync(join(tmpdir(), 'canon-polish2-oracle-'));
    try {
      symlinkSync(join(ROOT, 'node_modules'), join(tmpDir, 'node_modules'), 'dir');
      const minPath = join(tmpDir, 'minimal.oracle.gen.ts');
      const richPath = join(tmpDir, 'rich.oracle.gen.ts');
      writeFileSync(minPath, minOracle, 'utf8');
      writeFileSync(richPath, richOracle, 'utf8');

      runStrictTsc([minPath, richPath]);

      const mod = (await import(pathToFileURL(richPath).href)) as {
        ok: <T, E = never>(v: T) => unknown;
        err: <E, T = never>(e: E) => unknown;
        canonCompare: (a: unknown, b: unknown) => number;
      };
      expect(mod.ok(1n)).toEqual({ ok: true, value: 1n });
      // Comparing branded ok(1n) vs unbranded user records must not crash or collapse to Result comparator
      const fakeTrue = { ok: true, value: 1n, tag: 'x' };
      const fakeFalse = { ok: false, value: 1n, tag: 'x' };
      expect(mod.canonCompare(fakeTrue, fakeFalse)).not.toBe(0);
      expect(mod.canonCompare(mod.ok(1n), fakeTrue)).not.toBe(0);
      expect(mod.canonCompare(mod.ok(1n), mod.err(1n))).toBeGreaterThan(0);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 15_000);
});

describe('Polish Wave 2 — §3 Front End, Lexer & Diagnostics Ergonomics', () => {
  test('BOM handling, bare CR line endings, and astral Unicode E101 span', () => {
    const singleBom = lex('\uFEFFcanon 0.8\narea sample\n', 'sample.canon');
    expect(singleBom.diagnostics).toEqual([]);
    expect(singleBom.tokens[0]!.span.start).toEqual({ line: 1, col: 1, offset: 1 });

    const doubleBom = lex('\uFEFF\uFEFFcanon 0.8\n', 'sample.canon');
    expect(doubleBom.diagnostics.map(d => d.code)).toEqual(['E101']);
    expect(doubleBom.diagnostics[0]!.span.start.col).toBe(1);

    const bareCr = lex('canon 1.0\rarea sample\rrule f() -> Int = 1\r', 'sample.canon');
    expect(bareCr.diagnostics).toEqual([]);
    const areaTok = bareCr.tokens.find(t => t.text === 'area');
    const ruleTok = bareCr.tokens.find(t => t.text === 'rule');
    expect(areaTok?.span.start.line).toBe(2);
    expect(areaTok?.span.start.col).toBe(1);
    expect(ruleTok?.span.start.line).toBe(3);
    expect(ruleTok?.span.start.col).toBe(1);

    const crlf = lex('canon 1.0\r\narea sample\r\n', 'sample.canon');
    expect(crlf.tokens.find(t => t.text === 'area')?.span.start).toEqual({ line: 2, col: 1, offset: 11 });

    const astral = lex('canon 1.0\n🚀\n', 'sample.canon');
    expect(astral.diagnostics.map(d => d.code)).toEqual(['E101']);
    const span = astral.diagnostics[0]!.span;
    expect(span.end.col - span.start.col).toBe(1);
  });

  test('tab-aware diagnostic carets, CJK grid alignment, and Because closing-] comments', () => {
    const tabbedSrc = 'canon 1.0\narea sample\nrule f() -> Int because "Tab caret test." =\n\t\tunknown_sym\n';
    const parsed = parse(tabbedSrc, 'sample.canon', { checkFileName: false });
    expect(parsed.diagnostics).toEqual([]);
    const checked = checkFile({ file: 'sample.canon', ast: parsed.ast! });
    const human = formatDiagnosticsHuman(checked.diagnostics, new Map([['sample.canon', tabbedSrc]]));
    expect(human).toContain('  4 | \t\tunknown_sym');
    expect(human).toContain('    | \t\t^');

    const cjkSrc = `canon 1.0
area sample
enum Tier = free | pro | vip
grid g(t: Tier) -> String because "CJK padding test." {
  | t | => label |
  | free | => "普通" |
  | pro | => "超级会员" |
  | vip | => "vip" |
}
`;
    const cjkParsed = parse(cjkSrc, 'sample.canon', { checkFileName: false });
    expect(cjkParsed.diagnostics).toEqual([]);
    const formattedCjk = format(cjkParsed.ast!);
    const cjkRows = formattedCjk.split('\n').filter(l => l.trimStart().startsWith('|'));
    expect(cjkRows.length).toBe(4);
    const visualWidth = (s: string): number => {
      let w = 0;
      for (const ch of s) {
        const cp = ch.codePointAt(0)!;
        w += cp >= 0x4e00 && cp <= 0x9fff ? 2 : 1;
      }
      return w;
    };
    const visualWidths = cjkRows.map(visualWidth);
    expect(new Set(visualWidths).size).toBe(1);
    // "vip" (ASCII) takes more UTF-16 code units than "超级会员" (wide CJK) for the same visual width
    expect(cjkRows[3]!.length).toBeGreaterThan(cjkRows[2]!.length);

    const becauseCommentSrc = `canon 1.0
area sample
rule r(x: Int) -> Int
  because "Checks x." [
    "ADR-1"
    -- comment before closing bracket
  ] {
  when x > 0 => 1
  otherwise => 0
}
`;
    const bcAst = parse(becauseCommentSrc, 'sample.canon', { checkFileName: false }).ast!;
    const formattedBc = format(bcAst);
    const commentIdx = formattedBc.indexOf('-- comment before closing bracket');
    const braceIdx = formattedBc.indexOf('{');
    expect(commentIdx).toBeGreaterThan(-1);
    expect(braceIdx).toBeGreaterThan(commentIdx);
  });

  test('E302 uncovered witnesses generalize trailing columns to _ and diversify leading samples', () => {
    const trailingSrc = `canon 1.0
area sample
enum Tier = free | gold
enum Region = us | eu | apac
grid g(tier: Tier, region: Region) -> Int because "Misses all gold regions." {
  | tier | region | => out |
  | free | _      | => 1   |
}
`;
    const trailingRes = checkFile({ file: 'sample.canon', ast: parse(trailingSrc, 'sample.canon', { checkFileName: false }).ast! });
    const e302Trailing = trailingRes.diagnostics.find(d => d.code === 'E302');
    expect(e302Trailing?.message).toContain('(tier = gold, region = _)');
    expect(e302Trailing?.message).not.toContain('total)');

    const diverseSrc = `canon 1.0
area sample
enum A = a1 | a2 | a3 | a4 | a5 | a6
enum B = b1 | b2 | b3
grid g(a: A, b: B) -> Int because "Only covers b1, leaving b2 and b3 across all 6 A values." {
  | a | b  | => out |
  | _ | b1 | => 1   |
}
`;
    const diverseRes = checkFile({ file: 'sample.canon', ast: parse(diverseSrc, 'sample.canon', { checkFileName: false }).ast! });
    const e302Diverse = diverseRes.diagnostics.find(d => d.code === 'E302')!;
    // Must sample across distinct A values (a1..a5) instead of repeating a1/a2 adjacent tuples
    expect(e302Diverse.message).toContain('a = a1');
    expect(e302Diverse.message).toContain('a = a3');
    expect(e302Diverse.message).toContain('a = a5');
  });
});

describe('Polish Wave 2 — §4 Semantics & Evaluator Cleanliness', () => {
  test('lazy min_of / max_of defaults do not abort on non-empty collections and do abort on empty ones', async () => {
    const src = `canon 1.0
area lazy_agg
rule min_nonempty() -> Int because "Non-empty min_of skips aborting default." = min_of([3, 1, 2], 1 div 0)
rule max_nonempty() -> Int because "Non-empty max_of skips aborting default." = max_of([1, 2], 1 div 0)
rule min_empty() -> Int because "Empty min_of evaluates aborting default." = let xs: List<Int> = []; min_of(xs, 1 div 0)
rule max_empty() -> Int because "Empty max_of evaluates aborting default." = let xs: Set<Int> = {}; max_of(xs, 1 div 0)
`;
    const parsed = parse(src, 'lazy_agg.canon');
    expect(parsed.diagnostics).toEqual([]);
    const checked = checkProgram([{ file: 'lazy_agg.canon', ast: parsed.ast! }]);
    expect(checked.diagnostics).toEqual([]);

    const area = checked.program.areas.get('lazy_agg')!;
    const evalRule = (name: string) => {
      const entry = area.callables.get(name)!;
      if (entry.kind !== 'rule' || entry.decl.body.kind !== 'expr') throw new Error('expected expr rule');
      return evalPureExpr(entry.decl.body.expr, new Map(), area, checked.program);
    };

    expect(evalRule('min_nonempty')).toEqual({ kind: 'int', value: 1n });
    expect(evalRule('max_nonempty')).toEqual({ kind: 'int', value: 2n });
    expect(() => evalRule('min_empty')).toThrow(EvalAbortError);
    expect(() => evalRule('max_empty')).toThrow(EvalAbortError);

    const oracleCode = generateOracleCode(area, checked.program);
    const tmpDir = mkdtempSync(join(tmpdir(), 'canon-lazy-agg-'));
    try {
      symlinkSync(join(ROOT, 'node_modules'), join(tmpDir, 'node_modules'), 'dir');
      const outFile = join(tmpDir, 'lazy_agg.oracle.gen.ts');
      writeFileSync(outFile, oracleCode, 'utf8');
      const mod = (await import(pathToFileURL(outFile).href)) as {
        min_nonempty: () => bigint;
        max_nonempty: () => bigint;
        min_empty: () => bigint;
        max_empty: () => bigint;
      };
      expect(mod.min_nonempty()).toBe(1n);
      expect(mod.max_nonempty()).toBe(2n);
      expect(() => mod.min_empty()).toThrow();
      expect(() => mod.max_empty()).toThrow();
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('enumerateFiniteValues returns null when subset parentEnum cannot be resolved', () => {
    const p = parse('canon 1.0\narea sample\n', 'sample.canon');
    const resolved = resolveProgram([{ file: 'sample.canon', ast: p.ast! }]);
    const area = resolved.program.areas.get('sample')!;
    const vals = enumerateFiniteValues(
      { kind: 'subset', area: 'sample', name: 'OrphanSub', parentEnum: { area: 'missing', name: 'Ghost' }, members: ['a', 'b'] },
      area,
      resolved.program,
    );
    expect(vals).toBeNull();
  });

  test('grid skip when subset narrowing survives full-coverage any_of', () => {
    const src = `canon 1.0
area sample
enum E = a | b | c | d
  subset ABC = a | b | c
rule need_abc(x: ABC) -> Int because "Requires ABC." = 1
grid g(x: E) -> Int because "Full coverage any_of must preserve skip when ABC narrowing." {
  skip when x == d because "Excludes d."
  | x       | => out         |
  | a, b, c | => need_abc(x) |
}
`;
    const parsed = parse(src, 'sample.canon', { checkFileName: false });
    expect(parsed.diagnostics).toEqual([]);
    const res = checkFile({ file: 'sample.canon', ast: parsed.ast! });
    expect(res.diagnostics).toEqual([]);
  });

  test('imports only nonexistent area: E201 in strictImportsOnly / manifest mode, permissive in standalone checks', () => {
    const src = `canon 1.0
area sample
  imports only nonexistent_area
rule simple_flag() -> Bool because "Simple rule." = true
`;
    const ast = parse(src, 'sample.canon', { checkFileName: false }).ast!;
    expect(checkProgram([{ file: 'sample.canon', ast }]).diagnostics).toEqual([]);
    expect(checkProgram([{ file: 'sample.canon', ast }], { strictImportsOnly: true }).diagnostics.map(d => d.code)).toEqual(['E201']);

    const paymentsAst = parse(readFileSync(join(ROOT, 'examples/payments.canon'), 'utf8'), 'examples/payments.canon').ast!;
    const routingAst = parse(readFileSync(join(ROOT, 'examples/routing.canon'), 'utf8'), 'examples/routing.canon').ast!;
    // Standalone multi-file check without strictImportsOnly does not emit E201 for external imports only areas
    const standalone = checkProgram([
      { file: 'examples/payments.canon', ast: paymentsAst },
      { file: 'examples/routing.canon', ast: routingAst },
    ]);
    expect(standalone.diagnostics.some(d => d.code === 'E201')).toBe(false);

    const tmpDir = mkdtempSync(join(tmpdir(), 'canon-imports-only-'));
    try {
      mkdirSync(join(tmpDir, 'specs'), { recursive: true });
      writeFileSync(join(tmpDir, 'canon.toml'), '[project]\nspecs_dir = "specs"\n', 'utf8');
      writeFileSync(join(tmpDir, 'specs/sample.canon'), src, 'utf8');
      const manifestRun = runCli(['check', '--json'], { cwd: tmpDir });
      expect(manifestRun.status).toBe(1);
      const diags = JSON.parse(manifestRun.stdout) as { code: string }[];
      expect(diags.map(d => d.code)).toEqual(['E201']);

      // Explicit file args remain permissive even when canon.toml is present
      const explicitRun = runCli(['check', '--json', 'specs/sample.canon'], { cwd: tmpDir });
      expect(explicitRun.status).toBe(0);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('Polish Wave 2 — §5 CLI & Packaging Polish', () => {
  let tmpDistRoot = '';

  beforeAll(() => {
    tmpDistRoot = mkdtempSync(join(tmpdir(), 'canon-polish2-dist-'));
    const buildRes = spawnSync(NODE_BIN, [TSC_JS, '-p', join(ROOT, 'tsconfig.build.json'), '--outDir', join(tmpDistRoot, 'dist')], {
      cwd: ROOT,
      encoding: 'utf8',
    });
    if (buildRes.status !== 0) {
      throw new Error(`tsc build failed:\n${buildRes.stdout}\n${buildRes.stderr}`);
    }
    const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as Record<string, unknown>;
    writeFileSync(join(tmpDistRoot, 'package.json'), JSON.stringify({ ...pkg, type: 'module' }, null, 2), 'utf8');
    symlinkSync(join(ROOT, 'node_modules'), join(tmpDistRoot, 'node_modules'), 'dir');
  }, 60_000);

  afterAll(() => {
    if (tmpDistRoot.length > 0) rmSync(tmpDistRoot, { recursive: true, force: true });
  });

  test('VERSION matches package.json and Node 22+ createRequire loads dist/cli/index.js without side effects', () => {
    const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as {
      version: string;
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    expect(VERSION).toBe(pkg.version);
    expect(pkg.dependencies?.['fast-check']).toBe('^4.0.0');
    expect(pkg.dependencies?.['typescript']).toBe('^5.8.0');
    expect(pkg.devDependencies?.['fast-check']).toBeUndefined();
    expect(pkg.devDependencies?.['typescript']).toBeUndefined();
    expect((pkg as Record<string, unknown>)['peerDependencies']).toBeUndefined();

    const script = [
      "import { createRequire } from 'node:module';",
      'const req = createRequire(import.meta.url);',
      "const cli = req('./dist/cli/index.js');",
      "if (typeof cli.main !== 'function' || cli.main !== cli.mainAsync) process.exit(1);",
      "process.stdout.write('loaded-ok');",
    ].join(' ');
    const res = spawnSync(NODE_BIN, ['--input-type=module', '-e', script], { cwd: tmpDistRoot, encoding: 'utf8' });
    expect(res.status).toBe(0);
    expect(res.stdout).toBe('loaded-ok');
  });

  test('CLI help, no-args exit 2 to stderr, fmt dedup, diff non-git, --config nested, and hook decision validation', () => {
    const noArgs = runCli([]);
    expect(noArgs.status).toBe(2);
    expect(noArgs.stdout).toBe('');
    expect(noArgs.stderr).toContain('Usage:');

    for (const helpArgs of [
      ['--help'],
      ['-h'],
      ['check', '--help'],
      ['fmt', '--help'],
      ['codegen', '--help'],
      ['diff', '--help'],
      ['docs', '--help'],
      ['skill', '--help'],
      ['hook', '--help'],
      ['hook', 'pre-tool', '--help'],
    ]) {
      const h = runCli(helpArgs);
      expect(h.status).toBe(0);
      expect(h.stdout).toContain('Usage:');
      expect(h.stderr).toBe('');
    }
    expect(runCli(['--help']).stdout).toContain('--version');
    expect(EMBEDDED_LLMS_MD).toBe(readFileSync(join(ROOT, 'LLMS.md'), 'utf8'));
    expect(EMBEDDED_SKILL_MD).toBe(readFileSync(join(ROOT, 'skills/canon/SKILL.md'), 'utf8'));
    expect(EMBEDDED_REVIEW_MD).toBe(readFileSync(join(ROOT, 'docs/SPEC_REVIEW.md'), 'utf8'));
    expect(runCli(['docs']).stdout.trimEnd()).toBe(EMBEDDED_LLMS_MD.trimEnd());
    expect(runCli(['docs', '--skill']).stdout.trimEnd()).toBe(EMBEDDED_SKILL_MD.trimEnd());
    expect(runCli(['docs', '--review']).stdout.trimEnd()).toBe(EMBEDDED_REVIEW_MD.trimEnd());
    expect(runCli(['docs', '--skill', '--review']).status).toBe(2);
    const listRes = runCli(['docs', '--list']);
    expect(listRes.status).toBe(0);
    expect(listRes.stdout).toContain('reference/wire-codecs');
    expect(listRes.stdout).toContain('reference/grammar');
    expect(listRes.stdout).toContain('testing-and-adapters');
    const wirePage = readFileSync(join(ROOT, 'docs/reference/wire-codecs.md'), 'utf8').trimEnd();
    expect(runCli(['docs', 'wire-codecs']).status).toBe(0);
    expect(runCli(['docs', 'wire-codecs']).stdout.trimEnd()).toBe(wirePage);
    expect(runCli(['docs', 'reference/wire-codecs']).stdout.trimEnd()).toBe(wirePage);
    const fullRes = runCli(['docs', '--full']);
    expect(fullRes.status).toBe(0);
    expect(fullRes.stdout).toContain(EMBEDDED_LLMS_MD.trimEnd());
    expect(fullRes.stdout).toContain(readFileSync(join(ROOT, 'docs/reference/grammar.md'), 'utf8').trimEnd());
    expect(fullRes.stdout).toContain(readFileSync(join(ROOT, 'docs/TESTING_AND_ADAPTERS.md'), 'utf8').trimEnd());
    expect(runCli(['docs', '--full', '--skill']).status).toBe(2);
    expect(runCli(['docs', 'nonexistent-page']).status).toBe(2);

    const tmpDir = mkdtempSync(join(tmpdir(), 'canon-cli-ux-'));
    try {
      const unformatted = 'canon 1.0\narea sample\nrule f(x: Int) -> Int because "Id." = x\n';
      const fmtFile = join(tmpDir, 'a.canon');
      writeFileSync(fmtFile, unformatted, 'utf8');
      const fmtRes = runCli(['fmt', 'a.canon', './a.canon'], { cwd: tmpDir });
      expect(fmtRes.status).toBe(0);
      const formattedLines = fmtRes.stdout
        .trim()
        .split('\n')
        .filter(l => l.includes('formatted'));
      expect(formattedLines.length).toBe(1);

      const nonGitDiff = runCli(['diff'], { cwd: tmpDir });
      expect(nonGitDiff.status).toBe(2);
      expect(nonGitDiff.stderr).toContain('not a git repository');

      const nestedDir = join(tmpDir, 'nested');
      mkdirSync(join(nestedDir, 'specs'), { recursive: true });
      writeFileSync(join(nestedDir, 'canon.toml'), '[project]\nspecs_dir = "specs"\n', 'utf8');
      writeFileSync(
        join(nestedDir, 'specs', 's.canon'),
        'canon 1.0\n\narea s\n\nrule id(x: Int) -> Int\n  because "Identity."\n  = x\n',
        'utf8',
      );
      expect(runCli(['check', '--config', 'nested/canon.toml', 'nested/specs/s.canon'], { cwd: tmpDir }).status).toBe(0);
      expect(runCli(['check', '--config', 'nested/canon.toml', 'specs/s.canon'], { cwd: tmpDir }).status).toBe(0);

      const badFlag = runCli(['hook', 'pre-tool', '--decision', '!!'], { stdin: '{}' });
      expect(badFlag.status).toBe(2);
      expect(badFlag.stderr).toContain('invalid "--decision" id');

      const badEnv = runCli(['hook', 'pre-tool'], { stdin: '{}', env: { CANON_DECISION_UNLOCK: '!!' } });
      expect(badEnv.status).toBe(2);
      expect(badEnv.stderr).toContain('CANON_DECISION_UNLOCK');

      const hookRes = evaluatePreToolHook(JSON.stringify({ tool_name: 'Edit', tool_input: { file_path: 'specs/x.canon' } }), {
        decisionUnlock: 'bad id!',
      });
      expect(hookRes.allow).toBe(false);
      expect(hookRes.code).toBe('INVALID_HOOK_INPUT');
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

function collectDocMarkdownFiles(dir: string, prefix = 'docs'): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const rel = `${prefix}/${entry.name}`;
    if (entry.isDirectory()) {
      out.push(...collectDocMarkdownFiles(join(dir, entry.name), rel));
    } else if (entry.isFile() && entry.name.endsWith('.md')) {
      out.push(rel);
    }
  }
  return out.sort();
}

describe('Polish Wave 2 — §6 Documentation .canon Snippet Sync', () => {
  test('all fenced canon 1.0 blocks in README.md and docs/ parse, check, and format identically', () => {
    const docFiles = ['README.md', 'LLMS.md', 'skills/canon/SKILL.md', ...collectDocMarkdownFiles(join(ROOT, 'docs'))];
    const blockRe = /```[a-zA-Z0-9_-]*\r?\n(canon 1\.0[\s\S]*?)\r?\n```/g;
    let totalBlocks = 0;

    for (const docName of docFiles) {
      const md = readFileSync(join(ROOT, docName), 'utf8');
      let match: RegExpExecArray | null;
      let idx = 0;
      while ((match = blockRe.exec(md)) !== null) {
        idx += 1;
        totalBlocks += 1;
        const block = match[1]!.replace(/\r\n/g, '\n');
        const label = `${docName}#${idx}`;
        const parsed = parse(block, label, { checkFileName: false });
        expect(parsed.diagnostics).toEqual([]);
        expect(parsed.ast).not.toBeNull();
        const checked = checkProgram([{ file: label, ast: parsed.ast! }]);
        expect(checked.diagnostics).toEqual([]);
        expect(format(parsed.ast!).trimEnd()).toBe(block.trimEnd());
      }
    }

    const taskBlockRe = /```[a-zA-Z0-9_-]*\r?\n(canon task 1\.0[\s\S]*?)\r?\n```/g;
    let taskBlocks = 0;
    for (const docName of docFiles) {
      const md = readFileSync(join(ROOT, docName), 'utf8');
      let tMatch: RegExpExecArray | null;
      let idx = 0;
      while ((tMatch = taskBlockRe.exec(md)) !== null) {
        idx += 1;
        taskBlocks += 1;
        const block = tMatch[1]!.replace(/\r\n/g, '\n');
        const label = `${docName}#task-${idx}`;
        const parsedTask = parseTaskContract(block, label);
        expect(parsedTask.diagnostics).toEqual([]);
        expect(parsedTask.ast).not.toBeNull();
        expect(formatTaskContract(parsedTask.ast!).trimEnd()).toBe(block.trimEnd());
      }
    }

    expect(totalBlocks).toBeGreaterThanOrEqual(5);
    expect(taskBlocks).toBeGreaterThanOrEqual(1);
  });
});

describe('Packaging — Standalone dist/cli/bin.js under Node 22+', () => {
  test('built CLI runs payments.canon and operates without node_modules/typescript for non-TS commands', () => {
    const nodeBin = resolveNodeBin();
    const tmpDistRoot = mkdtempSync(join(tmpdir(), 'canon-dist-pkg-'));
    const tmpPkg = mkdtempSync(join(tmpdir(), 'canon-no-ts-'));
    try {
      const distDir = join(tmpDistRoot, 'dist');
      const buildRes = spawnSync(nodeBin, [TSC_JS, '-p', join(ROOT, 'tsconfig.build.json'), '--outDir', distDir], {
        cwd: ROOT,
        encoding: 'utf8',
      });
      expect(buildRes.status).toBe(0);
      const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as Record<string, unknown>;
      writeFileSync(join(tmpDistRoot, 'package.json'), JSON.stringify({ ...pkg, type: 'module' }, null, 2), 'utf8');
      symlinkSync(join(ROOT, 'node_modules'), join(tmpDistRoot, 'node_modules'), 'dir');

      const builtRes = spawnSync(nodeBin, [join(distDir, 'cli/bin.js'), 'check', join(ROOT, 'examples/payments.canon')], {
        cwd: ROOT,
        encoding: 'utf8',
      });
      expect({ status: builtRes.status, stderr: builtRes.stderr }).toEqual({ status: 0, stderr: '' });
      expect(builtRes.stdout).toContain('canon check: 1 file(s) ok');

      cpSync(distDir, join(tmpPkg, 'dist'), { recursive: true });
      writeFileSync(join(tmpPkg, 'package.json'), JSON.stringify({ ...pkg, type: 'module' }, null, 2), 'utf8');
      expect(existsSync(join(tmpPkg, 'node_modules'))).toBe(false);
      mkdirSync(join(tmpPkg, 'specs'), { recursive: true });
      writeFileSync(
        join(tmpPkg, 'specs/sample.canon'),
        'canon 1.0\n\narea sample\n\nrule id(x: Int) -> Int\n  because "Identity."\n  = x\n',
        'utf8',
      );
      const cli = join(tmpPkg, 'dist/cli/bin.js');
      expect(spawnSync(nodeBin, [cli, '--version'], { cwd: tmpPkg, encoding: 'utf8' }).status).toBe(0);
      expect(spawnSync(nodeBin, [cli, 'fmt', '--check', 'specs/sample.canon'], { cwd: tmpPkg, encoding: 'utf8' }).status).toBe(0);
      expect(spawnSync(nodeBin, [cli, 'check', 'specs/sample.canon'], { cwd: tmpPkg, encoding: 'utf8' }).status).toBe(0);

      writeFileSync(join(tmpPkg, 'canon.toml'), '[project]\ntarget = "typescript"\n', 'utf8');
      const missingTs = spawnSync(nodeBin, [cli, 'check'], { cwd: tmpPkg, encoding: 'utf8' });
      expect(missingTs.status).toBe(2);
      expect(missingTs.stderr.toLowerCase()).toContain('typescript');

      const srcCli = join(ROOT, 'src/cli/bin.ts');
      writeFileSync(join(tmpPkg, 'canon.toml'), '[project]\ntarget = "rust"\n', 'utf8');
      expect(spawnSync(process.execPath, [srcCli, 'check'], { cwd: tmpPkg, encoding: 'utf8' }).status).toBe(0);

      writeFileSync(join(tmpPkg, 'canon.toml'), '[project]\ntarget = "cobol"\n', 'utf8');
      const unkTarget = spawnSync(process.execPath, [srcCli, 'check'], { cwd: tmpPkg, encoding: 'utf8' });
      expect(unkTarget.status).toBe(2);
      expect(unkTarget.stderr).toContain('Unknown target plugin');

      writeFileSync(join(tmpPkg, 'canon.toml'), '[project]\ntarget = "ts-oracle"\n', 'utf8');
      expect(spawnSync(process.execPath, [srcCli, 'check'], { cwd: tmpPkg, encoding: 'utf8' }).status).toBe(0);
    } finally {
      rmSync(tmpDistRoot, { recursive: true, force: true });
      rmSync(tmpPkg, { recursive: true, force: true });
    }
  }, 90_000);
});
