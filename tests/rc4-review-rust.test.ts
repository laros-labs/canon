import { describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkProgram, parse } from '../src/core/index.ts';
import { getOrLowerArea } from '../src/core/ir/lower.ts';
import { generateRustAppFiles } from '../src/targets/rust/app-emitter.ts';
import { generateRustRuntimeFile } from '../src/targets/rust/codegen/runtime-v09.ts';
import { generateRustWorkflowModule } from '../src/targets/rust/codegen/workflow-emit.ts';
import { compileRustFamily } from '../src/targets/rust/family.ts';

function compileSpecs(sources: Readonly<Record<string, string>>) {
  const inputs = Object.entries(sources).map(([file, src]) => {
    const p = parse(src, file, { checkFileName: false });
    expect(p.ast, p.diagnostics.map(d => `${d.code}: ${d.message}`).join('; ')).not.toBeNull();
    expect(p.diagnostics.filter(d => d.severity === 'error')).toEqual([]);
    return { file, ast: p.ast! };
  });
  const checked = checkProgram(inputs);
  expect(checked.diagnostics.filter(d => d.severity === 'error')).toEqual([]);
  return checked.program;
}

function runRust(files: Readonly<Record<string, string>>, mainRs: string): void {
  const dir = mkdtempSync(join(tmpdir(), 'canon-rc4-rev-rs-'));
  try {
    for (const [name, content] of Object.entries(files)) {
      writeFileSync(join(dir, name), content, 'utf8');
    }
    writeFileSync(join(dir, 'main.rs'), mainRs, 'utf8');
    const bin = join(dir, 'rc4_rev_bin');
    execFileSync('rustc', ['--edition', '2024', '-D', 'warnings', join(dir, 'main.rs'), '-o', bin], {
      cwd: dir,
      encoding: 'utf8',
      stdio: 'pipe',
    });
    execFileSync(bin, [], { cwd: dir, encoding: 'utf8', stdio: 'pipe' });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('RC4 Rust review #138 fixes', () => {
  test('sub-workflow StateSnapshot adapter, caller unused state, and cross-area Item qualification (#138-1, #138-2)', () => {
    const invSpec = `
canon 1.0
area inv

pub record Item { sku: String, qty: Int }

state {
  stock: Int = 10
}

pub action record_item(it: Item) -> Item
  because "records an item and decrements stock"
{
  state.stock := state.stock - it.qty
  return it
}

pub workflow add_one(it: Item) -> Int
  because "callee reads inv.stock and calls action using inv.Item"
{
  step record_item(it)
  return state.stock
}
`;
    const checkoutSpec = `
canon 1.0
area checkout
  imports only inv
use inv::Item

pub workflow local_child() -> Int
  because "local callee reads inv.stock"
{
  step s = inv::add_one(Item { sku: "local", qty: 1 })
  return s
}

pub workflow run_order(it: Item) -> Int
  because "caller does NOT read state directly; delegates solely to cross-area sub-workflow"
{
  step rem = inv::add_one(it)
  return rem
}

pub workflow run_local_order() -> Int
  because "local sub-workflow delegation without direct state reads"
{
  step rem = local_child()
  return rem
}
`;
    const program = compileSpecs({ 'inv.canon': invSpec, 'checkout.canon': checkoutSpec });
    const emitted = compileRustFamily(program, { features: ['app'] });
    const files: Record<string, string> = {};
    const mods: string[] = [];
    for (const f of emitted) {
      const name = f.path.replace(/\.canon\.rs$/, '.rs');
      files[name] = f.content;
      const modName = name.replace(/\.rs$/, '').replace(/\./g, '_');
      mods.push(`#[path = "${name}"]\npub mod ${modName};`);
    }
    // Verify StateSnapshot is emitted instead of nonexistent *State
    const checkoutWf = emitted.find(f => f.path.endsWith('checkout.workflows.canon.rs'))!.content;
    expect(checkoutWf).toContain('AddOneStateSnapshot');
    expect(checkoutWf).not.toContain('let state = deps.state();');

    runRust(
      files,
      `
${mods.join('\n')}
use checkout_workflows::*;
use inv::Item;

struct Mock { stock: i64 }
impl RunOrderDeps for Mock {
    fn action_inv_record_item(&mut self, it: Item) -> Item {
        self.stock -= it.qty;
        it
    }
    fn state(&self) -> RunOrderStateSnapshot {
        RunOrderStateSnapshot { inv: RunOrderInvState { stock: self.stock } }
    }
}
impl RunLocalOrderDeps for Mock {
    fn action_inv_record_item(&mut self, it: Item) -> Item {
        self.stock -= it.qty;
        it
    }
    fn state(&self) -> RunLocalOrderStateSnapshot {
        RunLocalOrderStateSnapshot { inv: RunLocalOrderInvState { stock: self.stock } }
    }
}

fn main() {
    let mut m = Mock { stock: 10 };
    assert_eq!(run_run_order(&mut m, &Item { sku: "abc".into(), qty: 3 }), WorkflowOutcome::Ok(7));
    assert_eq!(run_run_local_order(&mut m), WorkflowOutcome::Ok(6));
}
`,
    );
  });

  test('rec rule unused param named rem (__canon_rec_rem), no redundant dead_code, and standalone workflow rec depth guard (#138-3, #138-4, #138-9)', () => {
    const appSpec = `
canon 1.0
area rec_app

pub rec rule countdown(n: Int, rem: Int) -> Int depth 4
  because "unused param named rem must not collide with internal depth counter"
  = if n <= 0 then 0 else 1 + countdown(n - 1, 0)

rec rule priv_down(n: Int) -> Int depth 3
  because "private rec rule omits redundant per-fn allow(dead_code) and enforces depth in standalone workflows"
  = if n <= 0 then 0 else 1 + priv_down(n - 1)

pub workflow run_priv(n: Int) -> Int
  because "calls private rec rule in standalone workflow mode"
{
  return priv_down(n)
}
`;
    const program = compileSpecs({ 'rec_app.canon': appSpec });
    const area = program.areas.get('rec_app')!;
    const appRes = generateRustAppFiles({ area, program, runtimeModPath: 'super::_runtime' });
    const appRs = appRes.files[0]!.content;
    const rtRs = generateRustRuntimeFile(appRes.usedRuntimeHelpers, false);
    expect(appRs).toContain('__canon_rec_rem: i32');
    expect(appRs).not.toContain('\n#[allow(dead_code)]\nfn priv_down(');

    const irArea = getOrLowerArea(area, program);
    const wfStandalone = generateRustWorkflowModule('rec_app', irArea.workflows ?? [], {
      area,
      program,
      includePrivate: true,
    }).content;
    expect(wfStandalone).toContain('__canon_rec_rem: i32');
    expect(wfStandalone).toContain('exceeded depth 3');

    runRust(
      { '_runtime.rs': rtRs, 'rec_app.rs': appRs, 'rec_wf.rs': wfStandalone },
      `
mod _runtime;
mod rec_app;
mod rec_wf;

struct D;
impl rec_wf::RunPrivDeps for D {}

fn main() {
    assert_eq!(rec_app::countdown(4, 99), 4);
    assert!(std::panic::catch_unwind(|| rec_app::countdown(5, 0)).is_err());

    let mut d = D;
    assert_eq!(rec_wf::run_run_priv(&mut d, 3), rec_wf::WorkflowOutcome::Ok(3));
    assert!(std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| rec_wf::run_run_priv(&mut d, 4))).is_err());
}
`,
    );
  });

  test('https_url BOM/IPv6/port parity and root-empty DecodeError paths (#138-5, #138-6)', () => {
    const spec = `
canon 1.0
area net_check

pub type Url = String(format: https_url)
pub type PosU = a(Url) | b(Int)
pub view PubReq of Req because "public view" { keep url }
pub record Req { url: Url }
`;
    const program = compileSpecs({ 'net_check.canon': spec });
    const area = program.areas.get('net_check')!;
    const appRes = generateRustAppFiles({ area, program, runtimeModPath: 'super::_runtime' });
    const appRs = appRes.files[0]!.content;
    const rtRs = generateRustRuntimeFile(
      new Set(['DecodeError', 'DecodeResult', 'WireValue', 'CanonDecimal', 'CanonTimestamp', 'CanonDuration', 'CanonInterval', 'CanonRoundingMode', 'CanonBytes']),
      true,
    );

    runRust(
      { '_runtime.rs': rtRs, 'net_check.rs': appRs },
      `
mod _runtime;
mod net_check;
use _runtime::WireValue;
use net_check::*;

fn main() {
    for ok in [
        "https://example.com/ok",
        "https://[::1]/",
        "https://[2001:db8::1]:8443/path",
        "https://[::ffff:192.0.2.1]/",
    ] {
        assert!(wf_url(&ok.to_string()).is_ok(), "should accept {ok}");
    }
    for bad in [
        "https://example.com/\\u{feff}x",
        "https://example.com:0443/",
        "https://example.com:000000443/",
        "https://[:]/",
        "https://[:::]/",
        "https://[1:2:3:4:5:6:7:8:9]/",
        "https://[::ffff:999.999.999.999]/",
    ] {
        assert!(wf_url(&bad.to_string()).is_err(), "should reject {bad}");
    }

    let bad_u = WireValue::Object(vec![
        ("kind".into(), WireValue::Str("a".into())),
        ("args".into(), WireValue::Array(vec![WireValue::Str("http://bad".into())])),
    ]);
    let eu = from_wire_pos_u(&bad_u, "").unwrap_err();
    assert!(!eu.path.starts_with('.'), "unexpected leading dot in union error path: {}", eu.path);
    assert_eq!(eu.path, "args[0]");

    let bad_req = WireValue::Object(vec![("url".into(), WireValue::Str("http://bad".into()))]);
    let er = from_wire_pub_req(&bad_req, "").unwrap_err();
    assert!(!er.path.starts_with('.'), "unexpected leading dot in view error path: {}", er.path);
    assert_eq!(er.path, "url");
}
`,
    );
  });
});
