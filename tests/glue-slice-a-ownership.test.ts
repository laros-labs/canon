import { describe, expect, test } from 'bun:test';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  checkProgram,
  diffPrograms,
  format,
  parse,
  parseCanonConfig,
  parseTaskContract,
  verifyTaskCodeScope,
  type CheckedFileInput,
  type SourceFileInput,
} from '../src/core/index.ts';
import { evaluateTaskEditTool } from '../src/core/hook-task.ts';
import {
  buildGlueOwnershipIndex,
  checkGlueOwnershipDiagnostics,
  matchGlueOwnershipForPath,
  normalizeGluePathInfo,
  normalizeGluePathSegments,
  ownershipPatternsOverlap,
} from '../src/core/glue/ownership-index.ts';
import {
  evaluateGluePackageImport,
  measurePythonBranchDepth,
  measureRustBranchDepth,
  packageMatchesRule,
  parsePythonImportedPackages,
} from '../src/core/glue/role-checks.ts';
import { computeTargetHygieneCacheKey } from '../src/cli/check-cache.ts';
import { makeRealPathResolver } from '../src/cli/task-git.ts';
import { liveCheckGlueBudget, liveCheckGluePackageImport, liveCheckOwnershipOverlap } from './dogfood-adapters/glue-ownership-binds.ts';
import { analyzePythonBoundaries } from '../src/targets/python/analyzer.ts';
import { analyzeRustBoundaries } from '../src/targets/rust/boundaries.ts';
import { analyzeTsBoundaries } from '../src/targets/ts/boundaries.ts';
import { analyzeTsHygiene } from '../src/targets/ts/hygiene.ts';

function parseAndCheck(files: readonly SourceFileInput[]) {
  const checked: CheckedFileInput[] = [];
  const diags = [];
  for (const f of files) {
    const p = parse(f.content, f.path);
    diags.push(...p.diagnostics);
    if (p.ast !== null) checked.push({ file: f.path, ast: p.ast });
  }
  const res = checkProgram(checked);
  diags.push(...res.diagnostics);
  return { program: res.program, diagnostics: diags };
}

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

describe('Host Glue Slice A: grammar, version, and contextual keywords', () => {
  test('accepts canon 1.0 and spec_version = "1.0" and round-trips owns glue byte-for-byte', () => {
    const cfg = parseCanonConfig('[project]\nspec_version = "1.0"\n');
    expect(cfg.project.spec_version).toBe('1.0');

    const src = [
      'canon 1.0',
      '',
      'area billing',
      '  owns code "src/domain/"',
      '  owns glue "src/infra/store/", "src/infra/ui/" implements store, port(io.Save), component(ui.Editor)',
      '',
      'pub enum Status = active | failed',
      '',
    ].join('\n');

    const parsed = parse(src, 'billing.canon');
    expect(parsed.diagnostics).toEqual([]);
    expect(parsed.ast).not.toBeNull();
    const formatted = format(parsed.ast!);
    expect(formatted).toBe(src);
  });

  test('rejects owns glue on fragment area with E101', () => {
    const src = 'canon 1.0\nfragment area billing\n  owns glue "src/infra/" implements store\n';
    const parsed = parse(src, 'billing_frag.canon');
    expect(parsed.diagnostics.some(d => d.code === 'E101')).toBe(true);
  });

  test('treats glue header words strictly as contextual identifiers (no E104)', () => {
    const src = [
      'canon 1.0',
      '',
      'area sample',
      '',
      'pub record GlueConfig {',
      '  glue: String',
      '  implements: String',
      '  store: String',
      '  externs: String',
      '  ffi: String',
      '  surface: String',
      '  port: String',
      '  component: String',
      '}',
      '',
      'pub rule pick_port(store: String, port: String, component: String) -> String',
      '  because "Contextual host-glue words remain legal identifiers."',
      '  = if len(store) > 0 then port else component',
      '',
    ].join('\n');

    const res = parseAndCheck([{ path: 'sample.canon', content: src }]);
    expect(res.diagnostics.filter(d => d.code === 'E104' || d.severity === 'error')).toEqual([]);
  });
});

describe('Host Glue Slice A: ownership index and E825 overlaps', () => {
  test('detects cross-area, code-vs-glue, and duplicate glue overlaps while allowing siblings and multi-role entries', () => {
    const files: SourceFileInput[] = [
      {
        path: 'billing.canon',
        content: [
          'canon 1.0',
          'area billing',
          '  owns code "src/billing/"',
          '  owns glue "src/billing/" implements store',
          '  owns glue "src/shared/io/" implements store, port(io.Save)',
          '  owns glue "src/shared/io/sub/" implements surface',
        ].join('\n'),
      },
      {
        path: 'ledger.canon',
        content: [
          'canon 1.0',
          'area ledger',
          '  owns glue "src/shared/io/" implements externs',
          '  owns glue "src/shared/iokit/" implements store',
        ].join('\n'),
      },
    ];
    const { program, diagnostics } = parseAndCheck(files);
    const e825 = diagnostics.filter(d => d.code === 'E825');
    expect(e825.length).toBeGreaterThanOrEqual(3);
    const idx = buildGlueOwnershipIndex(program);
    const extra = checkGlueOwnershipDiagnostics(idx);
    expect(extra.some(d => d.message.includes('iokit'))).toBe(false);
    expect(normalizeGluePathSegments('@app/temp/../ui', [['@app', 'app']])).toEqual(['app', 'ui']);
  });
});

