import { afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const ROOT = resolve(import.meta.dirname, '..');
const BIN = join(ROOT, 'src', 'cli', 'bin.ts');
const TEMP_DIRS: string[] = [];

function makeWs(target: 'typescript' | 'python', spec: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'canon-w6-rec-where-'));
  TEMP_DIRS.push(dir);
  mkdirSync(join(dir, 'specs'), { recursive: true });
  if (target === 'typescript') {
    symlinkSync(join(ROOT, 'node_modules'), join(dir, 'node_modules'));
  }
  writeFileSync(
    join(dir, 'canon.toml'),
    `[project]
spec_version = "0.9"
specs_dir = "specs"
gen_dir = "gen"
target = "${target}"
`,
    'utf8',
  );
  writeFileSync(join(dir, 'specs', 'mixin_where.canon'), spec, 'utf8');
  return dir;
}

afterEach(() => {
  while (TEMP_DIRS.length > 0) rmSync(TEMP_DIRS.pop()!, { recursive: true, force: true });
});

const SPEC = `canon 0.9

area mixin_where

record BaseSpan {
  line: Int
} where self.line >= 100 and self.line <= 120

record DerivedSpan {
  ...BaseSpan
  end_line: Int
} where self.end_line >= self.line and self.end_line <= 140

law derived_span_respects_conjoined_where [pure]
  because "Quantifying over a record spreading a refined mixin must only sample valid records."
{
  for any s: DerivedSpan:
    s.line >= 100 and s.line <= 120 and s.end_line >= s.line and s.end_line <= 140
}
`;

describe('Wave 6 — record ... where ... quantifier sampling (Core, TS & Python parity)', () => {
  test('TS canon test samples valid DerivedSpan records obeying conjoined mixin where clauses', () => {
    const ws = makeWs('typescript', SPEC);
    const res = spawnSync('bun', [BIN, 'test', '--runs', '40', '--no-witness-cache'], { cwd: ws, encoding: 'utf8' });
    expect({ status: res.status, out: res.stdout, err: res.stderr }).toMatchObject({ status: 0 });
  });

  test('Python canon test samples valid DerivedSpan records obeying conjoined mixin where clauses', () => {
    const ws = makeWs('python', SPEC);
    const res = spawnSync('bun', [BIN, 'test', '--target', 'python', '--runs', '40', '--no-witness-cache'], {
      cwd: ws,
      encoding: 'utf8',
      env: { ...process.env, PATH: `${join(ROOT, '.venv', 'bin')}:${process.env.PATH ?? ''}` },
    });
    expect({ status: res.status, out: res.stdout, err: res.stderr }).toMatchObject({ status: 0 });
  });
});
