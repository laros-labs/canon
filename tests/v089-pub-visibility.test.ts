import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, describe, expect, test } from 'bun:test';
import { format, parse } from '../src/core/index.ts';

const ROOT = resolve(import.meta.dirname, '..');
const BIN = join(ROOT, 'src/cli/bin.ts');
const TSC_BIN = join(ROOT, 'node_modules/typescript/bin/tsc');
const tempDirs: string[] = [];

afterAll(() => {
  for (const d of tempDirs) rmSync(d, { recursive: true, force: true });
});

function makeWs(prefix: string, files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), `canon-v089-pub-${prefix}-`));
  tempDirs.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(dir, rel);
    mkdirSync(join(abs, '..'), { recursive: true });
    writeFileSync(abs, content, 'utf8');
  }
  return dir;
}

describe('0.8.9 pub visibility, exports = auto/pub_only, transitive types, and caller_roots', () => {
  test('parses and formats pub decls idempotently, preserves contextual pub idents, and rejects invalid pub targets', () => {
    const src = `canon 1.0

area sample

pub lattice Tier = low < high

pub enum Role = r_owner | r_member
  subset CoreRole = r_owner

pub record Meta {
  pub: String,
  role: Role,
}

pub type PosInt = Int where self >= 0

pub atom Tag bound 2 { label: String }

pub entity Item bound 4 {
  var pub: PosInt
}

state {
  count: Int = 0
}

pub rule is_owner(m: Meta, pub: Int) -> Bool
  because "Checks owner role while keeping pub valid as field and parameter name."
  = m.role == r_owner and pub >= 0

pub grid tier_ok(t: Tier) -> Bool
  because "Validates tier."
{
  | t    | => valid |
  | low  | => true  |
  | high | => true  |
}

pub action bump(it: Item, v: PosInt) -> PosInt
  because "Updates item."
{
  it.pub := v
  return next(it.pub)
}

pub query get_count() -> Int
  because "Reads state."
{
  return state.count
}
`;
    const p1 = parse(src, 'sample.canon');
    expect(p1.diagnostics).toEqual([]);
    expect(p1.ast).not.toBeNull();
    const fmt1 = format(p1.ast!);
    const p2 = parse(fmt1, 'sample.canon');
    expect(p2.diagnostics).toEqual([]);
    expect(format(p2.ast!)).toBe(fmt1);
    expect(fmt1).toContain('pub lattice Tier');
    expect(fmt1).toContain('pub enum Role');
    expect(fmt1).toContain('pub record Meta');
    expect(fmt1).toContain('pub type PosInt');
    expect(fmt1).toContain('pub rule is_owner');
    expect(fmt1).toContain('pub grid tier_ok');
    expect(fmt1).toContain('pub action bump');
    expect(fmt1).toContain('pub query get_count');

    for (const bad of [
      'pub state { x: Int = 0 }',
      'pub invariant ok because "nope" { true }',
      'pub law l [pure] because "nope" { true }',
      'pub pub rule f() -> Bool because "dup" = true',
    ]) {
      const errSrc = `canon 1.0\narea sample\n${bad}\n`;
      const res = parse(errSrc, 'sample.canon');
      expect(res.diagnostics.some(d => d.code === 'E101')).toBe(true);
    }
  });

  test('exports = "auto" filters pub areas with transitive unmarked types & cross-area helper inlining, while legacy areas keep full exports', async () => {
    const ws = makeWs('exports-auto', {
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
exports = "auto"
`,
      'specs/legacy.canon': `canon 1.0
area legacy
record LegacyBox { v: Int }
rule legacy_helper(b: LegacyBox) -> Bool because "No pub decls in legacy: everything stays exported." = b.v >= 0
`,
      'specs/base.canon': `canon 1.0
area base
enum SecretMode = mode_fast | mode_safe
record UnmarkedUsed { mode: SecretMode, count: Int }
record UnmarkedDead { x: String }
rule internal_helper(u: UnmarkedUsed) -> Bool because "Private helper called from another pub area." = u.mode == mode_fast and u.count > 0
pub rule exposed_base_ok(x: Int) -> Bool because "Makes base a pub-filtered area." = x > 0
rule private_base_dead(d: UnmarkedDead) -> Bool because "Should not be emitted." = d.x == ""
`,
      'specs/consumer.canon': `canon 1.0
area consumer
  reads base
use base::{ UnmarkedUsed, internal_helper }
record LocalUnmarked { inner: base::UnmarkedUsed }
record LocalDead { nope: Int }
pub rule evaluate_box(b: LocalUnmarked) -> Bool because "Public rule referencing unmarked local & foreign types and calling non-pub helper." = internal_helper(b.inner)
rule helper_private(d: LocalDead) -> Bool because "Unmarked helper in pub area should not be exported." = d.nope == 0
`,
    });
    if (existsSync(join(ROOT, 'node_modules'))) symlinkSync(join(ROOT, 'node_modules'), join(ws, 'node_modules'), 'dir');

    const cg = spawnSync('bun', [BIN, 'codegen', '--target', 'ts', '--features', 'app'], { cwd: ws, encoding: 'utf8' });
    expect({ status: cg.status, err: cg.stderr }).toEqual({ status: 0, err: '' });

    // Legacy area (zero pub) still exports everything
    const legacyRules = readFileSync(join(ws, 'src/gen/legacy.rules.canon.ts'), 'utf8');
    expect(legacyRules).toContain('export function legacyHelper(');

    // Pub area emits only pub rule wrappers & keeps transitive unmarked types needed for strict tsc
    const baseTypes = readFileSync(join(ws, 'src/gen/base.types.canon.ts'), 'utf8');
    expect(baseTypes).toContain('export interface UnmarkedUsed');
    expect(baseTypes).toContain('export type SecretMode');
    expect(baseTypes).not.toContain('UnmarkedDead');

    const baseRules = readFileSync(join(ws, 'src/gen/base.rules.canon.ts'), 'utf8');
    expect(baseRules).toContain('export function exposedBaseOk(');
    expect(baseRules).not.toContain('privateBaseDead');
    expect(baseRules).not.toContain('export function internalHelper');

    const consumerTypes = readFileSync(join(ws, 'src/gen/consumer.types.canon.ts'), 'utf8');
    expect(consumerTypes).toContain('export interface LocalUnmarked');
    expect(consumerTypes).not.toContain('LocalDead');

    // Consumer inlines base's non-pub internal_helper cleanly rather than importing a non-existent export
    const consumerRules = readFileSync(join(ws, 'src/gen/consumer.rules.canon.ts'), 'utf8');
    expect(consumerRules).toContain('export function evaluateBox(');
    expect(consumerRules).not.toContain('helperPrivate');
    expect(consumerRules).toContain('fn_base__internal_helper');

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

    const mod = await import(join(ws, 'src/gen/consumer.rules.canon.ts'));
    expect(mod.evaluateBox({ inner: { mode: 'mode_fast', count: 3 } })).toBe(true);
    expect(mod.evaluateBox({ inner: { mode: 'mode_safe', count: 3 } })).toBe(false);
  });

  test('exports = "pub_only" skips areas with zero pub decls and avoids orphan _runtime files', () => {
    const ws = makeWs('exports-pub-only', {
      'canon.toml': `[project]
spec_version = "1.0"
specs_dir = "specs"
target = "typescript"

[codegen.ts]
features = ["app"]
out_dir = "src/core"
runtime = "shared"
file_suffix = ".canon.ts"
function_case = "camel"
split = ["types", "rules"]
exports = "pub_only"
runtime_roots = ["src/core", "packages/dormant/src"]

[codegen.ts.areas]
active = "src/core"
dormant = "packages/dormant/src/gen"
`,
      'specs/active.canon': `canon 1.0
area active
pub rule is_positive(x: Int) -> Bool because "Active rule." = x > 0
`,
      'specs/dormant.canon': `canon 1.0
area dormant
record UnusedRec { a: Int }
rule unused_fn(x: Int) -> Bool because "No pub decls under pub_only -> emit zero files." = x == 0
`,
    });

    const cg = spawnSync('bun', [BIN, 'codegen', '--target', 'ts', '--features', 'app'], { cwd: ws, encoding: 'utf8' });
    expect({ status: cg.status, err: cg.stderr }).toEqual({ status: 0, err: '' });

    expect(existsSync(join(ws, 'src/core/_runtime.canon.ts'))).toBe(true);
    expect(existsSync(join(ws, 'src/core/active.rules.canon.ts'))).toBe(true);
    // Primitive-only active area needs no active.types.canon.ts
    expect(existsSync(join(ws, 'src/core/active.types.canon.ts'))).toBe(false);
    // Dormant area emits zero files and no orphan _runtime under packages/dormant/src
    expect(existsSync(join(ws, 'packages/dormant/src/_runtime.canon.ts'))).toBe(false);
    expect(existsSync(join(ws, 'packages/dormant/src/gen/dormant.rules.canon.ts'))).toBe(false);
    expect(existsSync(join(ws, 'packages/dormant/src/gen/dormant.types.canon.ts'))).toBe(false);
  });

  test('checks pub callers across configured caller_roots with warn/error modes and unused_pub_ignore_areas opt-out', () => {
    const ws = makeWs('caller-roots', {
      'canon.toml': `[project]
spec_version = "1.0"
specs_dir = "specs"
target = "typescript"

[codegen.ts]
features = ["app"]
out_dir = "src/core/gen"
file_suffix = ".canon.ts"
function_case = "camel"
split = ["types", "rules", "transitions"]
exports = "pub_only"
caller_roots = ["src", "packages/metior/src", "shells/server/app"]
unused_pub = "warn"
unused_pub_ignore_areas = ["tenancy"]

[codegen.ts.areas]
metior = "packages/metior/src/gen"
door = "shells/server/app/gen"
tenancy = "src/core/gen"
`,
      'specs/metior.canon': `canon 1.0
area metior
pub rule window_valid(lo: Int, hi: Int) -> Bool because "Called from packages/metior/src." = lo <= hi
`,
      'specs/door.canon': `canon 1.0
area door
pub rule allow_door(x: Int) -> Bool because "Called from shells/server/app." = x > 0
pub rule dead_door_rule(x: Int) -> Bool because "Only imported in a test, not under caller_roots." = x < 0
`,
      'specs/tenancy.canon': `canon 1.0
area tenancy
pub rule wip_vault_rule(x: Int) -> Bool because "Intentionally unfinished and opted out via unused_pub_ignore_areas." = x == 1
`,
      'packages/metior/src/service.ts': `import { windowValid } from './gen/metior.rules.canon.ts';
export const ok = windowValid(1, 2);
`,
      'shells/server/app/handler.ts': `import { allowDoor } from './gen/door.rules.canon.ts';
export const open = allowDoor(5);
`,
      'tests/door.test.ts': `import { deadDoorRule } from '../shells/server/app/gen/door.rules.canon.ts';
export const tested = deadDoorRule(-1);
`,
    });

    const cg = spawnSync('bun', [BIN, 'codegen', '--target', 'ts', '--features', 'app'], { cwd: ws, encoding: 'utf8' });
    expect({ status: cg.status, err: cg.stderr }).toEqual({ status: 0, err: '' });

    // unused_pub = "warn" warns only on dead_door_rule with W518 and ignores metior, allow_door, and tenancy
    const warnChk = spawnSync('bun', [BIN, 'check', '--no-cache', '--json'], { cwd: ws, encoding: 'utf8' });
    expect(warnChk.status).toBe(0);
    const warnDiags = JSON.parse(warnChk.stdout) as readonly { code: string; severity: string; file: string; message: string }[];
    const pubWarns = warnDiags.filter(d => d.code === 'W518');
    expect(pubWarns).toHaveLength(1);
    expect(pubWarns[0]!.severity).toBe('warning');
    expect(pubWarns[0]!.file).toBe('specs/door.canon');
    expect(pubWarns[0]!.message).toContain('dead_door_rule');

    // Switch unused_pub = "error" -> E518 fails canon check
    writeFileSync(
      join(ws, 'canon.toml'),
      readFileSync(join(ws, 'canon.toml'), 'utf8').replace('unused_pub = "warn"', 'unused_pub = "error"'),
      'utf8',
    );
    const errChk = spawnSync('bun', [BIN, 'check', '--no-cache', '--json'], { cwd: ws, encoding: 'utf8' });
    expect(errChk.status).toBe(1);
    const errDiags = JSON.parse(errChk.stdout) as readonly { code: string; severity: string; message: string }[];
    const pubErrs = errDiags.filter(d => d.code === 'E518');
    expect(pubErrs).toHaveLength(1);
    expect(pubErrs[0]!.severity).toBe('error');
    expect(pubErrs[0]!.message).toContain('dead_door_rule');

    // Adding a caller under src/ clears E518 completely
    writeFileSync(
      join(ws, 'src/core/use-dead.ts'),
      `import { deadDoorRule } from '../../shells/server/app/gen/door.rules.canon.ts';\nexport const neg = deadDoorRule(-1);\n`,
      'utf8',
    );
    const okChk = spawnSync('bun', [BIN, 'check', '--no-cache', '--json'], { cwd: ws, encoding: 'utf8' });
    expect(okChk.status).toBe(0);
    expect(JSON.parse(okChk.stdout)).toEqual([]);
  });

  test('emits unrefined pub type aliases, avoids TS2304 on unused entities in pub transitions, and filters runtime = inline', async () => {
    const ws = makeWs('pub-aliases-row-inline', {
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
exports = "pub_only"
`,
      'specs/ledger.canon': `canon 1.0
area ledger
pub type Cents = Int
entity Account bound 4 {
  var balance: Cents
}
entity UnusedPrivateEntity bound 2 {
  var label: String
}
action seed_entities(init_bal: Cents) -> Account because "Creates both entities so BFS reaches credit and private_touch."
{
  let a = create Account { balance: init_bal }
  let u = create UnusedPrivateEntity { label: "priv" }
  return a
}
pub action credit(a: Account, delta: Cents) -> Cents because "Public row action using unrefined pub type alias."
{
  let cur = a.balance
  a.balance := cur + delta
  return next(a.balance)
}
action private_touch(u: UnusedPrivateEntity) -> Unit because "Unmarked action touching unused non-pub entity."
{
  u.label := "x"
}
`,
    });
    if (existsSync(join(ROOT, 'node_modules'))) symlinkSync(join(ROOT, 'node_modules'), join(ws, 'node_modules'), 'dir');

    const cg = spawnSync('bun', [BIN, 'codegen', '--target', 'ts', '--features', 'app'], { cwd: ws, encoding: 'utf8' });
    expect({ status: cg.status, err: cg.stderr }).toEqual({ status: 0, err: '' });

    const ledgerTypes = readFileSync(join(ws, 'src/gen/ledger.types.canon.ts'), 'utf8');
    expect(ledgerTypes).toContain('export type Cents = number;');
    expect(ledgerTypes).toContain('export function decodeCents(');
    expect(ledgerTypes).toContain('export function assertCents(');
    expect(ledgerTypes).not.toContain('UnusedPrivateEntity');

    const ledgerTr = readFileSync(join(ws, 'src/gen/ledger.transitions.canon.ts'), 'utf8');
    expect(ledgerTr).toContain('export function transitionCredit(');
    expect(ledgerTr).toContain('interface $LocalRowEntities { Account: _O_Account_Fields }');
    expect(ledgerTr).not.toContain('_O_UnusedPrivateEntity_Fields');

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

    // Standalone runtime = "inline" respects exports = "pub_only" and omits private entities/rules
    writeFileSync(
      join(ws, 'canon.toml'),
      `[project]
spec_version = "1.0"
specs_dir = "specs"
target = "typescript"

[codegen.ts]
features = ["app"]
out_dir = "src/inline"
runtime = "inline"
exports = "pub_only"
`,
      'utf8',
    );
    writeFileSync(
      join(ws, 'specs/dormant.canon'),
      `canon 1.0\narea dormant\nrule dead_helper(x: Int) -> Bool because "No pub decls." = x == 0\n`,
      'utf8',
    );
    const cgInline = spawnSync('bun', [BIN, 'codegen', '--target', 'ts', '--features', 'app'], { cwd: ws, encoding: 'utf8' });
    expect({ status: cgInline.status, err: cgInline.stderr }).toEqual({ status: 0, err: '' });
    expect(existsSync(join(ws, 'src/inline/dormant.contract.canon.ts'))).toBe(false);
    const ledgerInline = readFileSync(join(ws, 'src/inline/ledger.contract.canon.ts'), 'utf8');
    expect(ledgerInline).toContain('export type Cents = number;');
    expect(ledgerInline).toContain('ActionInput');
  });

  test('handles extensionless imports, type-only/namespace guards, colliding _rule names, and warm cache invalidation', () => {
    const ws = makeWs('pub-callers-edge', {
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
exports = "pub_only"
caller_roots = ["src"]
unused_pub = "warn"
`,
      'specs/dynmod.canon': `canon 1.0
area dynmod
pub rule dyn_ok(x: Int) -> Bool because "Imported via dynamic import()." = x > 0
`,
      'specs/edge.canon': `canon 1.0
area edge
record Box { v: Int }
pub rule extless_ok(b: Box) -> Bool because "Imported extensionless." = b.v > 0
pub rule min_val(x: Int) -> Bool because "Collides with _runtime minVal -> minVal_rule." = x >= 0
pub rule real_dead(x: Int) -> Bool because "Type-only & .types wildcard must not mark this called." = x < 0
`,
      'src/use.ts': `import { extlessOk } from './gen/edge.rules.canon';
import { minVal_rule } from './gen/edge.rules.canon.ts';
import type { realDead } from './gen/edge.rules.canon.ts';
import type * as EdgeTypes from './gen/edge.types.canon.ts';
export type KeepBox = EdgeTypes.Box;
export type KeepUnused = typeof realDead;
export async function callIt(x: number) {
  const m = await import('./gen/dynmod.rules.canon.ts');
  return extlessOk({ v: x }) && minVal_rule(x) && m.dynOk(x);
}
`,
    });

    // Warm run 1: only real_dead warns with W518 at its initial line
    const r1 = spawnSync('bun', [BIN, 'check', '--json'], { cwd: ws, encoding: 'utf8' });
    expect({ status: r1.status, out: r1.stdout, err: r1.stderr }.status).toBe(0);
    const d1 = (JSON.parse(r1.stdout) as readonly { code: string; message: string; span: { start: { line: number } } }[]).filter(
      d => d.code === 'W518',
    );
    expect(d1).toHaveLength(1);
    expect(d1[0]!.message).toContain('real_dead');
    const origLine = d1[0]!.span.start.line;

    // Move real_dead down by 3 lines -> warm cache (NO --no-cache) must return updated line number
    const origSpec = readFileSync(join(ws, 'specs/edge.canon'), 'utf8');
    writeFileSync(join(ws, 'specs/edge.canon'), origSpec.replace('pub rule real_dead', '\n\n\npub rule real_dead'), 'utf8');
    const r2 = spawnSync('bun', [BIN, 'check', '--json'], { cwd: ws, encoding: 'utf8' });
    expect(r2.status).toBe(0);
    const d2 = (JSON.parse(r2.stdout) as readonly { code: string; message: string; span: { start: { line: number } } }[]).filter(
      d => d.code === 'W518',
    );
    expect(d2).toHaveLength(1);
    expect(d2[0]!.span.start.line).toBe(origLine + 3);
  });

  test('checks unused pub types with W518/E518 and clears them on type imports, companions, or cross-area rule usage', () => {
    const ws = makeWs('pub-types-unused', {
      'canon.toml': `[project]
spec_version = "1.0"
specs_dir = "specs"
target = "typescript"

[codegen.ts]
features = ["app"]
out_dir = "src/gen"
file_suffix = ".canon.ts"
function_case = "camel"
split = ["types", "rules"]
exports = "pub_only"
caller_roots = ["src"]
unused_pub = "warn"
`,
      'specs/shared.canon': `canon 1.0
area shared
pub enum CrossEnum = ce_a | ce_b
pub type CrossPort = Int
pub enum OrphanEnum = oe_a | oe_b
pub record OrphanRec { count: Int }
`,
      'specs/consumer.canon': `canon 1.0
area consumer
use shared::{ CrossEnum, CrossPort }
pub enum ImpEnum = ie_a | ie_b
pub lattice CompLat = cl_lo < cl_hi
pub rule check_cross(e: CrossEnum, p: CrossPort) -> Bool because "Transitively uses shared pub types." = p > 0 and e == ce_a
`,
      'src/app.ts': `import type { ImpEnum } from './gen/consumer.types.canon.ts';
import { COMP_LAT_MEMBERS, checkCross } from './gen/consumer.contract.canon.ts';
export const ok = (e: ImpEnum) => e === 'ie_a' && COMP_LAT_MEMBERS.length === 2 && checkCross('ce_a', 1);
`,
    });

    const cg = spawnSync('bun', [BIN, 'codegen', '--target', 'ts', '--features', 'app'], { cwd: ws, encoding: 'utf8' });
    expect({ status: cg.status, err: cg.stderr }).toEqual({ status: 0, err: '' });

    const warnChk = spawnSync('bun', [BIN, 'check', '--json'], { cwd: ws, encoding: 'utf8' });
    expect(warnChk.status).toBe(0);
    const w518 = (JSON.parse(warnChk.stdout) as readonly { code: string; message: string }[]).filter(d => d.code === 'W518');
    expect(w518.map(d => d.message)).toHaveLength(2);
    expect(w518.some(d => d.message.includes('"OrphanEnum"') && d.message.includes('remove pub'))).toBe(true);
    expect(w518.some(d => d.message.includes('"OrphanRec"') && d.message.includes('remove pub'))).toBe(true);

    // unused_pub = "error" promotes both unused pub types to E518 and fails canon check
    writeFileSync(
      join(ws, 'canon.toml'),
      readFileSync(join(ws, 'canon.toml'), 'utf8').replace('unused_pub = "warn"', 'unused_pub = "error"'),
      'utf8',
    );
    const errChk = spawnSync('bun', [BIN, 'check', '--json'], { cwd: ws, encoding: 'utf8' });
    expect(errChk.status).toBe(1);
    const e518 = (JSON.parse(errChk.stdout) as readonly { code: string; message: string }[]).filter(d => d.code === 'E518');
    expect(e518).toHaveLength(2);

    // Importing the orphan enum and removing pub from OrphanRec makes canon check pass cleanly
    writeFileSync(
      join(ws, 'specs/shared.canon'),
      readFileSync(join(ws, 'specs/shared.canon'), 'utf8').replace('pub record OrphanRec', 'record OrphanRec'),
      'utf8',
    );
    writeFileSync(
      join(ws, 'src/use-orphan.ts'),
      `import { ORPHAN_ENUM_MEMBERS } from './gen/shared.types.canon.ts';\nexport const n = ORPHAN_ENUM_MEMBERS.length;\n`,
      'utf8',
    );
    const passChk = spawnSync('bun', [BIN, 'check', '--json'], { cwd: ws, encoding: 'utf8' });
    expect(passChk.status).toBe(0);
    expect(JSON.parse(passChk.stdout)).toEqual([]);
  });

  test('checks pub query callers, type-only Handlers imports, and split .types wildcard isolation', () => {
    const ws = makeWs('pub-query-handlers', {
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
exports = "pub_only"
caller_roots = ["src"]
unused_pub = "error"
`,
      'specs/shared.canon': `canon 1.0
area shared
pub enum ForeignUsed = fu_a | fu_b
pub enum ForeignUnused = fx_a | fx_b
pub record ForeignUnusedRec { n: Int }
`,
      'specs/svc.canon': `canon 1.0
area svc
use shared::{ ForeignUsed, ForeignUnused }
pub enum QueryOut = qo_a | qo_b
pub enum HandlerArg = ha_a | ha_b
state {
  count: Int = 0
}
pub action touch(x: HandlerArg) -> Bool
  because "Used via Handlers type import."
{
  return x == ha_a
}
pub query find_item(x: ForeignUsed) -> Option<QueryOut>
  because "Query returning QueryOut."
{
  return none
}
rule side_rule(u: ForeignUnused) -> Bool because "Unused private helper not exported." = u == fx_a
`,
      'src/app.ts': `import type { SvcHandlers } from './gen/svc.transitions.canon.ts';
import type * as SvcTypes from './gen/svc.types.canon.ts';
export type _H = SvcHandlers;
export type _QT = SvcTypes.QueryOut;
`,
    });

    const cg = spawnSync('bun', [BIN, 'codegen', '--target', 'ts', '--features', 'app'], { cwd: ws, encoding: 'utf8' });
    expect({ status: cg.status, err: cg.stderr }).toEqual({ status: 0, err: '' });

    // 1. Without runSvcQuery, find_item (E518) + ForeignUsed (unused because find_item uncalled) + ForeignUnused + ForeignUnusedRec fail.
    //    Meanwhile, touch is satisfied by `import type { SvcHandlers }` and `ForeignUnused` is NOT falsely cleared by `import type * as SvcTypes`.
    const c1 = spawnSync('bun', [BIN, 'check', '--json', '--no-cache'], { cwd: ws, encoding: 'utf8' });
    expect(c1.status).toBe(1);
    const e1 = (JSON.parse(c1.stdout) as readonly { code: string; message: string }[]).filter(d => d.code === 'E518');
    expect(e1.some(d => d.message.includes('Public query "find_item"') && d.message.includes('runSvcQuery'))).toBe(true);
    expect(e1.some(d => d.message.includes('"ForeignUsed"'))).toBe(true);
    expect(e1.some(d => d.message.includes('"ForeignUnused"'))).toBe(true);
    expect(e1.some(d => d.message.includes('"ForeignUnusedRec"'))).toBe(true);
    expect(e1.some(d => d.message.includes('action "touch"'))).toBe(false);

    // 2. Call runSvcQuery + remove unused ForeignUnused/ForeignUnusedRec pub -> passes with zero E518!
    writeFileSync(
      join(ws, 'specs/shared.canon'),
      `canon 1.0\narea shared\npub enum ForeignUsed = fu_a | fu_b\nenum ForeignUnused = fx_a | fx_b\n`,
      'utf8',
    );
    writeFileSync(
      join(ws, 'src/app.ts'),
      `import type { SvcHandlers } from './gen/svc.transitions.canon.ts';
import { runSvcQuery, createInitialSvcState } from './gen/svc.transitions.canon.ts';
export const st = createInitialSvcState();
export const res = (s: typeof st, h: SvcHandlers) => [h, runSvcQuery(s, 'find_item', { x: 'fu_a' })];
`,
      'utf8',
    );
    const c2 = spawnSync('bun', [BIN, 'check', '--json', '--no-cache'], { cwd: ws, encoding: 'utf8' });
    expect(c2.status).toBe(0);
    expect(JSON.parse(c2.stdout)).toEqual([]);
  });
});
