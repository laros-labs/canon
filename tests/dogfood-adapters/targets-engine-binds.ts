import { spawnSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { join } from 'node:path';
import { ROOT, createMemoProbe, runCanonCli, withTempWorkspace } from './probe-helpers.ts';

interface JsonDiag {
  readonly code: string;
  readonly severity: string;
  readonly message: string;
  readonly span?: { readonly start?: { readonly line?: number } };
}

function parseDiags(stdout: string): readonly JsonDiag[] {
  const parsed = JSON.parse(stdout || '[]') as JsonDiag[] | { readonly diagnostics?: readonly JsonDiag[] };
  return Array.isArray(parsed) ? parsed : (parsed.diagnostics ?? []);
}

function evalTargetRoughEdgeCase(c: string): boolean {
  switch (c) {
    case 'pure_law_e506_witness_and_span': {
      return withTempWorkspace(
        're-witness',
        {
          'canon.toml': `[project]\nspecs_dir = "specs"\n`,
          'src/probe.ts': `export function checkCase(c: string): boolean { return c !== 'bad_case'; }\n`,
          'specs/sample.canon': `canon 1.0

area sample
  binds fn check_case(c: CaseKind) -> Bool = "../src/probe.ts"::checkCase

enum CaseKind = good_case | bad_case

law check_all_cases [pure]
  because "Must pass every finite enum case."
{
  for any c: CaseKind:
    check_case(c)
}
`,
        },
        dir => {
          const res = runCanonCli(['test', '--json'], { cwd: dir });
          if (res.status !== 1) return false;
          const diags = parseDiags(res.stdout);
          const e506 = diags.find(d => d.code === 'E506');
          return e506 !== undefined && e506.message.includes('(c = bad_case)') && e506.span?.start?.line === 8;
        },
        true,
      );
    }

    case 'bound_fn_throw_isolated_no_crash': {
      return withTempWorkspace(
        're-isolate',
        {
          'canon.toml': `[project]\nspecs_dir = "specs"\n`,
          'src/probe.ts': `export function probeLaw(c: string): boolean {
  if (c === 'boom') throw new Error('boom inside bound fn');
  return true;
}
export function failSecond(c: string): boolean {
  return c !== 'bad';
}
export function blowExample(): boolean {
  throw new Error('boom inside example');
}
`,
          'specs/sample.canon': `canon 1.0

area sample
  binds fn probe_law(c: ThrowKind) -> Bool = "../src/probe.ts"::probeLaw
  binds fn fail_second(c: FailKind) -> Bool = "../src/probe.ts"::failSecond
  binds fn blow_example() -> Bool = "../src/probe.ts"::blowExample

enum ThrowKind = fine | boom
enum FailKind = ok2 | bad

law law_that_throws [pure]
  because "First law throws."
{
  for any c: ThrowKind:
    probe_law(c)
}

law law_that_also_runs [pure]
  because "Second law must still run after first law throws."
{
  for any k: FailKind:
    fail_second(k)
}

example "example that throws"
  because "Throwing example must produce E401 instead of aborting CLI."
{
  expect blow_example()
}
`,
        },
        dir => {
          const res = runCanonCli(['test', '--json'], { cwd: dir });
          if (res.status !== 1 || res.stderr.includes('canon test crash')) return false;
          const diags = parseDiags(res.stdout);
          return (
            diags.some(
              d =>
                d.code === 'E506' &&
                d.message.includes('law_that_throws') &&
                d.message.includes('(c = boom)') &&
                d.message.includes('boom inside bound fn'),
            ) &&
            diags.some(d => d.code === 'E506' && d.message.includes('law_that_also_runs') && d.message.includes('(k = bad)')) &&
            diags.some(d => d.code === 'E401' && d.message.includes('example that throws') && d.message.includes('boom inside example'))
          );
        },
        true,
      );
    }

    case 'node_loader_real_paths_and_import_meta_dirname': {
      const distBin = join(ROOT, 'dist', 'cli', 'bin.js');
      return withTempWorkspace(
        're-nodeload',
        {
          'canon.toml': `[project]\nspecs_dir = "specs"\n`,
          'src/broken.ts': `import { missingHelper } from './does_not_exist_helper.ts';\nexport function brokenFn(x: string): boolean { return Boolean(missingHelper) && x.length >= 0; }\n`,
          'src/meta.ts': `export function matchesSrcDir(): boolean { return import.meta.dirname.endsWith('/src') || import.meta.dirname.endsWith('\\\\src'); }\nexport function matchesSrcFile(): boolean { return import.meta.filename.endsWith('/src/meta.ts') || import.meta.filename.endsWith('\\\\src\\\\meta.ts'); }\n`,
          'specs/sample.canon': `canon 1.0

area sample
  binds fn broken_fn(x: String) -> Bool = "../src/broken.ts"::brokenFn
  binds fn matches_src_dir() -> Bool = "../src/meta.ts"::matchesSrcDir
  binds fn matches_src_file() -> Bool = "../src/meta.ts"::matchesSrcFile

law broken_import_surfaces_real_path [pure]
  because "E501 should report src/broken.ts."
{
  for any x: Bool:
    broken_fn("ok") or not x
}

law meta_dirname_ok [pure]
  because "Node TS staging preserves import.meta.dirname and filename."
{
  matches_src_dir() and matches_src_file()
}
`,
        },
        dir => {
          const res = spawnSync('node', [distBin, 'test', '--json'], {
            cwd: dir,
            encoding: 'utf8',
            env: { ...process.env, NO_COLOR: '1' },
          });
          if (res.status !== 1) return false;
          const diags = parseDiags(res.stdout);
          const e501 = diags.find(d => d.code === 'E501');
          void realpathSync;
          return (
            e501 !== undefined &&
            e501.message.includes('src/broken.ts') &&
            !e501.message.includes('m_1.mjs') &&
            !diags.some(d => d.code === 'E506' && d.message.includes('meta_dirname_ok'))
          );
        },
        true,
      );
    }

    case 'large_finite_law_joint_samples_fast': {
      const m10 = Array.from({ length: 10 }, (_, i) => `k_${i}`).join(' | ');
      return withTempWorkspace(
        're-bigfin',
        {
          'canon.toml': `[project]\nspecs_dir = "specs"\n[verification]\nfc_runs = 20\n`,
          'src/probe.ts': `export function ok4(_a: string, _b: string, _c: string, _d: string): boolean { return true; }\n`,
          'specs/sample.canon': `canon 1.0
area sample
  binds fn ok4(a: E10, b: E10, c: E10, d: E10) -> Bool = "../src/probe.ts"::ok4
enum E10 = ${m10}
law capped_joint_sampling [pure]
  because "10^4 = 10000 > 1024 uses joint sampling rather than expanding all 10000 tuples."
{
  for any a: E10, b: E10, c: E10, d: E10:
    ok4(a, b, c, d)
}
`,
        },
        dir => {
          const t0 = performance.now();
          const res = runCanonCli(['test', '--json'], { cwd: dir });
          const elapsed = performance.now() - t0;
          if (res.status !== 0 || elapsed >= 5000) return false;
          const diags = parseDiags(res.stdout);
          return diags.some(d => d.code === 'W413') && diags.filter(d => d.severity === 'error').length === 0;
        },
        true,
      );
    }

    default:
      throw new Error(`Unknown TargetRoughEdgeCase "${c}"`);
  }
}

/** Memoized target test-engine rough-edge probe bound by `canon_targets::live_target_rough_edge_case`. */
export const liveTargetRoughEdgeCase = createMemoProbe(evalTargetRoughEdgeCase);
