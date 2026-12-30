/**
 * First-class JavaScript (ESM + JSDoc) target parity suite:
 *  - A x B feature matrix verified under strict `tsc --allowJs --checkJs --strict --noEmit`
 *  - Differential execution equivalence (TS vs JS) across Gates 3, 4, 5, 7, and 8
 *  - End-to-end pure-JS CLI workspace (`canon codegen`, `canon check --codegen`, `canon test`)
 */

import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { checkProgram } from '../src/core/checker.ts';
import type { EmittedFile } from '../src/core/emitter.ts';
import { parse } from '../src/core/parser.ts';
import { compileTsFamily } from '../src/targets/ts/family.ts';
import { emitJsFromProgram } from '../src/targets/ts/js-emit-helper.ts';
import { typecheckEmittedJsFiles } from './dogfood-adapters/javascript-binds.ts';

const REPO_ROOT = resolve(import.meta.dir, '..');
const BIN = join(REPO_ROOT, 'src', 'cli', 'bin.ts');

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), `canon-js-parity-${prefix}-`));
}

function writeFiles(root: string, files: readonly EmittedFile[] | Readonly<Record<string, string>>): void {
  if (Array.isArray(files)) {
    for (const f of files) {
      const abs = join(root, f.path);
      mkdirSync(dirname(abs), { recursive: true });
      writeFileSync(abs, f.content, 'utf8');
    }
    return;
  }
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(root, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content, 'utf8');
  }
}

function compileSpec(src: string, fileName = 'spec.canon') {
  const parsed = parse(src, fileName);
  expect(parsed.diagnostics.filter(d => d.severity === 'error')).toEqual([]);
  const checked = checkProgram([{ file: fileName, ast: parsed.ast! }], {});
  expect(checked.diagnostics.filter(d => d.severity === 'error')).toEqual([]);
  return checked.program;
}

const RICH_PARITY_SPEC = `canon 1.0
area parity

pub enum Role = guest | editor | admin
  partition Elevated {
    Staff = editor | admin,
    Public = guest,
  }

pub enum Tier = free | pro

pub record Auditable {
  actor: String(len: 1..32)
}

pub record HeaderBag {
  version: Int(range: 1..10)
  ..headers: Map<String, String>(len: 0..8)
}

pub record Profile {
  ...Auditable
  name: String(len: 1..40)
  secret_note: String
  tier: Tier
  score: Decimal(12, 2)
  tags: Set<String>
}

pub view PublicProfile of Profile because "Public projection hiding secret_note." {
  keep actor
  keep name
  keep tier
  keep score
  keep tags
  drop secret_note
}

pub type Event =
  | created { id: String, amount: Decimal(12, 2) }
  | empty codec with { union_style: "tagged" }

entity Wallet {
  key id: String
  var balance: Int = 0
  var owner_role: Role = guest
  var frozen: Bool = false
}

pub port Notifier
  because "Sends user notifications."
{
  op send(target: String, message: String) -> Result<Bool, String>
    because "Delivers a message."
}

pub rule can_edit(role: Role, frozen: Bool) -> Bool
  because "Staff roles can edit unless frozen."
  = match role {
    | in Staff => not frozen
    | in Public => false
  }

pub rule default_credit(tier: Tier) -> Decimal(12, 2)
  because "Returns default credit per tier."
  = match tier {
    | free => decimal_from_int(0, 2)
    | pro => decimal_from_int(2550, 2)
  }

pub rule score_with_bonus(p: Profile, bonus: Decimal(12, 2)) -> Decimal(13, 2)
  because "Adds bonus to profile score."
  = p.score + bonus

pub action open_wallet(id: String, initial: Int, owner: Role) -> Unit ! String
  because "Creates a new wallet with non-negative balance."
{
  refuse when initial < 0 => "neg_initial"
  refuse when exists(w in instances(Wallet): w.id == id) => "dup_wallet"
  let w = create Wallet { id: id, balance: initial, owner_role: owner, frozen: false }
}

pub action debit(id: String, amount: Int) -> Int ! String
  because "Debits wallet while preventing overdraft."
{
  refuse when amount <= 0 => "non_positive"
  let matched = { w for w in instances(Wallet) where w.id == id }
  refuse when count(matched) == 0 => "missing_wallet"
  let w = choose wx in matched
  refuse when w.frozen => "frozen_wallet"
  refuse when w.balance < amount => "insufficient_funds"
  let next_bal = w.balance - amount
  w.balance := next_bal
  return next_bal
}

pub query wallet_balance(id: String) -> Int?
  because "Reads wallet balance if present."
{
  let matched = [w.balance for w in instances(Wallet) where w.id == id]
  return list_find(matched, fn(v) => true)
}
`;

