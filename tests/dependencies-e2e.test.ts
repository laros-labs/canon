import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { linkZodIntoDir, resolveTscBin, runPython } from './helpers/runtime-env.ts';
import { OFFLINE_SERDE_DEPS } from './consolidation/rust-batch-runner.ts';
import { runRustGeneratedModule } from './consolidation/observation-runner.ts';

const ROOT = resolve(import.meta.dirname, '..');
const BIN = join(ROOT, 'src', 'cli', 'bin.ts');

function writeFiles(root: string, files: Readonly<Record<string, string>>): void {
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(root, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content, 'utf8');
  }
}

function withTemp(prefix: string, files: Readonly<Record<string, string>>, fn: (dir: string) => void | Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), `canon-dep-e2e-${prefix}-`));
  const cleanup = () => rmSync(dir, { recursive: true, force: true });
  try {
    writeFiles(dir, files);
    const out = fn(dir);
    if (out !== null && typeof out === 'object' && typeof (out as Promise<void>).then === 'function') {
      return (out as Promise<void>).finally(cleanup);
    }
    cleanup();
  } catch (err) {
    cleanup();
    throw err;
  }
}

function runCanon(args: readonly string[], cwd: string) {
  return spawnSync('bun', [BIN, ...args], { cwd, encoding: 'utf8', env: { ...process.env, NO_COLOR: '1' } });
}

const PROTOCOL_L0 = `canon 1.0

area protocol_l0
  binds fn missing_upstream_fn(x: Int) -> Int = "./src/does_not_exist.ts"::missingFn

pub enum Severity = info | warn | crit

pub type Amount = Decimal(6, 2)
pub type Window = Interval<Timestamp>
pub type EventKind =
  | ping { at: Timestamp }
  | alert { severity: Severity, amount: Amount }

pub record UnusedUpstream { flag: Bool }

pub grid severity_score(s: Severity) -> Int
  because "Map severity to numeric priority."
{
  | s    | => score |
  | info | => 1     |
  | warn | => 5     |
  | crit | => 10    |
}
`;

const PROTOCOL_L0_WITH_FAILING_EXAMPLE = `${PROTOCOL_L0}
example "failing upstream example skipped by consumer"
  because "Upstream failing examples must never fail consumer canon check."
{
  expect severity_score(info) == 999
}
`;

const PROTOCOL_L1 = `canon 1.0

area protocol_l1

use protocol_l0::{ Severity, Amount, EventKind, Window, severity_score }

pub record Envelope {
  id: String(len: 1..32),
  severity: Severity,
  amount: Amount,
  window: Window,
  event: EventKind,
}

pub rule envelope_score(e: Envelope) -> Int
  because "Delegate envelope priority to protocol_l0 severity_score."
  = severity_score(e.severity)
`;

const PROTOCOL_TOML = `[project]
specs_dir = "specs"
[codec]
temporal = "iso_string"
`;

const CONSUMER_SPEC = `canon 1.0

area consumer_app

use protocol_l0::{ Severity, EventKind }
use protocol_l1::{ Envelope, envelope_score }

pub record Summary {
  id: String(len: 1..32),
  score: Int,
}

pub record Request {
  env: Envelope,
}

pub rule summarize(e: Envelope) -> Summary
  because "Project an upstream protocol Envelope into a consumer Summary."
  = { id: e.id, score: envelope_score(e) }

pub rule handle_request(r: Request) -> Summary
  because "Decode and summarize a consumer Request wrapping an upstream Envelope."
  = summarize(r.env)

example "summarize alert envelope"
  because "Smoke-check cross-package mapper rule."
{
  expect summarize({
    id: "evt-1",
    severity: crit,
    amount: 12.50,
    window: interval_of(timestamp_of(1767225600000), timestamp_of(1767229200000)),
    event: alert { severity: crit, amount: 12.50 },
  }).score == 10
}
`;

