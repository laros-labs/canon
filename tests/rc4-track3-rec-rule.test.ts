import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  checkProgram,
  createDefaultVerificationBackendRegistry,
  createZ3VerificationBackend,
  encodeProvePureSmt,
  evalIrRule,
  extractAreaLawObligations,
  format,
  getOrLowerArea,
  parse,
  runPureLawPortfolio,
  type CanonValue,
  type Diagnostic,
  type EmittedFile,
  type ProgramEnv,
  type SmtSolverExecutor,
} from '../src/core/index.ts';
import { inlineLocalPureCalls } from '../src/core/ir/egraph-inline.ts';
import { runZ3ReachTraceBmc } from '../src/core/smt/bmc.ts';
import { verifyExamples } from '../src/core/runtime/examples.ts';
import { detectZ3Executor } from '../src/cli/z3-driver.ts';
import { generateMarkdownForArea } from '../src/targets/markdown/emitter.ts';
import { compilePythonFamily } from '../src/targets/python/family.ts';
import { compileRustFamily } from '../src/targets/rust/family.ts';
import { compileTsFamily } from '../src/targets/ts/family.ts';
import { emitJsFromProgram } from '../src/targets/ts/js-emit-helper.ts';
import { runRustGeneratedModule } from './consolidation/observation-runner.ts';
import { typecheckEmittedJsFiles } from './dogfood-adapters/javascript-binds.ts';

function compileSpec(src: string, fileName = 'rec_rules.canon'): ProgramEnv {
  const parsed = parse(src, fileName, { checkFileName: false });
  const parseErrs = parsed.diagnostics.filter(d => d.severity === 'error');
  expect(parseErrs).toEqual([]);
  const checked = checkProgram([{ file: fileName, ast: parsed.ast! }]);
  const checkErrs = checked.diagnostics.filter(d => d.severity === 'error');
  expect(checkErrs).toEqual([]);
  return checked.program;
}

function checkDiags(src: string, fileName = 'rec_diag.canon') {
  const parsed = parse(src, fileName, { checkFileName: false });
  if (parsed.ast === null) return parsed.diagnostics;
  const checked = checkProgram([{ file: fileName, ast: parsed.ast }]);
  return [...parsed.diagnostics, ...checked.diagnostics];
}

function writeFiles(root: string, files: readonly EmittedFile[]): void {
  for (const f of files) {
    const abs = join(root, f.path);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, f.content, 'utf8');
  }
}

const REC_PARITY_SPEC = `canon 1.0
area rec_rules

const MAX_TREE_DEPTH: Int = 8

pub rec type Tree depth MAX_TREE_DEPTH =
  | leaf(Int)
  | node(Tree, Tree)

pub rec rule tree_size(t: Tree) -> Int depth MAX_TREE_DEPTH
  because "Count all nodes in a bounded binary tree."
  = match t {
    | leaf(_) => 1
    | node(let l, let r) => 1 + tree_size(l) + tree_size(r)
  }

pub rec rule tree_depth(t: Tree) -> Int depth 8
  because "Compute height of a bounded binary tree."
  = match t {
    | leaf(_) => 1
    | node(let l, let r) => let dl = tree_depth(l); let dr = tree_depth(r); 1 + (if dl > dr then dl else dr)
  }

pub rec rule even_down(n: Int) -> Bool depth 4
  because "Mutually recursive parity check bounded to depth 4."
  = if n <= 0 then true else odd_down(n - 1)

rec rule odd_down(n: Int) -> Bool depth 4
  because "Private mutually recursive partner for even_down."
  = if n <= 0 then false else even_down(n - 1)

pub rec rule tree_exceed(t: Tree) -> Int depth 2
  because "Low-depth recursive rule to exercise depth-exceeded trapping on Tree."
  = match t {
    | leaf(_) => 1
    | node(let l, let r) => 1 + tree_exceed(l) + tree_exceed(r)
  }

example "within depth succeeds"
  because "Tree and mutual recursion within bounds succeed." {
  let small = node(leaf(1), node(leaf(2), leaf(3)))
  expect tree_size(small) == 5
  expect tree_depth(small) == 3
  expect even_down(4) == true
  expect even_down(3) == false
}
`;

