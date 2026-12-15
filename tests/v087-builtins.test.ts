import { describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { checkProgram, format, parse } from '../src/core/index.ts';

const ROOT = join(import.meta.dir, '..');
const BIN = join(ROOT, 'src/cli/bin.ts');
const VENV_PY = '/tmp/canon-py-venv/bin/python3';

function hasPythonHypothesis(): boolean {
  if (!existsSync(VENV_PY)) return false;
  const r = spawnSync(VENV_PY, ['-c', 'import hypothesis'], { encoding: 'utf8' });
  return r.status === 0;
}

describe('0.8.7 Built-ins: terminal(...) and join_over(...)', () => {
  test('terminal and join_over parse, format idempotently, typecheck, and evaluate in core', () => {
    const src = `canon 0.8
area chains

lattice Role = guest < reader < editor < admin

entity Node {
  var role: Role,
  var next: Option<Node>,
}

rule terminal_role(start: Node) -> Role
  because "Follows next to terminal node and falls back to guest on cycle."
  = match terminal(n in start: n.next) {
    | some(let leaf) => leaf.role
    | none => guest
  }

rule combine_roles(lvls: Set<Role>) -> Role
  because "Joins all roles in the set or returns lattice bottom."
  = join_over(r in lvls: r)

action add_node(r: Role, nxt: Option<Node>) -> Node
  because "Creates a node pointing to optional next node."
{
  let n = create Node {
    role: r,
    next: nxt,
  }
  return n
}

action link_cycle(a: Node, b: Node)
  because "Links a -> b -> a to form a cycle."
{
  a.next := some(b)
  b.next := some(a)
}

example "terminal acyclic, cyclic, and join_over empty/non-empty"
  because "Verifies core evaluation for terminal and join_over built-ins."
{
  step leaf = add_node(admin, none)
  step mid = add_node(editor, some(leaf))
  step head = add_node(reader, some(mid))
  expect terminal_role(head) == admin
  expect terminal_role(leaf) == admin

  expect combine_roles({}) == guest
  expect combine_roles({reader, editor}) == editor
  expect combine_roles({reader, admin}) == admin

  step link_cycle(head, mid)
  expect terminal_role(head) == guest
}
`;
    const parsed = parse(src, 'chains.canon');
    expect(parsed.diagnostics).toEqual([]);
    expect(parsed.ast).not.toBeNull();

    const formattedOnce = format(parsed.ast!);
    const reparsed = parse(formattedOnce, 'chains.canon');
    expect(reparsed.diagnostics).toEqual([]);
    expect(format(reparsed.ast!)).toBe(formattedOnce);

    const chk = checkProgram([{ file: 'chains.canon', ast: parsed.ast! }]);
    expect(chk.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
  });

  test('terminal cycle detection evaluates to none in core, TypeScript oracle, and Python oracle', () => {
    const dir = mkdtempSync(join(tmpdir(), 'canon-v087-builtins-'));
    try {
      mkdirSync(join(dir, 'specs'), { recursive: true });
      const specSrc = `canon 0.8
area hop_graph

lattice Sec = pub < internal < secret

entity HopNode {
  val: Int,
  var next: Option<HopNode>,
}

rule walk_to_end(start: HopNode) -> Option<Int>
  because "Walks HopNode chain until none or cycle."
  = match terminal(n in start: n.next) {
    | some(let leaf) => some(leaf.val)
    | none => none
  }

rule effective_sec(lvls: Set<Sec>) -> Sec
  because "Joins security levels across set, defaulting to lattice bottom."
  = join_over(s in lvls: s)

action mk_hop(v: Int, nxt: Option<HopNode>) -> HopNode
  because "Allocates a hop node."
{
  let h = create HopNode { val: v, next: nxt }
  return h
}

action make_cycle(a: HopNode, b: HopNode)
  because "Introduces an a -> b -> a cycle."
{
  a.next := some(b)
  b.next := some(a)
}

example "terminal stops on acyclic end and detects runtime cycle"
  because "Acyclic walk resolves 2 while cyclic walk yields none."
{
  step n2 = mk_hop(2, none)
  step n1 = mk_hop(1, some(n2))
  step n0 = mk_hop(0, some(n1))
  expect unwrap_or(walk_to_end(n0), -1) == 2
  expect effective_sec({}) == pub
  expect effective_sec({pub, secret}) == secret
  step make_cycle(n0, n1)
  expect walk_to_end(n0) == none
}

law terminal_and_join_pure [pure]
  because "Empty join is bottom and self-join is idempotent."
{
  for any s: Sec:
    effective_sec({}) == pub and effective_sec({s}) == s
}
`;
      writeFileSync(join(dir, 'canon.toml'), '[project]\nspecs_dir = "specs"\ntarget = "typescript"\n', 'utf8');
      writeFileSync(join(dir, 'specs', 'hop_graph.canon'), specSrc, 'utf8');

      // Core eval check + examples
      const parsed = parse(specSrc, 'specs/hop_graph.canon');
      expect(parsed.diagnostics).toEqual([]);
      const chk = checkProgram([{ file: 'specs/hop_graph.canon', ast: parsed.ast! }]);
      expect(chk.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);

      // TypeScript oracle via CLI
      const tsRun = spawnSync(process.execPath, [BIN, 'test', '--runs', '5', '--json'], {
        cwd: dir,
        encoding: 'utf8',
        timeout: 30000,
      });
      expect(tsRun.status).toBe(0);

      // Python oracle via CLI when pytest/hypothesis venv is present
      if (hasPythonHypothesis()) {
        writeFileSync(
          join(dir, 'canon.toml'),
          `[project]\nspecs_dir = "specs"\ntarget = "python"\n[targets.python]\npython = "${VENV_PY}"\n`,
          'utf8',
        );
        const pyRun = spawnSync(process.execPath, [BIN, 'test', '--runs', '5', '--json'], {
          cwd: dir,
          encoding: 'utf8',
          timeout: 30000,
        });
        expect(pyRun.status).toBe(0);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('review regressions: terminal LUB widening, next() in step laws/returns, shadowing E203, polyglot binds & E508/E205, CLI target normalization, and nested schema-repro', () => {
    // 1. terminal(...) subset/refined LUB widening & unsound narrow step rejection (E205), plus E203 shadowing
    const lubValidSpec = `canon 0.8
area terminal_lub
enum Color = red | blue | green
subset Warm = red | blue
type Pos = Int where self > 0

rule walk_color(start: Warm) -> Option<Color>
  because "Step widens Warm to Color via LUB."
  = terminal(c in start: match c {
    | red => some(green)
    | blue => none
    | green => none
  })

rule count_down(start: Pos) -> Option<Int>
  because "Step returns 0 (Int), widening Pos to Int."
  = terminal(x in start: if x > 1 then some(x - 1) else if x == 1 then some(0) else none)

example "widened terminal runs cleanly"
  because "Warm -> green -> none returns some(green), Pos(1) -> 0 -> none returns some(0)."
{
  expect walk_color(red) == some(green)
  expect count_down(1) == some(0)
}
`;
    const parsedValidLub = parse(lubValidSpec, 'specs/terminal_lub.canon');
    expect(parsedValidLub.diagnostics).toEqual([]);
    const chkValidLub = checkProgram([{ file: 'specs/terminal_lub.canon', ast: parsedValidLub.ast! }]);
    expect(chkValidLub.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);

    // Unsound narrow use: parameter typed Pos is treated as Int because step returns some(0), so passing x to take_pos(Pos) inside step fails E205!
    const unsoundStepSpec = `canon 0.8
area bad_lub
type Pos = Int where self > 0
rule need_pos(p: Pos) -> Option<Int> because "Requires positive." = some(p - 1)
rule bad_walk(start: Pos) -> Option<Int>
  because "Passing widened binder x: Int into need_pos(Pos) must fail."
  = terminal(x in start: if x == 1 then some(0) else need_pos(x))
`;
    const badLubAst = parse(unsoundStepSpec, 'bad_lub.canon').ast!;
    const badLubChk = checkProgram([{ file: 'bad_lub.canon', ast: badLubAst }]);
    expect(badLubChk.diagnostics.some((d) => d.severity === 'error' && d.code === 'E205')).toBe(true);

    // Shadowing terminal and join_over as rule/param names fails E203
    const shadowSpec = `canon 0.8
area shadow_builtins
rule terminal(join_over: Int) -> Int because "Shadows built-ins." = join_over
`;
    const shadowChk = checkProgram([{ file: 'shadow.canon', ast: parse(shadowSpec, 'shadow.canon').ast! }]);
    expect(shadowChk.diagnostics.some((d) => d.code === 'E203')).toBe(true);

    // 2. next(...) inside terminal and join_over in step laws & action returns in Core
    const nextBuiltinsSpec = `canon 0.8
area next_chains
lattice Role = guest < editor < admin
entity Node {
  var role: Role,
  var next_node: Option<Node>,
}
action add_node(r: Role) -> Node
  because "Creates a node so link_and_walk is reachable."
{
  let n = create Node { role: r, next_node: none }
  return n
}
action link_and_walk(a: Node, b: Node, r: Role) -> (Option<Node>, Role)
  because "Links a -> b and evaluates next() inside terminal and join_over on post-state."
{
  a.next_node := some(b)
  b.role := r
  return (terminal(n in a: next(n.next_node)), join_over(n in {a, b}: next(n.role)))
}
law post_step_next [reachable]
  because "Step law evaluates next() inside terminal and join_over."
{
  for any step:
    all(a in instances(Node):
      (next(a.next_node) != none implies terminal(n in a: next(n.next_node)) != none) and
      join_over(n in instances(Node): next(n.role)) >= guest
    )
}
example "action returns and step laws with next() inside terminal/join_over pass"
  because "Exercises Core pre-effects and example-laws."
{
  given a = create Node { role: guest, next_node: none }
  given b = create Node { role: guest, next_node: none }
  step res = link_and_walk(a, b, admin)
  expect res == (some(b), admin)
}
`;
    const nextAst = parse(nextBuiltinsSpec, 'next_chains.canon').ast!;
    const nextChk = checkProgram([{ file: 'next_chains.canon', ast: nextAst }]);
    expect(nextChk.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);

    // 3. Polyglot binds fn on Canon rule, conflicting cross-target signatures (E205), unknown target alias (E508)
    const polyCanonRuleSpec = `canon 0.8
area poly_rule
  binds fn double_val for typescript = "../src/ops.ts"::doubleVal
  binds fn double_val for python = "../py/ops.py"::double_val
rule double_val(x: Int) -> Int because "Canonical rule also implemented in TS and Python." = x * 2
`;
    const polyChk = checkProgram([{ file: 'poly_rule.canon', ast: parse(polyCanonRuleSpec, 'poly_rule.canon').ast! }]);
    expect(polyChk.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);

    const conflictSigSpec = `canon 0.8
area bad_sig
  binds fn f(x: Int) -> Int for typescript = "../src/ops.ts"::f
  binds fn f(x: String) -> Int for python = "../py/ops.py"::f
`;
    const conflictChk = checkProgram([{ file: 'bad_sig.canon', ast: parse(conflictSigSpec, 'bad_sig.canon').ast! }]);
    expect(conflictChk.diagnostics.some((d) => d.code === 'E205')).toBe(true);

    const typoTargetSpec = `canon 0.8
area bad_target
  binds fn f(x: Int) -> Int for typescirpt = "../src/ops.ts"::f
`;
    const typoChk = checkProgram([{ file: 'bad_target.canon', ast: parse(typoTargetSpec, 'bad_target.canon').ast! }]);
    expect(typoChk.diagnostics.some((d) => d.code === 'E508')).toBe(true);

    // 4. Multi-target terminal LUB oracle + CLI target errors + nested schema-repro on refined_alias
    const dir = mkdtempSync(join(tmpdir(), 'canon-v087-builtins-reg-'));
    try {
      mkdirSync(join(dir, 'specs'), { recursive: true });
      mkdirSync(join(dir, 'src'), { recursive: true });
      writeFileSync(
        join(dir, 'canon.toml'),
        `[project]\nspecs_dir = "specs"\ntarget = "typescript"\n[verification]\nfc_runs = 5\n`,
        'utf8',
      );
      writeFileSync(join(dir, 'specs/terminal_lub.canon'), lubValidSpec, 'utf8');
      writeFileSync(
        join(dir, 'src/schemas.ts'),
        `export const PosRecSchema = {
  safeParse(v: unknown) {
    const obj = v as { code?: unknown };
    return obj && typeof obj.code === 'number' && Number.isInteger(obj.code) && obj.code >= 10
      ? { success: true as const, data: v }
      : { success: false as const, error: { message: 'Must be >= 10' } };
  },
};
`,
        'utf8',
      );
      writeFileSync(
        join(dir, 'specs/schema_nest.canon'),
        `canon 0.8
area schema_nest
  binds schema PosRec for typescript = "../src/schemas.ts"::PosRecSchema
record PosRec { code: Int }
example "nested schema inside Map/Option rejects bad value"
  because "Triggers recursive collectMatchingSchemaValues through Option<Map<String, PosRec>>."
{
  let empty_m: Map<String, PosRec> = map_empty()
  let m: Option<Map<String, PosRec>> = some(put(empty_m, "bad", PosRec { code: 3 }))
  expect m != none
}
`,
        'utf8',
      );

      // Nested schema-repro fails live canon test on PosCode = 3 (< 10 in live schema)
      const schemaFail = spawnSync(process.execPath, [BIN, 'test', '--area', 'schema_nest', '--json'], {
        cwd: dir,
        encoding: 'utf8',
        timeout: 30000,
      });
      expect(schemaFail.status).toBe(1);
      expect(schemaFail.stdout).toContain('Must be >= 10');

      // Valid terminal LUB oracle passes TS & Python
      const lubTs = spawnSync(process.execPath, [BIN, 'test', '--area', 'terminal_lub', '--runs', '5', '--json'], {
        cwd: dir,
        encoding: 'utf8',
        timeout: 30000,
      });
      expect(lubTs.status).toBe(0);

      // CLI target normalization & error reporting
      const bogusCheck = spawnSync(process.execPath, [BIN, 'check', '--target', 'bogus', 'specs/terminal_lub.canon'], {
        cwd: dir,
        encoding: 'utf8',
        timeout: 30000,
      });
      expect(bogusCheck.status).toBe(2);

      const bogusCodegen = spawnSync(process.execPath, [BIN, 'codegen', '--target', 'bogus'], {
        cwd: dir,
        encoding: 'utf8',
        timeout: 30000,
      });
      expect(bogusCodegen.status).toBe(2);
      expect(bogusCodegen.stderr).toContain('ts-app');
      expect(bogusCodegen.stderr).toContain('python-app');
      expect(bogusCodegen.stderr).toContain('python');

      if (hasPythonHypothesis()) {
        writeFileSync(
          join(dir, 'canon.toml'),
          `[project]\nspecs_dir = "specs"\ntarget = "python"\n[targets.python]\npython = "${VENV_PY}"\n`,
          'utf8',
        );
        const pyUpper = spawnSync(process.execPath, [BIN, 'test', '--area', 'terminal_lub', '--target', 'PY', '--runs', '3', '--json'], {
          cwd: dir,
          encoding: 'utf8',
          timeout: 30000,
        });
        expect(pyUpper.status).toBe(0);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('final audit regressions: terminal @lbl widening + elemHint ambiguous enum, case-insensitive codegen, subprocess worker spec-only payload, and polyglot repro + given entity/create', () => {
    // 1. terminal(...) with @lbl label during widening + elemHint ambiguous enum member in both Core and IR lowering
    const specSrc = `canon 0.8
area term_lbl_hint
enum A = shared_k | a_only
subset SubA = a_only
enum B = shared_k | b_only
type Pos = Int where self > 0

law labeled_widen_law [pure]
  because "Step carries @lbl label and widens Pos to Int without duplicate-label E202."
{
  for any x: Pos:
    terminal(cur in x: if (@lbl: cur == 1) then some(0) else none) != none or true
}

rule walk_ambig(start: SubA) -> Option<A>
  because "Uses expected Option<A> hint to disambiguate shared_k."
  = terminal(x in start: if x == a_only then some(shared_k) else none)

example "labeled widening and disambiguated terminal pass"
  because "Evaluates cleanly in Core and targets."
{
  expect walk_ambig(a_only) == some(shared_k)
}
`;
    const parsedTerm = parse(specSrc, 'specs/term_lbl_hint.canon');
    expect(parsedTerm.diagnostics).toEqual([]);
    const chk = checkProgram([{ file: 'specs/term_lbl_hint.canon', ast: parsedTerm.ast! }]);
    expect(chk.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);

    const dir = mkdtempSync(join(tmpdir(), 'canon-v087-final-b-'));
    try {
      mkdirSync(join(dir, 'specs'), { recursive: true });
      mkdirSync(join(dir, 'src'), { recursive: true });
      mkdirSync(join(dir, 'out'), { recursive: true });
      writeFileSync(join(dir, 'specs/term_lbl_hint.canon'), specSrc, 'utf8');
      // Include a non-Canon TS file with broken syntax-if-parsed-as-canon (canon test subprocess must NOT Canon-parse src/*.ts)
      writeFileSync(join(dir, 'src/not_canon.ts'), 'export const brokenIfParsedAsCanon = () => ({ @@@ });\n', 'utf8');
      writeFileSync(
        join(dir, 'canon.toml'),
        `[project]\nspecs_dir = "specs"\ngen_dir = ".canon-gen"\ntarget = "typescript"\n[verification]\nfc_runs = 5\n`,
        'utf8',
      );

      // Case-insensitive --target TS and --target TS-APP succeed
      const upperTs = spawnSync(process.execPath, [BIN, 'codegen', '--target', 'TS', '--out-dir', 'out', 'specs/term_lbl_hint.canon'], {
        cwd: dir,
        encoding: 'utf8',
        timeout: 30000,
      });
      if (upperTs.status !== 0) throw new Error(`upperTs failed (${upperTs.status}): stdout=${upperTs.stdout}\nstderr=${upperTs.stderr}`);
      expect(upperTs.status).toBe(0);
      const upperApp = spawnSync(process.execPath, [BIN, 'codegen', '--target', 'TS-APP', '--out-dir', 'out', 'specs/term_lbl_hint.canon'], {
        cwd: dir,
        encoding: 'utf8',
        timeout: 30000,
      });
      expect(upperApp.status).toBe(0);

      // Subprocess worker test passes cleanly and ignores non-spec TS file when running canon test
      const subRun = spawnSync(process.execPath, [BIN, 'test', '--area', 'term_lbl_hint', '--runs', '5', '--json'], {
        cwd: dir,
        encoding: 'utf8',
        timeout: 30000,
      });
      expect(subRun.status).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }

    // 2. Polyglot repro + given atom/entity/create in collectExampleEvaluatedValues
    const repo = mkdtempSync(join(tmpdir(), 'canon-v087-poly-repro-'));
    try {
      const git = (args: readonly string[]) => spawnSync('git', args, { cwd: repo, encoding: 'utf8' });
      git(['init']);
      git(['config', 'user.email', 'test@example.com']);
      git(['config', 'user.name', 'Test']);
      mkdirSync(join(repo, 'specs'), { recursive: true });
      mkdirSync(join(repo, 'src'), { recursive: true });

      const targetsToml = hasPythonHypothesis()
        ? `[project]\nspecs_dir = "specs"\ntargets = ["typescript", "python"]\n[targets.python]\npython = "${VENV_PY}"\n[verification]\nfc_runs = 3\n`
        : `[project]\nspecs_dir = "specs"\ntargets = ["typescript"]\n[verification]\nfc_runs = 3\n`;
      writeFileSync(join(repo, 'canon.toml'), targetsToml, 'utf8');
      writeFileSync(
        join(repo, 'src/impl.ts'),
        `export function bump(x: number): number { return x + 1; }
export const ItemSchema = {
  safeParse(v: unknown) {
    const o = v as { code?: number };
    return typeof o?.code === 'number' && o.code >= 10 ? { success: true as const, data: v } : { success: false as const, error: { message: 'code < 10' } };
  },
};
`,
        'utf8',
      );
      const specBody = `canon 0.8
area poly_repro
  binds fn bump(x: Int) -> Int for typescript = "../src/impl.ts"::bump
  binds schema ItemRec for typescript = "../src/impl.ts"::ItemSchema
atom Tag bound 2 { label: String }
entity Item bound 2 { code: Int }
record ItemRec { code: Int(range: 10..100) }
action make_item(t: Tag, c: Int) -> Item
  because "Creates item."
{
  let it = create Item { code: c }
  return it
}
example "ts-only repro with given atom and create"
  because "Must pass on HEAD after fix while failing on base."
{
  given t: Tag
  given it = create Item { code: 20 }
  expect bump(10) == 10 and ItemRec { code: 20 }.code == 20
}
`;
      writeFileSync(join(repo, 'specs/poly_repro.canon'), specBody, 'utf8');
      git(['add', '.']);
      git(['commit', '-m', 'base']);

      // Fix TS bump on HEAD -> polyglot workspace must NOT falsely fail on TS-only on binds repro!
      writeFileSync(
        join(repo, 'src/impl.ts'),
        `export function bump(x: number): number { return x; }
export const ItemSchema = {
  safeParse(v: unknown) {
    const o = v as { code?: number };
    return typeof o?.code === 'number' && o.code >= 10 ? { success: true as const, data: v } : { success: false as const, error: { message: 'code < 10' } };
  },
};
`,
        'utf8',
      );
      mkdirSync(join(repo, '.canon'), { recursive: true });
      writeFileSync(
        join(repo, '.canon/task.canon'),
        `canon task 0.8
task bugfix "fix ts bump" {
  base: "HEAD"
  repro {
    example poly_repro::"ts-only repro with given atom and create" on binds
  }
  scope {
    allow_code: ["src/"]
  }
  verify {
    areas: [poly_repro]
  }
}
`,
        'utf8',
      );
      const verifyRes = spawnSync(process.execPath, [BIN, 'task', 'verify'], { cwd: repo, encoding: 'utf8', timeout: 30000 });
      if (verifyRes.status !== 0) {
        throw new Error(`polyglot task verify failed (${verifyRes.status}):\nstdout=${verifyRes.stdout}\nstderr=${verifyRes.stderr}`);
      }
      expect(verifyRes.status).toBe(0);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  }, 45_000);
});
