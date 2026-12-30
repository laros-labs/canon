import { describe, expect, test } from 'bun:test';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import type { CanonValue } from '../../src/core/eval/values.ts';
import { evalIrRule } from '../../src/core/evaluator.ts';
import { getOrLowerArea } from '../../src/core/ir/lower.ts';
import { planTransaction } from '../../src/core/ir/plan-transaction.ts';
import { resolveWirePlan } from '../../src/core/ir/wire-plan/index.ts';
import { createRuntimeInitialState } from '../../src/core/runtime/state.ts';
import { runRuntimeAction } from '../../src/core/runtime/step.ts';
import { generatePythonAppCode } from '../../src/targets/python/app-emitter.ts';
import { generatePythonPydanticCode } from '../../src/targets/python/pydantic-emitter.ts';
import { generatePythonStoreFiles } from '../../src/targets/python/store-emitter.ts';
import { generateTsAppCode } from '../../src/targets/ts/app-emitter.ts';
import { generateTsStoreProgram } from '../../src/targets/ts/store-emitter.ts';
import { generateTsZodCode } from '../../src/targets/ts/zod-emitter.ts';
import { compileRustFamily } from '../../src/targets/rust/family.ts';
import {
  ALL_GENERATED_FEATURES,
  generateInvalidNeighbors,
  generateProgram,
  generateProgramBatch,
  renderGeneratedProgram,
  shrinkGeneratedProgram,
  writeFuzzFailureArtifact,
  type DifferentialRuleProbe,
  type DifferentialStoreStep,
  type DifferentialWireProbe,
  type GeneratedProgram,
} from './program-generator.ts';
import { checkInlineSpec, runPyGeneratedModule, runRustGeneratedModule, runTsGeneratedModule } from './observation-runner.ts';
import { runRustWireProbeBatch, type RustWireProbeBatchItem } from './rust-batch-runner.ts';

const TEMPORAL_AMBIENT_DTS = `
declare namespace Temporal {
  interface Instant {
    readonly epochMilliseconds: number;
    readonly epochNanoseconds: bigint;
    toString(): string;
  }
  namespace Instant {
    function from(s: string): Instant;
    function fromEpochMilliseconds(ms: number): Instant;
  }
  interface Duration {
    readonly blank: boolean;
    total(opts: { unit: string }): number;
    toString(): string;
  }
  namespace Duration {
    function from(v: string | { milliseconds: number }): Duration;
  }
}
`;

function pySnakeName(typeName: string): string {
  return `decode_${typeName.toLowerCase()}`;
}

function camelActionName(name: string): string {
  return name.replace(/_([a-z0-9])/g, (_, ch: string) => ch.toUpperCase());
}

function pascalAreaName(areaName: string): string {
  return areaName
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map(p => p[0]!.toUpperCase() + p.slice(1))
    .join('');
}

function formatDecimalMantissa(mantissa: bigint, scale: number): string {
  const neg = mantissa < 0n;
  const abs = neg ? -mantissa : mantissa;
  const digits = abs.toString(10).padStart(scale + 1, '0');
  const intPart = digits.slice(0, digits.length - scale);
  const fracPart = scale > 0 ? `.${digits.slice(digits.length - scale)}` : '';
  return `${neg ? '-' : ''}${intPart}${fracPart}`;
}

function normalizeCoreValue(v: CanonValue, kind: DifferentialRuleProbe['resultKind'] | DifferentialStoreStep['resultKind']): unknown {
  if (kind === 'unit') return null;
  if (kind === 'bool' && v.kind === 'bool') return v.value;
  if (kind === 'int' && v.kind === 'int') return v.value.toString(10);
  if (kind === 'string' && v.kind === 'string') return v.value;
  if (kind === 'decimal' && v.kind === 'decimal') return formatDecimalMantissa(v.mantissa, v.scale);
  if (kind === 'string_list' && v.kind === 'list') {
    return v.elements.map(e => (e.kind === 'enum' ? e.member : e.kind === 'string' ? e.value : String(e)));
  }
  throw new Error(`Unexpected Core value kind=${v.kind} for expected=${kind}`);
}

function hydrateCoreArgs(areaName: string, rawArgs: readonly unknown[]): CanonValue[] {
  const hydrate = (x: unknown): CanonValue => {
    const obj = x as Record<string, unknown>;
    if (obj.kind === 'enum') {
      return { kind: 'enum', area: areaName, name: obj.name as string, member: obj.member as string, ordinal: obj.ordinal as number };
    }
    if (obj.kind === 'list') {
      return { kind: 'list', elements: (obj.elements as readonly unknown[]).map(hydrate) };
    }
    if (obj.kind === 'tuple') {
      return { kind: 'tuple', elements: (obj.elements as readonly unknown[]).map(hydrate) };
    }
    if (obj.kind === 'option') {
      return { kind: 'option', value: obj.value === null ? null : hydrate(obj.value) };
    }
    if (obj.kind === 'result') {
      return { kind: 'result', ok: obj.ok as boolean, value: hydrate(obj.value) };
    }
    return x as CanonValue;
  };
  return rawArgs.map(hydrate);
}

