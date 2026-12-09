import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { checkProgram, DEFAULT_CANON_CONFIG, parse } from '../../src/core/index.ts';
import { PY_RUNNER_CORE_SCRIPT } from '../../src/targets/python/py-runner-core.ts';
import { extractFunctionSkeletons, findSimilarFunctionPairs } from '../../src/targets/ts/ast-skeleton.ts';
import { tsTargetPlugin } from '../../src/targets/ts/index.ts';

const ROOT = resolve(import.meta.dirname, '..', '..');

/**
 * Real implementation bound by `canon_targets::profile_self_clone_pct`, verifying
 * that `extractFunctionSkeletons` + `findSimilarFunctionPairs` scores renamed clones at 100%.
 */
export function profileSelfClonePct(seed: bigint): bigint {
  const n = Number(seed);
  const srcA = `export function computeTax_${n}(amount: number, rate: number): number {
  const scaled = amount * rate;
  if (scaled <= 0) return ${n};
  return scaled + ${n};
}`;
  const srcB = `export function calcFee_${n}(total: number, pct: number): number {
  const mult = total * pct;
  if (mult <= 0) return ${n};
  return mult + ${n};
}`;
  const skeletons = [
    ...extractFunctionSkeletons('a.ts', srcA, 15),
    ...extractFunctionSkeletons('b.ts', srcB, 15),
  ];
  const pairs = findSimilarFunctionPairs(skeletons, { minNodes: 15, minSimilarity: 0.5 });
  const sim = pairs[0]?.similarity ?? 0;
  return BigInt(Math.round(sim * 100));
}

/** Live schema binding check bound by `canon_targets::live_schema_verdict`. */
export function liveSchemaVerdict(
  moduleFound: boolean,
  exportFound: boolean,
  expectedMatch: boolean,
  inspectable: boolean,
): string {
  const file = 'specs/sample.canon';
  const parsed = parse(
    `canon 0.8\narea sample\n  binds schema Status = "../src/sample-schema.ts"::StatusSchema\nenum Status = pending | finished\n`,
    file,
  );
  const { program } = checkProgram([{ file, ast: parsed.ast! }]);
  const files = !moduleFound
    ? []
    : !exportFound
      ? [{ path: 'src/sample-schema.ts', content: 'export const OtherSchema = 1;\n' }]
      : !inspectable
        ? [{ path: 'src/sample-schema.ts', content: 'export const StatusSchema = (v: unknown) => typeof v === "string";\n' }]
        : [
            {
              path: 'src/sample-schema.ts',
              content: `import { z } from 'zod'; export const StatusSchema = z.enum(${JSON.stringify(
                expectedMatch ? ['pending', 'finished'] : ['pending', 'skipped'],
              )});\n`,
            },
          ];
  const diags = tsTargetPlugin.analyzeBoundaries!({
    program,
    config: DEFAULT_CANON_CONFIG,
    workspaceRoot: ROOT,
    files,
  });
  if (diags.some((d) => d.code === 'E501')) return 'missing_binding_e501';
  if (diags.some((d) => d.code === 'E502')) return 'shape_mismatch_e502';
  return inspectable ? 'schema_ok' : 'schema_uninspected';
}

/** Live import boundary check bound by `canon_targets::live_boundary_verdict`. */
export function liveBoundaryVerdict(
  kind: 'area_import' | 'sibling_import' | 'restricted_pkg_import' | 'allowed_import',
  isAuthorized: boolean,
): string {
  const aAst = parse('canon 0.8\narea a\n  owns code "src/a/"\n', 'a.canon').ast!;
  const bSrc = isAuthorized && kind === 'area_import'
    ? 'canon 0.8\narea b\n  owns code "src/b/"\n  imports only a\n'
    : 'canon 0.8\narea b\n  owns code "src/b/"\n';
  const bAst = parse(bSrc, 'b.canon').ast!;
  const prog = checkProgram([
    { file: 'a.canon', ast: aAst },
    { file: 'b.canon', ast: bAst },
  ]).program;
  const cfg = {
    ...DEFAULT_CANON_CONFIG,
    boundaries: {
      siblings_isolated: ['src/packs/'],
      only_in: [{ packages: ['secret-pkg'], folders: ['src/a/'] }],
      banned_calls: [],
    },
  };
  const files =
    kind === 'area_import'
      ? [
          { path: 'src/a/x.ts', content: 'export const x = 1;\n' },
          { path: 'src/b/use.ts', content: "import '../a/x';\n" },
        ]
      : kind === 'sibling_import'
        ? [
            { path: 'src/packs/p2/y.ts', content: 'export const y = 1;\n' },
            { path: 'src/packs/p1/x.ts', content: isAuthorized ? 'export const x = 1;\n' : "import '../p2/y';\n" },
          ]
        : kind === 'restricted_pkg_import'
          ? [
              {
                path: isAuthorized ? 'src/a/ok.ts' : 'src/b/bad.ts',
                content: "import 'secret-pkg';\n",
              },
            ]
          : [{ path: 'src/a/ok.ts', content: 'export const ok = 1;\n' }];

  const codes = new Set(
    tsTargetPlugin.analyzeBoundaries!({ program: prog, config: cfg, workspaceRoot: ROOT, files }).map((d) => d.code),
  );
  if (codes.has('E504')) return 'area_violation_e504';
  if (codes.has('E511')) return 'sibling_violation_e511';
  if (codes.has('E512')) return 'restricted_pkg_e512';
  return 'boundary_ok';
}

