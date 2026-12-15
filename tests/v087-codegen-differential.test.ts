import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import fc from 'fast-check';
import { checkProgram, DEFAULT_CANON_CONFIG, parse } from '../src/core/index.ts';
import type { CodecFieldCase, CodecIntMode, CodecOptionMode, CodecOptions, CodecWireMode } from '../src/core/config-codec.ts';
import { snakeToCamel } from '../src/core/config-codec.ts';
import { generatePythonAppCode } from '../src/targets/python/index.ts';
import { generateTsAppCode } from '../src/targets/ts/index.ts';

const ROOT = join(import.meta.dir, '..');
const TSC_BIN = join(ROOT, 'node_modules/.bin/tsc');

interface SynthConfig {
  readonly stateful: boolean;
  readonly fieldCase: CodecFieldCase;
  readonly optionMode: CodecOptionMode;
  readonly intMode: CodecIntMode;
  readonly wireMode: CodecWireMode;
  readonly usePerTypeOverride: boolean;
  readonly useRefinedAliasChain: boolean;
  readonly useInlineRecord: boolean;
  readonly useCollectionsAndTuple: boolean;
  readonly useUnion: boolean;
  readonly useAdversarialNames: boolean;
  readonly n: number;
  readonly optVal: number | null;
  readonly note: string | null;
  readonly flagOn: boolean;
  readonly pairNum: number;
  readonly scoredVal: number;
}

const specArb: fc.Arbitrary<SynthConfig> = fc.record({
  stateful: fc.boolean(),
  fieldCase: fc.constantFrom<CodecFieldCase>('preserve', 'camel'),
  optionMode: fc.constantFrom<CodecOptionMode>('null', 'undefined', 'omit', 'nullish'),
  intMode: fc.constantFrom<CodecIntMode>('number', 'bigint'),
  wireMode: fc.constantFrom<CodecWireMode>('string', 'bytes'),
  usePerTypeOverride: fc.boolean(),
  useRefinedAliasChain: fc.boolean(),
  useInlineRecord: fc.boolean(),
  useCollectionsAndTuple: fc.boolean(),
  useUnion: fc.boolean(),
  useAdversarialNames: fc.boolean(),
  n: fc.integer({ min: 1, max: 15 }),
  optVal: fc.option(fc.integer({ min: 1, max: 10 }), { nil: null }),
  note: fc.option(fc.constant('ok'), { nil: null }),
  flagOn: fc.boolean(),
  pairNum: fc.integer({ min: 1, max: 9 }),
  scoredVal: fc.integer({ min: 1, max: 10 }),
});

function wireField(name: string, fieldCase: CodecFieldCase): string {
  return fieldCase === 'camel' ? snakeToCamel(name) : name;
}

function wireOpt(val: unknown, mode: CodecOptionMode, targetObj: Record<string, unknown>, key: string): void {
  if (val !== null) {
    targetObj[key] = val;
  } else if (mode === 'null') {
    targetObj[key] = null;
  } else if (mode === 'undefined') {
    targetObj[key] = undefined;
  }
  // For 'omit' or 'nullish' absent optional value, omitting key works cleanly in both TS and Python dicts.
}

