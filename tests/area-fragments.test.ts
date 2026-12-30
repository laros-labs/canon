import { afterAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { checkProgram, diffPrograms, parse, resolveProgram, type CheckedFileInput, type Diagnostic } from '../src/core/index.ts';

import { resolvePythonBin } from './helpers/runtime-env.ts';

const ROOT = resolve(import.meta.dirname, '..');
const BIN = join(ROOT, 'src/cli/bin.ts');
const PY_BIN = resolvePythonBin({ requireModules: ['hypothesis', 'pydantic'] });

const tempDirs: string[] = [];

afterAll(() => {
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeWorkspace(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'canon-fragments-'));
  tempDirs.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(dir, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content, 'utf8');
  }
  return dir;
}

function runCli(cwd: string, args: readonly string[]) {
  return spawnSync(process.execPath, [BIN, ...args], {
    cwd,
    encoding: 'utf8',
    timeout: 30_000,
    env: { ...process.env, NO_COLOR: '1', CANON_PYTHON: PY_BIN },
  });
}

function parseJsonDiags(stdout: string, stderr: string): Diagnostic[] {
  const txt = stdout.trim() || stderr.trim();
  const objIdx = txt.indexOf('{');
  const arrIdx = txt.indexOf('[');
  if (objIdx >= 0 && (arrIdx < 0 || objIdx < arrIdx)) {
    const parsed = JSON.parse(txt.slice(objIdx)) as { diagnostics?: Diagnostic[] };
    return parsed.diagnostics ?? [];
  }
  if (arrIdx < 0) return [];
  return JSON.parse(txt.slice(arrIdx)) as Diagnostic[];
}

const SINGLE_DATA_SPEC = `canon 1.0

area data
  binds adapter live_data = "../tests/live_data_adapter.ts"::liveDataAdapter

entity Claim bound 4 {
  static key: String
  var binned: Bool
}

state {
  claims_written: Int = 0
  last_undo: String? = none
}

query active_claims() -> Int
  because "Count non-binned claims."
{
  return len([c for c in instances(Claim) where not c.binned])
}

query total_written() -> Int
  because "Count all written claims."
{
  return state.claims_written
}

action write(key: String) -> Claim
  because "Create a new live claim."
{
  let c = create Claim {
    key: key,
    binned: false,
  }
  state.claims_written := state.claims_written + 1
  return c
}

action bin(claim: Claim)
  because "Move a claim to the bin."
{
  requires not claim.binned
  claim.binned := true
}

action restore(claim: Claim)
  because "Restore a binned claim directly."
{
  requires claim.binned
  claim.binned := false
}

action undo(claim: Claim)
  because "Undo binning on a claim and record key."
{
  requires claim.binned
  claim.binned := false
  state.last_undo := some(claim.key)
}

invariant non_negative_writes
  because "Written claim count never drops below zero."
{
  state.claims_written >= 0
}

law writes_monotonic [reachable]
  because "Written claim count never decreases."
{
  for any step:
    next(state.claims_written) >= state.claims_written
}

example "write bin undo restore"
  because "Write, bin, undo, re-bin, and restore preserve claim availability."
{
  step c = write("k1")
  step bin(c)
  expect c.binned
  step undo(c)
  expect not c.binned
  expect active_claims() == 1
  step bin(c)
  step restore(c)
  expect not c.binned
}
`;

