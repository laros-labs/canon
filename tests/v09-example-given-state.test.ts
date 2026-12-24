import { afterAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { EntityHandle } from '../src/core/adapter.ts';
import type { AnySpecAdapter, OracleModuleLike } from '../src/core/adapter-step.ts';
import { checkProgram } from '../src/core/checker.ts';
import { parseCanonConfig } from '../src/core/config.ts';
import { makeSpan } from '../src/core/diagnostics.ts';
import { format } from '../src/core/formatter.ts';
import { getOrLowerArea } from '../src/core/ir/lower.ts';
import { parse } from '../src/core/parser.ts';
import { verifyExamples } from '../src/core/runtime/examples.ts';
import { buildCanonicalTraceFromExample } from '../src/core/task/repro-trace.ts';
import { generateOracleCode } from '../src/targets/ts/emitter.ts';
import { runLawObligations } from '../src/targets/ts/law-obligations-runner.ts';
import { resolvePythonBin } from './helpers/runtime-env.ts';

const ROOT = resolve(import.meta.dir, '..');
const BIN = join(ROOT, 'src/cli/bin.ts');
const TMP_DIRS: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  TMP_DIRS.push(dir);
  return dir;
}

afterAll(() => {
  for (const d of TMP_DIRS) rmSync(d, { recursive: true, force: true });
});

function checkText(files: readonly { readonly file: string; readonly source: string }[]) {
  const parsed = files.map(f => {
    const p = parse(f.source, f.file);
    return { p, input: { file: f.file, ast: p.ast! } };
  });
  const parseDiags = parsed.flatMap(x => x.p.diagnostics);
  if (parseDiags.some(d => d.severity === 'error')) {
    return { parseDiags, diags: parseDiags, program: undefined, ast: parsed[0]!.p.ast };
  }
  const checked = checkProgram(parsed.map(x => x.input));
  return { parseDiags, diags: checked.diagnostics, program: checked.program, ast: parsed[0]!.p.ast };
}

