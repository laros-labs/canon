import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { generateOracleCode } from '../../src/targets/ts/index.ts';
import { ROOT, checkSpecSources, runAsyncProbe, runCanonCli, runStrictTscCheck, withTempWorkspace } from './probe-helpers.ts';

export const RUNNER_IMPORTS = {
  coreImport: JSON.stringify(join(ROOT, 'src/core/index.ts')),
  loaderImport: JSON.stringify(join(ROOT, 'src/targets/ts/oracle-loader.ts')),
  twinImport: JSON.stringify(join(ROOT, 'src/targets/ts/twin-runner.ts')),
  lawImport: JSON.stringify(join(ROOT, 'src/targets/ts/law-runners.ts')),
  concImport: JSON.stringify(join(ROOT, 'src/targets/ts/concurrency-runner.ts')),
  testRunnerImport: JSON.stringify(join(ROOT, 'src/targets/ts/test-runner.ts')),
  pluginImport: JSON.stringify(join(ROOT, 'src/targets/ts/plugin.ts')),
};

export function runnerJsonDiags(
  stdout: string,
): { readonly code: string; readonly message: string; readonly severity?: string; readonly area?: string }[] {
  const parsed = JSON.parse(stdout || '[]') as
    | { readonly code: string; readonly message: string; readonly severity?: string; readonly area?: string }[]
    | { readonly diagnostics?: { readonly code: string; readonly message: string; readonly severity?: string; readonly area?: string }[] };
  return Array.isArray(parsed) ? parsed : (parsed.diagnostics ?? []);
}

