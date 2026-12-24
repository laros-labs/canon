import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { checkProgram, parse } from '../src/core/index.ts';
import { oracleToWireValue, wireToOracleValue } from '../src/targets/ts/adapter-codec-values.ts';
import { compileTsFamily } from '../src/targets/ts/family.ts';
import { analyzeTsContractDuplicates } from '../src/targets/ts/contract-dupes.ts';
import { createTsSourceCache } from '../src/targets/ts/ts-source-cache.ts';
import type { Diagnostic } from '../src/core/diagnostics.ts';
import { parseCanonConfig } from '../src/core/config.ts';

function withTmp(prefix: string, fn: (dir: string) => void | Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  return Promise.resolve(fn(dir)).finally(() => rmSync(dir, { recursive: true, force: true }));
}

function checkMulti(files: Readonly<Record<string, string>>) {
  const inputs = Object.entries(files).map(([file, src]) => {
    const p = parse(src, file);
    if (p.ast === null || p.diagnostics.some(d => d.severity === 'error')) {
      throw new Error(`Parse failed for ${file}: ${JSON.stringify(p.diagnostics)}`);
    }
    return { file, ast: p.ast };
  });
  const checked = checkProgram(inputs);
  const errs = checked.diagnostics.filter(d => d.severity === 'error');
  if (errs.length > 0) throw new Error(`Check failed: ${JSON.stringify(errs)}`);
  return checked.program;
}

