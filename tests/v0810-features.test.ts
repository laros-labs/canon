import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterAll, describe, expect, test } from 'bun:test';
import { CanonConfigError, checkProgram, parse, parseCanonConfig } from '../src/core/index.ts';

const ROOT = resolve(import.meta.dirname, '..');
const BIN = join(ROOT, 'src/cli/bin.ts');
const tempDirs: string[] = [];

afterAll(() => {
  for (const d of tempDirs) rmSync(d, { recursive: true, force: true });
});

interface DiagOut {
  readonly code: string;
  readonly severity: string;
  readonly file: string;
  readonly message: string;
}

function makeWs(prefix: string, files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), `canon-v0810-${prefix}-`));
  tempDirs.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(dir, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content, 'utf8');
  }
  return dir;
}

function runCli(ws: string, args: readonly string[]): { status: number | null; stdout: string; stderr: string } {
  const res = spawnSync('bun', [BIN, ...args], { cwd: ws, encoding: 'utf8' });
  return { status: res.status, stdout: res.stdout ?? '', stderr: res.stderr ?? '' };
}

function parseDiags(stdout: string): DiagOut[] {
  const parsed = JSON.parse(stdout) as DiagOut[] | { diagnostics?: DiagOut[] };
  return Array.isArray(parsed) ? parsed : (parsed.diagnostics ?? []);
}

describe('0.8.10 Workstream A — E506 before E509', () => {
  test('TS adapter returning error on create reports E506 with error code, while missing handle on ok still reports E509', () => {
    const ws = makeWs('e506-ts', {
      'canon.toml': `[project]\nspec_version = "0.8"\nspecs_dir = "specs"\ntarget = "typescript"\n[verification]\nfc_runs = 5\n`,
      'tsconfig.json': JSON.stringify({
        compilerOptions: { target: 'ES2022', module: 'ESNext', moduleResolution: 'bundler', strict: true },
      }),
      'specs/items.canon': `canon 0.8
area items
  owns code "src/"
  binds adapter wrong_err = "../tests/items.adapter.ts"::wrongErrAdapter
  binds adapter missing_handle = "../tests/items.adapter.ts"::missingHandleAdapter

enum Err = err_forbidden
entity Item { label: String }

action create_item(label: String) -> Result<Item, Err>
  because "Creates an item."
{
  let it = create Item { label: label }
  return ok(it)
}
`,
      'src/ok.ts': 'export const ok = true;\n',
      'tests/items.adapter.ts': `export const wrongErrAdapter = {
  name: 'wrong_err',
  init() { return {}; },
  step() { return { action: 'create_item', result: { ok: false, value: 'err_forbidden' } }; },
};
export const missingHandleAdapter = {
  name: 'missing_handle',
  init() { return {}; },
  step() { return { action: 'create_item', result: { ok: true, value: 'Item#1' } }; },
};
`,
    });

    const errRun = runCli(ws, ['test', '--json', '--adapter', 'wrong_err', '--runs', '3']);
    expect(errRun.status).toBe(1);
    const errDiags = parseDiags(errRun.stdout);
    expect(errDiags.some(d => d.code === 'E506' && d.message.includes('err_forbidden'))).toBe(true);
    expect(errDiags.some(d => d.code === 'E509')).toBe(false);

    const hRun = runCli(ws, ['test', '--json', '--adapter', 'missing_handle', '--runs', '3']);
    expect(hRun.status).toBe(1);
    const hDiags = parseDiags(hRun.stdout);
    expect(hDiags.some(d => d.code === 'E509')).toBe(true);
  });

  test('Python adapter returning error on create reports E506 with error code, while missing handle on ok still reports E509', () => {
    const ws = makeWs('e506-py', {
      'canon.toml': `[project]\nspec_version = "0.8"\nspecs_dir = "specs"\ntarget = "python"\n[verification]\nfc_runs = 5\n`,
      'specs/items.canon': `canon 0.8
area items
  owns code "app/"
  binds adapter wrong_err = "../tests/items_ad.py"::wrong_err_adapter
  binds adapter missing_handle = "../tests/items_ad.py"::missing_handle_adapter

enum Err = err_forbidden
entity Item { label: String }

action create_item(label: String) -> Result<Item, Err>
  because "Creates an item."
{
  let it = create Item { label: label }
  return ok(it)
}
`,
      'app/__init__.py': '',
      'tests/items_ad.py': `class _ErrAd:
    name = "wrong_err"
    def init(self, atoms, handles): return {}
    def step(self, driver, call, handles): return {"action": "create_item", "result": {"ok": False, "value": "err_forbidden"}}

class _HandleAd:
    name = "missing_handle"
    def init(self, atoms, handles): return {}
    def step(self, driver, call, handles): return {"action": "create_item", "result": {"ok": True, "value": "Item#0"}}

wrong_err_adapter = _ErrAd()
missing_handle_adapter = _HandleAd()
`,
    });

    const errRun = runCli(ws, ['test', '--target', 'python', '--json', '--adapter', 'wrong_err', '--runs', '3']);
    expect(errRun.status).toBe(1);
    const errDiags = parseDiags(errRun.stdout);
    expect(errDiags.some(d => d.code === 'E506' && d.message.includes('err_forbidden'))).toBe(true);
    expect(errDiags.some(d => d.code === 'E509')).toBe(false);

    const hRun = runCli(ws, ['test', '--target', 'python', '--json', '--adapter', 'missing_handle', '--runs', '3']);
    expect(hRun.status).toBe(1);
    const hDiags = parseDiags(hRun.stdout);
    expect(hDiags.some(d => d.code === 'E509')).toBe(true);
  });
});

