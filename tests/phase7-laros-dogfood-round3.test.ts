import { afterAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  DEFAULT_CANON_CONFIG,
  checkProgram,
  createRuntimeInitialState,
  generateOracleCode,
  parse,
  runRuntimeAction,
} from '../src/core/index.ts';
import { stepRuntimeQuery } from '../src/core/runtime/step.ts';
import { tsTargetPlugin } from '../src/targets/ts/index.ts';
import { writeAndLoadAreaOracle } from '../src/targets/ts/oracle-loader.ts';

const ROOT = resolve(import.meta.dir, '..');
const CLI_TS = join(ROOT, 'src/cli/bin.ts');
const tempDirs: string[] = [];

function makeWorkspace(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'canon-laros-r3-'));
  tempDirs.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(dir, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content, 'utf8');
  }
  const nm = join(dir, 'node_modules');
  if (!existsSync(nm)) symlinkSync(join(ROOT, 'node_modules'), nm, 'dir');
  return dir;
}

function strictCheckGeneratedTs(code: string): string {
  const dir = makeWorkspace({ 'oracle.ts': code });
  const tscBin = join(ROOT, 'node_modules/.bin/tsc');
  const res = spawnSync(
    tscBin,
    [
      '--noEmit', '--strict', '--noUnusedLocals', '--noPropertyAccessFromIndexSignature',
      '--target', 'ES2023', '--module', 'Preserve', '--moduleResolution', 'Bundler', '--skipLibCheck',
      join(dir, 'oracle.ts'),
    ],
    { cwd: dir, encoding: 'utf8' },
  );
  return res.status === 0 ? '' : `${res.stdout}${res.stderr}`;
}