describe('JavaScript (ESM + JSDoc) A x B strict checkJs matrix', () => {
  const program = compileSpec(RICH_PARITY_SPEC, 'parity.canon');

  test('app (shared & inline, camel & snake, bigint & number) passes strict checkJs', () => {
    const combos = [
      { runtime: 'shared', function_case: 'camel', int: 'bigint', exports: 'auto' },
      { runtime: 'shared', function_case: 'snake', int: 'number', exports: 'pub_only' },
      { runtime: 'inline', function_case: 'camel', int: 'bigint', exports: 'auto' },
    ] as const;

    for (const cfg of combos) {
      const files = emitJsFromProgram(program, {
        features: ['app'],
        codegen: { ...cfg, split: ['types', 'rules', 'transitions', 'machine'] },
      });
      expect(files.length).toBeGreaterThan(0);
      const errs = typecheckEmittedJsFiles(files);
      expect(errs, `checkJs errors for ${JSON.stringify(cfg)}:\n${errs.join('\n')}`).toEqual([]);
    }
  }, 20000);

  test('app + zod (inline & split codecs) passes strict checkJs', () => {
    for (const zodCodecs of ['inline', 'split'] as const) {
      const files = emitJsFromProgram(program, {
        features: ['app', 'validator'],
        codegen: { runtime: 'shared', exports: 'auto', function_case: 'camel', zod_codecs: zodCodecs },
      });
      expect(files.some(f => f.path.endsWith('.zod.canon.js'))).toBe(true);
      const errs = typecheckEmittedJsFiles(files);
      expect(errs, `checkJs errors for zod_codecs=${zodCodecs}:\n${errs.join('\n')}`).toEqual([]);
    }
  }, 20000);

  test('app + store + port + adapter passes strict checkJs', () => {
    const files = emitJsFromProgram(program, {
      features: ['app', 'store', 'port', 'adapter'],
      codegen: { runtime: 'shared', exports: 'auto', function_case: 'camel' },
    });
    expect(files.some(f => f.path.endsWith('.store.canon.js'))).toBe(true);
    expect(files.some(f => f.path.endsWith('.inmemory.canon.js'))).toBe(true);
    expect(files.some(f => f.path.endsWith('.ports.canon.js'))).toBe(true);
    expect(files.some(f => f.path.endsWith('.adapter.canon.js'))).toBe(true);
    const errs = typecheckEmittedJsFiles(files);
    expect(errs, `checkJs errors:\n${errs.join('\n')}`).toEqual([]);
  }, 20000);

  test('oracle feature passes strict checkJs', () => {
    const files = emitJsFromProgram(program, {
      features: ['oracle'],
      codegen: { runtime: 'shared', exports: 'auto' },
    });
    expect(files.some(f => f.path.endsWith('.oracle.gen.js'))).toBe(true);
    const errs = typecheckEmittedJsFiles(files);
    expect(errs, `checkJs errors:\n${errs.join('\n')}`).toEqual([]);
  }, 20000);
});