describe('Host Glue Slice A: TS boundaries (E519, E826, E827) and budgets (W829)', () => {
  test('enforces E827 with barrel re-export tracking, explicit-ban precedence, and E519 satisfaction', () => {
    const spec: SourceFileInput = {
      path: 'specs/orders.canon',
      content: [
        'canon 1.0',
        'area orders',
        '  owns code "src/domain/"',
        '  owns glue "src/store/" implements store',
        '  owns glue "src/surface/" implements surface',
        'pub enum State = open | closed',
      ].join('\n'),
    };
    const { program } = parseAndCheck([spec]);
    const config = parseCanonConfig(`
[project]
spec_version = "1.0"
[boundaries]
require_owned = ["src/"]
forbid_imports = [{ folders = ["src/store/banned.ts"], packages = ["pg"] }]
[boundaries.glue_roles]
store = { allow_packages = ["pg"] }
`);
    const files: SourceFileInput[] = [
      { path: 'src/domain/order.ts', content: `import { pg } from './barrel.ts';\nexport const x = pg;\n` },
      { path: 'src/domain/barrel.ts', content: `export * from 'pg';\n` },
      {
        path: 'src/store/index.ts',
        content: `import pg from 'pg';\nimport type { OrderStorePort } from '../gen/orders.store.canon.ts';\nexport function createOrderStore(): OrderStorePort { return pg as unknown as OrderStorePort; }\n`,
      },
      { path: 'src/store/banned.ts', content: `import pg from 'pg';\nexport const bad = pg;\n` },
      {
        path: 'src/surface/route.ts',
        content: `import pg from 'pg';\nimport { CreateOrderWireSchema } from '../gen/orders.zod.canon.ts';\nexport const handle = (x: unknown) => CreateOrderWireSchema.safeParse(x ?? pg);\n`,
      },
    ];
    const diags = analyzeTsBoundaries({ program, config, workspaceRoot: '/tmp/ws-glue-e827', files });
    expect(diags.some(d => d.code === 'E519')).toBe(false);
    // Domain barrel re-export of pg -> E827
    expect(diags.some(d => d.code === 'E827' && d.file === 'src/domain/order.ts')).toBe(true);
    // Wrong glue role (surface importing pg) -> E827
    expect(diags.some(d => d.code === 'E827' && d.file === 'src/surface/route.ts')).toBe(true);
    // Matching store role (non-banned file) -> allowed
    expect(diags.some(d => d.code === 'E827' && d.file === 'src/store/index.ts')).toBe(false);
    // Explicit forbid_imports ALWAYS overrides role grant (E522 fires!)
    expect(diags.some(d => d.code === 'E522' && d.file === 'src/store/banned.ts')).toBe(true);
  });

  test('rejects empty dir, filename-only, type-only, props-only, and wrong port target with E826', () => {
    const spec: SourceFileInput = {
      path: 'specs/app.canon',
      content: [
        'canon 1.0',
        'area app',
        '  owns glue "src/empty/" implements store',
        '  owns glue "src/filename_only/" implements store',
        '  owns glue "src/type_only/" implements surface',
        '  owns glue "src/props_only/" implements component(Editor)',
        '  owns glue "src/wrong_port/" implements port(PortA)',
        '  owns glue "src/ok_port/" implements port(PortA)',
        '  owns glue "src/ok_component/" implements component(Editor)',
        '  owns glue "src/ok_ffi/" implements ffi',
        '  owns glue "src/ok_externs/" implements externs',
        '  binds fn calc_tax = "src/ok_externs/index.ts"::calcTax',
      ].join('\n'),
    };
    const { program } = parseAndCheck([spec]);
    const config = parseCanonConfig('[project]\nspec_version = "1.0"\n');
    const files: SourceFileInput[] = [
      { path: 'src/filename_only/store.ts', content: 'export const noop = 1;\n' },
      { path: 'src/type_only/route.ts', content: 'import type { RouteWireSchema } from "./gen.ts";\nexport type R = RouteWireSchema;\n' },
      {
        path: 'src/props_only/editor.ts',
        content: 'import type { EditorProps } from "./gen.ts";\nexport function render(p: EditorProps) { return p; }\n',
      },
      { path: 'src/wrong_port/p.ts', content: 'import { PortBContract } from "./gen.ts";\nexport const makeB = () => PortBContract;\n' },
      {
        path: 'src/ok_port/p.ts',
        content: 'import { PortAContract } from "./app.ports.canon.ts";\nexport const makeA = () => PortAContract;\n',
      },
      {
        path: 'src/ok_component/ed.ts',
        content: 'import { createEditorDriver } from "./editor.canon.ts";\nexport const mount = () => createEditorDriver();\n',
      },
      {
        path: 'src/ok_ffi/bridge.ts',
        content:
          'import { decodeEnvelopeCodec } from "./bridge.canon.ts";\nexport const call = (b: Uint8Array) => decodeEnvelopeCodec(b);\n',
      },
      { path: 'src/ok_externs/index.ts', content: 'export { calcTax } from "./impl.ts";\n' },
      { path: 'src/ok_externs/impl.ts', content: 'export function calcTax(n: number) { return n; }\n' },
    ];
    const diags = analyzeTsBoundaries({ program, config, workspaceRoot: '/tmp/ws-glue-e826', files });
    const e826 = diags.filter(d => d.code === 'E826');
    const msg = (s: string) => e826.some(d => d.message.includes(s));
    expect(msg('src/empty/')).toBe(true);
    expect(msg('src/filename_only/')).toBe(true);
    expect(msg('src/type_only/')).toBe(true);
    expect(msg('src/props_only/')).toBe(true);
    expect(msg('src/wrong_port/')).toBe(true);
    expect(msg('src/ok_port/')).toBe(false);
    expect(msg('src/ok_component/')).toBe(false);
    expect(msg('src/ok_ffi/')).toBe(false);
    expect(msg('src/ok_externs/')).toBe(false);
  });

  test('emits W829 on glue budget/depth excess and honors preset overrides', () => {
    const spec: SourceFileInput = { path: 'specs/g.canon', content: 'canon 1.0\narea g\n  owns glue "src/glue/" implements store\n' };
    const { program } = parseAndCheck([spec]);
    const bigLines = Array.from({ length: 401 }, (_, i) => `export const v${i} = ${i};`).join('\n');
    const deep = [
      'export function deep(a: number) {',
      '  if (a > 0) { if (a > 1) { if (a > 2) { if (a > 3) { if (a > 4) { if (a > 5) { return 1; } } } } } }',
      '  return 0;',
      '}',
    ].join('\n');
    const files: SourceFileInput[] = [
      { path: 'src/glue/big.ts', content: bigLines },
      { path: 'src/glue/deep.ts', content: deep },
      { path: 'src/glue/big.test.ts', content: bigLines },
    ];
    const progDiags = analyzeTsHygiene({
      program,
      config: parseCanonConfig('[project]\nspec_version = "1.0"\n[hygiene]\npreset = "progressive"\n'),
      workspaceRoot: '/tmp/ws-w829',
      files,
    });
    expect(progDiags.filter(d => d.code === 'W829' && d.file === 'src/glue/big.ts')).toHaveLength(1);
    expect(progDiags.filter(d => d.code === 'W829' && d.file === 'src/glue/deep.ts')).toHaveLength(1);
    expect(progDiags.filter(d => d.code === 'W829' && d.file === 'src/glue/big.test.ts')).toHaveLength(0);

    const strictDiags = analyzeTsHygiene({
      program,
      config: parseCanonConfig('[project]\nspec_version = "1.0"\n[hygiene]\npreset = "strict"\nmax_glue_lines = 450\n'),
      workspaceRoot: '/tmp/ws-w829',
      files,
    });
    expect(strictDiags.some(d => d.code === 'W829' && d.file === 'src/glue/big.ts')).toBe(false);
    expect(strictDiags.some(d => d.code === 'W829' && d.file === 'src/glue/deep.ts' && d.severity === 'error')).toBe(true);

    const noneDiags = analyzeTsHygiene({
      program,
      config: parseCanonConfig('[project]\nspec_version = "1.0"\n[hygiene]\npreset = "none"\n'),
      workspaceRoot: '/tmp/ws-w829',
      files,
    });
    expect(noneDiags.filter(d => d.code === 'W829')).toHaveLength(0);
  });

  test('Wave 2: role-aware W829 budgets (externs 600/8, thin I/O 250/5, multi-role strictest, overrides)', () => {
    const spec: SourceFileInput = {
      path: 'specs/roles.canon',
      content: [
        'canon 1.0',
        'area roles',
        '  owns glue "src/math/" implements externs',
        '  owns glue "src/providers/" implements port(Llm)',
        '  owns glue "src/hybrid/" implements store, externs',
        'pub port Llm because "LLM provider port." ["R-01"] {',
        '  op complete(s: String) -> Result<String, String> because "Completes text." ["R-02"]',
        '}',
      ].join('\n'),
    };
    const { program } = parseAndCheck([spec]);
    const lines = (n: number) => Array.from({ length: n }, (_, i) => `export const v${i} = ${i};`).join('\n');
    const nested = (d: number) => `export function f(a: number) { ${'if (a > 0) { '.repeat(d)}return 1;${' }'.repeat(d)} return 0; }`;
    const run = (toml: string, files: SourceFileInput[]) =>
      analyzeTsHygiene({ program, config: parseCanonConfig(toml), workspaceRoot: '/tmp/ws-w2', files }).filter(d => d.code === 'W829');

    const baseToml = '[project]\nspec_version = "1.0"\n[hygiene]\nmax_code_lines = 600\n';
    expect(
      run(baseToml, [
        { path: 'src/math/alg.ts', content: lines(390) },
        { path: 'src/math/depth7.ts', content: nested(7) },
      ]),
    ).toEqual([]);
    expect(
      run(baseToml, [
        { path: 'src/math/huge.ts', content: lines(601) },
        { path: 'src/math/depth9.ts', content: nested(9) },
      ])
        .map(d => d.file)
        .sort(),
    ).toEqual(['src/math/depth9.ts', 'src/math/huge.ts']);

    expect(run(baseToml, [{ path: 'src/providers/llm.ts', content: lines(290) }]).map(d => d.file)).toEqual(['src/providers/llm.ts']);
    expect(
      run(`${baseToml}\n[boundaries.glue_roles.port]\nmax_lines = 320\n`, [{ path: 'src/providers/llm.ts', content: lines(290) }]),
    ).toEqual([]);
    expect(
      run(`${baseToml}\n[hygiene.glue_roles.port]\nmax_lines = 320\n`, [{ path: 'src/providers/llm.ts', content: lines(290) }]),
    ).toEqual([]);

    // Multi-role applies strictest (minimum) budget: store (250/5) beats externs (600/8).
    expect(
      run(baseToml, [
        { path: 'src/hybrid/mix.ts', content: lines(290) },
        { path: 'src/hybrid/depth6.ts', content: nested(6) },
      ])
        .map(d => d.file)
        .sort(),
    ).toEqual(['src/hybrid/depth6.ts', 'src/hybrid/mix.ts']);

    // Precedence: [hygiene.glue_roles.<role>] > [boundaries.glue_roles.<role>] > [hygiene].max_glue_lines.
    const precToml = [
      baseToml,
      'max_glue_lines = 500',
      '[boundaries.glue_roles.port]',
      'max_lines = 350',
      '[hygiene.glue_roles.port]',
      'max_lines = 260',
    ].join('\n');
    expect(run(precToml, [{ path: 'src/providers/llm.ts', content: lines(290) }]).map(d => d.file)).toEqual(['src/providers/llm.ts']);
    const bndOverGlobal = [baseToml, 'max_glue_lines = 500', '[boundaries.glue_roles.port]', 'max_lines = 260'].join('\n');
    expect(run(bndOverGlobal, [{ path: 'src/providers/llm.ts', content: lines(290) }]).map(d => d.file)).toEqual(['src/providers/llm.ts']);
  });

  test('reports unsupported glue role evidence separately on Python and Rust targets', () => {
    const spec: SourceFileInput = { path: 'specs/pyrs.canon', content: 'canon 1.0\narea pyrs\n  owns glue "src/glue/" implements store\n' };
    const { program } = parseAndCheck([spec]);
    const config = parseCanonConfig('[project]\nspec_version = "1.0"\n');
    const ws = makeTempDir('canon-glue-pyrs-');
    try {
      mkdirSync(join(ws, 'src', 'glue'), { recursive: true });
      const pyFile = { path: 'src/glue/store.py', content: 'x = 1\n' };
      const rsFile = { path: 'src/glue/lib.rs', content: 'pub fn f() {}\n' };
      writeFileSync(join(ws, pyFile.path), pyFile.content);
      writeFileSync(join(ws, rsFile.path), rsFile.content);
      const pyDiags = analyzePythonBoundaries({ program, config, workspaceRoot: ws, files: [pyFile] });
      expect(pyDiags.some(d => d.message.includes('role_evidence_unsupported') && d.severity === 'warning')).toBe(true);
      const rsDiags = analyzeRustBoundaries({ program, config, workspaceRoot: ws, files: [rsFile] });
      expect(rsDiags.some(d => d.message.includes('role_evidence_unsupported') && d.severity === 'warning')).toBe(true);
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });
});

describe('Host Glue Slice A: task selectors, hook G06 self-escalation block, and canon diff', () => {
  const baseSpec: SourceFileInput = {
    path: 'specs/svc.canon',
    content: [
      'canon 1.0',
      'area svc',
      '  owns code "src/domain/"',
      '  owns glue "src/shared/" implements port(A), port(B)',
      '  owns glue "src/only_a/" implements port(A)',
      'pub enum E = x | y',
    ].join('\n'),
  };

  test('enforces owns vs owns_glue vs owns_all, exact qualified targets, and multi-role authorization', () => {
    const { program: baseProg } = parseAndCheck([baseSpec]);
    const config = parseCanonConfig('[project]\nspec_version = "1.0"\n');

    const parseTask = (allowCode: string) => {
      const parsed = parseTaskContract(
        `canon task 1.0\ntask feature "t" {\n  base: "HEAD"\n  scope {\n    allow_code: [${allowCode}]\n  }\n}\n`,
        '.canon/task.canon',
      );
      expect(parsed.diagnostics).toEqual([]);
      return parsed.ast!;
    };

    // owns(svc) admits domain only, never glue.
    const tCode = parseTask('owns(svc)');
    expect(verifyTaskCodeScope(tCode, ['src/domain/a.ts'], baseProg, config, '.canon/task.canon', baseProg)).toHaveLength(0);
    expect(verifyTaskCodeScope(tCode, ['src/only_a/a.ts'], baseProg, config, '.canon/task.canon', baseProg)).toHaveLength(1);

    // owns_glue(svc, port(A)) admits single-role port(A), rejects shared [port(A), port(B)].
    const tOnlyA = parseTask('owns_glue(svc, port(A))');
    expect(verifyTaskCodeScope(tOnlyA, ['src/only_a/a.ts'], baseProg, config, '.canon/task.canon', baseProg)).toHaveLength(0);
    expect(verifyTaskCodeScope(tOnlyA, ['src/shared/s.ts'], baseProg, config, '.canon/task.canon', baseProg)).toHaveLength(1);

    // owns_glue(svc, port(B)) does NOT admit port(A).
    const tOnlyB = parseTask('owns_glue(svc, port(B))');
    expect(verifyTaskCodeScope(tOnlyB, ['src/only_a/a.ts'], baseProg, config, '.canon/task.canon', baseProg)).toHaveLength(1);

    // Both roles authorized -> shared path admitted.
    const tBoth = parseTask('owns_glue(svc, port(A)), owns_glue(svc, port(B))');
    expect(verifyTaskCodeScope(tBoth, ['src/shared/s.ts'], baseProg, config, '.canon/task.canon', baseProg)).toHaveLength(0);

    // owns_all admits domain and all baseline-authorized glue paths.
    const tAll = parseTask('owns_all(svc)');
    expect(verifyTaskCodeScope(tAll, ['src/domain/a.ts', 'src/shared/s.ts'], baseProg, config, '.canon/task.canon', baseProg)).toHaveLength(
      0,
    );

    // G06 self-escalation: editing owns glue in HEAD cannot widen access against locked base.
    const escalatedSpec: SourceFileInput = {
      path: 'specs/svc.canon',
      content: baseSpec.content.replace('owns glue "src/only_a/" implements port(A)', 'owns glue "src/only_a/" implements port(B)'),
    };
    const { program: headProg } = parseAndCheck([escalatedSpec]);
    const hookRes = evaluateTaskEditTool(
      ['src/only_a/a.ts'],
      { content: 'export const x = 1;\n' },
      {
        taskFile: '.canon/task.canon',
        contract: tOnlyA,
        config,
        baseSpecFiles: [baseSpec],
        headSpecFiles: [escalatedSpec],
        baseProgram: baseProg,
        headProgram: headProg,
      },
      { specsDir: 'specs', isProtectedSpec: p => p.endsWith('.canon') },
    );
    expect(hookRes?.allow).toBe(false);
  });

  test('reports added, removed, and roles-changed owns glue declarations in canon diff', () => {
    const { program: baseProg } = parseAndCheck([baseSpec]);
    const headSpec: SourceFileInput = {
      path: 'specs/svc.canon',
      content: [
        'canon 1.0',
        'area svc',
        '  owns code "src/domain/"',
        '  owns glue "src/shared/" implements port(A), port(C)',
        '  owns glue "src/added/" implements ffi',
        'pub enum E = x | y',
      ].join('\n'),
    };
    const { program: headProg } = parseAndCheck([headSpec]);
    const report = diffPrograms(baseProg, headProg, 'base');
    const glueChanges = report.changed_symbols.filter(s => s.kind === 'owns_glue');
    expect(glueChanges.some(s => s.change === 'added' && s.name.includes('src/added'))).toBe(true);
    expect(glueChanges.some(s => s.change === 'removed' && s.name.includes('src/only_a'))).toBe(true);
    expect(glueChanges.some(s => s.change === 'modified' && s.name.includes('port(B)') && s.name.includes('port(C)'))).toBe(true);
  });
});

describe('Host Glue Slice A: codex review regression suite (#1-#12)', () => {
  test('#1 checker detects [code_areas] vs owns glue overlap when codeAreas passed', () => {
    const p = parse('canon 1.0\narea billing\n  owns glue "src/billing/" implements store\n', 'billing.canon');
    const res = checkProgram([{ file: 'billing.canon', ast: p.ast! }], { codeAreas: { other: ['src/billing/'] } });
    expect(res.diagnostics.some(d => d.code === 'E825')).toBe(true);
  });

  test('#2 preserves absolute roots, flags .. root escape, and resolves realpath aliases', () => {
    const abs = normalizeGluePathInfo('/app/ui');
    expect(abs.isAbsolute).toBe(true);
    expect(abs.normalizedPath).toBe('/app/ui');
    const rel = normalizeGluePathInfo('app/ui');
    expect(rel.isAbsolute).toBe(false);
    expect(rel.normalizedPath).toBe('app/ui');
    const esc = normalizeGluePathInfo('../outside/ui');
    expect(esc.escapesRoot).toBe(true);
    const aliased = normalizeGluePathInfo('link/ui', [], [], p => (p === 'link/ui' ? 'real/ui' : p));
    expect(aliased.normalizedPath).toBe('real/ui');
  });

  test('#3 detects intersecting globs (src/*/index.ts vs src/store/*.ts) and rejects disjoint siblings', () => {
    const files: SourceFileInput[] = [
      { path: 'a.canon', content: 'canon 1.0\narea a\n  owns glue "src/*/index.ts" implements store\n' },
      { path: 'b.canon', content: 'canon 1.0\narea b\n  owns glue "src/store/*.ts" implements surface\n' },
      { path: 'c.canon', content: 'canon 1.0\narea c\n  owns glue "src/other/*.css" implements ffi\n' },
    ];
    const { program, diagnostics } = parseAndCheck(files);
    expect(diagnostics.some(d => d.code === 'E825')).toBe(true);
    const idx = buildGlueOwnershipIndex(program);
    const aEntry = idx.entries.find(e => e.area === 'a')!;
    const bEntry = idx.entries.find(e => e.area === 'b')!;
    const cEntry = idx.entries.find(e => e.area === 'c')!;
    expect(ownershipPatternsOverlap(aEntry, bEntry)).toBe(true);
    expect(ownershipPatternsOverlap(aEntry, cEntry)).toBe(false);
  });

  test('#4 locked baseline config prevents [code_areas] edits from widening selector access', () => {
    const spec: SourceFileInput = { path: 'specs/svc.canon', content: 'canon 1.0\narea svc\n  owns code "src/domain/"\n' };
    const { program } = parseAndCheck([spec]);
    const baseConfig = parseCanonConfig('[project]\nspec_version = "1.0"\n[code_areas]\nsvc = ["src/base/"]\n');
    const headConfig = parseCanonConfig('[project]\nspec_version = "1.0"\n[code_areas]\nsvc = ["src/base/", "src/escalated/"]\n');
    const task = parseTaskContract(
      'canon task 1.0\ntask feature "t" {\n  base: "HEAD"\n  scope {\n    allow_code: [owns(svc)]\n  }\n}\n',
      '.canon/task.canon',
    ).ast!;
    expect(verifyTaskCodeScope(task, ['src/base/a.ts'], program, headConfig, '.canon/task.canon', program, baseConfig)).toHaveLength(0);
    expect(verifyTaskCodeScope(task, ['src/escalated/a.ts'], program, headConfig, '.canon/task.canon', program, baseConfig)).toHaveLength(
      1,
    );
  });

  test('#6 rejects unused type imports alongside unrelated exports and externs without binds fn', () => {
    const spec: SourceFileInput = {
      path: 'specs/strict.canon',
      content: [
        'canon 1.0',
        'area strict',
        '  owns glue "src/bluff_store/" implements store',
        '  owns glue "src/bluff_externs/" implements externs',
      ].join('\n'),
    };
    const { program } = parseAndCheck([spec]);
    const config = parseCanonConfig('[project]\nspec_version = "1.0"\n');
    const files: SourceFileInput[] = [
      { path: 'src/bluff_store/s.ts', content: 'import type { OrderStorePort } from "./gen.ts";\nexport const unrelated = 42;\n' },
      { path: 'src/bluff_externs/e.ts', content: 'export const randomHelper = 1;\n' },
    ];
    const diags = analyzeTsBoundaries({ program, config, workspaceRoot: '/tmp/ws-bluff', files });
    const e826 = diags.filter(d => d.code === 'E826');
    expect(e826.some(d => d.message.includes('src/bluff_store/'))).toBe(true);
    expect(e826.some(d => d.message.includes('src/bluff_externs/'))).toBe(true);
  });

  test('#7 & #8 checks barrel packages individually and matches explicit bans on subpaths', () => {
    const spec: SourceFileInput = { path: 'specs/pkg.canon', content: 'canon 1.0\narea pkg\n  owns glue "src/store/" implements store\n' };
    const { program } = parseAndCheck([spec]);
    const config = parseCanonConfig(`
[project]
spec_version = "1.0"
[boundaries]
forbid_imports = [{ folders = ["src/store/"], packages = ["pg"] }]
[boundaries.glue_roles]
store = { allow_packages = ["pg"] }
surface = { allow_packages = ["hono"] }
`);
    const index = buildGlueOwnershipIndex(program, config);
    // Barrel containing authorized pg AND unauthorized hono must reject hono with E827!
    const mixRes = evaluateGluePackageImport({
      importChain: ['pg', 'hono'],
      explicitlyBannedPackages: [],
      glueRoles: config.boundaries.glue_roles,
      filePath: 'src/store/index.ts',
      index,
    });
    expect(mixRes.verdict).toBe('pkg_import_reject_e827');
    expect(mixRes.offendingPackage).toBe('hono');
    // Explicit ban on "pg" must catch subpath "pg/pool"!
    const subBan = evaluateGluePackageImport({
      importChain: ['pg/pool'],
      explicitlyBannedPackages: ['pg'],
      glueRoles: config.boundaries.glue_roles,
      filePath: 'src/store/index.ts',
      index,
    });
    expect(subBan.verdict).toBe('pkg_import_reject_explicit_ban');
  });

  test('#9 parses Python multi-imports and skips comments/multiline strings', () => {
    const py = [
      '"""',
      'import fake_docstring_pkg',
      '"""',
      '# import fake_comment_pkg',
      'import os, pg as db',
      'from hono.app import (',
      '  Router,',
      '  Response,',
      ')',
    ].join('\n');
    const specs = parsePythonImportedPackages(py).map(r => r.specifier);
    expect(specs).toEqual(['os', 'pg', 'hono']);
  });

  test('#10 hygiene cache key changes when owns_glue moves between equal-length paths', () => {
    const cfg = parseCanonConfig('[project]\nspec_version = "1.0"\n[hygiene]\nmax_glue_lines = 400\n');
    const { program: p1 } = parseAndCheck([
      { path: 'specs/a.canon', content: 'canon 1.0\narea a\n  owns glue "src/aa/" implements store\n' },
    ]);
    const { program: p2 } = parseAndCheck([
      { path: 'specs/a.canon', content: 'canon 1.0\narea a\n  owns glue "src/bb/" implements store\n' },
    ]);
    const k1 = computeTargetHygieneCacheKey('typescript', cfg, [], p1);
    const k2 = computeTargetHygieneCacheKey('typescript', cfg, [], p2);
    expect(k1).not.toBe(k2);
  });

  test('#11 measures Python indentation branch depth and Rust single-line nested depth accurately', () => {
    const pyDeep = [
      'def f(x):',
      '    if x > 0:',
      '        if x > 1:',
      '            if x > 2:',
      '                for i in range(x):',
      '                    while i > 0:',
      '                        if i == 1:',
      '                            return 1',
      '    elif x < 0:',
      '        return -1',
    ].join('\n');
    expect(measurePythonBranchDepth(pyDeep)).toBe(6);
    const rsOneLine =
      'fn f(a: i32) -> i32 { if a > 0 { if a > 1 { if a > 2 { if a > 3 { if a > 4 { if a > 5 { 1 } else { 0 } } else { 0 } } else { 0 } } else { 0 } } else { 0 } } else { 0 } }';
    expect(measureRustBranchDepth(rsOneLine)).toBe(6);
  });

  test('#12 live dogfood helpers run production implementations directly', () => {
    expect(liveCheckOwnershipOverlap(false, true, true, 'src/x/', 'src/x/')).toBe('ownership_reject_e825');
    expect(liveCheckOwnershipOverlap(false, true, false, 'src/x/', 'src/y/')).toBe('ownership_ok');
    expect(liveCheckGlueBudget(401, 400, 1, 5).emittedW829).toBe(true);
    expect(liveCheckGlueBudget(200, 400, 5, 5).emittedW829).toBe(false);
    expect(liveCheckGluePackageImport(['pg/pool'], ['pg'], true, true).verdict).toBe('pkg_import_reject_explicit_ban');
    expect(liveCheckGluePackageImport(['pg'], [], true, false).verdict).toBe('pkg_import_reject_e827');
  });

  test('round-3 #2/#3/#4/#6/#8/#9 regressions: symlinks, basename globs, fail-closed baseConfig, exact target/callable, barrel E522, Python ; and \\', () => {
    // #3 slash-less basename glob *.ts intersects src/store/*.ts
    const files: SourceFileInput[] = [
      { path: 'a.canon', content: 'canon 1.0\narea a\n  owns glue "*.ts" implements store\n' },
      { path: 'b.canon', content: 'canon 1.0\narea b\n  owns glue "src/store/*.ts" implements surface\n' },
    ];
    const { program: gp, diagnostics: gd } = parseAndCheck(files);
    expect(gd.some(d => d.code === 'E825')).toBe(true);
    const gi = buildGlueOwnershipIndex(gp);
    expect(ownershipPatternsOverlap(gi.entries[0]!, gi.entries[1]!)).toBe(true);

    // #4 fail closed when baseProgram provided without baseConfig (never inherit HEAD [code_areas])
    const spec: SourceFileInput = { path: 'specs/svc.canon', content: 'canon 1.0\narea svc\n  owns code "src/domain/"\n' };
    const { program: sp } = parseAndCheck([spec]);
    const headCfg = parseCanonConfig('[project]\nspec_version = "1.0"\n[code_areas]\nsvc = ["src/head_only/"]\n');
    const task = parseTaskContract(
      'canon task 1.0\ntask feature "t" {\n  base: "HEAD"\n  scope {\n    allow_code: [owns(svc)]\n  }\n}\n',
      '.canon/task.canon',
    ).ast!;
    expect(verifyTaskCodeScope(task, ['src/head_only/x.ts'], sp, headCfg, '.canon/task.canon', sp)).toHaveLength(1);

    // #2 resolveRealPath catches symlink alias overlap in checker
    const symP = parse('canon 1.0\narea s\n  owns glue "link/store/" implements store\n', 's.canon');
    const symCheck = checkProgram([{ file: 's.canon', ast: symP.ast! }], {
      codeAreas: { other: ['real/store/'] },
      resolveRealPath: p => (p === 'link/store/' ? 'real/store/' : p),
    });
    expect(symCheck.diagnostics.some(d => d.code === 'E825')).toBe(true);

    // #6 externs rejects non-callable export; port(PortA) rejects substring PortAExtra
    const strictSpec: SourceFileInput = {
      path: 'specs/st.canon',
      content: [
        'canon 1.0',
        'area st',
        '  owns glue "src/ext_scalar/" implements externs',
        '  owns glue "src/port_sub/" implements port(PortA)',
        '  binds fn calc_tax = "src/ext_scalar/index.ts"::calcTax',
      ].join('\n'),
    };
    const { program: stp } = parseAndCheck([strictSpec]);
    const stDiags = analyzeTsBoundaries({
      program: stp,
      config: parseCanonConfig('[project]\nspec_version = "1.0"\n'),
      workspaceRoot: '/tmp/ws-st-r3',
      files: [
        { path: 'src/ext_scalar/index.ts', content: 'export const calcTax = 42;\n' },
        { path: 'src/port_sub/p.ts', content: 'import { PortAExtra } from "./gen.ts";\nexport const make = () => PortAExtra;\n' },
      ],
    });
    expect(stDiags.some(d => d.code === 'E826' && d.message.includes('src/ext_scalar/'))).toBe(true);
    expect(stDiags.some(d => d.code === 'E826' && d.message.includes('src/port_sub/'))).toBe(true);

    // #8 explicit ban hidden behind local barrel emits E522
    const bSpec: SourceFileInput = { path: 'specs/b.canon', content: 'canon 1.0\narea b\n  owns glue "src/store/" implements store\n' };
    const { program: bp } = parseAndCheck([bSpec]);
    const bCfg = parseCanonConfig(`
[project]
spec_version = "1.0"
[boundaries]
forbid_imports = [{ folders = ["src/store/"], packages = ["pg"] }]
[boundaries.glue_roles]
store = { allow_packages = ["pg"] }
`);
    const bDiags = analyzeTsBoundaries({
      program: bp,
      config: bCfg,
      workspaceRoot: '/tmp/ws-barrel-ban',
      files: [
        { path: 'src/store/barrel.ts', content: 'export * from "pg/pool";\n' },
        { path: 'src/store/index.ts', content: 'import * as p from "./barrel.ts";\nexport const use = () => p;\n' },
      ],
    });
    expect(bDiags.some(d => d.code === 'E522' && d.file === 'src/store/index.ts')).toBe(true);

    // #9 Python semicolons and explicit backslash line continuation
    const pyMulti = 'import os; import pg\nfrom hono \\\n  import App\n';
    expect(parsePythonImportedPackages(pyMulti).map(r => r.specifier)).toEqual(['os', 'pg', 'hono']);
  });

  test('round-4 surgical fixes: symlink nonexistent child, Number(42) non-callable & qualified target, barrel E522 without glue_roles, Python ) remainder', () => {
    // 1. makeRealPathResolver resolves nonexistent file under symlinked dir + workspace absolute path
    const ws = makeTempDir('canon-glue-sym-');
    try {
      mkdirSync(join(ws, 'real', 'store'), { recursive: true });
      symlinkSync(join(ws, 'real'), join(ws, 'link'));
      const rp = makeRealPathResolver(ws);
      expect(rp('link/store/new_file.ts')).toBe('real/store/new_file.ts');
      expect(rp(join(ws, 'link/store/new_file.ts'))).toBe('real/store/new_file.ts');
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }

    // 2. Number(42) is NOT callable for externs; port(A.Foo) does NOT match bare Foo
    const spec2: SourceFileInput = {
      path: 'specs/s2.canon',
      content: [
        'canon 1.0',
        'area s2',
        '  owns glue "src/ext_num/" implements externs',
        '  owns glue "src/port_qual/" implements port(A.Foo)',
        '  binds fn calc_tax = "src/ext_num/index.ts"::calcTax',
      ].join('\n'),
    };
    const { program: p2 } = parseAndCheck([spec2]);
    const d2 = analyzeTsBoundaries({
      program: p2,
      config: parseCanonConfig('[project]\nspec_version = "1.0"\n'),
      workspaceRoot: '/tmp/ws-s2',
      files: [
        { path: 'src/ext_num/index.ts', content: 'export const calcTax = Number(42);\n' },
        { path: 'src/port_qual/p.ts', content: 'import { Foo } from "./gen.ts";\nexport const make = () => Foo;\n' },
      ],
    });
    expect(d2.some(d => d.code === 'E826' && d.message.includes('src/ext_num/'))).toBe(true);
    expect(d2.some(d => d.code === 'E826' && d.message.includes('src/port_qual/'))).toBe(true);

    // 3. Barrel explicit ban emits E522 even when [boundaries.glue_roles] is absent
    const spec3: SourceFileInput = { path: 'specs/s3.canon', content: 'canon 1.0\narea s3\n  owns code "src/app/"\n' };
    const { program: p3 } = parseAndCheck([spec3]);
    const cfg3 = parseCanonConfig(
      '[project]\nspec_version = "1.0"\n[boundaries]\nforbid_imports = [{ folders = ["src/app/"], packages = ["pg"] }]\n',
    );
    const d3 = analyzeTsBoundaries({
      program: p3,
      config: cfg3,
      workspaceRoot: '/tmp/ws-s3',
      files: [
        { path: 'src/app/barrel.ts', content: 'export * from "pg/pool";\n' },
        { path: 'src/app/main.ts', content: 'import * as p from "./barrel.ts";\nexport const use = () => p;\n' },
      ],
    });
    expect(d3.some(d => d.code === 'E522' && d.file === 'src/app/main.ts')).toBe(true);

    // 4. Python multiline closing paren preserves trailing `; import pg`
    const pyRem = 'from hono import (\n  App,\n); import pg\n';
    expect(parsePythonImportedPackages(pyRem).map(r => r.specifier)).toEqual(['hono', 'pg']);
  });

  test('round-5 edge cases: missing root dir preservation, sibling externs masking, Python ); import \\ continuation', () => {
    // 1. Missing root dir preserves first character (path.relative instead of slice)
    const ws = makeTempDir('canon-glue-root-');
    try {
      const rp = makeRealPathResolver(ws);
      expect(rp('/missing-root-dir/file.ts')).toBe('/missing-root-dir/file.ts');
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }

    // 2. Sibling file exporting callable calcTax cannot mask Number(42) in the actual bound file
    const extSpec: SourceFileInput = {
      path: 'specs/ext.canon',
      content: [
        'canon 1.0',
        'area ext',
        '  owns glue "src/ext/" implements externs',
        '  binds fn calc_tax = "src/ext/bound.ts"::calcTax',
      ].join('\n'),
    };
    const { program: ep } = parseAndCheck([extSpec]);
    const ed = analyzeTsBoundaries({
      program: ep,
      config: parseCanonConfig('[project]\nspec_version = "1.0"\n'),
      workspaceRoot: '/tmp/ws-ext-r5',
      files: [
        { path: 'src/ext/bound.ts', content: 'export const calcTax = Number(42);\n' },
        { path: 'src/ext/decoy.ts', content: 'export function calcTax(x: number) { return x; }\n' },
      ],
    });
    expect(ed.some(d => d.code === 'E826' && d.message.includes('src/ext/bound.ts::calcTax'))).toBe(true);

    // 3. Python `); import \\\n pg` joins backslash continuation cleanly
    const pyCont = 'from hono import (\n  App,\n); import \\\n  pg\n';
    expect(parsePythonImportedPackages(pyCont).map(r => r.specifier)).toEqual(['hono', 'pg']);
  });

  test('round-6 E826 generated-contract resolution, exported-usage binding, and qualified area matching', () => {
    const spec: SourceFileInput = {
      path: 'specs/roles.canon',
      content: [
        'canon 1.0',
        'area roles',
        '  owns glue "src/fake_store/" implements store',
        '  owns glue "src/unused_store_export/" implements store',
        '  owns glue "src/bare_alias_store/" implements store',
        '  owns glue "src/local_helper_store/" implements store',
        '  owns glue "src/ok_store_fn/" implements store',
        '  owns glue "src/ok_store_arrow/" implements store',
        '  owns glue "src/ok_store_class/" implements store',
        '  owns glue "src/fake_surface/" implements surface',
        '  owns glue "src/unused_surface/" implements surface',
        '  owns glue "src/ok_surface/" implements surface',
        '  owns glue "src/fake_ffi/" implements ffi',
        '  owns glue "src/ok_ffi/" implements ffi',
        '  owns glue "src/wrong_qual_port/" implements port(storage::BlobStore)',
        '  owns glue "src/wrong_qual_sym/" implements port(storage::BlobStore)',
        '  owns glue "src/ok_qual_port/" implements port(storage::BlobStore)',
        '  owns glue "src/ok_area_cfg_port/" implements port(storage::BlobStore)',
        '  owns glue "src/ok_lock_store/" implements store',
      ].join('\n'),
    };
    const { program } = parseAndCheck([spec]);
    const ws = makeTempDir('canon-glue-e826-res-');
    try {
      mkdirSync(join(ws, 'src', 'locked'), { recursive: true });
      writeFileSync(
        join(ws, 'canon.lock.json'),
        JSON.stringify({ version: 1, targets: { typescript: { 'src/locked/custom_store_contract.ts': 'deadbeef' } } }),
      );
      const config = parseCanonConfig(`
[project]
spec_version = "1.0"
[codegen.ts.areas]
storage = "src/custom_gen/storage"
`);
      const files: SourceFileInput[] = [
        // Store: unrelated FakeStore + bare export must fail
        { path: 'src/fake_store/fake.ts', content: 'export const FakeStore = {};\n' },
        { path: 'src/fake_store/s.ts', content: 'import { FakeStore } from "./fake.ts";\nexport const unrelated = FakeStore;\n' },
        // Store: generated import + unrelated dummy export must fail
        {
          path: 'src/unused_store_export/s.ts',
          content:
            'import { RolesStorePort } from "../gen/roles.store.canon.ts";\nconst _ref = RolesStorePort;\nexport const dummy = () => 1;\n',
        },
        // Store: generated import + bare alias export must fail
        {
          path: 'src/bare_alias_store/s.ts',
          content: 'import { RolesStorePort } from "../gen/roles.store.canon.ts";\nexport const unrelated = RolesStorePort;\n',
        },
        // Store: generated import used only by non-exported helper must fail
        {
          path: 'src/local_helper_store/s.ts',
          content:
            'import type { RolesStorePort } from "../gen/roles.store.canon.ts";\nfunction hidden(): RolesStorePort { return {} as RolesStorePort; }\nexport const unrelated = () => 42;\n',
        },
        // Store: exported factory returning/implementing generated StorePort passes
        {
          path: 'src/ok_store_fn/s.ts',
          content:
            'import type { RolesStorePort } from "../gen/roles.store.canon.ts";\nexport function createRolesStore(): RolesStorePort { return {} as RolesStorePort; }\n',
        },
        {
          path: 'src/ok_store_arrow/s.ts',
          content:
            'import type { RolesStorePort } from "../gen/roles.store.canon.ts";\nexport const createRolesStore = (): RolesStorePort => ({} as RolesStorePort);\n',
        },
        {
          path: 'src/ok_store_class/s.ts',
          content:
            'import type { RolesStorePort } from "../gen/roles.store.canon.ts";\nexport class PgRolesStore implements RolesStorePort {}\n',
        },
        // Surface: unrelated import bluff fails; generated runtime consumer passes
        { path: 'src/fake_surface/fake.ts', content: 'export const OrderWireSchema = { safeParse: (x: unknown) => x };\n' },
        {
          path: 'src/fake_surface/r.ts',
          content: 'import { OrderWireSchema } from "./fake.ts";\nexport const handle = (x: unknown) => OrderWireSchema.safeParse(x);\n',
        },
        {
          path: 'src/unused_surface/r.ts',
          content: 'import { OrderWireSchema } from "../gen/roles.zod.canon.ts";\nexport const dummy = () => "ok";\n',
        },
        {
          path: 'src/ok_surface/r.ts',
          content:
            'import { OrderWireSchema } from "../gen/roles.zod.canon.ts";\nexport const handle = (x: unknown) => OrderWireSchema.safeParse(x);\n',
        },
        // FFI: unrelated import bluff fails; generated envelope codec consumer passes
        { path: 'src/fake_ffi/fake.ts', content: 'export const decodeEnvelopeCodec = (b: Uint8Array) => b;\n' },
        {
          path: 'src/fake_ffi/b.ts',
          content: 'import { decodeEnvelopeCodec } from "./fake.ts";\nexport const call = (b: Uint8Array) => decodeEnvelopeCodec(b);\n',
        },
        {
          path: 'src/ok_ffi/b.ts',
          content:
            'import { decodeEnvelopeCodec } from "../gen/roles.gen.ts";\nexport const call = (b: Uint8Array) => decodeEnvelopeCodec(b);\n',
        },
        // Qualified port(storage::BlobStore): rejects other::BlobStore's BlobStorePort and qualified sym from wrong area
        {
          path: 'src/wrong_qual_port/p.ts',
          content:
            'import type { BlobStorePort } from "../gen/other.ports.canon.ts";\nexport function make(): BlobStorePort { return {} as BlobStorePort; }\n',
        },
        {
          path: 'src/wrong_qual_sym/p.ts',
          content:
            'import type { StorageBlobStorePort } from "../gen/other.ports.canon.ts";\nexport function make(): StorageBlobStorePort { return {} as StorageBlobStorePort; }\n',
        },
        // Qualified port(storage::BlobStore): accepts storage's generated contract via suffix or [codegen.ts.areas]
        {
          path: 'src/ok_qual_port/p.ts',
          content:
            'import type { BlobStorePort } from "../gen/storage.ports.canon.ts";\nexport function make(): BlobStorePort { return {} as BlobStorePort; }\n',
        },
        {
          path: 'src/ok_area_cfg_port/p.ts',
          content:
            'import type { BlobStorePort } from "../custom_gen/storage/ports.ts";\nexport function make(): BlobStorePort { return {} as BlobStorePort; }\n',
        },
        // Store: canon.lock.json authorizes non-suffix emitted path
        {
          path: 'src/ok_lock_store/s.ts',
          content:
            'import type { LockedStorePort } from "../locked/custom_store_contract.ts";\nexport function createLockedStore(): LockedStorePort { return {} as LockedStorePort; }\n',
        },
      ];
      const diags = analyzeTsBoundaries({ program, config, workspaceRoot: ws, files });
      const e826 = diags.filter(d => d.code === 'E826');
      const hasE826 = (path: string) => e826.some(d => d.message.includes(path));

      expect(hasE826('src/fake_store/')).toBe(true);
      expect(hasE826('src/unused_store_export/')).toBe(true);
      expect(hasE826('src/bare_alias_store/')).toBe(true);
      expect(hasE826('src/local_helper_store/')).toBe(true);
      expect(hasE826('src/ok_store_fn/')).toBe(false);
      expect(hasE826('src/ok_store_arrow/')).toBe(false);
      expect(hasE826('src/ok_store_class/')).toBe(false);

      expect(hasE826('src/fake_surface/')).toBe(true);
      expect(hasE826('src/unused_surface/')).toBe(true);
      expect(hasE826('src/ok_surface/')).toBe(false);

      expect(hasE826('src/fake_ffi/')).toBe(true);
      expect(hasE826('src/ok_ffi/')).toBe(false);

      expect(hasE826('src/wrong_qual_port/')).toBe(true);
      expect(hasE826('src/wrong_qual_sym/')).toBe(true);
      expect(hasE826('src/ok_qual_port/')).toBe(false);
      expect(hasE826('src/ok_area_cfg_port/')).toBe(false);

      expect(hasE826('src/ok_lock_store/')).toBe(false);
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  test('packageMatchesRule does not turn node:* into catch-all * for non-builtin imports (E522 regression)', () => {
    for (const thirdParty of ['zod', 'decimal.js', 'temporal-polyfill', 'lit', 'echarts', 'bun:sqlite', '@laros/canon']) {
      expect(packageMatchesRule(thirdParty, 'node:*')).toBe(false);
    }
    expect(packageMatchesRule('node:fs', 'node:*')).toBe(true);
    expect(packageMatchesRule('fs', 'node:*')).toBe(true);
    expect(packageMatchesRule('fs/promises', 'node:*')).toBe(true);
    expect(packageMatchesRule('node:fs/promises', 'fs')).toBe(true);
    expect(packageMatchesRule('node:fs', 'zod')).toBe(false);
    expect(packageMatchesRule('node:crypto', 'crypto')).toBe(true);
    expect(packageMatchesRule('crypto-js', 'node:crypto')).toBe(false);

    const parsed = parseAndCheck([
      { path: 'specs/pure_dom.canon', content: 'canon 1.0\narea pure_dom\n  owns code "src/pure_dom/"\npub type Id = Int\n' },
    ]);
    const config = parseCanonConfig(`
[project]
spec_version = "1.0"

[boundaries]
forbid_imports = [{ folders = ["src/"], packages = ["node:*"] }]
`);
    const glueIndex = buildGlueOwnershipIndex(parsed.program, config);
    for (const pkg of ['zod', 'decimal.js', 'lit']) {
      expect(
        evaluateGluePackageImport({
          importChain: [pkg],
          explicitlyBannedPackages: ['node:*'],
          glueRoles: config.boundaries.glue_roles,
          filePath: 'src/pure_dom/index.ts',
          index: glueIndex,
        }).verdict,
      ).toBe('pkg_import_ok');
    }
    for (const pkg of ['fs', 'node:fs/promises']) {
      expect(
        evaluateGluePackageImport({
          importChain: [pkg],
          explicitlyBannedPackages: ['node:*'],
          glueRoles: config.boundaries.glue_roles,
          filePath: 'src/pure_dom/index.ts',
          index: glueIndex,
        }).verdict,
      ).toBe('pkg_import_reject_explicit_ban');
    }
  });

  test('allows strict longest-prefix owns code / [code_areas] carve-outs while keeping exact and glue overlaps E825', () => {
    const parsed = parseAndCheck([
      { path: 'specs/flow.canon', content: 'canon 1.0\narea flow\n  owns code "src/core/flow/"\npub type F = Int\n' },
      { path: 'specs/egress.canon', content: 'canon 1.0\narea egress\n  owns code "src/core/security/egress/"\npub type E = Int\n' },
      {
        path: 'specs/models.canon',
        content: 'canon 1.0\narea models\n  owns code "src/core/security/egress/providers/"\npub type M = Int\n',
      },
      { path: 'specs/server.canon', content: 'canon 1.0\narea server\n  owns code "shells/server/app/"\npub type S = Int\n' },
      {
        path: 'specs/door.canon',
        content:
          'canon 1.0\narea door\n  owns code "shells/server/app/services/door/", "shells/server/app/controllers/door_controller.ts", "shells/server/app/middleware/bearer_middleware.ts"\npub type D = Int\n',
      },
    ]);
    const config = parseCanonConfig(`
[project]
spec_version = "1.0"

[code_areas]
core_kernel = ["src/core/"]
server = ["shells/server/"]
`);
    const idx = buildGlueOwnershipIndex(parsed.program, config);
    expect(checkGlueOwnershipDiagnostics(idx).filter(d => d.code === 'E825')).toEqual([]);

    expect(matchGlueOwnershipForPath(idx, 'src/core/flow/x.ts').codeEntries.map(e => e.area)).toEqual(['flow']);
    expect(matchGlueOwnershipForPath(idx, 'src/core/security/egress/providers/openai.ts').codeEntries.map(e => e.area)).toEqual(['models']);
    expect(matchGlueOwnershipForPath(idx, 'src/core/security/egress/filter.ts').codeEntries.map(e => e.area)).toEqual(['egress']);
    expect(matchGlueOwnershipForPath(idx, 'src/core/bus/event.ts').codeEntries.map(e => e.area)).toEqual(['core_kernel']);
    expect(matchGlueOwnershipForPath(idx, 'shells/server/app/services/door/route.ts').codeEntries.map(e => e.area)).toEqual(['door']);
    expect(matchGlueOwnershipForPath(idx, 'shells/server/app/controllers/door_controller.ts').codeEntries.map(e => e.area)).toEqual([
      'door',
    ]);
    expect(matchGlueOwnershipForPath(idx, 'shells/server/app/controllers/other_controller.ts').codeEntries.map(e => e.area)).toEqual([
      'server',
    ]);
    expect(matchGlueOwnershipForPath(idx, 'shells/server/app/middleware/bearer_middleware.ts').codeEntries.map(e => e.area)).toEqual([
      'door',
    ]);

    // Exact cross-area owns code overlap still emits E825.
    const dup = parseAndCheck([
      { path: 'dup_a.canon', content: 'canon 1.0\narea dup_a\n  owns code "src/dup/"\n' },
      { path: 'dup_b.canon', content: 'canon 1.0\narea dup_b\n  owns code "src/dup/"\n' },
    ]);
    expect(checkGlueOwnershipDiagnostics(buildGlueOwnershipIndex(dup.program)).some(d => d.code === 'E825')).toBe(true);

    // Cross-area strict-child owns glue carved out of parent owns code is allowed,
    // and matchGlueOwnershipForPath drops the parent code entry so owns(p_code) never admits glue.
    const glueNested = parseAndCheck([
      { path: 'p_code.canon', content: 'canon 1.0\narea p_code\n  owns code "src/core/"\n' },
      { path: 'c_glue.canon', content: 'canon 1.0\narea c_glue\n  owns glue "src/core/store/" implements store\n' },
    ]);
    expect(glueNested.diagnostics.filter(d => d.code === 'E825')).toEqual([]);
    const nestedIdx = buildGlueOwnershipIndex(glueNested.program);
    const crossGlueMatch = matchGlueOwnershipForPath(nestedIdx, 'src/core/store/pg.ts');
    expect(crossGlueMatch.isGlue).toBe(true);
    expect(crossGlueMatch.isCode).toBe(false);
    expect(crossGlueMatch.codeEntries).toEqual([]);
    expect(crossGlueMatch.glueEntries.map(e => e.area)).toEqual(['c_glue']);
    const parentCodeMatch = matchGlueOwnershipForPath(nestedIdx, 'src/core/domain/calc.ts');
    expect(parentCodeMatch.isGlue).toBe(false);
    expect(parentCodeMatch.isCode).toBe(true);
    expect(parentCodeMatch.codeEntries.map(e => e.area)).toEqual(['p_code']);

    // Equal-path code-vs-glue, reversed code-inside-glue, and glue-vs-glue overlaps still emit E825.
    const eqCodeGlue = parseAndCheck([
      { path: 'eq_code.canon', content: 'canon 1.0\narea eq_code\n  owns code "src/shared/"\n' },
      { path: 'eq_glue.canon', content: 'canon 1.0\narea eq_glue\n  owns glue "src/shared/" implements store\n' },
    ]);
    expect(eqCodeGlue.diagnostics.some(d => d.code === 'E825')).toBe(true);
    const revCodeInsideGlue = parseAndCheck([
      { path: 'rev_glue.canon', content: 'canon 1.0\narea rev_glue\n  owns glue "src/host/" implements store\n' },
      { path: 'rev_code.canon', content: 'canon 1.0\narea rev_code\n  owns code "src/host/pure/"\n' },
    ]);
    expect(revCodeInsideGlue.diagnostics.some(d => d.code === 'E825')).toBe(true);
    const glueOverlap = parseAndCheck([
      { path: 'g_a.canon', content: 'canon 1.0\narea g_a\n  owns glue "src/g/" implements store\n' },
      { path: 'g_b.canon', content: 'canon 1.0\narea g_b\n  owns glue "src/g/sub/" implements externs\n' },
    ]);
    expect(glueOverlap.diagnostics.some(d => d.code === 'E825')).toBe(true);

    // Same-area strict-child owns glue carved out of parent owns code is allowed,
    // and matchGlueOwnershipForPath drops the parent code entry (so owns(metior) never admits glue).
    const sameAreaCarve = parseAndCheck([
      {
        path: 'metior.canon',
        content:
          'canon 1.0\narea metior\n  owns code "packages/metior/src/"\n  owns glue "packages/metior/src/decimal/" implements externs\n',
      },
    ]);
    expect(sameAreaCarve.diagnostics.filter(d => d.code === 'E825')).toEqual([]);
    const metiorIdx = buildGlueOwnershipIndex(sameAreaCarve.program);
    const glueMatch = matchGlueOwnershipForPath(metiorIdx, 'packages/metior/src/decimal/round.ts');
    expect(glueMatch.isGlue).toBe(true);
    expect(glueMatch.isCode).toBe(false);
    expect(glueMatch.codeEntries).toEqual([]);
    const codeMatch = matchGlueOwnershipForPath(metiorIdx, 'packages/metior/src/units/convert.ts');
    expect(codeMatch.isGlue).toBe(false);
    expect(codeMatch.isCode).toBe(true);
    expect(codeMatch.codeEntries.map(e => e.area)).toEqual(['metior']);
  });
});
