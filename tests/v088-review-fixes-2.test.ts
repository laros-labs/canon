import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, describe, expect, test } from 'bun:test';
import { computeTargetBoundariesCacheKey } from '../src/cli/check-cache.ts';
import { checkProgram, parse, parseCanonConfig, parseTaskContract, verifyExamples, type Diagnostic } from '../src/core/index.ts';
import { generatePythonOracleCode } from '../src/targets/python/emitter.ts';
import { PY_RUNNER_WITNESS_SCRIPT } from '../src/targets/python/py-runner-witness.ts';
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
  const dir = mkdtempSync(join(tmpdir(), `canon-v088-rev2-${prefix}-`));
  tempDirs.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(dir, rel);
    mkdirSync(join(abs, '..'), { recursive: true });
    writeFileSync(abs, content, 'utf8');
  }
  return dir;
}

describe('Canon 0.8.8 Opus round-2 fixes', () => {
  test('Python diamond reads witness replay aliases CanonRecord layers without TypeError', async () => {
    if (!HAS_PY_DEPS) return;
    const leafSpec = `canon 0.8\narea leaf\nentity Box bound 2 { v: Int }\naction make_box() -> Box because "Create." { let b = create Box { v: 1 }\n return b }\n`;
    const midSpec = `canon 0.8\narea mid\n  reads leaf\nstate { tag: Int = 0 }\n`;
    const topSpec = `canon 0.8\narea top\n  reads leaf, mid\n  binds adapter mem for python = "../adapter.py"::adapter\nstate { n: Int = 0 }\naction bump() -> Int because "Inc." { state.n := state.n + 1\n return next(state.n) }\n`;
    const ws = makeWs('py-diamond', {
      'specs/leaf.canon': leafSpec,
      'specs/mid.canon': midSpec,
      'specs/top.canon': topSpec,
      'adapter.py': `def _hydrate(s0, handles):
    assert s0.imported.leaf is s0.imported.mid.imported.leaf, "diamond alias broken"
    assert "Box#1" in s0.imported.leaf.entities["Box"], "leaf entity missing"
    assert s0.imported.mid.imported.leaf.entities["Box"]["Box#1"].v == 7
    return {"n": 0}
def _init(atoms, handles, imported=None): return {"n": 0}
def _step(d, call, handles):
    d["n"] += 1
    return {"action": "bump", "result": d["n"]}
adapter = {"name": "mem", "hydrate": _hydrate, "init": _init, "step": _step}
`,
    });
    const cfg = parseCanonConfig(
      '[project]\nspec_version = "0.8"\nspecs_dir = "specs"\ntarget = "python"\n[verification]\nfc_runs = 2\nfc_max_steps = 2\nfc_seed = 7\n',
    );
    const prog = checkProgram([
      { file: 'specs/leaf.canon', ast: parse(leafSpec, 'specs/leaf.canon').ast! },
      { file: 'specs/mid.canon', ast: parse(midSpec, 'specs/mid.canon').ast! },
      { file: 'specs/top.canon', ast: parse(topSpec, 'specs/top.canon').ast! },
    ]).program;
    const genDir = join(ws, '.gen');
    mkdirSync(genDir, { recursive: true });
    for (const a of prog.areaOrder) {
      writeFileSync(join(genDir, `${a.areaName}.py`), generatePythonOracleCode(a, prog), 'utf8');
    }
    const topPy = generatePythonOracleCode(prog.areas.get('top')!, prog);
    const res = await runPythonAreaTests({
      area: prog.areas.get('top')!,
      program: prog,
      config: cfg,
      workspaceRoot: ws,
      outGenDir: genDir,
      oracleFileName: 'top.py',
      oracleCode: topPy,
      witnesses: [
        {
          path: 'py-diamond.witness.json',
          trace: {
            version: '0.8',
            area: 'top',
            imported: {
              leaf: { entities: { Box: { 'Box#1': { v: { $int: '7' } } } } },
              mid: { imported: { leaf: { entities: { Box: { 'Box#1': { v: { $int: '99' } } } } } } },
            },
            steps: [],
          },
        },
      ],
      pythonBinOverride: PY_BIN,
    });
    expect({ crashes: res.crashes, diags: res.diagnostics.filter(d => d.severity === 'error') }).toEqual({ crashes: [], diags: [] });
  });

  test('Type-directed create ... when x != none supports Option rule arg, nested record Option field, p == some(fb), deref, and runs TS & Python', async () => {
    const spec = `canon 0.8

area tree2

entity Node bound 3 {
  label: String
}

record NestedOpt {
  ref: Node?
  matches_fb: Bool
  via_rule: String
}

entity Leaf bound 3 {
  owner: Node
  parent_ref: Node?
  nested: NestedOpt
  lbl: String
}

rule label_or_none(n: Node?) -> String because "Accept Option<Node> directly."
  = match n {
    | some(let x) => x.label
    | none => "none"
  }

action make_node(label: String) -> Node because "Create root."
{
  let n = create Node { label: label }
  return n
}

action add_leaf(p: Node?, fb: Node) -> Leaf? because "Exercise all Option positions inside create ... when."
{
  let lf = create Leaf {
    owner: p,
    parent_ref: p,
    nested: { ref: p, matches_fb: p == some(fb), via_rule: label_or_none(p) },
    lbl: p.label
  } when p != none
  return lf
}

example "some execution" because "All fields populate accurately when p != none."
{
  given root = create Node { label: "root" }
  step hit = add_leaf(some(root), root)
  expect hit != none
}
`;
    const p = parse(spec, 'specs/tree2.canon');
    expect(p.diagnostics.filter(d => d.severity === 'error')).toEqual([]);
    const chk = checkProgram([{ file: 'specs/tree2.canon', ast: p.ast! }]);
    expect(chk.diagnostics.filter(d => d.severity === 'error')).toEqual([]);
    const exDiags: Diagnostic[] = [];
    verifyExamples(chk.program.areaOrder[0]!, chk.program, exDiags);
    expect(exDiags.filter(d => d.severity === 'error')).toEqual([]);

    const tsCode = generateOracleCode(chk.program.areaOrder[0]!, chk.program);
    const modDir = makeWs('tree2-ts', { 'tree2.ts': tsCode });
    if (existsSync(join(ROOT, 'node_modules'))) symlinkSync(join(ROOT, 'node_modules'), join(modDir, 'node_modules'), 'dir');
    const mod = (await import(join(modDir, 'tree2.ts'))) as {
      createInitialState: () => unknown;
      stepAction: (
        s: unknown,
        call: { action: string; args: Record<string, unknown> },
      ) => {
        nextState: {
          entities: Record<
            string,
            Map<
              string,
              {
                owner: string;
                parent_ref: string | null;
                nested: { ref: string | null; matches_fb: boolean; via_rule: string };
                lbl: string;
              }
            >
          >;
        };
        outcome: { result: string | null };
      };
    };
    const rNode = mod.stepAction(mod.createInitialState(), { action: 'make_node', args: { label: 'root' } });
    const rh = rNode.outcome.result!;
    const rLeaf = mod.stepAction(rNode.nextState, { action: 'add_leaf', args: { p: rh, fb: rh } });
    const row = rLeaf.nextState.entities['Leaf']!.get(rLeaf.outcome.result!)!;
    expect(row.owner).toBe(rh);
    expect(row.parent_ref).toBe(rh);
    expect(row.nested).toEqual({ ref: rh, matches_fb: true, via_rule: 'root' });
    expect(row.lbl).toBe('root');

    if (HAS_PY_DEPS) {
      const pyCode = generatePythonOracleCode(chk.program.areaOrder[0]!, chk.program);
      const pyDir = makeWs('tree2-py', { 'tree2.py': pyCode });
      const pyRun = spawnSync(
        PY_BIN,
        [
          '-c',
          `import sys; sys.path.insert(0, ${JSON.stringify(pyDir)}); import tree2
s0 = tree2.create_initial_state()
r1 = tree2.step_action(s0, tree2.ActionCall(action="make_node", args={"label": "root"}))
rh = r1.outcome.result
r2 = tree2.step_action(r1.next_state, tree2.ActionCall(action="add_leaf", args={"p": rh, "fb": rh}))
row = r2.next_state.entities["Leaf"][r2.outcome.result]
assert row.owner == rh and row.parent_ref == rh and row.nested.matches_fb is True and row.nested.via_rule == "root" and row.lbl == "root"
`,
        ],
        { encoding: 'utf8' },
      );
      expect({ status: pyRun.status, err: pyRun.stderr }).toEqual({ status: 0, err: '' });
    }
  });

  test('extractRefinedIntRange handles where over Int(a..b) aliases; Python keyword field + IntEnum trace; parser E703 & blind globs', async () => {
    // 1. extractRefinedIntRange with where over Int(a..b)
    const rangeSpec = `canon 0.8
area ranges
type Bounded = Int(min: 0, max: 100) where self >= 10
type Wide = Int where self >= 0 and self <= 200
rule widen(x: Wide) -> Wide because "Accept wide." = x
rule call_widen(b: Bounded) -> Wide because "Narrow subrange widens cleanly." = widen(b)
example "widen bounded" because "Valid." { expect call_widen(25) == 25 }
`;
    const rParsed = parse(rangeSpec, 'specs/ranges.canon');
    expect(rParsed.diagnostics.filter(d => d.severity === 'error')).toEqual([]);
    const rChecked = checkProgram([{ file: 'specs/ranges.canon', ast: rParsed.ast! }]);
    expect(rChecked.diagnostics.filter(d => d.severity === 'error')).toEqual([]);

    // 2. Python witness replay with keyword field `from` serialized as `from_`, plus IntEnum before int in _to_trace_json
    if (HAS_PY_DEPS) {
      const kwSpec = `canon 0.8
area kw_rec
  binds adapter mem for python = "../adapter.py"::adapter
record Packet { from: String, qty: Int }
state { count: Int = 0 }
action forward(pkt: Packet) -> String because "Forward packet." {
  requires pkt.qty >= 0
  state.count := state.count + pkt.qty
  return pkt.from
}
`;
      const kwWs = makeWs('py-kw-field', {
        'specs/kw_rec.canon': kwSpec,
        'adapter.py': `def _init(atoms, handles, imported=None): return None
def _step(d, call, handles): return {"action": "forward", "result": call["args"]["pkt"]["from"]}
adapter = {"name": "mem", "init": _init, "step": _step}
`,
      });
      const cfg = parseCanonConfig(
        '[project]\nspec_version = "0.8"\nspecs_dir = "specs"\ntarget = "python"\n[verification]\nfc_runs = 2\nfc_max_steps = 2\nfc_seed = 3\n',
      );
      const kwProg = checkProgram([{ file: 'specs/kw_rec.canon', ast: parse(kwSpec, 'specs/kw_rec.canon').ast! }]).program;
      const kwPy = generatePythonOracleCode(kwProg.areaOrder[0]!, kwProg);
      mkdirSync(join(kwWs, '.gen'), { recursive: true });
      writeFileSync(join(kwWs, '.gen', 'kw_rec.py'), kwPy, 'utf8');
      const kwRes = await runPythonAreaTests({
        area: kwProg.areaOrder[0]!,
        program: kwProg,
        config: cfg,
        workspaceRoot: kwWs,
        outGenDir: join(kwWs, '.gen'),
        oracleFileName: 'kw_rec.py',
        oracleCode: kwPy,
        witnesses: [
          {
            path: 'kw.witness.json',
            trace: {
              version: '0.8',
              area: 'kw_rec',
              steps: [
                {
                  action: 'forward',
                  args: { pkt: { from_: 'alice', qty: { $int: '2' } } },
                  expectedOutcome: { action: 'forward', result: 'alice' },
                },
              ],
            },
          },
        ],
        pythonBinOverride: PY_BIN,
      });
      expect({ crashes: kwRes.crashes, diags: kwRes.diagnostics.filter(d => d.severity === 'error') }).toEqual({ crashes: [], diags: [] });

      const enumCheck = spawnSync(
        PY_BIN,
        [
          '-c',
          `import enum, dataclasses, re, random\ndef _get(o, *ns, default=None):\n    return default\ndef _extract_dict(v): return v if isinstance(v, dict) else {}\n${PY_RUNNER_WITNESS_SCRIPT}\nclass Code(enum.IntEnum):\n    LOW = 1\nassert _to_trace_json(Code.LOW) == 1, repr(_to_trace_json(Code.LOW))\n`,
        ],
        { encoding: 'utf8' },
      );
      expect({ status: enumCheck.status, err: enumCheck.stderr }).toEqual({ status: 0, err: '' });
    }

    // 3. Hand-edited blind_spec_reads: true without phase: spec rejected with E703
    const badTask = parseTaskContract(
      `canon task 0.8\ntask feature "No phase" {\n  blind_spec_reads: true\n  scope { allow_code: ["src/"] }\n}\n`,
      '.canon/task.canon',
    );
    expect(badTask.diagnostics.some(d => d.code === 'E703' && d.message.includes('phase: spec'))).toBe(true);

    // 4. Hook blind globs & recursive search commands
    const ws = makeWs('blind-globs', {
      'canon.toml': '[project]\nspec_version = "0.8"\nspecs_dir = "specs"\n\n[hook]\nblind_spec_reads = true\n',
      'specs/core.canon': 'canon 0.8\narea core\n  owns code "src/core/"\nrule id(x: Int) -> Int because "Identity." = x\n',
      '.canon/task.canon':
        'canon task 0.8\ntask feature "Spec" {\n  base: "HEAD"\n  phase: spec\n  scope { allow_spec: [+rule core] allow_code: [owns(core)] }\n}\n',
    });
    for (const cmd of ['cat src/core/**', 'head src/c*/x.ts', 'ls -R', 'tree', 'egrep -r foo']) {
      const r = spawnSync('bun', [BIN, 'hook', 'pre-tool', '--format', 'claude'], {
        cwd: ws,
        input: JSON.stringify({ tool_name: 'Bash', tool_input: { command: cmd } }),
        encoding: 'utf8',
      });
      expect(r.status).toBe(2);
    }
    for (const okCmd of ['cat specs/**', 'ls specs/']) {
      const r = spawnSync('bun', [BIN, 'hook', 'pre-tool', '--format', 'claude'], {
        cwd: ws,
        input: JSON.stringify({ tool_name: 'Bash', tool_input: { command: okCmd } }),
        encoding: 'utf8',
      });
      expect(r.status).toBe(0);
    }
  });

  test('TS oracle widens const _ret / _retVal / _errVal / let annotations on narrowed union variant literals before refinement switches', () => {
    const spec = `canon 0.8

area next_step_ref

type WaitMs = Int where self >= 0

type NextStep = stop | main(WaitMs) | fallback(WaitMs)

entity Item bound 2 {
  id: Int
}

type Lookup = missing | found(Item)

state {
  active: Bool = true
}

rule fn_after(x: Int) -> NextStep because "Return stop directly as narrowed literal."
  = if x >= 0 then stop else stop

rule let_after(x: Int) -> NextStep because "Return narrowed union literal through annotated let."
  = let ns: NextStep = stop; if x >= 0 then ns else ns

rule match_literal() -> Int because "Match narrowed union literal directly without TS2339."
  = match stop {
    | stop => 0
    | main(let w) => w
    | fallback(let w) => w
  }

action make_item(id: Int) -> Item because "Allocate Item."
{
  let it = create Item { id: id }
  return it
}

action find_none() -> Lookup because "Return missing directly so compileEntityPresenceCheck handles union-with-entity narrowing."
{
  return missing
}

action step_stop(fail_fast: Bool) -> NextStep ! NextStep because "Return and refuse with narrowed union variants."
{
  refuse when fail_fast => stop
  return stop
}

query q_stop() -> NextStep because "Query returning narrowed union literal."
{
  return stop
}

example "checks ok" because "All calls execute cleanly."
{
  step r1 = step_stop(false)
  step r2 = step_stop(true)
  step q = q_stop()
  step it = make_item(1)
  step l = find_none()
  expect it != it or l == missing
  expect r1 == ok(stop)
  expect r2 == err(stop)
  expect q == stop
  expect l == missing
  expect fn_after(1) == stop
  expect let_after(1) == stop
  expect match_literal() == 0
}
`;
    const p = parse(spec, 'specs/next_step_ref.canon');
    expect(p.diagnostics.filter(d => d.severity === 'error')).toEqual([]);
    const chk = checkProgram([{ file: 'specs/next_step_ref.canon', ast: p.ast! }]);
    expect(chk.diagnostics.filter(d => d.severity === 'error')).toEqual([]);

    const tsCode = generateOracleCode(chk.program.areaOrder[0]!, chk.program);
    const dir = makeWs('ts-union-ret-rf', {
      'next_step_ref.ts': tsCode,
      'tsconfig.json': JSON.stringify({
        compilerOptions: {
          strict: true,
          target: 'ES2022',
          module: 'ESNext',
          moduleResolution: 'bundler',
          noEmit: true,
          skipLibCheck: true,
        },
      }),
    });
    if (existsSync(join(ROOT, 'node_modules'))) symlinkSync(join(ROOT, 'node_modules'), join(dir, 'node_modules'), 'dir');
    const tsChk = spawnSync(process.execPath, ['check', '-p', join(dir, 'tsconfig.json')], { cwd: dir, encoding: 'utf8' });
    expect({ status: tsChk.status, msg: tsChk.status === 0 ? '' : `${tsChk.stdout}\n${tsChk.stderr}` }).toEqual({ status: 0, msg: '' });
  });

  test('canon test guards arbActionByName and queries when reads / imported entity pools are empty', async () => {
    const ws = makeWs('reads-empty-pool', {
      'canon.toml': '[project]\nspec_version = "0.8"\nspecs_dir = "specs"\n\n[verification]\nfc_runs = 25\nfc_max_steps = 6\nfc_seed = 7\n',
      'specs/owner.canon': `canon 0.8
area owner
entity Tenant bound 3 {
  tag: Int
}
action mk_tenant(tag: Int) -> Tenant because "Create a tenant."
{
  let t = create Tenant { tag: tag }
  return t
}
`,
      'specs/egress.canon': `canon 0.8
area egress
  reads owner
  binds adapter live_egress for typescript = "../adapter.ts"::egressAdapter
use owner::{ Tenant }
state {
  sent: Int = 0
}
action ping() -> Int because "Ping without imported entity."
{
  state.sent := state.sent + 1
  return next(state.sent)
}
action send_for(t: Tenant) -> Int because "Send using imported Tenant."
{
  state.sent := state.sent + 1
  return next(state.sent)
}
law nonneg_sent [reachable]
  because "Sent counter never drops below 0."
  { state.sent >= 0 }
`,
      'specs/egress_ro.canon': `canon 0.8
area egress_ro
  reads owner
use owner::{ Tenant }
state {
  ok: Bool = true
}
action touch() -> Bool because "Simple action so reachable laws run too."
{
  return state.ok
}
action check_t(t: Tenant) -> Bool because "Action requiring imported Tenant in unbound area."
{
  return state.ok
}
law always_ok [reachable]
  because "State remains ok."
  { state.ok }
`,
      'specs/egress_queries.canon': `canon 0.8
area egress_queries
  reads owner
  binds adapter ro_egress for typescript = "../ro_adapter.ts"::roAdapter
use owner::{ Tenant }
query get_tag(t: Tenant) -> Int because "Query requiring imported Tenant."
{
  return t.tag
}
`,
      'adapter.ts': `export const egressAdapter = {
  name: 'live_egress',
  init() { return { sent: 0 }; },
  step(d: { sent: number }, call: { action: string }) {
    d.sent += 1;
    return { action: call.action, result: d.sent };
  },
};
`,
      'ro_adapter.ts': `export const roAdapter = {
  name: 'ro_egress',
  init(_a: unknown, _h: unknown, imp: { owner: { entities: { Tenant: ReadonlyMap<string, { tag: number }> } } }) {
    return { tags: imp.owner.entities.Tenant };
  },
  step() {
    throw new Error('no actions in egress_queries');
  },
  query(d: { tags: ReadonlyMap<string, { tag: number }> }, call: { query: string; args: { t: string } }) {
    return { query: call.query, result: d.tags.get(call.args.t)?.tag ?? 0 };
  },
};
`,
    });
    if (existsSync(join(ROOT, 'node_modules'))) symlinkSync(join(ROOT, 'node_modules'), join(ws, 'node_modules'), 'dir');

    // Verify canSampleAction and eager arbActionByName guards in generated oracle
    const pOwner = parse(readFileSync(join(ws, 'specs/owner.canon'), 'utf8'), 'specs/owner.canon').ast!;
    const pEgress = parse(readFileSync(join(ws, 'specs/egress.canon'), 'utf8'), 'specs/egress.canon').ast!;
    const chk = checkProgram([
      { file: 'specs/owner.canon', ast: pOwner },
      { file: 'specs/egress.canon', ast: pEgress },
    ]);
    expect(chk.diagnostics.filter(d => d.severity === 'error')).toEqual([]);
    const oracleCode = generateOracleCode(chk.program.areas.get('egress')!, chk.program);
    writeFileSync(join(ws, 'egress.oracle.check.ts'), oracleCode, 'utf8');
    const mod = await import(join(ws, 'egress.oracle.check.ts'));
    const emptyState = mod.createInitialState();
    expect(mod.canSampleAction.ping(emptyState)).toBe(true);
    expect(mod.canSampleAction.send_for(emptyState)).toBe(false);
    expect(() => mod.arbActionByName.send_for(emptyState)).toThrow('Empty entity or atom pool for action send_for');

    const cli = spawnSync('bun', [BIN, 'test', '--area', 'egress', '--area', 'egress_ro', '--area', 'egress_queries'], {
      cwd: ws,
      encoding: 'utf8',
    });
    expect({ status: cli.status, stderr: cli.stderr }).toEqual({ status: 0, stderr: '' });
  });

  test('Option narrowing syncs closure + generic rule args; env-only batch does not hang; hook-blind regex/grep safe; array tsconfig cache key', async () => {
    // 1. #7 + #8: closure & generic rule Option narrowing in checker + IR + runtime
    const narSpec = `canon 0.8
area opt_generic
entity Node bound 2 {
  v: Int
  nxt: Option<Node>
}
entity Out bound 2 {
  reached: Int
  val: Int
}
rule pick_second<T>(a: T, b: Int) -> Int because "Polymorphic a with concrete b." = b
action run_narrow(opt_b: Option<Int>) -> Int because "Exercises closure + generic rule Option narrowing inside create ... when."
{
  let n = create Node { v: 1, nxt: none }
  let step_opt = some(n)
  let o = create Out {
    reached: size(closure(x in { n }: step_opt)),
    val: pick_second("k", opt_b),
  } when step_opt != none and opt_b != none
  return match o {
    | some(let out_rec) => out_rec.reached + out_rec.val
    | none => 0
  }
}
example "ok" because "Runs cleanly in evaluator."
{
  step res = run_narrow(some(5))
  expect res == 6
}
`;
    const np = parse(narSpec, 'specs/opt_generic.canon');
    expect(np.diagnostics.filter(d => d.severity === 'error')).toEqual([]);
    const nchk = checkProgram([{ file: 'specs/opt_generic.canon', ast: np.ast! }]);
    expect(nchk.diagnostics.filter(d => d.severity === 'error')).toEqual([]);
    const nExDiags: Diagnostic[] = [];
    verifyExamples(nchk.program.areaOrder[0]!, nchk.program, nExDiags);
    expect(nExDiags.filter(d => d.severity === 'error')).toEqual([]);

    // 2. #9: env action sampleable while non-env action requires empty imported pool does not hang
    const envWs = makeWs('env-empty-pool', {
      'canon.toml': '[project]\nspec_version = "0.8"\nspecs_dir = "specs"\n\n[verification]\nfc_runs = 6\nfc_max_steps = 4\n',
      'specs/up.canon':
        'canon 0.8\narea up\nentity Tok bound 2 { k: Int }\naction mk() -> Tok because "Make tok." { let t = create Tok { k: 1 }\n return t }\n',
      'specs/down.canon': `canon 0.8
area down
  reads up
  binds adapter ad for typescript = "../ad.ts"::ad
use up::{ Tok }
state { n: Int = 0 }
env action clock() -> Int because "Tick clock." { state.n := state.n + 1\n return next(state.n) }
action use_tok(t: Tok) -> Int because "Use tok." { return state.n }
`,
      'ad.ts':
        'export const ad = { name: "ad", init() { return {}; }, step(_d: unknown, call: { action: string }) { return { action: call.action, result: 0 }; } };\n',
    });
    if (existsSync(join(ROOT, 'node_modules'))) symlinkSync(join(ROOT, 'node_modules'), join(envWs, 'node_modules'), 'dir');
    const envRun = spawnSync('bun', [BIN, 'test', '--area', 'down'], { cwd: envWs, encoding: 'utf8', timeout: 8000 });
    expect({ status: envRun.status, stderr: envRun.stderr }).toEqual({ status: 0, stderr: '' });

    // 3. #10: hook-blind regex safety (`[foo`) and skipping search pattern positional (`rg "s*" specs/...`)
    const hWs = makeWs('hook-regex', {
      'canon.toml': '[project]\nspec_version = "0.8"\nspecs_dir = "specs"\n\n[hook]\nblind_spec_reads = true\n',
      'specs/core.canon': 'canon 0.8\narea core\n  owns code "src/core/"\nrule id(x: Int) -> Int because "Id." = x\n',
      '.canon/task.canon':
        'canon task 0.8\ntask feature "Spec" {\n  base: "HEAD"\n  phase: spec\n  scope { allow_spec: [+rule core] allow_code: [owns(core)] }\n}\n',
    });
    for (const okCmd of [
      'grep "[foo" specs/core.canon',
      'rg "s*" specs/core.canon',
      'rg -e "s*" specs/core.canon',
      'rg --regexp="s*" specs/core.canon',
      'cat "[foo"',
    ]) {
      const r = spawnSync('bun', [BIN, 'hook', 'pre-tool', '--format', 'claude'], {
        cwd: hWs,
        input: JSON.stringify({ tool_name: 'Bash', tool_input: { command: okCmd } }),
        encoding: 'utf8',
      });
      expect(r.status).toBe(0);
    }
    const blockedCmd = spawnSync('bun', [BIN, 'hook', 'pre-tool', '--format', 'claude'], {
      cwd: hWs,
      input: JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'rg -e "s*" src/core/x.ts' } }),
      encoding: 'utf8',
    });
    expect(blockedCmd.status).not.toBe(0);

    // 4. #14a: array [targets.typescript] tsconfig invalidates boundary cache key
    const cWs = makeWs('arr-tsconfig', {
      'tsconfig.a.json': '{"compilerOptions":{"strict":true}}',
      'tsconfig.b.json': '{"compilerOptions":{"strict":true}}',
    });
    const arrCfg = parseCanonConfig(
      '[project]\nspec_version = "0.8"\nspecs_dir = "specs"\n[targets.typescript]\ntsconfig = ["tsconfig.a.json", "tsconfig.b.json"]\n',
    );
    const prog = checkProgram([
      { file: 'specs/s.canon', ast: parse('canon 0.8\narea s\nrule id(x: Int) -> Int because "Id." = x\n', 'specs/s.canon').ast! },
    ]).program;
    const k1 = computeTargetBoundariesCacheKey('ts', arrCfg, cWs, [], prog);
    writeFileSync(join(cWs, 'tsconfig.b.json'), '{"compilerOptions":{"strict":false}}', 'utf8');
    const k2 = computeTargetBoundariesCacheKey('ts', arrCfg, cWs, [], prog);
    expect(k2).not.toBe(k1);
  });
});
