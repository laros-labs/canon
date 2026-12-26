import { describe, expect, test } from 'bun:test';
import { DEFAULT_CANON_CONFIG as DEFAULT_CONFIG, type CanonConfig } from '../src/core/config.ts';
import { parse } from '../src/core/parser.ts';
import { resolveProgram } from '../src/core/resolver.ts';
import {
  analyzeRustBoundaries,
  analyzeRustCodeSurface,
  analyzeRustHygiene,
  analyzeRustReuse,
  extractRustPublicDocs,
  resolveRustTargetConfig,
  rustTargetPlugin,
} from '../src/targets/rust/index.ts';

function compileAreas(areas: Record<string, string>) {
  const parsedFiles = Object.entries(areas).map(([name, body]) => {
    const full = `canon 0.9\n\narea ${name}\n${body}\n`;
    const parsed = parse(full, `${name}.canon`);
    expect(parsed.diagnostics).toEqual([]);
    return { file: `${name}.canon`, ast: parsed.ast! };
  });
  const res = resolveProgram(parsedFiles);
  return res.program;
}

function makeConfig(overrides?: Partial<CanonConfig>): CanonConfig {
  return {
    ...DEFAULT_CONFIG,
    project: { ...DEFAULT_CONFIG.project, target: 'rust' },
    ...overrides,
  };
}

describe('rustTargetPlugin identity and config validation', () => {
  test('registers rust id/alias without extensions and enforces Edition 2024 only', () => {
    expect(rustTargetPlugin.id).toBe('rust');
    expect(rustTargetPlugin.aliases).toEqual(['rs']);
    expect('extensions' in rustTargetPlugin).toBe(false);

    expect(resolveRustTargetConfig(makeConfig()).edition).toBe('2024');
    expect(resolveRustTargetConfig(makeConfig({ targets: { rust: { edition: '2024' } } })).edition).toBe('2024');
    expect(() => resolveRustTargetConfig(makeConfig({ targets: { rust: { edition: '2021' } } }))).toThrow(/Edition 2024 only/);
    expect(() => resolveRustTargetConfig(makeConfig({ targets: { rust: { edition: '2018' } } }))).toThrow(/Edition 2024 only/);
  });
});

