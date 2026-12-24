import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

describe('mutually recursive rec arbitrary generation (canon test)', () => {
  test('proto_base and proto_ext with mutual rec unions/records run canon test without stack overflow or TS7022', () => {
    const repoRoot = resolve(import.meta.dirname, '..');
    const tmp = mkdtempSync(join(tmpdir(), 'canon-mutual-rec-'));
    try {
      mkdirSync(join(tmp, 'specs'), { recursive: true });
      symlinkSync(join(repoRoot, 'node_modules'), join(tmp, 'node_modules'));
      writeFileSync(
        join(tmp, 'canon.toml'),
        `[project]
spec_version = "0.9"
target = "typescript"
specs_dir = "specs"
gen_dir = ".canon-gen"

[verification]
fc_runs = 25
fc_seed = 42
`,
        'utf8',
      );
      writeFileSync(
        join(tmp, 'specs', 'proto_base.canon'),
        `canon 0.9
area proto_base

pub rec type IJsonValue depth 4 = j_str(String) | j_arr(List<IJsonValue>) | j_obj(IJsonObject)

pub rec record IJsonObject depth 4 {
  ..entries: Map<String, IJsonValue>
}

pub rec type Selector depth 4 = text_quote(TextQuoteSelector) | fragment(FragmentSelector)

pub rec record TextQuoteSelector depth 4 {
  exact: String
  refined_by: Option<Selector>
}

pub rec record FragmentSelector depth 4 {
  value: String
  refined_by: Option<Selector>
}

law json_value_reflexive [pure]
  because "Every generated IJsonValue equals itself."
{
  for any v: IJsonValue:
    v == v
}

law json_object_reflexive [pure]
  because "Every generated IJsonObject equals itself."
{
  for any o: IJsonObject:
    o == o
}

law selector_reflexive [pure]
  because "Every generated Selector equals itself."
{
  for any s: Selector:
    s == s
}

law text_quote_reflexive [pure]
  because "Every generated TextQuoteSelector equals itself."
{
  for any t: TextQuoteSelector:
    t == t
}
`,
        'utf8',
      );
      writeFileSync(
        join(tmp, 'specs', 'proto_ext.canon'),
        `canon 0.9
area proto_ext
reads proto_base

law ext_json_and_selector_reflexive [pure]
  because "Cross-area mutually recursive types remain testable."
{
  for any v: proto_base::IJsonValue, s: proto_base::Selector:
    v == v and s == s
}
`,
        'utf8',
      );

      for (const areaName of ['proto_base', 'proto_ext']) {
        const res = spawnSync(
          'bun',
          [join(repoRoot, 'src', 'cli', 'bin.ts'), 'test', '--config', join(tmp, 'canon.toml'), '--area', areaName],
          { cwd: tmp, encoding: 'utf8', timeout: 120_000 },
        );
        const out = `${res.stdout}\n${res.stderr}`;
        expect(res.status, `canon test --area ${areaName} failed:\n${out}`).toBe(0);
        expect(out).not.toContain('Maximum call stack size exceeded');
        expect(out).not.toContain('TS7022');
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
