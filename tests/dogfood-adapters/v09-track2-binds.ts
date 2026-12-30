import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  checkProgram,
  EmitterRegistry,
  emitProgram,
  evalIrRule,
  lowerProgram,
  parse,
  stripGhostIr,
  type CanonValue,
  type EmittedFile,
} from '../../src/core/index.ts';
import { resolvePythonExecutable } from '../../src/targets/python/index.ts';
import { pythonFamilyEmitter } from '../../src/targets/python/family.ts';
import { tsFamilyEmitter } from '../../src/targets/ts/family.ts';
import type { CanonEmitter } from '../../src/core/index.ts';

const PYTHON = resolvePythonExecutable(process.cwd());
const TSC_BIN = join(process.cwd(), 'node_modules', '.bin', 'tsc');

export function checkInline(src: string, file = 'p.canon') {
  const parsed = parse(src, file, { checkFileName: false });
  if (parsed.ast === null) {
    return { program: null, diagnostics: parsed.diagnostics };
  }
  const checked = checkProgram([{ file, ast: parsed.ast }]);
  return { program: checked.program, diagnostics: [...parsed.diagnostics, ...checked.diagnostics] };
}

export function runInTempDir<T>(prefix: string, files: readonly EmittedFile[], fn: (dir: string) => T): T {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  try {
    for (const f of files) {
      const abs = join(dir, f.path);
      mkdirSync(dirname(abs), { recursive: true });
      writeFileSync(abs, f.content, 'utf8');
    }
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export function execTsDriver(dir: string, script: string, checkStrictTsc?: readonly string[]) {
  if (checkStrictTsc && checkStrictTsc.length > 0 && existsSync(TSC_BIN)) {
    writeFileSync(
      join(dir, 'tsconfig.json'),
      JSON.stringify({
        compilerOptions: {
          target: 'ES2022',
          module: 'NodeNext',
          moduleResolution: 'NodeNext',
          strict: true,
          declaration: true,
          noEmit: true,
          allowImportingTsExtensions: true,
          skipLibCheck: true,
        },
        include: [...checkStrictTsc],
      }),
      'utf8',
    );
    const tscRes = spawnSync(TSC_BIN, ['-p', join(dir, 'tsconfig.json')], { cwd: dir, encoding: 'utf8' });
    if (tscRes.status !== 0) {
      return {
        status: tscRes.status ?? 1,
        stdout: tscRes.stdout ?? '',
        stderr: `TSC_FAIL:\n${tscRes.stderr ?? ''}\n${tscRes.stdout ?? ''}`,
      };
    }
  }
  const driver = join(dir, '_driver.ts');
  writeFileSync(driver, script, 'utf8');
  const args = process.execPath.endsWith('node') ? ['--experimental-strip-types', driver] : [driver];
  const res = spawnSync(process.execPath, args, { cwd: dir, encoding: 'utf8', env: { ...process.env } });
  return { status: res.status ?? 1, stdout: res.stdout ?? '', stderr: res.stderr ?? '' };
}

export function execPyDriver(dir: string, pyFiles: readonly string[], script: string) {
  const fullPaths = pyFiles.map(p => join(dir, p));
  const comp = spawnSync(PYTHON, ['-m', 'py_compile', ...fullPaths], { cwd: dir, encoding: 'utf8' });
  if (comp.status !== 0) {
    return { status: comp.status ?? 1, stdout: comp.stdout ?? '', stderr: `PY_COMPILE_FAIL:\n${comp.stderr ?? ''}` };
  }
  const driver = join(dir, '_driver.py');
  writeFileSync(driver, script, 'utf8');
  const res = spawnSync(PYTHON, [driver], { cwd: dir, encoding: 'utf8', env: { ...process.env, PYTHONPATH: dir } });
  return { status: res.status ?? 1, stdout: res.stdout ?? '', stderr: res.stderr ?? '' };
}

function findTsRulesFile(files: readonly EmittedFile[]) {
  return files.find(f => f.path.endsWith('.rules.canon.ts') || f.path.endsWith('.rules.gen.ts')) ?? files.find(f => f.path.endsWith('.ts') && !f.path.includes('_runtime'));
}

function findPyFile(files: readonly EmittedFile[]) {
  return files.find(f => f.path.endsWith('.py'));
}

function evalCoreRule(src: string, areaName: string, ruleName: string, args: readonly CanonValue[]): CanonValue | 'THROW' {
  const res = checkInline(src, `${areaName}.canon`);
  if (!res.program) return 'THROW';
  const area = res.program.areas.get(areaName);
  if (!area) return 'THROW';
  const irArea = lowerProgram(res.program).areas.get(areaName);
  const rule = irArea?.rulesByName.get(ruleName);
  if (!irArea || !rule) return 'THROW';
  try {
    return evalIrRule(rule, args, irArea, area, res.program, 0);
  } catch {
    return 'THROW';
  }
}

const decParamCache = new Map<string, boolean>();
export function liveDecimalParamsValid(p: bigint | number, s: bigint | number): boolean {
  const key = `${p}|${s}`;
  const cached = decParamCache.get(key);
  if (cached !== undefined) return cached;
  const ok = !checkInline(`canon 1.0\narea p\ntype D = Decimal(${p}, ${s})`).diagnostics.some(d => d.code === 'E328');
  decParamCache.set(key, ok);
  return ok;
}

export function liveGhostSinkCheck(sink: string): boolean {
  let src = '';
  switch (sink) {
    case 'runtime_expr':
      src = `canon 1.0\narea g\nstate { ghost var x: Int = 0 }\naction a() -> Int because "ghost in runtime expr" { let y = state.x + 1\n return y }`;
      break;
    case 'action_guard':
      src = `canon 1.0\narea g\nstate { ghost var x: Bool = false }\naction a() -> Unit because "ghost in guard" { requires state.x }`;
      break;
    case 'action_return':
      src = `canon 1.0\narea g\nstate { ghost var x: Int = 0 }\naction a() -> Int because "ghost in return" { return state.x }`;
      break;
    case 'runtime_mutation':
      src = `canon 1.0\narea g\nstate { ghost var x: Int = 0\n var r: Int = 0 }\naction a() -> Unit because "ghost in mutation" { state.r := state.x }`;
      break;
    case 'ghost_context':
      src = `canon 1.0\narea g\nstate { ghost var x: Int = 0 }\naction a() -> Unit because "ghost in ghost block" { ghost { state.x := 1 } }`;
      break;
    default:
      return false;
  }
  return !checkInline(src, 'g.canon').diagnostics.some(d => d.code === 'E320' || d.code === 'E310');
}

const ghostErasureCache = new Map<boolean, boolean>();
export function liveGhostErasureParity(isTs: boolean): boolean {
  const cached = ghostErasureCache.get(isTs);
  if (cached !== undefined) return cached;
  const nextSeqRhs = checkInline(
    `canon 1.0\narea g\nstate { var c: Int = 0\n ghost var x: Int = 0 }\naction a() -> Unit because "next_seq in ghost rhs" { ghost { state.x := next_seq(state.c) } }`,
  ).diagnostics.some(d => d.code === 'E320');
  const nextSeqInit = checkInline(`canon 1.0\narea g\nstate { var c: Int = 0\n ghost var x: Int = next_seq(state.c) }`).diagnostics.some(
    d => d.code === 'E320',
  );
  const cascadeSrc = `canon 1.0
area gh
entity Marker { key id: String }
state {
  var r: Int = 10
  ghost var g: Int = 0
}
pub action bump(n: Int) -> Int because "cascading ghost-only lets must erase cleanly" {
  let g1 = state.g
  let g2 = g1 + n
  ghost { state.g := g2 }
  state.r := state.r + n
  return next(state.r)
}
pub rule add_one(x: Int) -> Int because "non-ghost rule preserved by stripGhostIr" = x + 1`;
  const res = checkInline(cascadeSrc, 'gh.canon');
  if (!res.program || !nextSeqRhs || !nextSeqInit) {
    ghostErasureCache.set(isTs, false);
    return false;
  }
  const fullIr = lowerProgram(res.program);
  const stripped = stripGhostIr(fullIr);
  const preserved =
    stripped.areas.get('gh')?.rulesByName.has('add_one') === true &&
    !stripped.areas.get('gh')?.stateFields.some(f => f.name === 'g') &&
    stripped.areas.get('gh')?.stateFields.some(f => f.name === 'r') === true;
  if (!preserved) {
    ghostErasureCache.set(isTs, false);
    return false;
  }
  const ok = isTs
    ? (() => {
        const out =
          emitProgram(res.program!, {
            registry: new EmitterRegistry().register(tsFamilyEmitter as unknown as CanonEmitter), targets: ['ts'], targetOptions: { ts: { features: ['store'], codegen: { exports: 'pub_only' } } },
          })[0]?.files ?? [];
        const cmdFile = out.find(f => f.path.includes('gh.commands.canon.ts'));
        const memFile = out.find(f => f.path.includes('gh.inmemory.canon.ts'));
        if (!cmdFile || !memFile) return false;
        return runInTempDir('canon-t2-gh-ts-', out, dir => {
          const r = execTsDriver(
            dir,
            `import { InMemoryGhStorePort } from './${memFile.path}';\nimport { bump } from './${cmdFile.path}';\nconst s = new InMemoryGhStorePort();\nif (await bump(s, 4n) !== 14n) process.exit(1);\n`,
            out.map(f => f.path),
          );
          return r.status === 0;
        });
      })()
    : (() => {
        const out =
          emitProgram(res.program!, {
            registry: new EmitterRegistry().register(pythonFamilyEmitter as unknown as CanonEmitter),
            targets: ['python'],
            targetOptions: { python: { features: ['store'], codegen: { exports: 'pub_only' } } },
          })[0]?.files ?? [];
        const pyPaths = out.map(f => f.path);
        if (pyPaths.length === 0) return false;
        return runInTempDir('canon-t2-gh-py-', out, dir => {
          const r = execPyDriver(
            dir,
            pyPaths,
            `import asyncio\nfrom gh_inmemory_canon import InMemoryGhStorePort\nfrom gh_commands_canon import bump\nasync def main():\n  s = InMemoryGhStorePort()\n  assert await bump(s, 4) == 14\nasyncio.run(main())\n`,
          );
          return r.status === 0;
        });
      })();
  ghostErasureCache.set(isTs, ok);
  return ok;
}

export function liveDecimalAddOk(p1: number, s1: number, p2: number, s2: number): boolean {
  const src = `canon 1.0\narea d\nrule f(a: Decimal(${p1}, ${s1}), b: Decimal(${p2}, ${s2})) -> Bool because "decimal add precision" = let x = a + b; true`;
  return !checkInline(src, 'd.canon').diagnostics.some(d => d.code === 'E329');
}

export function liveDecimalMulOk(p1: number, p2: number): boolean {
  const mulSrc = `canon 1.0\narea d\nrule f(a: Decimal(${p1}, 0), b: Decimal(${p2}, 0)) -> Bool because "decimal mul precision" = let x = a * b; true`;
  const mulOk = !checkInline(mulSrc, 'd.canon').diagnostics.some(d => d.code === 'E329');
  const divRejected = checkInline(
    `canon 1.0\narea d\nrule f(a: Decimal(10, 2), b: Decimal(10, 2)) -> Decimal(10, 2) because "decimal div forbidden" = a div b`,
  ).diagnostics.some(d => d.code === 'E330');
  return divRejected && mulOk;
}

const ROUND_MODE_INDEX: Readonly<Record<string, number>> = {
  round_half_even: 0,
  round_half_up: 1,
  round_half_down: 2,
  round_floor: 3,
  round_ceil: 4,
  round_trunc: 5,
};
let roundBatchCache: Map<string, { core: string[]; ts: string[]; py: string[] }> | null = null;
function getRoundBatch() {
  if (roundBatchCache !== null) return roundBatchCache;
  const src = `canon 1.0
area dr
pub rule round_all(x: Decimal(10, 1)) -> (Decimal(10, 0), Decimal(10, 0), Decimal(10, 0), Decimal(10, 0), Decimal(10, 0), Decimal(10, 0))
  because "all 6 rounding modes on signed halves"
  = (round_decimal(x, 0, half_even), round_decimal(x, 0, half_up), round_decimal(x, 0, half_down), round_decimal(x, 0, floor), round_decimal(x, 0, ceil), round_decimal(x, 0, trunc))`;
  const res = checkInline(src, 'dr.canon');
  if (!res.program) return null;
  const area = res.program.areas.get('dr')!;
  const irArea = lowerProgram(res.program).areas.get('dr')!;
  const rule = irArea.rulesByName.get('round_all')!;
  const steps = [-5, -4, -3, -2, -1, 0, 1, 2, 3, 4, 5];
  const coreMap = new Map<string, string[]>();
  const inputs: string[] = [];
  for (const h of steps) {
    const mantissa = BigInt(h * 5);
    const val = evalIrRule(rule, [{ kind: 'decimal', mantissa, scale: 1 }], irArea, area, res.program, 0);
    if (val.kind !== 'tuple') return null;
    coreMap.set(
      String(h),
      val.elements.map(e => (e.kind === 'decimal' ? e.mantissa.toString() : 'ERR')),
    );
    inputs.push(`${mantissa < 0n ? '-' : ''}${(Math.abs(h * 5) / 10) | 0}.${Math.abs(h * 5) % 10}`);
  }
  const tsFiles =
    emitProgram(res.program, {
      registry: new EmitterRegistry().register(tsFamilyEmitter as unknown as CanonEmitter), targets: ['ts'], targetOptions: { ts: { features: ['app'], codegen: { exports: 'pub_only', int: 'bigint', field_case: 'preserve', option: 'null' } } },
    })[0]?.files ?? [];
  const tsMod = findTsRulesFile(tsFiles);
  const pyFiles =
    emitProgram(res.program, { registry: new EmitterRegistry().register(pythonFamilyEmitter as unknown as CanonEmitter), targets: ['python'], targetOptions: { python: { features: ['app'] } } })[0]?.files ?? [];
  const pyMod = findPyFile(pyFiles);
  if (!tsMod || !pyMod) return null;
  const tsRun = runInTempDir('canon-t2-rnd-ts-', tsFiles, dir =>
    execTsDriver(
      dir,
      `import { round_all } from './${tsMod.path}';\nconsole.log(JSON.stringify(${JSON.stringify(inputs)}.map(v => round_all(v))));\n`,
    ),
  );
  const pyName = pyMod.path.replace(/\.py$/, '').replaceAll('/', '.');
  const pyRun = runInTempDir('canon-t2-rnd-py-', pyFiles, dir =>
    execPyDriver(
      dir,
      [pyMod.path],
      `import json\nfrom ${pyName} import round_all\nprint(json.dumps([[str(x) for x in round_all(v)] for v in ${JSON.stringify(inputs)}]))\n`,
    ),
  );
  if (tsRun.status !== 0 || pyRun.status !== 0) return null;
  const tsArr = JSON.parse(tsRun.stdout.trim()) as string[][];
  const pyArr = JSON.parse(pyRun.stdout.trim()) as string[][];
  const out = new Map<string, { core: string[]; ts: string[]; py: string[] }>();
  for (let i = 0; i < steps.length; i++) {
    out.set(String(steps[i]), { core: coreMap.get(String(steps[i]))!, ts: tsArr[i] ?? [], py: pyArr[i] ?? [] });
  }
  roundBatchCache = out;
  return out;
}

export function liveDecimalRoundMatches(mode: string, halfStep: number): boolean {
  const idx = ROUND_MODE_INDEX[mode];
  const row = getRoundBatch()?.get(String(halfStep));
  if (idx === undefined || !row) return false;
  return row.core[idx] !== undefined && row.ts[idx] === row.core[idx] && row.py[idx] === row.core[idx];
}

let sumOverflowCache: boolean | null = null;
export function liveDecimalSumFinalOverflowOk(): boolean {
  if (sumOverflowCache !== null) return sumOverflowCache;
  const max38 = '99999999999999999999999999999999999999';
  const src = `canon 1.0\narea ds\npub rule total(xs: List<Decimal(38, 0)>) -> Decimal(38, 0) because "sum overflow checked only on final total (C3)" = sum(xs)`;
  const res = checkInline(src, 'ds.canon');
  if (!res.program) return (sumOverflowCache = false);
  const coreVal = evalCoreRule(src, 'ds', 'total', [
    {
      kind: 'list',
      elements: [
        { kind: 'decimal', mantissa: BigInt(max38), scale: 0 },
        { kind: 'decimal', mantissa: 1n, scale: 0 },
        { kind: 'decimal', mantissa: -1n, scale: 0 },
      ],
    },
  ]);
  const coreOk = coreVal !== 'THROW' && coreVal.kind === 'decimal' && coreVal.mantissa.toString() === max38;
  const tsFiles =
    emitProgram(res.program, {
      registry: new EmitterRegistry().register(tsFamilyEmitter as unknown as CanonEmitter), targets: ['ts'], targetOptions: { ts: { features: ['app'], codegen: { exports: 'pub_only', int: 'bigint', field_case: 'preserve', option: 'null' } } },
    })[0]?.files ?? [];
  const tsMod = findTsRulesFile(tsFiles);
  const tsOk = tsMod
    ? runInTempDir(
        'canon-t2-sum-ts-',
        tsFiles,
        dir =>
          execTsDriver(
            dir,
            `import { total } from './${tsMod.path}';\nif (total(['${max38}', '1', '-1']) !== '${max38}') process.exit(1);\n`,
          ).status === 0,
      )
    : false;
  const pyFiles =
    emitProgram(res.program, { registry: new EmitterRegistry().register(pythonFamilyEmitter as unknown as CanonEmitter), targets: ['python'], targetOptions: { python: { features: ['app'] } } })[0]?.files ?? [];
  const pyMod = findPyFile(pyFiles);
  const pyOk = pyMod
    ? runInTempDir(
        'canon-t2-sum-py-',
        pyFiles,
        dir =>
          execPyDriver(
            dir,
            [pyMod.path],
            `from ${pyMod.path.replace(/\.py$/, '').replaceAll('/', '.')} import total\nassert total(['${max38}', '1', '-1']) == '${max38}'\n`,
          ).status === 0,
      )
    : false;
  return (sumOverflowCache = coreOk && tsOk && pyOk);
}

const INTERVAL_SRC = `canon 1.0
area iv
pub rule iv_check(a_lo: Int, a_hi: Int, b_lo: Int, b_hi: Int) -> Bool
  because "Allen interval algebraic laws"
  = let a = interval_of(a_lo, a_hi);
    let b = interval_of(b_lo, b_hi);
    let ea = interval_is_empty(a);
    let eb = interval_is_empty(b);
    let ov_ab = interval_overlaps(a, b);
    let ov_ba = interval_overlaps(b, a);
    let inter = interval_intersect(a, b);
    let inter_ok = match inter { | none => not ov_ab | some(_) => ov_ab };
    ((ea or eb) implies not ov_ab) and (ov_ab == ov_ba) and ((not eb and interval_contains(a, b)) implies ov_ab) and inter_ok and interval_span(a) >= 0`;

let intervalBatchCache: Set<string> | null = null;
function getIntervalBatch(): Set<string> {
  if (intervalBatchCache !== null) return intervalBatchCache;
  const okKeys = new Set<string>();
  const res = checkInline(INTERVAL_SRC, 'iv.canon');
  if (!res.program) return (intervalBatchCache = okKeys);
  const area = res.program.areas.get('iv')!;
  const irArea = lowerProgram(res.program).areas.get('iv')!;
  const rule = irArea.rulesByName.get('iv_check')!;
  const pairs: number[][] = [];
  for (let aLo = -3; aLo <= 3; aLo++)
    for (let aHi = aLo; aHi <= 3; aHi++) {
      for (let bLo = -3; bLo <= 3; bLo++) for (let bHi = bLo; bHi <= 3; bHi++) pairs.push([aLo, aHi, bLo, bHi]);
    }
  const tsFiles =
    emitProgram(res.program, {
      registry: new EmitterRegistry().register(tsFamilyEmitter as unknown as CanonEmitter), targets: ['ts'], targetOptions: { ts: { features: ['app'], codegen: { exports: 'pub_only', int: 'bigint', field_case: 'preserve', option: 'null' } } },
    })[0]?.files ?? [];
  const tsMod = findTsRulesFile(tsFiles);
  const pyFiles =
    emitProgram(res.program, { registry: new EmitterRegistry().register(pythonFamilyEmitter as unknown as CanonEmitter), targets: ['python'], targetOptions: { python: { features: ['app'] } } })[0]?.files ?? [];
  const pyMod = findPyFile(pyFiles);
  const tsArr: boolean[] = tsMod
    ? (() => {
        const r = runInTempDir('canon-t2-iv-ts-', tsFiles, dir =>
          execTsDriver(
            dir,
            `import { iv_check } from './${tsMod.path}';\nconsole.log(JSON.stringify(${JSON.stringify(pairs)}.map(([a,b,c,d]) => iv_check(BigInt(a),BigInt(b),BigInt(c),BigInt(d)))));\n`,
          ),
        );
        return r.status === 0 ? (JSON.parse(r.stdout.trim()) as boolean[]) : [];
      })()
    : [];
  const pyArr: boolean[] = pyMod
    ? (() => {
        const r = runInTempDir('canon-t2-iv-py-', pyFiles, dir =>
          execPyDriver(
            dir,
            [pyMod.path],
            `import json\nfrom ${pyMod.path.replace(/\.py$/, '').replaceAll('/', '.')} import iv_check\nprint(json.dumps([bool(iv_check(*p)) for p in ${JSON.stringify(pairs)}]))\n`,
          ),
        );
        return r.status === 0 ? (JSON.parse(r.stdout.trim()) as boolean[]) : [];
      })()
    : [];
  for (let i = 0; i < pairs.length; i++) {
    const [aLo, aHi, bLo, bHi] = pairs[i]!;
    let coreOk = false;
    try {
      const v = evalIrRule(
        rule,
        [aLo!, aHi!, bLo!, bHi!].map(n => ({ kind: 'int' as const, value: BigInt(n) })),
        irArea,
        area,
        res.program,
        0,
      );
      coreOk = v.kind === 'bool' && v.value === true;
    } catch {
      coreOk = false;
    }
    if (coreOk && tsArr[i] === true && pyArr[i] === true) okKeys.add(`${aLo},${aHi},${bLo},${bHi}`);
  }
  return (intervalBatchCache = okKeys);
}

export function liveIntervalLawsOk(aLo: number, aHi: number, bLo: number, bHi: number): boolean {
  if (aLo > aHi || bLo > bHi) return false;
  return getIntervalBatch().has(`${aLo},${aHi},${bLo},${bHi}`);
}

const combCache = new Map<string, boolean>();
export function liveCombinatorCheck(c: string): boolean {
  const cached = combCache.get(c);
  if (cached !== undefined) return cached;
  let ok = false;
  switch (c) {
    case 'nested_option_find_min_max': {
      const src = `canon 1.0\narea cb\npub rule f(xs: List<Option<Int>>) -> (Option<Option<Int>>, Option<Option<Int>>, Option<Option<Int>>) because "preserve nested Option" = (list_find(xs, fn(x) => match x { | none => true | some(_) => false }), list_min_by(xs, fn(x) => match x { | none => 0 | some(let v) => v }), list_max_by(xs, fn(x) => match x { | none => 0 | some(let v) => v }))`;
      const core = evalCoreRule(src, 'cb', 'f', [
        {
          kind: 'list',
          elements: [
            { kind: 'option', value: null },
            { kind: 'option', value: { kind: 'int', value: 1n } },
          ],
        },
      ]);
      ok =
        core !== 'THROW' &&
        core.kind === 'tuple' &&
        core.elements.every(e => e.kind === 'option' && e.value !== null && e.value.kind === 'option');
      break;
    }
    case 'eager_sort_by_singleton_div_zero': {
      const src = `canon 1.0\narea cb\npub rule f() -> List<Int> because "eager single-pass sort_by" = list_sort_by([1], fn(x) => 1 div 0)`;
      const res = checkInline(src, 'cb.canon');
      const coreThrew = evalCoreRule(src, 'cb', 'f', []) === 'THROW';
      const tsThrew = res.program
        ? (() => {
            const files =
              emitProgram(res.program, {
                registry: new EmitterRegistry().register(tsFamilyEmitter as unknown as CanonEmitter), targets: ['ts'], targetOptions: { ts: { features: ['app'], codegen: { exports: 'pub_only', int: 'bigint', field_case: 'preserve', option: 'null' } } },
              })[0]?.files ?? [];
            const mod = findTsRulesFile(files);
            return mod
              ? runInTempDir(
                  'canon-t2-sort-ts-',
                  files,
                  dir =>
                    execTsDriver(
                      dir,
                      `import { f } from './${mod.path}';\nlet t = false; try { f(); } catch { t = true; }\nif (!t) process.exit(1);\n`,
                    ).status === 0,
                )
              : false;
          })()
        : false;
      const pyThrew = res.program
        ? (() => {
            const files =
              emitProgram(res.program, { registry: new EmitterRegistry().register(pythonFamilyEmitter as unknown as CanonEmitter), targets: ['python'], targetOptions: { python: { features: ['app'] } } })[0]?.files ??
              [];
            const mod = findPyFile(files);
            return mod
              ? runInTempDir(
                  'canon-t2-sort-py-',
                  files,
                  dir =>
                    execPyDriver(
                      dir,
                      [mod.path],
                      `from ${mod.path.replace(/\.py$/, '').replaceAll('/', '.')} import f\ntry:\n  f()\n  raise SystemExit(1)\nexcept ZeroDivisionError:\n  pass\n`,
                    ).status === 0,
                )
              : false;
          })()
        : false;
      ok = coreThrew && tsThrew && pyThrew;
      break;
    }
    case 'fold_widens_subset_to_enum': {
      const src = `canon 1.0\narea cb\npub enum Role = owner | staff | guest\n  subset Admin = owner | staff\npub rule f(init: Admin, xs: List<Role>) -> Role because "fold widens accumulator (#15)" = list_fold(xs, init, fn(acc, x) => x)`;
      const res = checkInline(src, 'cb.canon');
      if (!res.program) break;
      const core = evalCoreRule(src, 'cb', 'f', [
        { kind: 'enum', area: 'cb', name: 'Role', member: 'owner', ordinal: 0 },
        { kind: 'list', elements: [{ kind: 'enum', area: 'cb', name: 'Role', member: 'guest', ordinal: 2 }] },
      ]);
      const tsFiles =
        emitProgram(res.program, {
          registry: new EmitterRegistry().register(tsFamilyEmitter as unknown as CanonEmitter), targets: ['ts'], targetOptions: { ts: { features: ['app'], codegen: { exports: 'pub_only', int: 'bigint', field_case: 'preserve', option: 'null' } } },
        })[0]?.files ?? [];
      const tsMod = findTsRulesFile(tsFiles);
      const tsOk = tsMod
        ? runInTempDir(
            'canon-t2-fold-ts-',
            tsFiles,
            dir =>
              execTsDriver(
                dir,
                `import { f } from './${tsMod.path}';\nif (f('owner', ['guest']) !== 'guest') process.exit(1);\n`,
                tsFiles.map(x => x.path),
              ).status === 0,
          )
        : false;
      const pyFiles =
        emitProgram(res.program, { registry: new EmitterRegistry().register(pythonFamilyEmitter as unknown as CanonEmitter), targets: ['python'], targetOptions: { python: { features: ['app'] } } })[0]?.files ?? [];
      const pyMod = findPyFile(pyFiles);
      const pyOk = pyMod
        ? runInTempDir(
            'canon-t2-fold-py-',
            pyFiles,
            dir =>
              execPyDriver(
                dir,
                [pyMod.path],
                `from ${pyMod.path.replace(/\.py$/, '').replaceAll('/', '.')} import f\nassert f('owner', ['guest']) == 'guest'\n`,
              ).status === 0,
          )
        : false;
      ok = core !== 'THROW' && core.kind === 'enum' && core.member === 'guest' && tsOk && pyOk;
      break;
    }
    case 'unicode_codepoint_order': {
      const src = `canon 1.0\narea cb\npub rule f(xs: List<String>) -> List<String> because "unicode code point sort order" = list_sort_by(xs, fn(s) => s)`;
      const res = checkInline(src, 'cb.canon');
      if (!res.program) break;
      const core = evalCoreRule(src, 'cb', 'f', [
        { kind: 'list', elements: ['\u00e9', 'b', 'Z', 'a'].map(v => ({ kind: 'string' as const, value: v })) },
      ]);
      ok =
        core !== 'THROW' &&
        core.kind === 'list' &&
        JSON.stringify(core.elements.map(e => (e.kind === 'string' ? e.value : ''))) === JSON.stringify(['Z', 'a', 'b', '\u00e9']);
      break;
    }
    case 'to_list_set_enum_decl_order': {
      const src = `canon 1.0\narea cb\npub enum Prio = z_first | a_second | m_third\npub rule f(xs: Set<Prio>) -> List<Prio> because "enum declaration order (#16)" = to_list(xs)`;
      const res = checkInline(src, 'cb.canon');
      if (!res.program) break;
      const core = evalCoreRule(src, 'cb', 'f', [
        {
          kind: 'set',
          elements: [
            { kind: 'enum', area: 'cb', name: 'Prio', member: 'a_second', ordinal: 1 },
            { kind: 'enum', area: 'cb', name: 'Prio', member: 'z_first', ordinal: 0 },
            { kind: 'enum', area: 'cb', name: 'Prio', member: 'm_third', ordinal: 2 },
          ],
        },
      ]);
      const coreOk =
        core !== 'THROW' &&
        core.kind === 'list' &&
        JSON.stringify(core.elements.map(e => (e.kind === 'enum' ? e.member : ''))) === JSON.stringify(['z_first', 'a_second', 'm_third']);
      const tsFiles =
        emitProgram(res.program, {
          registry: new EmitterRegistry().register(tsFamilyEmitter as unknown as CanonEmitter), targets: ['ts'], targetOptions: { ts: { features: ['app'], codegen: { exports: 'pub_only', int: 'bigint', field_case: 'preserve', option: 'null' } } },
        })[0]?.files ?? [];
      const tsMod = findTsRulesFile(tsFiles);
      const tsOk = tsMod
        ? runInTempDir(
            'canon-t2-enum-ts-',
            tsFiles,
            dir =>
              execTsDriver(
                dir,
                `import { f } from './${tsMod.path}';\nconst got = f(new Set(['a_second', 'z_first', 'm_third']));\nif (JSON.stringify(got) !== '["z_first","a_second","m_third"]') process.exit(1);\n`,
              ).status === 0,
          )
        : false;
      const pyFiles =
        emitProgram(res.program, { registry: new EmitterRegistry().register(pythonFamilyEmitter as unknown as CanonEmitter), targets: ['python'], targetOptions: { python: { features: ['app'] } } })[0]?.files ?? [];
      const pyMod = findPyFile(pyFiles);
      const pyOk = pyMod
        ? runInTempDir(
            'canon-t2-enum-py-',
            pyFiles,
            dir =>
              execPyDriver(
                dir,
                [pyMod.path],
                `from ${pyMod.path.replace(/\.py$/, '').replaceAll('/', '.')} import f\nassert list(f(frozenset(['a_second', 'z_first', 'm_third']))) == ['z_first', 'a_second', 'm_third']\n`,
              ).status === 0,
          )
        : false;
      ok = coreOk && tsOk && pyOk;
      break;
    }
    case 'min_max_of_lazy_fallback': {
      const src = `canon 1.0\narea cb\nentity M { key id: String }\npub rule f() -> (Int, Int) because "lazy min_of/max_of fallback (C2)" = (min_of([3, 1, 2], 1 div 0), max_of([1, 2], 1 div 0))\npub query q() -> (Int, Int) because "lazy min_of/max_of fallback in StorePort (C2)" { return (min_of([3, 1, 2], 1 div 0), max_of({1, 2}, 1 div 0)) }`;
      const res = checkInline(src, 'cb.canon');
      if (!res.program) break;
      const core = evalCoreRule(src, 'cb', 'f', []);
      const coreOk =
        core !== 'THROW' &&
        core.kind === 'tuple' &&
        core.elements[0]?.kind === 'int' &&
        core.elements[0].value === 1n &&
        core.elements[1]?.kind === 'int' &&
        core.elements[1].value === 2n;
      const tsFiles =
        emitProgram(res.program, {
          registry: new EmitterRegistry().register(tsFamilyEmitter as unknown as CanonEmitter), targets: ['ts'], targetOptions: { ts: { features: ['app'], codegen: { exports: 'pub_only', int: 'bigint', field_case: 'preserve', option: 'null' } } },
        })[0]?.files ?? [];
      const tsMod = findTsRulesFile(tsFiles);
      const tsOk = tsMod
        ? runInTempDir(
            'canon-t2-mm-ts-',
            tsFiles,
            dir =>
              execTsDriver(dir, `import { f } from './${tsMod.path}';\nconst [a, b] = f();\nif (a !== 1n || b !== 2n) process.exit(1);\n`)
                .status === 0,
          )
        : false;
      const pyFiles =
        emitProgram(res.program, { registry: new EmitterRegistry().register(pythonFamilyEmitter as unknown as CanonEmitter), targets: ['python'], targetOptions: { python: { features: ['app'] } } })[0]?.files ?? [];
      const pyMod = findPyFile(pyFiles);
      const pyOk = pyMod
        ? runInTempDir(
            'canon-t2-mm-py-',
            pyFiles,
            dir =>
              execPyDriver(
                dir,
                [pyMod.path],
                `from ${pyMod.path.replace(/\.py$/, '').replaceAll('/', '.')} import f\nassert tuple(f()) == (1, 2)\n`,
              ).status === 0,
          )
        : false;
      const tsStoreFiles =
        emitProgram(res.program, {
          registry: new EmitterRegistry().register(tsFamilyEmitter as unknown as CanonEmitter), targets: ['ts'], targetOptions: { ts: { features: ['store'], codegen: { exports: 'pub_only' } } },
        })[0]?.files ?? [];
      const tsStoreCmd = tsStoreFiles.find(f => f.path.includes('cb.commands.canon.ts'));
      const tsStoreMem = tsStoreFiles.find(f => f.path.includes('cb.inmemory.canon.ts'));
      const tsStoreOk =
        tsStoreCmd && tsStoreMem
          ? runInTempDir(
              'canon-t2-mms-ts-',
              tsStoreFiles,
              dir =>
                execTsDriver(
                  dir,
                  `import { InMemoryCbStorePort } from './${tsStoreMem.path}';\nimport { q } from './${tsStoreCmd.path}';\nconst [a, b] = await q(new InMemoryCbStorePort());\nif (a !== 1n || b !== 2n) process.exit(1);\n`,
                ).status === 0,
            )
          : false;
      const pyStoreFiles =
        emitProgram(res.program, {
          registry: new EmitterRegistry().register(pythonFamilyEmitter as unknown as CanonEmitter), targets: ['python'], targetOptions: { python: { features: ['store'], codegen: { exports: 'pub_only' } } },
        })[0]?.files ?? [];
      const pyStoreOk =
        pyStoreFiles.length > 0
          ? runInTempDir(
              'canon-t2-mms-py-',
              pyStoreFiles,
              dir =>
                execPyDriver(
                  dir,
                  pyStoreFiles.map(x => x.path),
                  `import asyncio\nfrom cb_inmemory_canon import InMemoryCbStorePort\nfrom cb_commands_canon import q\nasync def main(): assert tuple(await q(InMemoryCbStorePort())) == (1, 2)\nasyncio.run(main())\n`,
                ).status === 0,
            )
          : false;
      ok = coreOk && tsOk && pyOk && tsStoreOk && pyStoreOk;
      break;
    }
    default:
      ok = false;
  }
  combCache.set(c, ok);
  return ok;
}