function buildSynthCase(cfg: SynthConfig, index: number) {
  const areaName = `fuzz_${index}`;
  const overrideFieldCase: CodecFieldCase = cfg.fieldCase === 'camel' ? 'preserve' : 'camel';
  const overrideIntMode: CodecIntMode = cfg.intMode === 'number' ? 'bigint' : 'number';
  const effectivePayloadOpts: CodecOptions = {
    field_case: cfg.usePerTypeOverride ? overrideFieldCase : cfg.fieldCase,
    option: cfg.optionMode,
    int: cfg.usePerTypeOverride ? overrideIntMode : cfg.intMode,
    wire: cfg.wireMode,
  };

  const decls: string[] = [];
  const fields: string[] = [];
  const canonFieldInits: string[] = [];
  let expectedScore = cfg.n;

  if (cfg.useRefinedAliasChain) {
    decls.push(`type Pos = Int where self >= 0`);
    decls.push(`type OuterPos = Pos`);
    fields.push(`raw_val: OuterPos`);
    canonFieldInits.push(`raw_val: ${cfg.n}`);
  } else {
    fields.push(`raw_val: Int`);
    canonFieldInits.push(`raw_val: ${cfg.n}`);
  }

  fields.push(`opt_num: Option<Int>`);
  canonFieldInits.push(`opt_num: ${cfg.optVal === null ? 'none' : `some(${cfg.optVal})`}`);
  expectedScore += cfg.optVal ?? 0;

  fields.push(`stamp: Timestamp`);
  canonFieldInits.push(`stamp: timestamp_of(42)`);

  if (cfg.useInlineRecord) {
    fields.push(`inner_rec: { flag_on: Bool, opt_hint: Option<String> }`);
    canonFieldInits.push(
      `inner_rec: { flag_on: ${cfg.flagOn}, opt_hint: ${cfg.note === null ? 'none' : `some("${cfg.note}")`} }`,
    );
    expectedScore += cfg.flagOn ? 5 : 0;
  }

  if (cfg.useCollectionsAndTuple) {
    fields.push(`items: List<Int>`);
    fields.push(`counts: Map<String, Int>`);
    fields.push(`pair_box: (Int, String)`);
    canonFieldInits.push(`items: [${cfg.n}, ${cfg.pairNum}]`);
    canonFieldInits.push(`counts: map_of(["k" -> ${cfg.pairNum}])`);
    canonFieldInits.push(`pair_box: (${cfg.pairNum}, "p")`);
    expectedScore += cfg.pairNum * 2;
  }

  if (cfg.useUnion) {
    decls.push(`type Event = ping | scored(Int)`);
    fields.push(`evt: Event`);
    canonFieldInits.push(`evt: scored(${cfg.scoredVal})`);
    expectedScore += cfg.scoredVal;
  }

  if (cfg.useAdversarialNames) {
    decls.push(`record ActionRunResult { tag_num: Int }`);
    decls.push(`record ImportedStates { z_num: Int }`);
    fields.push(`from: Int`);
    fields.push(`class: Bool`);
    fields.push(`res_box: ActionRunResult`);
    fields.push(`imp_box: ImportedStates`);
    canonFieldInits.push(`from: 3`);
    canonFieldInits.push(`class: true`);
    canonFieldInits.push(`res_box: ActionRunResult { tag_num: 1 }`);
    canonFieldInits.push(`imp_box: ImportedStates { z_num: 2 }`);
    expectedScore += 4;
  }

  const scoreTerms: string[] = [`p.raw_val`, `unwrap_or(p.opt_num, 0)`];
  if (cfg.useInlineRecord) scoreTerms.push(`(if p.inner_rec.flag_on then 5 else 0)`);
  if (cfg.useCollectionsAndTuple) scoreTerms.push(`p.pair_box.0`, `unwrap_or(get(p.counts, "k"), 0)`);
  if (cfg.useUnion) scoreTerms.push(`(match p.evt { | ping => 0 | scored(let v) => v })`);
  if (cfg.useAdversarialNames) scoreTerms.push(`p.from`, `(if p.class then 1 else 0)`);

  const overrideHeader = cfg.usePerTypeOverride
    ? `  binds schema Payload = "./s.ts"::PayloadSchema with { field_case: "${overrideFieldCase}", int: "${overrideIntMode}" }\n`
    : '';
  const stateBlock = cfg.stateful
    ? `atom Badge bound 2 { tag: Int }
assume badge_pos because "Badges require positive tag." { all(b in instances(Badge): b.tag >= 1) }
state { total_score: Int = 10 }
action apply_payload(p: Payload) -> Int because "Accumulates payload score." {
  let delta = compute(p)
  state.total_score := state.total_score + delta
  return next(state.total_score)
}
query current_score() -> Int because "Reads total score." {
  return state.total_score
}
invariant total_gte_ten because "Starts at 10 and only increases by positive scores." {
  state.total_score >= 10
}
example "exec" because "Matches Core evaluator." {
  let payload = Payload { ${canonFieldInits.join(', ')} }
  expect compute(payload) == ${expectedScore}
  step r = apply_payload(payload)
  expect r == ${10 + expectedScore}
}`
    : `example "exec" because "Matches Core evaluator." {
  let payload = Payload { ${canonFieldInits.join(', ')} }
  expect compute(payload) == ${expectedScore}
}`;

  const specSrc = `canon 0.8
area ${areaName}
  codec with { field_case: "${cfg.fieldCase}", option: "${cfg.optionMode}", int: "${cfg.intMode}", wire: "${cfg.wireMode}" }
${overrideHeader}${decls.join('\n')}
record Payload {
  ${fields.join(',\n  ')}
}
rule compute(p: Payload) -> Int because "Computes deterministic checksum over all fields."
  = ${scoreTerms.join(' + ')}
${stateBlock}
`;

  const areaOpts: CodecOptions = {
    field_case: cfg.fieldCase,
    option: cfg.optionMode,
    int: cfg.intMode,
    wire: cfg.wireMode,
  };
  const tsWire = buildWireObject(cfg, effectivePayloadOpts, areaOpts, false);
  const pyWire = buildWireObject(cfg, effectivePayloadOpts, areaOpts, true);

  return { areaName, cfg, effectivePayloadOpts, specSrc, expectedScore, tsWire, pyWire };
}

