import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { discoverWorkspaceMembers, filterWorkspaceMembers, type WorkspaceMember } from '../../src/cli/workspace-members.ts';
import type { CodecOptions } from '../../src/core/config-codec.ts';
import { parseCanonConfig } from '../../src/core/config.ts';
import { extractAreaLawObligations } from '../../src/core/law-obligations.ts';
import { resolveWirePlan } from '../../src/core/ir/wire-plan/index.ts';
import { generatePythonAppCode } from '../../src/targets/python/app-emitter.ts';
import { buildPythonAreaCoverageReport } from '../../src/targets/python/py-witness-out.ts';
import { checkInlineSpec, runPyGeneratedModule } from '../consolidation/observation-runner.ts';
import { ROOT, withTempWorkspace } from './probe-helpers.ts';

export type AuditBugCase =
  | 'bug01_recursive_wire_plan'
  | 'bug02_py_ts_subms_map_loss'
  | 'bug03_py_dict_map_dups'
  | 'bug04_py_dec38_map_keys'
  | 'bug05_py_ts_offset_syntax'
  | 'bug06_py_ts_overflow'
  | 'bug07_py_coverage_fabricated_hit'
  | 'bug09_ws_nested_packages'
  | 'bug10_ws_json_output'
  | 'bug11_ws_dot_selector';

const PY_AUDIT_SPEC = `
canon 0.9
area py_audit
type TsMap = Map<Timestamp, Int>
type Dec38Map = Map<Decimal(38, 0), Int>
type Dec6Map = Map<Decimal(6, 2), Int>
pub record TsWrap { ts: Timestamp }
pub rule id_ts_map(m: TsMap) -> Int because "Size." = size(keys(m))
pub rule id_dec38_map(m: Dec38Map) -> Int because "Size." = size(keys(m))
pub rule id_dec6_map(m: Dec6Map) -> Int because "Size." = size(keys(m))
pub rule id_ts(t: Timestamp) -> Timestamp because "Echo." = t
`;

interface PyProbeResults {
  readonly bug02: boolean;
  readonly bug03: boolean;
  readonly bug04: boolean;
  readonly bug05: boolean;
  readonly bug06: boolean;
}

let cachedPyResults: PyProbeResults | null = null;
const caseCache = new Map<AuditBugCase, boolean>();

function runPyAuditProbes(): PyProbeResults {
  if (cachedPyResults !== null) return cachedPyResults;
  const checked = checkInlineSpec(PY_AUDIT_SPEC, 'py_audit.canon');
  if (checked.program === null || checked.errors.length > 0) {
    throw new Error(`py_audit spec failed: ${checked.errors.map(d => d.message).join('; ')}`);
  }
  const area = checked.program.areas.get('py_audit')!;
  const codec: CodecOptions = { temporal: 'iso_string', decimal: 'string' };
  const pySrc = generatePythonAppCode({
    area,
    program: checked.program,
    options: { codec },
  });

  const driver = `
import json
import py_audit as m

out = {}

# bug02: sub-millisecond timestamps colliding at exact ms instant must be rejected
r2 = m.decode_tsmap([["2024-01-01T00:00:00.0001Z", 1], ["2024-01-01T00:00:00.0002Z", 2]])
out["bug02"] = bool(not r2.ok and any("duplicate" in e.message.lower() for e in r2.errors))

# bug03: Python dict with canonical duplicate decimal keys must fail decode
r3 = m.decode_dec6map({"1.00": 1, "01.00": 2})
out["bug03"] = bool(not r3.ok)

# bug04: two distinct 38-digit Decimal map keys must not collide via 28-digit normalize()
r4 = m.decode_dec38map([["12345678901234567890123456789012345678", 1], ["12345678901234567890123456789012345679", 2]])
out["bug04"] = bool(r4.ok and len(r4.value) == 2)

# bug05: colon-less timezone offset (+0200) must be rejected to match TS strict Z|[+-]HH:MM
r5 = m.decode_tswrap({"ts": "2026-01-01T00:00:00+0200"})
out["bug05"] = bool(not r5.ok)

# bug06: UTC-shifted year 0001/9999 boundaries and huge epoch ms must fail cleanly (never OverflowError/OSError)
def check_bug06():
    for bad_iso in ("0001-01-01T00:00:00+01:00", "9999-12-31T23:59:59-01:00"):
        try:
            res = m.decode_tswrap({"ts": bad_iso})
            if res.ok:
                return False
        except Exception:
            return False
    for fn in (m._canon_format_iso_dt, m._canon_from_epoch_ms):
        try:
            fn(10**20)
            return False
        except ValueError:
            pass
        except Exception:
            return False
    return True
out["bug06"] = check_bug06()

print(json.dumps(out))
`;
  const run = runPyGeneratedModule({ 'py_audit.py': pySrc }, driver);
  if (!run.compileOk || run.runStatus !== 0 || run.parsed === null || typeof run.parsed !== 'object') {
    throw new Error(`py_audit run failed: compile=${run.compileOutput} stderr=${run.stderr}`);
  }
  const p = run.parsed as Record<string, unknown>;
  cachedPyResults = {
    bug02: p.bug02 === true,
    bug03: p.bug03 === true,
    bug04: p.bug04 === true,
    bug05: p.bug05 === true,
    bug06: p.bug06 === true,
  };
  return cachedPyResults;
}