describe('given state.<field> = <expr> in example blocks', () => {
  const DOOR_SPEC = `canon 0.9

area consent

entity ConsentToken bound 3 {
  var seq: Int = 0
}

state {
  var next_seq: Int = 1
}

invariant seq_below_next
  because "Every consent token sequence must be strictly less than next_seq."
{
  all(ct in instances(ConsentToken): ct.seq < state.next_seq)
}

action issue(seq_out: Int(min: 1, max: 99)) -> Int
  because "Advances next_seq when issuing a token."
{
  requires seq_out == state.next_seq and state.next_seq >= 2
  let t = create ConsentToken { seq: seq_out }
  state.next_seq := state.next_seq + 1
  return next(state.next_seq)
}

law can_reach_seq_three [reachable]
  because "Reachable starting from a seeded consent token and next_seq = 2."
{
  state.next_seq >= 3 implies exists(ct in instances(ConsentToken): ct.seq == 2)
}

law seeded_at_two [reachable]
  because "Directly reachable at the given state.next_seq = 2 seed."
{
  state.next_seq == 2 implies exists(ct in instances(ConsentToken): ct.seq == 1)
}

example "seeded_consent_state"
  because "Seeds a ConsentToken alongside state.next_seq = 2."
{
  given ct = create ConsentToken { seq: 1 }
  given state.next_seq = 2
  step r = issue(2)
  expect r == 3 and ct.seq == 1 and state.next_seq == 3
}
`;

  test('passes check, fmt --check, clears W406, and passes hydrate() adapter state.next_seq === 2n', async () => {
    const res = checkText([{ file: 'consent.canon', source: DOOR_SPEC }]);
    const errs = res.diags.filter(d => d.severity === 'error');
    expect(errs, JSON.stringify(errs)).toHaveLength(0);
    expect(res.diags.some(d => d.code === 'W406')).toBe(false);

    // Formatter round-trip stability
    const formattedOnce = format(res.ast!);
    expect(formattedOnce).toContain('  given state.next_seq = 2');
    const reparsed = parse(formattedOnce, 'consent.canon');
    expect(reparsed.diagnostics).toHaveLength(0);
    expect(format(reparsed.ast!)).toBe(formattedOnce);

    // Core runtime example verification & customSetupExamples snapshot
    const area = res.program!.areas.get('consent')!;
    const vDiags: ReturnType<typeof checkText>['diags'][number][] = [];
    const seeds = verifyExamples(area, res.program!, vDiags);
    expect(vDiags.filter(d => d.severity === 'error')).toHaveLength(0);
    expect(seeds.customSetupExamples).toHaveLength(1);
    const initSeq = seeds.customSetupExamples![0]!.initialState.state.get('next_seq');
    expect(initSeq).toEqual({ kind: 'int', value: 2n });

    // TS oracle + live hydrate() adapter receives state.next_seq === 2n
    const dir = makeTempDir('canon-given-state-ts-');
    symlinkSync(join(ROOT, 'node_modules'), join(dir, 'node_modules'), 'dir');
    const oracleCode = generateOracleCode(area, res.program!);
    const oraclePath = join(dir, 'consent.oracle.ts');
    writeFileSync(oraclePath, oracleCode, 'utf8');
    const oracle = (await import(pathToFileURL(oraclePath).href)) as OracleModuleLike;

    const seenHydrateSeqs: bigint[] = [];
    const adapter: AnySpecAdapter = {
      name: 'mem',
      init: async () => ({ nextSeq: 1n, seqs: new Map<string, bigint>() }),
      hydrate: async (st, handles) => {
        const ns = st.state['next_seq'] as bigint;
        seenHydrateSeqs.push(ns);
        const seqs = new Map<string, bigint>();
        for (const [h, row] of st.entities['ConsentToken'] ?? new Map()) {
          const id = `ct:${h}`;
          handles.bind(h, id);
          seqs.set(id, (row as { seq: bigint }).seq);
        }
        return { nextSeq: ns, seqs };
      },
      step: async (drv, call, handles) => {
        const d = drv as { nextSeq: bigint; seqs: Map<string, bigint> };
        const seqOut = (call.args as { seq_out: bigint }).seq_out;
        const id = `ct:${d.seqs.size + 1}`;
        d.seqs.set(id, seqOut);
        d.nextSeq = d.nextSeq + 1n;
        handles.created('ConsentToken', id);
        return { action: 'issue', result: d.nextSeq };
      },
      project: async (drv, handles) => {
        const d = drv as { nextSeq: bigint; seqs: Map<string, bigint> };
        const rows = new Map<EntityHandle, { seq: bigint }>();
        for (const [id, seq] of d.seqs) {
          rows.set(handles.toSpec('ConsentToken', id)!, { seq });
        }
        return { entities: { ConsentToken: rows }, state: { next_seq: d.nextSeq } };
      },
    };

    const dummySpan = makeSpan({ line: 1, col: 1, offset: 0 }, { line: 1, col: 1, offset: 0 });
    const cfg = parseCanonConfig('[project]\nspec_version = "0.9"\n[codec]\nint = "bigint"\n');
    const run = await runLawObligations(
      {
        area,
        program: res.program!,
        config: cfg,
        oracle,
        oraclePath,
        workspaceRoot: dir,
        boundAdapters: [
          {
            specName: 'mem',
            adapter,
            exportName: 'mem',
            moduleSpec: './adapter.ts',
            endpoint: { module: { value: './adapter.ts', span: dummySpan }, exportName: { name: 'mem', span: dummySpan }, span: dummySpan },
          },
        ],
        cliRuns: 10,
        cliSeed: 42,
      },
      { disableWitnessCache: true, includeModel: true },
    );
    expect(run.diagnostics.filter(d => d.severity === 'error')).toHaveLength(0);
    expect(seenHydrateSeqs).toContain(2n);
    const adOutcome = run.outcomes.find(o => o.law === 'can_reach_seq_three' && o.context === 'adapter_observed');
    expect(adOutcome?.status).toBe('covered');
  });

  test('reports E201, E221, E205, and E407 on invalid given state overrides', () => {
    const base = `canon 0.9
area bad
entity Token bound 2 { var seq: Int = 0 }
type SmallSeq = Int where self >= 1 and self <= 10
state {
  var next_seq: Int(min: 1, max: 10) = 1
  var small: SmallSeq = 1
}
invariant ok_seq because "seq < next_seq" { all(t in instances(Token): t.seq < state.next_seq) }
`;
    const expectCode = (exBody: string, code: string) => {
      const src = `${base}\nexample "bad" because "invalid given state" {\n${exBody}\n  expect state.next_seq >= 0\n}\n`;
      const res = checkText([{ file: 'bad.canon', source: src }]);
      expect(
        res.diags.some(d => d.code === code),
        `Expected ${code}, got: ${res.diags.map(d => `${d.code}:${d.message}`).join('; ')}`,
      ).toBe(true);
    };

    expectCode(`  given state.missing = 1`, 'E201');
    expectCode(`  given state.next_seq = 2\n  given state.next_seq = 3`, 'E221');
    expectCode(`  given state.next_seq = "nope"`, 'E205');
    expectCode(`  given t = create Token { seq: 5 }\n  given state.next_seq = 2`, 'E401');
    expectCode(`  given state.next_seq = 50`, 'E205');
    expectCode(`  given state.small = 50`, 'E407');
  });

  test('supports cross-area given upstream::state.<field> = <expr> and rejects unread areas', () => {
    const up = `canon 0.9
area upstream
state {
  var enabled: Bool = false
}
`;
    const down = `canon 0.9
area downstream
  reads upstream

state {
  var hits: Int = 0
}

action bump() -> Int
  because "Counts hits while upstream is enabled."
{
  state.hits := state.hits + (if upstream::state.enabled then 1 else 0)
  return next(state.hits)
}

example "cross_state"
  because "Overrides imported upstream state."
{
  given upstream::state.enabled = true
  step r = bump()
  expect r == 1 and upstream::state.enabled
}
`;
    const res = checkText([
      { file: 'upstream.canon', source: up },
      { file: 'downstream.canon', source: down },
    ]);
    const errs = res.diags.filter(d => d.severity === 'error');
    expect(errs, JSON.stringify(errs)).toHaveLength(0);
    const formatted = format(parse(down, 'downstream.canon').ast!);
    expect(formatted).toContain('  given upstream::state.enabled = true');

    // Unread foreign area rejected with E201
    const unread = checkText([
      { file: 'upstream.canon', source: up },
      {
        file: 'isolated.canon',
        source: `canon 0.9\narea isolated\nexample "bad" because "no reads" {\n  given upstream::state.enabled = true\n  expect true\n}\n`,
      },
    ]);
    expect(unread.diags.some(d => d.code === 'E201')).toBe(true);
  });

  test('repro-trace builds CanonicalTrace with initialState reflecting given state.<field> = <expr>', () => {
    const res = checkText([{ file: 'consent.canon', source: DOOR_SPEC }]);
    const area = res.program!.areas.get('consent')!;
    const irEx = getOrLowerArea(area, res.program!).examples.find(e => e.name === 'seeded_consent_state')!;
    const traced = buildCanonicalTraceFromExample(irEx, area, res.program!);
    expect(traced.ok).toBe(true);
    if (!traced.ok) return;
    expect(traced.trace.initialState?.state?.['next_seq']).toEqual({ $int: '2' });
    expect(traced.trace.steps).toHaveLength(1);
    expect(traced.trace.steps[0]!.action).toBe('issue');
  });

  test('Python canon test runs examples containing given state.<field> = <expr>', () => {
    const pyBin = resolvePythonBin();
    if (pyBin === null) return;
    const dir = makeTempDir('canon-given-state-py-');
    const specsDir = join(dir, 'specs');
    mkdirSync(specsDir, { recursive: true });
    writeFileSync(join(specsDir, 'consent.canon'), DOOR_SPEC, 'utf8');
    writeFileSync(
      join(dir, 'canon.toml'),
      `[project]
spec_version = "0.9"
specs_dir = "specs"
gen_dir = "gen"
target = "python"

[targets.python]
python = ${JSON.stringify(pyBin)}
`,
      'utf8',
    );
    const proc = spawnSync(process.execPath, [BIN, 'test', '--config', join(dir, 'canon.toml'), '--runs', '5', '--seed', '42'], {
      cwd: dir,
      encoding: 'utf8',
      timeout: 60_000,
    });
    expect(proc.status, `${proc.stdout}\n${proc.stderr}`).toBe(0);
  });
});
