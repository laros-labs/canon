import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, describe, expect, test } from 'bun:test';
import {
  buildFailureCanonicalTrace,
  checkProgram,
  parse,
  parseCanonConfig,
  replayCanonicalTrace,
  verifyExamples,
  type Diagnostic,
  type OracleModuleLike,
} from '../src/core/index.ts';
import { computeTargetBoundariesCacheKey, computeTargetHygieneCacheKey } from '../src/cli/check-cache.ts';
import { generatePythonOracleCode } from '../src/targets/python/emitter.ts';
import { runPythonAreaTests } from '../src/targets/python/test-runner.ts';
import { generateOracleCode } from '../src/targets/ts/emitter.ts';

const ROOT = resolve(import.meta.dirname, '..');
const BIN = join(ROOT, 'src/cli/bin.ts');
const PY_BIN = existsSync('/tmp/canon-py-venv/bin/python3') ? '/tmp/canon-py-venv/bin/python3' : 'python3';
const HAS_PY_DEPS = spawnSync(PY_BIN, ['-c', 'import hypothesis, pydantic'], { encoding: 'utf8' }).status === 0;
const tempDirs: string[] = [];

afterAll(() => {
  for (const d of tempDirs) rmSync(d, { recursive: true, force: true });
});

function makeWs(prefix: string, files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), `canon-v088-rev-${prefix}-`));
  tempDirs.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(dir, rel);
    mkdirSync(join(abs, '..'), { recursive: true });
    writeFileSync(abs, content, 'utf8');
  }
  return dir;
}

function cli(cwd: string, args: string[], input?: string, extraEnv?: Record<string, string>): SpawnSyncReturns<string> {
  return spawnSync('bun', [BIN, ...args], {
    cwd,
    input,
    encoding: 'utf8',
    timeout: 15000,
    env: extraEnv ? { ...process.env, ...extraEnv } : process.env,
  });
}

