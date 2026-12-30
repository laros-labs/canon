import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, describe, expect, test } from 'bun:test';

const ROOT = resolve(import.meta.dirname, '..');
const BIN = join(ROOT, 'src/cli/bin.ts');
const TSC_BIN = join(ROOT, 'node_modules/typescript/bin/tsc');
const tempDirs: string[] = [];

afterAll(() => {
  for (const d of tempDirs) rmSync(d, { recursive: true, force: true });
});

function makeWs(prefix: string, files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), `canon-v088-tsapp-${prefix}-`));
  tempDirs.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(dir, rel);
    mkdirSync(join(abs, '..'), { recursive: true });
    writeFileSync(abs, content, 'utf8');
  }
  return dir;
}

const PRIVACY_SPEC = `canon 1.0

area privacy_types

lattice PrivacyTier = public < internal < confidential

rule privacy_floor_of(a: PrivacyTier, b: PrivacyTier) -> PrivacyTier
  because "Returns the higher of two privacy tiers."
  = if a >= b then a else b
`;

const METIOR_SPEC = `canon 1.0

area metior

type ClockSample = {
  tick_ms: Int,
  source_name: String,
}

rule is_clock_precision(ms: Int) -> Bool
  because "Checks non-negative tick interval."
  = ms >= 0
`;

const CORE_SPEC = `canon 1.0

area core
  reads privacy_types

use privacy_types::{ PrivacyTier, privacy_floor_of }

enum SealError = already_sealed | invalid_note

type NonEmptyNote = String where self != ""

entity Claim bound 4 {
  claim_note: String
  var tier: PrivacyTier
  var is_sealed: Bool
}

state {
  epoch: Int = 0
}

action create_claim(claim_note: NonEmptyNote, tier: PrivacyTier) -> Claim
  because "Creates a new unsealed claim."
{
  let c = create Claim {
    claim_note: claim_note,
    tier: tier,
    is_sealed: false,
  }
  return c
}

action seal_claim(c: Claim, min_tier: PrivacyTier) -> PrivacyTier ! SealError
  because "Seals a claim when its note is non-empty and upgrades tier floor."
{
  requires c.claim_note != ""
  refuse when c.is_sealed => already_sealed
  let eff = privacy_floor_of(c.tier, min_tier)
  c.is_sealed := true
  c.tier := eff
  return eff
}

action delete_claim(c: Claim) -> Bool
  because "Destroys an unsealed claim row."
{
  requires not c.is_sealed
  destroy c
  return true
}

action bump_epoch() -> Int
  because "Mutates area state counter (not row-level)."
{
  state.epoch := state.epoch + 1
  return next(state.epoch)
}

action reset_all_unsealed() -> Int
  because "Scans instances(Claim) table-wide (not row-level)."
{
  for each x: Claim {
    x.is_sealed := false
  }
  return size(instances(Claim))
}
`;

const SERVER_SPEC = `canon 1.0

area server
  imports only privacy_types, metior, core
  reads core

use privacy_types::{ PrivacyTier, privacy_floor_of }
use metior::{ ClockSample, is_clock_precision }
use core::{ Claim }

rule door_outcome_for_tier(req_tier: PrivacyTier, sample: ClockSample) -> Bool
  because "Permits egress only when clock sample is valid and floor stays internal or below."
  = is_clock_precision(sample.tick_ms) and privacy_floor_of(req_tier, internal) <= internal

action inspect_claim(c: Claim) -> Bool
  because "Checks whether an imported Claim row is already sealed."
{
  return c.is_sealed
}
`;