const PROTOCOL_FILES = {
  'node_modules/@laros/protocol/package.json': JSON.stringify({ name: '@laros/protocol', version: '1.0.0' }),
  'node_modules/@laros/protocol/canon.toml': PROTOCOL_TOML,
  'node_modules/@laros/protocol/README.md': '# Protocol v1\n',
  'node_modules/@laros/protocol/specs/protocol_l0.canon': PROTOCOL_L0_WITH_FAILING_EXAMPLE,
  'node_modules/@laros/protocol/specs/protocol_l1.canon': PROTOCOL_L1,
};

describe('Canon 0.9.1 one-way read-only [dependencies] E2E', () => {
  test('node_modules package skips upstream binds/unused_pub, checks & tests consumer, emits json-schema cleanly', () => {
    withTemp(
      'pkg',
      {
        ...PROTOCOL_FILES,
        'canon.toml': `[project]\nspecs_dir = "specs"\n[dependencies]\nprotocol = { package = "@laros/protocol" }\n[codegen.ts]\nunused_pub = "error"\n`,
        'specs/consumer_app.canon': CONSUMER_SPEC,
      },
      dir => {
        const check = runCanon(['check', '--no-cache', '--jobs', '1'], dir);
        expect(check.status, check.stdout + check.stderr).toBe(0);

        const checkPar = runCanon(['check', '--no-cache', '--jobs', '2'], dir);
        expect(checkPar.status, checkPar.stdout + checkPar.stderr).toBe(0);

        const testRes = runCanon(['test', '--no-witness-cache'], dir);
        expect(testRes.status, testRes.stdout + testRes.stderr).toBe(0);

        const jsRes = runCanon(['codegen', '--target', 'json-schema', '--out-dir', 'gen-schema'], dir);
        expect(jsRes.status, jsRes.stdout + jsRes.stderr).toBe(0);
        expect(existsSync(join(dir, 'gen-schema', 'consumer_app.schema.json'))).toBe(true);
        expect(existsSync(join(dir, 'gen-schema', 'protocol_l0.schema.json'))).toBe(false);
        expect(existsSync(join(dir, 'gen-schema', 'protocol_l1.schema.json'))).toBe(false);
        const schema = JSON.parse(readFileSync(join(dir, 'gen-schema', 'consumer_app.schema.json'), 'utf8')) as {
          $defs?: Record<string, unknown>;
        };
        expect(schema.$defs?.Summary).toBeDefined();
      },
    );
  });

  test('path + specs_dir override, workspace extends inheritance & override, transitive rules, diamond dedup, cycle exit 2', () => {
    withTemp(
      'graph',
      {
        'dep_override/canon.toml': `[project]\nspecs_dir = "wrong"\n`,
        'dep_override/custom_specs/ov.canon': `canon 1.0\narea ov\npub record Ov { n: Int }\n`,
        'dep_a/specs/dep_a.canon': `canon 1.0\narea dep_a\npub record Base { x: Int }\n`,
        'dep_b/canon.toml': `[dependencies]\ndep_a = { path = "../dep_a" }\n`,
        'dep_b/specs/dep_b.canon': `canon 1.0\narea dep_b\nuse dep_a::{ Base }\npub record Wrap { b: Base }\n`,
        'ws/canon.toml': `[workspace]\nmembers = ["members/*"]\n[dependencies]\nov = { path = "../dep_override", specs_dir = "custom_specs" }\n`,
        'ws/members/ok/canon.toml': `extends = "//"\n[project]\nspecs_dir = "specs"\n[dependencies]\ndep_b = { path = "../../../dep_b" }\n`,
        'ws/members/ok/specs/ok_app.canon': `canon 1.0\narea ok_app\nuse ov::{ Ov }\nuse dep_b::{ Wrap }\nrule f(o: Ov, w: Wrap) -> Int because "Indirect dep_a type ok." = o.n + w.b.x\n`,
        'ws/members/diamond/canon.toml': `extends = "//"\n[project]\nspecs_dir = "specs"\n[dependencies]\ndep_b = { path = "../../../dep_b" }\ndep_a = { path = "../../../dep_a" }\n`,
        'ws/members/diamond/specs/dia.canon': `canon 1.0\narea dia\nuse dep_a::{ Base }\nuse dep_b::{ Wrap }\nrule f(a: Base, w: Wrap) -> Int because "Diamond dedup." = a.x + w.b.x\n`,
        'ws/members/trans/canon.toml': `extends = "//"\n[project]\nspecs_dir = "specs"\n[dependencies]\ndep_b = { path = "../../../dep_b" }\n`,
        'ws/members/trans/specs/tr.canon': `canon 1.0\narea tr\nuse dep_a::{ Base }\nrule f(a: Base) -> Int because "Should fail direct transitive." = a.x\n`,
        'cyc_a/canon.toml': `[dependencies]\ncyc_b = { path = "../cyc_b" }\n`,
        'cyc_a/specs/ca.canon': `canon 1.0\narea ca\npub record A { x: Int }\n`,
        'cyc_b/canon.toml': `[dependencies]\ncyc_a = { path = "../cyc_a" }\n`,
        'cyc_b/specs/cb.canon': `canon 1.0\narea cb\npub record B { x: Int }\n`,
        'cyc_app/canon.toml': `[dependencies]\ncyc_a = { path = "../cyc_a" }\n`,
        'cyc_app/specs/app.canon': `canon 1.0\narea app\nrule f() -> Int because "Cycle." = 1\n`,
      },
      dir => {
        const ws = join(dir, 'ws');
        expect(runCanon(['check', '-p', 'ok', '--no-cache'], ws).status).toBe(0);
        expect(runCanon(['check', '-p', 'diamond', '--no-cache'], ws).status).toBe(0);
        const trans = runCanon(['check', '-p', 'trans', '--no-cache'], ws);
        expect(trans.status).toBe(1);
        expect(trans.stdout + trans.stderr).toContain('transitive dependency');

        const cyc = runCanon(['check', '--no-cache'], join(dir, 'cyc_app'));
        expect(cyc.status, cyc.stdout + cyc.stderr).toBe(2);
        expect(cyc.stdout + cyc.stderr).toContain('Cyclic');
      },
    );
  });

  test('negative boundaries: private, reads, stateful entity/action, local-vs-dep and dep-vs-dep collisions', () => {
    const depSpec = `canon 1.0\narea dep_x\nrecord Priv { x: Int }\nentity Row { id: Int, v: Int }\npub record RowBox { row: Row }\naction bump(r: Row) = set r.v = r.v + 1\n`;
    const baseFiles = {
      'dep_x/specs/dep_x.canon': depSpec,
      'dep_x_dup/specs/dep_x.canon': `canon 1.0\narea dep_x\npub record Other { y: Int }\n`,
    };
    const cases: { name: string; toml: string; spec: string; expectSub: string }[] = [
      {
        name: 'private',
        toml: `[dependencies]\ndep_x = { path = "../dep_x" }\n`,
        spec: `canon 1.0\narea c\nuse dep_x::{ Priv }\nrule f(p: Priv) -> Int because "No." = p.x\n`,
        expectSub: 'private symbol',
      },
      {
        name: 'reads',
        toml: `[dependencies]\ndep_x = { path = "../dep_x" }\n`,
        spec: `canon 1.0\narea c\n  reads dep_x\nrule f() -> Int because "No." = 1\n`,
        expectSub: 'reads',
      },
      {
        name: 'stateful_entity',
        toml: `[dependencies]\ndep_x = { path = "../dep_x" }\n`,
        spec: `canon 1.0\narea c\nuse dep_x::{ RowBox }\nrule f(r: RowBox) -> Int because "No." = r.row.v\n`,
        expectSub: 'stateful symbol',
      },
      {
        name: 'stateful_action',
        toml: `[dependencies]\ndep_x = { path = "../dep_x" }\n`,
        spec: `canon 1.0\narea c\nuse dep_x::{ bump }\nrule f() -> Int because "No." = 1\n`,
        expectSub: 'stateful symbol',
      },
      {
        name: 'local_vs_dep',
        toml: `[dependencies]\ndep_x = { path = "../dep_x" }\n`,
        spec: `canon 1.0\narea dep_x\npub record Mine { x: Int }\n`,
        expectSub: 'collides between a local spec',
      },
      {
        name: 'dep_vs_dep',
        toml: `[dependencies]\na = { path = "../dep_x" }\nb = { path = "../dep_x_dup" }\n`,
        spec: `canon 1.0\narea c\nrule f() -> Int because "No." = 1\n`,
        expectSub: 'distinct dependency packages',
      },
    ];
    for (const c of cases) {
      withTemp(`neg-${c.name}`, { ...baseFiles, 'consumer/canon.toml': c.toml, 'consumer/specs/c.canon': c.spec }, dir => {
        const res = runCanon(['check', '--no-cache'], join(dir, 'consumer'));
        expect(res.status, `${c.name}: ${res.stdout}${res.stderr}`).not.toBe(0);
        expect(res.stdout + res.stderr, c.name).toContain(c.expectSub);
      });
    }
  }, 20_000);

  test('cache & canon.lock.json invalidation: upstream .canon edit triggers E523, README edit stays green', () => {
    withTemp(
      'lock',
      {
        ...PROTOCOL_FILES,
        'canon.toml': `[project]\nspecs_dir = "specs"\n[dependencies]\nprotocol = { package = "@laros/protocol" }\n[codegen.ts]\nout_dir = "gen-ts"\nfeatures = ["app"]\n`,
        'specs/consumer_app.canon': CONSUMER_SPEC,
      },
      dir => {
        expect(runCanon(['codegen', '--target', 'ts'], dir).status).toBe(0);
        expect(runCanon(['check', '--codegen', '--no-cache'], dir).status).toBe(0);

        writeFileSync(join(dir, 'node_modules/@laros/protocol/README.md'), '# Protocol v2 docs only\n', 'utf8');
        expect(runCanon(['check', '--codegen'], dir).status).toBe(0);

        writeFileSync(
          join(dir, 'node_modules/@laros/protocol/specs/protocol_l0.canon'),
          PROTOCOL_L0.replace('| info | => 1     |', '| info | => 2     |'),
          'utf8',
        );
        const stale = runCanon(['check', '--codegen'], dir);
        expect(stale.status, stale.stdout + stale.stderr).toBe(1);
        expect(stale.stdout + stale.stderr).toContain('E523');
      },
    );
  });

  for (const mode of ['mapped', 'inline'] as const) {
    test(`3-way live parity (TS app+zod ≡ Python app+pydantic ≡ Rust app+serde) in ${mode} mode`, async () => {
      await withTemp(
        `3way-${mode}`,
        {
          ...PROTOCOL_FILES,
          'proto_pkg/canon.toml': `${PROTOCOL_TOML}[codegen.ts]\nout_dir = "gen_ts"\nfeatures = ["app", "zod"]\n[codegen.python]\nout_dir = "gen_py"\nfeatures = ["app", "pydantic"]\n[codegen.rust]\nout_dir = "gen_rs"\nfeatures = ["app", "serde"]\n`,
          'proto_pkg/specs/protocol_l0.canon': PROTOCOL_L0,
          'proto_pkg/specs/protocol_l1.canon': PROTOCOL_L1,
          'consumer/canon.toml':
            mode === 'mapped'
              ? `[project]\nspecs_dir = "specs"\n[dependencies]\nprotocol = { path = "../proto_pkg" }\n[codegen.ts]\nout_dir = "gen_ts"\nfeatures = ["app", "zod"]\n[codegen.ts.imports]\nprotocol_l0 = "../../proto_pkg/gen_ts"\nprotocol_l1 = "../../proto_pkg/gen_ts"\n[codegen.python]\nout_dir = "gen_py"\nfeatures = ["app", "pydantic"]\n[codegen.python.imports]\nprotocol_l0 = "proto_pkg.gen_py"\nprotocol_l1 = "proto_pkg.gen_py"\n[codegen.rust]\nout_dir = "gen_rs"\nfeatures = ["app", "serde"]\n[codegen.rust.imports]\nprotocol_l0 = "crate::protocol_l0"\nprotocol_l1 = "crate::protocol_l1"\n`
              : `[project]\nspecs_dir = "specs"\n[dependencies]\nprotocol = { path = "../proto_pkg" }\n[codegen.ts]\nout_dir = "gen_ts"\nfeatures = ["app", "zod"]\n[codegen.python]\nout_dir = "gen_py"\nfeatures = ["app", "pydantic"]\n[codegen.rust]\nout_dir = "gen_rs"\nfeatures = ["app", "serde"]\n`,
          'consumer/specs/consumer_app.canon': CONSUMER_SPEC,
        },
        async dir => {
          const protoDir = join(dir, 'proto_pkg');
          const consDir = join(dir, 'consumer');
          if (mode === 'mapped') {
            for (const target of ['ts', 'python', 'rust'] as const) {
              const pr = runCanon(['codegen', '--target', target], protoDir);
              expect(pr.status, `${target}: ${pr.stdout}${pr.stderr}`).toBe(0);
            }
          }

          for (const target of ['ts', 'python', 'rust'] as const) {
            const cr = runCanon(['codegen', '--target', target], consDir);
            expect(cr.status, `${target}: ${cr.stdout}${cr.stderr}`).toBe(0);
          }

          // Consumer out_dir must NEVER emit dependency area files in either mode
          for (const rel of [
            'gen_ts/protocol_l0.types.gen.ts',
            'gen_ts/protocol_l1.types.gen.ts',
            'gen_py/protocol_l0_contract.py',
            'gen_py/protocol_l1_contract.py',
            'gen_rs/protocol_l0.canon.rs',
            'gen_rs/protocol_l1.canon.rs',
          ]) {
            expect(existsSync(join(consDir, rel)), rel).toBe(false);
          }

          const envPayload = {
            id: 'evt-42',
            severity: 'crit',
            amount: '12.50',
            window: { start: '2026-01-01T00:00:00Z', end: '2026-01-01T01:00:00Z' },
            event: { tag: 'alert', severity: 'crit', amount: '12.50' },
          };
          const payload = JSON.stringify({ env: envPayload });

          // 1. TS app+zod
          linkZodIntoDir(dir);
          const tsDriver = join(consDir, 'run_ts.ts');
          const tsImports =
            mode === 'mapped'
              ? `import { decodeEnvelope } from '../proto_pkg/gen_ts/protocol_l1.types.gen.ts';\nimport { EnvelopeWireSchema } from '../proto_pkg/gen_ts/protocol_l1.zod.canon.ts';\nimport { decodeRequest } from './gen_ts/consumer_app.types.gen.ts';\nimport { RequestWireSchema } from './gen_ts/consumer_app.zod.canon.ts';\nimport { summarize, handle_request } from './gen_ts/consumer_app.rules.gen.ts';\n`
              : `import { decodeRequest } from './gen_ts/consumer_app.types.gen.ts';\nimport { RequestWireSchema } from './gen_ts/consumer_app.zod.canon.ts';\nimport { handle_request } from './gen_ts/consumer_app.rules.gen.ts';\n`;
          const tsBody =
            mode === 'mapped'
              ? `const raw = JSON.parse(${JSON.stringify(payload)});\nif (!EnvelopeWireSchema.safeParse(raw.env).success) throw new Error('proto zod failed');\nif (!RequestWireSchema.safeParse(raw).success) throw new Error('req zod failed');\nconst envDec = decodeEnvelope(raw.env);\nif (!envDec.ok) throw new Error(JSON.stringify(envDec.errors));\nconst reqDec = decodeRequest(raw);\nif (!reqDec.ok) throw new Error(JSON.stringify(reqDec.errors));\nconst s1 = summarize(envDec.value);\nconst s2 = handle_request(reqDec.value);\nif (s1.id !== s2.id || s1.score !== s2.score) throw new Error('nominal mismatch');\nconsole.log(JSON.stringify(s2));\n`
              : `const raw = JSON.parse(${JSON.stringify(payload)});\nif (!RequestWireSchema.safeParse(raw).success) throw new Error('req zod failed');\nconst reqDec = decodeRequest(raw);\nif (!reqDec.ok) throw new Error(JSON.stringify(reqDec.errors));\nconsole.log(JSON.stringify(handle_request(reqDec.value)));\n`;
          writeFileSync(tsDriver, `${tsImports}${tsBody}`, 'utf8');
          const tsc = spawnSync(
            resolveTscBin(),
            [
              '--noEmit',
              '--strict',
              '--target',
              'ES2023',
              '--module',
              'ESNext',
              '--moduleResolution',
              'bundler',
              '--allowImportingTsExtensions',
              tsDriver,
            ],
            { cwd: dir, encoding: 'utf8' },
          );
          expect(tsc.status, tsc.stdout + tsc.stderr).toBe(0);
          const tsRun = spawnSync('bun', [tsDriver], { cwd: dir, encoding: 'utf8' });
          expect(tsRun.status, tsRun.stderr).toBe(0);
          const tsOut = JSON.parse(tsRun.stdout) as { id: string; score: number };
          expect(tsOut).toEqual({ id: 'evt-42', score: 10 });

          // 2. Python app+pydantic (real live execution in BOTH modes)
          const pyScript =
            mode === 'mapped'
              ? `import json, sys, importlib
sys.path.insert(0, ${JSON.stringify(dir)})
sys.path.insert(0, ${JSON.stringify(join(consDir, 'gen_py'))})
from pydantic import TypeAdapter, ValidationError
m_p1 = importlib.import_module("proto_pkg.gen_py.protocol_l1_contract")
m_p1_pyd = importlib.import_module("proto_pkg.gen_py.protocol_l1_pydantic_canon")
m_c = importlib.import_module("consumer_app_contract")
m_c_pyd = importlib.import_module("consumer_app_pydantic_canon")
raw = json.loads(${JSON.stringify(payload)})
TypeAdapter(m_p1_pyd.Envelope).validate_python(raw["env"])
req_pyd = TypeAdapter(m_c_pyd.Request).validate_python(raw)
assert isinstance(req_pyd.env, m_p1_pyd.Envelope), type(req_pyd.env)
bad = {"env": {**raw["env"], "id": "", "window": {"start": "NOT_A_TIMESTAMP", "end": "NOT_A_TIMESTAMP"}}}
try:
    TypeAdapter(m_c_pyd.Request).validate_python(bad)
    raise AssertionError("expected ValidationError for invalid mapped payload")
except ValidationError:
    pass
ed = m_p1.decode_envelope(raw["env"])
rd = m_c.decode_request(raw)
assert getattr(ed, 'ok', False) and getattr(rd, 'ok', False), (ed, rd)
assert type(rd.value.env) is m_p1.Envelope, (type(rd.value.env), m_p1.Envelope)
out = m_c.summarize(ed.value)
out2 = m_c.handle_request(rd.value)
assert out == out2, (out, out2)
print(json.dumps({'id': out.id, 'score': int(out.score)}))
`
              : `import json, sys, importlib
sys.path.insert(0, ${JSON.stringify(join(consDir, 'gen_py'))})
from pydantic import TypeAdapter
m_c = importlib.import_module("consumer_app_contract")
m_c_pyd = importlib.import_module("consumer_app_pydantic_canon")
raw = json.loads(${JSON.stringify(payload)})
TypeAdapter(m_c_pyd.Request).validate_python(raw)
rd = m_c.decode_request(raw)
assert getattr(rd, 'ok', False), rd
out = m_c.handle_request(rd.value)
print(json.dumps({'id': out.id, 'score': int(out.score)}))
`;
          const pyRun = runPython(['-c', pyScript]);
          expect(pyRun.status, pyRun.stderr).toBe(0);
          expect(JSON.parse(pyRun.stdout)).toEqual(tsOut);

          // 3. Rust app+serde (offline cached Cargo)
          const rsFiles: { path: string; content: string }[] = [
            { path: 'src/_runtime.rs', content: readFileSync(join(consDir, 'gen_rs', '_runtime.canon.rs'), 'utf8') },
            { path: 'src/consumer_app.rs', content: readFileSync(join(consDir, 'gen_rs', 'consumer_app.canon.rs'), 'utf8') },
            { path: 'src/consumer_app_serde.rs', content: readFileSync(join(consDir, 'gen_rs', 'consumer_app.serde.canon.rs'), 'utf8') },
          ];
          const modDecls = ['mod _runtime;', 'mod consumer_app;', 'mod consumer_app_serde;'];
          if (mode === 'mapped') {
            rsFiles.push(
              { path: 'src/protocol_l0.rs', content: readFileSync(join(protoDir, 'gen_rs', 'protocol_l0.canon.rs'), 'utf8') },
              { path: 'src/protocol_l0_serde.rs', content: readFileSync(join(protoDir, 'gen_rs', 'protocol_l0.serde.canon.rs'), 'utf8') },
              { path: 'src/protocol_l1.rs', content: readFileSync(join(protoDir, 'gen_rs', 'protocol_l1.canon.rs'), 'utf8') },
              { path: 'src/protocol_l1_serde.rs', content: readFileSync(join(protoDir, 'gen_rs', 'protocol_l1.serde.canon.rs'), 'utf8') },
            );
            modDecls.push('mod protocol_l0;', 'mod protocol_l0_serde;', 'mod protocol_l1;', 'mod protocol_l1_serde;');
          }
          const mainRs = `${modDecls.join('\n')}
fn main() {
  let raw = ${JSON.stringify(payload)};
  let req = consumer_app::from_json_request(raw).expect("app decode ok");
  let _req_serde = consumer_app_serde::from_serde_json_request(raw).expect("serde decode ok");
  let summary = consumer_app::fn_handle_request(req);
  ${mode === 'mapped' ? 'let env = protocol_l1::from_json_envelope(' + JSON.stringify(JSON.stringify(envPayload)) + ').expect("proto decode ok");\n  let s2 = consumer_app::fn_summarize(env);\n  assert_eq!(summary, s2);' : ''}
  println!("{{\\"id\\":\\"{}\\",\\"score\\":{}}}", summary.id, summary.score);
}
`;
          const rsRun = await runRustGeneratedModule({ files: rsFiles, mainRs, cargoDependencies: OFFLINE_SERDE_DEPS, timeoutMs: 60_000 });
          expect(rsRun.compileOk, rsRun.compileOutput).toBe(true);
          expect(rsRun.runStatus, rsRun.stderr).toBe(0);
          expect(rsRun.parsed).toEqual(tsOut);
        },
      );
    }, 60_000);
  }

  test('plain-specs dependency without canon.toml is isolated from consumer [codec] and enum_strip_prefix', () => {
    withTemp(
      'codec-iso',
      {
        'dep_plain/specs/dep_plain.canon': `canon 1.0\narea dep_plain\npub enum Sev = sev_info | sev_warn\npub record TsBox { sev: Sev, at: Timestamp }\n`,
        'consumer/canon.toml': `[project]\nspecs_dir = "specs"\n[dependencies]\ndep_plain = { path = "../dep_plain" }\n[codec]\ntemporal = "iso_string"\n[codegen.ts]\nout_dir = "gen_ts"\nfeatures = ["app", "zod"]\nenum_strip_prefix = true\n[codegen.python]\nout_dir = "gen_py"\nfeatures = ["app", "pydantic"]\nenum_strip_prefix = true\n`,
        'consumer/specs/app.canon': `canon 1.0\narea app\nuse dep_plain::{ Sev, TsBox }\npub enum Level = lvl_low | lvl_high\npub record Wrap { box: TsBox, lvl: Level }\n`,
      },
      dir => {
        const res = runCanon(['codegen', '--target', 'ts'], join(dir, 'consumer'));
        expect(res.status, res.stdout + res.stderr).toBe(0);
        const zod = readFileSync(join(dir, 'consumer/gen_ts/app.zod.canon.ts'), 'utf8');
        expect(zod).toContain('"sev_info"');
        expect(zod).toContain('"sev_warn"');
        expect(zod).not.toContain('z.iso.datetime');
        expect(zod).toContain('"low"');
        expect(zod).toContain('"high"');

        const pyRes = runCanon(['codegen', '--target', 'python'], join(dir, 'consumer'));
        expect(pyRes.status, pyRes.stdout + pyRes.stderr).toBe(0);
        const pyd = readFileSync(join(dir, 'consumer/gen_py/app_pydantic_canon.py'), 'utf8');
        expect(pyd).toContain('"sev_info"');
        expect(pyd).toContain('"sev_warn"');
        expect(pyd).toContain('"low"');
        expect(pyd).toContain('"high"');
        expect(pyd).toMatch(/\bat:\s*int\b/);
      },
    );
  });

  test('dependency-owned pub enum AnswerLimit populates contract emissions for W526 with and without imports mapping', () => {
    for (const mapped of [true, false]) {
      const importsBlock = mapped ? `\n[codegen.ts.imports]\nprotocol_ui = "@laros/protocol/ui"\n` : '';
      withTemp(
        `dep-w526-${mapped ? 'mapped' : 'unmapped'}`,
        {
          'protocol/specs/protocol_ui.canon': `canon 1.0\narea protocol_ui\npub enum AnswerLimit = fast | balanced | deep | exhaustive\n`,
          'consumer/canon.toml': `[project]\nspecs_dir = "specs"\n[dependencies]\nprotocol = { path = "../protocol" }\n[hygiene.clones]\ngenerated_member_clones = "warn"\n[codegen.ts]\nout_dir = "gen_ts"\nfeatures = ["app"]${importsBlock}`,
          'consumer/specs/app.canon': `canon 1.0\narea app\nuse protocol_ui::{ AnswerLimit }\npub record Req { limit: AnswerLimit }\n`,
          'consumer/src/home-answers.ts': `import type { AnswerLimit } from '@laros/protocol/ui';\nexport const LIMITS: Record<AnswerLimit, number> = { fast: 1, balanced: 2, deep: 3, exhaustive: 4 };\n`,
          'consumer/src/stream/index.ts': `import type { AnswerLimit } from '@laros/protocol/ui';\nexport function cap(x: AnswerLimit): number {\n  switch (x) {\n    case 'fast': return 1;\n    case 'balanced': return 2;\n    case 'deep': return 3;\n    case 'exhaustive': return 4;\n  }\n}\n`,
          'consumer/src/raw-dupe.ts': `export const RAW: Record<'fast' | 'balanced' | 'deep' | 'exhaustive', number> = { fast: 1, balanced: 2, deep: 3, exhaustive: 4 };\n`,
        },
        dir => {
          const chk = runCanon(['check', '--json'], join(dir, 'consumer'));
          expect(chk.status, chk.stdout + chk.stderr).toBe(0);
          const diags = JSON.parse(chk.stdout) as { code: string; file?: string; message: string }[];
          const w526 = diags.filter(d => d.code === 'W526');
          expect(w526.filter(d => d.file?.endsWith('home-answers.ts') || d.file?.endsWith('stream/index.ts'))).toEqual([]);
          expect(w526.some(d => d.file?.endsWith('raw-dupe.ts'))).toBe(true);
        },
      );
    }
  });
});