describe('Laros Wave 4 — TS adapter factory fixes', () => {
  test('passes imported to hooks.init, keeps record fields snake_case under field_case=camel, and types Set/Map args as arrays', async () => {
    const program = checkMulti({
      'upstream.canon': `
canon 0.9
area upstream
pub record UpstreamInfo { user_id: String, retry_count: Int }
`,
      'consumer.canon': `
canon 0.9
area consumer
  reads upstream
  codec with { field_case: "camel" }

record Payload { user_name: String, max_retries: Int }

state { last_tags: Set<String> = {}, last_meta: Map<String, Int> = map_empty() }

action apply_cfg(
  payload: Payload,
  tags: Set<String>,
  meta: Map<String, Int>
) -> Payload
  because "Applies payload, tags, and metadata."
{
  state.last_tags := tags
  state.last_meta := meta
  return payload
}
`,
    });

    const emitted = compileTsFamily(program, {
      features: ['adapter'],
      codec: { field_case: 'camel', int: 'number' },
      codegen: { int: 'number' },
      defaultOutDir: 'out',
    });
    const consumerFile = emitted.find(f => f.path.endsWith('consumer.adapter.canon.ts'));
    expect(consumerFile).toBeDefined();
    const code = consumerFile!.content;

    // 1. AdapterHooks.init accepts imported and create<Area>SpecAdapter.init forwards it.
    expect(code).toContain('imported?: Readonly<Record<string, unknown>>');
    expect(code).toContain('async init(atoms, handles, imported, worldSeed)');
    expect(code).toContain('hooks.init(worldSeed, atoms, handles, imported)');

    // 2. Record fields stay snake_case even when [codec].field_case = "camel".
    expect(code).toContain('readonly user_name: string');
    expect(code).toContain('readonly max_retries: number');
    expect(code).not.toContain('readonly userName:');
    expect(code).not.toContain('readonly maxRetries:');

    // 3. Set<T> and Map<K, V> step args are typed as arrays matching oracleToWireValue.
    expect(code).toContain('readonly tags: readonly (string)[]');
    expect(code).toContain('readonly meta: readonly (readonly [string, number])[]');
    expect(code).not.toContain('readonly tags: ReadonlySet<');
    expect(code).not.toContain('readonly meta: ReadonlyMap<');

    await withTmp('canon-wave4-adapter-', async dir => {
      const adapterPath = join(dir, 'consumer.adapter.canon.ts');
      const harnessPath = join(dir, 'harness.ts');
      writeFileSync(adapterPath, code, 'utf8');
      writeFileSync(
        harnessPath,
        `import { createConsumerSpecAdapter } from './consumer.adapter.canon.ts';
export function makeAdapter(onInit: (imp: Readonly<Record<string, unknown>> | undefined) => void) {
  return createConsumerSpecAdapter({
    init(_seed, _atoms, _handles, imported) {
      onInit(imported);
      return { tags: [] as string[], meta: new Map<string, number>() };
    },
    actions: {
      apply_cfg(driver, args) {
        driver.tags = [...args.tags];
        driver.meta = new Map(args.meta);
        return { user_name: args.payload.user_name, max_retries: args.payload.max_retries };
      },
    },
    project(driver) {
      return { entities: {}, state: { last_tags: driver.tags, last_meta: [...driver.meta.entries()] } };
    },
  });
}
`,
        'utf8',
      );
      writeFileSync(
        join(dir, 'tsconfig.json'),
        JSON.stringify({
          compilerOptions: {
            target: 'ES2022',
            module: 'NodeNext',
            moduleResolution: 'NodeNext',
            strict: true,
            noEmit: true,
            allowImportingTsExtensions: true,
            skipLibCheck: true,
          },
          include: ['*.ts'],
        }),
        'utf8',
      );

      const tsc = spawnSync(
        join(process.cwd(), 'node_modules', '.bin', 'tsc'),
        ['--noEmit', '-p', join(dir, 'tsconfig.json')],
        { encoding: 'utf8' },
      );
      expect(tsc.status, `${tsc.stdout}\n${tsc.stderr}`).toBe(0);

      // Runtime verification: imported forwarded + oracleToWireValue/wireToOracleValue round-trip.
      const mod = (await import(pathToFileURL(harnessPath).href)) as {
        makeAdapter: (onInit: (imp: Readonly<Record<string, unknown>> | undefined) => void) => {
          init(atoms: object, handles: object, imported?: Readonly<Record<string, unknown>>): Promise<unknown>;
          step(driver: unknown, call: unknown, handles: object): Promise<{ action: string; result: unknown }>;
        };
      };
      let seenImported: Readonly<Record<string, unknown>> | undefined;
      const adapter = mod.makeAdapter(imp => {
        seenImported = imp;
      });
      const fakeHandles = { bind() {}, toReal: (h: string) => h, toSpec: () => undefined, created: (k: string) => `${k}#1`, chose() {} };
      const sentinelImported = { upstream: { User: { 'User#1': { ok: true } } } };
      const driver = await adapter.init({}, fakeHandles, sentinelImported);
      expect(seenImported).toEqual(sentinelImported);

      const consumerArea = program.areas.get('consumer')!;
      const payloadType = consumerArea.types.get('Payload')!.semType;
      const preserveOpts = { field_case: 'preserve' as const, int: 'number' as const };
      const wirePayload = oracleToWireValue({ user_name: 'alice', max_retries: 3n }, payloadType, preserveOpts, program);
      const out = await adapter.step(
        driver,
        { action: 'apply_cfg', args: { payload: wirePayload, tags: ['a', 'b'], meta: [['k', 7]] } },
        fakeHandles,
      );
      expect(out.result).toEqual({ user_name: 'alice', max_retries: 3 });
      const back = wireToOracleValue(out.result, payloadType, { opts: preserveOpts, program });
      expect(back).toEqual({ user_name: 'alice', max_retries: 3n });
    });
  });

  test('pub_only=true does not strip non-pub actions/queries from adapter and toSpec is generic on K', async () => {
    const program = checkMulti({
      'inv.canon': `
canon 0.9
area inv
pub record ItemInfo { sku: String }
entity Item bound 2 { static sku: String }
state { count: Int = 0 }
action add_item(sku: String) -> ItemInfo because "Adds an item." {
  state.count := state.count + 1
  return ItemInfo { sku: sku }
}
query get_count() -> Int because "Returns count." { return state.count }
`,
    });

    const emitted = compileTsFamily(program, {
      features: ['app', 'zod', 'adapter'],
      codegen: { pub_only: true, int: 'number' },
      defaultOutDir: 'out',
    });
    const adapterFile = emitted.find(f => f.path.endsWith('inv.adapter.canon.ts'));
    expect(adapterFile).toBeDefined();
    const code = adapterFile!.content;
    expect(code).toContain('case "add_item":');
    expect(code).toContain('case "get_count":');
    expect(code).toContain('toSpec<K extends string>(kind: K, realId: string): EntityHandle<K> | undefined;');

    await withTmp('canon-wave4-generic-tospec-', dir => {
      writeFileSync(join(dir, 'inv.adapter.canon.ts'), code, 'utf8');
      writeFileSync(
        join(dir, 'check.ts'),
        `import type { EntityHandle, StepHandles, InitHandles } from './inv.adapter.canon.ts';
export function verify(initH: InitHandles, stepH: StepHandles) {
  const a: EntityHandle<'Item'> | undefined = initH.toSpec('Item', 'id-1');
  const b: EntityHandle<'Item'> | undefined = stepH.toSpec('Item', 'id-1');
  return [a, b] as const;
}
`,
        'utf8',
      );
      writeFileSync(
        join(dir, 'tsconfig.json'),
        JSON.stringify({
          compilerOptions: {
            target: 'ES2022',
            module: 'NodeNext',
            moduleResolution: 'NodeNext',
            strict: true,
            noEmit: true,
            allowImportingTsExtensions: true,
            skipLibCheck: true,
          },
          include: ['*.ts'],
        }),
        'utf8',
      );
      const tsc = spawnSync(
        join(process.cwd(), 'node_modules', '.bin', 'tsc'),
        ['--noEmit', '-p', join(dir, 'tsconfig.json')],
        { encoding: 'utf8' },
      );
      expect(tsc.status, `${tsc.stdout}\n${tsc.stderr}`).toBe(0);
    });
  });

  test('adapter-factory falls back to manifestCodec.int when codegen.int is omitted', () => {
    const program = checkMulti({
      'intcfg.canon': `
canon 0.9
area intcfg
record Counter { total: Int }
action inc(delta: Int) -> Counter because "Increments." {
  return Counter { total: delta }
}
`,
    });
    const emitted = compileTsFamily(program, {
      features: ['adapter'],
      codec: { int: 'number' },
      defaultOutDir: 'out',
    });
    const code = emitted.find(f => f.path.endsWith('intcfg.adapter.canon.ts'))!.content;
    expect(code).toContain('readonly total: number');
    expect(code).toContain('readonly delta: number');
    expect(code).not.toContain('readonly total: bigint');
    expect(code).not.toContain('readonly delta: bigint');
  });

  test('W526 detects inline z.enum([...]) inside z.object({...}) while ignoring companion/schema reuse', () => {
    const program = checkMulti({
      'auth.canon': `
canon 0.9
area auth
pub enum Role = viewer | editor | admin
`,
    });
    const cfg = parseCanonConfig(`
[project]
specs_dir = "specs"
gen_dir = "tests/.canon-gen"
[codegen.ts]
features = ["app", "zod"]
out_dir = "src/gen"
file_suffix = ".canon.ts"
[hygiene]
generated_type_clones = "warn"
generated_member_clones = "warn"
`);
    const runDupes = (content: string): Diagnostic[] => {
      const files = [{ path: 'src/auth.ts', content }];
      const diags: Diagnostic[] = [];
      analyzeTsContractDuplicates(
        { program, config: cfg, workspaceRoot: process.cwd(), files },
        ['src/gen'],
        null,
        createTsSourceCache(),
        diags,
      );
      return diags;
    };

    const badDiags = runDupes(
      `import { z } from 'zod';\nexport const UserSchema = z.object({ role: z.enum(["viewer", "editor", "admin"]).optional() });\n`,
    );
    const w526 = badDiags.filter(d => d.code === 'W526');
    expect(w526.length).toBe(1);
    expect(w526[0]!.message).toContain('UserSchema.role');
    expect(w526[0]!.message).toContain('auth::Role');

    const goodDiags = runDupes(
      `import { z } from 'zod';\nimport { ROLE_MEMBERS } from './gen/auth.types.canon.ts';\nexport const UserSchema = z.object({ role: z.enum(ROLE_MEMBERS) });\n`,
    );
    expect(goodDiags.filter(d => d.code === 'W526').length).toBe(0);

    const schemaReuseDiags = runDupes(
      `import { z } from 'zod';\nimport { RoleWireSchema } from './gen/auth.zod.canon.ts';\nexport const UserSchema = z.object({ role: RoleWireSchema });\n`,
    );
    expect(schemaReuseDiags.filter(d => d.code === 'W526').length).toBe(0);
  });

  test('binds adapter with { int: "number" } overrides [codec].int = "bigint" in generated adapter', () => {
    const program = checkMulti({
      'override.canon': `
canon 0.9
area override
  binds adapter mem for typescript = "./mem.adapter.ts"::memAdapter with { int: "number" }
record Counter { total: Int }
action inc(delta: Int) -> Counter because "Increments." {
  return Counter { total: delta }
}
`,
    });
    const emitted = compileTsFamily(program, {
      features: ['adapter'],
      codec: { int: 'bigint' },
      defaultOutDir: 'out',
    });
    const code = emitted.find(f => f.path.endsWith('override.adapter.canon.ts'))!.content;
    expect(code).toContain('readonly total: number');
    expect(code).toContain('readonly delta: number');
    expect(code).not.toContain('readonly total: bigint');
    expect(code).not.toContain('readonly delta: bigint');
  });
});
