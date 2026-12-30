import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  checkProgram,
  checkSpecIslandsHygiene,
  DEFAULT_CANON_CONFIG,
  DEFAULT_HYGIENE_CONFIG,
  defaultPlaceholderValue,
  parse,
  type CanonConfig,
} from '../src/core/index.ts';

const REPO_ROOT = resolve(import.meta.dirname, '..');
const CLI_BIN = join(REPO_ROOT, 'src', 'cli', 'bin.ts');

function checkSpecs(files: Record<string, string>) {
  const inputs = Object.entries(files).map(([file, src]) => {
    const p = parse(src, file, { checkFileName: false });
    expect(p.diagnostics.filter(d => d.severity === 'error')).toEqual([]);
    return { file, ast: p.ast! };
  });
  return checkProgram(inputs);
}

describe('Slice RC2-B — P0-5: defaultPlaceholderValue for refined / refined_alias types & workflow-runner', () => {
  test('defaultPlaceholderValue synthesizes valid values for refined Int, refined_alias, nested alias chains, and refined String', () => {
    const res = checkSpecs({
      'specs/alias_dom.canon': `canon 1.0
area alias_dom
pub type WaitMs = Int(min: 0, max: 1000)
pub type PositiveWait = Int(min: 50, max: 500)
pub type NestedWait = PositiveWait
pub type EvenWait = PositiveWait where self mod 2 == 0
pub type CodeStr = String(len: 3..8, alphabet: digits)
`,
    });
    expect(res.diagnostics.filter(d => d.severity === 'error')).toEqual([]);
    const area = res.program.areas.get('alias_dom')!;

    expect(defaultPlaceholderValue(area.types.get('WaitMs')!.semType, area, res.program)).toEqual({ kind: 'int', value: 0n });
    expect(defaultPlaceholderValue(area.types.get('PositiveWait')!.semType, area, res.program)).toEqual({ kind: 'int', value: 50n });
    expect(defaultPlaceholderValue(area.types.get('NestedWait')!.semType, area, res.program)).toEqual({ kind: 'int', value: 50n });
    const even = defaultPlaceholderValue(area.types.get('EvenWait')!.semType, area, res.program);
    expect(even?.kind).toBe('int');
    if (even?.kind === 'int') {
      expect(even.value >= 50n && even.value <= 500n && even.value % 2n === 0n).toBe(true);
    }
    expect(defaultPlaceholderValue(area.types.get('CodeStr')!.semType, area, res.program)).toEqual({ kind: 'string', value: '000' });
  });

  test('exact 7-line t3_alias repro passes live canon test with 0 diagnostics', () => {
    const dir = mkdtempSync(join(tmpdir(), 'canon-rc2-t3-alias-'));
    try {
      mkdirSync(join(dir, 'specs'), { recursive: true });
      writeFileSync(join(dir, 'canon.toml'), `[project]\nspecs_dir = "specs"\n`, 'utf8');
      writeFileSync(
        join(dir, 'specs', 't3_alias.canon'),
        `canon 1.0
area t3_alias
pub type WaitMs = Int(min: 0, max: 1000)
pub workflow delay_echo(w: WaitMs) -> Int
  because "Echoes refined WaitMs alias without failing workflow runner."
{
  return w + 1
}
`,
        'utf8',
      );
      const run = spawnSync('bun', [CLI_BIN, 'test', '--json', '--in-process'], {
        cwd: dir,
        encoding: 'utf8',
        env: { ...process.env, NO_COLOR: '1' },
      });
      expect(run.status, `${run.stdout}\n${run.stderr}`).toBe(0);
      const payload = JSON.parse(run.stdout) as { ok: boolean; diagnostics: unknown[] };
      expect(payload.ok).toBe(true);
      expect(payload.diagnostics).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Slice RC2-B — P1-7: Calling declared views inside example blocks evaluates cleanly without E401', () => {
  test('local and cross-area view calls inside example blocks pass checkProgram and runtime evaluation with 0 diagnostics', () => {
    const res = checkSpecs({
      'specs/routes.canon': `canon 1.0
area routes
pub enum ViewerRole = viewer_anon | viewer_operator
pub record RouteEntry { id: String, target_url: String, secret_token: String }
pub view SafeRouteEntryView of RouteEntry for (role: ViewerRole)
  because "Projects RouteEntry according to viewer role."
{
  keep id
  redact target_url when role == viewer_operator
  drop secret_token
  compute is_priv: Bool because "Marks operator view." = role == viewer_operator
}
example "local view projection evaluates cleanly"
  because "Confirms example blocks can call local views without E401."
{
  let entry = RouteEntry { id: "r1", target_url: "https://internal", secret_token: "tok" }
  let op_view = SafeRouteEntryView(entry, viewer_operator)
  let anon_view = project_SafeRouteEntryView(entry, viewer_anon)
  expect op_view.id == "r1"
  expect op_view.target_url == some("https://internal")
  expect op_view.is_priv == true
  expect anon_view.target_url == none
  expect anon_view.is_priv == false
}
`,
      'specs/consumer.canon': `canon 1.0
area consumer
use routes::{ RouteEntry, ViewerRole }
example "cross-area view projection evaluates cleanly"
  because "Confirms example blocks can call qualified cross-area views."
{
  let e = RouteEntry { id: "r2", target_url: "https://ops", secret_token: "s" }
  let v1 = routes::SafeRouteEntryView(e, viewer_operator)
  let v2 = routes::project_SafeRouteEntryView(e, viewer_anon)
  expect v1.target_url == some("https://ops")
  expect v2.target_url == none
}
`,
    });
    expect(res.diagnostics).toEqual([]);
  });
});

describe('Slice RC2-B — P1-8: W529 spec-islands hygiene includes WorkflowDecl call sites', () => {
  test('private rules and types referenced from pub workflow (body, requires, refuses, ensures) are not flagged as W529', () => {
    const res = checkSpecs({
      'specs/wf_islands.canon': `canon 1.0
area wf_islands
type InternalLimit = Int(min: 1, max: 100)
type TrulyUnused = Int(min: 0, max: 5)
rule guard_ok(x: InternalLimit) -> Bool
  because "Private rule used in workflow requires."
  = x > 0
rule compute_step(x: InternalLimit) -> Int
  because "Private rule called from workflow body."
  = x * 2
rule ensure_ok(v: Int) -> Bool
  because "Private rule used in workflow ensures."
  = v >= 2
rule refuse_check(x: InternalLimit) -> Bool
  because "Private rule used in workflow refuse."
  = x > 90
rule dead_island_rule(x: Int) -> Int
  because "Genuinely unreachable private rule."
  = x + 1
pub workflow run_flow(x: InternalLimit) -> Int
  requires guard_ok(x)
  refuse when refuse_check(x) with "too_big" because "Cap input."
  ensures r => ensure_ok(r)
  because "Public workflow keeping helper rules alive."
{
  let doubled = compute_step(x)
  return doubled
}
`,
    });
    expect(res.diagnostics.filter(d => d.severity === 'error')).toEqual([]);

    const config: CanonConfig = {
      ...DEFAULT_CANON_CONFIG,
      hygiene: {
        ...DEFAULT_HYGIENE_CONFIG,
        spec_strictness: 'strict',
        spec_islands: 'error',
      },
    };
    const diags = checkSpecIslandsHygiene(res.program, config);
    const w529 = diags.filter(d => d.code === 'W529');
    expect(w529.some(d => d.message.includes('guard_ok'))).toBe(false);
    expect(w529.some(d => d.message.includes('compute_step'))).toBe(false);
    expect(w529.some(d => d.message.includes('ensure_ok'))).toBe(false);
    expect(w529.some(d => d.message.includes('refuse_check'))).toBe(false);
    expect(w529.some(d => d.message.includes('InternalLimit'))).toBe(false);
    // Negative controls: genuinely dead private rule & type ARE still caught as W529!
    expect(w529.some(d => d.message.includes('dead_island_rule'))).toBe(true);
    expect(w529.some(d => d.message.includes('TrulyUnused'))).toBe(true);
  });
});