export function evalTsRunnerPart1(c: string): boolean | undefined {
  const { coreImport, loaderImport } = RUNNER_IMPORTS;
  switch (c) {
    case 'constrained_string_refinements_and_tsc': {
      const src = `canon 1.0
area egress
  binds fn merge_warnings(a: List<WarningCode>, b: List<WarningCode>) -> List<WarningCode> = "../src/egress.ts"::mergeWarnings
type WarningCode = String where self == "secret_detected"
type AltCode = String where self == "pii" or self == "secret"
type PrefixToken = String where starts_with(self, "sk_") and ends_with(self, "_v1")
type ImpossibleCode = String where self == "a" and self == "b"
law warn_eq [pure] because "Singleton." { for any w: WarningCode: w == "secret_detected" }
law alt_in_set [pure] because "Disjunction." { for any a: AltCode: a == "pii" or a == "secret" }
law token_shape [pure] because "Affixes." { for any t: PrefixToken: starts_with(t, "sk_") and ends_with(t, "_v1") }
law impossible_terminates [pure] because "Empty." { for any x: ImpossibleCode: x == "never" }
`;
      return withTempWorkspace(
        'r3-str',
        {
          'canon.toml': `[project]\nspecs_dir = "specs"\ngen_dir = ".canon-gen"\n[verification]\nfc_runs = 20\nfc_max_steps = 4\n`,
          'tsconfig.json': JSON.stringify({ compilerOptions: { target: 'ES2023', module: 'ESNext', moduleResolution: 'Bundler' } }),
          'specs/egress.canon': src,
          'src/egress.ts': `export function mergeWarnings(a: string[], b: string[]): string[] { return [...a, ...b]; }\n`,
        },
        dir => {
          const chk = checkSpecSources([{ path: 'specs/egress.canon', content: src }]);
          const area = chk.program.areas.get('egress')!;
          const oracleCode = generateOracleCode(area, chk.program);
          writeFileSync(join(dir, 'oracle.check.ts'), oracleCode, 'utf8');
          if (runStrictTscCheck([join(dir, 'oracle.check.ts')], dir) !== '') return false;
          const res = runCanonCli(['test', '--json'], { cwd: dir });
          return res.status === 0 && runnerJsonDiags(res.stdout).filter(d => d.severity === 'error').length === 0;
        },
        true,
      );
    }

    case 'option_and_list_entity_liveness_cli': {
      const src = `canon 1.0
area security_privacy
  binds adapter mem = "../src/sec-adapter.ts"::secAdapter
entity SecurityRecord bound 3 { var level: Int }
state { last_level: Int = 0 }
action spawn_record(lvl: Int) -> SecurityRecord because "Create record." {
  let r = create SecurityRecord { level: lvl }
  state.last_level := r.level
  return r
}
action inspect_from(from_end: SecurityRecord?) -> Int because "Guards Option<Entity>." {
  state.last_level := match from_end { | none => 0 | some(let r) => r.level }
  return match from_end { | none => 0 | some(let r) => r.level }
}
action inspect_list(items: List<SecurityRecord>) -> Int because "Guards List<Entity>." {
  requires len(items) >= 0
  return match first(items) { | none => 0 | some(let r) => r.level }
}
query peek_from(from_end: SecurityRecord?) -> Int because "Queries guard Option<Entity>." {
  return match from_end { | none => 0 | some(let r) => r.level }
}
law level_nonneg [reachable] because "Completes cleanly." { true }
`;
      const adapterTs = `import type { EntityHandle, InitHandles, SpecAdapter, StepHandles } from ${JSON.stringify(join(ROOT, 'src/core/adapter.ts'))};
export const secAdapter: SpecAdapter<{ readonly map: Map<string, bigint>; nextId: number }, Record<string, unknown>, { action: string; args: Record<string, unknown> }, unknown> = {
  name: 'mem',
  async init(_a, _h: InitHandles) { return { map: new Map<string, bigint>(), nextId: 0 }; },
  async step(state, call, handles: StepHandles) {
    if (call.action === 'spawn_record') {
      const realId = 'rec-' + (++state.nextId);
      state.map.set(realId, BigInt(call.args.lvl as bigint));
      return { action: 'spawn_record', result: handles.created('SecurityRecord', realId) };
    }
    if (call.action === 'inspect_from') {
      const f = call.args.from_end as EntityHandle | null;
      return { action: 'inspect_from', result: f === null ? 0n : state.map.get(handles.toReal(f))! };
    }
    const items = call.args.items as EntityHandle[];
    return { action: 'inspect_list', result: items.length === 0 ? 0n : state.map.get(handles.toReal(items[0]!))! };
  },
};
`;
      return withTempWorkspace(
        'r3-opt',
        {
          'canon.toml': `[project]\nspecs_dir = "specs"\ngen_dir = ".canon-gen"\n[verification]\nfc_runs = 25\nfc_max_steps = 12\n`,
          'tsconfig.json': JSON.stringify({ compilerOptions: { target: 'ES2023', module: 'ESNext', moduleResolution: 'Bundler' } }),
          'specs/security_privacy.canon': src,
          'src/sec-adapter.ts': adapterTs,
        },
        dir => {
          const probe = runAsyncProbe<{ ok: boolean }>(
            dir,
            `import { parse, checkProgram } from ${coreImport};
import { generateOracleCode } from ${JSON.stringify(join(ROOT, 'src/targets/ts/index.ts'))};
import { writeAndLoadAreaOracle } from ${loaderImport};
const src = ${JSON.stringify(src)};
const chk = checkProgram([{ file: 'specs/security_privacy.canon', ast: parse(src, 'specs/security_privacy.canon').ast! }]);
const area = chk.program.areas.get('security_privacy')!;
const { oracle } = await writeAndLoadAreaOracle(area, chk.program, ${JSON.stringify(join(dir, '.canon-gen'))}, ${JSON.stringify(dir)});
const s0 = oracle.createInitialState();
const ok =
  oracle.canRunAction(s0, { action: 'inspect_from', args: { from_end: null } }) === true &&
  oracle.canRunAction(s0, { action: 'inspect_from', args: { from_end: 'SecurityRecord#12' } }) === false &&
  oracle.canRunAction(s0, { action: 'inspect_list', args: { items: ['SecurityRecord#12'] } }) === false &&
  oracle.canRunQuery!(s0, { query: 'peek_from', args: { from_end: null } }) === true &&
  oracle.canRunQuery!(s0, { query: 'peek_from', args: { from_end: 'SecurityRecord#12' } }) === false;
console.log(JSON.stringify({ ok }));`,
          );
          if (!probe.ok) return false;
          const cli = runCanonCli(['test', '--runs', '30', '--json'], { cwd: dir });
          return cli.status === 0 && runnerJsonDiags(cli.stdout).length === 0;
        },
        true,
      );
    }

    case 'multivar_pure_linear_oracle_and_cli': {
      const pure5Src = `canon 1.0
area multivar_pure
rule combine5(a: Int, b: Int, c: String, d: String, e: Bool) -> Int because "Linear." = a + b + len(c) + len(d) + (if e then 1 else 0)
law five_var_linear [pure] because "Runs O(numRuns)." {
  for any a: Int, b: Int, c: String, d: String, e: Bool:
    combine5(a, b, c, d, e) == combine5(a, b, c, d, e)
}
`;
      return withTempWorkspace(
        'r4-multi',
        {
          'canon.toml': `[project]\nspecs_dir = "specs"\n[verification]\nfc_runs = 25\n`,
          'tsconfig.json': `{ "compilerOptions": { "strict": true, "target": "ES2023", "module": "Preserve", "moduleResolution": "Bundler" }, "include": ["src"] }`,
          'src/ext.ts': `export function mix4(a: bigint, b: bigint, c: string, d: string): bigint { return a + b + BigInt(c.length + d.length); }\n`,
          'specs/ext_multi.canon': `canon 1.0\narea ext_multi\n  binds fn mix4(a: Int, b: Int, c: String, d: String) -> Int = "../src/ext.ts"::mix4 with { int: "bigint" }\nlaw mix4_symmetric [pure] because "4-var linear." {\n  for any a: Int, b: Int, c: String, d: String: mix4(a, b, c, d) == mix4(b, a, d, c)\n}\n`,
        },
        dir => {
          const probe = runAsyncProbe<{ ok: boolean }>(
            dir,
            `import { parse, checkProgram } from ${coreImport};
import { writeAndLoadAreaOracle } from ${loaderImport};
const chk = checkProgram([{ file: 'multivar_pure.canon', ast: parse(${JSON.stringify(pure5Src)}, 'multivar_pure.canon').ast! }]);
const area = chk.program.areas.get('multivar_pure')!;
const { oracle } = await writeAndLoadAreaOracle(area, chk.program, ${JSON.stringify(dir)}, ${JSON.stringify(dir)}, 'tsconfig.json');
const stats = { runs: 0 };
const fail = oracle.checkPureLaws({ numRuns: 40, seed: 7, stats });
console.log(JSON.stringify({ ok: fail === null && stats.runs >= 40 && stats.runs <= 80 }));`,
          );
          if (!probe.ok) return false;
          const res = runCanonCli(['test', '--json'], { cwd: dir });
          return res.status === 0 && runnerJsonDiags(res.stdout).length === 0;
        },
        true,
      );
    }

    case 'binds_fn_import_throw_e501_exit_1': {
      return withTempWorkspace(
        'r4-e501',
        {
          'canon.toml': `[project]\nspecs_dir = "specs"\n[verification]\nfc_runs = 10\n`,
          'tsconfig.json': `{ "compilerOptions": { "strict": true, "target": "ES2023", "module": "Preserve", "moduleResolution": "Bundler" }, "include": ["src"] }`,
          'src/booted.ts': `if (false === false) throw new Error('app.booted required at import time');\nexport function calc(x: string): string { return x; }\n`,
          'specs/fail_bind.canon': `canon 1.0\narea fail_bind\n  binds fn calc(x: String) -> String = "../src/booted.ts"::calc\nlaw calc_id [pure] because "Must not crash." { for any s: String: calc(s) == s }\nexample "ex" because "Clean E501." { expect calc("a") == "a" }\n`,
        },
        dir => {
          const res = runCanonCli(['test', '--json'], { cwd: dir });
          return res.status === 1 && runnerJsonDiags(res.stdout).some(d => d.code === 'E501') && !res.stderr.includes('canon test crash');
        },
        true,
      );
    }

    case 'binds_fn_example_ok_and_e401': {
      return withTempWorkspace(
        'r4-ext-ex',
        {
          'canon.toml': `[project]\nspecs_dir = "specs"\n[verification]\nfc_runs = 10\n`,
          'tsconfig.json': `{ "compilerOptions": { "strict": true, "target": "ES2023", "module": "Preserve", "moduleResolution": "Bundler" }, "include": ["src"] }`,
          'src/math_ext.ts': `export function extDouble(x: bigint): bigint { return x * 2n; }\n`,
          'specs/ext_ex.canon': `canon 1.0\narea ext_ex\n  binds fn ext_double(x: Int) -> Int = "../src/math_ext.ts"::extDouble with { int: "bigint" }\nexample "ext_double" because "Live." {\n  let out = ext_double(21)\n  expect out == 42\n}\n`,
        },
        dir => {
          const chk = runCanonCli(['check', '--json'], { cwd: dir });
          const ok = runCanonCli(['test', '--json'], { cwd: dir });
          writeFileSync(join(dir, 'src/math_ext.ts'), 'export function extDouble(x: bigint): bigint { return x * 3n; }\n', 'utf8');
          const fail = runCanonCli(['test', '--json'], { cwd: dir });
          const failDiags = runnerJsonDiags(fail.stdout);
          return (
            chk.status === 0 &&
            runnerJsonDiags(chk.stdout).some(d => d.code === 'W411') &&
            ok.status === 0 &&
            runnerJsonDiags(ok.stdout).length === 0 &&
            fail.status === 1 &&
            failDiags.some(d => d.code === 'E401') &&
            !failDiags.some(d => d.code === 'W411')
          );
        },
        true,
      );
    }

    case 'dead_actions_w412_seed_and_finite_e405': {
      const deep = checkSpecSources([
        {
          path: 'deep_seed.canon',
          content: `canon 1.0\narea deep_seed\nentity Node bound 6 { static rank: Int var ready: Bool }\nstate { opened: Int = 0 }\naction open_step(k: String) -> Node because "Step." {\n  requires len(k) > 2\n  let n = create Node { rank: len(k), ready: false }\n  state.opened := state.opened + 1\n  return n\n}\naction deep_activate(n: Node, code_str: String) because "Seeded." {\n  requires not n.ready and len(code_str) == 5 and n.rank >= 4\n  n.ready := true\n}\naction dead_unreachable() because "Dead." {\n  requires state.opened < 0\n  state.opened := 0\n}\nexample "deep" because "Seeds." {\n  given g = create Node { rank: 7, ready: false }\n  step ok1 = open_step("abcd")\n  step deep_activate(g, "hello")\n  expect g.ready and state.opened == 1\n}\n`,
        },
      ]);
      const finite = checkSpecSources([
        {
          path: 'finite_dead.canon',
          content: `canon 1.0\narea finite_dead\nstate { x: Bool = false }\naction live_act() because "Runs." { state.x := true }\naction bad_finite() because "Impossible." {\n  requires false\n  state.x := false\n}\n`,
        },
      ]);
      const w412s = deep.diagnostics.filter(d => d.code === 'W412').map(d => d.message);
      return (
        !w412s.some(m => m.includes('open_step') || m.includes('deep_activate')) &&
        w412s.some(m => m.includes('dead_unreachable')) &&
        finite.diagnostics.map(d => d.code).join(',') === 'E405'
      );
    }

    case 'w230_mutated_field_without_next': {
      const checked = checkSpecSources([
        {
          path: 'stale_ret.canon',
          content: `canon 1.0
area stale_ret
entity Counter bound 2 { var val: Int }
state { total: Int = 0 }
effect bump_counter(c: Counter) because "Mutates." { c.val := c.val + 1 }
action bad_state_ret() -> Int because "Stale." {
  state.total := state.total + 1
  return state.total
}
action bad_entity_ret(c: Counter) -> Int because "Stale." {
  c.val := c.val + 1
  return c.val + 10
}
action bad_effect_ret(c: Counter) -> Int because "Stale." {
  effect bump_counter(c)
  return c.val
}
action bad_foreach_ret(c: Counter) -> Int because "Stale." {
  for each item: Counter { item.val := 5 }
  return c.val
}
action good_next_ret(c: Counter) -> Int because "OK." {
  state.total := state.total + 1
  c.val := c.val + 1
  return next(state.total + c.val)
}
`,
        },
      ]);
      const w230 = checked.diagnostics.filter(d => d.code === 'W230');
      return (
        w230.length === 4 &&
        ['bad_state_ret', 'bad_entity_ret', 'bad_effect_ret', 'bad_foreach_ret'].every(n => w230.some(d => d.message.includes(n))) &&
        checked.diagnostics.filter(d => d.severity === 'error').length === 0
      );
    }

    default:
      return undefined;
  }
}