describe('analyzeRustBoundaries: E501, E502, E504, E505, E511, E512, E513, E516, E517, E518', () => {
  test('flags E501 missing binds and E502 signature/member mismatch', () => {
    const program = compileAreas({
      billing: `
  owns code "src/billing/"
  binds fn calc_fee(amount: Int, rate: Int) -> Int = "src/billing/mod.rs"::calc_fee
  binds schema Status = "src/billing/mod.rs"::Status
  binds adapter billing_adapter = "src/billing/mod.rs"::MissingAdapter

  enum Status = pending | paid | failed
  rule calc_fee(amount: Int, rate: Int) -> Int because "compute billing fee" = amount * rate
`,
    });
    const files = [
      {
        path: 'src/billing/mod.rs',
        content: `
          pub enum Status { pending, paid }
          pub fn calc_fee(amount: i64) -> i64 { amount }
        `,
      },
    ];
    const diags = analyzeRustBoundaries({ program, config: makeConfig(), workspaceRoot: '', files });
    const codes = diags.map(d => d.code);
    expect(codes).toContain('E501'); // MissingAdapter
    expect(diags.filter(d => d.code === 'E502').length).toBe(2); // Status missing failed, calc_fee param mismatch
  });

  test('flags E504 cross-area import and E511 sibling isolation', () => {
    const program = compileAreas({
      auth: `
  owns code "src/auth/"
`,
      billing: `
  owns code "src/billing/"
`,
    });
    const files = [
      { path: 'src/lib.rs', content: 'pub mod auth; pub mod billing;' },
      { path: 'src/auth/mod.rs', content: 'use crate::billing::invoice::charge;' },
      { path: 'src/billing/mod.rs', content: 'pub mod invoice;' },
      { path: 'src/billing/invoice.rs', content: 'pub fn charge() {}' },
    ];
    const config = makeConfig({
      boundaries: {
        ...DEFAULT_CONFIG.boundaries,
        siblings_isolated: ['src/'],
      },
    });
    const diags = analyzeRustBoundaries({ program, config, workspaceRoot: '', files });
    expect(diags.some(d => d.code === 'E504' && d.file === 'src/auth/mod.rs')).toBe(true);
    expect(diags.some(d => d.code === 'E511' && d.file === 'src/auth/mod.rs')).toBe(true);
  });

  test('flags E505 foreign owned enum branching via match and matches!', () => {
    const program = compileAreas({
      orders: `
  owns code "src/orders/"
  enum OrderState = open | paid | closed
`,
      reporting: `
  owns code "src/reporting/"
  imports only orders
`,
    });
    const files = [
      {
        path: 'src/reporting/summary.rs',
        content: `
          pub fn label(s: OrderState) -> &'static str {
            match s {
              OrderState::open => "o",
              OrderState::paid => "p",
              OrderState::closed => "c",
            }
          }
          pub fn label_wildcard(s: OrderState) -> &'static str {
            match s {
              OrderState::open => "o",
              _ => "other",
            }
          }
          pub fn is_done(s: OrderState) -> bool {
            matches!(s, OrderState::paid | OrderState::closed)
          }
        `,
      },
    ];
    const diags = analyzeRustBoundaries({ program, config: makeConfig(), workspaceRoot: '', files });
    expect(diags.filter(d => d.code === 'E505').length).toBe(2);
  });

  test('flags E512 only_in crates via use and Cargo.toml dependencies', () => {
    const program = compileAreas({ app: `  owns code "src/"` });
    const config = makeConfig({
      boundaries: {
        ...DEFAULT_CONFIG.boundaries,
        only_in: [{ packages: ['reqwest'], folders: ['src/http/'] }],
      },
    });
    const files = [
      { path: 'src/domain/svc.rs', content: 'use reqwest::Client;' },
      { path: 'src/http/client.rs', content: 'use reqwest::Client;' },
      {
        path: 'crates/domain/Cargo.toml',
        content: '[package]\nname = "domain"\nedition = "2024"\n[dependencies]\nmy_http = { package = "reqwest", version = "0.12" }\n',
      },
    ];
    const diags = analyzeRustBoundaries({ program, config, workspaceRoot: '', files });
    const e512 = diags.filter(d => d.code === 'E512');
    expect(e512.length).toBe(2);
    expect(e512.map(d => d.file).sort()).toEqual(['crates/domain/Cargo.toml', 'src/domain/svc.rs']);
  });

  test('flags E513 banned_calls only when not lexically shadowed', () => {
    const program = compileAreas({ app: `  owns code "src/"` });
    const config = makeConfig({
      boundaries: {
        ...DEFAULT_CONFIG.boundaries,
        banned_calls: [{ folders: ['src/'], patterns: ['eval', 'std::fs::*'] }],
      },
    });
    const files = [
      {
        path: 'src/bad.rs',
        content: `
          pub fn bad() {
            eval("x");
            std::fs::read("a");
          }
          pub fn ok_param(eval: fn(&str)) {
            eval("x");
          }
          pub fn ok_let() {
            let eval = |_s: &str| {};
            eval("x");
          }
        `,
      },
    ];
    const diags = analyzeRustBoundaries({ program, config, workspaceRoot: '', files });
    const e513 = diags.filter(d => d.code === 'E513');
    expect(e513.length).toBe(2);
  });

  test('flags E516 module cycles while exempting #[cfg(test)] modules', () => {
    const program = compileAreas({ app: `  owns code "src/"` });
    const config = makeConfig({
      boundaries: {
        ...DEFAULT_CONFIG.boundaries,
        no_cycles: true,
      },
    });
    const files = [
      { path: 'src/lib.rs', content: 'mod a; mod b;' },
      { path: 'src/a.rs', content: 'use crate::b::B;' },
      { path: 'src/b.rs', content: 'use crate::a::A;\n#[cfg(test)]\nmod tests { use crate::a::A; }' },
    ];
    const diags = analyzeRustBoundaries({ program, config, workspaceRoot: '', files });
    expect(diags.filter(d => d.code === 'E516').length).toBe(1);
  });

  test('flags E517 barrel bypass and E518 unused_pub', () => {
    const program = compileAreas({ app: `  owns code "src/"` });
    const config = makeConfig({
      boundaries: {
        ...DEFAULT_CONFIG.boundaries,
        barrel: 'mod.rs',
      },
      codegen: {
        rust: { unused_pub: 'warn' },
      } as unknown as CanonConfig['codegen'],
    });
    const files = [
      { path: 'src/lib.rs', content: 'pub mod core; pub mod api;' },
      { path: 'src/core/mod.rs', content: 'pub mod inner;' },
      { path: 'src/core/inner.rs', content: 'pub fn used() {} pub fn dead() {}' },
      { path: 'src/api/mod.rs', content: 'use crate::core::inner::used; pub fn entry() { used(); }' },
    ];
    const diags = analyzeRustBoundaries({ program, config, workspaceRoot: '', files });
    expect(diags.some(d => d.code === 'E517' && d.file === 'src/api/mod.rs')).toBe(true);
    expect(diags.some(d => d.code === 'E518' && d.message.includes('"dead"'))).toBe(true);
    expect(diags.some(d => d.code === 'E518' && d.message.includes('"used"'))).toBe(false);
  });
});