function checkProgramPipeline(prog: GeneratedProgram): { readonly ok: true } | { readonly ok: false; readonly reason: string } {
  const src = renderGeneratedProgram(prog);
  const checked = checkInlineSpec(src, `${prog.areaName}.canon`);
  if (checked.program === null || checked.errors.length > 0) {
    return { ok: false, reason: `Core check failed: ${checked.errors.map(d => `${d.code}:${d.message}`).join('; ')}` };
  }
  const area = checked.program.areas.get(prog.areaName)!;
  try {
    resolveWirePlan(area, checked.program, prog.codec);
    planTransaction(area, checked.program);
  } catch (err) {
    return { ok: false, reason: `Core plan failed: ${err instanceof Error ? err.message : String(err)}` };
  }

  try {
    const tsApp = generateTsAppCode(area, checked.program, prog.codec, 'snake', {
      runtime: 'inline',
      runtime_roots: [],
      areas: {},
      imports: {},
    });
    const tsZod = generateTsZodCode({ area, program: checked.program, options: { codec: prog.codec } });
    const tsStore = generateTsStoreProgram(checked.program, { codec: prog.codec, exports: 'auto' });
    if (!tsApp || !tsZod || !Array.isArray(tsStore)) return { ok: false, reason: 'Empty TS emission' };

    const pyApp = generatePythonAppCode({ area, program: checked.program, options: { codec: prog.codec } });
    const pyPyd = generatePythonPydanticCode({ area, program: checked.program, options: { codec: prog.codec } });
    const pyStore = generatePythonStoreFiles(checked.program, { codec: prog.codec, exports: 'auto' });
    if (!pyApp || !pyPyd || !Array.isArray(pyStore)) return { ok: false, reason: 'Empty Python emission' };

    const rsOut = compileRustFamily(checked.program, { features: ['app', 'validator', 'store'], codec: prog.codec, skipRuntimeShake: true });
    if (rsOut.length === 0 || !rsOut.some(f => f.path.endsWith('.serde.canon.rs'))) {
      return { ok: false, reason: 'Empty Rust app/serde/store emission' };
    }
  } catch (err) {
    return { ok: false, reason: `Emitter threw: ${err instanceof Error ? err.message : String(err)}` };
  }
  return { ok: true };
}

interface DifferentialProgramRun {
  readonly prog: GeneratedProgram;
  readonly program: NonNullable<ReturnType<typeof checkInlineSpec>['program']>;
  readonly ruleProbes: readonly DifferentialRuleProbe[];
  readonly wireProbes: readonly DifferentialWireProbe[];
  readonly storeSteps: readonly DifferentialStoreStep[];
  readonly coreRuleResults: Readonly<Record<string, unknown>>;
  readonly coreStoreResults: readonly unknown[];
}

