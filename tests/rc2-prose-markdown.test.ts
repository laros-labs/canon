import { describe, expect, test } from 'bun:test';
import {
  buildEmitterProgramBundle,
  checkProgram,
  parse,
  parseCanonConfig,
} from '../src/core/index.ts';
import { generateMarkdownForArea, markdownEmitter } from '../src/targets/markdown/emitter.ts';

function checkInline(src: string, file = 'specs/rc2_md.canon') {
  const parsed = parse(src, file);
  expect(parsed.diagnostics.filter(d => d.severity === 'error')).toEqual([]);
  return checkProgram([{ file, ast: parsed.ast! }]);
}

describe('Canon 1.0-rc2 Slice RC2-C — P1-9a Invariant refs in prose & P1-9b Enum prefix stripping in user Markdown', () => {
  test('P1-9a: prose {} resolves named invariant @[send_attempt_bounds] without E201, while pub prose {} emits E343', () => {
    const internalProseSpec = `canon 1.0
area inv_prose_ok

state {
  var attempts: Int = 0
}

invariant send_attempt_bounds
  because "Attempts are non-negative."
{
  state.attempts >= 0
}

prose {
  Internal note: see @[send_attempt_bounds] for the invariant.
}
`;
    const okRes = checkInline(internalProseSpec, 'specs/inv_prose_ok.canon');
    expect(okRes.diagnostics.filter(d => d.severity === 'error')).toEqual([]);

    const pubProseSpec = `canon 1.0
area inv_prose_pub

state {
  var attempts: Int = 0
}

invariant send_attempt_bounds
  because "Attempts are non-negative."
{
  state.attempts >= 0
}

pub prose {
  Public leak: @[send_attempt_bounds].
}
`;
    const leakRes = checkInline(pubProseSpec, 'specs/inv_prose_pub.canon');
    const codes = leakRes.diagnostics.filter(d => d.severity === 'error').map(d => d.code);
    expect(codes).toEqual(['E343']);
  });

  test('P1-9b: --target markdown --audience user renders stripped enum names via enum_strip_prefix, enum_prefixes, and enum_variants', () => {
    const spec = `canon 1.0
area enum_strip_md

pub enum PolicyMode =
  | pc_disabled
  | pc_audit

pub enum OutputFormat =
  | mof_json_schema
  | mof_markdown

pub enum RetryError =
  | re_none
  | re_timeout
  codec with { enum_variants: { re_none: "none", re_timeout: "timeout" } }

pub rule describe_mode(m: PolicyMode) -> String
  because "Describes mode."
  = match m {
      | pc_disabled => "off"
      | pc_audit => "log"
    }

pub rule is_retry_none(e: RetryError) -> Bool
  because "Checks none."
  = e == re_none
`;
    const checked = checkInline(spec, 'specs/enum_strip_md.canon');
    expect(checked.diagnostics.filter(d => d.severity === 'error')).toEqual([]);

    const cfg = parseCanonConfig(`
[project]
spec_version = "1.0"
specs_dir = "specs"
gen_dir = "gen"
target = "ts"

[codegen.ts]
enum_strip_prefix = true
enum_prefixes = { OutputFormat = "mof_" }

[codegen.markdown]
audience = "user"
`);

    const resolved = markdownEmitter.resolveOptions!({
      config: cfg,
      program: checked.program,
      usedExplicitOutDir: false,
    });
    const bundle = buildEmitterProgramBundle(checked.program, cfg.codec, 'markdown');
    const files = markdownEmitter.emitProgram!({ bundle, options: resolved.options });
    expect(files).toHaveLength(1);
    const md = files[0]!.content;

    expect(md).toContain('**Disabled**');
    expect(md).toContain('**Audit**');
    expect(md).toContain('**Json schema**');
    expect(md).toContain('**Markdown**');
    expect(md).toContain('**None**');
    expect(md).toContain('**Timeout**');
    expect(md).not.toContain('Pc disabled');
    expect(md).not.toContain('Mof json schema');
    expect(md).not.toContain('Re none');
    expect(md).not.toContain('pc_disabled');
    expect(md).not.toContain('mof_json_schema');
    expect(md).not.toContain('re_none');

    // Also verify direct generateMarkdownForArea with area/codec options
    const directMd = generateMarkdownForArea(checked.program.areas.get('enum_strip_md')!, checked.program, {
      audience: 'user',
      codec: cfg.codec,
      codegen: { enum_strip_prefix: true, enum_prefixes: { OutputFormat: 'mof_' } },
    });
    expect(directMd).toBe(md);
  });
});
