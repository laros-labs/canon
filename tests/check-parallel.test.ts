import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, test } from 'bun:test';
import {
  buildActionArgTuples,
  checkDeadActions,
  checkProgram,
  parse,
  resolveProgram,
  type RuntimeState,
} from '../src/core/index.ts';
import { buildSeededImportedStates } from '../src/core/runtime/imported-seed.ts';

const ROOT = resolve(import.meta.dirname, '..');
const BIN = join(ROOT, 'src/cli/bin.ts');

function runCli(args: string[], opts: { cwd: string }): SpawnSyncReturns<string> {
  return spawnSync('bun', [BIN, ...args], {
    cwd: opts.cwd,
    encoding: 'utf8',
    timeout: 15000,
  });
}

function writeTempWorkspace(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'canon-check-parallel-'));
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(dir, rel);
    mkdirSync(join(abs, '..'), { recursive: true });
    writeFileSync(abs, content, 'utf8');
  }
  return dir;
}

describe('canon check parallel workers, profile, and core caches', () => {
  test('--jobs 1 vs --jobs 2 produce identical --json diagnostics on multi-area stateful + reads workspaces (passing & failing)', () => {
    const baseFiles: Record<string, string> = {
      'canon.toml': '[project]\nspec_version = "0.8"\nspecs_dir = "specs"\ntarget = "typescript"\n',
      'specs/base.canon': `canon 0.8

area base

entity Account bound 3 {
  acct_id: String
  var balance: Int
}

action open(cid: String) -> Account because "Open a new customer account."
{
  let a = create Account { acct_id: cid, balance: 0 }
  return a
}

action credit(acc: Account, delta: Int) -> Int because "Credit a positive amount to the account."
{
  requires delta >= 1 and delta <= 10
  acc.balance := acc.balance + delta
  return next(acc.balance)
}

example "Open and credit" because "Basic account lifecycle passes cleanly."
{
  step a = open("a1")
  step bal = credit(a, 5)
  expect bal == 5
}
`,
      'specs/ledger.canon': `canon 0.8

area ledger
  reads base
use base::Account

enum LedgerErr = already_locked

state {
  entries: Int = 0
  locked: Bool = false
}

invariant non_neg because "Entries must remain non-negative at all times."
{
  state.entries >= 0
}

action record_entry(acc: Account) -> Int ! LedgerErr because "Record ledger entry for a readable account."
{
  refuse when state.locked => already_locked
  state.entries := state.entries + 1
  return next(state.entries)
}

example "Record against seeded account" because "Cross-area read seed works with Result expectation."
{
  given acc = create Account { acct_id: "u1", balance: 10 }
  step res = record_entry(acc)
  expect res == ok(1)
}
`,
      'specs/audit.canon': `canon 0.8

area audit
  reads base, ledger

state {
  checks: Int = 0
}

action bump() -> Int because "Increment completed audit counter."
{
  state.checks := state.checks + 1
  return next(state.checks)
}

example "Audit pass" because "Single bump increments audit check counter."
{
  step c = bump()
  expect c == 1
}
`,
    };

    const passingDir = writeTempWorkspace(baseFiles);
    try {
      const seq = runCli(['check', '--json', '--jobs', '1', '--profile'], { cwd: passingDir });
      const par = runCli(['check', '--json', '--jobs', '2', '--profile'], { cwd: passingDir });
      expect(seq.status).toBe(0);
      expect(par.status).toBe(0);
      expect(par.stdout).toBe(seq.stdout);
      expect(JSON.parse(par.stdout)).toEqual(JSON.parse(seq.stdout));
      expect(par.stderr).toContain('[profile] canon check');
      expect(par.stderr).toContain('workers=');
    } finally {
      rmSync(passingDir, { recursive: true, force: true });
    }

    const failingDir = writeTempWorkspace({
      ...baseFiles,
      'specs/audit.canon': `canon 0.8

area audit
  reads base, ledger

state {
  active: Bool = false
  sealed: Bool = true
}

action bump() -> Bool because "Activate the audit flag."
{
  state.active := true
  return next(state.active)
}

action unreachable_boom() -> Unit because "Impossible precondition triggers E405."
{
  requires not state.sealed and state.active
  state.active := false
}

example "Failing expectation" because "Example expects mismatch to produce E401."
{
  step ok_flag = bump()
  expect ok_flag == false
}
`,
    });
    try {
      const seq = runCli(['check', '--json', '--jobs', '1'], { cwd: failingDir });
      const par = runCli(['check', '--json', '--jobs', '2'], { cwd: failingDir });
      expect(seq.status).toBe(1);
      expect(par.status).toBe(1);
      expect(par.stdout).toBe(seq.stdout);
      const parsed = JSON.parse(par.stdout) as Array<{ code: string; area?: string }>;
      expect(parsed.some((d) => d.code === 'E405' && d.area === 'audit')).toBe(true);
      expect(parsed.some((d) => d.code === 'E401' && d.area === 'audit')).toBe(true);
    } finally {
      rmSync(failingDir, { recursive: true, force: true });
    }
  });

  test('checkDeadActions preserves E405 & W412 while skipping BFS for example-proven actions and caching seeded imports', () => {
    const deadSpec = `canon 0.8

area dead_probe

state {
  flag: Bool = false
}

action proven_step(b: Bool) -> Bool because "Proven by example while staying finite for exhaustive BFS."
{
  return b
}

action never_enabled() -> Unit because "Always false boolean guard produces E405."
{
  requires state.flag
  state.flag := false
}

example "Runs proven action" because "Verifies proven_step is exercised cleanly."
{
  step r = proven_step(true)
  expect r == true
}
`;
    const parsedDead = parse(deadSpec, 'dead_probe.canon');
    expect(parsedDead.ast).not.toBeNull();
    const resDead = checkProgram([{ file: 'dead_probe.canon', ast: parsedDead.ast! }]);
    expect(resDead.diagnostics.some((d) => d.code === 'E405' && d.message.includes('never_enabled'))).toBe(true);

    const w412Spec = `canon 0.8

area w412_probe

state {
  count: Int = 0
}

action magic_token(n: Int) -> Int because "Impossible parity on infinite Int triggers W412."
{
  requires n * 2 == 7
  state.count := state.count + 1
  return next(state.count)
}
`;
    const parsedW412 = parse(w412Spec, 'w412_probe.canon');
    expect(parsedW412.ast).not.toBeNull();
    const resolvedW412 = resolveProgram([{ file: 'w412_probe.canon', ast: parsedW412.ast! }]);
    const w412Diags = [...resolvedW412.diagnostics];
    checkDeadActions(resolvedW412.program.areaOrder[0]!, resolvedW412.program, w412Diags);
    expect(w412Diags.some((d) => d.code === 'W412' && d.message.includes('magic_token'))).toBe(true);

    const depSpec = `canon 0.8
area up
entity Item bound 2 {
  static name: String
}
action add(n: String) -> Item because "Create an item in up area."
{
  return create Item { name: n }
}
`;
    const down1Spec = `canon 0.8
area down1
  reads up
state {
  x: Int = 0
}
`;
    const down2Spec = `canon 0.8
area down2
  reads up
state {
  y: Int = 0
}
`;
    const { program } = resolveProgram([
      { file: 'up.canon', ast: parse(depSpec, 'up.canon').ast! },
      { file: 'down1.canon', ast: parse(down1Spec, 'down1.canon').ast! },
      { file: 'down2.canon', ast: parse(down2Spec, 'down2.canon').ast! },
    ]);
    const fp = (s: RuntimeState): string => `${s.state.size}:${[...s.entities.values()].map((p) => p.live.size).join(',')}`;
    const s1 = buildSeededImportedStates(program.areaOrder[1]!, program, fp, buildActionArgTuples);
    const s2 = buildSeededImportedStates(program.areaOrder[2]!, program, fp, buildActionArgTuples);
    expect(s1?.get('up')).toBeDefined();
    expect(s2?.get('up')).toBe(s1?.get('up'));
  });

  test('incremental .canon/cache hits unchanged areas & TS targets, invalidates on edits, preserves W515 ratchet metadata, and honors --no-cache', () => {
    const dupFn = (name: string) =>
      `export function ${name}(a: number, b: number): number {\n  const x = a + b;\n  const y = x * 2;\n  const z = y - a;\n  if (z > 10) {\n    return z + b;\n  }\n  return x + y;\n}\n`;

    const wsDir = writeTempWorkspace({
      'canon.toml': `[project]
spec_version = "0.8"
specs_dir = "specs"
target = "typescript"

[targets.typescript]
tsconfig = "tsconfig.json"

[hygiene]
min_clone_nodes = 20
`,
      'package.json': '{"name":"cache-probe","type":"module"}\n',
      'tsconfig.json': '{"compilerOptions":{"strict":true,"target":"ES2022","module":"ESNext"}}\n',
      'src/helper.ts': `${dupFn('calcAlpha')}\n${dupFn('calcBeta')}\n`,
      'specs/up.canon': `canon 0.8

area up
  owns code "src/"

state {
  v: Int = 0
}

action inc() -> Int because "Advance up state."
{
  state.v := state.v + 1
  return next(state.v)
}

example "up inc" because "Increment increases v to 1."
{
  step r = inc()
  expect r == 1
}
`,
      'specs/leaf.canon': `canon 0.8

area leaf
  reads up

state {
  k: Int = 0
}

action tick() -> Int because "Advance leaf state."
{
  state.k := state.k + 1
  return next(state.k)
}

example "leaf tick" because "Tick increases k to 1."
{
  step r = tick()
  expect r == 1
}
`,
    });

    try {
      // Cold run populates .canon/cache/check-v1.json and detects W515 clone in src/helper.ts.
      const cold = runCli(['check', '--json', '--profile'], { cwd: wsDir });
      expect(cold.status).toBe(0);
      expect(cold.stderr).toContain('cache=(area:0/2,target:0/2)');
      const coldDiags = JSON.parse(cold.stdout) as Array<{ code: string }>;
      expect(coldDiags.some((d) => d.code === 'W515')).toBe(true);

      // Update ratchet baseline, then verify warm cached run preserves W515 clone member keys for --ratchet!
      const ratchetInit = runCli(['check', '--ratchet-update'], { cwd: wsDir });
      expect(ratchetInit.status).toBe(0);

      const warm = runCli(['check', '--json', '--profile', '--ratchet'], { cwd: wsDir });
      expect(warm.status).toBe(0);
      expect(warm.stderr).toContain('cache=(area:2/2,target:2/2)');
      const warmDiags = JSON.parse(warm.stdout) as Array<{ code: string; severity: string }>;
      expect(warmDiags.some((d) => d.code === 'W515' && d.severity === 'warning')).toBe(true);

      // Editing a pure example in specs/leaf.canon invalidates ONLY leaf (up + both TS target steps stay cached).
      writeFileSync(
        join(wsDir, 'specs/leaf.canon'),
        `canon 0.8

area leaf
  reads up

state {
  k: Int = 0
}

action tick() -> Int because "Advance leaf state."
{
  state.k := state.k + 1
  return next(state.k)
}

example "leaf tick two" because "Two ticks reach 2."
{
  step a = tick()
  step b = tick()
  expect a == 1 and b == 2
}
`,
        'utf8',
      );
      const leafEdit = runCli(['check', '--json', '--profile', '--ratchet'], { cwd: wsDir });
      expect(leafEdit.status).toBe(0);
      expect(leafEdit.stderr).toContain('cache=(area:1/2,target:2/2)');

      // Editing src/helper.ts invalidates target cache immediately and adds a regression clone under --ratchet.
      writeFileSync(join(wsDir, 'src/helper.ts'), `${dupFn('calcAlpha')}\n${dupFn('calcBeta')}\n${dupFn('calcGamma')}\n`, 'utf8');
      const tsEdit = runCli(['check', '--json', '--profile', '--ratchet'], { cwd: wsDir });
      expect(tsEdit.status).toBe(1);
      expect(tsEdit.stderr).toContain('cache=(area:2/2,target:0/2)');

      // --no-cache bypasses cache hits completely.
      const noCache = runCli(['check', '--json', '--profile', '--no-cache'], { cwd: wsDir });
      expect(noCache.status).toBe(0);
      expect(noCache.stderr).not.toContain('cache=(');
    } finally {
      rmSync(wsDir, { recursive: true, force: true });
    }
  });
});
