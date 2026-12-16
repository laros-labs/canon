import { afterAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import {
  buildCanonicalTraceFromExample,
  checkProgram,
  cloneRuntimeState,
  createRuntimeInitialState,
  getOrLowerArea,
  parse,
  verifyExamples,
} from '../src/core/index.ts';

const ROOT = resolve(import.meta.dirname, '..');
const BIN = join(ROOT, 'src/cli/bin.ts');
const tempDirs: string[] = [];

afterAll(() => {
  for (const d of tempDirs) rmSync(d, { recursive: true, force: true });
});

function loadDiamondProgram() {
  const tenancySrc = `canon 0.8
area tenancy
entity Vault bound 3 { label: String }
`;
  const dataSrc = `canon 0.8
area data
  reads tenancy
use tenancy::Vault
entity RecordItem bound 3 { static vault: Vault }
`;
  const spSrc = `canon 0.8
area security_privacy
  reads tenancy, data
use tenancy::Vault
use data::RecordItem

rule same_vault(r: RecordItem, v: Vault) -> Bool
  because "Record references its owning Vault across diamond reads."
  = r.vault == v

example "diamond reads creation shares upstream tenancy state"
  because "Vault created in example must be visible inside data.imported.tenancy."
{
  given v = create Vault { label: "main" }
  given r = create RecordItem { vault: v }
  expect same_vault(r, v)
}
`;
  const inputs = [
    { file: 'specs/tenancy.canon', src: tenancySrc },
    { file: 'specs/data.canon', src: dataSrc },
    { file: 'specs/security_privacy.canon', src: spSrc },
  ].map(({ file, src }) => {
    const res = parse(src, file, { checkFileName: false });
    if (res.ast === null) throw new Error(`Parse failed for ${file}`);
    return { file, ast: res.ast };
  });
  return {
    checked: checkProgram(inputs),
    files: {
      'specs/tenancy.canon': tenancySrc,
      'specs/data.canon': dataSrc,
      'specs/security_privacy.canon': spSrc,
    },
  };
}

describe('Diamond reads DAG cloning', () => {
  test('cloneRuntimeState preserves shared imported state aliasing across diamond reads DAGs', () => {
    const { checked } = loadDiamondProgram();
    const errs = checked.diagnostics.filter((d) => d.severity === 'error');
    expect(errs).toEqual([]);

    const spArea = checked.program.areas.get('security_privacy')!;
    const init = createRuntimeInitialState(spArea, checked.program);
    expect('state' in init).toBe(true);
    if (!('state' in init)) return;

    const cloned = cloneRuntimeState(init.state, true, true);
    expect(cloned).not.toBe(init.state);
    expect(cloned.imported?.get('tenancy')).toBeDefined();
    expect(cloned.imported?.get('tenancy')).not.toBe(init.state.imported?.get('tenancy'));
    expect(cloned.imported?.get('tenancy')).toBe(
      cloned.imported?.get('data')?.imported?.get('tenancy'),
    );

    const exDiags: unknown[] = [];
    verifyExamples(spArea, checked.program, exDiags as never, init.state);
    expect(exDiags).toEqual([]);

    const spIr = getOrLowerArea(spArea, checked.program);
    const traceRes = buildCanonicalTraceFromExample(spIr.examples[0]!, spArea, checked.program);
    expect(traceRes.ok).toBe(true);
  });

  test('CLI check passes with zero E407 on diamond reads examples', () => {
    const { files } = loadDiamondProgram();
    const dir = mkdtempSync(join(tmpdir(), 'canon-diamond-'));
    tempDirs.push(dir);
    for (const [rel, content] of Object.entries(files)) {
      const abs = join(dir, rel);
      mkdirSync(dirname(abs), { recursive: true });
      writeFileSync(abs, content, 'utf8');
    }
    writeFileSync(
      join(dir, 'canon.toml'),
      `[project]\nspec_version = "0.8"\nspecs_dir = "specs"\ngen_dir = "gen"\ntarget = "typescript"\n`,
      'utf8',
    );
    const res = spawnSync('bun', [BIN, 'check', '--json'], { cwd: dir, encoding: 'utf8' });
    expect(res.status).toBe(0);
    expect(JSON.parse(res.stdout)).toEqual([]);
  });
});
