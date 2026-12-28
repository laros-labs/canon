import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { checkProgram, parse, type CheckedFileInput, type SpecOriginMeta } from '../src/core/index.ts';
import { OFFLINE_SERDE_DEPS } from './consolidation/rust-batch-runner.ts';
import { runRustGeneratedModule } from './consolidation/observation-runner.ts';
import { resolveTscBin, runPython } from './helpers/runtime-env.ts';

const ROOT = resolve(import.meta.dirname, '..');
const BIN = join(ROOT, 'src', 'cli', 'bin.ts');

function writeFiles(root: string, files: Readonly<Record<string, string>>): void {
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(root, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content, 'utf8');
  }
}

async function withTemp(prefix: string, files: Readonly<Record<string, string>>, fn: (dir: string) => void | Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), `canon-next2-${prefix}-`));
  try {
    writeFiles(dir, files);
    await fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function runCanon(args: readonly string[], cwd: string) {
  return spawnSync('bun', [BIN, ...args], { cwd, encoding: 'utf8', env: { ...process.env, NO_COLOR: '1' } });
}

const PROTOCOL_SPEC = `canon 1.0

area protocol

pub type ShortKey = String(len: 1..8)
pub type NonEmpty = String(len: 1..32)
pub type Score = Decimal(6, 2)

pub rec type IJsonValue depth 4 =
  | j_str(NonEmpty)
  | j_num(Score)
  | j_arr(List<IJsonValue>)
  | j_obj(IJsonObject)

pub rec record IJsonObject depth 4 {
  ..entries: Map<ShortKey, IJsonValue>,
}

pub rec type Selector depth 4 =
  | text_quote(TextQuoteSelector)
  | fragment { value: NonEmpty }

pub rec record TextQuoteSelector depth 4 {
  exact: NonEmpty,
  pos: Int(min: 0, max: 100),
  refined_by: Option<Selector>,
}

pub rec type NoAtJsonValue depth 4 =
  | nj_null
  | nj_str(NonEmpty)
  | nj_arr(List<NoAtJsonValue>)

pub type ClaimValue =
  | cv_text(NonEmpty)
  | cv_json(NoAtJsonValue)

pub type L3Claim =
  | claim_text(NonEmpty)
  | claim_json(ClaimValue)
  | claim_quote { sel: Selector }
  | claim_obj(IJsonObject)
  | claim_empty
`;

const CONSUMER_EXT_SPEC = `canon 1.0

area consumer_ext

use protocol::{ ShortKey, NonEmpty, Score, IJsonValue, IJsonObject, Selector, TextQuoteSelector, NoAtJsonValue, ClaimValue, L3Claim }

pub rule id_obj(o: IJsonObject) -> IJsonObject
  because "Pass through mutually recursive IJsonObject."
  = o

pub rule id_val(v: IJsonValue) -> IJsonValue
  because "Pass through mutually recursive IJsonValue."
  = v

pub rule id_sel(s: Selector) -> Selector
  because "Pass through mutually recursive Selector."
  = s

pub rule id_nj(n: NoAtJsonValue) -> NoAtJsonValue
  because "Pass through recursive NoAtJsonValue."
  = n

pub rule id_claim(c: L3Claim) -> L3Claim
  because "Pass through imported 5-variant L3Claim."
  = c

pub rule classify_claim(c: L3Claim) -> Int
  because "Exhaustively match all 5 variants of imported L3Claim without fallback."
  = match c {
      | claim_text(_) => 1
      | claim_json(_) => 2
      | claim_quote { sel: _ } => 3
      | claim_obj(_) => 4
      | claim_empty => 5
    }

pub rule classify_json(v: IJsonValue) -> Int
  because "Exhaustively match depth-1 variants of recursive IJsonValue."
  = match v {
      | j_str(_) => 1
      | j_num(_) => 2
      | j_arr(_) => 3
      | j_obj(_) => 4
    }

pub rule classify_sel(s: Selector) -> Int
  because "Exhaustively match depth-1 variants of recursive Selector."
  = match s {
      | text_quote(_) => 1
      | fragment { value: _ } => 2
    }
`;

const CONSUMER_STATE_SPEC = `canon 1.0

area consumer_state

entity Node {
  id: Int,
  tag: String(len: 1..16),
}

rec type NodeTree depth 4 =
  | leaf(Node)
  | branch(List<NodeTree>)

action touch(t: NodeTree) -> Bool
  because "Exercise entity-presence checks across recursive entity-bearing union."
{
  return true
}
`;

function checkWithDep(consumerCode: string) {
  const pf = '/virtual/protocol/protocol.canon';
  const cf = '/virtual/consumer/consumer_ext.canon';
  const pRes = parse(PROTOCOL_SPEC, pf, { checkFileName: false });
  const cRes = parse(consumerCode, cf, { checkFileName: false });
  if (pRes.diagnostics.length > 0 || cRes.diagnostics.length > 0) {
    return [...pRes.diagnostics, ...cRes.diagnostics].filter(d => d.severity === 'error');
  }
  const inputs: CheckedFileInput[] = [{ file: pf, ast: pRes.ast! }, { file: cf, ast: cRes.ast! }];
  const originByFile = new Map<string, SpecOriginMeta>([
    [pf, { origin: 'area_direct_dep', depKey: 'protocol', canonicalPackageId: '/virtual/protocol' }],
    [cf, { origin: 'area_local' }],
  ]);
  return checkProgram(inputs, { originByFile }).diagnostics.filter(d => d.severity === 'error');
}

describe('Canon 0.9.1-next2 upstream [dependencies] regressions', () => {
  test('imported 5-variant L3Claim and recursive unions: 0 diags exhaustive, E302 missing, E306 deep destructure', () => {
    expect(checkWithDep(CONSUMER_EXT_SPEC)).toEqual([]);

    const missingFifth = CONSUMER_EXT_SPEC.replace(/\n\s*\|\s*claim_empty => 5/, '');
    const e302 = checkWithDep(missingFifth);
    expect(e302.some(d => d.code === 'E302' && d.message.includes('claim_empty')), e302.map(d => `${d.code}: ${d.message}`).join('\n')).toBe(true);
    expect(e302.some(d => d.code === 'E306')).toBe(false);

    const deepDestructure = `canon 1.0\narea consumer_ext\nuse protocol::{ Selector, TextQuoteSelector }\nrule bad(s: Selector) -> Int because "Deep destructure past cycle boundary." = match s {\n  | text_quote(TextQuoteSelector { exact: _, pos: _, refined_by: some(fragment { value: _ }) }) => 1\n  | text_quote(_) => 2\n  | fragment { value: _ } => 3\n}\n`;
    const e306 = checkWithDep(deepDestructure);
    expect(e306.some(d => d.code === 'E306'), e306.map(d => `${d.code}: ${d.message}`).join('\n')).toBe(true);
  });

  test('TS, Python, and Rust compile & execute recursive dep refinements (depth >= 3) and reject invalid deep payloads', async () => {
    await withTemp(
      '3way',
      {
        'protocol/canon.toml': `[project]\nspecs_dir = "specs"\n`,
        'protocol/specs/protocol.canon': PROTOCOL_SPEC,
        'consumer/canon.toml': `[project]\nspecs_dir = "specs"\n[dependencies]\nprotocol = { path = "../protocol" }\n[codegen.ts]\nout_dir = "gen_ts"\nfeatures = ["app", "zod"]\n[codegen.python]\nout_dir = "gen_py"\nfeatures = ["app", "pydantic"]\n[codegen.rust]\nout_dir = "gen_rs"\nfeatures = ["app", "serde"]\n`,
        'consumer/specs/consumer_ext.canon': CONSUMER_EXT_SPEC,
        'consumer/specs/consumer_state.canon': CONSUMER_STATE_SPEC,
      },
      async dir => {
        const consDir = join(dir, 'consumer');
        const chk = runCanon(['check', '--no-cache'], consDir);
        expect(chk.status, chk.stdout + chk.stderr).toBe(0);
        for (const t of ['ts', 'python', 'rust'] as const) {
          const r = runCanon(['codegen', '--target', t], consDir);
          expect(r.status, `${t}: ${r.stdout}${r.stderr}`).toBe(0);
        }
        const tsOracle = runCanon(['codegen', '--target', 'ts', '--features', 'oracle', '--out-dir', 'gen_ts_oracle'], consDir);
        expect(tsOracle.status, tsOracle.stdout + tsOracle.stderr).toBe(0);
        const pyOracle = runCanon(['codegen', '--target', 'python', '--features', 'oracle', '--out-dir', 'gen_py_oracle'], consDir);
        expect(pyOracle.status, pyOracle.stdout + pyOracle.stderr).toBe(0);

        const goodSel = {
          tag: 'text_quote',
          args: [
            {
              exact: 'lvl1',
              pos: 1,
              refined_by: {
                tag: 'text_quote',
                args: [
                  {
                    exact: 'lvl2',
                    pos: 2,
                    refined_by: { tag: 'fragment', value: 'lvl3' },
                  },
                ],
              },
            },
          ],
        };
        const badSel = {
          tag: 'text_quote',
          args: [
            {
              exact: 'lvl1',
              pos: 1,
              refined_by: {
                tag: 'text_quote',
                args: [
                  {
                    exact: 'lvl2',
                    pos: 2,
                    refined_by: { tag: 'fragment', value: '' },
                  },
                ],
              },
            },
          ],
        };
        const goodObj = { k1: { kind: 'j_obj', args: [{ k2: { kind: 'j_arr', args: [[{ kind: 'j_str', args: ['ok'] }]] } }] } };
        const badObj = { k1: { kind: 'j_obj', args: [{ toolongkey99: { kind: 'j_str', args: ['ok'] } }] } };
        const goodClaim = { tag: 'claim_obj', args: [goodObj] };
        const badClaim = { tag: 'claim_obj', args: [badObj] };

        // 1. TypeScript: strict --declaration check + runtime depth-3 validation
        symlinkSync(join(ROOT, 'node_modules'), join(dir, 'node_modules'), 'dir');
        const tsCheck = spawnSync(
          resolveTscBin(),
          [
            '--noEmit', '--strict', '--noUnusedLocals', '--declaration', '--emitDeclarationOnly',
            '--target', 'ES2023', '--module', 'ESNext', '--moduleResolution', 'bundler', '--allowImportingTsExtensions',
            join(consDir, 'gen_ts_oracle', 'consumer_ext.oracle.gen.ts'),
            join(consDir, 'gen_ts_oracle', 'consumer_state.oracle.gen.ts'),
            join(consDir, 'gen_ts', 'consumer_ext.rules.gen.ts'),
          ],
          { cwd: dir, encoding: 'utf8' },
        );
        expect(tsCheck.status, tsCheck.stdout + tsCheck.stderr).toBe(0);

        const tsDriver = join(consDir, 'run_ts.ts');
        writeFileSync(
          tsDriver,
          `import { id_sel, id_obj, id_claim, classify_claim } from './gen_ts_oracle/consumer_ext.oracle.gen.ts';
import { createInitialState, canRunAction } from './gen_ts_oracle/consumer_state.oracle.gen.ts';
const expectThrows = (label: string, fn: () => unknown) => {
  try { fn(); throw new Error('expected throw: ' + label); } catch (e) { if (String(e).startsWith('Error: expected throw:')) throw e; }
};
// Verify runtime refinement helpers run without stack overflow and reject deep invalid inputs
const mapOk = { entries: [['k1', { kind: 'j_obj', args: [{ entries: [['k2', { kind: 'j_arr', args: [[{ kind: 'j_str', args: ['ok'] }]] }]] }] }]] };
const mapBad = { entries: [['k1', { kind: 'j_obj', args: [{ entries: [['toolongkey99', { kind: 'j_str', args: ['ok'] }]] }] }]] };
if (classify_claim({ kind: 'claim_empty', args: [] } as never) !== 5n) throw new Error('claim_empty');
if (classify_claim({ kind: 'claim_obj', args: [mapOk] } as never) !== 4n) throw new Error('claim_obj');
id_obj(mapOk as never);
expectThrows('badObj', () => id_obj(mapBad as never));
id_sel({ kind: 'text_quote', args: [{ exact: 'a', pos: 1n, refined_by: { kind: 'text_quote', args: [{ exact: 'b', pos: 2n, refined_by: { kind: 'fragment', args: ['c'] } }] } }] } as never);
expectThrows('badSel', () => id_sel({ kind: 'text_quote', args: [{ exact: 'a', pos: 1n, refined_by: { kind: 'text_quote', args: [{ exact: 'b', pos: 2n, refined_by: { kind: 'fragment', args: [''] } }] } }] } as never));
id_claim({ kind: 'claim_obj', args: [mapOk] } as never);
expectThrows('badClaim', () => id_claim({ kind: 'claim_obj', args: [mapBad] } as never));
const st = createInitialState();
(st.entities.Node as Map<string, { id: bigint; tag: string }>).set('h1', { id: 1n, tag: 'root' });
if (!canRunAction(st, { action: 'touch', args: { t: { kind: 'branch', args: [[{ kind: 'leaf', args: ['h1'] }]] } } } as never)) throw new Error('live handle failed');
if (canRunAction(st, { action: 'touch', args: { t: { kind: 'branch', args: [[{ kind: 'leaf', args: ['missing'] }]] } } } as never)) throw new Error('dangling handle accepted');
console.log('TS_OK');
`,
          'utf8',
        );
        const tsRun = spawnSync('bun', [tsDriver], { cwd: dir, encoding: 'utf8' });
        expect(tsRun.status, tsRun.stdout + tsRun.stderr).toBe(0);
        expect(tsRun.stdout.trim()).toBe('TS_OK');

        // 2. Python: oracle runtime depth-3 refinement validation
        const pyRun = runPython([
          '-c',
          `import sys
sys.path.insert(0, ${JSON.stringify(join(consDir, 'gen_py_oracle'))})
import consumer_ext_oracle_gen as m
from consumer_ext_oracle_gen import CanonVariant, SpecRefinementError
sel_ok = CanonVariant('text_quote', (m.protocol__TextQuoteSelector('a', 1, CanonVariant('text_quote', (m.protocol__TextQuoteSelector('b', 2, CanonVariant('fragment', ('c',))),))),))
sel_bad = CanonVariant('text_quote', (m.protocol__TextQuoteSelector('a', 1, CanonVariant('text_quote', (m.protocol__TextQuoteSelector('b', 2, CanonVariant('fragment', ('',))),))),))
assert m.classify_sel(sel_ok) == 1
m.id_sel(sel_ok)
try:
    m.id_sel(sel_bad)
    raise AssertionError('expected deep Selector rejection')
except SpecRefinementError:
    pass
obj_ok = m.protocol__IJsonObject((('k1', CanonVariant('j_obj', (m.protocol__IJsonObject((('k2', CanonVariant('j_str', ('ok',))),)),))),))
obj_bad = m.protocol__IJsonObject((('k1', CanonVariant('j_obj', (m.protocol__IJsonObject((('toolongkey99', CanonVariant('j_str', ('ok',))),)),))),))
m.id_obj(obj_ok)
try:
    m.id_obj(obj_bad)
    raise AssertionError('expected deep IJsonObject key rejection')
except SpecRefinementError:
    pass
assert m.classify_claim(CanonVariant('claim_empty', ())) == 5
assert m.classify_claim(CanonVariant('claim_obj', (obj_ok,))) == 4
print('PY_OK')
`,
        ]);
        expect(pyRun.status, pyRun.stdout + pyRun.stderr).toBe(0);
        expect(pyRun.stdout.trim()).toBe('PY_OK');

        // 3. Rust Edition 2024: offline Cargo compile + run with depth-3 valid/invalid JSON
        const rsFiles = [
          { path: 'src/_runtime.rs', content: readFileSync(join(consDir, 'gen_rs', '_runtime.canon.rs'), 'utf8') },
          { path: 'src/consumer_ext.rs', content: readFileSync(join(consDir, 'gen_rs', 'consumer_ext.canon.rs'), 'utf8') },
          { path: 'src/consumer_ext_serde.rs', content: readFileSync(join(consDir, 'gen_rs', 'consumer_ext.serde.canon.rs'), 'utf8') },
        ];
        const mainRs = `mod _runtime;
mod consumer_ext;
mod consumer_ext_serde;
fn main() {
  let ok_sel = ${JSON.stringify(JSON.stringify(goodSel))};
  let bad_sel = ${JSON.stringify(JSON.stringify(badSel))};
  let r_ok = consumer_ext_serde::from_serde_json_protocol__selector(ok_sel);
  assert!(r_ok.is_ok(), "ok_sel failed: {:?}", r_ok.err());
  assert!(consumer_ext_serde::from_serde_json_protocol__selector(bad_sel).is_err());
  let ok_obj = ${JSON.stringify(JSON.stringify(goodObj))};
  let bad_obj = ${JSON.stringify(JSON.stringify(badObj))};
  let o_ok = consumer_ext_serde::from_serde_json_protocol__i_json_object(ok_obj);
  assert!(o_ok.is_ok(), "ok_obj failed: {:?}", o_ok.err());
  assert!(consumer_ext_serde::from_serde_json_protocol__i_json_object(bad_obj).is_err());
  println!("\\"RS_OK\\"");
}
`;
        void goodClaim; void badClaim;
        const rsRun = await runRustGeneratedModule({ files: rsFiles, mainRs, cargoDependencies: OFFLINE_SERDE_DEPS, timeoutMs: 60_000 });
        expect(rsRun.compileOk, rsRun.compileOutput).toBe(true);
        expect(rsRun.runStatus, rsRun.stderr).toBe(0);
        expect(rsRun.parsed).toBe('RS_OK');
      },
    );
  }, 60_000);
});