/** Live banned-call check bound by `canon_targets::live_banned_call_verdict`. */
export function liveBannedCallVerdict(
  inRestricted: boolean,
  matchesPattern: boolean,
  isShadowed: boolean,
): string {
  const prog = checkProgram([{ file: 'a.canon', ast: parse('canon 0.8\narea a\n  owns code "src/a/"\n', 'a.canon').ast! }]).program;
  const cfg = {
    ...DEFAULT_CANON_CONFIG,
    boundaries: { siblings_isolated: [], only_in: [], banned_calls: [{ folders: ['src/a/'], patterns: ['Date.now'] }] },
  };
  const content = !matchesPattern
    ? 'export const ok = 1;\n'
    : isShadowed
      ? 'export function f(Date: { now(): number }) { return Date.now(); }\n'
      : 'export function f() { return Date.now(); }\n';
  const diags = tsTargetPlugin.analyzeBoundaries!({
    program: prog,
    config: cfg,
    workspaceRoot: ROOT,
    files: [{ path: inRestricted ? 'src/a/f.ts' : 'src/b/f.ts', content }],
  });
  return diags.some((d) => d.code === 'E513') ? 'banned_call_e513' : 'boundary_ok';
}

/** Live TypeScript code surface parity check bound by `canon_targets::live_added_surface_match`. */
export function liveAddedSurfaceMatch(): boolean {
  const prog = checkProgram([{ file: 'a.canon', ast: parse('canon 0.8\narea a\n', 'a.canon').ast! }]).program;
  const surface = tsTargetPlugin.analyzeCodeSurface!({
    program: prog,
    config: DEFAULT_CANON_CONFIG,
    baseRef: 'HEAD',
    changedFiles: [
      {
        path: 'src/sample.ts',
        baseContent: 'export const keep = 1; export const remove = 2; export type OldType = number;',
        headContent: 'export const keep = 2; export const add = 3; export type NewType = number; const items = pgTable("items");',
      },
    ],
  });
  return (
    JSON.stringify(surface.newExports) === JSON.stringify(['src/sample.ts::add']) &&
    JSON.stringify(surface.newTypes) === JSON.stringify(['src/sample.ts::NewType']) &&
    JSON.stringify(surface.newTables) === JSON.stringify(['src/sample.ts::items'])
  );
}

let cachedPyWireResults: ReadonlyMap<string, string> | null = null;

function resolvePythonBin(): string {
  const envPy = process.env.CANON_PYTHON;
  if (envPy !== undefined && envPy.length > 0 && existsSync(envPy)) return envPy;
  const venvPy = '/tmp/canon-py-venv/bin/python3';
  if (existsSync(venvPy)) return venvPy;
  const localVenv = join(ROOT, '.venv', 'bin', 'python3');
  if (existsSync(localVenv)) return localVenv;
  return 'python3';
}

function getPyWireResults(): ReadonlyMap<string, string> {
  if (cachedPyWireResults !== null) return cachedPyWireResults;
  const harness = `
import json, sys
ns = {}
exec(${JSON.stringify(PY_RUNNER_CORE_SCRIPT)}, ns)
_from_wire = ns["_from_wire"]
_WireDecodeError = ns["_WireDecodeError"]

INT_T = {"kind": "int"}
BOOL_T = {"kind": "bool"}
STR_T = {"kind": "string"}
UNIT_T = {"kind": "unit"}
UNION_T = {"kind": "union", "variants": {"empty": [], "received": [INT_T]}}
CASES = [
    ("int_exact", 1, INT_T),
    ("int_fraction", 1.5, INT_T),
    ("int_whole_float", 1.0, INT_T),
    ("int_string", "1", INT_T),
    ("int_bool", True, INT_T),
    ("bool_exact", True, BOOL_T),
    ("bool_int", 1, BOOL_T),
    ("bool_str", "true", BOOL_T),
    ("str_exact", "ok", STR_T),
    ("str_int", 1, STR_T),
    ("unit_none", None, UNIT_T),
    ("unit_int", 1, UNIT_T),
    ("union_ok", {"kind": "received", "args": [7]}, UNION_T),
    ("union_extra_arg", {"kind": "received", "args": [7, 99]}, UNION_T),
    ("union_missing_arg", {"kind": "received", "args": []}, UNION_T),
    ("union_omitted_args", {"kind": "received"}, UNION_T),
    ("union_nullary_ok", {"kind": "empty"}, UNION_T),
    ("union_nullary_extra", {"kind": "empty", "args": [1]}, UNION_T),
]
out = {}
for name, raw, typ in CASES:
    try:
        _from_wire(raw, typ, {"int": "number"}, None)
        out[name] = "decode_ok"
    except _WireDecodeError:
        out[name] = "decode_reject_e506"
sys.stdout.write(json.dumps(out))
`;
  const proc = spawnSync(resolvePythonBin(), ['-c', harness], {
    cwd: ROOT,
    encoding: 'utf8',
    env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' },
  });
  if (proc.status !== 0) {
    throw new Error(`Python wire decode probe failed (exit=${proc.status}): ${proc.stderr}`);
  }
  const parsed = JSON.parse(proc.stdout) as Record<string, string>;
  cachedPyWireResults = new Map(Object.entries(parsed));
  return cachedPyWireResults;
}

/** Live Python `_from_wire` strict decode check bound by `canon_targets::live_py_wire_decode`. */
export function livePyWireDecode(caseKind: string): string {
  const verdict = getPyWireResults().get(caseKind);
  if (verdict === undefined) throw new Error(`Unknown PyWireCase "${caseKind}"`);
  return verdict;
}
