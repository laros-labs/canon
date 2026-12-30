import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { OracleModuleLike } from '../src/core/adapter-step.ts';
import { checkProgram } from '../src/core/checker.ts';
import { parseCanonConfig } from '../src/core/config.ts';
import type { EmittedFile } from '../src/core/emitter.ts';
import { parse } from '../src/core/parser.ts';
import { generateOracleCode } from '../src/targets/ts/emitter.ts';
import { compileTsFamily } from '../src/targets/ts/family.ts';
import { runLawObligations } from '../src/targets/ts/law-obligations-runner.ts';
import type { AreaRunnerContext, LoadedBoundAdapter } from '../src/targets/ts/runner-types.ts';
import { runTsGeneratedModule } from './consolidation/observation-runner.ts';

const REPO_ROOT = resolve(import.meta.dirname, '..');

function compileSpecs(files: readonly { readonly file: string; readonly source: string }[]) {
  const inputs = files.map(f => {
    const res = parse(f.source, f.file, { checkFileName: false });
    expect(
      res.diagnostics.filter(d => d.severity === 'error'),
      res.diagnostics.map(d => `${d.code}:${d.message}`).join('\n'),
    ).toHaveLength(0);
    return { file: f.file, ast: res.ast! };
  });
  const checked = checkProgram(inputs, { skipRuntimeChecks: true });
  expect(
    checked.diagnostics.filter(d => d.severity === 'error'),
    checked.diagnostics.map(d => `${d.code}:${d.message}`).join('\n'),
  ).toHaveLength(0);
  return checked.program;
}

const toRec = (files: readonly EmittedFile[]): Record<string, string> => Object.fromEntries(files.map(f => [f.path, f.content]));

