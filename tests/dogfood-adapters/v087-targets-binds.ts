import { resolve } from 'node:path';
import { DEFAULT_CANON_CONFIG, checkProgram, parse } from '../../src/core/index.ts';
import { analyzePythonBoundaries, generatePythonAppCode } from '../../src/targets/python/index.ts';
import { analyzeTsHygiene, generateTsAppCode, tsTargetPlugin } from '../../src/targets/ts/index.ts';
import { resolvePythonExec, runCanonCli, withTempWorkspace } from './probe-helpers.ts';

const ROOT = resolve(import.meta.dirname, '..', '..');

function memoTuple<A extends readonly unknown[], R>(fn: (...args: A) => R): (...args: A) => R {
  const cache = new Map<string, R>();
  return (...args: A): R => {
    const key = JSON.stringify(args);
    if (cache.has(key)) return cache.get(key)!;
    const val = fn(...args);
    cache.set(key, val);
    return val;
  };
}

export const liveNoCyclesBoundary = memoTuple((target: string, graphShape: string, noCyclesEnabled: boolean): string => {
  const config = {
    ...DEFAULT_CANON_CONFIG,
    project: { ...DEFAULT_CANON_CONFIG.project, target: target === 'python' ? ('python' as const) : ('typescript' as const) },
    boundaries: { ...DEFAULT_CANON_CONFIG.boundaries, no_cycles: noCyclesEnabled },
  };
  if (target === 'typescript' || target === 'javascript') {
    const ast = parse('canon 1.0\narea app\n  owns code "src/"\n', 'specs/app.canon').ast!;
    const { program } = checkProgram([{ file: 'specs/app.canon', ast }]);
    const files =
      graphShape === 'acyclic'
        ? [
            { path: 'src/a.ts', content: 'import { b } from "./b.ts"; export const a = b;\n' },
            { path: 'src/b.ts', content: 'export const b = 1;\n' },
          ]
        : graphShape === 'type_only_cycle'
          ? [
              { path: 'src/a.ts', content: 'import { b } from "./b.ts"; export const a = b; export type A = number;\n' },
              { path: 'src/b.ts', content: 'import type { A } from "./a.ts"; export const b: A = 1;\n' },
            ]
          : [
              { path: 'src/a.ts', content: 'import { b } from "./b.ts"; export const a = b;\n' },
              { path: 'src/b.ts', content: 'import { a } from "./a.ts"; export const b = a;\n' },
            ];
    const diags = tsTargetPlugin.analyzeBoundaries!({ program, config, workspaceRoot: ROOT, files });
    return diags.some(d => d.code === 'E516') ? 'error_e516' : 'boundary_clean';
  }

  const ast = parse('canon 1.0\narea app\n  owns code "pkg/"\n', 'specs/app.canon').ast!;
  const { program } = checkProgram([{ file: 'specs/app.canon', ast }]);
  const files =
    graphShape === 'acyclic'
      ? [
          { path: 'pkg/__init__.py', content: '' },
          { path: 'pkg/a.py', content: 'from pkg.b import b\na = b\n' },
          { path: 'pkg/b.py', content: 'b = 1\n' },
        ]
      : graphShape === 'type_only_cycle'
        ? [
            { path: 'pkg/__init__.py', content: '' },
            { path: 'pkg/a.py', content: 'from pkg.b import b\nA = int\na = b\n' },
            { path: 'pkg/b.py', content: 'from typing import TYPE_CHECKING\nif TYPE_CHECKING:\n    from pkg.a import A\nb = 1\n' },
          ]
        : [
            { path: 'pkg/__init__.py', content: '' },
            { path: 'pkg/a.py', content: 'from pkg.b import b\na = b\n' },
            { path: 'pkg/b.py', content: 'from pkg.a import a\nb = a\n' },
          ];
  return withTempWorkspace('v087-py-cyc', {}, pyDir => {
    const diags = analyzePythonBoundaries({
      program,
      config: { ...config, targets: { python: { python: resolvePythonExec() } } },
      workspaceRoot: pyDir,
      files,
    });
    return diags.some(d => d.code === 'E516') ? 'error_e516' : 'boundary_clean';
  });
});

