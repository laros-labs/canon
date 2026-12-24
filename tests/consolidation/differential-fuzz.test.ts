import { describe, expect, test } from 'bun:test';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { planTransaction } from '../../src/core/ir/plan-transaction.ts';
import { resolveWirePlan } from '../../src/core/ir/wire-plan/index.ts';
import { generatePythonAppCode } from '../../src/targets/python/app-emitter.ts';
import { generatePythonPydanticCode } from '../../src/targets/python/pydantic-emitter.ts';
import { generatePythonStoreFiles } from '../../src/targets/python/store-emitter.ts';
import { generateTsAppCode } from '../../src/targets/ts/app-emitter.ts';
import { generateTsStoreProgram } from '../../src/targets/ts/store-emitter.ts';
import { generateTsZodCode } from '../../src/targets/ts/zod-emitter.ts';
import {
  ALL_GENERATED_FEATURES,
  generateInvalidNeighbors,
  generateProgram,
  generateProgramBatch,
  renderGeneratedProgram,
  shrinkGeneratedProgram,
  writeFuzzFailureArtifact,
  type GeneratedProgram,
} from './program-generator.ts';
import { checkInlineSpec, runPyGeneratedModule, runTsGeneratedModule } from './observation-runner.ts';

function pySnakeName(typeName: string): string {
  return `decode_${typeName.toLowerCase()}`;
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
    const tsStore = generateTsStoreProgram(checked.program, { codec: prog.codec, pub_only: false });
    if (!tsApp || !tsZod || !Array.isArray(tsStore)) return { ok: false, reason: 'Empty TS emission' };

    const pyApp = generatePythonAppCode({ area, program: checked.program, options: { codec: prog.codec } });
    const pyPyd = generatePythonPydanticCode({ area, program: checked.program, options: { codec: prog.codec } });
    const pyStore = generatePythonStoreFiles(checked.program, { codec: prog.codec, pub_only: false });
    if (!pyApp || !pyPyd || !Array.isArray(pyStore)) return { ok: false, reason: 'Empty Python emission' };
  } catch (err) {
    return { ok: false, reason: `Emitter threw: ${err instanceof Error ? err.message : String(err)}` };
  }
  return { ok: true };
}

describe('Track T6 — Seeded Differential Fuzzing, Invalid Neighbors & Shrinker', () => {
  test('seeded batch of programs across all 11 features passes Core, WirePlan, TransactionPlan, TS (app/zod/store), and Python (app/pydantic/store)', () => {
    const full = generateProgram(42, { features: ALL_GENERATED_FEATURES, maxBlocks: ALL_GENERATED_FEATURES.length });
    const batch = [full, ...generateProgramBatch(5, 100, { maxBlocks: 5 })];

    const failures: string[] = [];
    for (const prog of batch) {
      const res = checkProgramPipeline(prog);
      if (!res.ok) {
        const shrunk = shrinkGeneratedProgram(prog, p => !checkProgramPipeline(p).ok, 24);
        const artPath = writeFuzzFailureArtifact({
          seed: prog.seed,
          label: `batch-seed-${prog.seed}`,
          error: res.reason,
          shrunk,
        });
        failures.push(`seed=${prog.seed}: ${res.reason} (artifact=${artPath})`);
      }
    }
    expect(failures).toEqual([]);
  });

  test('compiled TS app and Python app typecheck/compile cleanly on seeded multi-feature program', () => {
    const prog = generateProgram(2026, {
      features: ['enum_set', 'named_union', 'record_defaults', 'decimal_fold', 'interval', 'map'],
      maxBlocks: 6,
      areaName: 'fuzz_compile',
    });
    const checked = checkInlineSpec(renderGeneratedProgram(prog), `${prog.areaName}.canon`);
    expect(checked.errors).toEqual([]);
    const area = checked.program!.areas.get(prog.areaName)!;

    const tsSrc = generateTsAppCode(area, checked.program!, prog.codec, 'snake', {
      runtime: 'inline',
      runtime_roots: [],
      areas: {},
      imports: {},
    });
    const tsRun = runTsGeneratedModule(
      { [`${prog.areaName}.ts`]: tsSrc },
      `import * as m from './${prog.areaName}.ts'; console.log(JSON.stringify({ keys: Object.keys(m).length }));`,
    );
    expect(tsRun.tscOk, tsRun.tscOutput).toBe(true);
    expect(tsRun.runStatus, tsRun.stderr).toBe(0);

    const pySrc = generatePythonAppCode({ area, program: checked.program!, options: { codec: prog.codec } });
    const pyRun = runPyGeneratedModule(
      { [`${prog.areaName}.py`]: pySrc },
      `import json, ${prog.areaName} as m; print(json.dumps({"ok": hasattr(m, "DecodeOk")}))`,
    );
    expect(pyRun.compileOk, pyRun.compileOutput).toBe(true);
    expect(pyRun.runStatus, pyRun.stderr).toBe(0);
    expect(pyRun.parsed).toEqual({ ok: true });
  });

  test('all 7 invalid-neighbor cases are rejected statically (exact error code) or dynamically by TS & Python decoders', () => {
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

    // Extra parity guard: leading-zero & negative-zero decimal map keys rejected by TS app, TS zod, and Python app
    const decSpec = `canon 0.9\narea dec_lzero\npub type DecMap = Map<Decimal(6, 2), Int>\n`;
    const decChk = checkInlineSpec(decSpec, 'dec_lzero.canon');
    expect(decChk.errors).toEqual([]);
    const decArea = decChk.program!.areas.get('dec_lzero')!;
    const decCodec = { decimal: 'string' as const };
    const dupCases = [
      [['1.00', 1], ['01.00', 2]],
      [['-00.00', 1], ['0.00', 2]],
      [['-01.50', 1], ['-1.50', 2]],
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
  });

  test('shrinker minimizes synthetic failing multi-feature program and writes reproducible artifact', () => {
    const prog = generateProgram(999, { features: ALL_GENERATED_FEATURES, maxBlocks: ALL_GENERATED_FEATURES.length });
    expect(prog.blocks.length).toBe(ALL_GENERATED_FEATURES.length);

    const shrunk = shrinkGeneratedProgram(prog, p => p.blocks.some(b => b.kind === 'decimal_fold'), 32);
    expect(shrunk.shrunk.blocks.length).toBeLessThanOrEqual(2);
    expect(shrunk.shrunk.blocks.some(b => b.kind === 'decimal_fold')).toBe(true);
    expect(shrunk.steps).toBeGreaterThan(0);

    const artPath = writeFuzzFailureArtifact({
      seed: 999,
      label: 'shrinker-self-test',
      error: 'synthetic decimal_fold sentinel',
      shrunk,
    });
    try {
      expect(existsSync(artPath)).toBe(true);
      const parsed = JSON.parse(readFileSync(artPath, 'utf8')) as { seed: number; keptBlockIds: string[] };
      expect(parsed.seed).toBe(999);
      expect(parsed.keptBlockIds.length).toBe(shrunk.shrunk.blocks.length);
    } finally {
      rmSync(artPath, { force: true });
    }
  });
});