describe('v0.9 Laros dogfood fixes (P0-1..P2-3)', () => {
  test('P0-1: NamedExclWireSchema.parse closes into app rule checkNamed and emits WireSchema/Codec JSDoc', () => {
    const src = `
canon 1.0
area p01 codec with { temporal: "iso_string" }
pub type NamedExcl = | by_tag { tag: String } | by_id { id: Int }
  codec with { union_style: "tagged", tag_field: "kind" }
pub rule check_named(v: NamedExcl) -> Bool because "Returns true for non-empty tag or positive id."
  = match v {
    | by_tag { tag: let t } => len(t) > 0
    | by_id { id: let n } => n > 0
  }
`;
    const program = compileSpecs([{ file: 'p01.canon', source: src }]);
    const emitted = compileTsFamily(program, { features: ['app', 'validator'], codegen: { runtime: 'inline', file_suffix: '.canon.ts' } });
    const zodFile = emitted.find(f => f.path.endsWith('.zod.canon.ts'))!;
    const appFile = emitted.find(f => f !== zodFile && f.path.endsWith('.ts') && !f.path.endsWith('_runtime.canon.ts'))!;
    expect(zodFile.content).toContain('WireSchema');
    expect(zodFile.content).toContain('Codec');

    const res = runTsGeneratedModule(
      toRec(emitted),
      `
import { NamedExclWireSchema } from './${zodFile.path}';
import { check_named } from './${appFile.path}';
const a = NamedExclWireSchema.parse({ kind: 'by_tag', tag: 'alpha' });
const b = NamedExclWireSchema.parse({ kind: 'by_id', id: 7 });
console.log(JSON.stringify({ a: check_named(a as any), b: check_named(b as any) }));
`,
      { linkZod: true, checkDeclarations: true, runtime: 'bun' },
    );
    expect(res.tscOk, res.tscOutput).toBe(true);
    expect(res.runStatus, res.stderr).toBe(0);
    expect(res.parsed).toEqual({ a: true, b: true });
  });

  test('P0-2: app ISO timestamp decoder enforces explicit offset and valid calendar bounds', () => {
    const src = `
canon 1.0
area p02 codec with { temporal: "iso_string" }
pub record Stamp {
  at: Timestamp
}
`;
    const program = compileSpecs([{ file: 'p02.canon', source: src }]);
    const emitted = compileTsFamily(program, { features: ['app'], codegen: { runtime: 'inline', file_suffix: '.canon.ts' } });
    const appFile = emitted.find(f => f.path.endsWith('.ts') && !f.path.endsWith('_runtime.canon.ts'))!;
    const res = runTsGeneratedModule(
      toRec(emitted),
      `
import { decodeStamp } from './${appFile.path}';
const cases = {
  naive: decodeStamp({ at: '2025-01-01T00:00:00' }).ok,
  nonIso: decodeStamp({ at: 'Jan 1 2025' }).ok,
  feb30: decodeStamp({ at: '2025-02-30T00:00:00Z' }).ok,
  nonLeapFeb29: decodeStamp({ at: '2025-02-29T12:00:00Z' }).ok,
  leapFeb29: decodeStamp({ at: '2024-02-29T12:00:00Z' }).ok,
  utc: decodeStamp({ at: '2025-01-01T00:00:00Z' }).ok,
  offset: decodeStamp({ at: '2025-01-01T01:00:00+01:00' }).ok,
};
console.log(JSON.stringify(cases));
`,
      { checkDeclarations: true, runtime: 'bun' },
    );
    expect(res.tscOk, res.tscOutput).toBe(true);
    expect(res.runStatus, res.stderr).toBe(0);
    expect(res.parsed).toEqual({
      naive: false,
      nonIso: false,
      feb30: false,
      nonLeapFeb29: false,
      leapFeb29: true,
      utc: true,
      offset: true,
    });
  });

  test('P0-3: [reachable] search skips mid-example exRoots when bound adapter lacks hydrate()', async () => {
    const src = `
canon 1.0
area p03_no_hydrate
state {
  var phase: Int = 0
}
pub action advance() -> Unit because "Moves phase forward by one." {
  requires state.phase < 5
  state.phase := state.phase + 1
}
example "mid-state seed" because "Starts from phase 2." {
  step advance()
  step advance()
  expect state.phase == 2
}
law reaches_one [reachable] because "Reachable from init without hydrate." {
  for any step:
    (state.phase == 0 and next(state.phase) == 1) implies next(state.phase) > 0
}
`;
    const program = compileSpecs([{ file: 'p03_no_hydrate.canon', source: src }]);
    const area = program.areas.get('p03_no_hydrate')!;
    const tmp = mkdtempSync(join(tmpdir(), 'canon-p03-'));
    try {
      symlinkSync(resolve(REPO_ROOT, 'node_modules'), join(tmp, 'node_modules'));
      const oraclePath = join(tmp, 'p03_no_hydrate.oracle.ts');
      writeFileSync(oraclePath, generateOracleCode(area, program), 'utf8');
      const oracle = (await import(pathToFileURL(oraclePath).href)) as OracleModuleLike;
      const emptySpan = { start: { line: 1, col: 1, offset: 0 }, end: { line: 1, col: 1, offset: 0 } };
      const noHydrateAdapter: LoadedBoundAdapter = {
        specName: 'mem_no_hydrate',
        exportName: 'memAdapter',
        moduleSpec: './mem.ts',
        endpoint: { module: { value: './mem.ts', span: emptySpan }, exportName: { name: 'memAdapter', span: emptySpan }, span: emptySpan },
        adapter: {
          name: 'mem_no_hydrate',
          async init() {
            return { phase: 0n };
          },
          async step(d: { phase: bigint }) {
            d.phase += 1n;
            return { action: 'advance', result: undefined };
          },
          async project(d: { phase: bigint }) {
            return { entities: {}, state: { phase: d.phase } };
          },
        },
      };
      const ctx: AreaRunnerContext = {
        area,
        program,
        config: parseCanonConfig(''),
        workspaceRoot: tmp,
        oracle,
        oraclePath,
        outGenDir: tmp,
        boundAdapters: [noHydrateAdapter],
      };
      const res = await runLawObligations(ctx, { runs: 10, seed: 7 });
      expect(res.diagnostics).toEqual([]);
      expect(res.outcomes.some(o => o.status === 'covered')).toBe(true);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('P1-1: shared _runtime.canon.ts exports _dMap for Map<K, V> and passes strict tsc', () => {
    const src = `
canon 1.0
area p11_map
pub record Holder {
  entries: Map<String, Int>
}
`;
    const program = compileSpecs([{ file: 'p11_map.canon', source: src }]);
    const emitted = compileTsFamily(program, {
      features: ['app'],
      codegen: { runtime: 'shared', split: ['types'], file_suffix: '.canon.ts' },
    });
    const rt = emitted.find(f => f.path.endsWith('_runtime.canon.ts'))!;
    expect(rt.content).toContain('export function _dMap<K, V>(');
    const res = runTsGeneratedModule(
      toRec(emitted),
      `
import { decodeHolder } from './p11_map.types.canon.ts';
console.log(JSON.stringify(decodeHolder({ entries: [['a', 1], ['b', 2]] }).ok));
`,
      { checkDeclarations: true, runtime: 'bun' },
    );
    expect(res.tscOk, res.tscOutput).toBe(true);
    expect(res.runStatus, res.stderr).toBe(0);
    expect(res.parsed).toBe(true);
  });

  test('P1-2: union return type with refined payload compiles cleanly under strict tsc --declaration', () => {
    const src = `
canon 1.0
area p12_union
pub type PosInt = Int where self > 0
pub type Outcome = | ok_val(PosInt) | err_msg(String)
pub rule make_outcome(flag: Bool, x: PosInt) -> Outcome because "Builds Outcome union."
  = if flag then ok_val(x) else err_msg("non-positive")
`;
    const program = compileSpecs([{ file: 'p12_union.canon', source: src }]);
    const emitted = compileTsFamily(program, { features: ['app'], codegen: { runtime: 'inline', file_suffix: '.canon.ts' } });
    const appFile = emitted.find(f => f.path.endsWith('.ts') && !f.path.endsWith('_runtime.canon.ts'))!;
    const res = runTsGeneratedModule(
      toRec(emitted),
      `import { make_outcome } from './${appFile.path}';\nconsole.log(String(make_outcome(true, 5).kind));`,
      { checkDeclarations: true, runtime: 'bun' },
    );
    expect(res.tscOk, res.tscOutput).toBe(true);
    expect(res.runStatus, res.stderr).toBe(0);
    expect(res.tscOutput).not.toContain('TS2678');
    expect(res.tscOutput).not.toContain('TS2339');
  });

  test('P1-3: Set<Enum> with app+zod parenthesizes readonly ("day" | "month")[] under strict tsc', () => {
    const src = `
canon 1.0
area p13_set_enum
pub enum Granularity = day | month
pub record Window {
  units: Set<Granularity>
}
`;
    const program = compileSpecs([{ file: 'p13_set_enum.canon', source: src }]);
    const emitted = compileTsFamily(program, { features: ['app', 'validator'], codegen: { runtime: 'inline', file_suffix: '.canon.ts' } });
    const zodFile = emitted.find(f => f.path.endsWith('.zod.canon.ts'))!;
    expect(zodFile.content).toContain('readonly z.infer<typeof GranularityWireSchema>[]');
    const res = runTsGeneratedModule(
      toRec(emitted),
      `
import { WindowWireSchema } from './p13_set_enum.zod.canon.ts';
console.log(JSON.stringify(WindowWireSchema.parse({ units: ['day', 'month'] })));
`,
      { linkZod: true, checkDeclarations: true, runtime: 'bun' },
    );
    expect(res.tscOk, res.tscOutput).toBe(true);
    expect(res.runStatus, res.stderr).toBe(0);
  });

  test('P2-3: [codegen.ts.area_features] scopes zod emission per area keeping celo pure app only', () => {
    const cfg = parseCanonConfig(`
[project]
spec_version = "1.0"
[codegen.ts]
features = ["app", "validator"]
[codegen.ts.area_features]
celo = ["app"]
`);
    expect(cfg.codegen.ts?.area_features).toEqual({ celo: ['app'] });
    const program = compileSpecs([
      { file: 'celo.canon', source: `canon 1.0\narea celo\npub record SecretRef { key: String }\n` },
      { file: 'other.canon', source: `canon 1.0\narea other\npub record Item { name: String }\n` },
    ]);
    const emitted = compileTsFamily(program, {
      features: ['app', 'validator'],
      codegen: cfg.codegen.ts as unknown as Readonly<Record<string, unknown>>,
    });
    const paths = emitted.map(f => f.path);
    expect(paths.some(p => p.includes('celo') && p.includes('zod'))).toBe(false);
    expect(paths.some(p => p.includes('celo') && !p.includes('zod'))).toBe(true);
    expect(paths.some(p => p.includes('other') && p.includes('zod'))).toBe(true);
    for (const f of emitted.filter(x => x.path.includes('celo'))) {
      expect(f.content).not.toContain('zod');
    }
  });

  test('pub_only Zod omits unused private *Schema alias and passes tsc --strict --noUnusedLocals', () => {
    const src = `
canon 1.0
area p_zod_unused
record Helper {
  label: String
}
pub record PublicItem {
  helper: Helper
}
`;
    const program = compileSpecs([{ file: 'p_zod_unused.canon', source: src }]);
    const emitted = compileTsFamily(program, {
      features: ['validator'],
      codegen: { exports: 'pub_only', file_suffix: '.canon.ts', validator_file_suffix: '.zod.canon.ts' },
    });
    const zodFile = emitted.find(f => f.path.endsWith('.zod.canon.ts'))!;
    expect(zodFile.content).toContain('const HelperWireSchema =');
    expect(zodFile.content).not.toContain('const HelperSchema =');
    expect(zodFile.content).toContain('export const PublicItemSchema = PublicItemWireSchema;');

    const tmp = mkdtempSync(join(tmpdir(), 'canon-zod-unused-'));
    try {
      symlinkSync(join(REPO_ROOT, 'node_modules'), join(tmp, 'node_modules'));
      const filePath = join(tmp, 'p_zod_unused.zod.canon.ts');
      writeFileSync(filePath, zodFile.content, 'utf8');
      const tscBin = join(REPO_ROOT, 'node_modules', '.bin', 'tsc');
      const res = spawnSync(
        tscBin,
        [
          '--noEmit',
          '--strict',
          '--noUnusedLocals',
          '--target',
          'ES2022',
          '--module',
          'ESNext',
          '--moduleResolution',
          'bundler',
          '--skipLibCheck',
          filePath,
        ],
        { encoding: 'utf8' },
      );
      expect(res.status, `${res.stdout}\n${res.stderr}`).toBe(0);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