export const liveBarrelBoundary = memoTuple((target: string, importer: string, importPath: string, barrelConfigured: boolean): string => {
  if (target === 'typescript' || target === 'javascript') {
    const ast = parse('canon 1.0\narea core_mod\n  owns code "src/mod/"\n', 'specs/mod.canon').ast!;
    const { program } = checkProgram([{ file: 'specs/mod.canon', ast }]);
    const config = {
      ...DEFAULT_CANON_CONFIG,
      boundaries: { ...DEFAULT_CANON_CONFIG.boundaries, ...(barrelConfigured ? { barrel: 'index.ts' } : {}) },
    };
    const importerFile =
      importer === 'same_area'
        ? {
            path: 'src/mod/peer.ts',
            content:
              importPath === 'barrel_entry'
                ? 'import { inner } from "./index.ts"; export const p = inner;\n'
                : 'import { inner } from "./internal.ts"; export const p = inner;\n',
          }
        : importer === 'cross_area_src'
          ? {
              path: 'src/caller.ts',
              content:
                importPath === 'barrel_entry'
                  ? 'import { inner } from "./mod/index.ts"; export const x = inner;\n'
                  : 'import { inner } from "./mod/internal.ts"; export const x = inner;\n',
            }
          : {
              path: 'tests/mod.test.ts',
              content:
                importPath === 'barrel_entry'
                  ? 'import { inner } from "../src/mod/index.ts"; void inner;\n'
                  : 'import { inner } from "../src/mod/internal.ts"; void inner;\n',
            };
    const files = [
      { path: 'src/mod/index.ts', content: 'export { inner } from "./internal.ts";\n' },
      { path: 'src/mod/internal.ts', content: 'export const inner = 1;\n' },
      importerFile,
    ];
    const diags = tsTargetPlugin.analyzeBoundaries!({ program, config, workspaceRoot: ROOT, files });
    return diags.some(d => d.code === 'E517') ? 'error_e517' : 'boundary_clean';
  }

  const ast = parse('canon 1.0\narea core_mod\n  owns code "pkg/mod/"\n', 'specs/mod.canon').ast!;
  const { program } = checkProgram([{ file: 'specs/mod.canon', ast }]);
  const config = {
    ...DEFAULT_CANON_CONFIG,
    project: { ...DEFAULT_CANON_CONFIG.project, target: 'python' as const },
    targets: { python: { python: resolvePythonExec() } },
    boundaries: { ...DEFAULT_CANON_CONFIG.boundaries, ...(barrelConfigured ? { barrel: '__init__.py' } : {}) },
  };
  const stmt = importPath === 'barrel_entry' ? 'from pkg.mod import inner\n' : 'from pkg.mod.internal import inner\n';
  const importerFile =
    importer === 'same_area'
      ? { path: 'pkg/mod/peer.py', content: `${stmt}p = inner\n` }
      : importer === 'cross_area_src'
        ? { path: 'pkg/caller.py', content: `${stmt}x = inner\n` }
        : { path: 'tests/test_mod.py', content: `${stmt}assert inner == 1\n` };
  return withTempWorkspace('v087-py-brl', {}, pyDir => {
    const diags = analyzePythonBoundaries({
      program,
      config,
      workspaceRoot: pyDir,
      files: [
        { path: 'pkg/__init__.py', content: '' },
        { path: 'pkg/mod/__init__.py', content: 'from pkg.mod.internal import inner\n' },
        { path: 'pkg/mod/internal.py', content: 'inner = 1\n' },
        importerFile,
      ],
    });
    return diags.some(d => d.code === 'E517') ? 'error_e517' : 'boundary_clean';
  });
});

export const liveCodegenTargetResolution = memoTuple((targetInput: string): string => {
  const raw =
    targetInput === 'lower_ts'
      ? 'ts'
      : targetInput === 'upper_ts'
        ? 'TS'
        : targetInput === 'lower_python'
          ? 'python'
          : targetInput === 'upper_python'
            ? 'PYTHON'
            : targetInput === 'lower_rust'
              ? 'rust'
              : targetInput === 'upper_rust'
                ? 'RUST'
                : targetInput === 'mixed_ts_app'
                  ? 'Ts-App'
                  : targetInput === 'upper_py_app'
                    ? 'PY-APP'
                    : targetInput === 'mixed_rust_app'
                      ? 'Rust-App'
                      : 'zig-unknown';
  return withTempWorkspace(
    'v087-cg-tgt',
    { 'specs/mini.canon': 'canon 1.0\narea mini\nrule id(x: Int) -> Int because "Id." = x\n' },
    dir => {
      const res = runCanonCli(['codegen', '--target', raw, '--out-dir', 'gen', 'specs/mini.canon'], { cwd: dir });
      return res.status === 0 ? 'resolves_ok' : 'error_unknown_target';
    },
  );
});