describe('Differential execution equivalence: TS vs JS (Gates 3, 4, 5, 7, 8)', () => {
  test('matches on auth subset rules, defaults, zod decoding, view projection, and StorePort tx/rollback', async () => {
    const program = compileSpec(RICH_PARITY_SPEC, 'parity.canon');
    const dir = makeTempDir('diff');
    try {
      symlinkSync(join(REPO_ROOT, 'node_modules'), join(dir, 'node_modules'), 'dir');
      const tsDir = join(dir, 'ts');
      const jsDir = join(dir, 'js');
      const commonCfg = { runtime: 'shared', exports: 'auto', function_case: 'camel', int: 'number' } as const;
      writeFiles(tsDir, compileTsFamily(program, { features: ['app', 'validator', 'store'], codegen: { ...commonCfg, file_suffix: '.canon.ts' } }));
      writeFiles(jsDir, emitJsFromProgram(program, { features: ['app', 'validator', 'store'], codegen: { ...commonCfg, file_suffix: '.canon.js' } }));

      const tsRules = await import(pathToFileURL(join(tsDir, 'parity.rules.canon.ts')).href);
      const jsRules = await import(pathToFileURL(join(jsDir, 'parity.rules.canon.js')).href);
      const tsZod = await import(pathToFileURL(join(tsDir, 'parity.zod.canon.ts')).href);
      const jsZod = await import(pathToFileURL(join(jsDir, 'parity.zod.canon.js')).href);

      // Gate 4: Authorization exhaustive enum subset equivalence
      for (const role of ['guest', 'editor', 'admin'] as const) {
        for (const frozen of [false, true]) {
          expect(jsRules.canEdit(role, frozen)).toBe(tsRules.canEdit(role, frozen));
        }
      }

      // Gate 7: Default / decimal equivalence
      for (const tier of ['free', 'pro'] as const) {
        expect(jsRules.defaultCredit(tier)).toEqual(tsRules.defaultCredit(tier));
      }

      // Gate 5: Wire decoder closure (Zod decode -> rules)
      const rawWire = {
        actor: 'alice',
        name: 'Alice',
        secret_note: 'top-secret-A',
        tier: 'pro',
        score: '10.25',
        tags: ['vip'],
      };
      expect(jsZod.ProfileWireSchema.parse(rawWire)).toEqual(tsZod.ProfileWireSchema.parse(rawWire));
      const tsParsed = tsZod.ProfileCodec.decode(rawWire);
      const jsParsed = jsZod.ProfileCodec.decode(rawWire);
      expect(jsParsed).toEqual(tsParsed);
      expect(jsZod.ProfileCodec.encode(jsParsed)).toEqual(tsZod.ProfileCodec.encode(tsParsed));

      // Gate 8: View non-interference (two-safety)
      const secretA = { ...jsParsed, secret_note: 'secret-one' };
      const secretB = { ...jsParsed, secret_note: 'secret-two' };
      const viewFn = jsRules.projectPublicProfile ?? jsRules.project_public_profile;
      const tsViewFn = tsRules.projectPublicProfile ?? tsRules.project_public_profile;
      if (typeof viewFn === 'function' && typeof tsViewFn === 'function') {
        const projA = viewFn(secretA);
        const projB = viewFn(secretB);
        expect(projA).toEqual(projB);
        expect(projA).toEqual(tsViewFn(secretA));
        expect('secret_note' in projA).toBe(false);
      }

      // Gate 3: Transactional StorePort commit & rollback equivalence
      const tsMemMod = await import(pathToFileURL(join(tsDir, 'parity.inmemory.canon.ts')).href);
      const jsMemMod = await import(pathToFileURL(join(jsDir, 'parity.inmemory.canon.js')).href);
      const tsCmds = await import(pathToFileURL(join(tsDir, 'parity.commands.canon.ts')).href);
      const jsCmds = await import(pathToFileURL(join(jsDir, 'parity.commands.canon.js')).href);

      const tsStore = new tsMemMod.InMemoryParityStorePort();
      const jsStore = new jsMemMod.InMemoryParityStorePort();

      expect((await jsCmds.openWallet(jsStore, 'w1', 100, 'admin')).ok).toBe(true);
      expect((await tsCmds.openWallet(tsStore, 'w1', 100, 'admin')).ok).toBe(true);
      expect((await jsCmds.openWallet(jsStore, 'w1', 50, 'guest'))).toEqual(await tsCmds.openWallet(tsStore, 'w1', 50, 'guest'));
      expect(await jsCmds.debit(jsStore, 'w1', 40)).toEqual(await tsCmds.debit(tsStore, 'w1', 40));
      expect(await jsCmds.walletBalance(jsStore, 'w1')).toBe(await tsCmds.walletBalance(tsStore, 'w1'));

      // Overdraft refusal must leave balance unchanged at 60 in both stores
      const tsOver = await tsCmds.debit(tsStore, 'w1', 90);
      const jsOver = await jsCmds.debit(jsStore, 'w1', 90);
      expect(jsOver).toEqual({ ok: false, value: 'insufficient_funds' });
      expect(tsOver).toEqual(jsOver);
      expect(await jsCmds.walletBalance(jsStore, 'w1')).toBe(60);
      expect(await tsCmds.walletBalance(tsStore, 'w1')).toBe(60);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 20000);
});

describe('End-to-end pure-JS CLI workspace (codegen, check --codegen, boundaries, test)', () => {
  test('runs full Canon workflow with target = "js" and isolates for js vs for ts bindings', () => {
    const dir = makeTempDir('cli-ws');
    try {
      writeFiles(dir, {
        'canon.toml': `[project]
spec_version = "1.0"
specs_dir = "specs"
gen_dir = ".canon-gen"
target = "js"

[codegen.js]
features = ["app", "store", "adapter"]
out_dir = "src/gen"
runtime = "shared"
exports = "auto"
function_case = "camel"
`,
        'package.json': JSON.stringify({ name: 'pure-js-demo', type: 'module' }),
        'jsconfig.json': JSON.stringify({ compilerOptions: { allowJs: true, checkJs: true, strict: true } }),
        'specs/calc.canon': `canon 1.0
area calc
  owns code "src/calc/"
  binds fn double_val for js = "../src/calc/impl.js"::doubleVal
  binds fn double_val for ts = "../src/calc/does_not_exist.ts"::doubleVal
  binds adapter calc_adapter for js = "../src/calc/adapter.js"::calcAdapter

pub rule double_val(x: Int) -> Int
  because "Doubles an integer."
  = x * 2

entity Counter {
  key id: String
  var count: Int = 0
}

pub action create_counter(id: String) -> Unit ! String
  because "Creates counter at zero."
{
  refuse when exists(c in instances(Counter): c.id == id) => "dup_counter"
  let c = create Counter { id: id, count: 0 }
}

pub action inc(id: String) -> Int ! String
  because "Increments counter."
{
  let matched = { c for c in instances(Counter) where c.id == id }
  refuse when count(matched) == 0 => "missing_counter"
  let c = choose cx in matched
  let next_count = c.count + 1
  c.count := next_count
  return next_count
}

example "double_val works on positive input"
  because "Verify bound JS function executes."
{
  expect double_val(21) == 42
}
`,
        'src/calc/impl.js': `/**
 * @param {bigint | number} x
 * @returns {bigint | number}
 */
export function doubleVal(x) {
  return typeof x === 'bigint' ? x * 2n : x * 2;
}
`,
        'src/calc/adapter.js': `import { createCalcSpecAdapter } from '../gen/calc.adapter.canon.js';
import { InMemoryCalcStorePort } from '../gen/calc.inmemory.canon.js';
import { createCounter, inc } from '../gen/calc.commands.canon.js';

export const calcAdapter = createCalcSpecAdapter({
  name: 'calc_adapter',
  init() {
    return new InMemoryCalcStorePort();
  },
  hydrate(store, state, handles) {
    const rows = [];
    for (const [handle, row] of state.entities.Counter) {
      handles.bind(handle, 'c:' + row.id);
      rows.push({ id: row.id, count: row.count });
    }
    store.restore({ Counter: rows });
  },
  actions: {
    async create_counter(store, args, handles) {
      const res = await createCounter(store, args.id);
      if (res.ok) handles.created('Counter', 'c:' + args.id);
      return res;
    },
    async inc(store, args, handles) {
      const res = await inc(store, args.id);
      if (res.ok) {
        const specH = handles.toSpec('Counter', 'c:' + args.id);
        if (specH !== undefined) handles.chose('cx', specH);
      }
      return res;
    },
  },
  project(store, handles) {
    const entities = new Map();
    for (const row of store.snapshot().Counter) {
      const h = handles.toSpec('Counter', 'c:' + row.id);
      if (h !== undefined) entities.set(h, { id: row.id, count: row.count });
    }
    return { entities: { Counter: entities }, state: {} };
  },
});
`,
      });

      const codegen = spawnSync('bun', [BIN, 'codegen'], { cwd: dir, encoding: 'utf8' });
      expect(codegen.status, `${codegen.stdout}\n${codegen.stderr}`).toBe(0);
      expect(existsSync(join(dir, 'src/gen/calc.rules.canon.js'))).toBe(true);
      expect(existsSync(join(dir, 'src/gen/calc.store.canon.js'))).toBe(true);
      expect(existsSync(join(dir, 'src/gen/calc.adapter.canon.js'))).toBe(true);

      const check = spawnSync('bun', [BIN, 'check', '--codegen', '--no-cache'], { cwd: dir, encoding: 'utf8' });
      expect(check.status, `${check.stdout}\n${check.stderr}`).toBe(0);

      const testRun = spawnSync('bun', [BIN, 'test', '--runs', '15'], { cwd: dir, encoding: 'utf8' });
      expect(testRun.status, `${testRun.stdout}\n${testRun.stderr}`).toBe(0);

      // Verify JS boundary analyzer catches E504 unauthorized cross-area import in .js files
      writeFiles(dir, {
        'specs/other.canon': 'canon 1.0\narea other\n  owns code "src/other/"\npub rule one() -> Int because "One." = 1\n',
        'src/other/bad.js': 'import { doubleVal } from "../calc/impl.js";\nexport const leak = doubleVal(1);\n',
      });
      const boundaryCheck = spawnSync('bun', [BIN, 'check', '--no-cache'], { cwd: dir, encoding: 'utf8' });
      expect(boundaryCheck.status).not.toBe(0);
      expect(boundaryCheck.stderr + boundaryCheck.stdout).toContain('E504');
      expect(readFileSync(join(dir, 'canon.lock.json'), 'utf8')).toContain('"js"');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30000);
});
