import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { discoverWorkspaceMembers, filterWorkspaceMembers, type WorkspaceMember } from '../src/cli/workspace-members.ts';
import { parseCanonConfig } from '../src/core/config.ts';
import { resolveWirePlan } from '../src/core/ir/wire-plan/index.ts';
import { extractAreaLawObligations } from '../src/core/law-obligations.ts';
import { generatePythonAppCode } from '../src/targets/python/app-emitter.ts';
import { buildPythonAreaCoverageReport } from '../src/targets/python/py-witness-out.ts';
import { checkInlineSpec, runPyGeneratedModule } from './consolidation/observation-runner.ts';
import { liveAuditBugRepro, type AuditBugCase } from './dogfood-adapters/audit-bugs-01-12-binds.ts';
import { ROOT, withTempWorkspace } from './dogfood-adapters/probe-helpers.ts';

function runSrcCli(args: readonly string[], cwd: string) {
  return spawnSync('bun', [join(ROOT, 'src', 'cli', 'bin.ts'), ...args], { cwd, encoding: 'utf8' });
}

const OK_SPEC = (area: string) =>
  `canon 0.9\narea ${area}\npub rule ok_${area}(x: Int) -> Int because "Identity." = x\nexample "ok" because "Check." { expect ok_${area}(1) == 1 }\n`;