function buildWireObject(
  cfg: SynthConfig,
  payloadOpts: CodecOptions,
  areaOpts: CodecOptions,
  forPython: boolean,
): Record<string, unknown> {
  const fcMode = payloadOpts.field_case ?? 'preserve';
  const optMode = payloadOpts.option ?? 'null';
  const intMode = payloadOpts.int ?? 'number';
  const wireMode = payloadOpts.wire ?? 'string';
  const areaFcMode = areaOpts.field_case ?? 'preserve';
  const areaIntMode = areaOpts.int ?? 'number';
  const encodePayloadInt = (v: number): unknown => (intMode === 'bigint' && !forPython ? BigInt(v) : v);
  const encodeAreaInt = (v: number): unknown => (areaIntMode === 'bigint' && !forPython ? BigInt(v) : v);

  const out: Record<string, unknown> = {};
  out[wireField('raw_val', fcMode)] = cfg.useRefinedAliasChain ? encodeAreaInt(cfg.n) : encodePayloadInt(cfg.n);
  wireOpt(cfg.optVal === null ? null : encodePayloadInt(cfg.optVal), optMode, out, wireField('opt_num', fcMode));
  out[wireField('stamp', fcMode)] =
    wireMode === 'bytes' ? (forPython ? { __bytes__: '42' } : new TextEncoder().encode('42')) : '42';

  if (cfg.useInlineRecord) {
    const inner: Record<string, unknown> = {};
    inner[wireField('flag_on', fcMode)] = cfg.flagOn;
    wireOpt(cfg.note, optMode, inner, wireField('opt_hint', fcMode));
    out[wireField('inner_rec', fcMode)] = inner;
  }

  if (cfg.useCollectionsAndTuple) {
    out[wireField('items', fcMode)] = [encodePayloadInt(cfg.n), encodePayloadInt(cfg.pairNum)];
    out[wireField('counts', fcMode)] = [['k', encodePayloadInt(cfg.pairNum)]];
    out[wireField('pair_box', fcMode)] = [encodePayloadInt(cfg.pairNum), 'p'];
  }

  if (cfg.useUnion) {
    out[wireField('evt', fcMode)] = { kind: 'scored', args: [encodeAreaInt(cfg.scoredVal)] };
  }

  if (cfg.useAdversarialNames) {
    out['from'] = encodePayloadInt(3);
    out['class'] = true;
    out[wireField('res_box', fcMode)] = { [wireField('tag_num', areaFcMode)]: encodeAreaInt(1) };
    out[wireField('imp_box', fcMode)] = { [wireField('z_num', areaFcMode)]: encodeAreaInt(2) };
  }

  return out;
}