describe('0.8.10 Workstream B — W514/W515 silence & --quiet-warnings', () => {
  test('canon test hides W514/W515 by default and --quiet-warnings hides non-error warnings in human and json modes', () => {
    const longFile = `${Array.from({ length: 30 }, (_, i) => `export const v${i} = ${i};`).join('\n')}\n`;
    const ws = makeWs('quiet-warn', {
      'canon.toml': `[project]\nspec_version = "0.8"\nspecs_dir = "specs"\ntarget = "typescript"\n[hygiene]\nmax_code_lines = 5\n`,
      'tsconfig.json': JSON.stringify({
        compilerOptions: { target: 'ES2022', module: 'ESNext', moduleResolution: 'bundler', strict: true },
      }),
      'specs/demo.canon': `canon 0.8
area demo
  owns code "src/"
state { x: Int = 0 }
action bump() -> Int
  because "Bumps x."
{
  state.x := state.x + 1
  return next(state.x)
}
action dead_bump(n: Int) -> Int
  because "Impossible parity on infinite Int triggers W412 warning."
{
  requires n * 2 == 7
  state.x := state.x + 1
  return next(state.x)
}
example "bump"
  because "Runs bump."
{
  step r = bump()
  expect r == 1
}
`,
      'src/long.ts': longFile,
    });

    const chk = runCli(ws, ['check', '--json', '--no-cache']);
    expect(parseDiags(chk.stdout).some(d => d.code === 'W514')).toBe(true);

    const normal = runCli(ws, ['test', '--json']);
    expect(normal.status).toBe(0);
    const normalDiags = parseDiags(normal.stdout);
    expect(normalDiags.some(d => d.code === 'W514' || d.code === 'W515')).toBe(false);
    expect(normalDiags.some(d => d.severity === 'warning')).toBe(true);

    const quietJson = runCli(ws, ['test', '--json', '--quiet-warnings']);
    expect(quietJson.status).toBe(0);
    expect(parseDiags(quietJson.stdout)).toEqual([]);

    const quietHuman = runCli(ws, ['test', '--quiet-warnings']);
    expect(quietHuman.status).toBe(0);
    expect(quietHuman.stderr).not.toContain('warning W');
    expect(quietHuman.stdout).toContain('ok');
  });
});