async function runDifferentialBatch(progs: readonly GeneratedProgram[]): Promise<void> {
  const tsFiles: Record<string, string> = { 'temporal-ambient.d.ts': TEMPORAL_AMBIENT_DTS };
  const pyFiles: Record<string, string> = {};
  const runs: DifferentialProgramRun[] = [];

  for (const prog of progs) {
    const src = renderGeneratedProgram(prog);
    const checked = checkInlineSpec(src, `${prog.areaName}.canon`);
    expect(checked.errors, `seed=${prog.seed}`).toEqual([]);
    const program = checked.program!;
    const area = program.areas.get(prog.areaName)!;
    const irArea = getOrLowerArea(area, program);

    const ruleProbes = prog.blocks.flatMap(b => b.ruleProbes ?? []);
    const wireProbes = prog.blocks.flatMap(b => b.wireProbes ?? []);
    const storeSteps = prog.blocks.flatMap(b => b.storeSteps ?? []);

    // Core rule evaluation
    const coreRuleResults: Record<string, unknown> = {};
    for (const rp of ruleProbes) {
      const rule = irArea.rulesByName.get(rp.ruleName)!;
      const val = evalIrRule(rule, hydrateCoreArgs(prog.areaName, rp.coreArgs), irArea, area, program, 0);
      coreRuleResults[rp.ruleName] = normalizeCoreValue(val, rp.resultKind);
    }

    // Core stateful action evaluation
    const coreStoreResults: unknown[] = [];
    if (storeSteps.length > 0) {
      const init = createRuntimeInitialState(area, program);
      if ('error' in init) throw new Error(`Core init failed for ${prog.areaName}: ${init.error.message}`);
      let st = init.state;
      for (const step of storeSteps) {
        const entry = area.callables.get(step.actionName);
        if (entry === undefined || entry.kind !== 'action') throw new Error(`Missing Core action ${step.actionName}`);
        const res = runRuntimeAction(entry, hydrateCoreArgs(prog.areaName, step.coreArgs), st, area, program);
        if (res.status !== 'ok') throw new Error(`Core action ${step.actionName} failed: ${JSON.stringify(res)}`);
        st = res.nextState;
        coreStoreResults.push(normalizeCoreValue(res.value, step.resultKind));
      }
    }

    // Emit TS app + zod + store
    tsFiles[`${prog.areaName}.ts`] = generateTsAppCode(area, program, prog.codec, 'snake', {
      runtime: 'inline',
      runtime_roots: [],
      areas: {},
      imports: {},
    });
    tsFiles[`${prog.areaName}.zod.ts`] = generateTsZodCode({ area, program, options: { codec: prog.codec } });
    if (storeSteps.length > 0) {
      for (const f of generateTsStoreProgram(program, { codec: prog.codec, exports: 'auto' })) {
        tsFiles[`store_${prog.areaName}/${f.path}`] = f.content;
      }
    }

    // Emit Python app + pydantic + store
    pyFiles[`${prog.areaName}_app.py`] = generatePythonAppCode({ area, program, options: { codec: prog.codec } });
    pyFiles[`${prog.areaName}_pyd.py`] = generatePythonPydanticCode({ area, program, options: { codec: prog.codec } });
    if (storeSteps.length > 0) {
      for (const f of generatePythonStoreFiles(program, { codec: prog.codec, exports: 'auto' })) {
        pyFiles[`store_${prog.areaName}/${f.path}`] = f.content;
      }
    }

    runs.push({ prog, program, ruleProbes, wireProbes, storeSteps, coreRuleResults, coreStoreResults });
  }

  // Build single batched TS driver across all programs
  const tsImports: string[] = [];
  const tsBody: string[] = [
    `function fmtDec(d: { mantissa: bigint; scale: number }): string {`,
    `  const neg = d.mantissa < 0n; const abs = neg ? -d.mantissa : d.mantissa;`,
    `  const s = abs.toString(10).padStart(d.scale + 1, '0');`,
    `  return (neg ? '-' : '') + s.slice(0, s.length - d.scale) + (d.scale > 0 ? '.' + s.slice(s.length - d.scale) : '');`,
    `}`,
    `const out: Record<string, { rules: Record<string, unknown>; appWire: Record<string, boolean[]>; zodWire: Record<string, boolean[]>; store: unknown[] }> = {};`,
    `async function main() {`,
  ];
  for (const r of runs) {
    const a = r.prog.areaName;
    const pascal = pascalAreaName(a);
    tsImports.push(`import * as app_${a} from './${a}.ts';`);
    tsImports.push(`import * as zod_${a} from './${a}.zod.ts';`);
    if (r.storeSteps.length > 0) {
      tsImports.push(`import { InMemory${pascal}StorePort } from './store_${a}/${a}.inmemory.canon.ts';`);
      tsImports.push(`import * as cmd_${a} from './store_${a}/${a}.commands.canon.ts';`);
    }
    tsBody.push(`  {`);
    tsBody.push(`    const rules: Record<string, unknown> = {};`);
    for (const rp of r.ruleProbes) {
      const expr = `app_${a}.${rp.tsCallExpr}`;
      const norm =
        rp.resultKind === 'int'
          ? `String(${expr})`
          : rp.resultKind === 'decimal'
            ? `typeof (${expr}) === 'string' ? (${expr}) : fmtDec(${expr} as unknown as { mantissa: bigint; scale: number })`
            : expr;
      tsBody.push(`    rules[${JSON.stringify(rp.ruleName)}] = ${norm};`);
    }
    tsBody.push(`    const appWire: Record<string, boolean[]> = {};`);
    tsBody.push(`    const zodWire: Record<string, boolean[]> = {};`);
    for (const wp of r.wireProbes) {
      const allPayloads = [...wp.validPayloads, ...wp.invalidPayloads];
      tsBody.push(
        `    appWire[${JSON.stringify(wp.typeName)}] = ${JSON.stringify(allPayloads)}.map(p => (app_${a} as unknown as Record<string, (v: unknown) => { ok: boolean }>)[${JSON.stringify(`decode${wp.typeName}`)}]!(p).ok);`,
      );
      tsBody.push(
        `    zodWire[${JSON.stringify(wp.typeName)}] = ${JSON.stringify(allPayloads)}.map(p => (zod_${a} as unknown as Record<string, { safeParse: (v: unknown) => { success: boolean } }>)[${JSON.stringify(`${wp.typeName}WireSchema`)}]!.safeParse(p).success);`,
      );
    }
    tsBody.push(`    const store: unknown[] = [];`);
    if (r.storeSteps.length > 0) {
      tsBody.push(`    const port = new InMemory${pascal}StorePort();`);
      for (const st of r.storeSteps) {
        const callArgs = st.tsArgsExpr.length > 0 ? `port, ${st.tsArgsExpr}` : `port`;
        const call = `await cmd_${a}.${camelActionName(st.actionName)}(${callArgs})`;
        const norm = st.resultKind === 'int' ? `String(${call})` : st.resultKind === 'unit' ? `(${call}, null)` : call;
        tsBody.push(`    store.push(${norm});`);
      }
    }
    tsBody.push(`    out[${JSON.stringify(a)}] = { rules, appWire, zodWire, store };`);
    tsBody.push(`  }`);
  }
  tsBody.push(`  console.log(JSON.stringify(out));`, `}`, `await main();`);

  const tsRun = runTsGeneratedModule(tsFiles, `${tsImports.join('\n')}\n${tsBody.join('\n')}\n`, { linkZod: true });
  expect(tsRun.tscOk, `TS tsc failed:\n${tsRun.tscOutput}`).toBe(true);
  expect(tsRun.runStatus, `TS run failed:\n${tsRun.stderr}`).toBe(0);
  const tsOut = tsRun.parsed as Record<
    string,
    { rules: Record<string, unknown>; appWire: Record<string, boolean[]>; zodWire: Record<string, boolean[]>; store: unknown[] }
  >;

  // Build single batched Python driver across all programs
  const pyLines: string[] = [
    `import asyncio, importlib, json, sys`,
    `from decimal import Decimal`,
    `from pydantic import TypeAdapter, ValidationError`,
    `def pyd_ok(mod, tname, payload):`,
    `    try:`,
    `        TypeAdapter(getattr(mod, tname)).validate_python(payload)`,
    `        return True`,
    `    except ValidationError:`,
    `        return False`,
    `async def main():`,
    `    out = {}`,
  ];
  for (const r of runs) {
    const a = r.prog.areaName;
    const pascal = pascalAreaName(a);
    pyLines.push(`    m = importlib.import_module(${JSON.stringify(`${a}_app`)})`);
    pyLines.push(`    p = importlib.import_module(${JSON.stringify(`${a}_pyd`)})`);
    pyLines.push(`    rules = {}`);
    for (const rp of r.ruleProbes) {
      const norm =
        rp.resultKind === 'int'
          ? `str(${rp.pyCallExpr})`
          : rp.resultKind === 'decimal'
            ? `str(${rp.pyCallExpr})`
            : rp.resultKind === 'string_list'
              ? `list(${rp.pyCallExpr})`
              : rp.pyCallExpr;
      pyLines.push(`    rules[${JSON.stringify(rp.ruleName)}] = ${norm}`);
    }
    pyLines.push(`    app_wire = {}`);
    pyLines.push(`    pyd_wire = {}`);
    for (const wp of r.wireProbes) {
      const allPayloads = [...wp.validPayloads, ...wp.invalidPayloads];
      const decFn = pySnakeName(wp.typeName);
      pyLines.push(
        `    _ps = json.loads(${JSON.stringify(JSON.stringify(allPayloads))})`,
        `    app_wire[${JSON.stringify(wp.typeName)}] = [getattr(m, ${JSON.stringify(decFn)})(x).ok for x in _ps]`,
        `    pyd_wire[${JSON.stringify(wp.typeName)}] = [pyd_ok(p, ${JSON.stringify(wp.typeName)}, x) for x in _ps]`,
      );
    }
    pyLines.push(`    store = []`);
    if (r.storeSteps.length > 0) {
      pyLines.push(`    sys.path.insert(0, ${JSON.stringify(`store_${a}`)})`);
      pyLines.push(`    inm = importlib.import_module(${JSON.stringify(`${a}_inmemory_canon`)})`);
      pyLines.push(`    cmd = importlib.import_module(${JSON.stringify(`${a}_commands_canon`)})`);
      pyLines.push(`    port = getattr(inm, ${JSON.stringify(`InMemory${pascal}StorePort`)})()`);
      for (const st of r.storeSteps) {
        const callArgs = st.pyArgsExpr.length > 0 ? `port, ${st.pyArgsExpr}` : `port`;
        const call = `await getattr(cmd, ${JSON.stringify(st.actionName)})(${callArgs})`;
        const norm = st.resultKind === 'int' ? `str(${call})` : call;
        pyLines.push(`    store.append(${norm})`);
      }
      pyLines.push(`    sys.path.pop(0)`);
    }
    pyLines.push(`    out[${JSON.stringify(a)}] = {"rules": rules, "appWire": app_wire, "pydWire": pyd_wire, "store": store}`);
  }
  pyLines.push(`    print(json.dumps(out))`, `asyncio.run(main())`);

  const pyRun = runPyGeneratedModule(pyFiles, `${pyLines.join('\n')}\n`, { requireModules: ['pydantic'] });
  expect(pyRun.compileOk, `Py compile failed:\n${pyRun.compileOutput}`).toBe(true);
  expect(pyRun.runStatus, `Py run failed:\n${pyRun.stderr}`).toBe(0);
  const pyOut = pyRun.parsed as Record<
    string,
    { rules: Record<string, unknown>; appWire: Record<string, boolean[]>; pydWire: Record<string, boolean[]>; store: unknown[] }
  >;

  // Run batched Rust (app + serde) wire probes across all programs with wire probes
  const rustWireItems: RustWireProbeBatchItem[] = runs
    .filter(r => r.wireProbes.length > 0)
    .map(r => ({
      areaName: r.prog.areaName,
      program: r.program,
      codec: r.prog.codec,
      probes: r.wireProbes.map(wp => ({
        typeName: wp.typeName,
        rawJsonPayloads: [...wp.validPayloads, ...wp.invalidPayloads].map(p => JSON.stringify(p)),
      })),
    }));
  const rsOut = rustWireItems.length > 0 ? await runRustWireProbeBatch(rustWireItems, 60_000) : {};

  // Cross-target differential assertions: Core == TS == Python == Rust (app + serde)
  for (const r of runs) {
    const a = r.prog.areaName;
    const tsRes = tsOut[a]!;
    const pyRes = pyOut[a]!;
    const rsRes = rsOut[a];

    // 1. Pure rules: Core == TS app == Python app
    expect(tsRes.rules, `${a}: TS rules vs Core`).toEqual(r.coreRuleResults);
    expect(pyRes.rules, `${a}: Python rules vs Core`).toEqual(r.coreRuleResults);

    // 2. Wire decoders: expected validity == TS app == TS zod == Python app == Python pydantic == Rust app == Rust serde
    for (const wp of r.wireProbes) {
      const expectedFlags = [...wp.validPayloads.map(() => true), ...wp.invalidPayloads.map(() => false)];
      expect(tsRes.appWire[wp.typeName], `${a}.${wp.typeName}: TS app`).toEqual(expectedFlags);
      expect(tsRes.zodWire[wp.typeName], `${a}.${wp.typeName}: TS zod`).toEqual(expectedFlags);
      expect(pyRes.appWire[wp.typeName], `${a}.${wp.typeName}: Py app`).toEqual(expectedFlags);
      expect(pyRes.pydWire[wp.typeName], `${a}.${wp.typeName}: Py pydantic`).toEqual(expectedFlags);
      expect(rsRes?.appWire[wp.typeName], `${a}.${wp.typeName}: Rust app`).toEqual(expectedFlags);
      expect(rsRes?.serdeWire[wp.typeName], `${a}.${wp.typeName}: Rust serde`).toEqual(expectedFlags);
    }

    // 3. Stateful StorePort actions: Core == TS StorePort == Python StorePort
    expect(tsRes.store, `${a}: TS store vs Core`).toEqual([...r.coreStoreResults]);
    expect(pyRes.store, `${a}: Python store vs Core`).toEqual([...r.coreStoreResults]);
  }
}

