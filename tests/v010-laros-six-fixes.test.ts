import { describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { analyzeCanonSpecHygiene, checkProgram, parse, parseCanonConfig } from '../src/core/index.ts';
import type { EmittedFile } from '../src/core/emitter.ts';
import { analyzePythonHygiene } from '../src/targets/python/analyzer.ts';
import { analyzeRustHygiene } from '../src/targets/rust/hygiene.ts';
import { analyzeTsHygiene } from '../src/targets/ts/index.ts';
import { generateTsAdapterProgram } from '../src/targets/ts/adapter-emitter.ts';

const ROOT = resolve(import.meta.dirname, '..');
const DIST_BIN = join(ROOT, 'dist', 'cli', 'bin.js');

function checkSpec(files: readonly { file: string; source: string }[]) {
  const inputs = files.map(f => {
    const p = parse(f.source, f.file, { checkFileName: false });
    if (!p.ast || p.diagnostics.some(d => d.severity === 'error')) {
      throw new Error(`Parse failed in ${f.file}: ${p.diagnostics.map(d => `${d.code}: ${d.message}`).join('; ')}`);
    }
    return { file: f.file, ast: p.ast };
  });
  const checked = checkProgram(inputs, { skipRuntimeChecks: true });
  const errs = checked.diagnostics.filter(d => d.severity === 'error');
  if (!checked.program || errs.length > 0) {
    throw new Error(`Check failed: ${errs.map(d => `${d.code}: ${d.message}`).join('; ')}`);
  }
  return checked.program;
}

function writeTree(root: string, files: Record<string, string>): void {
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(root, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content, 'utf8');
  }
}

function writeEmitted(root: string, files: readonly EmittedFile[]): void {
  for (const f of files) {
    const abs = join(root, f.path);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, f.content, 'utf8');
  }
}