describe('0.8.10 Workstream C — constrained String generators (format & sample)', () => {
  test('rejects invalid format, non-list/empty sample, and non-conforming sample/literal with E205', () => {
    const check = (src: string) => {
      const p = parse(src, 'a.canon');
      expect(p.diagnostics).toEqual([]);
      return checkProgram([{ file: 'a.canon', ast: p.ast! }]).diagnostics;
    };

    const badFmt = check(`canon 0.8\narea a\nrule f(x: String(format: bogus_fmt)) -> Bool because "x." = true\n`);
    expect(badFmt.some(d => d.code === 'E205')).toBe(true);

    const emptySample = check(`canon 0.8\narea a\nrule f(x: String(sample: [])) -> Bool because "x." = true\n`);
    expect(emptySample.some(d => d.code === 'E205')).toBe(true);

    const badSample = check(
      `canon 0.8\narea a\nrule f(x: String(format: iana_timezone, sample: ["Not/A_Zone"])) -> Bool because "x." = true\n`,
    );
    expect(badSample.some(d => d.code === 'E205')).toBe(true);

    const badLit = check(`canon 0.8\narea a\nrule f() -> String(format: iana_timezone) because "x." = "bad tz!"\n`);
    expect(badLit.some(d => d.code === 'E205')).toBe(true);

    const okSample = check(
      `canon 0.8\narea a\nrule f(x: String(sample: ["UTC", "Europe/Madrid"])) -> Bool because "Accepts valid sample pool strings." = true\n`,
    );
    expect(okSample.filter(d => d.severity === 'error')).toEqual([]);
  });

  test('imported tenancy states fuzz valid time zones in TS and Python live adapters', () => {
    const tenancySpec = `canon 0.8
area tenancy
entity Account { time_zone: String(format: iana_timezone) }
entity Tenant { time_zone: String(sample: ["UTC", "Europe/Madrid", "America/New_York"]) }
action open_account(tz: String(format: iana_timezone)) -> Account
  because "Opens an account."
{
  let a = create Account { time_zone: tz }
  return a
}
action open_tenant(tz: String(sample: ["UTC", "Europe/Madrid", "America/New_York"])) -> Tenant
  because "Opens a tenant."
{
  let t = create Tenant { time_zone: tz }
  return t
}
`;
    const ws = makeWs('tz-fuzz', {
      'canon.toml': `[project]\nspec_version = "0.8"\nspecs_dir = "specs"\ntarget = "typescript"\n[verification]\nfc_runs = 20\n`,
      'tsconfig.json': JSON.stringify({
        compilerOptions: { target: 'ES2022', module: 'ESNext', moduleResolution: 'bundler', strict: true },
      }),
      'specs/tenancy.canon': tenancySpec,
      'specs/app.canon': `canon 0.8
area app
  reads tenancy
  binds adapter live_ts for typescript = "../tests/app.adapter.ts"::liveAdapter
  binds adapter live_py for python = "../tests/app_ad.py"::live_adapter

action touch_tz() -> Bool
  because "Checks imported time zones."
{
  return true
}
`,
      'tests/app.adapter.ts': `const allowed = new Set(['UTC', 'Europe/Madrid', 'America/New_York']);
function checkTz(tz: string): void {
  if (!tz) throw new Error('Empty time zone');
  new Intl.DateTimeFormat('en-US', { timeZone: tz });
}
export const liveAdapter = {
  name: 'live_ts',
  init() { return {}; },
  hydrate(state: { imported: { tenancy: { entities: { Account: Map<string, { time_zone: string }>; Tenant: Map<string, { time_zone: string }> } } } }) {
    for (const [, row] of state.imported.tenancy.entities.Account) checkTz(row.time_zone);
    for (const [, row] of state.imported.tenancy.entities.Tenant) {
      if (!allowed.has(row.time_zone)) throw new Error('Unexpected tenant tz: ' + row.time_zone);
    }
    return {};
  },
  step() { return { action: 'touch_tz', result: true }; },
};
`,
      'tests/app_ad.py': `import zoneinfo
ALLOWED = {"UTC", "Europe/Madrid", "America/New_York"}
class _Ad:
    name = "live_py"
    def init(self, atoms, handles, imported=None): return {}
    def hydrate(self, state, handles):
        ten = state["imported"]["tenancy"]["entities"]
        for row in ten["Account"].values():
            tz = row["time_zone"]
            if not tz: raise ValueError("Empty time zone")
            zoneinfo.ZoneInfo(tz)
        for row in ten["Tenant"].values():
            if row["time_zone"] not in ALLOWED: raise ValueError("Unexpected tenant tz: " + repr(row["time_zone"]))
        return {}
    def step(self, driver, call, handles): return {"action": "touch_tz", "result": True}
live_adapter = _Ad()
`,
    });

    const tsRes = runCli(ws, ['test', '--json', '--target', 'typescript', '--area', 'app', '--runs', '15']);
    expect(tsRes.status).toBe(0);

    const pyRes = runCli(ws, ['test', '--json', '--target', 'python', '--area', 'app', '--runs', '15']);
    expect(pyRes.status).toBe(0);
  });

  test('ts-app and python-app decoders validate all built-in String formats including valid values outside default samples', () => {
    const ws = makeWs('fmt-codegen', {
      'canon.toml': `[project]\nspec_version = "0.8"\nspecs_dir = "specs"\n`,
      'specs/fmts.canon': `canon 0.8
area fmts
pub record Payload {
  tz: String(format: iana_timezone),
  d: String(format: iso_date),
  id: String(format: uuid),
  mail: String(format: email),
  slug: String(format: slug),
}
pub rule echo(p: Payload) -> Payload because "Echoes payload." = p
`,
    });

    const cgTs = runCli(ws, ['codegen', '--target', 'ts', '--features', 'app', '--out-dir', 'out/ts']);
    expect(cgTs.status).toBe(0);
    const cgPy = runCli(ws, ['codegen', '--target', 'python', '--features', 'app', '--out-dir', 'out/py']);
    expect(cgPy.status).toBe(0);

    const tsContract = join(ws, 'out/ts/fmts.contract.gen.ts');
    expect(readFileSync(tsContract, 'utf8')).toContain('checkStringFormat');
    const tsCheck = spawnSync(
      'bun',
      [
        '-e',
        `import { decodePayload } from ${JSON.stringify(tsContract)};
const good = decodePayload({ tz: 'Pacific/Auckland', d: '2024-02-29', id: '550e8400-e29b-41d4-a716-446655440000', mail: 'a@b.io', slug: 'ok-1' });
if (!good.ok) throw new Error('Expected good payload ok: ' + JSON.stringify(good));
const badTz = decodePayload({ tz: 'Not/Real_Zone', d: '2024-02-29', id: '550e8400-e29b-41d4-a716-446655440000', mail: 'a@b.io', slug: 'ok-1' });
const badDate = decodePayload({ tz: 'UTC', d: '2025-02-29', id: '550e8400-e29b-41d4-a716-446655440000', mail: 'a@b.io', slug: 'ok-1' });
const badUuid = decodePayload({ tz: 'UTC', d: '2025-01-01', id: 'nope', mail: 'a@b.io', slug: 'ok-1' });
const badMail = decodePayload({ tz: 'UTC', d: '2025-01-01', id: '550e8400-e29b-41d4-a716-446655440000', mail: 'bad', slug: 'ok-1' });
const badSlug = decodePayload({ tz: 'UTC', d: '2025-01-01', id: '550e8400-e29b-41d4-a716-446655440000', mail: 'a@b.io', slug: 'BAD SLUG' });
if (badTz.ok || badDate.ok || badUuid.ok || badMail.ok || badSlug.ok) throw new Error('Expected invalid formats rejected');
console.log('TS_OK');`,
      ],
      { encoding: 'utf8' },
    );
    expect(tsCheck.stdout.trim()).toBe('TS_OK');

    const pyContract = join(ws, 'out/py/fmts_contract.py');
    const pyCheck = spawnSync(
      'python3',
      [
        '-c',
        `import importlib.util, sys
spec = importlib.util.spec_from_file_location("fmts_contract", ${JSON.stringify(pyContract)})
m = importlib.util.module_from_spec(spec); sys.modules["fmts_contract"] = m; spec.loader.exec_module(m)
good = m.decode_payload({"tz": "Pacific/Auckland", "d": "2024-02-29", "id": "550e8400-e29b-41d4-a716-446655440000", "mail": "a@b.io", "slug": "ok-1"})
assert good.ok, good
for k, v in [("tz", "Not/Real_Zone"), ("d", "2025-02-29"), ("id", "nope"), ("mail", "bad"), ("slug", "BAD SLUG")]:
    d = {"tz": "UTC", "d": "2025-01-01", "id": "550e8400-e29b-41d4-a716-446655440000", "mail": "a@b.io", "slug": "ok-1"}
    d[k] = v
    assert not m.decode_payload(d).ok, (k, v)
print("PY_OK")`,
      ],
      { encoding: 'utf8' },
    );
    expect(pyCheck.stdout.trim()).toBe('PY_OK');
  });
});