const LIVE_DATA_ADAPTER_TS = `export const liveDataAdapter = {
  name: 'live_data',
  async init() {
    return {
      claims: new Map<string, { key: string; binned: boolean }>(),
      nextId: 1,
      claims_written: 0,
      last_undo: null as string | null,
    };
  },
  async step(drv: {
    claims: Map<string, { key: string; binned: boolean }>;
    nextId: number;
    claims_written: number;
    last_undo: string | null;
  }, call: { action: string; args: Record<string, unknown> }, handles: {
    created: (k: string, id: string) => string;
    toReal: (h: string) => string;
  }) {
    if (call.action === 'write') {
      const id = 'c-' + String(drv.nextId++);
      drv.claims.set(id, { key: String(call.args.key), binned: false });
      drv.claims_written += 1;
      const h = handles.created('Claim', id);
      return { action: 'write', result: h };
    }
    if (call.action === 'bin') {
      const c = drv.claims.get(handles.toReal(String(call.args.claim)))!;
      c.binned = true;
      return { action: 'bin', result: null };
    }
    if (call.action === 'restore') {
      const c = drv.claims.get(handles.toReal(String(call.args.claim)))!;
      c.binned = false;
      return { action: 'restore', result: null };
    }
    if (call.action === 'undo') {
      const c = drv.claims.get(handles.toReal(String(call.args.claim)))!;
      c.binned = false;
      drv.last_undo = c.key;
      return { action: 'undo', result: null };
    }
    throw new Error('Unknown action: ' + call.action);
  },
  async query(drv: { claims: Map<string, { key: string; binned: boolean }>; claims_written: number }, call: { query: string }) {
    if (call.query === 'total_written') return { query: call.query, result: drv.claims_written };
    let count = 0;
    for (const c of drv.claims.values()) {
      if (!c.binned) count += 1;
    }
    return { query: call.query, result: count };
  },
};
`;

const SPLIT_DATA_FILES: Record<string, string> = {
  'canon.toml': `[project]
spec_version = "1.0"
specs_dir = "specs"
gen_dir = "gen"
target = "typescript"

[targets.typescript]
test_runner = "bun"
`,
  'tests/live_data_adapter.ts': LIVE_DATA_ADAPTER_TS,
  'specs/data.canon': `canon 1.0

area data
  binds adapter live_data = "../tests/live_data_adapter.ts"::liveDataAdapter
`,
  'specs/data/ledger.canon': `canon 1.0

fragment area data

entity Claim bound 4 {
  static key: String
  var binned: Bool
}

state {
  claims_written: Int = 0
}

query active_claims() -> Int
  because "Count non-binned claims."
{
  return len([c for c in instances(Claim) where not c.binned])
}

query total_written() -> Int
  because "Count all written claims."
{
  return state.claims_written
}
`,
  'specs/data/claims.canon': `canon 1.0

fragment area data

action write(key: String) -> Claim
  because "Create a new live claim."
{
  let c = create Claim {
    key: key,
    binned: false,
  }
  state.claims_written := state.claims_written + 1
  return c
}
`,
  'specs/data/lifecycle.canon': `canon 1.0

fragment area data

action bin(claim: Claim)
  because "Move a claim to the bin."
{
  requires not claim.binned
  claim.binned := true
}

action restore(claim: Claim)
  because "Restore a binned claim directly."
{
  requires claim.binned
  claim.binned := false
}
`,
  'specs/data/undo.canon': `canon 1.0

fragment area data

state {
  last_undo: String? = none
}

action undo(claim: Claim)
  because "Undo binning on a claim and record key."
{
  requires claim.binned
  claim.binned := false
  state.last_undo := some(claim.key)
}

example "write bin undo restore"
  because "Write, bin, undo, re-bin, and restore preserve claim availability."
{
  step c = write("k1")
  step bin(c)
  expect c.binned
  step undo(c)
  expect not c.binned
  expect active_claims() == 1
  step bin(c)
  step restore(c)
  expect not c.binned
}
`,
  'specs/data/laws.canon': `canon 1.0

fragment area data

invariant non_negative_writes
  because "Written claim count never drops below zero."
{
  state.claims_written >= 0
}

law writes_monotonic [reachable]
  because "Written claim count never decreases."
{
  for any step:
    next(state.claims_written) >= state.claims_written
}
`,
};

