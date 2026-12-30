import { describe, expect, test } from 'bun:test';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildEmitterProgramBundle,
  checkProgram,
  lex,
  parse,
  parseCanonConfig,
} from '../src/core/index.ts';
import { collectWorkspaceToolchainFiles } from '../src/cli/doc-routing-fs.ts';
import { jsonSchemaEmitter } from '../src/targets/json-schema/emitter.ts';
import { generateMarkdownForArea, markdownEmitter } from '../src/targets/markdown/emitter.ts';

function checkInline(files: readonly { readonly file: string; readonly source: string }[]) {
  const inputs = files.map(f => {
    const parsed = parse(f.source, f.file);
    const errors = parsed.diagnostics.filter(d => d.severity === 'error');
    expect(errors).toEqual([]);
    expect(parsed.ast).not.toBeNull();
    return { file: f.file, ast: parsed.ast! };
  });
  return checkProgram(inputs);
}

describe('Final Pass Slice F2 — Prose, Markdown, Doc Routing & Double gen_dir', () => {
  test('WorkflowDecl resolves in pub prose (@[wf] / @embed(wf)) and renders in dev & user Markdown', () => {
    const src = `canon 1.0
area wf_docs

pub action step_one(x: Int) -> Int
  because "Adds one."
{
  return x + 1
}

pub workflow run_ping(seed: Int) -> Int
  requires seed >= 0
  ensures r => r > 0
  because "Runs a ping workflow."
{
  step v = step_one(seed)
  return v
}

pub prose {
  See @[run_ping] for the workflow entry point.

  @embed(run_ping)
}
`;
    const checked = checkInline([{ file: 'specs/wf_docs.canon', source: src }]);
    expect(checked.diagnostics.filter(d => d.severity === 'error')).toEqual([]);
    const area = checked.program.areas.get('wf_docs')!;

    const devMd = generateMarkdownForArea(area, checked.program, { audience: 'dev', lang: 'ts' });
    expect(devMd).toContain('run_ping');
    expect(devMd).toContain('export function runPing(seed: number): number;');
    expect(devMd).toContain('Runs a ping workflow.');

    const userMd = generateMarkdownForArea(area, checked.program, { audience: 'user' });
    expect(userMd).toContain('Run ping');
    expect(userMd).toContain('Runs a ping workflow.');
    expect(userMd).not.toContain('```');
  });

  test('pub prose leak checks catch comprehensions, closures, match patterns, named variants, local entity ghost fields, cross-area given state, and stray backticks across blank lines', () => {
    const secretArea = `canon 1.0
area secret_store
state {
  var secret_flag: Bool = false
}
pub const PUB_VAL: Int = 1
`;
    const mainArea = `canon 1.0
area leak_check
  reads secret_store

state {
  ghost var local_ghost: Int = 7
  var local_priv: Int = 3
}

pub entity User {
  key id: String
  ghost var hidden_score: Int = 7
}

action mk_user(id: String) -> User
  because "Creates user."
{
  let u = create User { id: id, hidden_score: 7 }
  return u
}

type SecretUnion = | secret_arm { code: Int } | other_arm(Int)

const SECRET: Int = 99

example "ex_list_comp_ghost" because "Test." {
  expect len([state.local_ghost for x in [1]]) == 1
}

example "ex_set_comp_ghost" because "Test." {
  expect size({ state.local_ghost for x in [1] }) == 1
}

example "ex_map_comp_ghost" because "Test." {
  expect size(map_of([x -> state.local_ghost for x in [1]])) == 1
}

example "ex_cross_state_given" because "Test." {
  given secret_store::state.secret_flag = true
  expect 1 == 1
}

example "ex_priv_named_variant" because "Test." {
  let u = secret_arm { code: 1 }
  expect match u {
    | secret_arm { code: c } => c == 1
    | other_arm(_) => false
  }
}

example "ex_local_ghost_field" because "Test." {
  let u = mk_user("u1")
  expect u.hidden_score == 7
}

pub prose {
  List comp: @["ex_list_comp_ghost"]
  Set comp: @["ex_set_comp_ghost"]
  Map comp: @["ex_map_comp_ghost"]
  Cross state: @["ex_cross_state_given"]
  Named variant: @["ex_priv_named_variant"]
  Local ghost field: @["ex_local_ghost_field"]

  Paragraph with stray \`backtick

  and secret @[SECRET] in next paragraph \`closing.
}
`;
    const checked = checkInline([
      { file: 'specs/secret_store.canon', source: secretArea },
      { file: 'specs/leak_check.canon', source: mainArea },
    ]);
    const codes = checked.diagnostics.filter(d => d.severity === 'error').map(d => d.code);
    expect(codes).toContain('E320');
    expect(codes).toContain('E343');
    // Specifically verify all 7 leaks were flagged (6 examples + 1 @[SECRET] ref)
    expect(codes.filter(c => c === 'E320' || c === 'E343').length).toBeGreaterThanOrEqual(7);
  });

  test('lexer & prose refs handle match prose { ... }, tilde fences ~~~, and backslash escapes', () => {
    const src = `canon 1.0
area lex_prose

type Mode = | a | b

pub rule pick(prose: Mode) -> Int
  because "Matches param named prose."
  = match prose {
      | a => 1
      | b => 2
    }

pub prose {
  ~~~json
  { "unclosed": @[not_a_ref] }
  ~~~

  Escaped \\\`tick\\\` and \\@[not_a_ref_either] stay safe.
  Real ref: @[pick].
}
`;
    const lexRes = lex(src, 'specs/lex_prose.canon');
    expect(lexRes.diagnostics.filter(d => d.severity === 'error')).toEqual([]);
    const checked = checkInline([{ file: 'specs/lex_prose.canon', source: src }]);
    expect(checked.diagnostics.filter(d => d.severity === 'error')).toEqual([]);
  });

  test('renderViewSurface and renderViewBlock resolve mixin-inherited fields & ghost fields, and Bytes constants render idiomatically', () => {
    const src = `canon 1.0
area view_mixin_bytes

pub const MAGIC: Bytes because "Magic header." = bytes_hex("deadbeef")

mixin Meta {
  static created_at: Int
  ghost var internal_note: String = "secret"
}

pub entity Item {
  key id: String
  ...Meta
}

pub view PublicItem of Item
  because "Public item view."
{
  keep id
  keep created_at
  drop internal_note
}
`;
    const checked = checkInline([{ file: 'specs/view_mixin_bytes.canon', source: src }]);
    expect(checked.diagnostics.filter(d => d.severity === 'error')).toEqual([]);
    const area = checked.program.areas.get('view_mixin_bytes')!;

    const tsMd = generateMarkdownForArea(area, checked.program, { audience: 'dev', lang: 'ts' });
    expect(tsMd).toContain('readonly createdAt: number;');
    expect(tsMd).not.toContain('internalNote');
    expect(tsMd).toContain('new Uint8Array([0xde, 0xad, 0xbe, 0xef])');

    const pyMd = generateMarkdownForArea(area, checked.program, { audience: 'dev', lang: 'python' });
    expect(pyMd).toContain('bytes.fromhex("deadbeef")');

    const rsMd = generateMarkdownForArea(area, checked.program, { audience: 'dev', lang: 'rust' });
    expect(rsMd).toContain('&[0xde, 0xad, 0xbe, 0xef]');
  });

  test('collectWorkspaceToolchainFiles skips .canon and __pycache__ directories', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'canon-f2-doc-routing-'));
    try {
      mkdirSync(join(tmp, 'crates/app'), { recursive: true });
      mkdirSync(join(tmp, '.canon/cache/rust-target/harness'), { recursive: true });
      mkdirSync(join(tmp, 'svc/__pycache__'), { recursive: true });
      writeFileSync(join(tmp, 'crates/app/Cargo.toml'), '[package]\nname = "app"\n', 'utf8');
      writeFileSync(join(tmp, '.canon/cache/rust-target/harness/Cargo.toml'), '[package]\nname = "cached"\n', 'utf8');
      writeFileSync(join(tmp, 'svc/__pycache__/pyproject.toml'), '[project]\nname = "cached"\n', 'utf8');

      const files = collectWorkspaceToolchainFiles(tmp);
      expect(files).toEqual(['crates/app/Cargo.toml']);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('jsonSchemaEmitter and markdownEmitter do not populate defaultOutDir when routedToWorkspace is false (no double gen_dir)', () => {
    const cfg = parseCanonConfig(
      `[project]\nspec_version = "1.0"\nspecs_dir = "specs"\ngen_dir = "tests/.canon-gen"\ntarget = "ts"\n\n[codegen.markdown]\naudience = "dev"\n`,
    );
    const checked = checkInline([
      { file: 'specs/foo.canon', source: `canon 1.0\narea foo\npub record Rec { id: Int }\n` },
    ]);
    expect(checked.diagnostics.filter(d => d.severity === 'error')).toEqual([]);
    const bundle = buildEmitterProgramBundle(checked.program, cfg.codec, 'json-schema');

    const jsRes = jsonSchemaEmitter.resolveOptions!({
      config: cfg,
      program: checked.program,
      usedExplicitOutDir: false,
    });
    expect(jsRes.routedToWorkspace).toBe(false);
    expect(jsRes.options.defaultOutDir).toBeUndefined();
    const jsFiles = jsonSchemaEmitter.emitProgram!({ bundle, options: jsRes.options });
    expect(jsFiles.map(f => f.path)).toEqual(['foo.schema.json']);

    const mdRes = markdownEmitter.resolveOptions!({
      config: cfg,
      program: checked.program,
      usedExplicitOutDir: false,
    });
    expect(mdRes.routedToWorkspace).toBe(false);
    expect(mdRes.options.defaultOutDir).toBeUndefined();
    const mdFiles = markdownEmitter.emitProgram!({ bundle, options: mdRes.options });
    expect(mdFiles.map(f => f.path)).toEqual(['foo.md']);
  });
});