describe('0.8.8 Modular ts-app codegen, routing, row transitions, and hygiene', () => {
  test('monorepo multi-root routing, split files, camelCase rules, row transitions, tsc --strict --erasableSyntaxOnly, --check, and hygiene', async () => {
    const ws = makeWs('monorepo', {
      'canon.toml': `[project]
spec_version = "1.0"
specs_dir = "specs"
gen_dir = "tests/.canon-gen"
target = "typescript"

[codec]
field_case = "camel"
int = "number"

[codegen.ts]
features = ["app"]
out_dir = "src/core/gen"
runtime = "shared"
split = ["types", "rules", "transitions", "machine"]
function_case = "camel"

[codegen.ts.areas]
metior = "packages/metior/src/gen"
server = "shells/server/src/gen"

[hygiene]
max_code_lines = 5
[hygiene.clones]
min_nodes = 5
`,
      'specs/privacy_types.canon': PRIVACY_SPEC,
      'specs/metior.canon': METIOR_SPEC,
      'specs/core.canon': CORE_SPEC,
      'specs/server.canon': SERVER_SPEC,
    });
    if (existsSync(join(ROOT, 'node_modules'))) symlinkSync(join(ROOT, 'node_modules'), join(ws, 'node_modules'), 'dir');

    // 1. Zero-flag `canon codegen --target ts-app`
    const cg = spawnSync('bun', [BIN, 'codegen', '--target', 'ts', '--features', 'app'], { cwd: ws, encoding: 'utf8' });
    expect({ status: cg.status, stderr: cg.stderr, out: cg.stdout }).toEqual({ status: 0, stderr: '', out: cg.stdout });
    expect(existsSync(join(ws, 'tests/.canon-gen'))).toBe(false);

    // 2. Per-root _runtime.canon.ts (package isolation)
    expect(existsSync(join(ws, 'src/core/gen/_runtime.canon.ts'))).toBe(true);
    expect(existsSync(join(ws, 'packages/metior/src/gen/_runtime.canon.ts'))).toBe(true);
    expect(existsSync(join(ws, 'shells/server/src/gen/_runtime.canon.ts'))).toBe(true);

    // 3. Split layout & stateless leaf omission
    expect(existsSync(join(ws, 'src/core/gen/privacy_types.types.canon.ts'))).toBe(true);
    expect(existsSync(join(ws, 'src/core/gen/privacy_types.rules.canon.ts'))).toBe(true);
    expect(existsSync(join(ws, 'src/core/gen/privacy_types.transitions.canon.ts'))).toBe(false);
    expect(existsSync(join(ws, 'src/core/gen/privacy_types.machine.canon.ts'))).toBe(false);

    const privacyTypesTs = readFileSync(join(ws, 'src/core/gen/privacy_types.types.canon.ts'), 'utf8');
    expect(privacyTypesTs).not.toContain('ActionInput');
    expect(privacyTypesTs).not.toContain('QueryInput');
    expect(privacyTypesTs).not.toContain('Handlers');
    expect(privacyTypesTs).not.toContain('dispatch');
    expect(privacyTypesTs).not.toContain('createInitial');

    // 4. Cross-area imports (no duplicated PrivacyTier / Metric in server)
    const serverTypesTs = readFileSync(join(ws, 'shells/server/src/gen/server.types.canon.ts'), 'utf8');
    const serverRulesTs = readFileSync(join(ws, 'shells/server/src/gen/server.rules.canon.ts'), 'utf8');
    const serverTransTs = readFileSync(join(ws, 'shells/server/src/gen/server.transitions.canon.ts'), 'utf8');
    expect(serverTypesTs).not.toContain('export type PrivacyTier');
    expect(serverRulesTs).toContain('../../../../src/core/gen/privacy_types.types.canon.ts');
    expect(serverRulesTs).toContain('../../../../src/core/gen/privacy_types.rules.canon.ts');
    expect(serverRulesTs).toContain('../../../../packages/metior/src/gen/metior.rules.canon.ts');
    expect(serverRulesTs).toContain('export function doorOutcomeForTier(');
    expect(serverTransTs).toContain('export function transitionInspectClaim(');

    // 5. Strict TypeScript compilation with --strict --erasableSyntaxOnly --noUnusedLocals
    writeFileSync(
      join(ws, 'tsconfig.json'),
      JSON.stringify({
        compilerOptions: {
          strict: true,
          allowImportingTsExtensions: true,
          verbatimModuleSyntax: true,
          erasableSyntaxOnly: true,
          noUnusedLocals: true,
          noUnusedParameters: true,
          target: 'ES2022',
          module: 'ESNext',
          moduleResolution: 'bundler',
          noEmit: true,
          skipLibCheck: true,
        },
        include: ['src/**/*.ts', 'packages/**/*.ts', 'shells/**/*.ts'],
      }),
      'utf8',
    );
    const chk = spawnSync(process.execPath, ['check', '-p', join(ws, 'tsconfig.json')], { cwd: ws, encoding: 'utf8' });
    expect({ status: chk.status, msg: chk.status === 0 ? '' : `${chk.stdout}\n${chk.stderr}` }).toEqual({ status: 0, msg: '' });

    // 6. Execute camelCase pure rules & pure row-level DB transitions
    const privacyRules = await import(join(ws, 'src/core/gen/privacy_types.rules.canon.ts'));
    expect(privacyRules.privacyFloorOf('public', 'confidential')).toBe('confidential');

    const metiorRules = await import(join(ws, 'packages/metior/src/gen/metior.rules.canon.ts'));
    expect(metiorRules.isClockPrecision(10)).toBe(true);
    expect(metiorRules.isClockPrecision(-1)).toBe(false);

    const serverRules = await import(join(ws, 'shells/server/src/gen/server.rules.canon.ts'));
    expect(serverRules.doorOutcomeForTier('public', { tickMs: 5, sourceName: 'ntp' })).toBe(true);
    expect(serverRules.doorOutcomeForTier('confidential', { tickMs: 5, sourceName: 'ntp' })).toBe(false);

    const coreTransTs = readFileSync(join(ws, 'src/core/gen/core.transitions.canon.ts'), 'utf8');
    expect(coreTransTs).toContain('export function transitionCreateClaim(');
    expect(coreTransTs).toContain('export function transitionSealClaim(');
    expect(coreTransTs).toContain('export function transitionDeleteClaim(');
    expect(coreTransTs).not.toContain('BumpEpoch');
    expect(coreTransTs).not.toContain('ResetAllUnsealed');

    const coreTrans = await import(join(ws, 'src/core/gen/core.transitions.canon.ts'));
    const createdRes = coreTrans.transitionCreateClaim({ claimNote: 'hello', tier: 'public' });
    expect(createdRes).toEqual({
      ok: true,
      patches: {},
      created: { c: { claimNote: 'hello', tier: 'public', isSealed: false } },
      result: 'Claim#1000',
    });

    const sealedOk = coreTrans.transitionSealClaim({
      c: { id: 'claim-1', claimNote: 'signed', tier: 'public', isSealed: false },
      minTier: 'confidential',
    });
    expect(sealedOk).toEqual({ ok: true, patches: { c: { tier: 'confidential', isSealed: true } }, result: 'confidential' });

    const sealedPreFail = coreTrans.transitionSealClaim({ c: { claimNote: '', tier: 'public', isSealed: false }, minTier: 'internal' });
    expect(sealedPreFail).toEqual({ ok: false, reason: 'precondition' });

    const sealedRefused = coreTrans.transitionSealClaim({ c: { claimNote: 'ok', tier: 'public', isSealed: true }, minTier: 'internal' });
    expect(sealedRefused).toEqual({ ok: false, reason: 'refused', error: 'already_sealed' });

    const destroyed = coreTrans.transitionDeleteClaim({ c: { id: 'row-42', claimNote: 'temp', tier: 'public', isSealed: false } });
    expect(destroyed).toEqual({ ok: true, patches: {}, destroyed: ['row-42'], result: true });

    const serverTrans = await import(join(ws, 'shells/server/src/gen/server.transitions.canon.ts'));
    expect(serverTrans.transitionInspectClaim({ c: { claimNote: 'x', tier: 'internal', isSealed: true } })).toEqual({
      ok: true,
      patches: {},
      result: true,
    });

    // 7. `canon codegen --target ts-app --check` (fresh -> 0, stale -> 1, missing -> 1)
    const chkFresh = spawnSync('bun', [BIN, 'codegen', '--target', 'ts', '--features', 'app', '--check'], { cwd: ws, encoding: 'utf8' });
    expect({ status: chkFresh.status, err: chkFresh.stderr }).toEqual({ status: 0, err: '' });

    const rulesPath = join(ws, 'src/core/gen/privacy_types.rules.canon.ts');
    const origRules = readFileSync(rulesPath, 'utf8');
    writeFileSync(rulesPath, `${origRules}\n// hand edit\n`, 'utf8');
    const chkStale = spawnSync('bun', [BIN, 'codegen', '--target', 'ts', '--features', 'app', '--check'], { cwd: ws, encoding: 'utf8' });
    expect(chkStale.status).toBe(1);
    expect(chkStale.stderr).toContain('stale:');

    unlinkSync(rulesPath);
    const chkMiss = spawnSync('bun', [BIN, 'codegen', '--target', 'ts', '--features', 'app', '--check'], { cwd: ws, encoding: 'utf8' });
    expect(chkMiss.status).toBe(1);
    expect(chkMiss.stderr).toContain('missing:');
    writeFileSync(rulesPath, origRules, 'utf8');

    // 8. `canon check` auto-ignores `*.canon.ts` & `[codegen.ts]` dirs for W514/W515 while still flagging real `src/` files
    const checkClean = spawnSync('bun', [BIN, 'check', '--json', '--no-cache'], { cwd: ws, encoding: 'utf8' });
    expect(checkClean.status).toBe(0);
    const cleanJson = JSON.parse(checkClean.stdout) as readonly { code: string; file: string }[];
    expect(cleanJson.filter(d => d.code === 'W514' || d.code === 'W515')).toEqual([]);

    writeFileSync(
      join(ws, 'src/manual.ts'),
      'export function a(x: number): number {\n  const y = x + 1;\n  const z = y * 2;\n  return z + 3;\n}\nexport function b(x: number): number {\n  const y = x + 1;\n  const z = y * 2;\n  return z + 3;\n}\n',
      'utf8',
    );
    const checkManual = spawnSync('bun', [BIN, 'check', '--json', '--no-cache'], { cwd: ws, encoding: 'utf8' });
    const manualJson = JSON.parse(checkManual.stdout) as readonly { code: string; file: string }[];
    expect(manualJson.some(d => d.code === 'W514' && d.file.endsWith('src/manual.ts'))).toBe(true);
    expect(manualJson.some(d => d.code === 'W515' && d.file.endsWith('src/manual.ts'))).toBe(true);
  });

  test('supports [codegen.ts.imports] alias prefixes and subset split = ["types", "rules"]', () => {
    const ws = makeWs('aliases-and-split', {
      'canon.toml': `[project]
spec_version = "1.0"
specs_dir = "specs"
target = "typescript"

[codegen.ts]
features = ["app"]
out_dir = "src/core/gen"
runtime = "shared"
split = ["types", "rules"]
function_case = "camel"

[codegen.ts.areas]
server = "shells/server/src/gen"

[codegen.ts.imports]
privacy_types = "@laros/core/gen"
`,
      'specs/privacy_types.canon': PRIVACY_SPEC,
      'specs/metior.canon': METIOR_SPEC,
      'specs/core.canon': CORE_SPEC,
      'specs/server.canon': SERVER_SPEC,
    });

    const cg = spawnSync('bun', [BIN, 'codegen', '--target', 'ts', '--features', 'app'], { cwd: ws, encoding: 'utf8' });
    expect({ status: cg.status, err: cg.stderr }).toEqual({ status: 0, err: '' });
    expect(existsSync(join(ws, 'shells/server/src/gen/server.machine.canon.ts'))).toBe(false);
    expect(existsSync(join(ws, 'shells/server/src/gen/server.transitions.canon.ts'))).toBe(false);
    const coreTypes = readFileSync(join(ws, 'src/core/gen/core.types.canon.ts'), 'utf8');
    expect(coreTypes).toContain('"./privacy_types.types.canon.ts"');
    expect(coreTypes).not.toContain('"@laros/core/gen/');
    const srvRules = readFileSync(join(ws, 'shells/server/src/gen/server.rules.canon.ts'), 'utf8');
    expect(srvRules).toContain('"@laros/core/gen/privacy_types.types.canon.ts"');
    expect(srvRules).toContain('"@laros/core/gen/privacy_types.rules.canon.ts"');
    expect(srvRules).toContain('"../../../../src/core/gen/metior.rules.canon.ts"');
  });

  test('covers checkRefinement in machine, split types+transitions, missing out_dir fallback, omit option, and row exclusions', async () => {
    const ws = makeWs('spot-fixes', {
      'canon.toml': `[project]
spec_version = "1.0"
specs_dir = "specs"
gen_dir = "tests/.canon-gen"
target = "typescript"

[codec]
field_case = "camel"
option = "omit"

[codegen.ts]
features = ["app"]
split = ["types", "machine", "transitions"]
function_case = "camel"
`,
      'specs/row_edge.canon': `canon 1.0

area row_edge

type NonNeg = Int where self >= 0

entity Node bound 4 {
  var count: Int
  var note: Option<String>
  nxt: Option<Node>
}

rule bump_count(x: Int) -> Int because "Adds one." = x + 1

action create_node(c: NonNeg) -> Node because "Allocates node."
{
  let n = create Node { count: c, note: none, nxt: none }
  return n
}

action bump_node(n: Node, delta: NonNeg) -> Int because "Bumps node count using pure rule."
{
  let next_c = bump_count(n.count) + delta
  n.count := next_c
  return next_c
}

action bad_created_mut(c: NonNeg) -> Node because "Mutates newly created entity (excluded from transitions)."
{
  let n = create Node { count: c, note: none, nxt: none }
  n.note := some("hi")
  return n
}

action bad_live_hop(n: Node) -> Bool because "Calls live() on foreign pointer (excluded from transitions)."
{
  requires match n.nxt {
    | some(let p) => live(p)
    | none => true
  }
  return true
}
`,
    });
    if (existsSync(join(ROOT, 'node_modules'))) symlinkSync(join(ROOT, 'node_modules'), join(ws, 'node_modules'), 'dir');

    const cg = spawnSync('bun', [BIN, 'codegen', '--target', 'ts', '--features', 'app'], { cwd: ws, encoding: 'utf8' });
    expect({ status: cg.status, err: cg.stderr }).toEqual({ status: 0, err: '' });
    // Missing out_dir falls back to project.gen_dir (not workspace root)
    expect(existsSync(join(ws, '_runtime.canon.ts'))).toBe(false);
    expect(existsSync(join(ws, 'tests/.canon-gen/_runtime.canon.ts'))).toBe(true);
    expect(existsSync(join(ws, 'tests/.canon-gen/row_edge.rules.canon.ts'))).toBe(false);
    expect(existsSync(join(ws, 'tests/.canon-gen/row_edge.machine.canon.ts'))).toBe(true);
    expect(readFileSync(join(ws, 'tests/.canon-gen/row_edge.machine.canon.ts'), 'utf8')).toContain('checkRefinement');
    expect(existsSync(join(ws, 'tests/.canon-gen/row_edge.transitions.canon.ts'))).toBe(true);

    const trTs = readFileSync(join(ws, 'tests/.canon-gen/row_edge.transitions.canon.ts'), 'utf8');
    expect(trTs).toContain('export function transitionBumpNode(');
    expect(trTs).not.toContain('BadCreatedMut');
    expect(trTs).not.toContain('BadLiveHop');

    writeFileSync(
      join(ws, 'tsconfig.json'),
      JSON.stringify({
        compilerOptions: {
          strict: true,
          declaration: true,
          noUncheckedIndexedAccess: true,
          allowImportingTsExtensions: true,
          verbatimModuleSyntax: true,
          erasableSyntaxOnly: true,
          noUnusedLocals: true,
          noUnusedParameters: true,
          target: 'ES2022',
          module: 'ESNext',
          moduleResolution: 'bundler',
          noEmit: true,
          skipLibCheck: true,
        },
        include: ['tests/.canon-gen/**/*.ts'],
      }),
      'utf8',
    );
    const tsc = spawnSync(process.execPath, [TSC_BIN, '--project', join(ws, 'tsconfig.json')], { cwd: ws, encoding: 'utf8' });
    expect({ status: tsc.status, out: tsc.stdout, err: tsc.stderr }).toEqual({ status: 0, out: '', err: '' });

    const trMod = await import(join(ws, 'tests/.canon-gen/row_edge.transitions.canon.ts'));
    const mk = trMod.transitionCreateNode({ c: 2 });
    expect(mk.ok).toBe(true);
    expect(Object.prototype.hasOwnProperty.call(mk.created.n, 'note')).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(mk.created.n, 'nxt')).toBe(false);

    const bumped = trMod.transitionBumpNode({ n: { count: 2 }, delta: 1 });
    expect(bumped).toEqual({ ok: true, patches: { n: { count: 4 } }, result: 4 });
  });

  test('emits cross-area enum subset types locally in referencing area types.canon.ts with zero TS2304', async () => {
    const ws = makeWs('cross-subset', {
      'canon.toml': `[project]
spec_version = "1.0"
specs_dir = "specs"
target = "typescript"

[codegen.ts]
features = ["app"]
out_dir = "src/core/gen"
runtime = "shared"
split = ["types", "rules", "transitions", "machine"]
function_case = "camel"
`,
      'specs/claim_types.canon': `canon 1.0

area claim_types

enum Standing = active | replaced | ended | refuted | unsupported | lapsed | lost
`,
      'specs/recall.canon': `canon 1.0

area recall
  imports only claim_types

use claim_types::{ Standing }

type ElidableStanding = Standing in { replaced, ended, refuted, unsupported, lapsed }
type RetiredProvenanceStanding = Standing in { replaced, lost, ended }

entity RecallItem bound 4 {
  standing: Standing
  var flagged: Bool
}

rule is_elidable(s: ElidableStanding) -> Bool
  because "Checks elidable subset."
  = s == replaced or s == ended

action mk_item(st: Standing) -> RecallItem
  because "Creates recall item."
{
  let it = create RecallItem { standing: st, flagged: false }
  return it
}

action check_item(it: RecallItem, r: RetiredProvenanceStanding) -> Bool
  because "Uses subset type across rule and action."
{
  it.flagged := r == lost
  return r == ended
}
`,
    });
    if (existsSync(join(ROOT, 'node_modules'))) symlinkSync(join(ROOT, 'node_modules'), join(ws, 'node_modules'), 'dir');

    const cg = spawnSync('bun', [BIN, 'codegen', '--target', 'ts', '--features', 'app'], { cwd: ws, encoding: 'utf8' });
    expect({ status: cg.status, err: cg.stderr }).toEqual({ status: 0, err: '' });

    writeFileSync(
      join(ws, 'tsconfig.json'),
      JSON.stringify({
        compilerOptions: {
          strict: true,
          allowImportingTsExtensions: true,
          verbatimModuleSyntax: true,
          erasableSyntaxOnly: true,
          noUnusedLocals: true,
          noUnusedParameters: true,
          target: 'ES2022',
          module: 'ESNext',
          moduleResolution: 'bundler',
          noEmit: true,
          skipLibCheck: true,
        },
        include: ['src/core/gen/**/*.ts'],
      }),
      'utf8',
    );
    const chk = spawnSync(process.execPath, ['check', '-p', join(ws, 'tsconfig.json')], { cwd: ws, encoding: 'utf8' });
    expect({ status: chk.status, msg: chk.status === 0 ? '' : `${chk.stdout}\n${chk.stderr}` }).toEqual({ status: 0, msg: '' });

    const recallTypes = await import(join(ws, 'src/core/gen/recall.types.canon.ts'));
    expect(recallTypes.decodeElidableStanding('replaced')).toEqual({ ok: true, value: 'replaced' });
    expect(recallTypes.decodeElidableStanding('active').ok).toBe(false);
    expect(recallTypes.decodeRetiredProvenanceStanding('lost')).toEqual({ ok: true, value: 'lost' });

    const recallRules = await import(join(ws, 'src/core/gen/recall.rules.canon.ts'));
    expect(recallRules.isElidable('replaced')).toBe(true);
    expect(recallRules.isElidable('lapsed')).toBe(false);
  });

  test('supports file_suffix, runtime_roots, and canon.lock.json tamper/forge protection', () => {
    const ws = makeWs('colocated-lock', {
      'canon.toml': `[project]
spec_version = "1.0"
specs_dir = "specs"
gen_dir = "tests/.canon-gen"
target = "typescript"

[hygiene]
max_code_lines = 5

[hygiene.clones]
min_nodes = 10
[codegen.ts]
features = ["app"]
file_suffix = ".canon.ts"
function_case = "camel"
split = ["types", "rules"]
runtime_roots = ["src/core", "packages/metior/src", "shells/server/app"]

[codegen.ts.areas]
recall = "src/core/recall"
filing = "src/core/filing"
egress = "src/core/security/egress"
metior = "packages/metior/src"
door = "shells/server/app/door"

[codegen.ts.imports]
recall = "laros/core/recall"
`,
      'specs/recall.canon': `canon 1.0
area recall
enum Standing = active | replaced | ended
type RefScore = Int where self >= 0
rule is_elidable(s: Standing) -> Bool because "True for replaced or ended." = s == replaced or s == ended
`,
      'specs/filing.canon': `canon 1.0
area filing
  reads recall
record FilingReq { standing: recall::Standing, score: recall::RefScore }
rule can_file(req: FilingReq) -> Bool because "Allows score >= 1 and not elidable." = req.score >= 1 and not recall::is_elidable(req.standing)
`,
      'specs/egress.canon': `canon 1.0
area egress
  reads recall
record EgressReq { standing: recall::Standing }
rule can_egress(req: EgressReq) -> Bool because "Allows active only." = not recall::is_elidable(req.standing)
`,
      'specs/metior.canon': `canon 1.0
area metior
type ClockMs = Int where self >= 0
rule clock_ok(t: ClockMs) -> Bool because "Non-negative clock." = t >= 0
`,
      'specs/door.canon': `canon 1.0
area door
  reads recall
record DoorReq { standing: recall::Standing }
rule open_door(req: DoorReq) -> Bool because "Door rejects active when elidable." = recall::is_elidable(req.standing)
`,
    });
    if (existsSync(join(ROOT, 'node_modules'))) symlinkSync(join(ROOT, 'node_modules'), join(ws, 'node_modules'), 'dir');

    const cg = spawnSync('bun', [BIN, 'codegen', '--target', 'ts', '--features', 'app'], { cwd: ws, encoding: 'utf8' });
    expect({ status: cg.status, err: cg.stderr }).toEqual({ status: 0, err: '' });

    // 1. One shared _runtime.canon.ts per runtime root, none inside slice subfolders
    expect(existsSync(join(ws, 'src/core/_runtime.canon.ts'))).toBe(true);
    expect(existsSync(join(ws, 'packages/metior/src/_runtime.canon.ts'))).toBe(true);
    expect(existsSync(join(ws, 'shells/server/app/_runtime.canon.ts'))).toBe(true);
    for (const sub of ['src/core/filing', 'src/core/recall', 'src/core/security/egress', 'shells/server/app/door']) {
      expect(existsSync(join(ws, sub, '_runtime.canon.ts'))).toBe(false);
    }

    // 2. Relative imports inside shared runtime_roots vs alias across separate roots
    const filingTypes = readFileSync(join(ws, 'src/core/filing/filing.types.canon.ts'), 'utf8');
    const filingRules = readFileSync(join(ws, 'src/core/filing/filing.rules.canon.ts'), 'utf8');
    const egressTypes = readFileSync(join(ws, 'src/core/security/egress/egress.types.canon.ts'), 'utf8');
    const egressRules = readFileSync(join(ws, 'src/core/security/egress/egress.rules.canon.ts'), 'utf8');
    const doorTypes = readFileSync(join(ws, 'shells/server/app/door/door.types.canon.ts'), 'utf8');
    const doorRules = readFileSync(join(ws, 'shells/server/app/door/door.rules.canon.ts'), 'utf8');

    expect(filingTypes).toContain('from "../_runtime.canon.ts"');
    expect(filingTypes).toContain('from "../recall/recall.types.canon.ts"');
    expect(filingRules).toContain('from "../recall/recall.rules.canon.ts"');
    expect(filingRules).not.toContain('laros/core/recall');
    expect(egressTypes).toContain('from "../../_runtime.canon.ts"');
    expect(egressTypes).toContain('from "../../recall/recall.types.canon.ts"');
    expect(egressRules).toContain('from "../../recall/recall.rules.canon.ts"');
    expect(doorTypes).toContain('from "../_runtime.canon.ts"');
    expect(doorTypes).toContain('from "laros/core/recall/recall.types.canon.ts"');
    expect(doorRules).toContain('from "laros/core/recall/recall.rules.canon.ts"');

    // 3. Strict tsc compilation across all roots
    writeFileSync(
      join(ws, 'tsconfig.json'),
      JSON.stringify({
        compilerOptions: {
          strict: true,
          allowImportingTsExtensions: true,
          verbatimModuleSyntax: true,
          erasableSyntaxOnly: true,
          noUnusedLocals: true,
          noUnusedParameters: true,
          target: 'ES2022',
          module: 'ESNext',
          moduleResolution: 'bundler',
          paths: { 'laros/core/recall/*': ['./src/core/recall/*'] },
          noEmit: true,
          skipLibCheck: true,
        },
        include: ['src/**/*.ts', 'packages/**/*.ts', 'shells/**/*.ts'],
      }),
      'utf8',
    );
    const chk = spawnSync(process.execPath, ['check', '-p', join(ws, 'tsconfig.json')], { cwd: ws, encoding: 'utf8' });
    expect({ status: chk.status, msg: chk.status === 0 ? '' : `${chk.stdout}\n${chk.stderr}` }).toEqual({ status: 0, msg: '' });

    // 4. Root canon.lock.json written and --check passes
    expect(existsSync(join(ws, 'canon.lock.json'))).toBe(true);
    const chkLockOk = spawnSync('bun', [BIN, 'codegen', '--target', 'ts', '--features', 'app', '--check'], { cwd: ws, encoding: 'utf8' });
    expect(chkLockOk.status).toBe(0);

    // 5. Anti-bypass: genuine locked files exempt, forged .canon.ts and co-located .ts flagged W514
    const longFn =
      'export function bigFn(x: number): number {\n  const a = x + 1;\n  const b = a + 2;\n  const c = b + 3;\n  const d = c + 4;\n  return d + 5;\n}\n';
    writeFileSync(join(ws, 'src/core/filing/rogue.canon.ts'), longFn, 'utf8');
    writeFileSync(join(ws, 'src/core/filing/service.ts'), longFn, 'utf8');
    const chkRogue = spawnSync('bun', [BIN, 'check', '--no-cache', '--json'], { cwd: ws, encoding: 'utf8' });
    expect(chkRogue.status).toBe(0);
    const rogueJson = JSON.parse(chkRogue.stdout) as readonly { code: string; file: string }[];
    const w514Files = rogueJson.filter(d => d.code === 'W514').map(d => d.file);
    expect(w514Files).toContain('src/core/filing/rogue.canon.ts');
    expect(w514Files).toContain('src/core/filing/service.ts');
    expect(w514Files).not.toContain('src/core/_runtime.canon.ts');
    expect(w514Files).not.toContain('src/core/filing/filing.rules.canon.ts');

    // 6. Modifying a locked generated file fails both --check and W514 exemption
    writeFileSync(join(ws, 'src/core/filing/rogue.canon.ts'), 'export const x = 1;\n', 'utf8');
    writeFileSync(join(ws, 'src/core/filing/service.ts'), 'export const y = 1;\n', 'utf8');
    const origFilingRules = readFileSync(join(ws, 'src/core/filing/filing.rules.canon.ts'), 'utf8');
    writeFileSync(join(ws, 'src/core/filing/filing.rules.canon.ts'), `${origFilingRules}\n${longFn}`, 'utf8');
    expect(spawnSync('bun', [BIN, 'codegen', '--target', 'ts', '--features', 'app', '--check'], { cwd: ws, encoding: 'utf8' }).status).toBe(
      1,
    );
    const chkTamper = spawnSync('bun', [BIN, 'check', '--no-cache', '--json'], { cwd: ws, encoding: 'utf8' });
    const tamperJson = JSON.parse(chkTamper.stdout) as readonly { code: string; file: string }[];
    expect(tamperJson.filter(d => d.code === 'W514').map(d => d.file)).toContain('src/core/filing/filing.rules.canon.ts');

    // 7. Pre-tool hook blocks agent edits to canon.lock.json
    const hookRes = spawnSync('bun', [BIN, 'hook', 'pre-tool', '--format', 'claude'], {
      cwd: ws,
      input: JSON.stringify({ tool_name: 'Write', tool_input: { file_path: 'canon.lock.json', content: '{}' } }),
      encoding: 'utf8',
    });
    expect(hookRes.status).not.toBe(0);

    // 8. Partial `canon codegen specs/metior.canon` preserves other areas in canon.lock.json & passes partial --check
    const beforeLock = JSON.parse(readFileSync(join(ws, 'canon.lock.json'), 'utf8')) as { targets: { ts: Record<string, string> } };
    const partialGen = spawnSync('bun', [BIN, 'codegen', '--target', 'ts', '--features', 'app', 'specs/metior.canon'], {
      cwd: ws,
      encoding: 'utf8',
    });
    expect({ status: partialGen.status, err: partialGen.stderr }).toEqual({ status: 0, err: '' });
    const afterLock = JSON.parse(readFileSync(join(ws, 'canon.lock.json'), 'utf8')) as { targets: { ts: Record<string, string> } };
    expect(afterLock.targets.ts['src/core/filing/filing.rules.canon.ts']).toBe(
      beforeLock.targets.ts['src/core/filing/filing.rules.canon.ts'],
    );
    const partialChk = spawnSync('bun', [BIN, 'codegen', '--target', 'ts', '--features', 'app', '--check', 'specs/metior.canon'], {
      cwd: ws,
      encoding: 'utf8',
    });
    expect({ status: partialChk.status, err: partialChk.stderr }).toEqual({ status: 0, err: '' });

    // 9. Explicit --out-dir overrides [codegen.ts] routing without double-nesting out_dir
    const explicitOut = spawnSync('bun', [BIN, 'codegen', '--target', 'ts', '--features', 'app', '--out-dir', 'custom-out'], {
      cwd: ws,
      encoding: 'utf8',
    });
    expect({ status: explicitOut.status, err: explicitOut.stderr }).toEqual({ status: 0, err: '' });
    expect(existsSync(join(ws, 'custom-out/_runtime.canon.ts'))).toBe(true);
    expect(existsSync(join(ws, 'custom-out/metior.rules.canon.ts'))).toBe(true);
    expect(existsSync(join(ws, 'custom-out/packages'))).toBe(false);

    // 10. Moving ts-app outputs back inside project.gen_dir flags stale lockfile on --check and prunes on codegen
    writeFileSync(
      join(ws, 'canon.toml'),
      `[project]
spec_version = "1.0"
specs_dir = "specs"
gen_dir = "tests/.canon-gen"
target = "typescript"

[codegen.ts]
features = ["app"]
out_dir = "tests/.canon-gen/app"
file_suffix = ".canon.ts"
`,
      'utf8',
    );
    const cgPruned = spawnSync('bun', [BIN, 'codegen', '--target', 'ts', '--features', 'app'], { cwd: ws, encoding: 'utf8' });
    expect({ status: cgPruned.status, err: cgPruned.stderr }).toEqual({ status: 0, err: '' });
    const prunedLock = JSON.parse(readFileSync(join(ws, 'canon.lock.json'), 'utf8')) as { targets: Record<string, unknown> };
    expect(prunedLock.targets['ts-app']).toBeUndefined();
    expect(spawnSync('bun', [BIN, 'codegen', '--target', 'ts', '--features', 'app', '--check'], { cwd: ws, encoding: 'utf8' }).status).toBe(
      0,
    );
    // Re-introducing a stale lock entry causes --check to exit 1 when outputs moved inside project.gen_dir
    writeFileSync(join(ws, 'canon.lock.json'), JSON.stringify({ version: 1, targets: { ts: { 'stale.ts': 'abc' } } }), 'utf8');
    expect(spawnSync('bun', [BIN, 'codegen', '--target', 'ts', '--features', 'app', '--check'], { cwd: ws, encoding: 'utf8' }).status).toBe(
      1,
    );
  });

  test('avoids camelCase helper name collisions with _runtime and inlines where rules in split=["types"]', () => {
    const ws = makeWs('camel-collision-and-where-types', {
      'canon.toml': `[project]
spec_version = "1.0"
specs_dir = "specs"
target = "typescript"

[codegen.ts]
features = ["app"]
out_dir = "src/gen"
split = ["types"]
function_case = "camel"
`,
      'specs/safe_ref.canon': `canon 1.0
area safe_ref
rule is_pos(x: Int) -> Bool because "Positive integer." = x > 0
rule constant_flag(unused_arg: Int) -> Bool because "Ignores arg cleanly under noUnusedParameters." = true
type PosInt = Int where is_pos(self)
rule min_val(a: Int, b: Int) -> Int because "Collides with _runtime minVal in camelCase." = if a <= b then a else b
rule check_refinement(ok_flag: Bool, msg: String) -> Bool because "Collides with _runtime checkRefinement." = ok_flag and msg != ""
action keep(p: PosInt) -> PosInt because "Uses refined PosInt." { return p }
`,
    });
    if (existsSync(join(ROOT, 'node_modules'))) symlinkSync(join(ROOT, 'node_modules'), join(ws, 'node_modules'), 'dir');

    const cg = spawnSync('bun', [BIN, 'codegen', '--target', 'ts', '--features', 'app'], { cwd: ws, encoding: 'utf8' });
    expect({ status: cg.status, err: cg.stderr }).toEqual({ status: 0, err: '' });

    // Switch split to include rules too and verify tsc passes for both types-only and full camel rules
    writeFileSync(
      join(ws, 'tsconfig.json'),
      JSON.stringify({
        compilerOptions: {
          strict: true,
          allowImportingTsExtensions: true,
          verbatimModuleSyntax: true,
          erasableSyntaxOnly: true,
          noUnusedLocals: true,
          noUnusedParameters: true,
          target: 'ES2022',
          module: 'ESNext',
          moduleResolution: 'bundler',
          noEmit: true,
          skipLibCheck: true,
        },
        include: ['src/gen/**/*.ts'],
      }),
      'utf8',
    );
    const chkTypesOnly = spawnSync(process.execPath, ['check', '-p', join(ws, 'tsconfig.json')], { cwd: ws, encoding: 'utf8' });
    expect({ status: chkTypesOnly.status, msg: chkTypesOnly.status === 0 ? '' : `${chkTypesOnly.stdout}\n${chkTypesOnly.stderr}` }).toEqual(
      { status: 0, msg: '' },
    );

    writeFileSync(
      join(ws, 'canon.toml'),
      readFileSync(join(ws, 'canon.toml'), 'utf8').replace('split = ["types"]', 'split = ["types", "rules"]'),
      'utf8',
    );
    const cgFull = spawnSync('bun', [BIN, 'codegen', '--target', 'ts', '--features', 'app'], { cwd: ws, encoding: 'utf8' });
    expect({ status: cgFull.status, err: cgFull.stderr }).toEqual({ status: 0, err: '' });
    const chkFull = spawnSync(process.execPath, ['check', '-p', join(ws, 'tsconfig.json')], { cwd: ws, encoding: 'utf8' });
    expect({ status: chkFull.status, msg: chkFull.status === 0 ? '' : `${chkFull.stdout}\n${chkFull.stderr}` }).toEqual({
      status: 0,
      msg: '',
    });
  });

  test('supports enum_strip_prefix, enum_prefixes, bigint_types, and bigint_areas in ts-app 0.8.9-next1', async () => {
    const ws = makeWs('unprefixed-enums-and-bigint', {
      'canon.toml': `[project]
spec_version = "1.0"
specs_dir = "specs"
target = "typescript"

[codegen.ts]
features = ["app"]
out_dir = "src/gen"
file_suffix = ".canon.ts"
function_case = "camel"
split = ["types", "rules", "transitions"]
int = "number"
enum_strip_prefix = true
bigint_types = ["NanoInstant", "Timestamp", "Duration"]
bigint_areas = ["metior"]

[codegen.ts.enum_prefixes]
ErrCode = "err_"
KeepPrefixed = ""
`,
      'specs/metior.canon': `canon 1.0
area metior
record TimeSpan { lo: Int, hi: Int }
rule validate_time_interval(iv: TimeSpan) -> Bool because "lo <= hi across extreme 64/128-bit bounds." = iv.lo <= iv.hi
`,
      'specs/claim_types.canon': `canon 1.0
area claim_types
codec with {
  enum_variants: { col_a: "b" }
}
enum VaultRole = vault_owner | vault_member
enum ClaimOp = op_set | op_retract
enum ErrCode = err_forbidden | err_not_found
enum KeepPrefixed = kp_alpha | kp_beta
enum CollisionGuard = col_a | col_b
enum PlainMode = fast | safe
enum Standing = st_active | st_replaced | st_ended
  subset ElidableStanding = st_replaced | st_ended

type NanoInstant = Int where self >= 0
`,
      'specs/ledger_big.canon': `canon 1.0
area ledger_big
codec with {
  int: "bigint"
}
record Entry { amount: Int, span: Duration }
rule is_positive_entry(e: Entry) -> Bool because "Area-level bigint survives global int = number." = e.amount > 0 and ticks_of(e.span) >= 0
`,
      'specs/recall.canon': `canon 1.0
area recall
  reads claim_types
use claim_types::{ ClaimOp, ErrCode, KeepPrefixed, PlainMode, Standing }
entity CutWindow bound 4 {
  ts: Timestamp
  ttl: Duration
  at_ns: claim_types::NanoInstant
  op: claim_types::ClaimOp
  var role: claim_types::VaultRole
  var seq: Int
}
rule is_in_cut(t: Timestamp, cutoff: Timestamp, d: Duration, ns: claim_types::NanoInstant) -> Bool because "Checks timestamp and duration equality with exact bigint." = t >= cutoff and ticks_of(d) >= 0 and ns >= 0
rule op_label(op: claim_types::ClaimOp, e: claim_types::ErrCode, kp: claim_types::KeepPrefixed, pm: claim_types::PlainMode) -> Bool because "Exercises stripped and unstripped enums." = op == op_set and e == err_forbidden and kp == kp_alpha and pm == fast
rule standing_elidable(s: claim_types::Standing in { st_replaced, st_ended }) -> Bool because "Inline subset inherits stripped wire literals." = s == st_replaced or s == st_ended
action mk_cut(ts: Timestamp, ttl: Duration, at_ns: claim_types::NanoInstant, op: claim_types::ClaimOp, role: claim_types::VaultRole, seq: Int) -> CutWindow because "Creates a cut window."
{
  let w = create CutWindow { ts: ts, ttl: ttl, at_ns: at_ns, op: op, role: role, seq: seq }
  return w
}
action promote_cut(w: CutWindow, next_role: claim_types::VaultRole, bumped_ns: claim_types::NanoInstant, next_seq: Int) -> Int because "Mixes bigint NanoInstant and number Int row transition."
{
  requires bumped_ns >= 0
  w.role := next_role
  w.seq := next_seq
  return next(w.seq)
}
`,
    });
    if (existsSync(join(ROOT, 'node_modules'))) symlinkSync(join(ROOT, 'node_modules'), join(ws, 'node_modules'), 'dir');

    const cg = spawnSync('bun', [BIN, 'codegen', '--target', 'ts', '--features', 'app'], { cwd: ws, encoding: 'utf8' });
    expect({ status: cg.status, err: cg.stderr }).toEqual({ status: 0, err: '' });

    const claimTypesTs = readFileSync(join(ws, 'src/gen/claim_types.types.canon.ts'), 'utf8');
    expect(claimTypesTs).toContain('export type VaultRole = "owner" | "member";');
    expect(claimTypesTs).toContain('export type ClaimOp = "set" | "retract";');
    expect(claimTypesTs).toContain('export type ErrCode = "forbidden" | "not_found";');
    expect(claimTypesTs).toContain('export type KeepPrefixed = "kp_alpha" | "kp_beta";');
    expect(claimTypesTs).toContain('export type CollisionGuard = "b" | "col_b";');
    expect(claimTypesTs).toContain('export type PlainMode = "fast" | "safe";');
    expect(claimTypesTs).toContain('export type ElidableStanding = "replaced" | "ended";');
    expect(claimTypesTs).toContain('export type NanoInstant = bigint;');

    const ledgerTypesTs = readFileSync(join(ws, 'src/gen/ledger_big.types.canon.ts'), 'utf8');
    expect(ledgerTypesTs).toContain('readonly amount: bigint;');
    expect(ledgerTypesTs).toContain('readonly span: bigint;');

    const recallTypesTs = readFileSync(join(ws, 'src/gen/recall.types.canon.ts'), 'utf8');
    expect(recallTypesTs).toContain('"replaced" | "ended"');
    expect(recallTypesTs).toContain('readonly ts: bigint;');
    expect(recallTypesTs).toContain('readonly ttl: bigint;');
    expect(recallTypesTs).toContain('readonly seq: number');

    writeFileSync(
      join(ws, 'tsconfig.json'),
      JSON.stringify({
        compilerOptions: {
          strict: true,
          declaration: true,
          noUncheckedIndexedAccess: true,
          allowImportingTsExtensions: true,
          verbatimModuleSyntax: true,
          erasableSyntaxOnly: true,
          noUnusedLocals: true,
          noUnusedParameters: true,
          target: 'ES2022',
          module: 'ESNext',
          moduleResolution: 'bundler',
          noEmit: true,
          skipLibCheck: true,
        },
        include: ['src/gen/**/*.ts'],
      }),
      'utf8',
    );
    const tsc = spawnSync(process.execPath, [TSC_BIN, '--project', join(ws, 'tsconfig.json')], { cwd: ws, encoding: 'utf8' });
    expect({ status: tsc.status, out: tsc.stdout, err: tsc.stderr }).toEqual({ status: 0, out: '', err: '' });

    const ctMod = await import(join(ws, 'src/gen/claim_types.types.canon.ts'));
    expect(ctMod.decodeVaultRole('owner')).toEqual({ ok: true, value: 'owner' });
    expect(ctMod.decodeVaultRole('vault_owner').ok).toBe(false);
    expect(ctMod.decodeKeepPrefixed('kp_alpha')).toEqual({ ok: true, value: 'kp_alpha' });
    expect(ctMod.decodeCollisionGuard('b')).toEqual({ ok: true, value: 'b' });
    expect(ctMod.decodeCollisionGuard('col_b')).toEqual({ ok: true, value: 'col_b' });
    expect(ctMod.decodeNanoInstant(1_700_000_000_000_000_000n)).toEqual({ ok: true, value: 1_700_000_000_000_000_000n });

    const metiorRules = await import(join(ws, 'src/gen/metior.rules.canon.ts'));
    expect(metiorRules.validateTimeInterval({ lo: -(10n ** 30n), hi: 10n ** 30n })).toBe(true);
    expect(metiorRules.validateTimeInterval({ lo: 10n ** 30n, hi: -(10n ** 30n) })).toBe(false);

    const ledgerRules = await import(join(ws, 'src/gen/ledger_big.rules.canon.ts'));
    expect(ledgerRules.isPositiveEntry({ amount: 10n ** 20n, span: 500n })).toBe(true);

    const recallRules = await import(join(ws, 'src/gen/recall.rules.canon.ts'));
    expect(recallRules.isInCut(1_700_000_000_000_000_001n, 1_700_000_000_000_000_000n, 50n, 1_700_000_000_000_000_002n)).toBe(true);
    expect(recallRules.opLabel('set', 'forbidden', 'kp_alpha', 'fast')).toBe(true);
    expect(recallRules.standingElidable('replaced')).toBe(true);

    const recallTr = await import(join(ws, 'src/gen/recall.transitions.canon.ts'));
    const promoted = recallTr.transitionPromoteCut({
      w: { ts: 1_700_000_000_000_000_000n, ttl: 100n, at_ns: 1_700_000_000_000_000_005n, op: 'set', role: 'member', seq: 1 },
      next_role: 'owner',
      bumped_ns: 1_700_000_000_000_000_010n,
      next_seq: 2,
    });
    expect(promoted).toEqual({ ok: true, patches: { w: { role: 'owner', seq: 2 } }, result: 2 });

    // Standalone (inline) mode also respects enum_strip_prefix & bigint_types and compiles strictly
    const inlineWs = makeWs('inline-unprefixed-bigint', {
      'canon.toml': `[project]
spec_version = "1.0"
specs_dir = "specs"
target = "typescript"

[codegen.ts]
features = ["app"]
out_dir = "src/gen"
runtime = "inline"
function_case = "camel"
enum_strip_prefix = true
bigint_types = ["NanoInstant", "Timestamp", "Duration"]
`,
      'specs/app.canon': `canon 1.0
area app
enum VaultRole = vault_owner | vault_member
type NanoInstant = Int where self >= 0
record Span { at: Timestamp, dur: Duration, ns: NanoInstant }
rule check_span(s: Span, r: VaultRole) -> Bool because "Standalone ts-app with unprefixed enum and bigint." = ticks_of(s.dur) >= 0 and s.ns >= 0 and r == vault_owner
`,
    });
    if (existsSync(join(ROOT, 'node_modules'))) symlinkSync(join(ROOT, 'node_modules'), join(inlineWs, 'node_modules'), 'dir');
    const inlineCg = spawnSync('bun', [BIN, 'codegen', '--target', 'ts', '--features', 'app'], { cwd: inlineWs, encoding: 'utf8' });
    expect({ status: inlineCg.status, err: inlineCg.stderr }).toEqual({ status: 0, err: '' });
    const inlineAppTs = readFileSync(join(inlineWs, 'src/gen/app.contract.canon.ts'), 'utf8');
    expect(inlineAppTs).toContain('export type VaultRole = "owner" | "member";');
    expect(inlineAppTs).toContain('export type NanoInstant = bigint;');
    expect(inlineAppTs).toContain('readonly at: bigint;');
    expect(inlineAppTs).toContain('readonly dur: bigint;');
    writeFileSync(
      join(inlineWs, 'tsconfig.json'),
      JSON.stringify({
        compilerOptions: {
          strict: true,
          declaration: true,
          noUncheckedIndexedAccess: true,
          allowImportingTsExtensions: true,
          verbatimModuleSyntax: true,
          erasableSyntaxOnly: true,
          noUnusedLocals: true,
          noUnusedParameters: true,
          target: 'ES2022',
          module: 'ESNext',
          moduleResolution: 'bundler',
          noEmit: true,
          skipLibCheck: true,
        },
        include: ['src/gen/**/*.ts'],
      }),
      'utf8',
    );
    const inlineTsc = spawnSync(process.execPath, [TSC_BIN, '--project', join(inlineWs, 'tsconfig.json')], {
      cwd: inlineWs,
      encoding: 'utf8',
    });
    expect({ status: inlineTsc.status, out: inlineTsc.stdout, err: inlineTsc.stderr }).toEqual({ status: 0, out: '', err: '' });

    // Listing a plain Int alias in bigint_types fails codegen with an explicit diagnostic
    const badWs = makeWs('bad-plain-bigint-alias', {
      'canon.toml': `[project]
spec_version = "1.0"
specs_dir = "specs"
target = "typescript"

[codegen.ts]
features = ["app"]
out_dir = "src/gen"
bigint_types = ["PlainBig"]
`,
      'specs/bad.canon': `canon 1.0
area bad
type PlainBig = Int
rule id_big(x: PlainBig) -> PlainBig because "Plain alias loses identity." = x
`,
    });
    const badCg = spawnSync('bun', [BIN, 'codegen', '--target', 'ts', '--features', 'app'], { cwd: badWs, encoding: 'utf8' });
    expect(badCg.status).toBe(1);
    expect(badCg.stderr).toContain('PlainBig');
  });
});