describe('Canon 0.10.0 six upstream Laros fixes', () => {
  test('Issue 1: create<Area>SpecAdapter translates renamed enum & subset wire values across step, query, hydrate, and project', async () => {
    const program = checkSpec([
      {
        file: 'routing.canon',
        source: `
canon 1.0
area routing
  codec with { enum_variants: { pmr_none: "none", pmr_write: "write", pmr_rotate_key: "rotateKey" } }

pub enum PlannedMemberRoute = pmr_none | pmr_write | pmr_rotate_key
  subset MemberCommand = pmr_write | pmr_rotate_key

entity Cmd bound 8 {
  var route: PlannedMemberRoute = pmr_none
}

state {
  var last: PlannedMemberRoute = pmr_none
  var win: Interval<PlannedMemberRoute> = interval_of(pmr_none, pmr_none)
}

query get_last() -> PlannedMemberRoute
  because "Returns the most recent route applied."
{
  return state.last
}

query get_win() -> Interval<PlannedMemberRoute>
  because "Returns the active route interval."
{
  return state.win
}

action apply_cmd(cmd: MemberCommand, rng: Interval<PlannedMemberRoute>) -> PlannedMemberRoute
  because "Records the chosen member command route."
{
  let c = create Cmd { route: cmd }
  state.last := cmd
  state.win := rng
  return cmd
}
`,
      },
    ]);

    const emitted = generateTsAdapterProgram(program, { codegen: { int: 'number' } });
    const dir = mkdtempSync(join(tmpdir(), 'canon-laros-i1-'));
    try {
      writeEmitted(dir, emitted);
      const harness = `
import { createRoutingSpecAdapter, type EntityHandle } from './routing.adapter.canon.ts';

interface Driver {
  seenHydrateState: string | null;
  seenHydrateWin: { start: string; end: string } | null;
  seenHydrateRow: string | null;
  seenStepArg: string | null;
  seenStepWin: { start: string; end: string } | null;
  last: 'none' | 'write' | 'rotateKey';
  win: { start: 'none' | 'write' | 'rotateKey'; end: 'none' | 'write' | 'rotateKey' };
  rows: Map<string, { route: 'none' | 'write' | 'rotateKey' }>;
}

export async function run() {
  const driver: Driver = {
    seenHydrateState: null,
    seenHydrateWin: null,
    seenHydrateRow: null,
    seenStepArg: null,
    seenStepWin: null,
    last: 'none',
    win: { start: 'none', end: 'none' },
    rows: new Map(),
  };
  const adapter = createRoutingSpecAdapter<Driver>({
    name: 'routing-wire',
    init() { return driver; },
    hydrate(d, wireState, handles) {
      d.seenHydrateState = wireState.state.last;
      d.seenHydrateWin = { start: wireState.state.win.start, end: wireState.state.win.end };
      const firstRow = [...wireState.entities.Cmd.values()][0];
      d.seenHydrateRow = firstRow ? firstRow.route : null;
      d.last = wireState.state.last;
      d.win = { start: wireState.state.win.start, end: wireState.state.win.end };
      let idx = 1;
      for (const [h, row] of wireState.entities.Cmd) {
        const rid = 'r-' + String(idx++);
        d.rows.set(rid, { route: row.route });
        handles.bind(h, rid);
      }
    },
    actions: {
      apply_cmd(d, args) {
        d.seenStepArg = args.cmd;
        d.seenStepWin = { start: args.rng.start, end: args.rng.end };
        d.last = args.cmd;
        d.win = { start: args.rng.start, end: args.rng.end };
        d.rows.set('r-new', { route: args.cmd });
        return args.cmd;
      },
    },
    queries: {
      get_last(d) {
        return d.last;
      },
      get_win(d) {
        return { start: d.win.start, end: d.win.end };
      },
    },
    project(d, handles) {
      const m = new Map<EntityHandle<'Cmd'>, { route: 'none' | 'write' | 'rotateKey' }>();
      for (const [rid, row] of d.rows) {
        const h = handles.toSpec('Cmd', rid) as EntityHandle<'Cmd'> | undefined;
        if (h !== undefined) m.set(h, { ...row });
      }
      return { entities: { Cmd: m }, state: { last: d.last, win: { start: d.win.start, end: d.win.end } } };
    },
  });

  const bound = new Map<string, string>();
  const hInit = {
    bind(specH: string, realId: string) { bound.set(specH, realId); },
    toReal(specH: string) { return bound.get(specH); },
    toSpec(_ent: string, realId: string) { for (const [k, v] of bound) if (v === realId) return k; return undefined; },
  };

  const hydrated = await adapter.hydrate!(
    {
      atoms: {},
      entities: { Cmd: new Map([['Cmd#1' as EntityHandle<'Cmd'>, { route: 'pmr_write' as any }]]) },
      state: { last: 'pmr_write' as any, win: { start: 'pmr_none' as any, end: 'pmr_write' as any } },
    },
    hInit,
  );
  const stepOut = await adapter.step(
    hydrated,
    { action: 'apply_cmd', args: { cmd: 'pmr_rotate_key' as any, rng: { start: 'pmr_write' as any, end: 'pmr_rotate_key' as any } } },
    { created: (_e, rid) => rid, toReal: h => h, toSpec: () => undefined },
  );
  const queryOut = await adapter.query!(
    hydrated,
    { query: 'get_last', args: {} },
    { toReal: h => h, toSpec: () => undefined },
  );
  const winOut = await adapter.query!(
    hydrated,
    { query: 'get_win', args: {} },
    { toReal: h => h, toSpec: () => undefined },
  );
  const projOut = await adapter.project!(hydrated, hInit);
  const projRow = [...projOut.entities.Cmd.values()][0] as { route: string };

  return {
    seenHydrateState: driver.seenHydrateState,
    seenHydrateWin: driver.seenHydrateWin,
    seenHydrateRow: driver.seenHydrateRow,
    seenStepArg: driver.seenStepArg,
    seenStepWin: driver.seenStepWin,
    stepOut,
    queryOut,
    winOut,
    projLast: projOut.state.last,
    projWin: projOut.state.win,
    projRowRoute: projRow.route,
  };
}
`;
      writeFileSync(join(dir, 'harness.ts'), harness, 'utf8');
      const mod = await import(pathToFileURL(join(dir, 'harness.ts')).href);
      const res = await mod.run();
      expect(res.seenHydrateState).toBe('write');
      expect(res.seenHydrateWin).toEqual({ start: 'none', end: 'write' });
      expect(res.seenHydrateRow).toBe('write');
      expect(res.seenStepArg).toBe('rotateKey');
      expect(res.seenStepWin).toEqual({ start: 'write', end: 'rotateKey' });
      expect(res.stepOut).toEqual({ action: 'apply_cmd', result: 'pmr_rotate_key' });
      expect(res.queryOut).toEqual({ query: 'get_last', result: 'pmr_rotate_key' });
      expect(res.winOut).toEqual({ query: 'get_win', result: { start: 'pmr_write', end: 'pmr_rotate_key' } });
      expect(res.projLast).toBe('pmr_rotate_key');
      expect(res.projWin).toEqual({ start: 'pmr_write', end: 'pmr_rotate_key' });
      expect(res.projRowRoute).toBe('pmr_write');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('Issue 2: W514 skips conventional *.generated.{ts,py,rs} files while flagging normal files', () => {
    const program = checkSpec([{ file: 'gen_ex.canon', source: 'canon 1.0\narea gen_ex\npub rule id(x: Int) -> Int because "Id." = x\n' }]);
    const cfg = parseCanonConfig(`[project]\n[hygiene]\npreset = "full"\nmax_code_lines = 600\n`);
    const ws = mkdtempSync(join(tmpdir(), 'canon-laros-i2-'));
    try {
      const tsLines = Array.from({ length: 700 }, (_, i) => `export const c${i} = ${i};`).join('\n') + '\n';
      const pyLines = Array.from({ length: 700 }, (_, i) => `c${i} = ${i}`).join('\n') + '\n';
      const rsLines = Array.from({ length: 700 }, (_, i) => `pub const C${i}: i64 = ${i};`).join('\n') + '\n';

      const tsW514 = analyzeTsHygiene({
        program,
        config: cfg,
        workspaceRoot: ws,
        files: [
          { path: 'src/ucum-essence.generated.ts', content: tsLines },
          { path: 'src/real.ts', content: tsLines },
        ],
      }).filter(d => d.code === 'W514');
      expect(tsW514.some(d => d.file.includes('ucum-essence.generated.ts'))).toBe(false);
      expect(tsW514.some(d => d.file.includes('real.ts'))).toBe(true);

      const pyW514 = analyzePythonHygiene({
        program,
        config: cfg,
        workspaceRoot: ws,
        files: [
          { path: 'src/foo.generated.py', content: pyLines },
          { path: 'src/real.py', content: pyLines },
        ],
      }).filter(d => d.code === 'W514');
      expect(pyW514.some(d => d.file.includes('foo.generated.py'))).toBe(false);
      expect(pyW514.some(d => d.file.includes('real.py'))).toBe(true);

      const rsW514 = analyzeRustHygiene({
        program,
        config: cfg,
        workspaceRoot: ws,
        files: [
          { path: 'src/bar.generated.rs', content: rsLines },
          { path: 'src/real.rs', content: rsLines },
        ],
      }).filter(d => d.code === 'W514');
      expect(rsW514.some(d => d.file.includes('bar.generated.rs'))).toBe(false);
      expect(rsW514.some(d => d.file.includes('real.rs'))).toBe(true);
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  test('Issue 3: W532 excludes given setup lines from max_example_lines while flagging step/expect-heavy examples', () => {
    const givens = Array.from({ length: 108 }, (_, i) => `  given r${i} = create Row { n: ${i} }`).join('\n');
    const heavySteps = Array.from({ length: 88 }, (_, i) => `  let v${i} = ${i}`).join('\n');
    const src = [
      'canon 1.0',
      'area ex_given',
      'entity Row bound 200 { n: Int }',
      'state { ok: Bool = true }',
      'action ping() -> Bool because "Ping." { return true }',
      `example "large given setup" because "110 given lines + 8 body lines." {\n${givens}\n  step a = ping()\n  expect a == true\n}`,
      `example "bloated body" because "Over 80 non-given lines." {\n${heavySteps}\n  step b = ping()\n  expect b == true\n}`,
    ].join('\n\n');
    const program = checkSpec([{ file: 'ex_given.canon', source: src }]);
    const cfg = parseCanonConfig(`[project]\n[hygiene]\npreset = "full"\n\n[hygiene.specs]\nmax_example_lines = 80\nmax_example_steps = 15\n`);
    const w532 = analyzeCanonSpecHygiene(program, cfg, new Map([['ex_given.canon', src]])).filter(d => d.code === 'W532');
    expect(w532.some(d => d.message.includes('large given setup'))).toBe(false);
    expect(w532.some(d => d.message.includes('bloated body'))).toBe(true);
  });

  test('Issue 4 (a–d): W536 resolves direct workspace packages, #subpath imports, HTML/Adonis entrypoints, DOM/Lit classes, and contract_allowlist', () => {
    const program = checkSpec([
      {
        file: 'cfg.canon',
        source: `canon 1.0\narea cfg\npub record CfgRec { host: String\n port: Int\n tls: Bool\n timeout: Int\n retries: Int }\n`,
      },
    ]);
    const cfg = parseCanonConfig(`[project]\n[hygiene]\npreset = "full"\n\n[hygiene.clones]\ncontract_allowlist = ["src/twin.ts::LocalCfgDto|cfg::CfgRec"]\n`);
    const ws = mkdtempSync(join(tmpdir(), 'canon-laros-i4-'));
    try {
      const files: Record<string, string> = {
        'package.json': JSON.stringify({ name: 'root-ws', imports: { '#root/*': './dist/*.js' } }),
        'src/root-util.ts': `export function rootUtil(x: number): number { return x * 2; }\n`,
        'src/package.json': JSON.stringify({ name: 'laros', exports: { './core': './core/index.ts' } }),
        'src/core/index.ts': `import { rootUtil } from '#root/root-util.js';\nexport function coreHelper(x: number): number { return rootUtil(x) + 1; }\n`,
        'shells/server/package.json': JSON.stringify({
          name: 'laros-server',
          imports: { '#services/*': './app/services/*.js', '#start/*': './start/*.js' },
          scripts: { start: 'bun bin/server.ts' },
        }),
        'shells/server/bin/server.ts': `import { bill } from '#services/billing.js';\nconsole.log(bill(1));\n`,
        'shells/server/app/services/billing.ts': `import { coreHelper } from 'laros/core';\nexport function bill(x: number): number { return coreHelper(x); }\n`,
        'shells/server/adonisrc.ts': `export const providers = [() => import('#start/routes')];\n`,
        'shells/server/start/routes.ts': `export function registerRoutes(): string { return 'ok'; }\n`,
        'shells/client/index.html': `<!doctype html><script type="module" src="/src/main.ts"></script>\n`,
        'shells/client/src/main.ts': `export function boot(): string { return 'ready'; }\n`,
        'shells/client/src/ui.ts':
          [
            `export class LarosPrimitiveElement extends LitElement { value = ''; disabled = false; name = ''; label = ''; role = ''; }`,
            `export class LarosCheckboxElement extends LarosPrimitiveElement { value = ''; disabled = false; name = ''; label = ''; role = ''; checked = false; }`,
            `export class LarosSwitchElement extends LarosPrimitiveElement { value = ''; disabled = false; name = ''; label = ''; role = ''; checked = false; }`,
          ].join('\n') + '\n',
        'src/twin.ts': `export interface LocalCfgDto { host: string; port: number; tls: boolean; timeout: number; retries: number; }\n`,
      };
      writeTree(ws, files);
      const inputs = Object.entries(files).map(([path, content]) => ({ path, content }));
      const w536 = analyzeTsHygiene({ program, config: cfg, workspaceRoot: ws, files: inputs }).filter(d => d.code === 'W536');
      expect(w536.map(d => `${d.file}: ${d.message}`)).toEqual([]);
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  test('Issue 5: W529 treats non-pub record types referenced in binds fn signatures as live roots', () => {
    const src = [
      'canon 1.0',
      'area mask',
      '  binds fn effective_mask_names_ts(vaults: List<VaultMaskRow>) -> Int = "src/mask.ts"::effectiveMaskNames',
      'record VaultMaskRow {',
      '  name: String',
      '  active: Bool',
      '}',
    ].join('\n');
    const program = checkSpec([{ file: 'mask.canon', source: src }]);
    const cfg = parseCanonConfig(`[project]\n[hygiene]\npreset = "full"\n`);
    const w529 = analyzeCanonSpecHygiene(program, cfg, new Map([['mask.canon', src]])).filter(d => d.code === 'W529');
    expect(w529.map(d => d.message)).toEqual([]);
  });

  test('Issue 6: node dist/cli/bin.js check falls back cleanly when node_modules/@laros/celo has no dist/', () => {
    const ws = mkdtempSync(join(tmpdir(), 'canon-laros-i6-'));
    try {
      writeTree(ws, {
        'package.json': JSON.stringify({ name: 'tmp-monorepo', private: true }),
        'canon.toml': `[project]\nspec_version = "1.0"\nspecs_dir = "specs"\n[hygiene.secrets]\nenabled = true\n`,
        'specs/demo.canon': `canon 1.0\narea demo\npub rule id(x: Int) -> Int because "Id." = x\n`,
        'src/app.ts': `export const hello = 'world';\n`,
        'node_modules/@laros/celo/package.json': JSON.stringify({
          name: '@laros/celo',
          type: 'module',
          exports: { './ci': { bun: './src/ci/index.ts', default: './dist/ci/index.js' } },
        }),
        'node_modules/@laros/celo/src/ci/index.ts': `export const scanFiles = (): unknown[] => [];\nexport const checkForbiddenPath = (): string | null => null;\n`,
      });
      const out = execFileSync('node', [DIST_BIN, 'check', '--no-cache', '--json'], { cwd: ws, encoding: 'utf8' });
      expect(JSON.parse(out)).toEqual([]);
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  }, 30_000);
});