const DEPTH_EXCEEDED_EXAMPLE_SPEC = `canon 1.0
area rec_abort

pub rec rule even_down(n: Int) -> Bool depth 4
  because "Parity check bounded to depth 4."
  = if n <= 0 then true else odd_down(n - 1)

rec rule odd_down(n: Int) -> Bool depth 4
  because "Partner for even_down."
  = if n <= 0 then false else even_down(n - 1)

example "exceeding depth aborts with E506"
  because "Depth 5 exceeds bound 4." {
  expect even_down(5) == false
}
`;

const SMT_REC_SPEC = `canon 1.0
area rec_smt

pub rec rule countdown(n: Int) -> Int depth 4
  because "Count down to zero bounded to depth 4."
  = if n <= 0 then 0 else 1 + countdown(n - 1)

law countdown_non_negative [pure]
  because "Check non-negativity over unbounded Int (must never claim unbounded proved after truncation)." {
  for any n: Int:
    countdown(n) >= 0
}

law countdown_always_zero [pure]
  because "Intentionally false law with counterexample within depth 4." {
  for any n: Int where n >= 0 and n <= 3:
    countdown(n) == 0
}
`;

describe('RC4 Track 3: Depth-Bounded Structural Recursion (rec rule ... depth N)', () => {
  test('static diagnostics: E101, E227, E212, E210 and formatter round-trip', () => {
    // 1. Missing depth on rec rule -> E101
    const missingDepth = checkDiags(`canon 1.0
area d1
rec rule f(n: Int) -> Int
  because "Missing depth."
  = if n <= 0 then 0 else f(n - 1)
`);
    expect(missingDepth.some(d => d.code === 'E101' && d.message.includes('requires "depth N"'))).toBe(true);

    // 2. depth N without rec -> E101
    const depthWithoutRec = checkDiags(`canon 1.0
area d2
rule f(n: Int) -> Int depth 4
  because "Depth without rec."
  = n
`);
    expect(depthWithoutRec.some(d => d.code === 'E101' && d.message.includes('requires "rec rule"'))).toBe(true);

    // 3. Out-of-range depth 0 and depth 65 -> E227
    const depthZero = checkDiags(`canon 1.0
area d3
rec rule f(n: Int) -> Int depth 0
  because "Zero depth."
  = n
`);
    expect(depthZero.some(d => d.code === 'E227')).toBe(true);

    const depthTooBig = checkDiags(`canon 1.0
area d4
const TOO_DEEP: Int = 65
rec rule f(n: Int) -> Int depth TOO_DEEP
  because "Depth 65 exceeds 64."
  = n
`);
    expect(depthTooBig.some(d => d.code === 'E227')).toBe(true);

    // 4. Impure rec rule (direct state read) -> E212
    const impureDirect = checkDiags(`canon 1.0
area d5
state { count: Int = 0 }
rec rule f(n: Int) -> Int depth 4
  because "Reads mutable state."
  = if n <= 0 then state.count else f(n - 1)
`);
    expect(impureDirect.some(d => d.code === 'E212')).toBe(true);

    // 5. Impure mutually recursive SCC -> E212 on both members
    const impureMutual = checkDiags(`canon 1.0
area d6
state { offset: Int = 1 }
rec rule a(n: Int) -> Int depth 4
  because "Calls impure partner b."
  = if n <= 0 then 0 else b(n - 1)
rec rule b(n: Int) -> Int depth 4
  because "Reads state."
  = if n <= 0 then state.offset else a(n - 1)
`);
    const e212s = impureMutual.filter(d => d.code === 'E212');
    expect(e212s.length).toBeGreaterThanOrEqual(2);

    // 6. Non-rec cycle -> E210
    const nonRecCycle = checkDiags(`canon 1.0
area d7
rule a(n: Int) -> Int
  because "Calls b."
  = b(n)
rule b(n: Int) -> Int
  because "Calls a."
  = a(n)
`);
    expect(nonRecCycle.some(d => d.code === 'E210')).toBe(true);

    // 7. Mixed rec + non-rec cycle -> E210
    const mixedCycle = checkDiags(`canon 1.0
area d8
rec rule a(n: Int) -> Int depth 4
  because "Calls non-rec b."
  = if n <= 0 then 0 else b(n - 1)
rule b(n: Int) -> Int
  because "Calls rec a without rec."
  = a(n)
`);
    expect(mixedCycle.some(d => d.code === 'E210')).toBe(true);

    // 8. Formatter idempotency & ghost rec rule syntax
    const fmtSrc = `canon 1.0
area fmt_rec

const D: Int = 6

pub rec rule f(n: Int) -> Int depth 4
  because "Self recursive."
  = if n <= 0 then 0 else f(n - 1)

ghost rec rule g(n: Int) -> Int depth D
  because "Ghost recursive."
  = if n <= 0 then 0 else g(n - 1)
`;
    const p1 = parse(fmtSrc, 'fmt_rec.canon', { checkFileName: false });
    expect(p1.diagnostics.filter(d => d.severity === 'error')).toEqual([]);
    const out1 = format(p1.ast!);
    expect(out1).toContain('pub rec rule f(n: Int) -> Int depth 4');
    expect(out1).toContain('ghost rec rule g(n: Int) -> Int depth D');
    const p2 = parse(out1, 'fmt_rec.canon', { checkFileName: false });
    expect(p2.diagnostics.filter(d => d.severity === 'error')).toEqual([]);
    const out2 = format(p2.ast!);
    expect(out2).toBe(out1);
  });

  test('Core evaluator, E-graph inliner cap, examples (E506 on exceed), and Markdown rendering', () => {
    const program = compileSpec(REC_PARITY_SPEC);
    const area = program.areas.get('rec_rules')!;
    const irArea = getOrLowerArea(area, program);

    // Examples pass within depth
    const okDiags: Diagnostic[] = [];
    verifyExamples(area, program, okDiags);
    expect(okDiags.filter(d => d.severity === 'error')).toEqual([]);

    // E-graph inliner terminates cleanly on recursive rules without infinite looping
    const evenRule = irArea.rulesByName.get('even_down')!;
    expect(evenRule.isRec).toBe(true);
    expect(evenRule.maxDepth).toBe(4);
    expect(evenRule.recScc).toEqual(['even_down', 'odd_down']);
    if (evenRule.body.kind === 'expr') {
      const inlined = inlineLocalPureCalls(evenRule.body.expr, irArea, 6);
      expect(inlined).toBeDefined();
    }

    // Direct Core evaluation within depth vs exceeding depth
    const mkLeaf = (n: bigint): CanonValue => ({
      kind: 'union',
      typeName: 'Tree',
      variant: 'leaf',
      ordinal: 0,
      args: [{ kind: 'int', value: n }],
    });
    const mkNode = (l: CanonValue, r: CanonValue): CanonValue => ({
      kind: 'union',
      typeName: 'Tree',
      variant: 'node',
      ordinal: 1,
      args: [l, r],
    });
    const tree3 = mkNode(mkLeaf(1n), mkNode(mkLeaf(2n), mkLeaf(3n)));
    const tree4 = mkNode(mkLeaf(0n), tree3);

    expect(evalIrRule(irArea.rulesByName.get('tree_size')!, [tree3], irArea, area, program, 0)).toEqual({
      kind: 'int',
      value: 5n,
    });
    expect(evalIrRule(irArea.rulesByName.get('tree_depth')!, [tree3], irArea, area, program, 0)).toEqual({
      kind: 'int',
      value: 3n,
    });
    expect(evalIrRule(evenRule, [{ kind: 'int', value: 4n }], irArea, area, program, 0)).toEqual({
      kind: 'bool',
      value: true,
    });
    expect(() => evalIrRule(evenRule, [{ kind: 'int', value: 5n }], irArea, area, program, 0)).toThrow(/exceeded depth 4/);
    expect(() => evalIrRule(irArea.rulesByName.get('tree_exceed')!, [tree4], irArea, area, program, 0)).toThrow(
      /exceeded depth 2/,
    );

    // Example hitting exceeded depth aborts cleanly via EvalAbortError
    const abortDiags = checkDiags(DEPTH_EXCEEDED_EXAMPLE_SPEC, 'rec_abort.canon');
    expect(abortDiags.some(d => (d.code === 'E401' || d.code === 'E506') && d.message.includes('exceeded depth 4'))).toBe(true);

    // Markdown mentions depth bound
    const md = generateMarkdownForArea(area, program, { audience: 'dev' });
    expect(md).toContain('Recursive rule bounded to depth');
  });

  test('4-target parity + runtime depth-exceeded control: TS, JS (checkJs), Python, Rust (-D warnings)', async () => {
    const program = compileSpec(REC_PARITY_SPEC);
    const work = mkdtempSync(join(tmpdir(), 'canon-rc4-track3-'));
    try {
      // --- 1. TypeScript ---
      const tsOpts = {
        features: ['app'] as const,
        defaultOutDir: 'gen',
        codegen: { runtime_roots: ['rec_rules'], runtime: 'shared' as const, exports: 'auto' as const, function_case: 'camel' as const },
      };
      const tsFiles = compileTsFamily(program, tsOpts);
      const tsRoot = join(work, 'ts');
      writeFiles(tsRoot, tsFiles);
      const tsRulesFile = tsFiles.find(f => f.path.endsWith('.rules.canon.ts') || f.path.endsWith('rec_rules.canon.ts'))!;
      expect(tsRulesFile).toBeDefined();
      // Public signatures must NOT expose _rem
      expect(tsRulesFile.content).toContain('export function treeSize(t: Tree): number');
      expect(tsRulesFile.content).toContain('export function evenDown(n: number): boolean');
      expect(tsRulesFile.content).not.toMatch(/export function (?:treeSize|evenDown)\([^)]*_rem/);

      const tsMod = await import(pathToFileURL(join(tsRoot, tsRulesFile.path)).href);
      const jsTree3 = {
        kind: 'node',
        args: [{ kind: 'leaf', args: [1] }, { kind: 'node', args: [{ kind: 'leaf', args: [2] }, { kind: 'leaf', args: [3] }] }],
      };
      const jsTree4 = { kind: 'node', args: [{ kind: 'leaf', args: [0] }, jsTree3] };
      expect(tsMod.treeSize(jsTree3)).toBe(5);
      expect(tsMod.treeDepth(jsTree3)).toBe(3);
      expect(tsMod.evenDown(0)).toBe(true);
      expect(tsMod.evenDown(3)).toBe(false);
      expect(tsMod.evenDown(4)).toBe(true);
      expect(() => tsMod.evenDown(5)).toThrow(RangeError);
      expect(() => tsMod.treeExceed(jsTree4)).toThrow(RangeError);

      // --- 2. JavaScript (ESM + JSDoc + tsc --allowJs --checkJs --strict --noEmit) ---
      const jsFiles = emitJsFromProgram(program, tsOpts);
      const checkJsErrs = typecheckEmittedJsFiles(jsFiles);
      if (checkJsErrs.length > 0) {
        throw new Error(`JS strict --checkJs failed:\n${checkJsErrs.join('\n')}`);
      }
      expect(checkJsErrs).toEqual([]);
      const jsRoot = join(work, 'js');
      writeFiles(jsRoot, jsFiles);
      const jsRulesFile = jsFiles.find(f => f.path.endsWith('.rules.canon.js') || f.path.endsWith('rec_rules.canon.js'))!;
      expect(jsRulesFile).toBeDefined();
      const jsMod = await import(pathToFileURL(join(jsRoot, jsRulesFile.path)).href);
      expect(jsMod.treeSize(jsTree3)).toBe(5);
      expect(jsMod.treeDepth(jsTree3)).toBe(3);
      expect(jsMod.evenDown(4)).toBe(true);
      expect(jsMod.evenDown(3)).toBe(false);
      expect(() => jsMod.evenDown(5)).toThrow(RangeError);
      expect(() => jsMod.treeExceed(jsTree4)).toThrow(RangeError);

      // --- 3. Python ---
      const pyFiles = compilePythonFamily(program, { features: ['app'], defaultOutDir: 'py' });
      writeFiles(work, pyFiles);
      const pyRuleFile = pyFiles.find(f => f.path.endsWith('.py') && f.content.includes('def tree_size('))!;
      expect(pyRuleFile).toBeDefined();
      expect(pyRuleFile.content).not.toMatch(/def (?:tree_size|even_down)\([^)]*_rem/);
      const pyModName = pyRuleFile.path.split('/').pop()!.replace(/\.py$/, '');
      const pyDir = dirname(join(work, pyRuleFile.path));
      const pyDriver = `
import sys, json
sys.path.insert(0, ${JSON.stringify(pyDir)})
import ${pyModName} as mod

tree3 = {"kind": "node", "args": [{"kind": "leaf", "args": [1]}, {"kind": "node", "args": [{"kind": "leaf", "args": [2]}, {"kind": "leaf", "args": [3]}]}]}
tree4 = {"kind": "node", "args": [{"kind": "leaf", "args": [0]}, tree3]}

err_even = None
try:
    mod.even_down(5)
except RecursionError as e:
    err_even = str(e)

err_tree = None
try:
    mod.tree_exceed(tree4)
except RecursionError as e:
    err_tree = str(e)

print(json.dumps({
    "size": mod.tree_size(tree3),
    "depth": mod.tree_depth(tree3),
    "even4": mod.even_down(4),
    "even3": mod.even_down(3),
    "err_even": err_even,
    "err_tree": err_tree,
}))
`;
      const pyRes = spawnSync('python3', ['-c', pyDriver], { encoding: 'utf8' });
      if (pyRes.status !== 0) {
        throw new Error(`Python failed:\n${pyRes.stderr}\n${pyRes.stdout}`);
      }
      const pyOut = JSON.parse(pyRes.stdout.trim());
      expect(pyOut.size).toBe(5);
      expect(pyOut.depth).toBe(3);
      expect(pyOut.even4).toBe(true);
      expect(pyOut.even3).toBe(false);
      expect(pyOut.err_even).toContain('exceeded depth 4');
      expect(pyOut.err_tree).toContain('exceeded depth 2');

      // --- 4. Rust (Edition 2024, #![forbid(unsafe_code)], -D warnings) ---
      const rsEmitted = compileRustFamily(program, { features: ['app'], defaultOutDir: 'gen' });
      const rsRulesFile = rsEmitted.find(f => f.content.includes('pub fn tree_size('))!;
      expect(rsRulesFile).toBeDefined();
      expect(rsRulesFile.content).not.toMatch(/pub fn (?:tree_size|even_down)\([^)]*_rem/);
      const rsFiles: { path: string; content: string }[] = [];
      const rsMods: string[] = [];
      for (const f of rsEmitted) {
        const base = f.path.split('/').pop()!;
        const modName = base === '_runtime.canon.rs' ? '_runtime' : base.replace(/\.canon\.rs$/, '');
        rsFiles.push({ path: `${modName}.rs`, content: f.content });
        rsMods.push(`mod ${modName};`);
      }
      const mainRs = `${rsMods.join('\n')}
use rec_rules::*;

fn main() {
    let tree3 = Tree::Node(
        Box::new(Tree::Leaf(1)),
        Box::new(Tree::Node(Box::new(Tree::Leaf(2)), Box::new(Tree::Leaf(3)))),
    );
    let tree4 = Tree::Node(Box::new(Tree::Leaf(0)), Box::new(tree3.clone()));
    assert_eq!(tree_size(&tree3), 5);
    assert_eq!(tree_depth(&tree3), 3);
    assert_eq!(even_down(0), true);
    assert_eq!(even_down(3), false);
    assert_eq!(even_down(4), true);

    let p_even = std::panic::catch_unwind(|| even_down(5));
    assert!(p_even.is_err(), "expected panic when even_down exceeds depth 4");

    let p_tree = std::panic::catch_unwind(|| tree_exceed(&tree4));
    assert!(p_tree.is_err(), "expected panic when tree_exceed exceeds depth 2");

    println!("RUST_REC_OK");
}
`;
      const rsRun = await runRustGeneratedModule({ files: rsFiles, mainRs });
      if (!rsRun.compileOk || rsRun.runStatus !== 0) {
        throw new Error(`Rust verification failed:\nCOMPILE:\n${rsRun.compileOutput}\nSTDERR:\n${rsRun.stderr}\nSTDOUT:\n${rsRun.stdout}`);
      }
      expect(rsRun.stdout.trim()).toBe('RUST_REC_OK');
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  }, 60_000);

  test('Z3 SMT soundness: depth-truncated law NEVER emits unbounded proved verdict', async () => {
    const program = compileSpec(SMT_REC_SPEC, 'rec_smt.canon');
    const area = program.areas.get('rec_smt')!;
    const irArea = getOrLowerArea(area, program);
    const nonNegLaw = irArea.laws.find(l => l.name === 'countdown_non_negative')!;
    const falseLaw = irArea.laws.find(l => l.name === 'countdown_always_zero')!;

    // Verify SMT encoding records truncation explicitly
    const enc = encodeProvePureSmt({
      capability: 'prove_pure',
      area,
      irArea,
      program,
      law: nonNegLaw,
    });
    expect(enc.supported).toBe(true);
    if (enc.supported) {
      expect(enc.value.recTruncated).toBeDefined();
      expect(enc.value.recTruncated?.maxDepth).toBe(4);
      expect(enc.value.recTruncated?.rules).toContain('countdown');
    }

    // Even if a solver returns `unsat`, verdict MUST NOT be `proved` (smt_unsat)
    const alwaysUnsatMock: SmtSolverExecutor = {
      id: 'mock-unsat',
      async solve() {
        return { status: 'unsat', elapsedMs: 1 };
      },
      solveSync() {
        return { status: 'unsat', elapsedMs: 1 };
      },
    };
    const mockReg = createDefaultVerificationBackendRegistry();
    mockReg.register(createZ3VerificationBackend(alwaysUnsatMock));
    const mockOut = await runPureLawPortfolio({
      law: nonNegLaw,
      area,
      program,
      registry: mockReg,
      preferredSolverId: 'z3',
    });
    expect(mockOut.verdict.kind).not.toBe('proved');
    expect(mockOut.verdict.kind).toBe('unknown');

    // Live Z3 check when Z3 is available in the environment
    const liveZ3 = await detectZ3Executor();
    if (liveZ3 !== null) {
      const liveReg = createDefaultVerificationBackendRegistry();
      liveReg.register(createZ3VerificationBackend(liveZ3));

      // Unbounded law over truncated rec rule must NEVER be labeled proved
      const liveTrunc = await runPureLawPortfolio({
        law: nonNegLaw,
        area,
        program,
        registry: liveReg,
        preferredSolverId: 'z3',
      });
      expect(liveTrunc.verdict.kind).not.toBe('proved');

      // False law with counterexample within depth 4 still finds a genuine witness
      const liveBug = await runPureLawPortfolio({
        law: falseLaw,
        area,
        program,
        registry: liveReg,
        preferredSolverId: 'z3',
      });
      expect(liveBug.verdict.kind).toBe('witness');
    }

    // #139-5: Spurious SAT model that relies on unconstrained rec_trunc_* past depth 4 MUST be rejected directly by Z3 backend
    const truncWhereSpec = `canon 1.0
area rec_smt_trunc

pub rec rule countdown(n: Int) -> Int depth 3
  because "Count down bounded to depth 3."
  = if n <= 0 then 0 else 1 + countdown(n - 1)

law spurious_trunc_guard [pure]
  because "Where guard cannot be satisfied within depth 3; solver fabricating rec_trunc_countdown=42 at n=5 must be rejected." {
  for any n: Int where n >= 0 and countdown(n) == 42:
    n == 999
}
`;
    const twProg = compileSpec(truncWhereSpec, 'rec_smt_trunc.canon');
    const twArea = twProg.areas.get('rec_smt_trunc')!;
    const twIr = getOrLowerArea(twArea, twProg);
    const twLaw = twIr.laws.find(l => l.name === 'spurious_trunc_guard')!;
    const fakeTruncSat: SmtSolverExecutor = {
      id: 'mock-trunc-sat',
      async solve() {
        return { status: 'sat', modelText: '((q_n 5))', elapsedMs: 1 };
      },
      solveSync() {
        return { status: 'sat', modelText: '((q_n 5))', elapsedMs: 1 };
      },
    };
    const directVerdict = await createZ3VerificationBackend(fakeTruncSat).verify!({
      capability: 'prove_pure',
      area: twArea,
      irArea: twIr,
      program: twProg,
      law: twLaw,
    });
    expect(directVerdict.kind).toBe('unknown');

    // #139-5: BMC cleanly rejects rec rule instead of silently hitting hardcoded depth-32 cap
    const bmcRecSpec = `canon 1.0
area rec_bmc
state { x: Int = 0 }
rec rule count_up(n: Int) -> Int depth 3
  because "Bounded recursive rule."
  = if n <= 0 then 0 else 1 + count_up(n - 1)
action bump()
  because "Uses rec rule in action." {
  state.x := count_up(state.x + 1)
}
law reach_x [reachable, steps 2]
  because "Reachability over rec rule." {
  state.x == 2
}
`;
    const bmcProg = compileSpec(bmcRecSpec, 'rec_bmc.canon');
    const bmcArea = bmcProg.areas.get('rec_bmc')!;
    const bmcIr = getOrLowerArea(bmcArea, bmcProg);
    const bmcLaw = bmcIr.laws.find(l => l.name === 'reach_x')!;
    const bmcObl = extractAreaLawObligations(bmcArea, bmcProg).find(o => o.law === 'reach_x')!;
    const bmcRes = await runZ3ReachTraceBmc(
      { capability: 'reach_trace', area: bmcArea, irArea: bmcIr, program: bmcProg, law: bmcLaw, obligation: bmcObl, maxSteps: 2 },
      alwaysUnsatMock,
    );
    expect(bmcRes.kind).toBe('unknown');
    if (bmcRes.kind === 'unknown') {
      expect(bmcRes.detail).toContain('Recursive rule');
    }
  }, 30_000);

  test('#139-1: Inlined private rec rules inside TS, JS (checkJs), and Python workflows enforce _rem depth bounds', async () => {
    const wfRecSpec = `canon 1.0
area wf_rec_priv

rec rule sum_down(n: Int) -> Int depth 3
  because "Private recursive rule inlined into workflow."
  = if n <= 0 then 0 else n + sum_down(n - 1)

pub workflow run_sum(n: Int) -> Int
  because "Call private rec rule from workflow." {
  return sum_down(n)
}
`;
    const program = compileSpec(wfRecSpec, 'wf_rec_priv.canon');
    const tsOpts = {
      features: ['app'] as const,
      defaultOutDir: 'gen',
      codegen: { runtime_roots: ['wf_rec_priv'], runtime: 'shared' as const, exports: 'auto' as const, function_case: 'camel' as const },
    };
    const tsFiles = compileTsFamily(program, tsOpts);
    const jsFiles = emitJsFromProgram(program, tsOpts);
    expect(typecheckEmittedJsFiles(jsFiles)).toEqual([]);
    const pyFiles = compilePythonFamily(program, { features: ['app'], defaultOutDir: 'gen' });

    const work = mkdtempSync(join(tmpdir(), 'canon-rc4-139-1-'));
    try {
      writeFiles(join(work, 'ts'), tsFiles);
      writeFiles(join(work, 'js'), jsFiles);
      writeFiles(join(work, 'py'), pyFiles);

      const tsWf = await import(pathToFileURL(join(work, 'ts', tsFiles.find(f => f.path.includes('workflows'))!.path)).href);
      const jsWf = await import(pathToFileURL(join(work, 'js', jsFiles.find(f => f.path.includes('workflows'))!.path)).href);

      for (const mod of [tsWf, jsWf]) {
        expect(await mod.runRunSum({}, { n: 3 })).toEqual({ status: 'ok', value: 6 });
        let caught: unknown;
        try {
          await mod.runRunSum({}, { n: 4 });
        } catch (err) {
          caught = err;
        }
        expect(caught).toBeInstanceOf(RangeError);
      }

      const pyWfFile = pyFiles.find(f => f.path.includes('wf_rec_priv_workflows'))!;
      const pyDriver = `
import asyncio, sys
sys.path.insert(0, ${JSON.stringify(dirname(join(work, 'py', pyWfFile.path)))})
import ${pyWfFile.path.split('/').pop()!.replace(/\.py$/, '')} as wf

async def main():
    ok_res = await wf.run_run_sum(object(), 3)
    assert ok_res.status == "ok" and ok_res.value == 6, f"unexpected: {ok_res!r}"
    try:
        await wf.run_run_sum(object(), 4)
        raise AssertionError("expected RecursionError")
    except RecursionError as e:
        assert "exceeded depth 3" in str(e)
    print("PY_WF_REC_OK")

asyncio.run(main())
`;
      const pyRes = spawnSync('python3', ['-c', pyDriver], { encoding: 'utf8' });
      expect(pyRes.status, `Python wf rec failed:\n${pyRes.stderr}`).toBe(0);
      expect(pyRes.stdout.trim()).toBe('PY_WF_REC_OK');
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  }, 30_000);
});
