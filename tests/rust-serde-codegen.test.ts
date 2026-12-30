import { describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { checkProgram, parse } from '../src/core/index.ts';
import { compileRustFamily } from '../src/targets/rust/family.ts';
import { compileAndRunCargoHarness } from '../src/targets/rust/rs-exec.ts';

function compileSpecToProgram(source: string) {
  const m = /^\s*area\s+([A-Za-z0-9_]+)/m.exec(source);
  const parsed = parse(source, m ? `${m[1]}.canon` : 'test.canon');
  expect(parsed.diagnostics).toEqual([]);
  const checked = checkProgram([parsed.ast!]);
  const errors = checked.diagnostics.filter(d => d.severity === 'error');
  expect(errors).toEqual([]);
  return checked.program;
}

describe('Rust Edition 2024 serde companion codegen (Track R2)', () => {
  test('Option A isolation: pure app & runtime never reference serde and stay byte-identical', () => {
    const prog = compileSpecToProgram(`canon 1.0
area orders

pub enum Status = pending | paid | cancelled
pub record Order {
  id: String,
  status: Status,
  amount: Decimal(10, 2)
}
`);
    const appOnly = compileRustFamily(prog, { features: ['app'] });
    const appAndSerde = compileRustFamily(prog, { features: ['app', 'validator'] });
    const serdeAndApp = compileRustFamily(prog, { features: ['validator', 'app'] });

    const get = (files: readonly { path: string; content: string }[], suffix: string) => files.find(f => f.path.endsWith(suffix))!.content;

    expect(get(appOnly, 'orders.canon.rs')).toBe(get(appAndSerde, 'orders.canon.rs'));
    expect(get(appOnly, 'orders.canon.rs')).toBe(get(serdeAndApp, 'orders.canon.rs'));
    expect(get(appOnly, 'orders.canon.rs')).not.toContain('serde');
    expect(get(appOnly, '_runtime.canon.rs')).not.toContain('serde');
    expect(get(appAndSerde, 'orders.serde.canon.rs')).toContain('#![forbid(unsafe_code)]');
    expect(get(appAndSerde, 'orders.serde.canon.rs')).toContain('serde_json');
  });

  test('compiles and runs against offline cached serde + serde_json (F11–F17, G5, strict Int)', () => {
    const cargoCache = `${process.env.HOME ?? ''}/.cargo/registry/cache`;
    const hasOfflineSerde = existsSync(cargoCache);
    if (!hasOfflineSerde) {
      console.warn('Skipping offline Cargo serde test: ~/.cargo/registry/cache not present');
      return;
    }

    const prog = compileSpecToProgram(`canon 1.0
area ledger_serde
  codec with { temporal: "iso_string" }

pub enum Tier = bronze | silver | gold
pub enum HttpCode: Int = ok_code = 200 | not_found = 404

pub rec type Expr depth 4 = lit(Int) | add(Expr, Expr)

pub record Entry {
  code: HttpCode,
  retries: Int,
  tier: Tier,
  at: Timestamp,
  wait: Duration,
  pairs: List<(Decimal(10, 2), Int)>,
  tags: Set<String>,
  balances: Map<Decimal(10, 2), Int>,
  events: Map<Timestamp, String>
}
`);
    const emitted = compileRustFamily(prog, { features: ['app', 'validator'], out_dir: '' });
    const files: { path: string; content: string }[] = [];
    for (const f of emitted) {
      const target =
        f.path === '_runtime.canon.rs'
          ? 'src/_runtime.rs'
          : f.path.endsWith('.serde.canon.rs')
            ? 'src/ledger_serde_serde.rs'
            : 'src/ledger_serde.rs';
      files.push({ path: target, content: f.content });
    }
    files.push({
      path: 'src/main.rs',
      content: `
#[path = "_runtime.rs"]
mod _runtime;
#[path = "ledger_serde.rs"]
mod ledger_serde;
#[path = "ledger_serde_serde.rs"]
mod ledger_serde_serde;

use ledger_serde::*;
use ledger_serde_serde::*;

fn main() {
    // Valid nested F13/F16/F17 payload roundtrip
    let valid_json = r#"{
        "code": 200,
        "retries": 3,
        "tier": "gold",
        "at": "2025-06-15T14:00:00+02:00",
        "wait": "P1DT2H",
        "pairs": [["12.50", 7]],
        "tags": ["fast", "verified"],
        "balances": [["1.00", 10], ["2.00", 20]],
        "events": [["2025-06-15T12:00:00Z", "start"]]
    }"#;
    let entry = from_serde_json_entry(valid_json).expect("valid entry should decode");
    assert_eq!(entry.retries, 3);
    assert_eq!(entry.tier, Tier::Gold);
    assert_eq!(entry.code, HttpCode::OkCode);
    let re_json = to_serde_json_entry(&entry).expect("should serialize");
    let entry_rt = from_serde_json_entry(&re_json).expect("roundtrip should decode");
    assert_eq!(entry, entry_rt);

    // Strict Int rejects float 3.0, bool, string, null
    assert!(from_serde_json_entry(&valid_json.replace(r#""retries": 3"#, r#""retries": 3.0"#)).is_err());
    assert!(from_serde_json_entry(&valid_json.replace(r#""retries": 3"#, r#""retries": true"#)).is_err());
    assert!(from_serde_json_entry(&valid_json.replace(r#""retries": 3"#, r#""retries": "3""#)).is_err());
    assert!(from_serde_json_entry(&valid_json.replace(r#""retries": 3"#, r#""retries": null"#)).is_err());

    // F17 rejects naive timestamp without Z or ±HH:MM
    assert!(from_serde_json_entry(&valid_json.replace("2025-06-15T14:00:00+02:00", "2025-06-15T14:00:00")).is_err());

    // F16 rejects invalid ISO duration
    assert!(from_serde_json_entry(&valid_json.replace("P1DT2H", "P1Y")).is_err());

    // F14 duplicate semantic map keys rejected (both [K, V] SeqAccess & MapAccess)
    assert!(from_serde_json_entry(&valid_json.replace(
        r#"[["1.00", 10], ["2.00", 20]]"#,
        r#"[["1.00", 10], ["1.00", 20]]"#
    )).is_err());
    assert!(from_serde_json_entry(&valid_json.replace(
        r#"[["1.00", 10], ["2.00", 20]]"#,
        r#"{"1.00": 10, "1.00": 20}"#
    )).is_err());
    // F14 timestamp offset-equivalent semantic duplicate key collision ("Z" vs "+00:00")
    assert!(from_serde_json_entry(&valid_json.replace(
        r#"[["2025-06-15T12:00:00Z", "start"]]"#,
        r#"[["2025-06-15T12:00:00Z", "a"], ["2025-06-15T14:00:00+02:00", "b"]]"#
    )).is_err());

    // Recursive Box<T> union via serde
    let expr = Expr::Add(Box::new(Expr::Lit(1)), Box::new(Expr::Lit(2)));
    let ej = to_serde_json_expr(&expr).expect("expr ser");
    assert_eq!(from_serde_json_expr(&ej).expect("expr de"), expr);

    println!("SERDE_ALL_OK");
}
`,
    });

    const cargoToml = `[package]
name = "canon_serde_test"
version = "0.1.0"
edition = "2024"

[dependencies]
serde = "1.0.229"
serde_json = "1.0.154"
`;
    const res = compileAndRunCargoHarness({
      crateName: 'canon_serde_test',
      files,
      cargoToml,
      subcommand: 'run',
      offline: true,
      timeoutMs: 60_000,
    });
    if (!res.ok) {
      console.error('CARGO STDERR:', res.stderr);
      console.error('CARGO STDOUT:', res.stdout);
    }
    expect(res.ok).toBe(true);
    expect(res.stdout.trim()).toContain('SERDE_ALL_OK');
  }, 60_000);
});