describe('analyzeRustHygiene, analyzeRustReuse, and analyzeRustCodeSurface', () => {
  test('flags W514 line caps while exempting .canon.rs and target/', () => {
    const program = compileAreas({ app: `  owns code "src/"` });
    const config = makeConfig({
      hygiene: { ...DEFAULT_CONFIG.hygiene, max_code_lines: 5 },
    });
    const longBody = Array.from({ length: 10 }, (_, i) => `pub fn f${i}() {}`).join('\n');
    const files = [
      { path: 'src/big.rs', content: longBody },
      { path: 'src/app.canon.rs', content: longBody },
      { path: 'target/debug/gen.rs', content: longBody },
    ];
    const diags = analyzeRustHygiene({ program, config, workspaceRoot: '', files });
    expect(diags.filter(d => d.code === 'W514').map(d => d.file)).toEqual(['src/big.rs']);
  });

  test('flags W515 skeleton clones and honors clone_allowlist', () => {
    const program = compileAreas({ app: `  owns code "src/"` });
    const bodyA = `pub fn clone_a(x: i32, y: i32) -> i32 {\n  let s = x + y;\n  let t = s * 2;\n  if t > 10 { return t - 1; }\n  t + 3\n}`;
    const bodyB = `pub fn clone_b(a: i64, b: i64) -> i64 {\n  let u = a + b;\n  let v = u * 9;\n  if v > 99 { return v - 5; }\n  v + 7\n}`;
    const files = [
      { path: 'src/a.rs', content: bodyA },
      { path: 'src/b.rs', content: bodyB },
    ];
    const config = makeConfig({
      hygiene: { ...DEFAULT_CONFIG.hygiene, min_clone_nodes: 12, clone_allowlist: [] },
    });
    const diags = analyzeRustHygiene({ program, config, workspaceRoot: '', files });
    expect(diags.some(d => d.code === 'W515')).toBe(true);

    const allowedConfig = makeConfig({
      hygiene: { ...DEFAULT_CONFIG.hygiene, min_clone_nodes: 12, clone_allowlist: ['clone_a|clone_b'] },
    });
    const allowedDiags = analyzeRustHygiene({ program, config: allowedConfig, workspaceRoot: '', files });
    expect(allowedDiags.some(d => d.code === 'W515')).toBe(false);
  });

  test('flags E709 reimplementation and tracks must_reuse + suggestions', () => {
    const program = compileAreas({ app: `  owns code "src/"` });
    const orig = `pub fn compute(x: Order, y: i32) -> i32 {\n  let s = y + 1;\n  let t = s * 2;\n  if t > 10 { return t - 1; }\n  t + 3\n}`;
    const dup = `pub fn compute_dup(a: i32, b: i32) -> i32 {\n  let u = b + 2;\n  let v = u * 9;\n  if v > 99 { return v - 5; }\n  v + 7\n}\npub fn caller() { compute(); }`;
    const res = analyzeRustReuse({
      program,
      baseProgram: program,
      config: makeConfig({ hygiene: { ...DEFAULT_CONFIG.hygiene, min_clone_nodes: 12 } }),
      workspaceRoot: '',
      files: [{ path: 'src/orig.rs', content: orig }],
      changedFiles: [{ path: 'src/new.rs', headContent: dup }],
      domainTypeNames: ['Order'],
      mustReuseRefs: [{ area: 'app', symbol: 'compute' }],
      forbidReimplementation: true,
    });
    expect(res.diagnostics.some(d => d.code === 'E709')).toBe(true);
    expect(res.satisfiedMustReuseKeys).toEqual(['app::compute']);
    expect(res.suggestions.some(s => s.exportName === 'compute')).toBe(true);
  });

  test('computes CodeSurface delta and extracts Rust public doc comments', () => {
    const program = compileAreas({ app: `  owns code "src/"` });
    const base = 'pub fn old_fn() {}';
    const head = `
      pub fn old_fn() {}
      /// New public function
      pub fn new_fn(x: i32) -> i32 { x }
      pub struct Widget { pub id: u64 }
      pub const RATES: &[i32] = &[1, 2];
    `;
    const delta = analyzeRustCodeSurface({
      program,
      config: makeConfig(),
      baseRef: 'HEAD',
      changedFiles: [{ path: 'src/lib.rs', baseContent: base, headContent: head }],
    });
    expect(delta.newExports).toEqual(['src/lib.rs::new_fn', 'src/lib.rs::Widget', 'src/lib.rs::RATES']);
    expect(delta.newTypes).toEqual(['src/lib.rs::Widget']);
    expect(delta.newTables).toEqual(['src/lib.rs::RATES']);

    const docs = extractRustPublicDocs(head, 'src/lib.rs');
    expect(docs.find(d => d.name === 'new_fn')?.doc).toBe('New public function');
  });
});