describe('Track T6 / Wave 5 — Compositional Differential Fuzzing, Invalid Neighbors & Multi-Level Shrinker', () => {
  test('24 seeded compositional programs pass Core, WirePlan, TransactionPlan, TS (app/zod/store), and Python (app/pydantic/store)', () => {
    const fullIso = generateProgram(42, {
      features: ALL_GENERATED_FEATURES,
      maxBlocks: ALL_GENERATED_FEATURES.length,
      temporal: 'iso_string',
    });
    const fullTemp = generateProgram(43, {
      features: ALL_GENERATED_FEATURES,
      maxBlocks: ALL_GENERATED_FEATURES.length,
      temporal: 'temporal_api',
    });
    const batch = [fullIso, fullTemp, ...generateProgramBatch(22, 100, { maxBlocks: 7 })];
    expect(batch.length).toBe(24);

    const failures: string[] = [];
    for (const prog of batch) {
      const res = checkProgramPipeline(prog);
      if (!res.ok) {
        const shrunk = shrinkGeneratedProgram(prog, p => !checkProgramPipeline(p).ok, 32);
        const artPath = writeFuzzFailureArtifact({ seed: prog.seed, label: `batch-seed-${prog.seed}`, error: res.reason, shrunk });
        failures.push(`seed=${prog.seed}: ${res.reason} (artifact=${artPath})`);
      }
    }
    expect(failures).toEqual([]);
  });

  test('live differential execution agrees across Core, TS (app+zod+store), Python (app+pydantic+store), and Rust (app+serde) across seeded programs', async () => {
    const progs: GeneratedProgram[] = [
      generateProgram(2026, {
        features: ALL_GENERATED_FEATURES,
        maxBlocks: ALL_GENERATED_FEATURES.length,
        areaName: 'diff_full_iso',
        temporal: 'iso_string',
      }),
      generateProgram(2027, {
        features: ['record_rest_where', 'tagged_union', 'untagged_union', 'numeric_enum', 'temporal', 'interval'],
        maxBlocks: 6,
        areaName: 'diff_temporal_api',
        temporal: 'temporal_api',
      }),
      generateProgram(3001, { maxBlocks: 6, areaName: 'diff_seed_3001', temporal: 'iso_string' }),
      generateProgram(3032, { maxBlocks: 6, areaName: 'diff_seed_3032', temporal: 'iso_string' }),
      generateProgram(3063, { maxBlocks: 6, areaName: 'diff_seed_3063', temporal: 'temporal_api' }),
    ];
    await runDifferentialBatch(progs);
  }, 60_000);

  test('all 7 invalid-neighbor cases are rejected statically (exact error code) or dynamically by TS, Python & Rust decoders', async () => {
    const neighbors = generateInvalidNeighbors(77);
    expect(neighbors.length).toBe(7);

    for (const n of neighbors) {
      const checked = checkInlineSpec(n.source, `${n.areaName}.canon`);
      if (n.expectedStaticError !== undefined) {
        const codes = new Set<string>(checked.diagnostics.map(d => d.code));
        if (checked.program !== null) {
          const area = checked.program.areas.get(n.areaName);
          if (area !== undefined) {
            const wp = resolveWirePlan(area, checked.program, n.codec);
            for (const d of wp.diagnostics ?? []) codes.add(d.code);
          }
        }
        expect(codes.has(n.expectedStaticError), `${n.kind}: expected ${n.expectedStaticError}, got ${[...codes].join(',')}`).toBe(true);
        continue;
      }

      expect(checked.errors, n.kind).toEqual([]);
      const area = checked.program!.areas.get(n.areaName)!;
      const rc = n.runtimeDecoderCase!;

      const tsSrc = generateTsAppCode(area, checked.program!, n.codec, 'snake', {
        runtime: 'inline',
        runtime_roots: [],
        areas: {},
        imports: {},
      });
      const tsRun = runTsGeneratedModule(
        { [`${n.areaName}.ts`]: tsSrc },
        `import { decode${rc.typeName} } from './${n.areaName}.ts';
const res = ${JSON.stringify(rc.invalidPayloads)}.map(p => decode${rc.typeName}(p).ok);
console.log(JSON.stringify({ allRejected: res.every(ok => ok === false), res }));`,
      );
      expect(tsRun.tscOk, `${n.kind} ts tsc: ${tsRun.tscOutput}`).toBe(true);
      expect(tsRun.runStatus, `${n.kind} ts run: ${tsRun.stderr}`).toBe(0);
      expect((tsRun.parsed as { allRejected: boolean }).allRejected, `${n.kind} TS: ${JSON.stringify(tsRun.parsed)}`).toBe(true);

      const pySrc = generatePythonAppCode({ area, program: checked.program!, options: { codec: n.codec } });
      const pyRun = runPyGeneratedModule(
        { [`${n.areaName}.py`]: pySrc },
        `import json, ${n.areaName} as m
dec = getattr(m, ${JSON.stringify(pySnakeName(rc.typeName))})
res = [dec(p).ok for p in json.loads(${JSON.stringify(JSON.stringify(rc.invalidPayloads))})]
print(json.dumps({"allRejected": all(not ok for ok in res), "res": res}))`,
      );
      expect(pyRun.compileOk, `${n.kind} py compile: ${pyRun.compileOutput}`).toBe(true);
      expect(pyRun.runStatus, `${n.kind} py run: ${pyRun.stderr}`).toBe(0);
      expect((pyRun.parsed as { allRejected: boolean }).allRejected, `${n.kind} Py: ${JSON.stringify(pyRun.parsed)}`).toBe(true);
    }

    // Leading-zero & negative-zero decimal map keys rejected by TS zod
    const decSpec = `canon 1.0\narea dec_lzero\npub type DecMap = Map<Decimal(6, 2), Int>\n`;
    const decChk = checkInlineSpec(decSpec, 'dec_lzero.canon');
    expect(decChk.errors).toEqual([]);
    const decArea = decChk.program!.areas.get('dec_lzero')!;
    const decCodec = { decimal: 'string' as const };
    const dupCases = [
      [
        ['1.00', 1],
        ['01.00', 2],
      ],
      [
        ['-00.00', 1],
        ['0.00', 2],
      ],
      [
        ['-01.50', 1],
        ['-1.50', 2],
      ],
    ];
    const tsZodSrc = generateTsZodCode({ area: decArea, program: decChk.program!, options: { codec: decCodec } });
    const zodRun = runTsGeneratedModule(
      { 'dec_lzero.zod.ts': tsZodSrc },
      `import { DecMapWireSchema } from './dec_lzero.zod.ts';
const res = ${JSON.stringify(dupCases)}.map(p => DecMapWireSchema.safeParse(p).success);
console.log(JSON.stringify({ allRejected: res.every(ok => ok === false), res }));`,
      { linkZod: true },
    );
    expect(zodRun.tscOk, `zod tsc: ${zodRun.tscOutput}`).toBe(true);
    expect(zodRun.runStatus, `zod run: ${zodRun.stderr}`).toBe(0);
    expect((zodRun.parsed as { allRejected: boolean }).allRejected, `zod: ${JSON.stringify(zodRun.parsed)}`).toBe(true);

    // Rust app + serde also reject all leading-zero & negative-zero decimal map keys
    const rsDupOut = await runRustWireProbeBatch([
      {
        areaName: 'dec_lzero',
        program: decChk.program!,
        codec: decCodec,
        probes: [{ typeName: 'DecMap', rawJsonPayloads: dupCases.map(p => JSON.stringify(p)) }],
      },
    ]);
    expect(rsDupOut['dec_lzero']?.appWire['DecMap'], 'Rust app dec_lzero').toEqual([false, false, false]);
    expect(rsDupOut['dec_lzero']?.serdeWire['DecMap'], 'Rust serde dec_lzero').toEqual([false, false, false]);

    // Python Pydantic v2 also rejects all leading-zero & negative-zero decimal map keys
    const pyPydDecSrc = generatePythonPydanticCode({ area: decArea, program: decChk.program!, options: { codec: decCodec } });
    const pyDupRun = runPyGeneratedModule(
      { 'dec_lzero_pyd.py': pyPydDecSrc },
      `import json\nfrom pydantic import TypeAdapter, ValidationError\nimport dec_lzero_pyd as p\ncases = json.loads(${JSON.stringify(JSON.stringify(dupCases))})\nres = []\nfor c in cases:\n    try:\n        TypeAdapter(p.DecMap).validate_json(json.dumps(c))\n        res.append(True)\n    except ValidationError:\n        res.append(False)\nprint(json.dumps({"res": res}))`,
      { requireModules: ['pydantic'] },
    );
    expect(pyDupRun.compileOk, `pyd dec compile: ${pyDupRun.compileOutput}`).toBe(true);
    expect(pyDupRun.runStatus, `pyd dec run: ${pyDupRun.stderr}`).toBe(0);
    expect((pyDupRun.parsed as { res: boolean[] }).res, 'Py pydantic dec_lzero').toEqual([false, false, false]);
  }, 60_000);

  test('multi-level delta-debugging shrinker reduces blocks, decls, record fields, union variants, and action statements', () => {
    const prog = generateProgram(999, { features: ALL_GENERATED_FEATURES, maxBlocks: ALL_GENERATED_FEATURES.length });
    expect(prog.blocks.length).toBe(ALL_GENERATED_FEATURES.length);

    // 1. Reduce blocks + record fields on synthetic record_rest_where mismatch oracle
    const recOrig = prog.blocks.find(b => b.kind === 'record_rest_where')!;
    const recOrigFields = recOrig.decls[0]!.kind === 'record' ? recOrig.decls[0]!.fields.length : 0;
    const shrunkRec = shrinkGeneratedProgram(prog, p => renderGeneratedProgram(p).includes('where self.low <= self.high'), 96);
    expect(shrunkRec.shrunk.blocks.length).toBe(1);
    expect(shrunkRec.shrunk.blocks[0]!.decls.length).toBe(1);
    const shrunkRecDecl = shrunkRec.shrunk.blocks[0]!.decls[0]!;
    expect(shrunkRecDecl.kind).toBe('record');
    if (shrunkRecDecl.kind === 'record') {
      expect(shrunkRecDecl.fields.length).toBeLessThan(recOrigFields);
      expect(shrunkRecDecl.fields.length).toBe(2);
    }
    // Shrunk program remains valid Canon!
    expect(checkInlineSpec(shrunkRec.source, `${prog.areaName}.canon`).errors).toEqual([]);

    // 2. Reduce union variants on synthetic tagged_union mismatch oracle
    const unionOrig = prog.blocks.find(b => b.kind === 'tagged_union')!;
    const unionOrigVars = unionOrig.decls[0]!.kind === 'union' ? unionOrig.decls[0]!.variants.length : 0;
    const shrunkUnion = shrinkGeneratedProgram(prog, p => renderGeneratedProgram(p).includes('pos(Int)'), 96);
    expect(shrunkUnion.shrunk.blocks.length).toBe(1);
    const shrunkUnionDecl = shrunkUnion.shrunk.blocks[0]!.decls[0]!;
    expect(shrunkUnionDecl.kind).toBe('union');
    if (shrunkUnionDecl.kind === 'union') {
      expect(shrunkUnionDecl.variants.length).toBeLessThan(unionOrigVars);
      expect(shrunkUnionDecl.variants.length).toBe(2);
    }
    expect(checkInlineSpec(shrunkUnion.source, `${prog.areaName}.canon`).errors).toEqual([]);

    // 3. Reduce action statements on synthetic store_actions mismatch oracle
    const storeOrig = prog.blocks.find(b => b.kind === 'store_actions')!;
    const createOrig = storeOrig.decls.find(d => d.kind === 'action' && d.header.includes('create_job'))!;
    const createOrigStmts = createOrig.kind === 'action' ? createOrig.statements.length : 0;
    const shrunkStore = shrinkGeneratedProgram(prog, p => renderGeneratedProgram(p).includes('create Job'), 96);
    expect(shrunkStore.shrunk.blocks.length).toBe(1);
    const createShrunk = shrunkStore.shrunk.blocks[0]!.decls.find(d => d.kind === 'action' && d.header.includes('create_job'))!;
    expect(createShrunk.kind).toBe('action');
    if (createShrunk.kind === 'action') {
      expect(createShrunk.statements.length).toBeLessThan(createOrigStmts);
    }
    expect(checkInlineSpec(shrunkStore.source, `${prog.areaName}.canon`).errors).toEqual([]);

    // 4. Artifact writing
    const artPath = writeFuzzFailureArtifact({
      seed: 999,
      label: 'shrinker-self-test',
      error: 'synthetic record_rest_where sentinel',
      shrunk: shrunkRec,
    });
    try {
      expect(existsSync(artPath)).toBe(true);
      const parsed = JSON.parse(readFileSync(artPath, 'utf8')) as { seed: number; keptBlockIds: string[] };
      expect(parsed.seed).toBe(999);
      expect(parsed.keptBlockIds.length).toBe(shrunkRec.shrunk.blocks.length);
    } finally {
      rmSync(artPath, { force: true });
    }
  });

  test('4-way Core ≡ TS ≡ Python ≡ Rust seeded rule parity (Edition 2024)', async () => {
    const src = [
      'canon 1.0',
      'area fuzz_quad',
      'pub rule calc(a: Int, b: Int) -> Int because "Deterministic arithmetic." = (a * 3) + (b - 2)',
      'pub rule check_pos(x: Int) -> Bool because "Sign predicate." = x >= 0 and x < 100',
    ].join('\n');
    const checked = checkInlineSpec(src, 'fuzz_quad.canon');
    expect(checked.errors).toEqual([]);
    const area = checked.program!.areas.get('fuzz_quad')!;
    const irArea = getOrLowerArea(area, checked.program!);

    const pairs: ReadonlyArray<[number, number]> = [
      [0, 0],
      [7, 5],
      [-4, 10],
      [42, -9],
    ];
    const calcRule = irArea.rules.find(r => r.name === 'calc')!;
    const predRule = irArea.rules.find(r => r.name === 'check_pos')!;
    const coreCalc = pairs.map(([a, b]) => {
      const v = evalIrRule(
        calcRule,
        [
          { kind: 'int', value: BigInt(a) },
          { kind: 'int', value: BigInt(b) },
        ],
        irArea,
        area,
        checked.program!,
        0,
      );
      return v.kind === 'int' ? v.value.toString(10) : String(v);
    });
    const corePred = [-1, 0, 50, 100].map(x => {
      const v = evalIrRule(predRule, [{ kind: 'int', value: BigInt(x) }], irArea, area, checked.program!, 0);
      return v.kind === 'bool' ? v.value : false;
    });

    const tsCode = generateTsAppCode(area, checked.program!);
    const tsRun = runTsGeneratedModule(
      { 'mod.ts': tsCode },
      `import { calc, check_pos } from './mod.ts';\nconst c = ${JSON.stringify(pairs)}.map(([a, b]) => String(calc(a, b)));\nconst p = [-1, 0, 50, 100].map(x => check_pos(x));\nconsole.log(JSON.stringify({ c, p }));`,
    );
    expect(tsRun.tscOk, tsRun.tscOutput).toBe(true);
    expect(tsRun.parsed).toEqual({ c: coreCalc, p: corePred });

    const pyCode = generatePythonAppCode({ area, program: checked.program! });
    const pyRun = runPyGeneratedModule(
      { 'mod.py': pyCode },
      `import json\nfrom mod import calc, check_pos\nc = [str(calc(a, b)) for a, b in ${JSON.stringify(pairs)}]\np = [bool(check_pos(x)) for x in [-1, 0, 50, 100]]\nprint(json.dumps({"c": c, "p": p}))`,
    );
    expect(pyRun.compileOk, pyRun.compileOutput).toBe(true);
    expect(pyRun.parsed).toEqual({ c: coreCalc, p: corePred });

    const rsOut = compileRustFamily(checked.program!, { features: ['app'], defaultOutDir: 'gen', skipRuntimeShake: true });
    const rsRt = rsOut.find(f => f.path.endsWith('_runtime.canon.rs'))!.content;
    const rsApp = rsOut.find(f => f.path.endsWith('fuzz_quad.canon.rs'))!.content;
    const rsRun = await runRustGeneratedModule({
      files: [
        { path: '_runtime.rs', content: rsRt },
        { path: 'fuzz_quad.rs', content: rsApp },
      ],
      mainRs: [
        'mod _runtime;',
        'mod fuzz_quad;',
        'fn main() {',
        `  let pairs = [${pairs.map(([a, b]) => `(${a}_i64, ${b}_i64)`).join(', ')}];`,
        '  let c: Vec<String> = pairs.iter().map(|(a, b)| format!("\\"{}\\"", fuzz_quad::fn_calc(*a, *b))).collect();',
        '  let p: Vec<String> = [-1_i64, 0, 50, 100].iter().map(|x| fuzz_quad::fn_check_pos(*x).to_string()).collect();',
        '  println!("{{\\"c\\":[{}],\\"p\\":[{}]}}", c.join(","), p.join(","));',
        '}',
      ].join('\n'),
    });
    expect(rsRun.compileOk, rsRun.compileOutput).toBe(true);
    expect(rsRun.runStatus, rsRun.stderr).toBe(0);
    expect(rsRun.parsed).toEqual({ c: coreCalc, p: corePred });
  }, 30_000);
});
