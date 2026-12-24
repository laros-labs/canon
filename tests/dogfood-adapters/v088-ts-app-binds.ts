import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkProgram, createDefaultEmitterRegistry, parse, parseCanonConfig } from '../../src/core/index.ts';
import { getOrLowerArea } from '../../src/core/ir/lower.ts';
import { executeCodegen, parseCodegenArgs } from '../../src/cli/cmd-codegen.ts';
import { tsFamilyEmitter, tsTargetPlugin } from '../../src/targets/ts/index.ts';
import { analyzeRowLevelAction } from '../../src/targets/ts/codegen/app-row-analysis.ts';

function memoProbe<T>(fn: (key: string) => T): (key: string) => T {
  const cache = new Map<string, T>();
  return (key: string) => {
    if (cache.has(key)) return cache.get(key)!;
    const res = fn(key);
    cache.set(key, res);
    return res;
  };
}

const hygieneProbe = memoProbe((key: string): boolean => {
  const [isGenStr, inDirStr] = key.split('|') as [string, string];
  const isGen = isGenStr === '1';
  const inDir = inDirStr === '1';
  const cfg = parseCanonConfig(`
[project]
spec_version = "0.8"
specs_dir = "specs"
[hygiene]
max_code_lines = 4
min_clone_nodes = 5
${inDir ? '[codegen.ts]\nfeatures = ["app"]\nout_dir = "src/gen"\n' : ''}
`);
  const parsed = parse('canon 0.8\narea sample\nrule id(x: Int) -> Int because "Id." = x\n', 'specs/sample.canon');
  const prog = checkProgram([{ file: 'specs/sample.canon', ast: parsed.ast! }]).program;
  const relPath = isGen
    ? inDir
      ? 'src/gen/sample.types.gen.ts'
      : 'src/sample.types.gen.ts'
    : inDir
      ? 'src/gen/custom.ts'
      : 'src/custom.ts';
  const fnBody =
    'export function f(x: number): number {\n  const a = x + 1;\n  const b = a * 2;\n  return b + 3;\n}\nexport function g(x: number): number {\n  const a = x + 1;\n  const b = a * 2;\n  return b + 3;\n}\n';
  const diags = tsTargetPlugin.analyzeHygiene!({
    program: prog,
    config: cfg,
    workspaceRoot: '/v',
    files: [{ path: relPath, content: fnBody }],
  });
  return !diags.some(d => d.code === 'W514' || d.code === 'W515');
});

export function liveTsAppHygieneExempt(isGenSuffix: boolean, inCodegenDir: boolean): boolean {
  return hygieneProbe(`${isGenSuffix ? '1' : '0'}|${inCodegenDir ? '1' : '0'}`);
}

const rowProbe = memoProbe((key: string): boolean => {
  const [sf, ts, ch, sr, hop] = key.split('|').map(s => s === '1') as [boolean, boolean, boolean, boolean, boolean];
  const spec = `canon 0.8
area row_probe
entity Node bound 2 {
  val: Int
  nxt: Option<Node>
}
state {
  counter: Int = 0
}
rule sr_flag() -> Bool because "Reads state." = state.counter >= 0
action probe_act(n: Node, alt: Int) -> Int because "Probe row eligibility."
{
  ${sf ? 'requires state.counter >= 0' : ''}
  ${ts ? 'requires exists(x in instances(Node): x.val >= 0)' : ''}
  ${sr ? 'requires sr_flag()' : ''}
  ${hop ? 'requires match n.nxt { | some(let p) => p.val >= 0 | none => true }' : ''}
  ${ch ? 'choose x in Int(1..3) where x >= 1' : ''}
  n.val := alt
  return alt
}
`;
  const parsed = parse(spec, 'specs/row_probe.canon');
  const prog = checkProgram([{ file: 'specs/row_probe.canon', ast: parsed.ast! }]).program;
  const area = prog.areas.get('row_probe')!;
  const irArea = getOrLowerArea(area, prog);
  const act = irArea.actions.find(a => a.name === 'probe_act')!;
  return analyzeRowLevelAction(act, area, prog).eligible;
});

export function liveTsAppRowEligible(
  usesStateField: boolean,
  usesTableScan: boolean,
  usesChoose: boolean,
  usesStateReader: boolean,
  hopsForeignEntity: boolean,
): boolean {
  return rowProbe([usesStateField, usesTableScan, usesChoose, usesStateReader, hopsForeignEntity].map(b => (b ? '1' : '0')).join('|'));
}

const checkExitProbe = memoProbe((key: string): bigint => {
  const [missingStr, staleStr] = key.split('|') as [string, string];
  const ws = mkdtempSync(join(tmpdir(), 'canon-tsapp-chk-'));
  try {
    mkdirSync(join(ws, 'specs'), { recursive: true });
    writeFileSync(join(ws, 'specs/leaf.canon'), 'canon 0.8\narea leaf\nrule inc(x: Int) -> Int because "Inc." = x + 1\n', 'utf8');
    const cfg = parseCanonConfig(
      '[project]\nspec_version = "0.8"\nspecs_dir = "specs"\n[codegen.ts]\nfeatures = ["app"]\nout_dir = "src/gen"\n',
    );
    const reg = createDefaultEmitterRegistry();
    reg.register(tsFamilyEmitter);
    const baseArgs = parseCodegenArgs(['--target', 'ts', '--features', 'app'], 'src/gen', 'ts', ws, ws, () => ['specs/leaf.canon'], true)!;
    executeCodegen({ ...baseArgs, specsDir: 'specs' }, reg, [], { ts: { codec: cfg.codec, features: ['app'], codegen: cfg.codegen.ts } });
    const typesPath = join(ws, 'src/gen/leaf.types.gen.ts');
    if (missingStr === '1' && existsSync(typesPath)) unlinkSync(typesPath);
    else if (staleStr === '1' && existsSync(typesPath)) writeFileSync(typesPath, `${readFileSync(typesPath, 'utf8')}\n// stale\n`, 'utf8');
    const chkArgs = parseCodegenArgs(
      ['--target', 'ts', '--features', 'app', '--check'],
      'src/gen',
      'ts',
      ws,
      ws,
      () => ['specs/leaf.canon'],
      true,
    )!;
    return BigInt(
      executeCodegen({ ...chkArgs, specsDir: 'specs' }, reg, [], { ts: { codec: cfg.codec, features: ['app'], codegen: cfg.codegen.ts } }),
    );
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

export function liveTsAppCodegenCheckExit(missingFiles: boolean, staleFiles: boolean): bigint {
  return checkExitProbe(`${missingFiles ? '1' : '0'}|${staleFiles ? '1' : '0'}`);
}