function checkBug01RecursiveWirePlan(): boolean {
  const src = `
canon 0.9
area rec_wp
pub rec record TreeNode depth 2 {
  label: String
  children: List<TreeNode>
}
`;
  const checked = checkInlineSpec(src, 'rec_wp.canon');
  if (checked.program === null || checked.errors.length > 0) return false;
  const area = checked.program.areas.get('rec_wp')!;
  try {
    resolveWirePlan(area, checked.program);
    return true;
  } catch {
    return false;
  }
}

function checkBug07PyCoverageFabricatedHit(): boolean {
  const src = `
canon 0.9
area cov_bug
state { x: Int = 0 }
action bump() because "Bumps x." { state.x := state.x + 1 }
law hit_zero [reachable] because "Reachable check." {
  for any step:
    next(state.x) > 0 implies next(state.x) >= 1
}
`;
  const checked = checkInlineSpec(src, 'cov_bug.canon');
  if (checked.program === null || checked.errors.length > 0) return false;
  const area = checked.program.areas.get('cov_bug')!;
  const obs = extractAreaLawObligations(area, checked.program, { sourceText: src });
  const target = obs.find(o => o.law === 'hit_zero');
  if (target === undefined) return false;
  const built = buildPythonAreaCoverageReport({
    area,
    program: checked.program,
    workspaceRoot: ROOT,
    sourceText: src,
    executedModel: true,
    lawHits: [{ law: 'hit_zero', context: 'model_only', hits: 0, runs: 50 }],
    coverageWitnessData: { [target.id]: { stateOrigin: 'reached', seed: 1, trace: { area: 'cov_bug', steps: [] } } },
  });
  const outcome = built.report.obligations.find(o => o.obligationId === target.id);
  return outcome !== undefined && outcome.status !== 'covered' && outcome.guardHits === 0;
}

function checkBug09WsNestedPackages(): boolean {
  const rootToml = `[workspace]\nmembers = ["packages/*"]\n`;
  return withTempWorkspace(
    'audit-bug09',
    {
      'canon.toml': rootToml,
      'packages/a/canon.toml': `[project]\nspecs_dir = "specs"\n`,
      'packages/a/sub/canon.toml': `[workspace]\nmembers = ["deep/*"]\n`,
    },
    dir => !discoverWorkspaceMembers(dir, parseCanonConfig(rootToml)).ok,
  );
}

function checkBug10WsJsonOutput(): boolean {
  return withTempWorkspace(
    'audit-bug10',
    {
      'canon.toml': `[workspace]\nmembers = ["packages/*"]\n`,
      'packages/a/canon.toml': `extends = "//"\n[project]\nspecs_dir = "specs"\n`,
      'packages/a/specs/a.canon': `canon 0.9\narea a\nrule id(x: Int) -> Int because "Id." = x\nexample "ok" because "Check." { expect id(1) == 1 }\n`,
      'packages/b/canon.toml': `extends = "//"\n[project]\nspecs_dir = "specs"\n`,
      'packages/b/specs/b.canon': `canon 0.9\narea b\nrule id(x: Int) -> Int because "Id." = x\nexample "ok" because "Check." { expect id(2) == 2 }\n`,
    },
    dir => {
      const res = spawnSync('bun', [join(ROOT, 'src', 'cli', 'bin.ts'), 'check', '--json'], { cwd: dir, encoding: 'utf8' });
      if (res.status !== 0) return false;
      try {
        JSON.parse(res.stdout);
        return true;
      } catch {
        return false;
      }
    },
  );
}

function checkBug11WsDotSelector(): boolean {
  const members: readonly WorkspaceMember[] = [
    { relPath: '.', name: 'root', dir: '/ws', configPath: '/ws/canon.toml', isRoot: true },
    { relPath: 'packages/a', name: 'a', dir: '/ws/packages/a', configPath: '/ws/packages/a/canon.toml' },
  ];
  const res = filterWorkspaceMembers(members, ['./']);
  return res.ok && res.selected.length === 1 && res.selected[0]!.relPath === '.';
}

/** Live red-to-green repro harness for Audit BUG 01–12 (`true` means fixed). */
export function liveAuditBugRepro(c: AuditBugCase): boolean {
  const cached = caseCache.get(c);
  if (cached !== undefined) return cached;
  let result: boolean;
  switch (c) {
    case 'bug01_recursive_wire_plan':
      result = checkBug01RecursiveWirePlan();
      break;
    case 'bug02_py_ts_subms_map_loss':
      result = runPyAuditProbes().bug02;
      break;
    case 'bug03_py_dict_map_dups':
      result = runPyAuditProbes().bug03;
      break;
    case 'bug04_py_dec38_map_keys':
      result = runPyAuditProbes().bug04;
      break;
    case 'bug05_py_ts_offset_syntax':
      result = runPyAuditProbes().bug05;
      break;
    case 'bug06_py_ts_overflow':
      result = runPyAuditProbes().bug06;
      break;
    case 'bug07_py_coverage_fabricated_hit':
      result = checkBug07PyCoverageFabricatedHit();
      break;
    case 'bug09_ws_nested_packages':
      result = checkBug09WsNestedPackages();
      break;
    case 'bug10_ws_json_output':
      result = checkBug10WsJsonOutput();
      break;
    case 'bug11_ws_dot_selector':
      result = checkBug11WsDotSelector();
      break;
  }
  caseCache.set(c, result);
  return result;
}