describe('v0.8.7 Differential Codegen Fuzzer (Core vs tsc --strict --declaration vs python-app)', () => {
  test('24 synthesized A x B feature combinations compile strictly and agree across Core, TS, and Python', async () => {
    const samples = fc.sample(specArb, { seed: 20260807, numRuns: 24 });
    const dir = mkdtempSync(join(tmpdir(), 'canon-v087-fuzz-'));
    try {
      mkdirSync(join(dir, 'ts'), { recursive: true });
      mkdirSync(join(dir, 'py'), { recursive: true });

      const tsFiles: string[] = [];
      const built = samples.map((cfg, idx) => buildSynthCase(cfg, idx));

      for (let i = 0; i < built.length; i++) {
        const c = built[i]!;
        const parsed = parse(c.specSrc, `specs/${c.areaName}.canon`);
        if (parsed.diagnostics.length > 0 || parsed.ast === null) {
          throw new Error(`Case ${i} parse failed:\n${parsed.diagnostics.map((d) => d.message).join('\n')}\n${c.specSrc}`);
        }
        const checked = checkProgram([{ file: `specs/${c.areaName}.canon`, ast: parsed.ast }]);
        const errs = checked.diagnostics.filter((d) => d.severity === 'error');
        if (errs.length > 0) {
          throw new Error(`Case ${i} check failed:\n${errs.map((d) => `${d.code}:${d.message}`).join('\n')}\n${c.specSrc}`);
        }
        const area = checked.program.areas.get(c.areaName)!;

        const tsCode = generateTsAppCode(area, checked.program, DEFAULT_CANON_CONFIG.codec);
        const pyCode = generatePythonAppCode({ area, program: checked.program, options: { codec: DEFAULT_CANON_CONFIG.codec } });

        const tsPath = join(dir, 'ts', `case_${i}.ts`);
        const pyPath = join(dir, 'py', `case_${i}.py`);
        writeFileSync(tsPath, tsCode, 'utf8');
        writeFileSync(pyPath, pyCode, 'utf8');
        tsFiles.push(tsPath);
      }

      // 1. Strict TypeScript check with --declaration across all 24 generated contracts at once
      writeFileSync(
        join(dir, 'tsconfig.json'),
        JSON.stringify({
          compilerOptions: {
            strict: true,
            declaration: true,
            noEmit: true,
            noUnusedLocals: true,
            noUncheckedIndexedAccess: true,
            target: 'ES2023',
            module: 'Preserve',
            moduleResolution: 'Bundler',
          },
          include: ['ts/*.ts'],
        }),
        'utf8',
      );
      const tsc = spawnSync(TSC_BIN, ['-p', join(dir, 'tsconfig.json')], { cwd: dir, encoding: 'utf8', timeout: 45_000 });
      if (tsc.status !== 0) {
        throw new Error(`Strict tsc --declaration failed on fuzzed ts-app contracts:\n${tsc.stdout}\n${tsc.stderr}`);
      }

      // 2. Dynamic Bun import & execution parity check across all 24 TS contracts
      for (let i = 0; i < built.length; i++) {
        const c = built[i]!;
        const mod = await import(`${pathToFileURL(tsFiles[i]!).href}?v=${i}`);
        const decoded = mod.decodePayload(c.tsWire);
        if (!decoded.ok) {
          throw new Error(`TS decodePayload failed for case ${i}: ${JSON.stringify(decoded.errors)}\n${c.specSrc}`);
        }
        const tsScore = Number(mod.compute(decoded.value));
        expect(tsScore).toBe(c.expectedScore);

        if (c.cfg.stateful) {
          const pascal = `Fuzz${i}`;
          const s0 = mod[`createInitial${pascal}State`]();
          expect(mod[`check${pascal}Invariants`](s0)).toEqual([]);
          const stepRes = mod[`step${pascal}Action`](s0, { action: 'apply_payload', args: { p: decoded.value } });
          expect(stepRes.ok).toBe(true);
          expect(Number(stepRes.outcome.result)).toBe(10 + c.expectedScore);
          const qRes = mod[`run${pascal}Query`](stepRes.nextState, { query: 'current_score', args: {} });
          expect(Number(qRes.result)).toBe(10 + c.expectedScore);
        }
      }

      // 3. Single batched Python 3.12+ run checking decode, compute parity, and stateful execution across all 24 cases
      const manifestPath = join(dir, 'py_cases.json');
      writeFileSync(
        manifestPath,
        JSON.stringify(
          built.map((c, i) => ({
            index: i,
            area: c.areaName,
            stateful: c.cfg.stateful,
            expected: c.expectedScore,
            wire: c.pyWire,
          })),
        ),
        'utf8',
      );
      const pyDriver = `
import importlib, json, sys
sys.path.insert(0, ${JSON.stringify(join(dir, 'py'))})

def revive(obj):
    if isinstance(obj, dict) and "__bytes__" in obj and len(obj) == 1:
        return obj["__bytes__"].encode("utf-8")
    if isinstance(obj, dict):
        return {k: revive(v) for k, v in obj.items()}
    if isinstance(obj, list):
        return [revive(v) for v in obj]
    return obj

with open(${JSON.stringify(manifestPath)}, "r", encoding="utf-8") as f:
    cases = json.load(f)

for c in cases:
    i = c["index"]
    area = c["area"]
    mod = importlib.import_module(f"case_{i}")
    wire = revive(c["wire"])
    dec = mod.decode_payload(wire)
    assert dec.ok, f"Python decode_payload failed on case {i}: {dec.errors}"
    score = mod.compute(dec.value)
    assert score == c["expected"], f"Case {i} score mismatch: {score} != {c['expected']}"
    if c["stateful"]:
        s0 = getattr(mod, f"create_initial_{area}_state")()
        assert getattr(mod, f"check_{area}_invariants")(s0) == []
        step_res = getattr(mod, f"step_{area}_action")(s0, mod.ActionInput("apply_payload", {"p": dec.value}))
        assert step_res.ok and step_res.outcome.result == 10 + c["expected"]
        q_res = getattr(mod, f"run_{area}_query")(step_res.next_state, mod.QueryInput("current_score", {}))
        assert q_res.result == 10 + c["expected"]

sys.stdout.write(f"PY_FUZZ_OK:{len(cases)}")
`;
      const pyRes = spawnSync('/usr/bin/python3', ['-c', pyDriver], { cwd: dir, encoding: 'utf8', timeout: 30_000 });
      if (pyRes.status !== 0) {
        throw new Error(`Python differential fuzzer failed:\n${pyRes.stdout}\n${pyRes.stderr}`);
      }
      expect(pyRes.stdout).toBe('PY_FUZZ_OK:24');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});