export const liveAdapterHygiene = memoTuple((adapterOverLimit: boolean, adapterClonesSrc: boolean): string => {
  const ast = parse('canon 1.0\narea a\n  binds adapter m = "../adapters/ad.ts"::adapter\n', 'specs/a.canon').ast!;
  const { program } = checkProgram([{ file: 'specs/a.canon', ast }]);
  const adapterBody = adapterClonesSrc
    ? 'function h1(x: number): number { const y = x + 1; if (y > 0) return y * 2; return 0; }\nexport const adapter = { h1 };'
    : 'export const adapter = { a: 1 };';
  const padding = adapterOverLimit ? '\nexport const p1 = 1;\nexport const p2 = 2;\nexport const p3 = 3;\nexport const p4 = 4;' : '';
  const diags = analyzeTsHygiene({
    program,
    config: { ...DEFAULT_CANON_CONFIG, hygiene: { ...DEFAULT_CANON_CONFIG.hygiene, max_adapter_lines: 4, min_clone_nodes: 12 } },
    workspaceRoot: ROOT,
    files: [
      { path: 'adapters/ad.ts', content: `${adapterBody}${padding}\n` },
      { path: 'src/util.ts', content: 'export function h2(a: number): number { const b = a + 1; if (b > 0) return b * 2; return 0; }\n' },
    ],
  });
  const has514 = diags.some(d => d.code === 'W514');
  const has515 = diags.some(d => d.code === 'W515');
  if (has514 && has515) return 'both_adapter_w514_w515';
  if (has514) return 'only_adapter_w514';
  if (has515) return 'only_adapter_w515';
  return 'adapter_hygiene_clean';
});

export const liveAppContractEmitter = memoTuple((target: string, isStateful: boolean): string => {
  const statefulBlock = isStateful
    ? `state { active_plan: Plan = free }\naction upgrade(next_p: Plan) -> Plan because "Switches plan." {\n  state.active_plan := next_p\n  return next(state.active_plan)\n}\nquery current_plan() -> Plan because "Reads plan." { return state.active_plan }\ninvariant valid_plan because "Valid." { state.active_plan in Plan }\n`
    : '';
  const src = `canon 1.0\narea billing\n  codec with { field_case: "camel", int: "number" }\nenum Plan = free | pro\nrecord Invoice { account_id: String }\nrule fee(p: Plan) -> Int by priority because "Fee." {\n  when p == pro => 0\n  otherwise => 10\n}\n${statefulBlock}`;
  const ast = parse(src, 'specs/billing.canon').ast!;
  const { program } = checkProgram([{ file: 'specs/billing.canon', ast }]);
  const area = program.areas.get('billing')!;
  if (target === 'ts_app_target') {
    const code = generateTsAppCode(area, program, DEFAULT_CANON_CONFIG.codec);
    const hasCommon =
      !code.includes('fast-check') && code.includes('export function decodeInvoice') && code.includes('export function fee(');
    const hasStateful =
      code.includes('export interface BillingHandlers') &&
      code.includes('export function stepBillingAction(') &&
      code.includes('export function checkBillingInvariants(');
    if (!hasCommon) return 'invalid_contract_emitted';
    return hasStateful ? 'stateful_contract_emitted' : 'pure_contract_emitted';
  }
  if (target === 'rs_app_target') {
    const { generateRustAppCode } =
      require('../../src/targets/rust/app-emitter.ts') as typeof import('../../src/targets/rust/app-emitter.ts');
    const code = generateRustAppCode({ area, program, options: { codec: DEFAULT_CANON_CONFIG.codec } });
    const hasCommon = !code.includes('serde') && code.includes('from_wire_invoice');
    const hasStateful =
      code.includes('pub struct BillingState') ||
      code.includes('pub enum BillingAction') ||
      code.includes('fn step_billing_action') ||
      code.includes('fn check_billing_invariants');
    if (!hasCommon) return 'invalid_contract_emitted';
    return hasStateful ? 'stateful_contract_emitted' : 'pure_contract_emitted';
  }
  const code = generatePythonAppCode({ area, program, options: { codec: DEFAULT_CANON_CONFIG.codec } });
  const hasCommon = !code.includes('hypothesis') && code.includes('def decode_invoice(') && code.includes('def fee(');
  const hasStateful =
    code.includes('class BillingHandlers(Protocol):') &&
    code.includes('def step_billing_action(') &&
    code.includes('def check_billing_invariants(');
  if (!hasCommon) return 'invalid_contract_emitted';
  return hasStateful ? 'stateful_contract_emitted' : 'pure_contract_emitted';
});