afterAll(() => {
  for (const d of tempDirs) {
    try { rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe('Phase 7 Laros Round-3 Dogfooding Fixes', () => {
  test('1. constrained String refinements synthesize exact/seeded values without fc.string().filter hang and pass strict tsc', async () => {
    const src = `canon 0.6

area egress
  binds fn merge_warnings(a: List<WarningCode>, b: List<WarningCode>) -> List<WarningCode> = "../src/egress.ts"::mergeWarnings

type WarningCode = String where self == "secret_detected"
type AltCode = String where self == "pii" or self == "secret"
type PrefixToken = String where starts_with(self, "sk_") and ends_with(self, "_v1")
type ImpossibleCode = String where self == "a" and self == "b"

law warn_eq [pure] because "Singleton String refinement never hangs." {
  for any w: WarningCode:
    w == "secret_detected"
}

law alt_in_set [pure] because "Disjunction String refinement never hangs." {
  for any a: AltCode:
    a == "pii" or a == "secret"
}

law token_shape [pure] because "Prefix/suffix String refinement seeds valid strings." {
  for any t: PrefixToken:
    starts_with(t, "sk_") and ends_with(t, "_v1")
}

law impossible_terminates [pure] because "Unsatisfiable String refinement terminates cleanly." {
  for any x: ImpossibleCode:
    x == "never"
}
`;
    const egressTs = `export function mergeWarnings(a: string[], b: string[]): string[] { return [...a, ...b]; }\n`;
    const dir = makeWorkspace({
      'canon.toml': `[project]\nspecs_dir = "specs"\ngen_dir = ".canon-gen"\n\n[verification]\nfc_runs = 20\nfc_max_steps = 4\n`,
      'tsconfig.json': JSON.stringify({ compilerOptions: { target: 'ES2023', module: 'ESNext', moduleResolution: 'Bundler' } }),
      'specs/egress.canon': src,
      'src/egress.ts': egressTs,
    });
    const parsed = parse(src, 'specs/egress.canon');
    expect(parsed.diagnostics).toEqual([]);
    const chk = checkProgram([{ file: 'specs/egress.canon', ast: parsed.ast! }]);
    expect(chk.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);

    const area = chk.program.areas.get('egress')!;
    const oracleCode = generateOracleCode(area, chk.program);
    expect(strictCheckGeneratedTs(oracleCode)).toBe('');

    const { oracle } = await writeAndLoadAreaOracle(area, chk.program, join(dir, '.canon-gen'), dir);
    const t0 = Date.now();
    expect(oracle.checkPureLaws({ numRuns: 20 })).toBeNull();
    expect(Date.now() - t0).toBeLessThan(2000);

    const cliTest = spawnSync(process.execPath, [CLI_TS, 'test', '--json'], { cwd: dir, encoding: 'utf8', timeout: 10000 });
    expect(cliTest.status).toBe(0);
    const cliDiags = JSON.parse(cliTest.stdout) as readonly { readonly severity?: string }[];
    expect(cliDiags.filter((d) => d.severity === 'error')).toEqual([]);
  });

  test('2. 1-variant enum matches z.literal(...) statically & at runtime, and rejects mismatched z.literal values with E502', () => {
    const src = `canon 0.6

area egress
  binds schema WarningCode = "../src/types.ts"::WarningCodeSchema
  binds schema EgressWarning = "../src/types.ts"::EgressWarningSchema

enum WarningCode = secret_detected

record EgressWarning {
  code: WarningCode,
  detail: String,
}

law warning_is_singleton [pure] because "WarningCode always equals secret_detected." {
  for any w: EgressWarning:
    w.code == secret_detected
}
`;
    const okTypesTs = `import { z } from 'zod';
export const WarningCodeSchema = z.literal('secret_detected');
export const EgressWarningSchema = z.object({
  code: z.literal('secret_detected'),
  detail: z.string(),
});
`;
    const okDir = makeWorkspace({
      'canon.toml': `[project]\nspecs_dir = "specs"\ngen_dir = ".canon-gen"\n\n[verification]\nfc_runs = 10\nfc_max_steps = 4\n`,
      'tsconfig.json': JSON.stringify({ compilerOptions: { target: 'ES2023', module: 'ESNext', moduleResolution: 'Bundler' } }),
      'specs/egress.canon': src,
      'src/types.ts': okTypesTs,
    });
    const parsed = parse(src, 'specs/egress.canon');
    const chk = checkProgram([{ file: 'specs/egress.canon', ast: parsed.ast! }]);
    expect(chk.diagnostics).toEqual([]);

    const bOk = tsTargetPlugin.analyzeBoundaries!({
      program: chk.program,
      config: DEFAULT_CANON_CONFIG,
      workspaceRoot: okDir,
      files: [{ path: 'src/types.ts', content: okTypesTs }],
    });
    expect(bOk).toEqual([]);

    const cliTest = spawnSync(process.execPath, [CLI_TS, 'test', '--json'], { cwd: okDir, encoding: 'utf8' });
    expect(cliTest.status).toBe(0);
    expect(JSON.parse(cliTest.stdout)).toEqual([]);

    const badLitTs = `import { z } from 'zod';
export const WarningCodeSchema = z.literal('wrong_code');
export const EgressWarningSchema = z.object({
  code: z.literal(42),
  detail: z.string(),
});
`;
    const bBad = tsTargetPlugin.analyzeBoundaries!({
      program: chk.program,
      config: DEFAULT_CANON_CONFIG,
      workspaceRoot: okDir,
      files: [{ path: 'src/types.ts', content: badLitTs }],
    });
    expect(bBad.filter((d) => d.code === 'E502').length).toBe(2);
  });

  test('3. Option<Entity> and nested Entity action/query params enforce pre-state liveness without explicit instances guard', async () => {
    const src = `canon 0.6

area security_privacy
  binds adapter mem = "../src/sec-adapter.ts"::secAdapter

entity SecurityRecord bound 3 {
  var level: Int
}

state {
  last_level: Int = 0
}

action spawn_record(lvl: Int) -> SecurityRecord
  because "Create a record so stateful tests also exercise Some(SecurityRecord)."
{
  let r = create SecurityRecord { level: lvl }
  state.last_level := r.level
  return r
}

action inspect_from(from_end: SecurityRecord?) -> Int
  because "Dereferencing Option<Entity> is safe because Canon enforces pre-state liveness."
{
  state.last_level := match from_end {
    | none => 0
    | some(let r) => r.level
  }
  return match from_end {
    | none => 0
    | some(let r) => r.level
  }
}

action inspect_list(items: List<SecurityRecord>) -> Int
  because "All handles inside List<Entity> must be live in pre-state."
{
  requires len(items) >= 0
  return match first(items) {
    | none => 0
    | some(let r) => r.level
  }
}

query peek_from(from_end: SecurityRecord?) -> Int
  because "Queries also guard Option<Entity> liveness."
{
  return match from_end {
    | none => 0
    | some(let r) => r.level
  }
}

law level_nonneg [reachable] because "State update completes cleanly." {
  true
}
`;
    const adapterTs = `import type { EntityHandle, InitHandles, SpecAdapter, StepHandles } from '${join(ROOT, 'src/core/adapter.ts').replaceAll('\\', '/')}';

export const secAdapter: SpecAdapter<{ readonly map: Map<string, bigint>; nextId: number }, Record<string, unknown>, { action: string; args: Record<string, unknown> }, unknown> = {
  name: 'mem',
  async init(_atoms, _handles: InitHandles) {
    return { map: new Map<string, bigint>(), nextId: 0 };
  },
  async step(state, call, handles: StepHandles) {
    if (call.action === 'spawn_record') {
      const realId = \`rec-\${++state.nextId}\`;
      state.map.set(realId, BigInt(call.args.lvl as bigint));
      return { action: 'spawn_record', result: handles.created('SecurityRecord', realId) };
    }
    if (call.action === 'inspect_from') {
      const f = call.args.from_end as EntityHandle | null;
      return { action: 'inspect_from', result: f === null ? 0n : state.map.get(handles.toReal(f))! };
    }
    const items = call.args.items as EntityHandle[];
    return { action: 'inspect_list', result: items.length === 0 ? 0n : state.map.get(handles.toReal(items[0]!))! };
  },
};
`;
    const dir = makeWorkspace({
      'canon.toml': `[project]\nspecs_dir = "specs"\ngen_dir = ".canon-gen"\n\n[verification]\nfc_runs = 25\nfc_max_steps = 12\n`,
      'tsconfig.json': JSON.stringify({ compilerOptions: { target: 'ES2023', module: 'ESNext', moduleResolution: 'Bundler' } }),
      'specs/security_privacy.canon': src,
      'src/sec-adapter.ts': adapterTs,
    });
    const parsed = parse(src, 'specs/security_privacy.canon');
    expect(parsed.diagnostics).toEqual([]);
    const chk = checkProgram([{ file: 'specs/security_privacy.canon', ast: parsed.ast! }]);
    expect(chk.diagnostics).toEqual([]);

    const area = chk.program.areas.get('security_privacy')!;
    const oracleCode = generateOracleCode(area, chk.program);
    expect(strictCheckGeneratedTs(oracleCode)).toBe('');

    const { oracle } = await writeAndLoadAreaOracle(area, chk.program, join(dir, '.canon-gen'), dir);
    const s0 = oracle.createInitialState();
    expect(oracle.canRunAction(s0, { action: 'inspect_from', args: { from_end: null } })).toBe(true);
    expect(oracle.canRunAction(s0, { action: 'inspect_from', args: { from_end: 'SecurityRecord#12' } })).toBe(false);
    expect(oracle.canRunAction(s0, { action: 'inspect_list', args: { items: ['SecurityRecord#12'] } })).toBe(false);
    expect(oracle.canRunQuery!(s0, { query: 'peek_from', args: { from_end: null } })).toBe(true);
    expect(oracle.canRunQuery!(s0, { query: 'peek_from', args: { from_end: 'SecurityRecord#12' } })).toBe(false);

    // Core IR runtime interpreter also rejects dead Option<Entity> handles cleanly as disabled.
    const rtInit = createRuntimeInitialState(area, chk.program);
    expect('state' in rtInit).toBe(true);
    if ('state' in rtInit) {
      const actEntry = area.callables.get('inspect_from')!;
      if (actEntry.kind === 'action') {
        const deadAct = runRuntimeAction(
          actEntry,
          [{ kind: 'option', value: { kind: 'handle', entityKind: 'SecurityRecord', id: 12 } }],
          rtInit.state,
          area,
          chk.program,
        );
        expect(deadAct.status).toBe('disabled');
      }
      const qEntry = area.callables.get('peek_from')!;
      if (qEntry.kind === 'query') {
        const deadQ = stepRuntimeQuery(
          qEntry,
          [{ kind: 'option', value: { kind: 'handle', entityKind: 'SecurityRecord', id: 12 } }],
          rtInit.state,
          area,
          chk.program,
        );
        expect(deadQ.status).toBe('disabled');
      }
    }

    const cliTest = spawnSync(process.execPath, [CLI_TS, 'test', '--runs', '30', '--json'], { cwd: dir, encoding: 'utf8' });
    expect({ status: cliTest.status, out: JSON.parse(cliTest.stdout || 'null'), err: cliTest.stderr }).toEqual({
      status: 0,
      out: [],
      err: expect.any(String),
    });
  });
});