describe('0.8.10 Workstream D — scoped no_cycles and barrel', () => {
  test('parses shorthand, table, and multi-rule barrel/no_cycles and rejects invalid configs', () => {
    const cfg = parseCanonConfig(`[project]
spec_version = "0.8"
[boundaries]
no_cycles = { folders = ["src/core/"], except = ["src/core/legacy/"] }
barrel = [
  { file = "index.ts", folders = ["src/features/"], except = ["src/bootstrap.ts"] },
  { file = "__init__.py", folders = ["pkg/"] },
]
`);
    expect(cfg.boundaries.no_cycles).toBe(true);
    expect(cfg.boundaries.no_cycles_rule).toEqual({ folders: ['src/core/'], except: ['src/core/legacy/'] });
    expect(cfg.boundaries.barrel_rules?.length).toBe(2);

    expect(() => parseCanonConfig(`[project]\nspec_version = "0.8"\n[boundaries]\nno_cycles = { unknown = [] }\n`)).toThrow(
      CanonConfigError,
    );
    expect(() => parseCanonConfig(`[project]\nspec_version = "0.8"\n[boundaries]\nbarrel = []\n`)).toThrow(CanonConfigError);
    expect(() => parseCanonConfig(`[project]\nspec_version = "0.8"\n[boundaries]\nbarrel = { folders = ["src/"] }\n`)).toThrow(
      CanonConfigError,
    );
    expect(() => parseCanonConfig(`[project]\nspec_version = "0.8"\n[boundaries]\nbarrel = { file = "a/index.ts" }\n`)).toThrow(
      CanonConfigError,
    );
  });

  test('TS scoped no_cycles and barrel enforce folders/except and multi-rule barrels', () => {
    const ws = makeWs('bnd-ts', {
      'canon.toml': `[project]
spec_version = "0.8"
specs_dir = "specs"
target = "typescript"

[boundaries]
no_cycles = { folders = ["src/core/"], except = ["src/core/legacy/"] }
barrel = [
  { file = "index.ts", folders = ["src/features/"], except = ["src/allowed.ts"] },
]
`,
      'tsconfig.json': JSON.stringify({
        compilerOptions: { target: 'ES2022', module: 'ESNext', moduleResolution: 'bundler', strict: true },
      }),
      'specs/app.canon': `canon 0.8\narea app\nrule ok() -> Bool because "Ok." = true\n`,
      // Cycle inside scoped folder -> E516
      'src/core/a.ts': `import { b } from './b.ts';\nexport const a = () => b();\n`,
      'src/core/b.ts': `import { a } from './a.ts';\nexport const b = () => a();\n`,
      // Cycle inside except -> allowed
      'src/core/legacy/x.ts': `import { y } from './y.ts';\nexport const x = () => y();\n`,
      'src/core/legacy/y.ts': `import { x } from './x.ts';\nexport const y = () => x();\n`,
      // Cycle outside folders -> allowed
      'src/ui/p.ts': `import { q } from './q.ts';\nexport const p = () => q();\n`,
      'src/ui/q.ts': `import { p } from './p.ts';\nexport const q = () => p();\n`,
      // Barrel inside src/features/auth -> E517 on src/bad.ts, allowed on src/allowed.ts
      'src/features/auth/index.ts': `export { login } from './impl.ts';\n`,
      'src/features/auth/impl.ts': `export const login = () => true;\n`,
      'src/bad.ts': `import { login } from './features/auth/impl.ts';\nexport const run = () => login();\n`,
      'src/allowed.ts': `import { login } from './features/auth/impl.ts';\nexport const run = () => login();\n`,
      // Barrel outside src/features -> allowed
      'src/other/index.ts': `export { helper } from './impl.ts';\n`,
      'src/other/impl.ts': `export const helper = () => 1;\n`,
      'src/other_user.ts': `import { helper } from './other/impl.ts';\nexport const use = () => helper();\n`,
    });

    const out = runCli(ws, ['check', '--json', '--no-cache']);
    const diags = parseDiags(out.stdout);
    const e516 = diags.filter(d => d.code === 'E516');
    const e517 = diags.filter(d => d.code === 'E517');
    expect(out.status).toBe(1);
    expect(e516.length).toBeGreaterThanOrEqual(1);
    expect(e516.every(d => d.file.startsWith('src/core/') && !d.file.startsWith('src/core/legacy/'))).toBe(true);
    expect(e517.length).toBe(1);
    expect(e517[0]!.file).toBe('src/bad.ts');
  });

  test('Python scoped no_cycles and barrel match TS semantics', () => {
    const ws = makeWs('bnd-py', {
      'canon.toml': `[project]
spec_version = "0.8"
specs_dir = "specs"
target = "python"

[boundaries]
no_cycles = { folders = ["pkg/core/"], except = ["pkg/core/legacy/"] }
barrel = { file = "__init__.py", folders = ["pkg/features/"], except = ["pkg/allowed.py"] }
`,
      'specs/app.canon': `canon 0.8\narea app\nrule ok() -> Bool because "Ok." = true\n`,
      'pkg/core/a.py': `from . import b\n`,
      'pkg/core/b.py': `from . import a\n`,
      'pkg/core/legacy/x.py': `from . import y\n`,
      'pkg/core/legacy/y.py': `from . import x\n`,
      'pkg/ui/p.py': `from . import q\n`,
      'pkg/ui/q.py': `from . import p\n`,
      'pkg/features/auth/__init__.py': `from .impl import login\n`,
      'pkg/features/auth/impl.py': `def login(): return True\n`,
      'pkg/bad.py': `from pkg.features.auth.impl import login\n`,
      'pkg/allowed.py': `from pkg.features.auth.impl import login\n`,
      'pkg/other/__init__.py': `from .impl import helper\n`,
      'pkg/other/impl.py': `def helper(): return 1\n`,
      'pkg/other_user.py': `from pkg.other.impl import helper\n`,
    });

    const out = runCli(ws, ['check', '--json', '--no-cache']);
    const diags = parseDiags(out.stdout);
    const e516 = diags.filter(d => d.code === 'E516');
    const e517 = diags.filter(d => d.code === 'E517');
    expect(out.status).toBe(1);
    expect(e516.length).toBeGreaterThanOrEqual(1);
    expect(e516.every(d => d.file.startsWith('pkg/core/') && !d.file.startsWith('pkg/core/legacy/'))).toBe(true);
    expect(e517.length).toBe(1);
    expect(e517[0]!.file).toBe('pkg/bad.py');
  });
});