describe('Multi-file area fragments (fragment area <name>)', () => {
  test('Laros split acceptance: 6-file split has zero semantic diff, passes fmt/check/codegen/live_data test, and auto-loads from a single fragment arg', () => {
    // 1. Semantic diff equivalence against single-file baseline
    const singleParsed = parse(SINGLE_DATA_SPEC, 'specs/data.canon');
    expect(singleParsed.diagnostics).toEqual([]);
    const baseProgram = resolveProgram([{ file: 'specs/data.canon', ast: singleParsed.ast! }]).program;

    const splitInputs: CheckedFileInput[] = Object.entries(SPLIT_DATA_FILES)
      .filter(([p]) => p.endsWith('.canon'))
      .map(([file, src]) => {
        const res = parse(src, file);
        expect(res.diagnostics).toEqual([]);
        return { file, ast: res.ast! };
      });
    const headProgram = resolveProgram(splitInputs).program;
    const diff = diffPrograms(baseProgram, headProgram, 'baseline');
    expect(diff.changed_symbols).toEqual([]);

    // 2. Full CLI lifecycle on split workspace
    const dir = makeWorkspace(SPLIT_DATA_FILES);

    const fmtRes = runCli(dir, ['fmt', '--check']);
    expect(fmtRes.status).toBe(0);

    const chkRes = runCli(dir, ['check', '--json']);
    expect(chkRes.status).toBe(0);
    expect(parseJsonDiags(chkRes.stdout, chkRes.stderr)).toEqual([]);

    const genRes = runCli(dir, ['codegen', '--target', 'ts,python', '--features', 'oracle,app', '--out-dir', 'gen']);
    expect(genRes.status).toBe(0);
    const genFiles = readdirSync(join(dir, 'gen')).sort();
    expect(genFiles).toContain('data.oracle.gen.ts');
    expect(genFiles).toContain('data_oracle_gen.py');
    expect(genFiles).toContain('data.contract.canon.ts');
    expect(genFiles).toContain('data_contract.py');
    // Only one model per target (no fragment filenames leaked as modules)
    expect(genFiles.some(f => f.includes('ledger') || f.includes('undo'))).toBe(false);

    // Strict TypeScript compile check on generated ts-app contract
    writeFileSync(
      join(dir, 'gen/tsconfig.json'),
      JSON.stringify({
        compilerOptions: { target: 'ES2022', module: 'ESNext', moduleResolution: 'bundler', strict: true, noEmit: true },
        include: ['data.contract.canon.ts'],
      }),
    );
    const tsChkRes = spawnSync(process.execPath, ['check', '-p', join(dir, 'gen/tsconfig.json')], { encoding: 'utf8' });
    expect(tsChkRes.status).toBe(0);

    // Live TS adapter tests pass (runs write -> bin -> undo -> restore + [reachable] laws)
    const testRes = runCli(dir, ['test', '--adapter', 'live_data', '--runs', '10']);
    expect(testRes.status).toBe(0);

    // Explicit single-fragment CLI args auto-load sibling fragments and primary header
    const singleChk = runCli(dir, ['check', 'specs/data/undo.canon', '--json']);
    expect(singleChk.status).toBe(0);

    const singleCodegen = runCli(dir, ['codegen', 'specs/data/undo.canon', '--target', 'ts', '--features', 'oracle', '--out-dir', 'gen_single']);
    expect(singleCodegen.status).toBe(0);
    expect(existsSync(join(dir, 'gen_single/data.oracle.gen.ts'))).toBe(true);

    const singleTest = runCli(dir, ['test', 'specs/data/undo.canon', '--adapter', 'live_data', '--runs', '5']);
    expect(singleTest.status).toBe(0);
  }, 30_000);

  test('Preserves declaring file and spans for parser, type, decision, example, law, and hygiene diagnostics', () => {
    const dir = makeWorkspace({
      'canon.toml': `[project]
spec_version = "1.0"
specs_dir = "specs"
gen_dir = "gen"

[hygiene]
max_spec_lines = 10
[hygiene.clones]
min_canon_nodes = 15
`,
      'specs/base.canon': `canon 1.0

area base

enum Flag = on | off

rule dup_a(x: Int) -> Int because "dup a" = (x + 1) + (x + 2) + (x + 3) + (x + 4) + (x + 5)
`,
      'specs/base/type_err.canon': `canon 1.0

fragment area base

rule broken_type() -> Int because "bad return type" = "oops"
`,
      'specs/base/grid_err.canon': `canon 1.0

fragment area base

grid incomplete_grid(f: Flag) -> Int because "missing off" {
  | f  | => out |
  | on | => 1   |
}
`,
      'specs/ex_area.canon': `canon 1.0

area ex_area
`,
      'specs/ex_area/example_err.canon': `canon 1.0

fragment area ex_area

example "bad assert" because "fails in fragment" {
  expect 1 == 2
}
`,
      'specs/base/clone_long.canon': `canon 1.0

fragment area base

rule dup_b(y: Int) -> Int because "dup b" = (y + 1) + (y + 2) + (y + 3) + (y + 4) + (y + 5)
-- pad 1
-- pad 2
-- pad 3
-- pad 4
-- pad 5
-- pad 6
`,
      'specs/orphan/lost.canon': `canon 1.0

fragment area nonexistent
`,
    });

    const chk = runCli(dir, ['check', '--json']);
    expect(chk.status).toBe(1);
    const diags = parseJsonDiags(chk.stdout, chk.stderr);

    expect(diags.some(d => d.code === 'E205' && d.file === 'specs/base/type_err.canon')).toBe(true);
    expect(diags.some(d => d.code === 'E302' && d.file === 'specs/base/grid_err.canon')).toBe(true);
    expect(diags.some(d => d.code === 'E401' && d.file === 'specs/ex_area/example_err.canon')).toBe(true);
    expect(diags.some(d => d.code === 'E201' && d.file === 'specs/orphan/lost.canon')).toBe(true);
    expect(diags.some(d => d.code === 'W514' && d.file === 'specs/base/clone_long.canon')).toBe(true);
    expect(diags.some(d => d.code === 'W514' && d.file === 'specs/base.canon')).toBe(false);
    expect(diags.some(d => d.code === 'W515' && d.file === 'specs/base.canon' && d.message.includes('specs/base/clone_long.canon'))).toBe(
      true,
    );
  });

  test('Failing laws inside fragment report E506 on the declaring fragment file (TS and Python)', () => {
    const dir = makeWorkspace({
      'canon.toml': `[project]
spec_version = "1.0"
specs_dir = "specs"
gen_dir = "gen"
target = "typescript"
`,
      'specs/alpha.canon': `canon 1.0

area alpha
`,
      'specs/alpha/laws.canon': `canon 1.0

fragment area alpha

law always_fails [pure]
  because "Intentional failure for provenance check."
{
  for any x: Bool:
    x and not x
}
`,
    });

    const tsTest = runCli(dir, ['test', '--target', 'ts', '--json', '--runs', '5']);
    expect(tsTest.status).toBe(1);
    const tsDiags = parseJsonDiags(tsTest.stdout, tsTest.stderr);
    expect(tsDiags.some(d => d.code === 'E506' && d.file === 'specs/alpha/laws.canon')).toBe(true);

    const pyTest = runCli(dir, ['test', '--target', 'python', '--json', '--runs', '5']);
    expect(pyTest.status).toBe(1);
    const pyDiags = parseJsonDiags(pyTest.stdout, pyTest.stderr);
    expect(pyDiags.some(d => d.code === 'E506' && d.file === 'specs/alpha/laws.canon')).toBe(true);
  });

  test('Rejects duplicate declarations/state fields across fragments, header clauses on fragments, and cross-area actions, while allowing idempotent cross-file uses and contextual fragment names', () => {
    const badRes = checkProgram([
      { file: 'specs/shared.canon', ast: parse('canon 1.0\narea shared\nenum Color = red | blue\n', 'specs/shared.canon').ast! },
      {
        file: 'specs/a.canon',
        ast: parse('canon 1.0\narea a\nuse shared::Color\nstate { n: Int = 0 }\nrule ok_r() -> Int because "ok" = 1\n', 'specs/a.canon')
          .ast!,
      },
      {
        file: 'specs/a/dup.canon',
        ast: parse(
          'canon 1.0\nfragment area a\nuse shared::Color\nstate { n: Int = 1 }\nrule ok_r() -> Int because "dup" = 2\n',
          'specs/a/dup.canon',
        ).ast!,
      },
      { file: 'specs/other/a.canon', ast: parse('canon 1.0\narea a\n', 'specs/other/a.canon').ast! },
    ]);
    expect(badRes.diagnostics.some(d => d.code === 'E202' && d.file === 'specs/other/a.canon' && d.hint?.includes('fragment area a'))).toBe(
      true,
    );
    expect(badRes.diagnostics.some(d => d.code === 'E202' && d.file === 'specs/a/dup.canon' && d.message.includes('state field "n"'))).toBe(
      true,
    );
    expect(badRes.diagnostics.some(d => d.code === 'E202' && d.file === 'specs/a/dup.canon' && d.message.includes('ok_r'))).toBe(true);
    // Idempotent `use shared::Color` across specs/a.canon and specs/a/dup.canon is NOT an E202 error:
    expect(badRes.diagnostics.some(d => d.code === 'E202' && d.message.includes('Duplicate import'))).toBe(false);

    // Header clause in fragment -> E101
    const hdrErr = parse('canon 1.0\nfragment area a\n  reads shared\n', 'specs/a/hdr.canon');
    expect(hdrErr.diagnostics.some(d => d.code === 'E101' && d.file === 'specs/a/hdr.canon')).toBe(true);

    // Contextual identifier `fragment` remains valid as record field & param name
    const ctxOk = parse(
      'canon 1.0\narea ctx\nrecord Chunk { fragment: String }\nrule id(fragment: Chunk) -> String because "ok" = fragment.fragment\n',
      'specs/ctx.canon',
    );
    expect(ctxOk.diagnostics).toEqual([]);

    // Cross-area boundary: action in fragment still refused (E220), while entity + query from fragment work with reads
    const ownerPrimary = parse('canon 1.0\narea data\n', 'specs/data.canon').ast!;
    const ownerFrag = parse(
      'canon 1.0\nfragment area data\nentity Item bound 2 { static label: String }\nquery count_items() -> Int because "Count live items." { return size(instances(Item)) }\naction add_item(s: String) because "Create a new item." { let it = create Item { label: s } }\n',
      'specs/data/items.canon',
    ).ast!;
    const readerOk = parse(
      'canon 1.0\narea viewer\n  reads data\nuse data::{ Item, count_items }\nexample "read frag query" because "Read foreign query over seeded fragment entity." {\n  given it = create data::Item { label: "hi" }\n  step c = count_items()\n  expect c == 1\n}\n',
      'specs/viewer.canon',
    ).ast!;
    const okCross = checkProgram([
      { file: 'specs/data.canon', ast: ownerPrimary },
      { file: 'specs/data/items.canon', ast: ownerFrag },
      { file: 'specs/viewer.canon', ast: readerOk },
    ]);
    expect(okCross.diagnostics.filter(d => d.severity === 'error')).toEqual([]);

    const readerBad = parse('canon 1.0\narea viewer\n  reads data\nuse data::add_item\n', 'specs/viewer.canon').ast!;
    const badCross = checkProgram([
      { file: 'specs/data.canon', ast: ownerPrimary },
      { file: 'specs/data/items.canon', ast: ownerFrag },
      { file: 'specs/viewer.canon', ast: readerBad },
    ]);
    expect(badCross.diagnostics.some(d => d.code === 'E220' && d.file === 'specs/viewer.canon' && d.message.includes('add_item'))).toBe(
      true,
    );
  });
});