describe('Audit Bugfix Batch (BUG 01–12)', () => {
  test('BUG 01: resolveWirePlan terminates safely on recursive/mutual records, intervals, unions, and shared types', () => {
    const src = `
canon 0.9
area rec_suite
pub record Shared { tag: String }
pub rec record TreeNode depth 2 {
  label: String
  span: Interval<Int>
  meta: Shared
  extra: Shared
  next: Option<TreeNode>
  children: List<TreeNode>
}
pub rec record MutA depth 2 { b: Option<MutB> }
pub rec record MutB depth 2 { a: Option<MutA> }
pub rec type Tree depth 2 = leaf(Int) | branch { left: Tree, right: Option<Tree> }
`;
    const checked = checkInlineSpec(src, 'rec_suite.canon');
    expect(checked.errors).toEqual([]);
    const area = checked.program!.areas.get('rec_suite')!;
    const plan = resolveWirePlan(area, checked.program!);
    expect((plan.intervals ?? []).length).toBeGreaterThan(0);
  });

  test('BUG 02–06: Python temporal precision, dict dups, Decimal(38) keys, strict ISO offsets, and overflow guards', () => {
    const src = `
canon 0.9
area py_bugs
type TsMap = Map<Timestamp, Int>
type Dec38Map = Map<Decimal(38, 0), Int>
type Dec6Map = Map<Decimal(6, 2), Int>
type DecZeroMap = Map<Decimal(4, 0), Int>
pub record TsWrap { ts: Timestamp }
pub rule id_ts_map(m: TsMap) -> Int because "Size." = size(keys(m))
pub rule id_dec38_map(m: Dec38Map) -> Int because "Size." = size(keys(m))
pub rule id_dec6_map(m: Dec6Map) -> Int because "Size." = size(keys(m))
pub rule id_dec0_map(m: DecZeroMap) -> Int because "Size." = size(keys(m))
`;
    const checked = checkInlineSpec(src, 'py_bugs.canon');
    expect(checked.errors).toEqual([]);
    const area = checked.program!.areas.get('py_bugs')!;
    const pySrc = generatePythonAppCode({
      area,
      program: checked.program!,
      options: { codec: { temporal: 'iso_string', decimal: 'string' } },
    });

    const driver = `
import decimal, json, py_bugs as m

res = {}

# BUG 02: sub-ms collision rejected; distinct ms accepted; pre-epoch formatting consistent
r2_dup = m.decode_tsmap([["2024-01-01T00:00:00.0001Z", 1], ["2024-01-01T00:00:00.0002Z", 2]])
r2_ok = m.decode_tsmap([["2024-01-01T00:00:00.001Z", 1], ["2024-01-01T00:00:00.002Z", 2]])
res["bug02_dup_rejected"] = (not r2_dup.ok) and any("duplicate" in e.message.lower() for e in r2_dup.errors)
res["bug02_distinct_ok"] = r2_ok.ok and len(r2_ok.value) == 2
res["bug02_pre_epoch"] = m._canon_format_iso_dt(-1).endswith("Z")

# BUG 03: dict inputs run semantic duplicate checks for decimals and timestamps
r3_dec = m.decode_dec6map({"1.00": 1, "01.00": 2})
r3_ts = m.decode_tsmap({"2024-01-01T00:00:00Z": 1, "2024-01-01T00:00:00+00:00": 2})
res["bug03_dec_dict_rejected"] = not r3_dec.ok
res["bug03_ts_dict_rejected"] = not r3_ts.ok

# BUG 04: Decimal(38, 0) distinct under default and narrow ambient contexts; -0 == 0 rejected
big_a = str(10**37)
big_b = str(10**37 + 1)
r4_def = m.decode_dec38map([[big_a, 1], [big_b, 2]])
with decimal.localcontext() as ctx:
    ctx.prec = 10
    r4_low = m.decode_dec38map([[big_a, 1], [big_b, 2]])
r4_zero = m.decode_deczeromap([["-0", 1], ["0", 2]])
res["bug04_default_ok"] = r4_def.ok and len(r4_def.value) == 2
res["bug04_low_prec_ok"] = r4_low.ok and len(r4_low.value) == 2
res["bug04_neg_zero_dup"] = not r4_zero.ok

# BUG 05: strict ISO-8601 offsets matching TS
bad_offsets = ["2026-01-01T00:00:00+01", "2026-01-01T00:00:00+0100", "2026-01-01T00:00:00", "2026-01-01 00:00:00Z", "2026-01-01T00:00:00z", "2026-01-01T00:00:00+24:00", "2026-01-01T00:00:00+00:60"]
res["bug05_bad_all_rejected"] = all(not m.decode_tswrap({"ts": s}).ok for s in bad_offsets)
res["bug05_good_accepted"] = m.decode_tswrap({"ts": "2026-01-01T00:00:00Z"}).ok and m.decode_tswrap({"ts": "2026-01-01T00:00:00+02:00"}).ok

# BUG 06: year 0001/9999 offset overflow and huge epoch ms fail cleanly
res["bug06_0001"] = not m.decode_tswrap({"ts": "0001-01-01T00:00:00+01:00"}).ok
res["bug06_9999"] = not m.decode_tswrap({"ts": "9999-12-31T23:59:59-01:00"}).ok
ov_ok = True
for fn in (m._canon_format_iso_dt, m._canon_from_epoch_ms):
    try:
        fn(10**20)
        ov_ok = False
    except ValueError:
        pass
    except Exception:
        ov_ok = False
res["bug06_huge_epoch_value_error"] = ov_ok

print(json.dumps(res))
`;
    const run = runPyGeneratedModule({ 'py_bugs.py': pySrc }, driver);
    expect(run.compileOk, run.compileOutput).toBe(true);
    expect(run.runStatus, run.stderr).toBe(0);
    for (const [k, v] of Object.entries(run.parsed as Record<string, unknown>)) {
      expect(v, k).toBe(true);
    }
  });

  test('BUG 07: Python coverage report never fabricates guardHits=1 when hits=0', () => {
    const src = `
canon 0.9
area cov_check
state { x: Int = 0 }
action bump() because "Bumps x." { state.x := state.x + 1 }
law hit_zero [reachable] because "Reachable check." {
  for any step:
    next(state.x) > 0 implies next(state.x) >= 1
}
`;
    const checked = checkInlineSpec(src, 'cov_check.canon');
    const area = checked.program!.areas.get('cov_check')!;
    const target = extractAreaLawObligations(area, checked.program!, { sourceText: src }).find(o => o.law === 'hit_zero')!;

    const zeroHit = buildPythonAreaCoverageReport({
      area,
      program: checked.program!,
      workspaceRoot: ROOT,
      sourceText: src,
      executedModel: true,
      lawHits: [{ law: 'hit_zero', context: 'model_only', hits: 0, runs: 50 }],
      coverageWitnessData: { [target.id]: { stateOrigin: 'reached', seed: 1, trace: { area: 'cov_check', steps: [] } } },
    });
    const zeroOut = zeroHit.report.obligations.find(o => o.obligationId === target.id)!;
    expect(zeroOut.status).not.toBe('covered');
    expect(zeroOut.guardHits).toBe(0);

    const posHit = buildPythonAreaCoverageReport({
      area,
      program: checked.program!,
      workspaceRoot: ROOT,
      sourceText: src,
      executedModel: true,
      lawHits: [{ law: 'hit_zero', context: 'model_only', hits: 2, runs: 50 }],
    });
    const posOut = posHit.report.obligations.find(o => o.obligationId === target.id)!;
    expect(posOut.status).toBe('covered');
    expect(posOut.guardHits).toBe(2);
  });

  test('BUG 08: workspace flag parsing handles space and equals forms for --jobs, --target, --runs', () => {
    withTempWorkspace(
      'audit-bug08',
      {
        'canon.toml': `[workspace]\nmembers = ["packages/*"]\n`,
        'packages/a/canon.toml': `extends = "//"\n[project]\nspecs_dir = "specs"\ngen_dir = "gen"\n[codegen.ts]\nfeatures = ["app"]\n`,
        'packages/a/specs/a.canon': OK_SPEC('a'),
      },
      dir => {
        for (const args of [
          ['check', '--jobs', '2'],
          ['check', '--jobs=2'],
          ['codegen', '--target', 'ts'],
          ['codegen', '--target=ts'],
          ['test', '--runs', '5'],
          ['test', '--runs=5'],
        ]) {
          const r = runSrcCli(args, dir);
          expect(r.status, `${args.join(' ')}: ${r.stdout}\n${r.stderr}`).toBe(0);
          expect(r.stdout).toContain('==> packages/a');
        }
      },
    );
  });

  test('BUG 09: discoverWorkspaceMembers descends into included members and respects exclude/nested [workspace]', () => {
    const rootToml = `[workspace]\nmembers = ["packages/**", "apps/*"]\nexclude = ["packages/a/skip"]\n`;
    withTempWorkspace(
      'audit-bug09-ok',
      {
        'canon.toml': rootToml,
        'packages/a/canon.toml': `[project]\nspecs_dir = "specs"\n`,
        'packages/a/sub/canon.toml': `[project]\nspecs_dir = "specs"\n`,
        'packages/a/skip/canon.toml': `[project]\nspecs_dir = "specs"\n`,
      },
      dir => {
        const res = discoverWorkspaceMembers(dir, parseCanonConfig(rootToml));
        expect(res.ok).toBe(true);
        if (res.ok) {
          expect(res.members.map(m => m.relPath)).toEqual(['packages/a', 'packages/a/sub']);
        }
      },
    );

    withTempWorkspace(
      'audit-bug09-nested',
      {
        'canon.toml': `[workspace]\nmembers = ["packages/*"]\n`,
        'packages/a/canon.toml': `[project]\nspecs_dir = "specs"\n`,
        'packages/a/sub/canon.toml': `[workspace]\nmembers = ["deep/*"]\n`,
      },
      dir => {
        const res = discoverWorkspaceMembers(dir, parseCanonConfig(`[workspace]\nmembers = ["packages/*"]\n`));
        expect(res.ok).toBe(false);
      },
    );
  });

  test('BUG 10: workspace check --json and test --json emit a single parseable JSON document', () => {
    withTempWorkspace(
      'audit-bug10',
      {
        'canon.toml': `[workspace]\nmembers = ["packages/*"]\n`,
        'packages/a/canon.toml': `extends = "//"\n[project]\nspecs_dir = "specs"\n`,
        'packages/a/specs/a.canon': OK_SPEC('a'),
        'packages/b/canon.toml': `extends = "//"\n[project]\nspecs_dir = "specs"\n`,
        'packages/b/specs/b.canon': `canon 0.9\narea b\nrule bad(x: Int) -> Bool because "Type error." = x\n`,
      },
      dir => {
        const chk = runSrcCli(['check', '--json'], dir);
        expect(chk.status).toBe(1);
        expect(chk.stdout).not.toContain('==>');
        const parsedChk = JSON.parse(chk.stdout) as Array<{ file?: string }>;
        expect(Array.isArray(parsedChk)).toBe(true);
        expect(parsedChk.some(d => typeof d.file === 'string' && d.file.startsWith('packages/b/'))).toBe(true);

        const tst = runSrcCli(['test', '--json', '-p', 'a'], dir);
        expect(tst.status, `${tst.stdout}\n${tst.stderr}`).toBe(0);
        expect(tst.stdout).not.toContain('==>');
        expect(() => JSON.parse(tst.stdout)).not.toThrow();
      },
    );
  });

  test('BUG 11: -p . / -p ./ selects only root member or rejects virtual workspaces with exit 2', () => {
    const withRoot: readonly WorkspaceMember[] = [
      { relPath: '.', name: 'root', dir: '/ws', configPath: '/ws/canon.toml', isRoot: true },
      { relPath: 'packages/a', name: 'a', dir: '/ws/packages/a', configPath: '/ws/packages/a/canon.toml' },
    ];
    for (const sel of ['.', './']) {
      const r = filterWorkspaceMembers(withRoot, [sel]);
      expect(r.ok).toBe(true);
      if (r.ok) expect(r.selected.map(m => m.relPath)).toEqual(['.']);
    }
    const virtualOnly: readonly WorkspaceMember[] = [
      { relPath: 'packages/a', name: 'a', dir: '/ws/packages/a', configPath: '/ws/packages/a/canon.toml' },
    ];
    const miss = filterWorkspaceMembers(virtualOnly, ['.']);
    expect(miss.ok).toBe(false);
    if (!miss.ok) expect(miss.verdict).toBe('select_reject_no_match');
  });

  test('BUG 12: malformed member canon.toml exits 2 cleanly in both human and --json modes', () => {
    withTempWorkspace(
      'audit-bug12',
      {
        'canon.toml': `[workspace]\nmembers = ["packages/*"]\n`,
        'packages/bad/canon.toml': `[project\nbroken =`,
      },
      dir => {
        const human = runSrcCli(['check'], dir);
        expect(human.status).toBe(2);
        expect(human.stderr.toLowerCase()).not.toContain('unhandled');

        const json = runSrcCli(['check', '--json'], dir);
        expect(json.status).toBe(2);
        expect(json.stderr.toLowerCase()).not.toContain('unhandled');
      },
    );
  });

  test('all 10 liveAuditBugRepro cases pass (green)', () => {
    const cases: readonly AuditBugCase[] = [
      'bug01_recursive_wire_plan',
      'bug02_py_ts_subms_map_loss',
      'bug03_py_dict_map_dups',
      'bug04_py_dec38_map_keys',
      'bug05_py_ts_offset_syntax',
      'bug06_py_ts_overflow',
      'bug07_py_coverage_fabricated_hit',
      'bug09_ws_nested_packages',
      'bug10_ws_json_output',
      'bug11_ws_dot_selector',
    ];
    for (const c of cases) {
      expect(liveAuditBugRepro(c), c).toBe(true);
    }
  });
});