describe('Canon 0.8.8 Opus review fixes', () => {
  test('task abort validates task file + hook blocks abort and init --force unless unlocked; --blind-spec-reads requires --phase spec', () => {
    const ws = makeWs('task-lock', {
      'canon.toml': '[project]\nspec_version = "0.8"\nspecs_dir = "specs"\n\n[hook]\nblind_spec_reads = true\n',
      'specs/core.canon': 'canon 0.8\narea core\n  owns code "src/core/"\nrule id(x: Int) -> Int because "Identity." = x\n',
      'src/core/x.ts': 'export const id = (x: number) => x;\n',
    });
    const badBlind = cli(ws, ['task', 'init', 'feature', 'Add rule', '--area', 'core', '--blind-spec-reads']);
    expect(badBlind.status).toBe(2);
    expect(badBlind.stderr).toContain('--phase spec');

    const initOk = cli(ws, ['task', 'init', 'feature', 'Add rule', '--area', 'core', '--phase', 'spec']);
    expect(initOk.status).toBe(0);

    const abortManifest = cli(ws, ['task', 'abort', '--task', 'canon.toml']);
    expect(abortManifest.status).toBe(2);
    expect(existsSync(join(ws, 'canon.toml'))).toBe(true);

    const hookAbort = cli(
      ws,
      ['hook', 'pre-tool', '--format', 'claude'],
      JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'canon task abort' } }),
    );
    expect(hookAbort.status).toBe(2);

    const hookForce = cli(
      ws,
      ['hook', 'pre-tool', '--format', 'claude'],
      JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'canon task init --force feature x' } }),
    );
    expect(hookForce.status).toBe(2);

    const hookAbortUnlocked = cli(
      ws,
      ['hook', 'pre-tool', '--format', 'claude'],
      JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'canon task abort' } }),
      { CANON_TASK_UNLOCK: '1' },
    );
    expect(hookAbortUnlocked.status).toBe(0);

    for (const cmd of ['cat <src/core/x.ts', 'cat --file=src/core/x.ts', 'git show HEAD:src/core/x.ts', 'rg foo']) {
      const res = cli(ws, ['hook', 'pre-tool', '--format', 'claude'], JSON.stringify({ tool_name: 'Bash', tool_input: { command: cmd } }));
      expect(res.status).toBe(2);
    }
    for (const okCmd of ['rg foo specs/', 'cat specs/core.canon | grep rule']) {
      const res = cli(
        ws,
        ['hook', 'pre-tool', '--format', 'claude'],
        JSON.stringify({ tool_name: 'Bash', tool_input: { command: okCmd } }),
      );
      expect(res.status).toBe(0);
    }

    const abortOk = cli(ws, ['task', 'abort']);
    expect(abortOk.status).toBe(0);
    expect(existsSync(join(ws, '.canon/task.canon'))).toBe(false);
  });

  test('canon check --jobs 2 emits resolver E201 diagnostics once (not 1 + N times)', () => {
    const ws = makeWs('jobs-e201', {
      'canon.toml': '[project]\nspec_version = "0.8"\nspecs_dir = "specs"\ntarget = "typescript"\n',
      'specs/a.canon': 'canon 0.8\narea a\nuse missing_area::ghost\nrule r(x: Int) -> Int because "r." = x\n',
      'specs/b.canon':
        'canon 0.8\narea b\nstate { n: Int = 0 }\naction inc() -> Int because "Inc." { state.n := state.n + 1\n return next(state.n) }\n',
    });
    const j1 = cli(ws, ['check', '--json', '--jobs', '1', '--no-cache']);
    const j2 = cli(ws, ['check', '--json', '--jobs', '2', '--no-cache']);
    expect(j1.status).toBe(1);
    expect(j2.status).toBe(1);
    const d1 = (JSON.parse(j1.stdout) as { code: string }[]).filter(d => d.code === 'E201');
    const d2 = (JSON.parse(j2.stdout) as { code: string }[]).filter(d => d.code === 'E201');
    expect(d1.length).toBe(1);
    expect(d2.length).toBe(1);
  });

  test('boundary cache invalidates on codec options + default tsconfig.json; hygiene cache normalizes target case', () => {
    const baseCfg = parseCanonConfig('[project]\nspec_version = "0.8"\nspecs_dir = "specs"\n');
    const mkProg = (codecClause: string) => {
      const s = `canon 0.8\narea item\n  ${codecClause}\nrecord Payload { user_id: Int }\n`;
      const p = parse(s, 'specs/item.canon');
      expect(p.diagnostics.filter(d => d.severity === 'error')).toEqual([]);
      return checkProgram([{ file: 'specs/item.canon', ast: p.ast! }]).program;
    };
    const ws1 = makeWs('cache-ts', { 'tsconfig.json': '{"compilerOptions":{"strict":true}}' });
    const kPreserve = computeTargetBoundariesCacheKey(
      'typescript',
      baseCfg,
      ws1,
      [],
      mkProg('binds schema Payload = "../src/p.ts"::Payload'),
    );
    const kCamel = computeTargetBoundariesCacheKey(
      'typescript',
      baseCfg,
      ws1,
      [],
      mkProg('binds schema Payload = "../src/p.ts"::Payload with { field_case: "camel" }'),
    );
    expect(kPreserve).not.toBe(kCamel);

    writeFileSync(join(ws1, 'tsconfig.json'), '{"compilerOptions":{"strict":false,"paths":{"@x/*":["src/*"]}}}', 'utf8');
    const kTsEdited = computeTargetBoundariesCacheKey(
      'typescript',
      baseCfg,
      ws1,
      [],
      mkProg('binds schema Payload = "../src/p.ts"::Payload'),
    );
    expect(kTsEdited).not.toBe(kPreserve);

    const prog = mkProg('owns code "src/"');
    expect(computeTargetHygieneCacheKey('Python', baseCfg, [], prog)).toBe(computeTargetHygieneCacheKey('python', baseCfg, [], prog));
  });

  test('create ... when x != none supports Option field passthrough, unwrap_or, match x, and runs generated TS oracle', async () => {
    const spec = `canon 0.8

area tree

entity Node bound 3 {
  label: String
  parent: Node?
}

entity Leaf bound 3 {
  owner: Node
  parent_ref: Node?
  fallback_lbl: String
  matched_lbl: String
}

action make_node(label: String) -> Node because "Create root node."
{
  let n = create Node { label: label, parent: none }
  return n
}

action add_leaf(p: Node?, fb: Node) -> Leaf? because "Preserve Option fields while narrowing owner: Node."
{
  let lf = create Leaf {
    owner: p,
    parent_ref: p,
    fallback_lbl: unwrap_or(p, fb).label,
    matched_lbl: match p {
      | some(let n) => n.label
      | none => "none"
    }
  } when p != none
  return lf
}

example "some and none execution" because "Both p != none and p == none branches behave accurately."
{
  given root = create Node { label: "root", parent: none }
  step hit = add_leaf(some(root), root)
  step miss = add_leaf(none, root)
  expect hit != none
  expect miss == none
}
`;
    const p = parse(spec, 'specs/tree.canon');
    expect(p.diagnostics.filter(d => d.severity === 'error')).toEqual([]);
    const chk = checkProgram([{ file: 'specs/tree.canon', ast: p.ast! }]);
    expect(chk.diagnostics.filter(d => d.severity === 'error')).toEqual([]);
    const exDiags: Diagnostic[] = [];
    verifyExamples(chk.program.areaOrder[0]!, chk.program, exDiags);
    expect(exDiags.filter(d => d.severity === 'error')).toEqual([]);

    const tsCode = generateOracleCode(chk.program.areaOrder[0]!, chk.program);
    const modDir = makeWs('tree-oracle', { 'tree.ts': tsCode });
    if (existsSync(join(ROOT, 'node_modules'))) symlinkSync(join(ROOT, 'node_modules'), join(modDir, 'node_modules'), 'dir');
    const mod = (await import(join(modDir, 'tree.ts'))) as {
      createInitialState: () => unknown;
      stepAction: (
        s: unknown,
        call: { action: string; args: Record<string, unknown> },
      ) => {
        nextState: { entities: Record<string, Map<string, { parent_ref: string | null; fallback_lbl: string; matched_lbl: string }>> };
        outcome: { result: string | null };
      };
    };
    const s0 = mod.createInitialState();
    const resNode = mod.stepAction(s0, { action: 'make_node', args: { label: 'root' } });
    const rootHandle = resNode.outcome.result!;
    const resSome = mod.stepAction(resNode.nextState, { action: 'add_leaf', args: { p: rootHandle, fb: rootHandle } });
    expect(typeof resSome.outcome.result).toBe('string');
    const leaf = resSome.nextState.entities['Leaf']!.get(resSome.outcome.result!);
    expect(leaf?.parent_ref).toBe(rootHandle);
    expect(leaf?.fallback_lbl).toBe('root');
    expect(leaf?.matched_lbl).toBe('root');
    const resNone = mod.stepAction(resSome.nextState, { action: 'add_leaf', args: { p: null, fb: rootHandle } });
    expect(resNone.outcome.result).toBeNull();
  });

  test('witness traces keep empty pools, initialState on createInitialState throw, TS diamond %INIT%, and alias diamond replay', async () => {
    const leafSpec = `canon 0.8\narea leaf\nentity Box bound 2 { v: Int }\naction make_box() -> Box because "Create box." { let b = create Box { v: 1 }\n return b }\n`;
    const midSpec = `canon 0.8\narea mid\n  reads leaf\nstate { tag: Int = 0 }\n`;
    const topSpec = `canon 0.8\narea top\n  reads leaf, mid\nstate { n: Int = 0 }\naction bump() -> Int because "Inc." { state.n := state.n + 1\n return next(state.n) }\n`;
    const parsed = [
      { file: 'specs/leaf.canon', ast: parse(leafSpec, 'specs/leaf.canon').ast! },
      { file: 'specs/mid.canon', ast: parse(midSpec, 'specs/mid.canon').ast! },
      { file: 'specs/top.canon', ast: parse(topSpec, 'specs/top.canon').ast! },
    ];
    const prog = checkProgram(parsed).program;
    const leafTs = generateOracleCode(prog.areas.get('leaf')!, prog);
    const midTs = generateOracleCode(prog.areas.get('mid')!, prog);
    const topTs = generateOracleCode(prog.areas.get('top')!, prog);
    expect(topTs).not.toContain('fc.constant(base.mid)');

    const topDir = makeWs('top-diamond', { 'leaf.ts': leafTs, 'mid.ts': midTs, 'top.ts': topTs });
    if (existsSync(join(ROOT, 'node_modules'))) symlinkSync(join(ROOT, 'node_modules'), join(topDir, 'node_modules'), 'dir');
    const leafOracle = (await import(join(topDir, 'leaf.ts'))) as OracleModuleLike;
    const fakeDefaultOracle: OracleModuleLike = {
      ...leafOracle,
      createInitialState: bounds => {
        const st = leafOracle.createInitialState(bounds);
        (st.entities['Box'] as Map<string, unknown>).set('Box#1', { v: 9n });
        return st;
      },
    };
    const emptyWorld = leafOracle.createInitialState();
    const tr = buildFailureCanonicalTrace({ areaName: 'leaf', world: emptyWorld, oracle: fakeDefaultOracle, steps: [] });
    expect(tr.initialState?.entities?.['Box']).toEqual({});

    let capturedHydrateS0: { entities: Record<string, ReadonlyMap<string, unknown>> } | undefined;
    await replayCanonicalTrace({
      trace: tr,
      filePath: 'empty.witness.json',
      area: prog.areas.get('leaf')!,
      oracle: fakeDefaultOracle,
      adapter: {
        name: 'spy',
        init: async () => null,
        hydrate: async s0 => {
          capturedHydrateS0 = s0;
          return null;
        },
        step: async () => ({ action: 'make_box', result: 'Box#1' }),
      },
    });
    expect(capturedHydrateS0?.entities['Box']?.size).toBe(0);

    const throwingOracle: OracleModuleLike = {
      ...leafOracle,
      createInitialState: () => {
        throw new Error('boom');
      },
    };
    const trThrow = buildFailureCanonicalTrace({ areaName: 'leaf', world: emptyWorld, oracle: throwingOracle, steps: [] });
    expect(trThrow.initialState).toBeDefined();

    const topOracle = (await import(join(topDir, 'top.ts'))) as OracleModuleLike;
    let hydratedTop: { imported?: Record<string, { imported?: Record<string, unknown> }> } | undefined;
    await replayCanonicalTrace({
      trace: { version: '0.8', area: 'top', imported: { leaf: { entities: { Box: { 'Box#1': { v: { $int: '7' } } } } } }, steps: [] },
      filePath: 'diamond.witness.json',
      area: prog.areas.get('top')!,
      oracle: topOracle,
      adapter: {
        name: 'diamond-spy',
        init: async () => null,
        hydrate: async s0 => {
          hydratedTop = s0 as unknown as typeof hydratedTop;
          return null;
        },
        step: async () => ({ action: 'bump', result: 1 }),
      },
    });
    expect(hydratedTop?.imported?.['leaf']).toBe(hydratedTop?.imported?.['mid']?.imported?.['leaf'] as never);
  });

  test('Python witness replay decodes complex record/option args & fragment reachable law keeps fragment provenance', async () => {
    if (!HAS_PY_DEPS) return;
    const primary = `canon 0.8
area py_frag
  binds adapter mem for python = "../adapter.py"::adapter

record Req { qty: Int, note: String? }

state { total: Int = 0 }

action add_req(req: Req) -> Int because "Add qty."
{
  requires req.qty >= 0
  state.total := state.total + req.qty
  return next(state.total)
}
`;
    const frag = `canon 0.8
fragment area py_frag

law always_small [reachable] because "Must stay small."
{
  state.total >= 0
}
`;
    const failFrag = `canon 0.8
fragment area py_frag

law fail_now [reachable] because "Fails when total >= 1."
{
  state.total == 0
}
`;
    const ws = makeWs('py-frag-witness', {
      'specs/py_frag.canon': primary,
      'specs/py_frag_laws.canon': frag,
      'adapter.py': `def _init(atoms, handles, imported=None): return {"total": 0}
def _step(d, call, handles):
    d["total"] += call["args"]["req"]["qty"]
    return {"action": "add_req", "result": d["total"]}
adapter = {"name": "mem", "init": _init, "step": _step}
`,
    });
    const cfg = parseCanonConfig(
      '[project]\nspec_version = "0.8"\nspecs_dir = "specs"\ntarget = "python"\n[verification]\nfc_runs = 5\nfc_max_steps = 4\nfc_seed = 11\n',
    );
    const p1 = parse(primary, 'specs/py_frag.canon').ast!;
    const p2 = parse(frag, 'specs/py_frag_laws.canon').ast!;
    const chk = checkProgram([
      { file: 'specs/py_frag.canon', ast: p1 },
      { file: 'specs/py_frag_laws.canon', ast: p2 },
    ]);
    const pyCode = generatePythonOracleCode(chk.program.areaOrder[0]!, chk.program);
    mkdirSync(join(ws, '.gen'), { recursive: true });
    writeFileSync(join(ws, '.gen', 'py_frag.py'), pyCode, 'utf8');
    const res = await runPythonAreaTests({
      area: chk.program.areaOrder[0]!,
      program: chk.program,
      config: cfg,
      workspaceRoot: ws,
      outGenDir: join(ws, '.gen'),
      oracleFileName: 'py_frag.py',
      oracleCode: pyCode,
      witnesses: [
        {
          path: 'complex.witness.json',
          trace: {
            version: '0.8',
            area: 'py_frag',
            steps: [
              {
                action: 'add_req',
                args: { req: { qty: { $int: '3' }, note: { tag: 'some', value: 'hi' } } },
                expectedOutcome: { action: 'add_req', result: { $int: '3' } },
              },
            ],
          },
        },
      ],
      pythonBinOverride: PY_BIN,
    });
    expect({ crashes: res.crashes, diags: res.diagnostics.filter(d => d.severity === 'error') }).toEqual({ crashes: [], diags: [] });

    const p3 = parse(failFrag, 'specs/py_frag_laws.canon').ast!;
    const chkFail = checkProgram([
      { file: 'specs/py_frag.canon', ast: p1 },
      { file: 'specs/py_frag_laws.canon', ast: p3 },
    ]);
    const failPyCode = generatePythonOracleCode(chkFail.program.areaOrder[0]!, chkFail.program);
    mkdirSync(join(ws, '.gen2'), { recursive: true });
    writeFileSync(join(ws, '.gen2', 'py_frag.py'), failPyCode, 'utf8');
    const failRes = await runPythonAreaTests({
      area: chkFail.program.areaOrder[0]!,
      program: chkFail.program,
      config: cfg,
      workspaceRoot: ws,
      outGenDir: join(ws, '.gen2'),
      oracleFileName: 'py_frag.py',
      oracleCode: failPyCode,
      witnesses: [],
      pythonBinOverride: PY_BIN,
    });
    const e506 = failRes.diagnostics.find(d => d.code === 'E506');
    expect(e506).toBeDefined();
    expect(e506?.file).toBe('specs/py_frag_laws.canon');
    expect(e506?.span.start.line).toBe(4);
  });
});
